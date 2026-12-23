import { test } from 'node:test'
import assert from 'node:assert/strict'
import { claudeArgs, claudeEnv, spawnClaude } from '../src/claude-code/cli.js'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliModel, claudeCodeModels } from '../src/claude-code/models.js'
import { mcpConfig, picoTool, usageOf } from '../src/claude-code/translate.js'
import { fingerprint, seedText, splitTurn } from '../src/engine-history.js'
import { inputSchema } from '../src/tool-bridge.js'
import { createClaudeCodeEngine } from '../src/claude-code/engine.js'
import { createRecorder } from '../src/tools/recorder.js'

test('the child never sees an API key, so it bills the subscription', () => {
  const env = claudeEnv({ PATH: '/bin', ANTHROPIC_API_KEY: 'sk', ANTHROPIC_AUTH_TOKEN: 't', CLAUDECODE: '1' })
  assert.deepEqual(env, { PATH: '/bin' })
})

test('Claude Code runs without permission prompts and with pico taking questions', () => {
  const args = claudeArgs({ model: 'opus', effort: 'high', resume: 'abc', fork: true })
  assert.ok(args.includes('--dangerously-skip-permissions'))
  assert.ok(args.includes('--forward-subagent-text'))
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'AskUserQuestion,EnterWorktree,ExitWorktree')
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 6), ['--model', 'opus', '--effort', 'high', '--resume', 'abc'])
  assert.ok(args.includes('--fork-session'))
  assert.ok(!claudeArgs({ fork: true }).includes('--fork-session'), 'nothing to fork without a session to resume')
})

