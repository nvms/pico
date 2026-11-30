import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEvent } from '../src/events.js'
import { deriveState, userEntries, rewindStats, SPOKEN_NOTE } from '../src/derive.js'

const user = (text) => makeEvent('message', { message: { role: 'user', content: text } })
const assistant = (content, toolCalls) =>
  makeEvent('message', {
    message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
  })
const toolResult = (id, content) =>
  makeEvent('message', { message: { role: 'tool', tool_call_id: id, content } })
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

test('folds a plain conversation', () => {
  const events = [user('hi'), assistant('hello there')]
  const state = deriveState(events)
  assert.equal(state.transcript.length, 2)
  assert.equal(state.transcript[0].kind, 'user')
  assert.equal(state.transcript[1].kind, 'assistant')
  assert.equal(state.providerHistory.length, 2)
})

test('a skill named in a message shows by name, and its instructions follow the message for the model', () => {
  const skill = makeEvent('skill', { name: 'humanizer', source: 'user', body: 'Rewrite it plainly.' })
  const state = deriveState([user('/humanizer the intro'), skill])
  assert.deepEqual(state.transcript.map((item) => item.kind), ['user', 'skill'])
  assert.equal(state.transcript[0].text, '/humanizer the intro')
  assert.deepEqual(state.providerHistory.map((m) => m.role), ['user', 'user'])
  assert.match(state.providerHistory[1].content, /humanizer skill's instructions now\.\n\nRewrite it plainly\.$/)
})

test('a message to be answered aloud tells the model so, and shows only its words', () => {
  const spoken = makeEvent('message', { message: { role: 'user', content: 'what changed' }, spoken: true })
  const pictured = makeEvent('message', { message: { role: 'user', content: [{ type: 'text', text: 'and this' }] }, spoken: true })
  const state = deriveState([spoken, assistant('a lot'), user('thanks'), pictured])
  assert.equal(state.transcript[0].text, 'what changed')
  assert.equal(state.providerHistory[0].content, `what changed\n\n${SPOKEN_NOTE}`)
  assert.equal(state.providerHistory[2].content, 'thanks')
  assert.equal(state.providerHistory[3].content.at(-1).text, `\n\n${SPOKEN_NOTE}`)
  assert.equal(state.transcript[3].text, 'and this')
})

test('clears a custom session title', () => {
  const state = deriveState([
    user('automatic title'),
    makeEvent('title', { text: 'custom title' }),
    makeEvent('title', { text: null }),
  ])
  assert.equal(state.title, null)
})

test('folds tool calls with meta', () => {
  const events = [
    user('edit the file'),
    assistant('', [call('c1', 'edit', { path: 'a.js' })]),
    toolResult('c1', '{"ok":true}'),
    makeEvent('tool_meta', { callId: 'c1', title: 'a.js', status: 'done', durationMs: 12, diff: { hunks: [] } }),
    assistant('done'),
  ]
  const state = deriveState(events)
  const tool = state.transcript.find((i) => i.kind === 'tool')
  assert.equal(tool.title, 'a.js')
  assert.equal(tool.resultText, '{"ok":true}')
  assert.ok(tool.diff)
  assert.equal(state.providerHistory.length, 4)
})

test('rewind chat mode drops the tail, undo restores it', () => {
  const target = user('second question')
  const events = [
    user('first'),
    assistant('answer one'),
    target,
    assistant('answer two'),
  ]
  const rewind = makeEvent('rewind', { target: target.id, mode: 'chat' })
  let state = deriveState([...events, rewind])
  assert.equal(state.transcript.length, 2)
  assert.equal(state.providerHistory.length, 2)

  const undo = makeEvent('rewind_undo', { rewindId: rewind.id })
  state = deriveState([...events, rewind, undo])
  assert.equal(state.transcript.length, 4)
})

test('rewind summary mode appends a summary', () => {
  const target = user('second')
  const events = [user('first'), assistant('one'), target, assistant('two')]
  const rewind = makeEvent('rewind', { target: target.id, mode: 'summary', summaryText: 'talked about one' })
  const state = deriveState([...events, rewind])
  assert.equal(state.transcript.at(-1).kind, 'summary')
  assert.equal(state.providerHistory.at(-1).role, 'assistant')
  assert.match(state.providerHistory.at(-1).content, /talked about one/)
})

test('rewind code mode keeps transcript, marks reverted', () => {
  const events = [
    user('edit'),
    assistant('', [call('c1', 'edit', { path: 'a.js' })]),
    toolResult('c1', '{}'),
    makeEvent('tool_meta', { callId: 'c1', status: 'done', revert: { path: 'a.js', before: 'x', after: 'y' } }),
    assistant('done'),
  ]
  const rewind = makeEvent('rewind', { target: events[0].id, mode: 'code', reverted: ['c1'] })
  const state = deriveState([...events, rewind])
  assert.equal(state.transcript.length, 3)
  assert.equal(state.transcript.find((i) => i.kind === 'tool').status, 'reverted')
})

test('compact resets provider history but keeps transcript', () => {
  const events = [
    user('a'),
    assistant('b'),
    makeEvent('compact', { summary: 'we discussed a' }),
    user('c'),
    assistant('d'),
  ]
  const state = deriveState(events)
  assert.equal(state.providerHistory.length, 4)
  assert.match(state.providerHistory[0].content, /we discussed a/)
  assert.equal(state.transcript.filter((i) => i.kind === 'summary').length, 1)
  assert.equal(state.transcript.length, 5)
})

test('clear resets everything visible', () => {
  const events = [user('a'), assistant('b'), makeEvent('clear', {}), user('c')]
  const state = deriveState(events)
  assert.equal(state.transcript.length, 1)
  assert.equal(state.providerHistory.length, 1)
})

test('spent usage survives rewinds, active usage rolls back', () => {
  const target = user('q2')
  const usage1 = makeEvent('usage', { model: 'google/gemini-2.5-pro', usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 0 } })
  const usage2 = makeEvent('usage', { model: 'google/gemini-2.5-pro', usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30, cachedTokens: 0 } })
  const events = [user('q1'), usage1, assistant('a1'), target, usage2, assistant('a2')]
  const rewind = makeEvent('rewind', { target: target.id, mode: 'chat' })
  const state = deriveState([...events, rewind])
  assert.equal(state.usage.promptTokens, 30)
  assert.equal(state.usage.completionTokens, 15)
  assert.equal(state.usageActive.promptTokens, 10)
  assert.equal(state.usageActive.completionTokens, 5)
  assert.equal(state.usageActiveByModel['google/gemini-2.5-pro'].promptTokens, 10)

  const undo = makeEvent('rewind_undo', { rewindId: rewind.id })
  const restored = deriveState([...events, rewind, undo])
  assert.equal(restored.usageActive.promptTokens, 30)
})

