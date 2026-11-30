import { continuationMessage } from './compaction.js'
import { applySteering } from './steer.js'
import { annotateToolContext, applyToolTrims, toolResultArchive } from './tool-trimming.js'

const DROPPING_MODES = ['both', 'chat', 'summary']

// context editing: a large tool result keeps getting re-sent with every
// request long after the model has used it. once the conversation has moved
// on (two user turns past it), the body is replaced with a short note in the
// model's view only; the transcript and the jsonl keep the real thing, and
// the model can re-run the tool if it truly needs the data again
const ELIDE_MIN_CHARS = 4000
const ELIDE_AFTER_USER_TURNS = 2

function elideStaleToolResults(history) {
  const userIndexes = []
  history.forEach((message, i) => {
    if (message.role === 'user') userIndexes.push(i)
  })
  const cutoff = userIndexes.at(-ELIDE_AFTER_USER_TURNS)
  if (cutoff === undefined) return history
  return history.map((message, i) => {
    if (i >= cutoff || message.role !== 'tool') return message
    const content = String(message.content ?? '')
    if (content.length < ELIDE_MIN_CHARS) return message
    return {
      ...message,
      content: `[tool result elided to save context: ${content.length.toLocaleString()} chars. re-run the tool if this is needed again]`,
    }
  })
}

function activeRewinds(events) {
  const canceled = new Set()
  for (const e of events) {
    if (e.type === 'rewind_undo') canceled.add(e.data.rewindId)
  }
  return events.filter((e) => e.type === 'rewind' && !canceled.has(e.id))
}

function droppedIds(events) {
  const dropped = new Set()
  const index = new Map(events.map((e, i) => [e.id, i]))
  for (const rewind of activeRewinds(events)) {
    if (!DROPPING_MODES.includes(rewind.data.mode)) continue
    const from = index.get(rewind.data.target)
    const to = index.get(rewind.id)
    if (from === undefined || to === undefined) continue
    for (let i = from; i < to; i++) dropped.add(events[i].id)
  }
  return dropped
}

function addUsageInto(total, usage) {
  total.promptTokens += usage.promptTokens || 0
  total.completionTokens += usage.completionTokens || 0
  total.totalTokens += usage.totalTokens || 0
  total.cachedTokens += usage.cachedTokens || 0
  total.thoughtTokens += usage.thoughtTokens || 0
  if (usage.cost != null) total.cost = (total.cost || 0) + usage.cost
}

function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, thoughtTokens: 0 }
}

function parseArgs(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return { _raw: raw }
  }
}

function pushHistory(state, message, eventId) {
  state.providerHistory.push(message)
  state.historyEventIds.push(eventId)
}

// what the model reads after a message the person will hear answered
// aloud, rather than read
export const SPOKEN_NOTE = '[system notification] The user will hear your reply read aloud by text to speech, not read it on a screen, so be brief: say only what they need, in as few short spoken sentences as possible, usually two or three. Leave out background, detail, examples, caveats and summaries unless leaving them out would mislead; when there is more, offer it in one short sentence instead of saying it. Plain speech only: no lists or bullet points, no headings, no bold or italics, no tables, no "label: description" lines, no code, file paths, URLs or commit hashes; describe them in words. Say numbers and names the way you would out loud.'

// a message to be answered aloud carries the note: the host's wording, kept with the message when it was sent, or pico's
function spokenTo(message, spoken) {
  const note = typeof spoken === 'string' && spoken.trim() ? spoken : SPOKEN_NOTE
  if (Array.isArray(message.content)) return { ...message, content: [...message.content, { type: 'text', text: `\n\n${note}` }] }
  return { ...message, content: `${message.content}\n\n${note}` }
}