test('a standalone session has only its host\'s prompt and the tools it names, and nothing of the user\'s', async (t) => {
  const args = claudeArgs({ standalone: { tools: ['Bash', 'Read'] }, systemPromptFile: '/p.md' })
  const after = (flag) => args[args.indexOf(flag) + 1]
  assert.deepEqual([after('--tools'), after('--setting-sources'), after('--system-prompt-snapshot'), after('--system-prompt-file')], ['Bash,Read', '', 'off', '/p.md'])
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'))
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.')])
  const engine = createClaudeCodeEngine({ spawn, standalone: { tools: ['Bash'] }, systemPrompt: () => 'Only this.', bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  await turn(engine, [{ role: 'user', content: 'hello' }])
  const { options } = spawned[0]
  assert.deepEqual([options.standalone, options.systemPrompt, options.appendSystemPrompt], [{ tools: ['Bash'] }, 'Only this.', undefined])
})

test('texts side by side in a message stay apart in a transcript', () => {
  assert.match(seedText([{ role: 'user', content: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }], 'x'), /User:\none\n\ntwo\n/)
})

test('a host can take more of Claude Code\'s own tools away, through the engine to the process', async (t) => {
  const args = claudeArgs({ disallowedTools: ['Task', 'AskUserQuestion'] })
  assert.equal(args[args.indexOf('--disallowedTools') + 1], 'AskUserQuestion,EnterWorktree,ExitWorktree,Task')
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.')])
  const engine = createClaudeCodeEngine({ spawn, disallowedTools: ['Task'], bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  await turn(engine, [{ role: 'user', content: 'hello' }])
  assert.deepEqual(spawned[0].options.disallowedTools, ['Task'])
})

test('a host takes Claude Code tools away per turn, and a changed list starts the session again', async (t) => {
  const { spawn, spawned } = fakeClaude([text('m1', 'One.'), text('m2', 'Two.'), text('m3', 'Three.')])
  const engine = createClaudeCodeEngine({ spawn, disallowedTools: ['Task'], bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const host = (disallowedTools) => ({ host: { sessionId: 'pico-1', cwd: '/p', env: {}, disallowedTools } })
  const first = await turn(engine, [{ role: 'user', content: 'one' }], host(['WebSearch']))
  assert.deepEqual(spawned[0].options.disallowedTools, ['Task', 'WebSearch'])
  const history = [{ role: 'user', content: 'one' }, ...first.result.messages]
  const second = await turn(engine, [...history, { role: 'user', content: 'two' }], { ...host(['WebSearch']), host: { ...host(['WebSearch']).host, engineState: first.result.engineState } })
  assert.equal(spawned.length, 1, 'the same list keeps the session running')
  const later = [...history, { role: 'user', content: 'two' }, ...second.result.messages, { role: 'user', content: 'three' }]
  await turn(engine, later, { host: { ...host([]).host, engineState: second.result.engineState } })
  assert.equal(spawned.length, 2)
  assert.deepEqual(spawned[1].options.disallowedTools, ['Task'])
})

test('a prompt larger than Linux allows in one argument reaches Claude Code by file, removed once it exits', async () => {
  const fake = join(mkdtempSync(join(tmpdir(), 'pico-test-')), 'claude')
  writeFileSync(fake, `#!/bin/sh
while [ "$1" != --append-system-prompt-file ]; do shift; done
printf '{"type":"seen","file":"%s","size":%s}\n' "$2" "$(wc -c < "$2")"
`)
  chmodSync(fake, 0o755)
  const prompt = 'x'.repeat(200000)
  const seen = await new Promise((resolve, reject) => {
    let message
    spawnClaude({ command: fake, cwd: tmpdir(), env: {}, appendSystemPrompt: prompt, onMessage: (m) => { message = m }, onExit: ({ error }) => (error ? reject(error) : resolve(message)) })
  })
  assert.equal(seen.size, prompt.length)
  assert.ok(!existsSync(seen.file))
})

test('models are named by provider and reach the CLI by alias', () => {
  const models = claudeCodeModels()
  assert.deepEqual(models.map((m) => m.name), ['claude-code/fable', 'claude-code/opus', 'claude-code/sonnet', 'claude-code/haiku'])
  assert.ok(models.every((m) => m.provider === 'claude-code' && m.effort && m.context === 1000000))
  assert.equal(cliModel('claude-code/opus'), 'opus')
})

test('Claude tools render as the pico tools they correspond to', () => {
  assert.deepEqual(picoTool('Bash', { command: 'ls', description: 'List' }), { name: 'bash', args: { command: 'ls', description: 'List' } })
  assert.deepEqual(picoTool('Edit', { file_path: '/p/src/a.js', old_string: 'a', new_string: 'b' }, '/p'), { name: 'edit', args: { path: 'src/a.js', oldText: 'a', newText: 'b' } })
  assert.deepEqual(picoTool('Read', { file_path: '/elsewhere/a.js' }, '/p'), { name: 'read', args: { path: '/elsewhere/a.js' } })
  assert.deepEqual(picoTool('mcp__pico__peer_send', { to: 'x', message: 'hi' }, '/p', ['pico']), { name: 'peer_send', args: { to: 'x', message: 'hi' }, bridged: true })
  assert.deepEqual(picoTool('mcp__other__thing', {}, '/p', ['pico']), { name: 'mcp__other__thing', args: {} })
  assert.deepEqual(picoTool('WebFetch', { url: 'u' }), { name: 'WebFetch', args: { url: 'u' } })
})

test('usage counts every input token a request carried', () => {
  assert.deepEqual(usageOf({ input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 5 }), { inputTokens: 2, cachedReadTokens: 100, cachedWriteTokens: 10, outputTokens: 5, thoughtTokens: 0 })
})

test('the client\'s MCP servers reach Claude Code as its own config', () => {
  assert.deepEqual(mcpConfig([
    { name: 'pico', command: 'node', args: ['bridge.js'], env: [{ name: 'SOCKET', value: '/s' }] },
    { type: 'http', name: 'docs', url: 'https://d', headers: [{ name: 'Authorization', value: 'k' }] },
  ]), { mcpServers: { pico: { type: 'stdio', command: 'node', args: ['bridge.js'], env: { SOCKET: '/s' } }, docs: { type: 'http', url: 'https://d', headers: { Authorization: 'k' } } } })
})

test('a turn is what follows the last thing the model said', () => {
  const history = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'note' }, { role: 'user', content: 'c' }]
  assert.deepEqual(splitTurn(history), { prior: history.slice(0, 2), input: history.slice(2) })
})

test('the history fingerprint ignores tool results pico later elides or trims', () => {
  const call = { id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }
  const before = [{ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: 'c1', content: 'long output' }]
  const after = [before[0], { role: 'tool', tool_call_id: 'c1', content: '[tool result elided]' }]
  assert.equal(fingerprint(before), fingerprint(after))
  assert.notEqual(fingerprint(before), fingerprint([...before, { role: 'user', content: 'x' }]))
})

test('pico tool schemas become JSON Schema for MCP', () => {
  assert.deepEqual(inputSchema({ to: { type: 'string', description: 'who' }, tail: { type: 'number', optional: true } }), {
    type: 'object', properties: { to: { type: 'string', description: 'who' }, tail: { type: 'number' } }, required: ['to'],
  })
})

// ---- the engine against a scripted Claude Code ----

const SESSION = 'claude-session-1'

// a stand-in for one `claude` process: each user message it is sent is
// answered by the next scripted reply
// each reply ends the turn, except one marked `goesOn`
function fakeClaude(replies) {
  const spawned = []
  const spawn = (options) => {
    const proc = { options, sent: [], alive: true }
    spawned.push(proc)
    queueMicrotask(() => options.onMessage({ type: 'system', subtype: 'init', session_id: SESSION }))
    Object.assign(proc, {
      send(content, id) {
        proc.sent.push(content)
        const reply = replies.shift() ?? []
        setTimeout(() => {
          options.onMessage({ type: 'user', uuid: id, isReplay: true, message: { role: 'user', content } })
          for (const message of reply) options.onMessage(message)
          if (!reply.goesOn) options.onMessage({ type: 'result', subtype: 'success', is_error: false, session_id: SESSION })
        }, 1)
        return true
      },
      interrupt: async () => null,
      close() { proc.alive = false },
    })
    return proc
  }
  return { spawn, spawned }
}

const fakeBridge = () => {
  const bridge = { turns: [], server: () => ({ name: 'pico', command: 'node', args: [], env: {} }), setTurn(tools, claim) { bridge.turns.push(tools); bridge.claim = claim }, close: async () => {} }
  return bridge
}

const text = (id, value) => [
  { type: 'stream_event', event: { type: 'message_start', message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } } },
  { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: value } } },
  { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 7 } } },
  { type: 'assistant', message: { id, content: [{ type: 'text', text: value }] } },
]

