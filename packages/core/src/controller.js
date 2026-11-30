import { modelCredentials, subscriptionProvider } from './model-auth.js'
import { connectXAI, disconnectXAI } from './xai-auth.js'
import { loadXAIModels } from './xai-models.js'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { makeEvent } from './events.js'
import { createSession, createEphemeralSession, forkSession, openSession, loadSession, listSessions, deleteSession, deleteProjectSessions, appendSessionEvent, onSessionWriteError } from './session.js'
import { createWorktree, listWorktrees, removeWorktree } from './worktrees.js'
import { ownerRoot } from './paths.js'
import { createAgentContext, MCP_WAIT_MS } from './agent-context.js'
import { deriveState, userEntries, rewindStats } from './derive.js'
import { appendPrompt } from './history.js'
import { runTurn, summarizeText, compactHistory, compactProgress } from './agent.js'
import { createAgentManager } from './agents.js'
import { engineFor, releaseEngines } from './engines.js'
import { automaticPeerName, createPeers } from './peers.js'
import { runDeliberation, validateDeliberation, fillPrompt } from './deliberation.js'
import { deliberationsFromEvents } from './deliberation-history.js'
import { compactionPrompt, formatCompactSummary, summarySections, compactionKeepFrom } from './compaction.js'
import { completedToolCalls, retrieveToolResult, TOOL_TRIM_VERSION } from './tool-trimming.js'
import { createToolset } from './tools/index.js'
import { defaultTitle } from './tools/recorder.js'
import { scanUserTools } from './user-tools.js'
import { createSkillIndex } from './skills.js'
import { createCommandIndex } from './commands.js'
import { initPrompt } from './init.js'
import { revertEdits, reapplyEdits } from './rewind.js'
import { buildSystemPrompt } from './system-prompt.js'
import { memoryIndex } from './memory.js'
import { transcriptToMarkdown } from './export.js'
import { findModel, usageCost } from './models.js'
import { adhocModel } from './catalog.js'
import { writeConfig } from './config.js'
import { connectOpenAI, openaiCredentials, disconnectOpenAI } from './openai-auth.js'
import { agentScratchDir, ensureDir, sessionAttachmentsDir } from './paths.js'
import { loadCodexModels } from './codex-models.js'
import { fuzzyScore } from './fuzzy.js'
import { MAX_DELIBERATION_ROUNDS } from './deliberation.js'
import { buildUserContent, finalizeUserContent, inputTextFromContent, mediaTypeFor, stashImages } from './attachments.js'
import { settlePending } from './pending.js'

export const SPEED_LEVELS = [
  { key: 'standard', usage: '1x usage' },
  { key: 'fast', usage: '2.5x usage' },
]

export const EFFORT_LEVELS = [
  { key: null, desc: 'let the provider decide how much to think' },
  { key: 'low', desc: 'quick answers, minimal thinking' },
  { key: 'medium', desc: 'moderate thinking budget' },
  { key: 'high', desc: 'generous thinking budget' },
  { key: 'max', desc: 'maximum thinking budget' },
]

export const SESSION_COLORS = {
  red: '#f87171',
  orange: '#fb923c',
  yellow: '#facc15',
  green: '#6BE795',
  teal: '#2dd4bf',
  cyan: '#22d3ee',
  blue: '#60a5fa',
  purple: '#a78bfa',
  pink: '#f472b6',
  gray: '#9ca3af',
}

const AGENT_TOOLS = ['agent_start', 'agent_list', 'agent_collect', 'agent_cancel']
const CONTEXT_COLORS = ['#67b7ff', '#c792ea', '#f7c66a', '#f78c6c', '#6be795']

function createEmitter() {
  const listeners = new Map()
  return {
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
      return () => listeners.get(type)?.delete(fn)
    },
    emit(type, payload) {
      for (const fn of [...(listeners.get(type) || [])]) fn(payload)
    },
  }
}

// each of these takes the host's own wording when it gives one (boot.prompts), with {{placeholders}} filled in
function parallelPrompt(task, template) {
  if (template) return fillPrompt(template, { task })
  return `Use parallel agents for the following task: ${task}\n\nUse agent_start to delegate distinct, focused parts of the task to the configured worker model, as many as the task needs. Collect workers with agent_collect, critically evaluate their results, and synthesize the final response. When useful, use independent workers to check important disputed or weak conclusions. Do not delegate final synthesis. Do not emit progress updates while agents run; Pico displays agent activity automatically.`
}

function deliberatePrompt(decision, rounds, template) {
  const withRounds = rounds ? ` and rounds set to ${rounds}` : ''
  if (template) return fillPrompt(template, { decision, rounds: withRounds })
  return `Deliberate on the following decision: ${decision}\n\nImmediately call deliberate with a self-contained brief${withRounds}. Do not research first, start ordinary agents, or approximate the deliberation yourself. The deliberation participants own all supporting research.`
}

function workerSystemPrompt(scratchpad, template) {
  if (template) return fillPrompt(template, { scratchpad })
  return `You are an isolated worker operating in the user's real project. Complete only the assigned task and do not ask the user questions. You may read, modify, and test project files. Put disposable scripts, generated data, experiments, and temporary package installs in your session-persistent scratchpad at ${scratchpad}, also available as $PICO_SCRATCHPAD. Use primary sources where possible, distinguish evidence from inference, and return a concise self-contained result.`
}

function participantSystemPrompt(scratchpad, template) {
  if (template) return fillPrompt(template, { scratchpad })
  return `You are one participant in an isolated, bounded deliberation. Research actively with project and web tools, prefer primary sources, and distinguish evidence from inference. Do not ask the user questions or modify project files. Your persistent scratchpad is ${scratchpad}.`
}

