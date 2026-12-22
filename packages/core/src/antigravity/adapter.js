// Antigravity as an ACP agent: Google's `agy acp` already speaks ACP, so
// this adapter passes every message through, and adds only pico's rules
// and what pico knows of agy's tools:
//
// - agy runs without API keys in its environment (process.js), on the
//   Google sign-in it keeps, with no permission prompts
// - pico's instructions reach agy as its own system prompt extension
// - each tool call is labelled with the pico tool it amounts to, from
//   agy's own argument names; a call to the client's MCP server, and one
//   that starts a subagent, say so
// - a permission agy means as a question to the person is marked as one
// - a refusal ends agy's turn without agy learning the reason, so the
//   adapter tells it and has it go on
// - agy reading the descriptions it keeps of the client's tools is not shown
// - the models a session offers are kept as the catalog (models.js)
// - the model a session is on, as agy names it, is reported with each prompt
// - agy opens every session on its own thinking level, a resumed one too, and has
//   no way to ask for that level again, so the adapter offers it as `auto`
// - a session opened for one question is removed from agy's history

import { join, sep } from 'node:path'
import { spawnAgent } from '../acp/connect.js'
import { modelOption, modelsOffered, shortPath, thoughtOption, thoughtValue } from '../acp/translate.js'
import { agyArgs, agyEnv } from './process.js'
import { agyCommand, splitLevel, writeCatalog } from './models.js'
import { agyDataDir, forgetConversation } from './conversations.js'

const pick = (input, keys) => {
  for (const key of keys) if (input?.[key] != null && input[key] !== '') return input[key]
  return undefined
}
const PATH_KEYS = ['AbsolutePath', 'absolute_path', 'TargetFile', 'target_file', 'FilePath', 'file_path', 'Path', 'path']
const COMMAND_KEYS = ['CommandLine', 'command_line', 'commandLine', 'command']
const CWD_KEYS = ['Cwd', 'WorkingDirectory', 'working_dir', 'workingDir', 'cwd']
const SUBAGENT_TOOLS = new Set(['start_subagent', 'invoke_subagent'])

// what an agy tool call names itself by: its `name`, or in its title,
// "Running run_command" while it runs, "Run run_command?" while it waits
// for approval
export function agyToolName(call = {}) {
  if (typeof call.name === 'string' && call.name) return call.name
  return String(call.title ?? '').match(/^(?:Running|Run|Ran)\s+([A-Za-z0-9_.:/-]+)\??$/)?.[1] ?? null
}

// a call agy makes through its one tool for every MCP server
const mcpCall = (call = {}) => (call.name === 'call_mcp_tool' && call.rawInput?.ToolName
  ? { server: String(call.rawInput.ServerName ?? ''), tool: String(call.rawInput.ToolName), args: call.rawInput.Arguments ?? {} }
  : null)

// the MCP tool a call reached, when it went to one of `servers`: agy names
// both in the call, or the server's name before the tool's
export function mcpTool(call = {}, servers = []) {
  const reached = mcpCall(call)
  if (reached) return servers.includes(reached.server) ? reached.tool : null
  const name = agyToolName(call) ?? String(call.title ?? '')
  for (const server of servers) {
    const match = name.match(new RegExp(`^(?:mcp[_:/.]+)?${server}[_:/.]+(.+)$`))
    if (match) return match[1]
  }
  return null
}

// the pico tool an agy tool call amounts to
export function picoTool(call = {}, cwd, servers = []) {
  const input = call.rawInput ?? {}
  const reached = mcpCall(call)
  const bridged = mcpTool(call, servers)
  if (bridged) return { tool: { name: bridged, args: reached?.args ?? input }, bridged: true }
  if (reached) return { tool: { name: `${reached.server}_${reached.tool}`, args: reached.args } }
  const tool = agyToolName(call)
  if (tool && SUBAGENT_TOOLS.has(tool)) {
    const description = pick(input, ['Description', 'description', 'Role', 'role', 'TaskName', 'task_name'])
    const prompt = pick(input, ['Prompt', 'prompt', 'Task', 'task', 'Instructions', 'instructions']) ?? ''
    return { tool: { name: 'Task', args: { description, prompt } }, subagent: { description, prompt } }
  }
  const path = shortPath(call.locations?.[0]?.path ?? pick(input, PATH_KEYS), cwd)
  switch (call.kind) {
    case 'execute': {
      const at = pick(input, CWD_KEYS)
      const description = pick(input, ['toolSummary', 'ToolSummary'])
      return { tool: { name: 'bash', args: { command: pick(input, COMMAND_KEYS) ?? call.title, ...(at ? { cwd: shortPath(at, cwd) } : {}), ...(description ? { description } : {}) } } }
    }
    case 'search': return { tool: { name: 'grep', args: { pattern: pick(input, ['Query', 'query', 'Pattern', 'pattern', 'SearchPattern']), ...(path ? { path } : {}) } } }
    case 'fetch': return { tool: { name: 'web_fetch', args: { url: pick(input, ['Url', 'url', 'URL']) ?? call.title } } }
    case 'edit': case 'delete': case 'move': case 'read': return { tool: { name: call.kind, args: { path } } }
    default: return { tool: { name: tool ?? call.kind ?? 'tool', args: input } }
  }
}