async function turn(engine, history, extra = {}) {
  const events = []
  const recorder = createRecorder()
  const result = await engine.run({ history, tools: [], recorder, modelName: 'claude-code/opus', effort: 'high', onStream: (event) => events.push(event), host: { sessionId: 'pico-1', cwd: '/p', env: {} }, ...extra })
  return { result, events, recorder }
}

test('a turn streams, runs tools, and returns pico history', async (t) => {
  const bash = { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls', description: 'List' } }] } }
  const output = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'a.txt' }] }, tool_use_result: { stdout: 'a.txt', stderr: '' } }
  const { spawn, spawned } = fakeClaude([[...text('m1', 'Looking.'), bash, output, ...text('m2', 'One file.')]])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())

  const { result, events, recorder } = await turn(engine, [{ role: 'user', content: 'what is here?' }])
  assert.deepEqual(spawned[0].sent, [[{ type: 'text', text: 'what is here?' }]])
  assert.deepEqual(spawned[0].options.model, 'opus')
  assert.deepEqual(events.map((e) => e.type).filter((type) => type !== 'usage'), ['context', 'content', 'context', 'tool_calls_ready', 'tool_executing', 'tool_complete', 'context', 'content', 'context'])
  assert.deepEqual(result.messages, [
    { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'tu1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls","description":"List"}' } }] },
    { role: 'tool', tool_call_id: 'tu1', content: 'a.txt' },
    { role: 'assistant', content: 'One file.' },
  ])
  assert.equal(recorder.entries[0].callId, 'tu1')
  assert.equal(recorder.entries[0].fullOutput, 'a.txt')
  assert.deepEqual(result.usage, { promptTokens: 200, completionTokens: 14, totalTokens: 214, cachedTokens: 180, thoughtTokens: 0 })
  assert.equal(result.lastPromptTokens, 100)
  assert.equal(result.interrupted, false)
  assert.equal(result.engineState.sessionId, spawned[0].options.sessionId)
  assert.match(result.engineState.sessionId, /^[0-9a-f-]{36}$/)
})

test('the next turn sends only what is new to the same process', async (t) => {
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.'), text('m2', 'Still here.')])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const first = [{ role: 'user', content: 'hello' }]
  const { result } = await turn(engine, first)
  await turn(engine, [...first, ...result.messages, { role: 'user', content: '[system notification] a shell exited' }, { role: 'user', content: 'again' }])
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].sent[1], [{ type: 'text', text: '[system notification] a shell exited' }, { type: 'text', text: 'again' }])
})

