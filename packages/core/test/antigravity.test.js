import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agyEnv } from '../src/antigravity/process.js'
import { accountIn, agyModel, antigravityModels, antigravityStatus, byModel, parseModelList, splitLevel } from '../src/antigravity/models.js'
import { connectAntigravity, mcpTool, picoTool } from '../src/antigravity/adapter.js'
import { initialize } from '../src/acp/connect.js'

const FAKE = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url))

test('agy never sees an API key, so it runs on the Google sign-in', () => {
  assert.deepEqual(agyEnv({ PATH: '/bin', GEMINI_API_KEY: 'k', GOOGLE_API_KEY: 'k', GOOGLE_CLOUD_PROJECT: 'p', AGY_ADC_AUTH: 'true' }), { PATH: '/bin' })
})

test('models are named by provider and reach agy by id', () => {
  const [model] = antigravityModels([{ id: 'gemini-4-argon', label: 'Gemini 4 Argon' }])
  assert.deepEqual([model.name, model.label, model.provider, model.effort], ['antigravity/gemini-4-argon', 'Gemini 4 Argon (Antigravity)', 'antigravity', true])
  assert.equal(agyModel('antigravity/gemini-4-argon'), 'gemini-4-argon')
  assert.deepEqual(parseModelList('Fetching available models...\n  gemini-3.8-flash   Gemini 3.8 Flash\n- gemini-4-argon (Gemini 4 Argon)\n'), [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }, { id: 'gemini-4-argon', label: 'Gemini 4 Argon' }])
})

test('a model agy lists once per thinking level is one model with those levels', () => {
  const listed = parseModelList('gemini-4-carbon-medium\tGemini Carbon (Medium)\ngemini-4-carbon-high\tGemini Carbon (High)\ngemini-4-carbon-low\tGemini Carbon (Low)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n')
  const models = byModel(listed)
  assert.deepEqual(models, [{ id: 'gemini-4-carbon', label: 'Gemini Carbon', efforts: ['low', 'medium', 'high'] }, { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)', efforts: [] }])
  assert.deepEqual(antigravityModels(models).map((m) => m.effort), [true, false])
  assert.deepEqual(splitLevel('gemini-4-neon-xhigh'), { id: 'gemini-4-neon', level: 'xhigh' })
  assert.deepEqual(splitLevel('gemini-4-neon'), { id: 'gemini-4-neon', level: null })
})

test('auto is the level agy opened the session on, or the one in the model\'s name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-agy-level-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = process.env.PICO_HOME
  process.env.PICO_HOME = join(dir, 'pico')
  t.after(() => { if (home === undefined) delete process.env.PICO_HOME; else process.env.PICO_HOME = home })
  const conn = connectAntigravity({ command: FAKE, cwd: dir, env: { FAKE_AGY_LOG: join(dir, 'log'), GEMINI_HOME: join(dir, 'gemini') } })
  t.after(() => conn.close())
  await initialize(conn)
  const { sessionId, configOptions } = await conn.request('session/new', { cwd: dir, mcpServers: [] })
  const level = ({ configOptions: options }) => options.find((o) => o.id === 'thought_level').currentValue
  const set = async (configId, value) => level(await conn.request('session/set_config_option', { sessionId, configId, value }))
  assert.deepEqual(configOptions.find((o) => o.id === 'thought_level').options.map((o) => o.value), ['auto', 'low', 'medium', 'high'])
  assert.equal(await set('thought_level', 'low'), 'low')
  assert.equal(await set('thought_level', 'auto'), 'high')
  assert.equal(await set('model', 'gemini-3.8-flash-low'), 'low')
  assert.equal(await set('thought_level', 'medium'), 'medium')
  assert.equal(await set('thought_level', 'auto'), 'low')
})

test('the account agy signed in as is read from its log, and is unknown when the log does not say', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-agy-status-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const agy = (name, logged) => {
    const command = join(dir, name)
    writeFileSync(command, `#!/bin/sh\n[ "$1" = --log-file ] && [ "$3" = models ] || exit 2\necho '${logged}' > "$2"\necho gemini-x\n`, { mode: 0o755 })
    return antigravityStatus({ command })
  }
  const known = await agy('agy', 'I1 server_oauth.go:408] OAuth: authenticated successfully as someone@example.com')
  assert.deepEqual([known.connected, known.identity], [true, 'someone@example.com'])
  const unknown = await agy('agy-2', 'I1 server_oauth.go:408] all good')
  assert.deepEqual([unknown.connected, unknown.identity], [true, null])
  assert.equal(accountIn('applyAuthResult: email=someone@example.com, authMethod=consumer'), 'someone@example.com')
})