test('reported cost sums per model and stays absent when never reported', () => {
  const or = (cost) => makeEvent('usage', { model: 'openrouter/a/b', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, cost } })
  const plain = makeEvent('usage', { model: 'google/gemini-2.5-pro', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
  const state = deriveState([user('q'), or(0.25), or(0.5), plain, assistant('a')])
  assert.equal(state.usageByModel['openrouter/a/b'].cost, 0.75)
  assert.equal(state.usageActiveByModel['openrouter/a/b'].cost, 0.75)
  assert.equal('cost' in state.usageByModel['google/gemini-2.5-pro'], false)
})

test('effort events track session effort, absent means unset', () => {
  assert.equal(deriveState([user('hi')]).effort, undefined)
  const set = deriveState([user('hi'), makeEvent('effort', { to: 'high' })])
  assert.equal(set.effort, 'high')
  const reset = deriveState([user('hi'), makeEvent('effort', { to: 'high' }), makeEvent('effort', { to: null })])
  assert.equal(reset.effort, null)
})

test('ordered turn transcripts restore interleaved thoughts and tools', () => {
  const hidden = makeEvent('message', { message: { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: '{}' } }] }, hideFromTranscript: true })
  const tool = makeEvent('message', { message: { role: 'tool', tool_call_id: 'call-1', content: 'ok' }, hideFromTranscript: true })
  const trace = makeEvent('turn_transcript', { items: [
    { kind: 'thoughts', text: 'first thought' },
    { kind: 'tool', callId: 'call-1', name: 'read', status: 'done' },
    { kind: 'thoughts', text: 'second thought' },
    { kind: 'assistant', text: 'answer' },
  ] })
  const state = deriveState([user('question'), hidden, tool, trace])
  assert.deepEqual(state.transcript.map((item) => item.kind), ['user', 'thoughts', 'tool', 'thoughts', 'assistant'])
  assert.deepEqual(state.providerHistory.map((message) => message.role), ['user', 'assistant', 'tool'])
  assert.equal(state.toolItems.get('call-1').name, 'read')
})

test('thoughts events become collapsible transcript items', () => {
  const events = [user('hard question'), makeEvent('thoughts', { text: 'step one\nstep two' }), assistant('answer')]
  const state = deriveState(events)
  assert.deepEqual(state.transcript.map((i) => i.kind), ['user', 'thoughts', 'assistant'])
  assert.match(state.transcript[1].text, /step two/)
})