test('a history Claude Code has not seen starts a new session seeded with it', async (t) => {
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.'), text('m2', 'Fresh.')])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  await turn(engine, [{ role: 'user', content: 'hello' }])
  // the conversation was rewritten under it, as a rewind or steer does
  await turn(engine, [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Something else.' }, { role: 'user', content: 'go on' }])
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].options.resume, null)
  const [seed, input] = spawned[1].sent[0]
  assert.equal(seed.text, seedText([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Something else.' }], 'Claude Code'))
  assert.deepEqual(input, { type: 'text', text: 'go on' })
})

test('a restarted host resumes the saved Claude session, and a fork forks it', async (t) => {
  const history = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi.' }]
  // saved by the engine before the ACP layer, which named the session claudeSessionId
  const saved = { claudeSessionId: 'saved', owner: 'pico-1', synced: fingerprint(history) }
  const { spawn, spawned } = fakeClaude([text('m1', 'Back.'), text('m2', 'Forked.')])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const next = [...history, { role: 'user', content: 'continue' }]
  await turn(engine, next, { host: { sessionId: 'pico-1', cwd: '/p', env: {}, engineState: saved } })
  assert.equal(spawned[0].options.resume, 'saved')
  assert.equal(spawned[0].options.fork, false)
  assert.deepEqual(spawned[0].sent[0], [{ type: 'text', text: 'continue' }])
  await turn(engine, next, { host: { sessionId: 'pico-2', cwd: '/p', env: {}, engineState: saved } })
  assert.equal(spawned[1].options.resume, 'saved')
  assert.equal(spawned[1].options.fork, true)
})

test('a replaced process that exits or speaks late does not reach the next turn', async (t) => {
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.')])
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      const proc = spawn(options)
      if (spawned.length === 1) {
        // the first process outlives its close: it streams once more, then exits
        proc.close = () => setTimeout(() => {
          options.onMessage(text('stale', 'Stale.')[1])
          options.onExit({ error: null, stderr: '' })
        }, 1)
      } else {
        proc.send = (content) => {
          proc.sent.push(content)
          setTimeout(() => {
            for (const message of text('m2', 'Fresh.')) options.onMessage(message)
            options.onMessage({ type: 'result', is_error: false, session_id: SESSION })
          }, 10)
          return true
        }
      }
      return proc
    },
    bridge: async () => fakeBridge(),
  })
  t.after(() => engine.releaseAll())
  await turn(engine, [{ role: 'user', content: 'hello' }])
  // a rewind: the history moved, so the first process is replaced
  const { result, events } = await turn(engine, [{ role: 'user', content: 'hello again' }])
  assert.equal(spawned.length, 2)
  assert.equal(result.error, undefined)
  assert.deepEqual(events.filter((e) => e.type === 'content').map((e) => e.content), ['Fresh.'])
  assert.deepEqual(result.messages, [{ role: 'assistant', content: 'Fresh.' }])
})

test('a pico tool called through the bridge is recorded under Claude\'s call id', async (t) => {
  const bridges = []
  const call = { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu9', name: 'mcp__pico__peer_send', input: { to: 'b', message: 'hi' } }] } }
  const { spawn } = fakeClaude([])
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      const proc = spawn(options)
      proc.send = (content) => {
        proc.sent.push(content)
        setTimeout(async () => {
          options.onMessage(call)
          // Claude Code runs the call through the MCP bridge
          const bridge = bridges[0]
          await bridge.claim('peer_send', { to: 'b', message: 'hi' })
          await bridge.turns[0].find((tool) => tool.name === 'peer_send').execute({ to: 'b', message: 'hi' })
          options.onMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu9', content: '{"delivered":true}' }] } })
          options.onMessage({ type: 'result', is_error: false, session_id: SESSION })
        }, 1)
        return true
      }
      return proc
    },
    bridge: async () => { const bridge = fakeBridge(); bridges.push(bridge); return bridge },
  })
  t.after(() => engine.releaseAll())
  const recorder = createRecorder()
  const { recorded } = await import('../src/tools/recorder.js')
  const tools = [
    { name: 'peer_send', description: 'send', schema: {}, execute: recorded(recorder, 'peer_send', async () => ({ delivered: true })) },
    { name: 'bash', description: 'covered by Claude', schema: {}, execute: async () => null },
  ]
  const events = []
  await engine.run({ history: [{ role: 'user', content: 'tell b hi' }], tools, recorder, modelName: 'claude-code/opus', onStream: (e) => events.push(e), host: { sessionId: 'pico-1', cwd: '/p', env: {} } })
  assert.deepEqual(bridges[0].turns[0].map((tool) => tool.name), ['peer_send'], 'tools Claude Code has its own of are not offered')
  assert.equal(recorder.entries.length, 1)
  assert.equal(recorder.entries[0].callId, 'tu9')
  assert.equal(events.find((e) => e.type === 'tool_executing').call.function.name, 'peer_send')
})

test('an interrupted turn closes its open calls so the history stays valid', async (t) => {
  const call = { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 9' } }] } }
  const { spawn } = fakeClaude([])
  const controller = new AbortController()
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      const proc = spawn(options)
      proc.send = () => { setTimeout(() => { options.onMessage(call); controller.abort() }, 1); return true }
      proc.interrupt = async () => { setTimeout(() => options.onMessage({ type: 'result', is_error: false, session_id: SESSION }), 1) }
      return proc
    },
    bridge: async () => fakeBridge(),
  })
  t.after(() => engine.releaseAll())
  const { result } = await turn(engine, [{ role: 'user', content: 'wait' }], { signal: controller.signal })
  assert.equal(result.interrupted, true)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.messages.at(-1), { role: 'tool', tool_call_id: 'tu1', content: '[interrupted before it finished]' })
})

