// One headless Claude Code process speaking stream-json on stdin and
// stdout: user messages go in, every event comes out as a line of JSON.
// Control requests (initialize, interrupt) use the same protocol the
// Claude Agent SDK uses to drive the CLI.

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { claudeToken } from './token.js'

// these make Claude Code bill an API key instead of the claude.ai login,
// silently; a Claude Code session in pico always runs on the subscription
const API_AUTH_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']

const BETWEEN_STEPS = 'between-steps'

export function claudeEnv(env = process.env) {
  const out = { ...env }
  for (const key of API_AUTH_VARIABLES) delete out[key]
  // set inside a Claude Code session; the child is its own session
  delete out.CLAUDECODE
  return out
}

// tools Claude Code would otherwise use in place of pico's: questions go
// through ask_user so they reach pico's question card, and worktrees are
// the host's to manage
const DISALLOWED = ['AskUserQuestion', 'EnterWorktree', 'ExitWorktree']

// `oneShot` is a bare run with no tools and nothing saved, for work like
// summarizing that is not part of the conversation; `systemPromptFile` takes
// the place of Claude Code's own prompt, `appendSystemPromptFile` goes after
// it. Prompts and the MCP config go by file because Linux refuses a single
// argument over 128 KB, which a project's AGENTS.md alone can pass
// `gated` asks the caller about each tool use Claude Code would ask the user
// about, as can_use_tool control requests, in place of skipping permissions;
// `disallowedTools` are more of Claude Code's own tools for the host to take away
// `asking` is a run that is only asked what it knows (current-model.js) and never
// sent a message: it reads the user's settings, and starts none of their servers or hooks
// `standalone` ({ tools }) is a session the host shapes alone: its system prompt is the whole prompt,
// `tools` are all of Claude Code's own it gets, and nothing of the user's Claude Code comes along
// (settings, skills, CLAUDE.md files, MCP servers, claude.ai connectors). The prompt is read again on
// every start, where Claude Code would otherwise repeat the session's first one. Claude's thinking comes
// as summaries, which by default are sent empty
export function claudeArgs({ asking = false, standalone = null, model, effort, resume, fork, sessionId, mcpConfigFile, systemPromptFile, appendSystemPromptFile, oneShot = false, gated = false, disallowedTools = [] }) {
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    // pico and its hosts run without permission prompts, as the user runs
    // Claude Code itself, unless the host gates tools
    ...(gated ? ['--permission-prompt-tool', 'stdio'] : ['--dangerously-skip-permissions']),
    '--disallowedTools', [...new Set([...DISALLOWED, ...disallowedTools])].join(','),
    // a subagent's text and thinking, not only its tool calls, so pico can
    // show what it is doing
    '--forward-subagent-text',
    // each message sent comes back as Claude reads it, under the id it was sent with
    '--replay-user-messages',
  ]
  if (oneShot) args.push('--tools', '', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '')
  else if (standalone) {
    args.push(
      '--tools', standalone.tools.join(','), '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands',
      '--system-prompt-snapshot', 'off', '--settings', '{"attribution":{"commit":"","pr":""},"showThinkingSummaries":true}',
    )
  }
  if (asking) args.push('--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}')
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (resume) args.push('--resume', resume)
  if (resume && fork) args.push('--fork-session')
  // the id the session is known by from now on: a new one's, or a fork's
  if (sessionId && !oneShot) args.push('--session-id', sessionId)
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile)
  if (systemPromptFile) args.push('--system-prompt-file', systemPromptFile)
  if (appendSystemPromptFile) args.push('--append-system-prompt-file', appendSystemPromptFile)
  return args
}

// the files claudeArgs points at, in a folder of their own the caller removes
function writeArgFiles({ mcpConfig, systemPrompt, appendSystemPrompt }) {
  const dir = mkdtempSync(join(tmpdir(), 'pico-claude-'))
  const write = (name, content) => {
    const path = join(dir, name)
    writeFileSync(path, content, { mode: 0o600 })
    return path
  }
  return {
    dir,
    files: {
      ...(mcpConfig ? { mcpConfigFile: write('mcp.json', JSON.stringify(mcpConfig)) } : {}),
      ...(systemPrompt ? { systemPromptFile: write('system-prompt.md', systemPrompt) } : {}),
      ...(appendSystemPrompt ? { appendSystemPromptFile: write('append-system-prompt.md', appendSystemPrompt) } : {}),
    },
  }
}