test('shell_note becomes provider context and a transcript notice', () => {
  const note = '[system notification] background shell 2 (npm run dev) exited with code 1.\nRecent output:\nboom'
  const state = deriveState([user('start the server'), assistant('started'), makeEvent('shell_note', { text: note })])
  assert.equal(state.providerHistory.at(-1).role, 'user')
  assert.match(state.providerHistory.at(-1).content, /exited with code 1/)
  assert.equal(state.transcript.at(-1).kind, 'notice')
  assert.doesNotMatch(state.transcript.at(-1).text, /\n/)
})

test('title and color events stick, latest wins', () => {
  const state = deriveState([
    user('hi'),
    makeEvent('title', { text: 'first name' }),
    makeEvent('color', { value: '#60a5fa' }),
    makeEvent('title', { text: 'vets' }),
  ])
  assert.equal(state.title, 'vets')
  assert.equal(state.color, '#60a5fa')
})

test('lastPromptTokens tracks the active conversation size', () => {
  const target = user('q2')
  const usage = (n, lastPrompt) => makeEvent('usage', { model: 'm', usage: { promptTokens: n, completionTokens: 1, totalTokens: n + 1, cachedTokens: 0 }, ...(lastPrompt !== undefined && { lastPrompt }) })
  const events = [user('q1'), usage(100, 100), assistant('a1'), target, usage(900, 900), assistant('a2')]
  assert.equal(deriveState(events).lastPromptTokens, 900)

  const toolTurn = [user('q1'), usage(72000, 28000), assistant('a1')]
  assert.equal(deriveState(toolTurn).lastPromptTokens, 28000)
  assert.equal(deriveState(toolTurn).lastPromptModel, 'm')

  const legacy = [user('q1'), usage(72000), assistant('a1')]
  assert.equal(deriveState(legacy).lastPromptTokens, 0)

  const rewind = makeEvent('rewind', { target: target.id, mode: 'chat' })
  assert.equal(deriveState([...events, rewind]).lastPromptTokens, 100)
  assert.equal(deriveState([...events, makeEvent('clear', {})]).lastPromptTokens, 0)
  assert.equal(deriveState([...events, makeEvent('compact', { summary: 's' })]).lastPromptTokens, 0)
})

test('model_switch tracks current model', () => {
  const events = [
    makeEvent('model_switch', { from: null, to: 'google/gemini-2.5-pro' }),
    user('hi'),
    makeEvent('model_switch', { from: 'google/gemini-2.5-pro', to: 'google/gemini-2.5-flash' }),
  ]
  assert.equal(deriveState(events).model, 'google/gemini-2.5-flash')
})

test('stale large tool results are elided from provider history only', () => {
  const big = 'x'.repeat(5000)
  const events = [
    user('fetch the schema'),
    assistant('', [call('c1', 'web_fetch', { url: 'https://x/big.json' })]),
    toolResult('c1', big),
    assistant('got it'),
    user('next question'),
    assistant('answer'),
    user('another question'),
    assistant('answer two'),
  ]
  const state = deriveState(events)
  const toolMsg = state.providerHistory.find((m) => m.role === 'tool')
  assert.match(toolMsg.content, /elided to save context: 5,000 chars/)
  assert.equal(state.transcript.find((i) => i.kind === 'tool').resultText, big)

  const fresh = deriveState(events.slice(0, 6))
  assert.equal(fresh.providerHistory.find((m) => m.role === 'tool').content, big)

  const small = [
    user('a'),
    assistant('', [call('c2', 'read', {})]),
    toolResult('c2', 'short result'),
    assistant('ok'),
    user('b'),
    assistant('c'),
    user('d'),
  ]
  assert.equal(deriveState(small).providerHistory.find((m) => m.role === 'tool').content, 'short result')
})

test('userEntries and rewindStats', () => {
  const first = user('one')
  const events = [
    first,
    assistant('', [call('c1', 'edit', {})]),
    toolResult('c1', '{}'),
    makeEvent('tool_meta', { callId: 'c1', status: 'done', revert: { path: 'x', before: '', after: '' } }),
    assistant('ok'),
  ]
  const state = deriveState(events)
  const entries = userEntries(state)
  assert.equal(entries.length, 1)
  const stats = rewindStats(state, entries[0].index)
  assert.equal(stats.msgs, 3)
  assert.equal(stats.edits.length, 1)
})

test('a spoken message carries the host\'s own wording of the note when it was sent with one', () => {
  const spoken = makeEvent('message', { message: { role: 'user', content: 'how is it going' }, spoken: 'Answer in one spoken sentence.' })
  const state = deriveState([spoken])
  assert.equal(state.providerHistory[0].content, 'how is it going\n\nAnswer in one spoken sentence.')
  assert.equal(state.transcript[0].text, 'how is it going')
})