test('a process that cannot start fails the turn with the reason', async (t) => {
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      setTimeout(() => options.onExit({ error: new Error('claude not found; install Claude Code and sign in with claude auth login') }), 1)
      return { send: () => true, close() {}, interrupt: async () => null }
    },
    bridge: async () => fakeBridge(),
  })
  t.after(() => engine.releaseAll())
  const { result } = await turn(engine, [{ role: 'user', content: 'hi' }])
  assert.match(result.error, /claude not found/)
  assert.equal(result.engineState.sessionId, null)
})

test('Claude\'s subagents are tracked as pico agents while they work', async (t) => {
  const task = (id, description) => ({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id, name: 'Agent', input: { description, prompt: `do ${description}` } }] } })
  const reply = [
    task('a1', 'first'), task('a2', 'second'),
    { type: 'assistant', parent_tool_use_id: 'a1', message: { id: 's1', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', parent_tool_use_id: 'a1', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'a.txt' }] } },
    { type: 'assistant', parent_tool_use_id: 'a1', message: { id: 's2', content: [{ type: 'text', text: 'one file' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: '[Subagent hand-back] framed: one file' }] }, tool_use_result: { content: [{ type: 'text', text: 'one file' }] } },
  ]
  const { spawn } = fakeClaude([reply])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const tracked = []
  const subagents = {
    start(options) {
      const agent = { options, events: [], finished: null }
      tracked.push(agent)
      return { event: (e) => agent.events.push(e), finish: (r) => { agent.finished = r } }
    },
  }
  const { result } = await turn(engine, [{ role: 'user', content: 'split it' }], { host: { sessionId: 'pico-1', cwd: '/p', env: {}, subagents } })
  assert.deepEqual(tracked.map((a) => a.options.description), ['first', 'second'])
  const [first, second] = tracked
  assert.equal(first.options.model, 'claude-code/opus')
  assert.deepEqual(first.events.map((e) => e.type), ['tool_executing', 'tool_complete', 'content'])
  assert.equal(first.events[0].call.function.name, 'bash')
  assert.deepEqual(first.finished, { result: 'one file' })
  assert.deepEqual(second.finished, { interrupted: true }, 'one still running when the turn ended')
  assert.ok(!result.messages.some((m) => m.tool_calls?.some((c) => c.id === 'b1')), 'a subagent\'s calls stay out of the session history')
})

test('a note that arrives mid-turn waits until no call is still running', async (t) => {
  const task = (id) => ({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id, name: 'Agent', input: { description: id, prompt: id } }] } })
  const done = (id) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `${id} done` }] } })
  const { spawn, spawned } = fakeClaude([[task('a1'), task('a2'), done('a1'), done('a2')]])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  let asked = 0
  const beforeRequest = async () => { asked++; return [{ role: 'user', content: '[peer input] hello' }] }
  const { result } = await turn(engine, [{ role: 'user', content: 'split it' }], { beforeRequest })
  assert.equal(asked, 1, 'not asked while a2 was still running')
  assert.deepEqual(spawned[0].sent[1], [{ type: 'text', text: '[peer input] hello' }])
  assert.deepEqual(result.messages.map((m) => m.role), ['assistant', 'tool', 'tool', 'user'])
})

test('Claude goes on calling tools after a note that arrives mid-turn', async (t) => {
  const bash = (id) => [
    { type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `${id} done` }] } },
  ]
  const { spawn } = fakeClaude([Object.assign(bash('a1'), { goesOn: true }), bash('a2')])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const notes = [{ role: 'user', content: 'also this' }]
  const { result } = await turn(engine, [{ role: 'user', content: 'go' }], { beforeRequest: async () => notes.splice(0) })
  assert.deepEqual(result.messages.map((m) => [m.role, m.content]), [['assistant', ''], ['tool', 'a1 done'], ['user', 'also this'], ['assistant', ''], ['tool', 'a2 done']])
})

// a Claude that runs one command, played by hand: `sent` holds what it was sent, with the ids
function handClaude() {
  const procs = []
  const spawn = (options) => {
    const proc = { options, sent: [], alive: true, send(content, id) { proc.sent.push({ content, id }); return true }, interrupt: async () => { proc.interrupted = true }, close() { proc.alive = false } }
    procs.push(proc)
    return proc
  }
  const until = async (ready) => { while (!ready()) await new Promise((resolve) => setTimeout(resolve, 1)) }
  const say = (message) => procs.at(-1).options.onMessage(message)
  return {
    spawn,
    procs,
    until,
    say,
    read: ({ content, id }) => say({ type: 'user', uuid: id, isReplay: true, message: { role: 'user', content } }),
    result: (more = {}) => say({ type: 'result', subtype: 'success', is_error: false, ...more }),
    command() {
      say({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'a1', name: 'Bash', input: { command: 'ls' } }] } })
      say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'done' }] } })
    },
  }
}