// `canUseTool({ tool_name, input, tool_use_id })` answers Claude Code's
// permission requests with { behavior: 'allow' } or { behavior: 'deny', message };
// without it permissions are skipped. `betweenSteps()` is asked once a step's tool
// calls are all done, and Claude waits for it before its next: what is sent
// meanwhile is part of that step
export function spawnClaude({ command = 'claude', cwd, env, onMessage, onExit, mcpConfig, systemPrompt, appendSystemPrompt, canUseTool, betweenSteps, ...options }) {
  // background tasks keep running after a turn ends, where pico cannot see
  // them and the idle stop would kill them; in the foreground, subagents
  // still run in parallel, and the turn waits for them
  const token = claudeToken({ ...process.env, ...env })
  const childEnv = { ...claudeEnv({ ...process.env, ...env }), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) }
  const argFiles = writeArgFiles({ mcpConfig, systemPrompt, appendSystemPrompt })
  const child = spawn(command, claudeArgs({ ...options, ...argFiles.files, gated: !!canUseTool }), { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map()
  let stderr = ''
  let exited = false

  const write = (message) => {
    if (exited || !child.stdin.writable) return false
    child.stdin.write(`${JSON.stringify(message)}\n`)
    return true
  }

  createInterface({ input: child.stdout }).on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.type === 'control_response') {
      const id = message.response?.request_id
      const waiter = pending.get(id)
      pending.delete(id)
      if (message.response.subtype === 'error') waiter?.reject(new Error(message.response.error || 'control request failed'))
      else waiter?.resolve(message.response.response ?? null)
      return
    }
    if (message.type === 'control_request') {
      const request = message.request ?? {}
      const answer = (response) => write({ type: 'control_response', response })
      if (request.subtype === 'hook_callback' && request.callback_id === BETWEEN_STEPS) {
        const go = () => answer({ subtype: 'success', request_id: message.request_id, response: {} })
        // a subagent's steps are its own
        if (request.input?.agent_id) go()
        else Promise.resolve().then(betweenSteps).then(go, go)
        return
      }
      if (request.subtype !== 'can_use_tool') {
        answer({ subtype: 'error', request_id: message.request_id, error: `pico does not handle ${request.subtype}` })
        return
      }
      // with permissions skipped a tool request should never come; if one
      // does, it is allowed rather than left to hang the turn
      const allow = { behavior: 'allow', updatedInput: request.input }
      if (!canUseTool) {
        answer({ subtype: 'success', request_id: message.request_id, response: allow })
        return
      }
      Promise.resolve()
        .then(() => canUseTool(request))
        .catch((error) => ({ behavior: 'deny', message: String(error?.message || error) }))
        .then((decision) => answer({
          subtype: 'success',
          request_id: message.request_id,
          response: decision?.behavior === 'allow' ? allow : { behavior: 'deny', message: decision?.message || 'not allowed' },
        }))
      return
    }
    onMessage(message)
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000) })
  child.stdin.on('error', () => {})

  const finish = (error) => {
    if (exited) return
    exited = true
    rmSync(argFiles.dir, { recursive: true, force: true })
    for (const waiter of pending.values()) waiter.reject(new Error('Claude Code exited'))
    pending.clear()
    onExit?.({ error, stderr: stderr.trim() })
  }
  child.on('error', (error) => finish(error.code === 'ENOENT' ? new Error(`${command} not found; install Claude Code and sign in with claude auth login`) : error))
  child.on('exit', (code, signal) => finish(code === 0 || signal === 'SIGTERM' ? null : new Error(`Claude Code exited with ${signal ?? `code ${code}`}`)))

  function request(subtype, payload = {}) {
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      if (!write({ type: 'control_request', request_id: id, request: { subtype, ...payload } })) {
        pending.delete(id)
        reject(new Error('Claude Code is not running'))
      }
    })
  }

  const hooks = betweenSteps ? { hooks: { PostToolBatch: [{ hookCallbackIds: [BETWEEN_STEPS] }] } } : {}
  const initialized = request('initialize', hooks).catch(() => null)

  return {
    // what Claude Code says of itself as it starts, its models among it; null when it stopped first
    initialized,
    get alive() { return !exited },
    get stderr() { return stderr.trim() },
    send: (content, id = randomUUID()) => write({ type: 'user', uuid: id, message: { role: 'user', content } }),
    interrupt: () => request('interrupt'),
    close() {
      if (exited) return
      child.stdin.end()
      setTimeout(() => { if (!exited) child.kill('SIGTERM') }, 3000).unref()
    },
  }
}