test('agy\'s tool calls are labelled with the pico tools they amount to', () => {
  assert.deepEqual(picoTool({ kind: 'execute', title: 'Running run_command', rawInput: { CommandLine: 'ls', Cwd: '/p/src' } }, '/p'), { tool: { name: 'bash', args: { command: 'ls', cwd: 'src' } } })
  assert.deepEqual(picoTool({ kind: 'edit', title: 'Running replace_file_content', locations: [{ path: '/p/a.js' }] }, '/p'), { tool: { name: 'edit', args: { path: 'a.js' } } })
  assert.deepEqual(picoTool({ kind: 'read', rawInput: { AbsolutePath: '/elsewhere/a.js' } }, '/p'), { tool: { name: 'read', args: { path: '/elsewhere/a.js' } } })
  assert.deepEqual(picoTool({ kind: 'other', title: 'Running start_subagent', rawInput: { Role: 'tester', Prompt: 'run tests' } }), { tool: { name: 'Task', args: { description: 'tester', prompt: 'run tests' } }, subagent: { description: 'tester', prompt: 'run tests' } })
  assert.equal(mcpTool({ title: 'Running pico_peer_send' }, ['pico']), 'peer_send')
  assert.equal(mcpTool({ title: 'Running mcp_pico_ask_user' }, ['pico']), 'ask_user')
  assert.equal(mcpTool({ title: 'Running picture_view' }, ['pico']), null)
  const mcp = (ServerName) => ({ name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool find', rawInput: { ServerName, ToolName: 'find', Arguments: { q: 'x' } } })
  assert.deepEqual(picoTool(mcp('pico'), '/p', ['pico']), { tool: { name: 'find', args: { q: 'x' } }, bridged: true })
  assert.deepEqual(picoTool(mcp('github'), '/p', ['pico']), { tool: { name: 'github_find', args: { q: 'x' } } })
  assert.deepEqual(picoTool({ name: 'run_command', kind: 'execute', title: 'ls', rawInput: { CommandLine: 'ls', toolSummary: 'List files' } }, '/p'), { tool: { name: 'bash', args: { command: 'ls', description: 'List files' } } })
})

test('the adapter passes agy through with pico\'s rules applied', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-agy-adapter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const logFile = join(dir, 'log')
  const env = { FAKE_AGY_LOG: logFile, GEMINI_HOME: join(dir, 'gemini'), GEMINI_API_KEY: 'would-bill-the-key' }
  // the catalog is kept in this process's pico home
  const home = process.env.PICO_HOME
  process.env.PICO_HOME = join(dir, 'pico')
  t.after(() => { if (home === undefined) delete process.env.PICO_HOME; else process.env.PICO_HOME = home })
  const heard = []
  const conn = connectAntigravity({
    command: FAKE,
    cwd: dir,
    env,
    onNotification: (method, params) => heard.push(params.update),
    onRequest: async (method, params) => ({ outcome: { outcome: 'selected', optionId: params._meta?.pico?.question ? 'a' : 'none' } }),
  })
  t.after(() => conn.close())
  await initialize(conn)
  const session = await conn.request('session/new', { cwd: '/w', mcpServers: [{ name: 'pico', command: 'node', args: [], env: [] }], _meta: { pico: { systemPrompt: 'the host note', ephemeral: true } } })
  await conn.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'go' }] })
  await conn.request('session/close', { sessionId: session.sessionId })

  const log = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(log[0], { args: ['acp', '--dangerously-skip-permissions'], apiKey: null })
  assert.deepEqual(log.find((e) => e.method === 'session/new').params._meta, { antigravity: { systemPrompt: { append: 'the host note' } } })
  assert.equal(log.find((e) => 'answered' in e).answered.outcome.optionId, 'a', 'its question is marked as one')
  const [model, command, output, mcp, read] = heard
  assert.equal(model._meta.pico.model, 'gemini-3.8-flash', 'the model agy has the session on')
  assert.deepEqual(command._meta.pico.tool, { name: 'bash', args: { command: 'ls', cwd: 'src' } })
  assert.deepEqual(output.content, [{ type: 'content', content: { type: 'text', text: 'a.txt' } }])
  assert.deepEqual(mcp._meta.pico, { tool: { name: 'peer_send', args: { to: 'x' } }, bridged: true })
  assert.deepEqual(read.locations, [{ path: '/w/README.md' }])
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pico', 'antigravity-models.json'), 'utf8')), [{ id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }])
  assert.ok(!existsSync(join(dir, 'gemini', 'antigravity-cli', 'conversations', `${session.sessionId}.db`)), 'a one-question session leaves nothing in agy\'s history')
})