const handTurn = async (t) => {
  const claude = handClaude()
  const engine = createClaudeCodeEngine({ spawn: claude.spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const controller = new AbortController()
  const notes = [{ role: 'user', content: 'and the other one' }]
  let over = false
  const done = turn(engine, [{ role: 'user', content: 'go' }], { signal: controller.signal, beforeRequest: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return notes.splice(0) } }).finally(() => { over = true })
  await claude.until(() => claude.procs[0]?.sent.length)
  claude.read(claude.procs[0].sent[0])
  claude.command()
  return { claude, engine, controller, done, isOver: () => over }
}

test('Claude waits between its steps until what came meanwhile is sent', async (t) => {
  const { claude, done } = await handTurn(t)
  const [proc] = claude.procs
  assert.equal(proc.sent.length, 1)
  await proc.options.betweenSteps()
  assert.deepEqual(proc.sent[1].content, [{ type: 'text', text: 'and the other one' }])
  claude.read(proc.sent[1])
  claude.result()
  await done
})

test('a turn goes on until Claude has read every message, with its answer to each', async (t) => {
  const { claude, done, isOver } = await handTurn(t)
  const [proc] = claude.procs
  await claude.until(() => proc.sent[1])
  for (const message of text('m2', 'Done.')) claude.say(message)
  claude.result()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(isOver(), false)
  claude.read(proc.sent[1])
  for (const message of text('m3', 'That one too.')) claude.say(message)
  claude.result()
  const { result } = await done
  assert.equal(result.messages.at(-1).content, 'Done.\n\nThat one too.')
  assert.equal(proc.alive, true)
})

test('a turn stopped before Claude read a message starts Claude over, from a history that has it', async (t) => {
  const { claude, engine, controller, done } = await handTurn(t)
  const [proc] = claude.procs
  await claude.until(() => proc.sent[1])
  controller.abort()
  claude.result({ is_error: true, subtype: 'error_during_execution' })
  const { result } = await done
  assert.equal(result.interrupted, true)
  assert.equal(proc.alive, false, 'nothing left to answer it unheard')
  const next = turn(engine, [{ role: 'user', content: 'go' }, ...result.messages, { role: 'user', content: 'go on' }], { host: { sessionId: 'pico-1', cwd: '/p', env: {}, engineState: result.engineState } })
  await claude.until(() => claude.procs[1]?.sent.length)
  assert.match(JSON.stringify(claude.procs[1].sent[0].content), /and the other one/)
  claude.read(claude.procs[1].sent[0])
  claude.result()
  await next
})

test('pico\'s memories reach Claude in place of its own, under the bridge\'s tool names', async (t) => {
  const { spawn, spawned } = fakeClaude([text('m1', 'Hi.')])
  const engine = createClaudeCodeEngine({ spawn, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const index = 'Memories you have saved. load one with the recall tool when its content is relevant\n- deploys (project): production deploys by hand'
  await turn(engine, [{ role: 'user', content: 'hello' }], { host: { sessionId: 'pico-1', cwd: '/p', env: {}, memoryIndexText: index } })
  assert.match(spawned[0].options.appendSystemPrompt, /- deploys \(project\): production deploys by hand/)
  assert.match(spawned[0].options.appendSystemPrompt, /the mcp__pico__recall tool/)
})

test('an mcp server\'s schema reaches Claude whole: a list-or-null parameter, and none at all', () => {
  const expand = { anyOf: [{ type: 'array', items: { type: 'string', enum: ['summary', 'transcript'] } }, { type: 'null' }], default: null }
  const schema = { type: 'object', properties: { id: { type: 'string' }, expand }, required: ['id'], additionalProperties: false }
  assert.equal(inputSchema(schema), schema)
  const bare = { type: 'object' }
  assert.equal(inputSchema(bare), bare)
})

test('an edit keeps its diff and what rewind needs to undo it', async (t) => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'pico-claude-edit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'a.txt')
  writeFileSync(file, 'alpha\nbeta\n')
  const edit = { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: file, old_string: 'beta', new_string: 'BETA' } }] } }
  const { spawn } = fakeClaude([])
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      const proc = spawn(options)
      proc.send = () => {
        setTimeout(() => {
          options.onMessage(edit)
          writeFileSync(file, 'alpha\nBETA\n')
          options.onMessage({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'updated' }] }, tool_use_result: { filePath: file, originalFile: 'alpha\nbeta\n', structuredPatch: [] } })
          options.onMessage({ type: 'result', is_error: false, session_id: SESSION })
        }, 1)
        return true
      }
      return proc
    },
    bridge: async () => fakeBridge(),
  })
  t.after(() => engine.releaseAll())
  const { recorder } = await turn(engine, [{ role: 'user', content: 'shout beta' }], { host: { sessionId: 'pico-1', cwd: dir, env: {} } })
  const [entry] = recorder.entries
  assert.equal(entry.name, 'edit')
  assert.equal(entry.status, 'done')
  assert.equal(entry.diff.path, 'a.txt')
  assert.deepEqual([entry.diff.additions, entry.diff.deletions], [1, 1])
  assert.equal(entry.revert.path, file)
  assert.deepEqual(entry.revert.splices, [{ start: 6, oldText: 'beta', newText: 'BETA' }])
})