// a command's output, which agy reports under its own names rather than
// as the call's content
const OUTPUT_KEYS = ['combinedOutput', 'combined_output', 'output']
export function withOutput(update) {
  if (update.content?.length || !update.rawOutput || typeof update.rawOutput !== 'object') return update
  const text = pick(update.rawOutput, OUTPUT_KEYS)
  return typeof text === 'string' ? { ...update, content: [{ type: 'content', content: { type: 'text', text } }] } : update
}

// a call's location, from agy's own argument names when it gives none
const located = (call) => {
  if (call.locations?.length) return call
  const path = pick(call.rawInput, PATH_KEYS)
  return path ? { ...call, locations: [{ path }] } : call
}

const addUsage = (a, b) => {
  if (!a || !b) return b ?? a
  return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]))
}

export function connectAntigravity({ cwd, env = {}, onNotification = () => {}, onRequest = async () => null, onExit = () => {}, command = agyCommand(), askPermissions = false }) {
  // per agy session: the MCP servers it was given, its folder, and
  // whether it is only for one question
  const sessions = new Map()
  const known = (sessionId) => sessions.get(sessionId) ?? { servers: [], cwd, ephemeral: false }

  // the model agy says the session is on, from the options it reports
  const noteModel = (sessionId, configOptions) => {
    const model = modelOption(configOptions ?? undefined)?.currentValue
    if (model && sessions.has(sessionId)) sessions.get(sessionId).model = String(model)
  }
  const reportModel = (sessionId) => {
    const { model } = known(sessionId)
    if (model) onNotification('session/update', { sessionId, update: { sessionUpdate: 'session_info_update', _meta: { pico: { model } } } })
  }

  const normalizeUpdate = (params) => {
    if (params.update?.sessionUpdate === 'config_option_update') {
      const before = known(params.sessionId).model
      const session = sessions.get(params.sessionId)
      if (session && params.update.configOptions) session.options = params.update.configOptions
      noteModel(params.sessionId, params.update.configOptions)
      params = { ...params, update: withAuto(params.update) }
      if (known(params.sessionId).model !== before) reportModel(params.sessionId)
    }
    const update = withOutput(params.update ?? {})
    if (update !== params.update) params = { ...params, update }
    if (update.sessionUpdate !== 'tool_call' && !(update.sessionUpdate === 'tool_call_update' && (update.title || update.rawInput))) return params
    const session = known(params.sessionId)
    const call = located(update)
    const meta = picoTool(call, session.cwd, session.servers)
    return { ...params, update: { ...call, _meta: { ...call._meta, pico: { ...call._meta?.pico, ...meta } } } }
  }
  const normalizePermission = (params) => {
    if (String(params.toolCall?.toolCallId ?? '').startsWith('interaction_')) return { ...params, _meta: { ...params._meta, pico: { ...params._meta?.pico, question: true } } }
    const call = located(params.toolCall ?? {})
    const session = known(params.sessionId)
    const tool = agyToolName(call)
    return { ...params, toolCall: { ...call, _meta: { ...call._meta, pico: { ...call._meta?.pico, ...picoTool(call, session.cwd, session.servers), ...(tool ? { agentTool: tool } : {}) } } } }
  }

  // agy looks up how to call the client's tools in files it keeps
  const descriptions = join(agyDataDir({ ...process.env, ...env }), 'mcp') + sep
  const lookups = new Set()
  const isLookup = (update = {}) => {
    if (update.sessionUpdate === 'tool_call' && update.kind === 'read' && String(located(update).locations?.[0]?.path ?? '').startsWith(descriptions)) lookups.add(update.toolCallId)
    return lookups.has(update.toolCallId)
  }

  // why the host refused calls of a session's turn, until agy is told
  const refusals = new Map()
  async function answerPermission(params) {
    const reply = await onRequest('session/request_permission', normalizePermission(params))
    const message = reply?._meta?.pico?.message
    if (message) refusals.set(params.sessionId, [...(refusals.get(params.sessionId) ?? []), `[host] your ${agyToolName(params.toolCall) ?? 'tool'} call was refused: ${message}`])
    return reply
  }
  async function prompt(params) {
    let result = await conn.request('session/prompt', params)
    while (refusals.has(params.sessionId) && result?.stopReason === 'end_turn') {
      const text = refusals.get(params.sessionId).join('\n')
      refusals.delete(params.sessionId)
      const next = await conn.request('session/prompt', { sessionId: params.sessionId, prompt: [{ type: 'text', text }] })
      result = { ...next, usage: addUsage(result.usage, next?.usage) }
    }
    refusals.delete(params.sessionId)
    return result
  }

  if (!command) {
    queueMicrotask(() => onExit({ error: new Error('The Antigravity CLI is not installed on this machine'), stderr: '' }))
    return { alive: false, stderr: '', request: () => Promise.reject(new Error('The Antigravity CLI is not installed on this machine')), notify() {}, close() {} }
  }
  const conn = spawnAgent({
    command,
    args: agyArgs({ askPermissions, env: { ...process.env, ...env } }),
    cwd,
    env: agyEnv({ ...process.env, ...env }),
    missing: 'The Antigravity CLI is not installed on this machine',
    onNotification: (method, params) => {
      if (method !== 'session/update') onNotification(method, params)
      else if (!isLookup(params.update)) onNotification(method, normalizeUpdate(params))
    },
    onRequest: (method, params) => (method === 'session/request_permission' ? answerPermission(params) : onRequest(method, params)),
    onExit,
  })

  // pico's own session options, as agy takes them
  const outgoing = (params) => {
    const { pico, ...meta } = params._meta ?? {}
    if (!pico) return params
    return { ...params, _meta: { ...meta, ...(pico.systemPrompt ? { antigravity: { ...meta.antigravity, systemPrompt: { append: pico.systemPrompt } } } : {}) } }
  }

  // what `auto` stands for on a session: the level its model was asked for with, or
  // else the one agy opened it on, or the nearest the model has
  const ownLevel = ({ asked, opened, options }) => thoughtValue(options, splitLevel(asked ?? '').level ?? opened)

  async function setOption(params) {
    const session = sessions.get(params.sessionId)
    if (session && params.value === 'auto' && params.configId === thoughtOption(session.options)?.id) {
      const value = ownLevel(session)
      return value === null ? { configOptions: session.options } : conn.request('session/set_config_option', { ...params, value })
    }
    const result = await conn.request('session/set_config_option', params)
    if (session && params.configId === 'model') session.asked = params.value
    return result
  }

  const withAuto = (result) => {
    const option = thoughtOption(result?.configOptions ?? [])
    if (!option) return result
    return { ...result, configOptions: result.configOptions.map((o) => (o === option ? { ...o, options: [{ value: 'auto', name: 'Auto' }, ...o.options] } : o)) }
  }

  async function request(method, params = {}) {
    const opens = ['session/new', 'session/resume', 'session/load', 'session/fork'].includes(method)
    if (method === 'session/prompt') reportModel(params.sessionId)
    const result = method === 'session/prompt' ? await prompt(params) : method === 'session/set_config_option' ? await setOption(params) : await conn.request(method, opens ? outgoing(params) : params)
    if (opens) {
      const sessionId = result?.sessionId ?? params.sessionId
      sessions.set(sessionId, { servers: (params.mcpServers ?? []).map((s) => s.name), cwd: params.cwd ?? cwd, ephemeral: !!params._meta?.pico?.ephemeral, options: result?.configOptions ?? [], opened: thoughtOption(result?.configOptions ?? [])?.currentValue ?? null })
      const models = modelsOffered(result?.configOptions)
      if (models.length) writeCatalog(models)
      noteModel(sessionId, result?.configOptions)
    }
    if (method === 'session/set_config_option') {
      if (result?.configOptions && sessions.has(params.sessionId)) sessions.get(params.sessionId).options = result.configOptions
      noteModel(params.sessionId, result?.configOptions)
    }
    if (method === 'session/close' && known(params.sessionId).ephemeral) forgetConversation(params.sessionId, { dir: agyDataDir({ ...process.env, ...env }) })
    return withAuto(result)
  }

  return {
    get alive() { return conn.alive },
    get stderr() { return conn.stderr },
    request,
    notify: conn.notify,
    close: conn.close,
  }
}