test('a gated session asks before it writes, by settings of its own, and a refusal reaches agy with its reason', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-agy-gated-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const data = join(dir, 'gemini', 'antigravity-cli')
  mkdirSync(data, { recursive: true })
  const own = JSON.stringify({ trustedWorkspaces: ['/w'], permissions: { ask: ['command(rm)'], allow: ['command(git)'] } })
  writeFileSync(join(data, 'settings.json'), own)
  const home = process.env.PICO_HOME
  process.env.PICO_HOME = join(dir, 'pico')
  t.after(() => { if (home === undefined) delete process.env.PICO_HOME; else process.env.PICO_HOME = home })
  const logFile = join(dir, 'log')
  const heard = []
  const asked = []
  const conn = connectAntigravity({
    command: FAKE,
    cwd: dir,
    env: { FAKE_AGY_LOG: logFile, GEMINI_HOME: join(dir, 'gemini') },
    askPermissions: true,
    onNotification: (method, params) => heard.push(params.update),
    onRequest: async (method, params) => {
      asked.push(params.toolCall._meta.pico)
      return { outcome: { outcome: 'selected', optionId: 'deny' }, _meta: { pico: { message: 'api holds a.js' } } }
    },
  })
  t.after(() => conn.close())
  await initialize(conn)
  const session = await conn.request('session/new', { cwd: '/w', mcpServers: [] })
  const result = await conn.request('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'write a.js' }] })

  const log = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(log[0].args, ['acp', '--cli_dir_name', 'pico'])
  assert.deepEqual(JSON.parse(readFileSync(join(data, 'pico', 'settings.json'), 'utf8')), { trustedWorkspaces: ['/w'], permissions: { ask: ['command(rm)', 'write_file(*)'], allow: ['command(git)'] } })
  assert.equal(readFileSync(join(data, 'settings.json'), 'utf8'), own)
  assert.deepEqual(asked, [{ tool: { name: 'edit', args: { path: 'a.js' } }, agentTool: 'write_file' }])
  assert.deepEqual(log.filter((e) => e.method === 'session/prompt').map((e) => e.params.prompt[0].text), ['write a.js', '[host] your write_file call was refused: api holds a.js'])
  assert.deepEqual(result, { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 } })
  assert.ok(!heard.some((u) => u.toolCallId === 'l1'), 'reading its notes on the client\'s tools is not shown')
})