test('a host that gates tools runs Claude Code with its permission checks and answers them', async () => {
  assert.ok(!claudeArgs({ gated: true }).includes('--dangerously-skip-permissions'))
  assert.deepEqual(claudeArgs({ gated: true }).slice(7, 9), ['--permission-prompt-tool', 'stdio'])

  // a scripted claude asks twice, then prints the answers it got
  const fake = join(mkdtempSync(join(tmpdir(), 'pico-test-')), 'claude')
  writeFileSync(fake, `#!/bin/sh
printf '%s\\n' "$*" | grep -q -- --dangerously-skip-permissions && printf '{"type":"skipped"}\\n'
printf '{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Edit","input":{"file_path":"/p/a.js"},"tool_use_id":"tu1"}}\\n'
printf '{"type":"control_request","request_id":"r2","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"},"tool_use_id":"tu2"}}\\n'
n=0
while read -r line; do
  case "$line" in *control_response*) printf '{"type":"answer","line":%s}\\n' "$line"; n=$((n+1)) ;; esac
  [ $n -ge 2 ] && break
done
`)
  chmodSync(fake, 0o755)
  const asked = []
  const answers = []
  const messages = await new Promise((resolve) => {
    const seen = []
    spawnClaude({
      command: fake,
      cwd: tmpdir(),
      env: {},
      canUseTool: async (request) => { asked.push(request.tool_name); return request.tool_name === 'Edit' ? { behavior: 'deny', message: 'held by b' } : { behavior: 'allow' } },
      onMessage: (m) => { seen.push(m); if (m.type === 'answer') answers.push(m.line.response) },
      onExit: () => resolve(seen),
    })
  })
  assert.ok(!messages.some((m) => m.type === 'skipped'))
  assert.deepEqual(asked, ['Edit', 'Bash'])
  const byId = Object.fromEntries(answers.map((a) => [a.request_id, a.response]))
  assert.deepEqual(byId.r1, { behavior: 'deny', message: 'held by b' })
  assert.deepEqual(byId.r2, { behavior: 'allow', updatedInput: { command: 'ls' } })
})

test('the engine passes Claude Code\'s permission requests to the host\'s canUseTool', async (t) => {
  const { spawn, spawned } = fakeClaude([])
  const decisions = []
  const engine = createClaudeCodeEngine({
    spawn: (options) => {
      const proc = spawn(options)
      proc.send = (content) => {
        proc.sent.push(content)
        setTimeout(async () => {
          decisions.push(await options.canUseTool({ tool_name: 'Edit', input: { file_path: '/p/a.js' }, tool_use_id: 'tu1' }))
          decisions.push(await options.canUseTool({ tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu2' }))
          options.onMessage({ type: 'result', is_error: false, session_id: SESSION })
        }, 1)
        return true
      }
      return proc
    },
    bridge: async () => fakeBridge(),
  })
  t.after(() => engine.releaseAll())
  const asked = []
  const canUseTool = ({ tool, input }) => { asked.push({ tool, input }); return tool === 'Edit' ? { allow: false, message: 'b holds a.js' } : { allow: true } }
  await turn(engine, [{ role: 'user', content: 'edit a.js' }], { host: { sessionId: 'pico-1', cwd: '/p', env: {}, canUseTool } })
  assert.deepEqual(asked, [{ tool: 'Edit', input: { file_path: '/p/a.js' } }, { tool: 'Bash', input: { command: 'ls' } }])
  assert.deepEqual(decisions, [{ behavior: 'deny', message: 'b holds a.js' }, { behavior: 'allow' }])

  // without a callback nothing is asked, as before
  const plain = fakeClaude([[]])
  const ungated = createClaudeCodeEngine({ spawn: plain.spawn, bridge: async () => fakeBridge() })
  t.after(() => ungated.releaseAll())
  await turn(ungated, [{ role: 'user', content: 'hi' }])
  assert.equal(plain.spawned[0].options.canUseTool, undefined)
  assert.ok(spawned[0].options.canUseTool)
})

// ---- which model answers ----

// a `claude` whose `opus` names whatever `release.opus` said when it started, as the real one does
function releasedClaude(release, replies) {
  const spawned = []
  const spawn = (options) => {
    const id = options.model === 'opus' ? release.opus : options.model
    const proc = { options, id, sent: [], alive: true, initialized: Promise.resolve({ models: [{ value: 'opus', resolvedModel: id }] }) }
    spawned.push(proc)
    return Object.assign(proc, {
      send(content) {
        proc.sent.push(content)
        const said = replies.shift() ?? 'ok'
        setTimeout(() => {
          options.onMessage({ type: 'system', subtype: 'init', model: id })
          options.onMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: `m${spawned.length}-${proc.sent.length}`, model: id } } })
          options.onMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: said } } })
          options.onMessage({ type: 'result', subtype: 'success', is_error: false })
        }, 1)
        return true
      },
      interrupt: async () => null,
      close() { proc.alive = false },
    })
  }
  return { spawn, spawned, resolveModel: async ({ model }) => (model === 'opus' ? release.opus : null) }
}