function shellRuntime(shell) {
  const secs = Math.max(0, Math.round(((shell.endedAt || Date.now()) - shell.startedAt) / 1000))
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`
}

function errorText(err, limit) {
  return String(err?.message || err).slice(0, limit)
}

export function createController({ boot, run = runTurn, compactRun = compactHistory, peerDirectory } = {}) {
  if (!Object.hasOwn(boot, 'participantAModel')) boot.participantAModel = boot.proposerModel ?? null
  if (!Object.hasOwn(boot, 'participantBModel')) boot.participantBModel = boot.reviewerModel ?? null
  const { on, emit } = createEmitter()

  const state = {
    session: null,
    events: [],
    persisted: 0,
    derived: deriveState([]),
    model: boot.initialModel,
    defaultModel: boot.initialModel,
    effort: boot.initialEffort,
    defaultEffort: boot.initialEffort,
    speedDefaults: { ...boot.speedDefaults },
    speed: boot.speedDefaults?.[boot.initialModel.name] === 'fast' ? 'fast' : 'standard',
    busy: false,
    compacting: false,
    // MCP servers a starting turn waits for, by name
    awaitingMcp: [],
    compactOutcome: null,
    compactStatus: null,
    turnPhase: 'idle',
    startedAt: 0,
    overlay: [],
    streaming: null,
    liveUsage: null,
    queued: [],
    expedited: [],
    views: [],
    sent: [],
    question: null,
    rewindUndo: null,
    attachments: new Map(),
    imageCount: 0,
    activityVersion: 0,
    held: false,
    peerPaused: false,
    peerConnection: null,
    peerError: null,
  }

  let abort = null
  let sendAfterToolTriggered = false
  let nextParallelTurn = false
  let pendingSystemNotes = []
  const warnedTools = new Set()

  const changed = () => {
    peers.setStatus(state.held || state.peerPaused ? 'paused' : state.busy ? 'busy' : 'idle')
    emit('change', state)
  }
  const flash = (message) => emit('flash', message)

  let preparingTurn = false
  let preparation = Promise.resolve()
  let peerTransition = false
  let peerOperations = Promise.resolve()
  let shuttingDown = false
  let peerWakeScheduled = false
  const peerWrites = new Set()
  const incomingPeers = new Map()
  const peers = createPeers({
    directory: peerDirectory,
    // a host's way to sessions on other machines, read when used
    bridge: boot.peerBridge ? { list: (self) => boot.peerBridge.list(self), deliver: (envelope) => boot.peerBridge.deliver(envelope) } : null,
    onMessage: async (message) => {
      const session = state.session
      if (shuttingDown || peerTransition || !session || session.id !== message.to.id || peers.identity?.id !== session.id) throw new Error('recipient session is disconnected')
      if (boot.ephemeral) throw new Error('peer delivery requires a saved session')
      const duplicate = state.events.find((event) => event.type === 'peer_message' && event.data.id === message.id)
      if (duplicate) {
        if (duplicate.data.from.id !== message.from.id || duplicate.data.message !== message.message) throw new Error('message ID reused with different content')
        return
      }
      const incoming = incomingPeers.get(message.id)
      if (incoming) {
        if (incoming.from.id !== message.from.id || incoming.message !== message.message) throw new Error('message ID reused with different content')
        return incoming.write
      }
      if (pendingPeers().length + peerWrites.size >= 100) throw new Error('recipient inbox is full')
      const write = appendPeer(message, 'incoming', 'delivered')
      incomingPeers.set(message.id, { ...message, write })
      try { await write } finally { incomingPeers.delete(message.id) }
      schedulePeerWake()
    },
    onSend: async (message) => {
      if (peerTransition || state.session?.id !== message.from.id) throw new Error('sender session changed')
      await appendPeer(message, 'outgoing', 'sending')
    },
    onDelivery: async (delivery) => {
      const event = makeEvent('peer_delivery', delivery)
      await state.session.append(event, { strict: true })
      state.events.push(event)
      state.persisted = state.events.length
      state.overlay = state.overlay.map((item) => item.kind === 'peer' && item.messageId === delivery.id ? { ...item, ...delivery } : item)
      reDerive()
      await state.session?.flush()
    },
  })

  async function appendPeer(message, direction, status) {
    const session = state.session
    const event = makeEvent('peer_message', { ...message, direction, status })
    const write = (async () => {
      await session.append(event, { strict: true })
      if (state.session !== session) return
      state.events.push(event)
      state.persisted = state.events.length
      reDerive()
      if (state.busy && !state.compacting && direction === 'outgoing') {
        const items = [...state.overlay]
        flushStream(items)
        const item = state.derived.transcript.findLast((item) => item.kind === 'peer' && item.messageId === message.id)
        items.push(item)
        set({ overlay: items })
      }
    })()
    peerWrites.add(write)
    try { await write } finally { peerWrites.delete(write) }
  }

  function pendingPeers() {
    return state.derived.pendingPeerMessages.filter((message) => message.to.id === state.session?.id)
  }

  function schedulePeerWake() {
    if (peerWakeScheduled || shuttingDown) return
    peerWakeScheduled = true
    setImmediate(() => {
      peerWakeScheduled = false
      if (shuttingDown || peerTransition || peerWrites.size || preparingTurn || state.busy || state.held || state.peerPaused || !peers.identity || !pendingPeers().length) return
      runAgentTurn().catch((error) => { abort = null; set({ busy: false, turnPhase: 'idle', peerPaused: true }); flash(`peer response failed: ${errorText(error, 120)}`) })
    })
  }

  function transitionPeerSession(action) {
    return (...args) => {
      const result = peerOperations.then(async () => {
        if (preparingTurn) {
          if (action !== shutdown) return flash('finish or interrupt the current turn first')
          shuttingDown = true
          await preparation
        }
        peerTransition = true
        try {
          await Promise.allSettled(peerWrites)
          return await action(...args)
        } finally {
          peerTransition = false
          flushSystemNotes()
        }
      })
      peerOperations = result.catch(() => {})
      return result
    }
  }

  async function disconnectPeers() {
    await Promise.allSettled(peerWrites)
    await peers.disconnect()
    set({ peerConnection: null, peerError: null })
  }

  // every saved session is reachable by peers at an address: the one it
  // was first given, kept in the session, or else an automatic one from its
  // folder and id, longer only when that is taken; the title the person
  // gave it rides along, shared by any number of sessions
  async function connectAutomatic() {
    const id = state.session.id
    const title = state.derived.title || null
    const kept = state.derived.peerAddress?.session === id ? state.derived.peerAddress.name : null
    let identity = null
    if (kept) {
      try {
        identity = await peers.connect({ id, name: kept, title, cwd: boot.cwd })
      } catch (error) {
        if (error.code !== 'PEER_NAME_TAKEN') throw error
      }
    }
    for (let length = 2; !identity; length++) {
      try {
        identity = await peers.connect({ id, name: automaticPeerName(boot.root, id, length), title, cwd: boot.cwd })
      } catch (error) {
        if (error.code !== 'PEER_NAME_TAKEN' || length >= 32) throw error
      }
    }
    if (identity.name !== kept) await keepAddress(identity.name)
    return identity
  }

  async function keepAddress(name) {
    const event = makeEvent('peer_address', { name, session: state.session.id })
    await state.session.append(event, { strict: true })
    state.events.push(event)
    state.persisted = state.events.length
    reDerive()
  }

  // a chosen address in place of the automatic one, as a host gives a
  // session it runs for a purpose; false when another session holds it
  async function claimAddress(name) {
    if (boot.ephemeral) return false
    ensureSession()
    await state.session.flush()
    try {
      const identity = await peers.connect({ id: state.session.id, name, title: state.derived.title || null, cwd: boot.cwd })
      if (state.derived.peerAddress?.name !== name || state.derived.peerAddress?.session !== state.session.id) await keepAddress(name)
      set({ peerConnection: identity, peerError: null })
      return true
    } catch (error) {
      if (error.code === 'PEER_NAME_TAKEN') return false
      throw error
    }
  }

  async function reconnectPeers() {
    if (!state.session || boot.ephemeral) return
    try {
      const identity = await connectAutomatic()
      set({ peerConnection: identity, peerError: null })
    } catch (error) {
      set({ peerConnection: null, peerError: error.message })
      flash(`peer disconnected: ${error.message}`)
    }
  }

  function set(patch) {
    Object.assign(state, patch)
    changed()
  }

  function bumpActivity() {
    set({ activityVersion: state.activityVersion + 1 })
  }

  function persist(event) {
    state.events.push(event)
    if (state.session) {
      state.session.append(event)
      state.persisted = state.events.length
    }
  }

  function ensureSession() {
    if (!state.session) {
      state.session = (boot.ephemeral ? createEphemeralSession : createSession)({ cwd: boot.cwd, root: boot.root })
      // the file exists from this moment; anyone tracking open sessions
      // by file needs to hear about it
      emit('session', state.session)
      if (!boot.ephemeral) reconnectPeers()
    }
    if (!state.events.some(event => event.type === 'speed')) {
      state.events.push(makeEvent('speed', { to: state.speed }))
    }
    while (state.persisted < state.events.length) {
      state.session.append(state.events[state.persisted])
      state.persisted++
    }
  }

  function reDerive() {
    state.derived = deriveState(state.events)
    emit('derived', state.derived)
    changed()
  }

  async function subscriptionAuth() {
    if (!subscriptionProvider(state.model.provider)) return { auth: null, ok: true }
    const auth = await modelCredentials(state.model).catch(() => null)
    if (!auth) flash('error: subscription models need a sign-in (/connect)')
    return { auth, ok: !!auth }
  }

  const agentText = new Map()
  function flushAgentText(agent) {
    const text = agentText.get(agent.id)
    agentText.delete(agent.id)
    if (text?.trim()) persist(makeEvent('agent_event', { agentId: agent.id, event: { type: 'content', content: text } }))
  }
  const agents = createAgentManager({
    concurrency: 8,
    defaults: () => ({ model: boot.researchModel }),
    // the models a worker can be started on instead of the default, when one is asked for by name
    models: () => boot.models.filter((m) => m.available !== false).map((m) => m.name),
    onChange: bumpActivity,
    onCreate: (agent) => persist(makeEvent('agent_start', { agentId: agent.id, description: agent.description, prompt: agent.prompt, model: agent.model, role: agent.role, sessionId: agent.sessionId, sessionFile: agent.sessionFile, tools: agent.tools, ...(agent.callId ? { callId: agent.callId } : {}), ...(agent.external ? { external: true } : {}) })),
    // what an agent wrote between its steps is saved as one message each time a step begins or it finishes, so a
    // restored agent reads in the order it happened: a message, its steps, the next message
    onEvent: (agent, event) => {
      if (event.type === 'content' && event.content) { agentText.set(agent.id, (agentText.get(agent.id) ?? '') + event.content); return }
      if (event.type === 'tool_executing') flushAgentText(agent)
      if (['tool_executing', 'tool_complete', 'tool_error', 'usage'].includes(event.type)) persist(makeEvent('agent_event', { agentId: agent.id, event }))
    },
    onFinish: (agent) => {
      flushAgentText(agent)
      persist(makeEvent('agent_result', { agentId: agent.id, result: agent.result, usage: agent.usage, interrupted: agent.status === 'cancelled', error: agent.error }))
      // an external agent's result already went to whatever ran it
      if (agent.external) return
      noteSystem(`Agent ${agent.id} (${agent.description}) finished with status ${agent.status}. Its result is ready. Call agent_collect with id ${agent.id} before finishing your response.`, { wake: true, agentId: agent.id, sessionId: agent.sessionId, sessionFile: agent.sessionFile })
    },
    // this closure outlives any single boot: /connect and project switches
    // both replace boot fields, so it reads the live boot every run
    run: async (agent, signal, onStream) => {
      const worker = boot.models.find((m) => m.name === agent.model)
      if (!worker || worker.available === false) throw new Error(`research model unavailable: ${agent.model}`)
      const auth = await modelCredentials(worker)
      const sessionId = state.session?.id
      if (!sessionId) throw new Error('worker requires an active session')
      const scratchpad = ensureDir(agentScratchDir(boot.root, sessionId, agent.id))
      const scan = await refreshProjectIndexes()
      const context = await createAgentContext(boot, { userTools: scan.tools, isolated: true, instructions: workerSystemPrompt(scratchpad, boot.prompts?.parallel?.worker) })
      const { tools, recorder } = createToolset({
        ...context.tools,
        env: { ...boot.env, PICO_SCRATCHPAD: scratchpad },
        sessionId,
        sessionFile: state.session?.file,
        signal,
        maxToolCalls: 30,
        allowNames: agent.tools?.length ? agent.tools : undefined,
      })
      return runTurn({
        history: [{ role: 'user', content: agent.prompt }],
        tools,
        recorder,
        modelName: worker.name,
        effort: worker.effort ? 'low' : null,
        ...(worker.provider === 'codex' && { speed: 'standard' }),
        auth,
        system: context.system,
        signal,
        onStream,
      })
    },
  })

  // a running deliberation's current speaker streams into this buffer; it
  // is never persisted, the turn event carries the settled text
  const liveDeliberations = new Map()

  const deliberations = {
    run: async ({ brief, rounds, signal }) => {
      const options = validateDeliberation({ brief, rounds })
      brief = options.brief
      rounds = options.rounds
      const existingIds = deliberationsFromEvents(state.events).map((item) => Number(item.deliberationId)).filter(Number.isFinite)
      const id = String(Math.max(0, ...existingIds) + 1)
      const roleModel = (role) => (role === 'participant-a' ? boot.participantAModel : role === 'participant-b' ? boot.participantBModel : null) || boot.deliberationModel || boot.participantAModel || boot.participantBModel
      const roleWorkers = {}
      const roleAuths = {}
      for (const part of ['participant-a', 'participant-b', 'synthesizer']) {
        const name = roleModel(part)
        const found = boot.models.find((m) => m.name === name)
        if (!found || found.available === false) throw new Error(`deliberation model unavailable: ${name}`)
        roleWorkers[part] = found
        roleAuths[part] = await modelCredentials(found)
      }
      const sessionId = state.session?.id
      if (!sessionId) throw new Error('deliberation requires an active session')
      persist(makeEvent('deliberation_start', { deliberationId: id, brief, rounds, model: roleModel('synthesizer'), models: { participantA: roleModel('participant-a'), participantB: roleModel('participant-b') } }))
      bumpActivity()
      const live = { turns: {} }
      liveDeliberations.set(id, live)
      const speak = (role, round, parallelGroup) => (event) => {
        const key = `${role}:${round}`
        if (event.type === 'content') {
          const current = live.turns[key] || { role, round, text: '', ...(parallelGroup ? { parallelGroup } : {}) }
          live.turns[key] = { ...current, text: current.text + event.content }
          bumpActivity()
        } else if (event.type === 'tool_calls_ready' && live.turns[key]?.text) {
          live.turns[key] = { ...live.turns[key], text: '' }
          bumpActivity()
        }
      }

      const persistDeliberation = (event) => {
        persist(event)
        bumpActivity()
      }

      const runWorker = async ({ history, role, tools: enabled = true, onStream, workerSignal = signal }) => {
        const scratchpad = ensureDir(agentScratchDir(boot.root, sessionId, `deliberation-${id}-${role}`))
        const scan = await refreshProjectIndexes()
        const context = await createAgentContext(boot, { userTools: scan.tools, isolated: true, instructions: participantSystemPrompt(scratchpad, boot.prompts?.deliberation?.participant) })
        const toolset = createToolset({
          ...context.tools,
          env: { ...boot.env, PICO_SCRATCHPAD: scratchpad },
          sessionId,
          sessionFile: state.session?.file,
          signal: workerSignal,
          maxToolCalls: 30,
          allowNames: enabled ? undefined : [],
        })
        return runTurn({
          history,
          tools: toolset.tools,
          recorder: toolset.recorder,
          modelName: roleWorkers[role].name,
          effort: roleWorkers[role].effort ? 'low' : null,
          ...(roleWorkers[role].provider === 'codex' && { speed: 'standard' }),
          auth: roleAuths[role],
          system: context.system,
          signal: workerSignal,
          onStream,
        })
      }

      const result = await runDeliberation({
        brief,
        rounds,
        signal,
        prompts: boot.prompts?.deliberation ?? {},
        runParticipant: ({ history, role, round, parallelGroup, signal: workerSignal }) => {
          live.turns[`${role}:${round}`] = { role, round, text: '', ...(parallelGroup ? { parallelGroup } : {}) }
          bumpActivity()
          return runWorker({
            workerSignal,
            history,
            role,
            onStream: (event) => {
              speak(role, round, parallelGroup)(event)
              if (['tool_executing', 'tool_complete', 'tool_error'].includes(event.type)) {
                persistDeliberation(makeEvent('deliberation_event', { deliberationId: id, role, round, parallelGroup, event }))
              }
            },
          })
        },
        runSynthesis: ({ history }) => runWorker({ history, role: 'synthesizer', tools: false, onStream: speak('synthesis', null) }),
        onEvent: (event) => {
          delete live.turns[`${event.role}:${event.round}`]
          persistDeliberation(makeEvent('deliberation_turn', { deliberationId: id, ...event }))
        },
      }).finally(() => liveDeliberations.delete(id))
      persistDeliberation(makeEvent('deliberation_result', { deliberationId: id, result: result.result, usage: result.usage, interrupted: result.interrupted, error: result.error }))
      if (result.error) throw new Error(result.error)
      return {
        deliberationId: id,
        synthesis: result.result,
        interrupted: result.interrupted,
        review: 'The full deliberation transcript and tool activity are available in the session activity panel.',
      }
    },
  }

  const unsubscribeWriteError = onSessionWriteError((err, file) => {
    if (state.session?.file === file) flash(`session not saved: ${errorText(err, 80)}`)
  })
  boot.setMcpNotify(() => emit('mcp', boot.mcp.list()))
  boot.setShellsNotify(() => emit('shells'))
  boot.setWakeupsNotify(() => emit('shells'))
  boot.setGitNotify(() => emit('git'))
  boot.setWakeupsFire((wakeup) => {
    flash(`wake-up ${wakeup.id} fired`)
    noteSystem(`[system notification] scheduled wake-up ${wakeup.id} fired. Note to self: ${wakeup.note}`, { wake: true })
  })
  boot.setShellsExit((shell) => {
    if (shell.killedBy === 'model') {
      flash(`shell ${shell.id} killed`)
      return
    }
    if (shell.killedBy === 'user') {
      flash(`shell ${shell.id} killed`)
      noteSystem(`[system notification] the user manually killed background shell ${shell.id} (${shell.description || shell.command}) from the shells panel (SIGTERM). This was deliberate; do not restart it unless asked.`, { wake: false, duringTurn: true, sessionId: shell.sessionId, sessionFile: shell.sessionFile })
      return
    }
    flash(`shell ${shell.id} exited · code ${shell.exitCode}`)
    const tail = boot.shells.output(shell.id, { tail: 30 }).output
    noteSystem(
      `[system notification] background shell ${shell.id} (${shell.description || shell.command}) exited with code ${shell.exitCode} after ${shellRuntime(shell)}.` +
        (tail ? `\nRecent output:\n${tail}` : ''),
      { wake: true, duringTurn: true, sessionId: shell.sessionId, sessionFile: shell.sessionFile },
    )
  })

  // a note for a session that has not started yet waits for its first
  // message; `ensure` starts the session now so the note is persisted and
  // in view before the first turn, not after it
  function noteSystem(text, { wake, agentId, duringTurn = false, ensure = false, sessionId = state.session?.id, sessionFile = state.session?.file } = {}) {
    if (ensure && !state.session && !state.busy) ensureSession()
    pendingSystemNotes.push({ text, wake, agentId, duringTurn, sessionId: sessionId ?? state.session?.id, sessionFile: sessionFile ?? state.session?.file })
    flushSystemNotes()
  }

  function discardCollectedAgentNotes(agentIds) {
    const collected = new Set(agentIds.map(String))
    pendingSystemNotes = pendingSystemNotes.filter((note) => !collected.has(String(note.agentId)))
  }

  function isTurnNote(note) {
    return note.duringTurn && !!state.session && (!note.sessionId || note.sessionId === state.session.id)
  }

  // a turn cut short to deliver notes has to resume, so the notes it
  // stopped for wake the next turn even if they would not on their own
  function claimTurnNotes() {
    if (!pendingSystemNotes.some(isTurnNote)) return false
    pendingSystemNotes = pendingSystemNotes.map((note) => isTurnNote(note) ? { ...note, wake: true } : note)
    return true
  }

  function takeTurnNotes(signal) {
    if (signal.aborted || state.held || peerTransition || shuttingDown || !state.session || state.expedited.length || state.views.length) return []
    const current = pendingSystemNotes.filter(isTurnNote)
    if (!current.length) return []
    const taken = new Set(current)
    pendingSystemNotes = pendingSystemNotes.filter((note) => !taken.has(note))
    return [{ role: 'user', content: current.map((note) => note.text).join('\n\n') }]
  }

  function flushSystemNotes() {
    schedulePeerWake()
    if (!pendingSystemNotes.length || state.busy || state.held || peerTransition || shuttingDown || !state.session) return
    pendingSystemNotes = pendingSystemNotes.filter((note) => !note.agentId || !agents.get(note.agentId)?.collectedAt)
    const currentSessionId = state.session.id
    const current = pendingSystemNotes.filter((note) => !note.sessionId || note.sessionId === currentSessionId)
    const elsewhere = pendingSystemNotes.filter((note) => note.sessionId && note.sessionId !== currentSessionId)
    pendingSystemNotes = []
    for (const notes of Map.groupBy(elsewhere, (note) => note.sessionId).values()) {
      const sessionFile = notes.find((note) => note.sessionFile)?.sessionFile
      if (sessionFile) appendSessionEvent(sessionFile, makeEvent('system_note', { text: notes.map((n) => n.text).join('\n\n') }))
    }
    if (!current.length) return
    persist(makeEvent('system_note', { text: current.map((n) => n.text).join('\n\n') }))
    reDerive()
    if (current.some((n) => n.wake)) runAgentTurn()
  }

  function hold(held) {
    set({ held })
    if (!held) flushSystemNotes()
    schedulePeerWake()
  }

  function flushStream(items) {
    if (state.streaming) items.push({ kind: 'assistant', text: state.streaming })
    state.streaming = null
  }

  // the messages sent to be answered aloud that wait for a turn, by text,
  // counted, since the waiting messages are kept as text; a turn made of
  // waiting messages is spoken when any of them was
  let spokenWaiting = new Map()
  function waitSpoken(text) {
    spokenWaiting.set(text, (spokenWaiting.get(text) ?? 0) + 1)
  }
  function takeSpoken(messages) {
    let any = false
    for (const text of messages) {
      const count = spokenWaiting.get(text)
      if (!count) continue
      any = true
      if (count > 1) spokenWaiting.set(text, count - 1)
      else spokenWaiting.delete(text)
    }
    return any
  }

  async function persistUserMessage(text, { viewed = false, spoken = false } = {}) {
    // a view label carries the image's path; only user text is scanned
    // for paths, or the viewed image would attach twice
    const { content: built } = viewed ? buildUserContent(text, state.attachments) : finalizeUserContent(text, state.attachments)
    ensureSession()
    const content = state.session.file ? await stashImages(built, sessionAttachmentsDir(boot.root, state.session.id)) : built
    persist(makeEvent('message', { message: { role: 'user', content }, ...(viewed ? { origin: 'view' } : {}), ...(spoken && !viewed ? { spoken: boot.prompts?.spoken?.trim() || true } : {}) }))
  }

  // each /name in a message that names a skill: the skill's instructions follow the message, and the transcript says
  // which skill was followed
  async function loadNamedSkills(text) {
    for (const name of new Set([...text.matchAll(/(^|\s)\/([\w-]+)(?=\s|$)/g)].map((m) => m[2]))) {
      const body = await boot.skills.load(name).catch(() => null)
      if (body) persist(makeEvent('skill', { name, source: 'user', body }))
    }
  }

  async function executeTurn(text, { views = [], spoken = false } = {}) {
    if (shuttingDown) return
    preparingTurn = true
    let prepared
    preparation = new Promise(resolve => { prepared = resolve })
    const session = state.session
    try {
      for (const view of views) await persistUserMessage(view, { viewed: true })
      if (text) {
        await persistUserMessage(text, { spoken })
        await loadNamedSkills(text)
      }
      reDerive()
      preparingTurn = false
      prepared()
      await runAgentTurn()
    } catch (error) {
      if (!session || session === state.session) {
        abort = null
        set({ busy: false, turnPhase: 'idle', peerPaused: true })
        flash(`error: ${errorText(error, 120)}`)
      }
    } finally {
      preparingTurn = false
      prepared()
      schedulePeerWake()
    }
  }

  function takePending() {
    const next = [...state.expedited, ...state.queued]
    set({ expedited: [], queued: [] })
    return next
  }

  async function compact(instructions = '', { automatic = false } = {}) {
    if (state.busy || state.compacting || peerTransition) return flash('finish or interrupt the current turn first')
    const current = state.derived
    if (current.providerHistory.length < 4) return flash('nothing to compact yet')

    const controller = new AbortController()
    abort = controller
    set({ busy: true, compacting: true, compactStatus: null, compactOutcome: null, startedAt: Date.now() })

    const { auth, ok } = await subscriptionAuth()
    if (!ok) {
      abort = null
      set({ compacting: false, busy: false })
      return
    }

    const keepFrom = compactionKeepFrom(current, state.model.context)
    let streamed = ''
    try {
      const raw = await (engineFor(state.model)?.compact ?? compactRun)({
        history: current.providerHistory,
        modelName: state.model.name,
        ...(state.model.provider === 'codex' && { speed: speedApplies() ? state.speed : 'standard' }),
        auth,
        prompt: compactionPrompt(instructions),
        signal: controller.signal,
        onStream: (event) => {
          if (event.type !== 'content') return
          streamed += event.content
          set({ compactStatus: compactProgress(streamed) })
        },
      })
      controller.signal.throwIfAborted()
      const summary = formatCompactSummary(raw)
      if (!summary) throw new Error('empty summary')
      if (summarySections(summary) < 5) throw new Error('malformed summary, conversation left untouched')
      persist(makeEvent('compact', { summary, keepFrom, sessionFile: state.session?.file || null }))
      reDerive()
      set({ compactOutcome: 'done' })
      flash('compacted · recent messages kept verbatim')
      if (automatic) {
        noteSystem(
          '[system notification] this conversation was automatically compacted to free context. Continue any unfinished work from where you left off. If the task is already complete or you are waiting for user input, stop. Do not recap or acknowledge the compaction.',
          { wake: true },
        )
      }
    } catch (err) {
      set({ compactOutcome: controller.signal.aborted ? 'cancelled' : 'failed' })
      if (controller.signal.aborted) flash('compaction cancelled')
      else flash(`compact failed: ${errorText(err, 100)}`)
    } finally {
      abort = null
      set({ compacting: false, compactStatus: null, busy: false })
    }

    if (state.expedited.length > 0 || state.queued.length > 0 || state.views.length > 0) {
      const settled = settlePending({ ...state, interrupted: controller.signal.aborted })
      set({ expedited: [], queued: settled.queued, views: [] })
      if (settled.recall.length > 0) { takeSpoken(settled.recall); emit('input', settled.recall.join('\n')) }
      else {
        executeTurn(settled.messages.join('\n'), { views: settled.views, spoken: takeSpoken(settled.messages) })
        return
      }
    }
    flushSystemNotes()
  }

  function maybeAutoCompact() {
    if (boot.autoCompact === false || engineFor(state.model)?.autoCompact === false || state.busy || state.compacting) return
    const limit = state.model.context
    const used = state.derived.lastPromptTokens
    if (!limit || !used || state.derived.lastPromptModel !== state.model.name) return
    const ratio = used / limit
    if (ratio >= 0.85) {
      flash(`context ${Math.round(ratio * 100)}% full · auto-compacting`)
      compact('', { automatic: true })
    }
  }

  // what an engine (engines.js) is told about the session it runs a turn for
  function engineHost(engine, context) {
    return {
      // pico's memories, which an engine's model keeps in place of its own
      memoryIndexText: context.memoryIndexText ?? '',
      sessionId: state.session?.id ?? null,
      cwd: boot.cwd,
      env: boot.env,
      contextFiles: boot.startupContext?.files ?? [],
      engineState: savedEngineState(engine),
      // the pico tools this engine's model is not offered, when the host decides that in place of the engine
      ownTools: boot.engineOwnTools?.[engine.name] ?? null,
      // subagents the engine runs itself, shown in the activity list
      subagents: { start: (options) => agents.track({ ...options, sessionId: state.session?.id, sessionFile: state.session?.file }) },
    }
  }

  function savedEngineState(engine) {
    return state.events.findLast((event) => event.type === 'engine_state' && event.data.engine === engine.name)?.data.state ?? null
  }

  async function refreshProjectIndexes() {
    boot.skills = await createSkillIndex(boot.root, { host: boot.hostSkills ?? [] }).catch(() => boot.skills) ?? boot.skills
    boot.commands = await createCommandIndex(boot.root).catch(() => boot.commands) ?? boot.commands
    const scan = await scanUserTools({ cwd: boot.cwd, root: boot.root }).catch(() => ({ tools: [], errors: [] }))
    for (const failure of scan.errors) {
      const key = `${failure.file}:${failure.error}`
      if (warnedTools.has(key)) continue
      warnedTools.add(key)
      flash(`tool skipped: ${failure.file.split('/').pop()} · ${failure.error}`)
    }
    return scan
  }

  function askUser(questions) {
    return new Promise((resolve) => {
      set({ question: { questions, resolve } })
      emit('question', state.question)
    })
  }

  function updateOverlay(fn) {
    state.overlay = fn(state.overlay)
    changed()
  }

  function onToolUpdate(pending) {
    if (pending.name !== 'bash') return
    updateOverlay((items) => items.map((item) =>
      item.kind === 'tool' && item.callId === pending.callId
        ? { ...item, fullOutput: pending.fullOutput, outputLineStart: pending.outputLineStart, outputLineCount: pending.outputLineCount }
        : item,
    ))
  }

  function streamHandler(recorder, controller) {
    return (event) => {
      // a host that relays a turn as it happens (pico's ACP server) hears every event, whichever model runs it
      boot.onTurnEvent?.(event, recorder)
      if (event.type === 'thinking') {
        updateOverlay((items) => {
          const next = [...items]
          flushStream(next)
          const last = next.at(-1)
          // when the thinking began and when its latest piece came, so a transcript can say how long it went on
          if (last?.kind === 'thoughts') { last.text += event.content; last.endedAt = Date.now() }
          else next.push({ kind: 'thoughts', text: event.content, startedAt: Date.now(), endedAt: Date.now() })
          return next
        })
        set({ turnPhase: 'thinking' })
      } else if (event.type === 'content') {
        set({ turnPhase: 'responding', streaming: (state.streaming || '') + event.content })
      } else if (event.type === 'usage' || event.type === 'usage_estimate') {
        const base = state.derived.usageActive
        set({ liveUsage: {
          promptTokens: base.promptTokens + (event.usage.promptTokens || 0),
          completionTokens: base.completionTokens + (event.usage.completionTokens || 0),
          totalTokens: base.totalTokens + (event.usage.totalTokens || 0),
          cachedTokens: base.cachedTokens + (event.usage.cachedTokens || 0),
          thoughtTokens: base.thoughtTokens + (event.usage.thoughtTokens || 0),
        } })
      } else if (event.type === 'tool_calls_ready') {
        set({ turnPhase: 'tools' })
        updateOverlay((items) => {
          const next = [...items]
          flushStream(next)
          return next
        })
      } else if (event.type === 'tool_executing') {
        updateOverlay((items) => {
          const next = [...items]
          flushStream(next)
          let args = {}
          try {
            args = JSON.parse(event.call.function.arguments)
          } catch {}
          next.push({
            kind: 'tool',
            callId: event.call.id,
            name: event.call.function.name,
            args,
            description: args.description,
            title: defaultTitle(event.call.function.name, args),
            titleLang: event.call.function.name === 'bash' ? 'bash' : null,
            status: 'running',
            startedAt: Date.now(),
          })
          return next
        })
      } else if (event.type === 'tool_complete' || event.type === 'tool_error') {
        boot.git.refresh()
        // an engine may finish calls out of order, so match by id
        const entry = recorder.entries.findLast((candidate) => candidate.callId === event.call.id)
        updateOverlay((items) =>
          items.map((item) =>
            item.kind === 'tool' && item.callId === event.call.id
              ? { ...item, ...(entry?.callId === event.call.id ? entry : {}), kind: 'tool', status: entry?.status || 'done' }
              : item,
          ),
        )
        const canDeliver = !state.held && !state.peerPaused && !peerTransition && !shuttingDown
        const notified = canDeliver && (claimTurnNotes() || pendingPeers().length > 0)
        if (state.expedited.length > 0 || state.views.length > 0 || notified) {
          sendAfterToolTriggered = true
          controller.abort()
        }
      }
    }
  }

  async function runAgentTurn() {
    try { await performAgentTurn() } catch (error) {
      abort = null
      set({ busy: false, turnPhase: 'idle', peerPaused: true })
      flash(`error: ${errorText(error, 120)}`)
    }
  }

  async function performAgentTurn() {
    if (state.busy || peerTransition || shuttingDown) return
    // a /parallel turn: the main agent only delegates
    const parallelTurn = nextParallelTurn
    nextParallelTurn = false
    const controller = new AbortController()
    abort = controller
    emit('turn', 'start')
    set({ busy: true, turnPhase: 'responding', startedAt: Date.now(), liveUsage: null })

    const { auth, ok } = await subscriptionAuth()
    if (!ok) {
      set({ turnPhase: 'idle', busy: false, peerPaused: true })
      flushSystemNotes()
      return
    }

    const { tracker } = boot
    const loadedBefore = new Set(tracker.loaded)
    const userToolScan = await refreshProjectIndexes()
    const starting = boot.mcp.starting()
    if (starting.length) {
      set({ awaitingMcp: starting })
      await boot.mcp.ready(MCP_WAIT_MS)
      set({ awaitingMcp: [] })
    }
    const context = await createAgentContext(boot, { userTools: userToolScan.tools })
    const { tools, recorder } = createToolset({
      ...context.tools,
      toolResult: (id) => retrieveToolResult(state.events, id),
      sessionId: state.session?.id,
      sessionFile: state.session?.file,
      wakeups: boot.wakeups,
      peers: peers.identity ? peers : null,
      agents: boot.researchModel ? agents : null,
      deliberations: boot.deliberationModel || (boot.participantAModel && boot.participantBModel) ? deliberations : null,
      onAgentsCollected: discardCollectedAgentNotes,
      askUser,
      signal: controller.signal,
      allowNames: parallelTurn ? AGENT_TOOLS : undefined,
      // the tools the host turned off for this model, read at every turn
      denyNames: typeof boot.disabledTools === 'function' ? boot.disabledTools(state.model) : boot.disabledTools,
      onToolUpdate,
      viewer: state.model.vision === false ? null : { deliver: deliverImage },
    })

    await Promise.allSettled(peerWrites)
    if (controller.signal.aborted || shuttingDown) {
      abort = null
      set({ busy: false, turnPhase: 'idle', peerPaused: true })
      return
    }
    const pendingPeerIds = state.peerPaused ? [] : pendingPeers().map((message) => message.id)
    if (pendingPeerIds.length) {
      const event = makeEvent('peer_consumed', { ids: pendingPeerIds })
      await state.session.append(event, { strict: true })
      state.events.push(event)
      state.persisted = state.events.length
      reDerive()
    }
    sendAfterToolTriggered = false
    const engine = engineFor(state.model)
    let result
    try {
      result = await (engine?.run ?? run)({
        history: state.derived.providerHistory,
        tools,
        recorder,
        modelName: state.model.name,
        effort: effortApplies() ? state.effort ?? 'auto' : null,
        ...(state.model.provider === 'codex' && { speed: speedApplies() ? state.speed : 'standard' }),
        auth,
        system: context.system,
        signal: controller.signal,
        onStream: streamHandler(recorder, controller),
        beforeRequest: () => takeTurnNotes(controller.signal),
        ...(engine && { host: engineHost(engine, context) }),
      })
    } catch (err) {
      abort = null
      set({ overlay: [], streaming: null, liveUsage: null, turnPhase: 'idle', busy: false })
      set({ peerPaused: true })
      flash(`error: ${errorText(err, 120)}`)
      return
    }

    const turnTranscript = [...state.overlay]
    flushStream(turnTranscript)
    for (const message of result.messages) {
      if (message.role === 'user') persist(makeEvent('system_note', { text: message.content }))
      else persist(makeEvent('message', { message, hideFromTranscript: true }))
    }
    persist(makeEvent('turn_transcript', { items: turnTranscript }))
    for (const entry of recorder.entries) persist(makeEvent('tool_meta', entry))
    for (const path of tracker.loaded) {
      if (!loadedBefore.has(path)) persist(makeEvent('context_file', { path }))
    }
    if (result.usage) persist(makeEvent('usage', { model: state.model.name, usage: result.usage, lastPrompt: result.lastPromptTokens }))
    if (result.interrupted && !sendAfterToolTriggered) persist(makeEvent('interrupt', {}))
    if (engine && result.engineState && JSON.stringify(result.engineState) !== JSON.stringify(savedEngineState(engine))) {
      persist(makeEvent('engine_state', { engine: engine.name, state: result.engineState }))
    }

    abort = null
    state.overlay = []
    state.streaming = null
    state.turnPhase = 'idle'
    state.busy = false
    if ((result.interrupted && !sendAfterToolTriggered) || result.stalled || result.error) state.peerPaused = true
    reDerive()
    set({ liveUsage: null })
    boot.git.refresh()
    if (result.stalled) {
      flash('model stalled · turn interrupted')
      noteSystem(
        '[system notification] the previous turn was cut off automatically: the model produced no output for 5 minutes (provider stall). Work may have stopped mid-task; pick up where it left off.',
        { wake: false },
      )
    } else if (result.error) {
      flash(`error: ${result.error.slice(0, 120)}`)
      noteSystem(
        `[system notification] the previous turn ended with a provider error: ${result.error.slice(0, 300)}. Work may have stopped mid-task; pick up where it left off.`,
        { wake: false },
      )
    }

    if (state.expedited.length > 0 || state.queued.length > 0 || state.views.length > 0) {
      // an interrupt is the user taking the wheel: nothing pending may
      // auto-send, expedited or not; it all returns to the composer, and
      // an image the model asked for is dropped with the turn
      const settled = settlePending({ ...state, afterTool: sendAfterToolTriggered, interrupted: result.interrupted })
      set({ expedited: [], queued: settled.queued, views: [] })
      if (settled.recall.length > 0) { takeSpoken(settled.recall); emit('input', settled.recall.join('\n')) }
      else {
        executeTurn(settled.messages.join('\n'), { views: settled.views, spoken: takeSpoken(settled.messages) })
        return
      }
    }
    flushSystemNotes()
    maybeAutoCompact()
  }

  // spoken: the person will hear the reply read aloud, so the model is told
  // to answer in speech
  function send(text, { spoken = false } = {}) {
    if (peerTransition || shuttingDown) return flash('session is switching')
    const value = text.trim()
    if (!value) return
    state.peerPaused = false
    state.sent = [...state.sent, { text: value, at: Date.now() }]
    appendPrompt(boot.root, value).catch(() => {})
    if (state.busy || preparingTurn) {
      if (spoken) waitSpoken(value)
      set({ queued: [...state.queued, value] })
      return
    }
    changed()
    executeTurn(value, { spoken })
  }

  function interrupt() {
    set({ peerPaused: true })
    if (!state.busy) return
    sendAfterToolTriggered = false
    cancelQuestion()
    abort?.abort()
  }

  function answerQuestion(answers) {
    const request = state.question
    if (!request) return
    set({ question: null })
    request.resolve({ answers })
  }

  function cancelQuestion() {
    const request = state.question
    if (!request) return
    set({ question: null })
    request.resolve({ cancelled: true })
  }

  function recallPending() {
    const next = takePending()
    takeSpoken(next)
    return next.join('\n')
  }

  function expediteQueued() {
    set({ expedited: [...state.expedited, ...state.queued], queued: [] })
  }

  // the reverse: what was to go after the next tool waits for the turn again
  function holdExpedited() {
    set({ queued: [...state.expedited, ...state.queued], expedited: [] })
  }

  function resetConversation({ model, effort, speed } = {}) {
    spokenWaiting = new Map()
    state.session = null
    state.events = []
    state.persisted = 0
    state.rewindUndo = null
    state.queued = []
    state.expedited = []
    state.views = []
    state.sent = []
    state.peerPaused = false
    state.model = model ?? state.defaultModel
    state.effort = effort === undefined ? state.defaultEffort : effort
    state.speed = speed ?? defaultSpeed(state.model)
  }

  async function newSession(name = '') {
    if (state.busy) return flash('finish or interrupt the current turn first')
    await disconnectPeers()
    resetConversation()
    agents.clear()
    reDerive()
    emit('session', state.session)
    if (typeof name === 'string' && name.trim()) return rename(name)
    flash('new session')
  }

  async function deleteCurrentSession() {
    const { session } = state
    if (!session) return false
    if (state.busy) {
      flash('finish or interrupt the current turn first')
      return false
    }
    try {
      await session.flush()
      if (session.file) await deleteSession(session.file)
    } catch (err) {
      flash(`delete failed: ${errorText(err, 80)}`)
      return false
    }
    await disconnectPeers()
    resetConversation()
    reDerive()
    emit('session', state.session)
    flash('session deleted')
    return true
  }

  async function fork(args = '') {
    if (args.trim()) return flash('usage: /fork')
    if (state.busy) return flash('finish or interrupt the current turn first')
    ensureSession()
    const forked = await forkSession({ source: state.session, cwd: boot.cwd, root: boot.root, events: state.events })
    await disconnectPeers()
    state.session = forked.session
    state.events = forked.events
    state.peerPaused = false
    state.persisted = forked.events.length
    state.rewindUndo = null
    state.queued = []
    state.expedited = []
    state.views = []
    state.sent = []
    agents.restore(forked.events)
    reDerive()
    emit('session', state.session)
    await reconnectPeers()
    flash('session forked')
  }

  // the title the person calls the session by; any number may share one,
  // and its address stays as it was
  async function rename(text = '') {
    const name = text.trim()
    ensureSession()
    try {
      await state.session.flush()
      const event = makeEvent('title', { text: name || null })
      await state.session.append(event, { strict: true })
      state.events.push(event)
      state.persisted = state.events.length
      reDerive()
      if (peers.identity) await peers.connect({ ...peers.identity, title: name || null })
      set({ peerConnection: peers.identity, peerError: null })
      flash(name ? `session renamed to "${name}"` : 'session name cleared')
      return true
    } catch (error) {
      flash(`rename failed: ${error.message}`)
      return false
    }
  }


  function setColor(input = '') {
    const names = Object.keys(SESSION_COLORS)
    const values = Object.values(SESSION_COLORS)
    let value
    if (!input) {
      value = values[(values.indexOf(state.derived.color) + 1) % values.length]
    } else if (input.toLowerCase() === 'none') {
      value = null
    } else {
      value = SESSION_COLORS[input.toLowerCase()] || (/^#[0-9a-fA-F]{6}$/.test(input) ? input : null)
      if (!value) return flash(`usage: /color to cycle, /color none to clear, or /color <${names.join('|')}|#hex>`)
    }
    persist(makeEvent('color', { value }))
    ensureSession()
    reDerive()
    flash(value ? `session color: ${names[values.indexOf(value)] || value}` : 'session color cleared')
  }

  function changeToolTrims(type, callIds) {
    if (state.busy || state.compacting) return flash('error: finish or interrupt the current turn first')
    if (!Array.isArray(callIds) || !callIds.length || callIds.some((id) => typeof id !== 'string' || !id)) {
      return flash('error: tool call IDs must be a non-empty array of strings')
    }
    const ids = [...new Set(callIds)]
    const completed = completedToolCalls(state.derived.providerHistory)
    const unavailable = ids.filter((id) => !completed.has(id))
    if (unavailable.length) return flash(`error: tool calls are not completed in current context: ${unavailable.join(', ')}`)
    const eligible = type === 'tool_trim'
      ? ids.filter((id) => !state.derived.trimmedToolIds.has(id))
      : ids.filter((id) => state.derived.toolItems.get(id)?.contextTrimmed)
    if (!eligible.length) return false
    persist(makeEvent(type, { callIds: eligible, version: TOOL_TRIM_VERSION }))
    ensureSession()
    reDerive()
    return true
  }

  function trimTools(callIds) {
    return changeToolTrims('tool_trim', callIds)
  }

  function restoreTools(callIds) {
    return changeToolTrims('tool_restore', callIds)
  }

  function clear() {
    if (state.busy) return flash('finish or interrupt the current turn first')
    persist(makeEvent('clear', {}))
    reDerive()
    flash('conversation cleared')
  }

  function recallText(entry) {
    return inputTextFromContent(entry.content ?? entry.text, {
      attachments: state.attachments,
      nextId: () => ++state.imageCount,
    })
  }

  function attachImage(path) {
    const mediaType = mediaTypeFor(path)
    if (!mediaType) return null
    const placeholder = `[Image #${++state.imageCount}]`
    state.attachments.set(placeholder, { path, mediaType })
    return placeholder
  }

  // an image the model asked to see rides in as an expedited user message,
  // which the tool-completion path sends right after the current call
  function deliverImage(path, label) {
    const placeholder = attachImage(path)
    if (!placeholder) return false
    set({ views: [...state.views, `${label}\n${placeholder}`] })
    return true
  }

  function attachFile(path) {
    if (!existsSync(path)) return null
    const placeholder = `[File #${++state.imageCount}]`
    state.attachments.set(placeholder, { path, kind: 'file' })
    return placeholder
  }

  function attachSelection({ path, text, fromLine, toLine, fromColumn, toColumn }) {
    if (!existsSync(path) || !text || !Number.isInteger(fromLine) || !Number.isInteger(toLine)) return null
    const placeholder = `[File #${++state.imageCount}]`
    state.attachments.set(placeholder, { path, text, fromLine, toLine, fromColumn, toColumn, kind: 'selection' })
    return placeholder
  }

  // a commit of the session's repository; the model receives the commit
  // itself when the message is sent
  function attachCommit({ hash, subject = '' }) {
    if (!/^[0-9a-f]{7,40}$/i.test(String(hash ?? ''))) return null
    const placeholder = `[File #${++state.imageCount}]`
    state.attachments.set(placeholder, { hash, subject: String(subject), root: boot.root, kind: 'commit' })
    return placeholder
  }

  // an element picked in a browser page; the message carries its markup
  function attachElement({ url, selector, tag, text = '', html = '', rect = null, component = null, styles = null, rules = [] }) {
    if (!selector || !tag) return null
    const placeholder = `[File #${++state.imageCount}]`
    state.attachments.set(placeholder, { url: String(url ?? ''), selector: String(selector), tag: String(tag), text: String(text).slice(0, 400), html: String(html).slice(0, 4000), rect, component: component ? String(component) : null, styles: styles && typeof styles === 'object' ? styles : null, rules: Array.isArray(rules) ? rules.slice(0, 20).map(String) : [], kind: 'element' })
    return placeholder
  }

  // a project-relative pick: images attach as images, anything else as a
  // file reference
  function attachProjectFile(file) {
    const full = join(boot.cwd, file)
    if (!existsSync(full)) return null
    return mediaTypeFor(file) ? attachImage(full) : attachFile(full)
  }

  function detachImage(placeholder) {
    state.attachments.delete(placeholder)
  }

  function restoreModelFromSession() {
    const name = state.derived.model
    const catalogMatch = boot.models.find((m) => m.name === name && m.available !== false)
    const restored = name && (catalogMatch || adhocModel(name, boot.providers))
    if (restored) {
      state.model = restored
      return
    }
    state.model = state.defaultModel
    if (name) flash(`model ${name} unavailable, using ${state.defaultModel.name}`)
  }

  async function resume(meta) {
    if (state.busy) return flash('finish or interrupt the current turn before switching sessions')
    if (meta.header.root !== boot.root) return switchProject(meta)
    try {
      const { header, events } = await loadSession(meta.file)
      await disconnectPeers()
      state.session = openSession({ file: meta.file, header })
      state.events = [...events]
      state.persisted = events.length
      state.rewindUndo = null
      state.peerPaused = false
      const unfinished = deriveState(events).transcript.filter((item) => item.kind === 'peer' && item.direction === 'outgoing' && item.status === 'sending')
      for (const item of unfinished) persist(makeEvent('peer_delivery', { id: item.messageId, status: 'unknown' }))
      agents.restore(events)
      reDerive()
      restoreModelFromSession()
      state.effort = state.derived.effort === undefined ? state.defaultEffort : state.derived.effort
      state.speed = state.derived.speed ?? 'standard'
      state.sent = userEntries(state.derived).map((e) => ({ text: recallText(e), at: header.createdAt }))
      changed()
      emit('session', state.session)
      await reconnectPeers()
      emit('resumed', meta)
    } catch (err) {
      flash(`resume failed: ${errorText(err, 80)}`)
    }
  }

  async function listResumeSessions(scope) {
    const sessions = await listSessions({ scope, root: boot.root })
    if (scope === 'everywhere') return sessions
    const owner = ownerRoot(boot.root)
    if (boot.root === owner) return sessions
    const trees = await listWorktrees(owner)
    return sessions.map((session) => ({
      ...session,
      checkout: trees.find((tree) => tree.path === session.header.root)?.branch ?? (session.header.root === owner ? 'main' : session.header.root.split('/').pop()),
    }))
  }

  async function listProjects() {
    const metas = await listSessions({ scope: 'everywhere', root: boot.root })
    const sessionsByRoot = Map.groupBy(metas, (meta) => meta.header.root)
    const knownRoots = new Set([...sessionsByRoot.keys(), boot.root])
    const owners = new Map()
    for (const root of knownRoots) {
      const owner = ownerRoot(root)
      if (!owners.has(owner)) owners.set(owner, new Set())
      owners.get(owner).add(root)
    }
    const projects = []
    for (const [owner, roots] of owners) {
      const trees = await listWorktrees(owner)
      for (const tree of trees) roots.add(tree.path)
      const checkouts = [...roots].map((root) => {
        const sessions = sessionsByRoot.get(root) || []
        const tree = trees.find((entry) => entry.path === root)
        return {
          root,
          owner,
          branch: tree?.branch ?? null,
          worktree: root !== owner,
          current: root === boot.root,
          sessions,
          count: sessions.length,
          latest: sessions[0] ?? null,
        }
      }).filter((checkout) => checkout.sessions.length || checkout.current || trees.some((tree) => tree.path === checkout.root))
      checkouts.sort((a, b) => Number(b.current) - Number(a.current) || Number(a.worktree) - Number(b.worktree) || (b.latest?.at ?? 0) - (a.latest?.at ?? 0))
      const latest = checkouts.map((checkout) => checkout.latest).filter(Boolean).sort((a, b) => b.at - a.at)[0] ?? null
      projects.push({ root: owner, checkouts, latest, current: checkouts.some((checkout) => checkout.current) })
    }
    return projects.sort((a, b) => Number(b.current) - Number(a.current) || (b.latest?.at ?? 0) - (a.latest?.at ?? 0))
  }

  async function addWorktree(root = boot.root) {
    if (state.busy) throw new Error('finish or interrupt the current turn first')
    return createWorktree(root)
  }

  async function deleteWorktree(checkout) {
    if (state.busy) throw new Error('finish or interrupt the current turn first')
    if (checkout.current) throw new Error('cannot remove the current worktree')
    await removeWorktree(boot.root, checkout.root)
    await deleteProjectSessions(checkout.root)
  }

  async function switchToWorktree(checkout) {
    if (state.busy) return flash('finish or interrupt the current turn first')
    const previousMcp = boot.mcp
    const next = await boot.rebuild(checkout.root)
    previousMcp.closeAll().catch(() => {})
    process.chdir(next.cwd)
    Object.assign(boot, next)
    boot.git.retarget(next.root)
    next.mcp.connectAll()
    emit('mcp', next.mcp.list())
    await disconnectPeers()
    resetConversation()
    agents.clear()
    reDerive()
    emit('project', boot)
    emit('session', state.session)
    flash(`switched to ${next.displayCwd}`)
  }

  async function switchProject(meta) {
    if (state.busy) return flash('finish or interrupt the current turn first')
    try {
      const previousMcp = boot.mcp
      const next = await boot.rebuild(meta.header.root)
      previousMcp.closeAll().catch(() => {})
      process.chdir(next.cwd)
      Object.assign(boot, next)
      boot.git.retarget(next.root)
      next.mcp.connectAll()
      emit('mcp', next.mcp.list())
      set({ queued: [], expedited: [], views: [] })
      emit('project', boot)
      await resume(meta)
      flash(`switched to ${next.displayCwd}`)
    } catch (err) {
      flash(`switch failed: ${errorText(err, 80)}`)
    }
  }

  function resolveModel(name) {
    const exact = boot.models.find((m) => m.name === name)
    if (exact) return exact
    if (name.includes('/')) return adhocModel(name, boot.providers)
    const scored = boot.models
      .map((m) => [fuzzyScore(name, m.name), m])
      .filter(([score]) => score >= 0)
      .sort((a, b) => b[0] - a[0])
    return scored[0]?.[1] || null
  }

  function switchModel(pick, { asDefault = false, note = '' } = {}) {
    if (!pick) return false
    if (pick.available === false) {
      flash(`set ${pick.keyHint} in your environment to use ${pick.name}`)
      return false
    }
    persist(makeEvent('model_switch', { from: state.model.name, to: pick.name }))
    state.model = pick
    state.speed = defaultSpeed(pick)
    persist(makeEvent('speed', { to: state.speed }))
    if (asDefault) {
      state.defaultModel = pick
      writeConfig({ defaultModel: pick.name }).catch(() => {})
    }
    changed()
    flash(`model set to ${pick.name}${note}${asDefault ? ' · saved as default' : ''}`)
    return true
  }

  function switchModelByName(name) {
    const pick = resolveModel(name)
    if (!pick) return flash(`no available model matches "${name}"`)
    const adhoc = !boot.models.includes(pick)
    switchModel(pick, { note: adhoc ? ' (not in catalog, pricing unknown)' : '' })
  }

  const defaultSpeed = model => state.speedDefaults[model.name] === 'fast' ? 'fast' : 'standard'
  const speedApplies = () => state.model.provider === 'codex' && !!state.model.speed

  function applySpeed(next, { asDefault = false } = {}) {
    if (!speedApplies()) return flash(`${state.model.name} does not support Fast mode`)
    if (!SPEED_LEVELS.some(level => level.key === next)) return flash('usage: /speed <standard|fast>')
    persist(makeEvent('speed', { to: next }))
    state.speed = next
    if (asDefault) {
      state.speedDefaults[state.model.name] = next
      writeConfig({ speedDefaults: { [state.model.name]: next } }).catch(error => flash(`speed default failed: ${errorText(error, 80)}`))
    }
    changed()
    flash(`speed: ${next}`)
  }

  const speedCommand = arg => applySpeed(arg.toLowerCase())
  const effortApplies = () => !!state.model.effort

  function setEffort(next, { asDefault = false } = {}) {
    persist(makeEvent('effort', { to: next }))
    state.effort = next
    if (asDefault) {
      state.defaultEffort = next
      writeConfig({ defaultEffort: next }).catch(() => {})
    }
    changed()
    flash(`effort: ${next ?? 'default'}${asDefault ? ' · saved as default' : ''}`)
  }

  function setEffortByName(level) {
    if (!effortApplies()) return flash(`${state.model.name} does not support effort control`)
    if (level === 'default') return setEffort(null)
    if (!EFFORT_LEVELS.some((l) => l.key === level)) return flash('usage: /effort <default|low|medium|high|max>')
    setEffort(level)
  }

  function modelAvailable(name) {
    return !!name && boot.models.some((m) => m.name === name && m.available !== false)
  }

  function sendParallel(task) {
    if (!task) {
      flash('usage: /parallel <task>')
      return true
    }
    if (!modelAvailable(boot.researchModel)) return false
    nextParallelTurn = true
    send(parallelPrompt(task, boot.prompts?.parallel?.request))
    return true
  }

  // rounds, when given, is passed along to the tool call; the tool itself
  // clamps to its 1..5 range
  function sendDeliberate(decision, rounds) {
    if (!decision) {
      flash('usage: /deliberate <decision>')
      return true
    }
    if (!modelAvailable(boot.participantAModel || boot.deliberationModel)) return false
    if (!modelAvailable(boot.participantBModel || boot.deliberationModel)) return false
    const n = Number(rounds)
    send(deliberatePrompt(decision, Number.isInteger(n) && n >= 1 && n <= MAX_DELIBERATION_ROUNDS ? n : null, boot.prompts?.deliberation?.request))
    return true
  }

  async function sendSkill(name) {
    if (!(await boot.skills.load(name).catch(() => null))) return flash(`could not load skill ${name}`)
    send(`/${name}`)
  }

  async function sendCommand(name, args, namedValues) {
    const text = await boot.commands.load(name, args, namedValues)
    if (!text) return flash(`could not load command ${name}`)
    send(text)
  }

  // the worker and deliberation models are app-wide settings: they change
  // for every session in this process and persist to the config file
  async function setResearchModel(name) {
    if (name && !modelAvailable(name)) return flash(`${name} is not available`)
    boot.researchModel = name || null
    if (!boot.deliberationModel || boot.deliberationModel === name) boot.deliberationModel = name || null
    await writeConfig({ models: { researchWorker: name || null } })
    changed()
  }

  async function setDeliberationModel(name) {
    if (name && !modelAvailable(name)) return flash(`${name} is not available`)
    boot.deliberationModel = name || null
    await writeConfig({ models: { deliberation: name || null } })
    changed()
  }

  async function setShellModel(name) {
    if (name && !modelAvailable(name)) return flash(`${name} is not available`)
    boot.shellModel = name || null
    await writeConfig({ models: { shell: name || null } })
    changed()
  }

  async function setParticipantAModel(name) {
    if (name && !modelAvailable(name)) return flash(`${name} is not available`)
    boot.participantAModel = name || null
    await writeConfig({ models: { participantA: name || null } })
    changed()
  }

  async function setParticipantBModel(name) {
    if (name && !modelAvailable(name)) return flash(`${name} is not available`)
    boot.participantBModel = name || null
    await writeConfig({ models: { participantB: name || null } })
    changed()
  }

  async function setDefaultModel(name) {
    const pick = boot.models.find((m) => m.name === name)
    if (!pick || pick.available === false) return flash(`${name || 'model'} is not available`)
    state.defaultModel = pick
    await writeConfig({ defaultModel: pick.name })
    changed()
  }

  function sendInit(args) {
    send(initPrompt(args))
  }

  function previewSteer(changes) {
    if (!changes?.length) return state.derived
    return deriveState([...state.events, { id: '__steer_preview__', at: Date.now(), type: 'steer', data: { changes } }])
  }

  function applySteer(changes) {
    if (!changes?.length) return
    persist(makeEvent('steer', { changes }))
    reDerive()
  }

  async function rewind(target, mode) {
    const current = state.derived
    const { edits } = rewindStats(current, target.index)
    const editsLabel = `${edits.length} ${edits.length === 1 ? 'edit' : 'edits'}`
    let reverted = []
    let skipped = []

    if (mode === 'both' || mode === 'code') {
      const result = await revertEdits(edits)
      reverted = result.reverted
      skipped = result.skipped
    }

    let summaryText = null
    if (mode === 'summary') {
      const tail = current.transcript.slice(target.index)
      const text = tail.filter((m) => m.text).map((m) => `${m.kind}: ${m.text}`).join('\n')
      flash('summarizing...')
      const { auth } = await subscriptionAuth()
      summaryText = await summarizeText({ text, modelName: state.model.name, auth }).catch(() => {
        flash('summary model call failed · kept a crude digest of the rewound turns')
        return tail.filter((m) => m.text).slice(0, 3).map((m) => m.text.split(/\s+/).slice(0, 6).join(' ')).join(' · ')
      })
    }

    const event = makeEvent('rewind', { target: target.eventId, mode, summaryText, reverted, skipped })
    persist(event)
    state.rewindUndo = { rewindId: event.id, edits: edits.filter((e) => reverted.includes(e.callId)) }
    reDerive()
    if (mode !== 'code') emit('input', recallText(target))

    const skippedNote = skipped.length ? ` · skipped ${skipped.length} drifted` : ''
    if (mode === 'code') flash(`reverted ${editsLabel}, conversation kept${skippedNote} · ctrl+z to undo`)
    else if (mode === 'summary') flash(`rewound and summarized${skippedNote} · ctrl+z to undo`)
    else if (mode === 'both') flash(`rewound, ${editsLabel} reverted${skippedNote} · ctrl+z to undo`)
    else flash(`rewound, file changes kept · ctrl+z to undo`)
  }

  async function undoRewind() {
    const undo = state.rewindUndo
    if (!undo) return
    const { skipped } = await reapplyEdits(undo.edits)
    persist(makeEvent('rewind_undo', { rewindId: undo.rewindId }))
    state.rewindUndo = null
    reDerive()
    flash(skipped.length ? `rewind undone · ${skipped.length} file(s) drifted` : 'rewind undone')
  }

  function costSummary() {
    const current = state.derived
    const entries = Object.entries(current.usageByModel)
    if (entries.length === 0) return null
    const costOf = (byModel) =>
      Object.entries(byModel).reduce((sum, [name, usage]) => sum + usageCost(findModel(boot.models, name), usage), 0)
    return {
      spent: costOf(current.usageByModel),
      active: costOf(current.usageActiveByModel),
      promptTokens: current.usage.promptTokens,
      completionTokens: current.usage.completionTokens,
    }
  }

  async function exportMarkdown(file = join(boot.cwd, `pico-export-${Date.now()}.md`)) {
    await writeFile(file, transcriptToMarkdown(state.derived.transcript, { title: `pico session · ${boot.cwd}` }))
    return file
  }

  function baseToolset(extra = {}) {
    return createToolset({
      cwd: boot.cwd,
      env: boot.env,
      toolResult: (id) => retrieveToolResult(state.events, id),
      hostTools: boot.hostTools ?? [],
      tracker: boot.tracker,
      skills: boot.skills,
      shells: boot.shells,
      wakeups: boot.wakeups,
      peers: peers.identity ? peers : null,
      memory: boot.memory,
      ...extra,
    })
  }

  async function describeTools() {
    const scan = await scanUserTools({ cwd: boot.cwd, root: boot.root }).catch(() => ({ tools: [], errors: [] }))
    const { tools: builtins } = baseToolset()
    return {
      mcpCount: boot.mcp.tools().length,
      rows: [
        ...builtins.map((t) => ({ name: t.name, desc: t.description.split('\n')[0], description: t.description, note: 'builtin' })),
        ...scan.tools.map((t) => ({ name: t.name, desc: t.description, description: t.description, note: `${t.source} · ${t._file.split('/').pop()}` })),
        ...scan.errors.map((e) => ({ name: e.file.split('/').pop(), desc: e.error, note: 'broken' })),
      ],
    }
  }

  async function contextBreakdown() {
    const est = (text) => Math.round(String(text).length / 4)
    const current = state.derived
    const memoryIndexText = memoryIndex(await boot.memory.list().catch(() => []), boot.root)
    const skillList = boot.skills.list()
    const files = boot.startupContext.files
    const systemFull = buildSystemPrompt({ cwd: boot.cwd, contextFiles: files, skills: skillList, memoryIndexText })
    const systemBase = buildSystemPrompt({ cwd: boot.cwd, contextFiles: [], skills: [], memoryIndexText: '' })
    const userToolScan = await scanUserTools({ cwd: boot.cwd, root: boot.root }).catch(() => ({ tools: [], errors: [] }))
    const { tools } = baseToolset({ mcpTools: boot.mcp.tools(), userTools: userToolScan.tools })
    const toolTokens = est(JSON.stringify(tools))

    const history = current.providerHistory
    const compacted = history[0]?.role === 'user'
      && current.historyEventIds[0] === null
      && String(history[0].content).startsWith('[system notification] The earlier portion')
    const summaryTokens = compacted ? est(history[0].content) : 0
    const messages = compacted ? history.slice(1) : history
    const messageTokens = est(JSON.stringify(messages))

    const rows = [
      { name: 'system prompt', desc: 'identity, environment, tool guidance', tokens: est(systemBase) },
      { name: `tool schemas (${tools.length})`, desc: tools.map((t) => t.name).join(' · '), tokens: toolTokens },
    ]
    if (files.length) {
      rows.push({
        name: `project instructions (${files.length})`,
        desc: files.map((f) => f.path.replace(`${boot.root}/`, '')).join(', '),
        tokens: files.reduce((sum, f) => sum + est(f.content), 0),
      })
    }
    if (skillList.length) {
      rows.push({
        name: `skills index (${skillList.length})`,
        desc: skillList.map((s) => s.name).join(', '),
        tokens: est(skillList.map((s) => `- ${s.name}: ${s.description}`).join('\n')),
      })
    }
    if (memoryIndexText) rows.push({ name: 'memory index', desc: 'one line per saved memory', tokens: est(memoryIndexText) })
    if (compacted) rows.push({ name: 'compaction summary', desc: 'stands in for everything before the last compact', tokens: summaryTokens })
    rows.push({
      name: `conversation (${messages.length} messages)`,
      desc: compacted ? 'kept verbatim since the last compact' : 'every message this session',
      tokens: messageTokens,
    })

    const measured = current.lastPromptTokens && current.lastPromptModel === state.model.name ? current.lastPromptTokens : null

    const segments = [
      { label: 'system', tokens: est(systemBase) },
      { label: 'tools', tokens: toolTokens },
      { label: 'project', tokens: Math.max(0, est(systemFull) - est(systemBase)) },
      ...(summaryTokens ? [{ label: 'summary', tokens: summaryTokens }] : []),
      { label: 'conversation', tokens: messageTokens },
    ].filter((segment) => segment.tokens > 0)
      .map((segment, i) => ({ ...segment, color: CONTEXT_COLORS[i] }))

    const limit = state.model.context ?? boot.models.find((model) => model.name === state.model.name)?.context ?? null
    return { model: state.model.name, limit, rows, measured, segments }
  }

  async function connectProvider(provider = 'openai', options = {}) {
    if (provider !== 'openai' && provider !== 'xai') throw new Error(`unknown subscription provider: ${provider}`)
    const grok = provider === 'xai'
    const { email } = grok ? await connectXAI(options) : await connectOpenAI()
    if (grok) return { email, ...await refreshXAIConnection() }
    boot.providers = [...new Set([...boot.providers, 'codex'])]
    const creds = await openaiCredentials().catch(() => null)
    const codex = (await loadCodexModels(creds)).map((m) => ({ ...m, available: true, keyHint: '/connect' }))
    boot.models = [...boot.models.filter((m) => m.provider !== 'codex'), ...codex]
    reDerive()
    return { email, count: codex.length }
  }

  async function refreshXAIConnection() {
    const credentials = await modelCredentials({ provider: 'grok' })
    if (!credentials) throw new Error('SuperGrok sign-in required')
    const models = await loadXAIModels(credentials, { force: true })
    boot.providers = [...new Set([...boot.providers, 'grok'])]
    boot.models = [...boot.models.filter((m) => m.provider !== 'grok'), ...models.map((m) => ({ ...m, available: true, keyHint: '/connect' }))]
    reDerive()
    return { count: models.length }
  }

  async function disconnectProvider(provider = 'openai') {
    if (provider !== 'openai' && provider !== 'xai') throw new Error(`unknown subscription provider: ${provider}`)
    if (provider === 'xai') {
      await disconnectXAI()
      boot.providers = boot.providers.filter((p) => p !== 'grok')
      boot.models = boot.models.map((m) => m.provider === 'grok' ? { ...m, available: false } : m)
      if (state.model.provider === 'grok') state.model = boot.models.find((m) => m.available !== false && m.name === state.defaultModel.name) || boot.models.find((m) => m.available !== false) || state.defaultModel
      changed()
      return
    }
    await disconnectOpenAI().catch(() => {})
    boot.providers = boot.providers.filter((p) => p !== 'codex')
    boot.models = boot.models.map((m) => (m.provider === 'codex' ? { ...m, available: false } : m))
    if (state.model.provider === 'codex') state.model = state.defaultModel
    changed()
  }

  function activity() {
    const withLive = (item) => {
      const live = liveDeliberations.get(item.deliberationId)
      return live && Object.keys(live.turns).length ? { ...item, live: { turns: Object.values(live.turns) } } : item
    }
    const rows = [...agents.list(), ...deliberationsFromEvents(state.events).map(withLive)]
    return rows.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  }

  function cancelAgent(id) {
    agents.cancel(id)
  }

  function dismissAgent(id) {
    if (!agents.dismiss(id)) return false
    persist(makeEvent('agent_dismiss', { agentId: id }))
    return true
  }

  function dismissDeliberation(deliberationId) {
    persist(makeEvent('deliberation_dismiss', { deliberationId }))
    bumpActivity()
  }

  function shellRows() {
    return boot.shells.list()
      .filter((shell) => shell.sessionId === state.session?.id)
      .sort((a, b) => Number(b.id) - Number(a.id))
  }

  function cancelWakeup(wakeup) {
    boot.wakeups.cancel(wakeup.id)
    flash(`cancelled wake-up ${wakeup.id}`)
    noteSystem(
      `[system notification] the user cancelled scheduled wake-up ${wakeup.id} (note was: ${wakeup.note.replace(/\n/g, ' ')}). This was deliberate; do not reschedule it unless asked.`,
      { wake: false },
    )
  }

  async function shutdown() {
    shuttingDown = true
    unsubscribeWriteError()
    cancelQuestion()
    abort?.abort()
    agents.cancelAll()
    boot.wakeups?.cancelAll?.()
    boot.shells.killAll()
    await preparation
    if (state.busy) {
      await new Promise(resolve => {
        const unsubscribe = on('change', () => {
          if (state.busy) return
          unsubscribe()
          resolve()
        })
        abort?.abort()
      })
    }
    await agents.collect(agents.list().filter(agent => ['queued', 'running'].includes(agent.status)).map(agent => agent.id))
    await disconnectPeers()
    if (state.session) releaseEngines(state.session.id)
    await state.session?.flush()
    await boot.mcp.terminateAll()
    boot.git?.dispose?.()
  }

  return {
    state,
    boot,
    // what peers call this session: the user's name for it, or the automatic one
    sessionName: () => state.derived.title || state.peerConnection?.name || null,
    peerAddress: () => state.peerConnection?.name ?? null,
    // this session as other sessions reach it, and a message for it that a host carried from another machine
    peerIdentity: () => peers.identity,
    receivePeer: (envelope) => peers.receiveFromBridge(envelope),
    claimAddress,
    isWorking: () => state.busy || preparingTurn,
    ensureSession,
    on,
    agents,
    send,
    interrupt,
    compact,
    trimTools,
    restoreTools,
    answerQuestion,
    cancelQuestion,
    recallPending,
    expediteQueued,
    holdExpedited,
    hold,
    noteSystem,
    newSession: transitionPeerSession(newSession),
    deleteCurrentSession: transitionPeerSession(deleteCurrentSession),
    fork: transitionPeerSession(fork),
    rename: transitionPeerSession(rename),
    setColor,
    clear,
    resume: transitionPeerSession(resume),
    listResumeSessions,
    listProjects,
    addWorktree,
    deleteWorktree,
    switchToWorktree: transitionPeerSession(switchToWorktree),
    switchProject: transitionPeerSession(switchProject),
    resolveModel,
    switchModel,
    switchModelByName,
    speedApplies,
    applySpeed,
    speedCommand,
    effortApplies,
    setEffort,
    setEffortByName,
    sendParallel,
    sendDeliberate,
    sendSkill,
    sendCommand,
    sendInit,
    setResearchModel,
    setDeliberationModel,
    setShellModel,
    setParticipantAModel,
    setParticipantBModel,
    setProposerModel: setParticipantAModel,
    setReviewerModel: setParticipantBModel,
    setDefaultModel,
    previewSteer,
    applySteer,
    rewind,
    undoRewind,
    recallText,
    attachImage,
    attachFile,
    attachSelection,
    attachCommit,
    attachElement,
    viewImage: deliverImage,
    attachProjectFile,
    detachImage,
    costSummary,
    exportMarkdown,
    describeTools,
    contextBreakdown,
    connectProvider,
    disconnectProvider,
    refreshXAIConnection,
    connectXAI: (options) => connectProvider('xai', options),
    disconnectXAI: () => disconnectProvider('xai'),
    activity,
    cancelAgent,
    dismissAgent,
    dismissDeliberation,
    shellRows,
    cancelWakeup,
    shutdown: transitionPeerSession(shutdown),
  }
}