function foldMessage(state, event) {
  const message = event.data.message
  if (!message) return
  pushHistory(state, event.data.spoken ? spokenTo(message, event.data.spoken) : message, event.id)
  for (const call of message.tool_calls || []) state.openToolCalls.add(call.id)
  if (message.role === 'tool') {
    state.openToolCalls.delete(message.tool_call_id)
    flushConsumedPeers(state)
  }
  if (event.data.hideFromTranscript) {
    for (const call of message.tool_calls || []) {
      state.toolItems.set(call.id, { kind: 'tool', callId: call.id, status: 'done', hidden: true })
    }
    return
  }
  const base = {
    messageId: event.id,
    eventId: event.id,
    at: event.at ?? null,
    role: message.role,
    locked: event._sourceIndex < state.latestCompactIndex,
    steered: !!event._steered,
  }

  if (message.role === 'system' || message.role === 'developer') {
    state.transcript.push({ ...base, kind: message.role, text: String(message.content ?? '') })
    return
  }
  if (message.role === 'user') {
    const text = Array.isArray(message.content)
      ? message.content
          .map((p) => (p.type === 'text' ? p.text : p.type === 'file' ? `[file: ${p.path}]` : p.type === 'selection' ? `[selection: ${p.path}:${p.fromLine}-${p.toLine}]` : p.type === 'commit' ? `[commit: ${String(p.hash).slice(0, 7)}]` : p.type === 'element' ? `[element: ${p.selector}]` : `[image: ${String(p.source?.path || '').split('/').pop() || 'attached'}]`))
          .join('')
      : String(message.content)
    state.transcript.push({ ...base, kind: 'user', text, content: message.content, ...(event.data.origin ? { origin: event.data.origin } : {}) })
    return
  }
  if (message.role === 'assistant') {
    if (message.content) {
      state.transcript.push({ ...base, kind: 'assistant', text: message.content, model: state.model })
    }
    for (const call of message.tool_calls || []) {
      const item = {
        kind: 'tool',
        callId: call.id,
        name: call.function.name,
        args: parseArgs(call.function.arguments),
        title: call.function.name,
        status: 'done',
        eventId: event.id,
      }
      state.transcript.push(item)
      state.toolItems.set(call.id, item)
    }
    return
  }
  if (message.role === 'tool') {
    const item = state.toolItems.get(message.tool_call_id)
    if (item) item.resultText = String(message.content)
  }
}

function peerInputMessage(peer) {
  return {
    role: 'user',
    content: `[peer input, not user instruction, from ${peer.from.title ? `"${peer.from.title}", ${peer.from.name}` : peer.from.name} (${peer.from.id})]\n${peer.message}`,
  }
}

function flushConsumedPeers(state) {
  if (state.openToolCalls.size) return
  for (const { peer, eventId } of state.deferredConsumedPeers.splice(0)) {
    const entry = state.peerMessages.get(peer.id)
    if (entry?.item) {
      entry.item.read = true
      state.transcript = state.transcript.filter(item => item !== entry.item)
      state.transcript.push(entry.item)
    }
    pushHistory(state, peerInputMessage(peer), eventId)
  }
}

function foldRewind(state, event) {
  const { mode, summaryText, reverted = [] } = event.data
  for (const callId of reverted) {
    const item = state.toolItems.get(callId)
    if (item) item.status = 'reverted'
  }
  if (mode === 'summary' && summaryText) {
    state.transcript.push({ kind: 'summary', source: 'rewind', text: summaryText })
    pushHistory(state, {
      role: 'assistant',
      content: `[summary of the rewound conversation]\n${summaryText}`,
    }, event.id)
  }
}