// a conversation played turn by turn on one engine
function conversation(engine) {
  let history = []
  let engineState = null
  return async (text, modelName = 'claude-code/opus') => {
    history = [...history, { role: 'user', content: text }]
    const out = await turn(engine, history, { modelName, host: { sessionId: 'pico-1', cwd: '/p', env: {}, engineState } })
    history = [...history, ...out.result.messages]
    engineState = out.result.engineState
    return out
  }
}

test('each turn reports the exact model that answered, never the alias', async (t) => {
  const claude = releasedClaude({ opus: 'claude-opus-5-5' }, [])
  const engine = createClaudeCodeEngine({ ...claude, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const { result, events } = await conversation(engine)('one')
  assert.equal(result.model, 'claude-opus-5-5')
  assert.deepEqual(events[0], { type: 'model', model: 'claude-opus-5-5' }, 'before anything it wrote')
  assert.equal(events.filter((e) => e.type === 'model').length, 1)
})

test('an alias that names a newer model restarts the process on the same session before the next turn', async (t) => {
  const release = { opus: 'claude-opus-5-5' }
  const { spawned, ...claude } = releasedClaude(release, [])
  const engine = createClaudeCodeEngine({ ...claude, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const say = conversation(engine)
  await say('one')
  await say('two')
  assert.equal(spawned.length, 1, 'nothing changed, so the process stays')
  release.opus = 'claude-opus-5-6'
  const { result } = await say('three')
  assert.equal(result.model, 'claude-opus-5-6')
  assert.equal(spawned.length, 2)
  assert.equal(spawned[0].alive, false)
  assert.equal(spawned[1].options.resume, spawned[0].options.sessionId)
  assert.deepEqual(spawned[1].sent, [[{ type: 'text', text: 'three' }]], 'the session is resumed, not told over')
})

test('a process that starts on an outdated model is replaced before it is sent anything, still as a new session', async (t) => {
  const release = { opus: 'claude-opus-5-5' }
  const { spawned, ...claude } = releasedClaude(release, [])
  const engine = createClaudeCodeEngine({ ...claude, resolveModel: async () => (release.opus = 'claude-opus-5-6'), bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const { result } = await conversation(engine)('one')
  assert.equal(result.model, 'claude-opus-5-6')
  assert.deepEqual(spawned.map((p) => p.sent.length), [0, 1])
  assert.equal(spawned[1].options.resume, null, 'there is no session to resume yet')
  assert.equal(spawned[1].options.sessionId, spawned[0].options.sessionId)
})

test('choosing another model restarts the process, and one whose current model cannot be learned stays', async (t) => {
  const { spawned, ...claude } = releasedClaude({ opus: 'claude-opus-5-6' }, [])
  const engine = createClaudeCodeEngine({ ...claude, resolveModel: async () => { throw new Error('offline') }, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const say = conversation(engine)
  await say('one')
  await say('two')
  assert.equal(spawned.length, 1)
  const { result } = await say('three', 'claude-code/claude-opus-5-5')
  assert.equal(result.model, 'claude-opus-5-5')
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].options.resume, spawned[0].options.sessionId)
})

test('a `claude` updated on disk restarts the process on the same session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = join(dir, 'claude')
  writeFileSync(command, 'one')
  const { spawned, ...claude } = releasedClaude({ opus: 'claude-opus-5-6' }, [])
  const engine = createClaudeCodeEngine({ ...claude, command, bridge: async () => fakeBridge() })
  t.after(() => engine.releaseAll())
  const say = conversation(engine)
  await say('one')
  await say('two')
  assert.equal(spawned.length, 1)
  writeFileSync(command, 'a newer build')
  await say('three')
  assert.equal(spawned.length, 2)
  assert.equal(spawned[1].options.resume, spawned[0].options.sessionId)
  assert.deepEqual(spawned[1].sent, [[{ type: 'text', text: 'three' }]])
})