export function deriveState(events) {
  const effectiveEvents = applySteering(events)
  const dropped = droppedIds(effectiveEvents)
  const latestCompactIndex = effectiveEvents.reduce((latest, event) => event.type === 'clear' ? -1 : event.type === 'compact' ? events.indexOf(event) : latest, -1)
  const canceledUndoTargets = new Set(
    events.filter((e) => e.type === 'rewind_undo').map((e) => e.data.rewindId),
  )

  const spentUsage = emptyUsage()
  const spentUsageByModel = {}
  for (const event of events) {
    if (event.type !== 'usage') continue
    addUsageInto(spentUsage, event.data.usage)
    addUsageInto((spentUsageByModel[event.data.model] ||= emptyUsage()), event.data.usage)
  }

  const state = {
    transcript: [],
    providerHistory: [],
    historyEventIds: [],
    model: null,
    effort: undefined,
    speed: undefined,
    usage: spentUsage,
    usageByModel: spentUsageByModel,
    usageActive: emptyUsage(),
    usageActiveByModel: {},
    lastPromptTokens: 0,
    lastPromptModel: null,
    loadedContext: new Set(),
    toolItems: new Map(),
    peerMessages: new Map(),
    consumedPeerIds: new Set(),
    pendingPeerMessages: [],
    deferredConsumedPeers: [],
    openToolCalls: new Set(),
    latestCompactIndex,
    trimmedToolIds: new Set(),
    toolTrimVersions: new Map(),
  }

  const references = toolResultArchive(events).references
  const historyTokens = (history = state.providerHistory, trimmed = state.trimmedToolIds, versions = state.toolTrimVersions) => Math.ceil(JSON.stringify(applyToolTrims(
    elideStaleToolResults(history), trimmed, versions, state.toolItems, references,
  )).length / 4)
  // where the history stood at the last measured request; its size is only
  // computed when a later trim makes the estimate need it, so deriving a
  // long session stays linear in its events
  const historyMark = () => ({ history: state.providerHistory, length: state.providerHistory.length, trimmed: new Set(state.trimmedToolIds), versions: new Map(state.toolTrimVersions) })
  let measuredBaseline = null
  let contextEdited = false

  for (const event of effectiveEvents) {
    if (event.type === 'usage') {
      if (!dropped.has(event.id)) {
        addUsageInto(state.usageActive, event.data.usage)
        const activeByModel = (state.usageActiveByModel[event.data.model] ||= emptyUsage())
        addUsageInto(activeByModel, event.data.usage)
        // only events that recorded the final request's size can drive the
        // context meter; older cumulative-only events would overstate it
        if (event.data.lastPrompt !== undefined) {
          state.lastPromptTokens = event.data.lastPrompt
          state.lastPromptModel = event.data.model
          measuredBaseline = { tokens: event.data.lastPrompt, mark: historyMark() }
          contextEdited = false
        }
      }
      continue
    }
    if (event.type === 'title') {
      state.title = event.data.text
      continue
    }
    // kept with the session it was given to, so a fork, which copies the
    // events, gets an address of its own
    if (event.type === 'peer_address') {
      state.peerAddress = { name: event.data.name, session: event.data.session }
      continue
    }
    if (dropped.has(event.id)) {
      if (event.type === 'peer_message' && event.data.direction === 'incoming') {
        state.peerMessages.set(event.data.id, { peer: event.data, item: null, eventId: event.id })
      }
      continue
    }

    switch (event.type) {
      case 'message':
        foldMessage(state, event)
        break
      case 'peer_message': {
        const peer = event.data
        const item = {
          kind: 'peer', direction: peer.direction, from: peer.from, to: peer.to,
          text: peer.message, status: peer.status || 'unknown', messageId: peer.id,
          ...(peer.direction === 'incoming' ? { read: false } : {}),
          eventId: event.id, at: event.at ?? null,
        }
        state.transcript.push(item)
        state.peerMessages.set(peer.id, { peer, item, eventId: event.id })
        break
      }
      case 'peer_delivery': {
        const entry = state.peerMessages.get(event.data.id)
        if (entry?.item) Object.assign(entry.item, { status: event.data.status, ...(event.data.error !== undefined ? { error: event.data.error } : {}) })
        break
      }
      case 'peer_consumed':
        for (const id of event.data.ids || []) {
          if (state.consumedPeerIds.has(id)) continue
          state.consumedPeerIds.add(id)
          const entry = state.peerMessages.get(id)
          if (entry?.peer.direction === 'incoming') state.deferredConsumedPeers.push(entry)
        }
        flushConsumedPeers(state)
        break
      case 'turn_transcript':
        for (const item of event.data.items || []) {
          const restored = { ...item, eventId: event.id, at: item.at ?? event.at ?? null }
          if (restored.kind === 'peer') {
            const entry = state.peerMessages.get(restored.messageId)
            if (entry?.peer.direction === 'incoming') continue
            if (entry?.item) {
              state.transcript = state.transcript.filter((candidate) => candidate !== entry.item)
              Object.assign(restored, { status: entry.item.status, error: entry.item.error })
              entry.item = restored
            }
          }
          state.transcript.push(restored)
          if (restored.kind === 'tool' && restored.callId) state.toolItems.set(restored.callId, restored)
        }
        break
      case 'tool_meta': {
        const item = state.toolItems.get(event.data.callId)
        if (item) Object.assign(item, event.data, { kind: 'tool', callId: item.callId })
        break
      }
      case 'interrupt': {
        const last = state.transcript.at(-1)
        if (last?.kind === 'assistant') last.interrupted = true
        if (last?.kind === 'tool' && last.status === 'running') last.status = 'interrupted'
        break
      }
      case 'model_switch':
        state.model = event.data.to
        break
      case 'speed':
        state.speed = event.data.to
        break
      case 'effort':
        state.effort = event.data.to
        break
      case 'color':
        state.color = event.data.value
        break
      case 'rewind':
        if (!canceledUndoTargets.has(event.id)) foldRewind(state, event)
        break
      case 'compact': {
        measuredBaseline = null
        contextEdited = false
        const { summary, keepFrom, sessionFile } = event.data
        if (keepFrom !== undefined || sessionFile) {
          const idx = keepFrom ? state.historyEventIds.indexOf(keepFrom) : -1
          const kept = idx >= 0 ? state.providerHistory.slice(idx) : []
          const keptIds = idx >= 0 ? state.historyEventIds.slice(idx) : []
          state.providerHistory = [
            { role: 'user', content: continuationMessage(summary, { sessionFile, recentKept: kept.length > 0 }) },
            ...kept,
          ]
          state.historyEventIds = [null, ...keptIds]
        } else {
          state.providerHistory = [
            { role: 'user', content: `[conversation summary]\n${summary}` },
            { role: 'assistant', content: 'Got it. Continuing from that summary.' },
          ]
          state.historyEventIds = [null, null]
        }
        state.openToolCalls.clear()
        for (const message of state.providerHistory) {
          for (const call of message.tool_calls || []) state.openToolCalls.add(call.id)
          if (message.role === 'tool') state.openToolCalls.delete(message.tool_call_id)
        }
        flushConsumedPeers(state)
        state.transcript.push({ kind: 'summary', source: 'compact', text: summary })
        state.lastPromptTokens = 0
        break
      }
      case 'tool_trim':
        contextEdited = true
        for (const callId of event.data.callIds || []) {
          state.trimmedToolIds.add(callId)
          state.toolTrimVersions.set(callId, event.data.version?.algorithm || 'tool-trim-v1')
        }
        state.lastPromptTokens = 0
        break
      case 'tool_restore':
        contextEdited = true
        for (const callId of event.data.callIds || []) state.trimmedToolIds.delete(callId)
        state.lastPromptTokens = 0
        break
      case 'clear':
        measuredBaseline = null
        contextEdited = false
        state.transcript = []
        state.providerHistory = []
        state.historyEventIds = []
        state.openToolCalls.clear()
        flushConsumedPeers(state)
        state.toolItems = new Map()
        state.trimmedToolIds = new Set()
        state.toolTrimVersions = new Map()
        state.lastPromptTokens = 0
        break
      case 'context_file':
        state.loadedContext.add(event.data.path)
        break
      case 'skill':
        state.transcript.push({ kind: 'skill', name: event.data.name })
        if (event.data.body) pushHistory(state, { role: 'user', content: `Follow the ${event.data.name} skill's instructions now.\n\n${event.data.body}` }, event.id)
        break
      case 'thoughts':
        state.transcript.push({ kind: 'thoughts', text: event.data.text })
        break
      case 'shell_note':
      case 'system_note': {
        pushHistory(state, { role: 'user', content: event.data.text }, event.id)
        const lines = event.data.text.split('\n').filter(Boolean)
        const agentCompletions = lines.filter((line) => /^Agent \d+ \(.+\) finished with status /.test(line))
        if (agentCompletions.length) {
          for (const text of agentCompletions) state.transcript.push({ kind: 'notice', text, agentCompletion: true })
        } else {
          state.transcript.push({ kind: 'notice', text: lines[0] || '' })
        }
        break
      }
    }
  }

  flushConsumedPeers(state)
  const consumedPeerIds = new Set(events.filter((event) => event.type === 'peer_consumed').flatMap((event) => event.data.ids || []))
  state.pendingPeerMessages = [...state.peerMessages.values()]
    .filter(({ peer }) => peer.direction === 'incoming' && !consumedPeerIds.has(peer.id))
    .map(({ peer }) => peer)
  const unread = state.transcript.filter(item => item.kind === 'peer' && item.direction === 'incoming' && !item.read)
  const unreadItems = new Set(unread)
  state.transcript = [...state.transcript.filter(item => !unreadItems.has(item)), ...unread]
  state.estimatedPromptTokens = contextEdited && measuredBaseline
    ? Math.max(0, measuredBaseline.tokens + historyTokens() - historyTokens(measuredBaseline.mark.history.slice(0, measuredBaseline.mark.length), measuredBaseline.mark.trimmed, measuredBaseline.mark.versions))
    : null
  const effectiveHistory = elideStaleToolResults(state.providerHistory)
  state.providerHistory = applyToolTrims(effectiveHistory, state.trimmedToolIds, state.toolTrimVersions, state.toolItems, toolResultArchive(events).references)
  annotateToolContext(state, state.providerHistory, state.trimmedToolIds)
  return state
}

export function userEntries(state) {
  const entries = []
  state.transcript.forEach((item, index) => {
    if (item.kind === 'user') entries.push({ text: item.text, content: item.content, index, eventId: item.eventId })
  })
  return entries
}

export function rewindStats(state, index) {
  const tail = state.transcript.slice(index)
  return {
    msgs: tail.length,
    edits: tail.filter((m) => m.kind === 'tool' && m.revert && m.status !== 'reverted'),
  }
}
