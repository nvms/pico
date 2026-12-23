import { readFile, writeFile } from 'node:fs/promises'
import { connectMCP } from '@prsm/ai'
import { globalMcpFile, projectMcpFile, projectDir, ensureDir, picoHome } from './paths.js'
import { dirname } from 'node:path'
import { createStdioTransport } from './mcp-stdio.js'
import { authProvider, signIn as browserSignIn, signOut as forgetSignIn, hasSignIn } from './mcp-auth.js'

function tokenize(str) {
  const tokens = []
  const re = /([A-Za-z0-9_-]+=)?"([^"]*)"|([A-Za-z0-9_-]+=)?'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(str))) {
    if (m[1] !== undefined || m[3] !== undefined) tokens.push((m[1] ?? m[3]) + (m[2] ?? m[4]))
    else tokens.push(m[2] ?? m[4] ?? m[5])
  }
  return tokens
}

export function parseCommand(str) {
  const tokens = tokenize(str)

  const env = {}
  while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
    const sep = tokens[0].indexOf('=')
    env[tokens[0].slice(0, sep)] = tokens[0].slice(sep + 1)
    tokens.shift()
  }
  if (!tokens.length) throw new Error('empty command')
  return { command: tokens[0], args: tokens.slice(1), env }
}

export function parseServerSpec(str) {
  const tokens = tokenize(str)
  if (!/^https?:\/\//.test(tokens[0] || '')) return { type: 'stdio', ...parseCommand(str) }

  const [url, ...rest] = tokens
  const headers = {}
  for (const token of rest) {
    const sep = token.indexOf('=')
    if (sep < 1) throw new Error(`http server spec only takes a url and Header=value pairs, got "${token}"`)
    headers[token.slice(0, sep)] = token.slice(sep + 1)
  }
  return { type: 'http', url, headers }
}

export const REDACTED_HEADER = '••••••••'

export function isSensitiveHeader(name) {
  return /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|token|secret)$/i.test(name)
}

function quoteHeaderValue(value) {
  if (!/[\s'"\\]/.test(value)) return value
  if (!value.includes('"')) return `"${value}"`
  if (!value.includes("'")) return `'${value}'`
  throw new Error('header values cannot contain both single and double quotes')
}

export function formatHttpServerSpec(url, headers) {
  const values = Object.entries(headers).map(([name, value]) => `${name}=${quoteHeaderValue(value)}`)
  return [url, ...values].join(' ')
}

export function redactServerSpec(command) {
  let spec
  try {
    spec = parseServerSpec(command)
  } catch {
    return command
  }
  if (spec.type !== 'http') return command
  const headers = Object.fromEntries(Object.entries(spec.headers).map(([name, value]) => [name, isSensitiveHeader(name) ? REDACTED_HEADER : value]))
  return formatHttpServerSpec(spec.url, headers)
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf-8'))
  } catch {
    return fallback
  }
}

// the global file: every project's servers, and the ones switched off
// everywhere unless a project switches them back on
export async function readRegistry() {
  const registry = await readJson(globalMcpFile(), {})
  return { servers: registry.servers || {}, disabled: registry.disabled || {} }
}

export async function writeRegistry(registry) {
  ensureDir(picoHome())
  await writeFile(globalMcpFile(), JSON.stringify(registry, null, 2) + '\n')
}

// a project's file: its own servers, and a switch per server where the
// project differs from the global setting (true off, false on)
export async function readProjectConfig(root) {
  const config = await readJson(projectMcpFile(root), {})
  return { disabled: config.disabled || {}, servers: config.servers || {} }
}

export async function writeProjectConfig(root, config) {
  ensureDir(dirname(projectMcpFile(root)))
  await writeFile(projectMcpFile(root), JSON.stringify(config, null, 2) + '\n')
}

export async function createMcpTransport(command) {
  const spec = parseServerSpec(command)
  if (spec.type === 'http') {
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js')
    // the server's own address is not listened to for pushed messages;
    // other GETs, like discovering how to sign in, go through
    const fetch = (url, init) => init?.method === 'GET' && String(url) === new URL(spec.url).href
      ? Promise.resolve(new Response(null, { status: 405 }))
      : globalThis.fetch(url, init)
    // a server given its own Authorization header signs in with that
    const ownAuth = Object.keys(spec.headers).some((name) => name.toLowerCase() === 'authorization')
    return new StreamableHTTPClientTransport(new URL(spec.url), {
      requestInit: Object.keys(spec.headers).length ? { headers: spec.headers } : undefined,
      fetch,
      ...(ownAuth ? {} : { authProvider: authProvider(spec.url) }),
    })
  }
  return createStdioTransport({ command: spec.command, args: spec.args, env: { ...process.env, ...spec.env } })
}

const isUnauthorized = (err) => err?.name === 'UnauthorizedError' || err?.constructor?.name === 'UnauthorizedError'

// one server connected on its own, outside any session's runtime, for a
// host that keeps its own servers: its tools as a runtime gives them (under
// the server's name), and `close` to end it. `onClose` hears a connection
// that ends by itself. A server that cannot be reached throws with what it
// last said, `needsSignIn` when it wants the person to sign in
export async function connectServer(name, command, { onClose = () => {} } = {}) {
  const transport = await createMcpTransport(command)
  transport.onclose = onClose
  try {
    const connection = await connectMCP({ name, prefix: name, transport: () => transport })
    return { tools: connection.tools, close: () => connection.close().catch(() => {}) }
  } catch (err) {
    transport.close().catch(() => {})
    const said = transport.stderr?.split('\n').filter(Boolean).at(-1)
    throw Object.assign(new Error([String(err.message || err), said].filter(Boolean).join(': ').slice(0, 300)), { needsSignIn: isUnauthorized(err) })
  }
}

// a server as parseServerSpec reads it, from its parts
export function formatServerSpec(spec) {
  const quote = (value) => (/^[^\s"']+$/.test(value) ? value : value.includes('"') ? `'${value}'` : `"${value}"`)
  if (spec.type === 'http') return [spec.url, ...Object.entries(spec.headers ?? {}).map(([name, value]) => `${name}=${quote(value)}`)].join(' ')
  return [...Object.entries(spec.env ?? {}).map(([name, value]) => `${name}=${quote(value)}`), quote(spec.command), ...(spec.args ?? []).map(quote)].join(' ')
}

// how long a session goes without a turn or a tool call before its servers are closed
export const MCP_IDLE_MS = 30 * 60 * 1000

// `sessionServers` (name to command) are this session's own, from the
// app that opened it, and kept whatever the files say. Servers start when
// the session wakes (a turn, a tool call, or the host saying it is in
// use) and close once it has gone `idleMs` without one
export async function createMcpRuntime({ root, onChange = () => {}, sessionServers = {}, idleMs = MCP_IDLE_MS }) {
  let registry = await readRegistry()
  let projectConfig = await readProjectConfig(root)
  const servers = new Map()
  // switches for this session alone, never written anywhere
  const sessionSettings = new Map()

  const projectSetting = (name) => (Object.hasOwn(projectConfig.disabled, name) ? !projectConfig.disabled[name] : null)
  const globalEnabled = (name) => !registry.disabled[name]
  // the session's switch wins, then the project's, then the global one
  const effective = (name) => sessionSettings.has(name) ? sessionSettings.get(name) : projectSetting(name) ?? globalEnabled(name)

  const register = (name, command, scope) => {
    const enabled = effective(name)
    servers.set(name, { name, command, scope, enabled, status: enabled ? 'idle' : 'disabled', error: null, connection: null, transport: null, pending: null, known: [] })
  }
  for (const [name, command] of Object.entries(registry.servers)) register(name, command, 'global')
  for (const [name, command] of Object.entries(projectConfig.servers)) register(name, command, 'project')
  for (const [name, command] of Object.entries(sessionServers)) register(name, command, 'session')

  // the connections under way, which a turn about to start waits for
  const connecting = new Set()
  // a server that failed is tried again before a later turn, once this long has passed since it last was: a network
  // that dropped for a while, or a server that crashed, comes back without the session starting over
  const RETRY_MS = 20000
  // a server that wanted a sign-in is tried again once one is kept for it, made here or by another program
  const signedInSince = (s) => { const spec = parseServerSpec(s.command); return spec.type === 'http' && hasSignIn(spec.url) }
  const retryable = (s) => s.enabled && ((s.status === 'error' && Date.now() - (s.attempted ?? 0) >= RETRY_MS) || (s.status === 'signin' && signedInSince(s)))
  // one attempt per server at a time
  function connect(name) {
    const server = servers.get(name)
    if (!server) return Promise.resolve()
    if (server.pending) return server.pending
    const attempt = open(name)
    server.pending = attempt
    connecting.add(attempt)
    attempt.finally(() => { connecting.delete(attempt); lastUse = Date.now(); if (server.pending === attempt) server.pending = null }).catch(() => {})
    return attempt
  }

  // awake while the session is in use: servers run, and ones switched on or changed start at once
  let awake = false
  let lastUse = Date.now()
  let inFlight = 0
  let idleTimer = null
  function touch() {
    awake = true
    lastUse = Date.now()
    if (idleTimer || !idleMs) return
    const check = () => {
      idleTimer = null
      const left = lastUse + idleMs - Date.now()
      if (left > 0 || inFlight || connecting.size) { idleTimer = setTimeout(check, Math.max(left, 1000)); idleTimer.unref?.(); return }
      rest()
    }
    idleTimer = setTimeout(check, idleMs)
    idleTimer.unref?.()
  }
  // every server closed, to start again when the session wakes
  function rest() {
    awake = false
    clearTimeout(idleTimer)
    idleTimer = null
    let changed = false
    for (const server of servers.values()) {
      if (!server.connection && !server.transport) continue
      server.status = 'idle'
      disconnect(server.name).catch(() => {})
      changed = true
    }
    if (changed) onChange()
  }
  function wake() {
    touch()
    for (const server of servers.values()) {
      if ((server.enabled && server.status === 'idle') || retryable(server)) connect(server.name).catch(() => {})
    }
  }

  // a server's tool, called through whatever connection the server has when it is called, so a turn that outlasts
  // a rest starts the server again
  function liveTool(server, tool) {
    return {
      ...tool,
      execute: async (args) => {
        inFlight++
        touch()
        try {
          if (!server.connection && server.enabled) await connect(server.name)
          const own = server.connection?.tools.find((t) => t.name === tool.name)
          if (!own) throw new Error(`MCP server ${server.name} is not connected${server.error ? `: ${server.error}` : ''}`)
          return await own.execute(args)
        } finally {
          inFlight--
          touch()
        }
      },
    }
  }

  async function open(name) {
    const server = servers.get(name)
    if (!server) return
    server.status = 'connecting'
    server.error = null
    server.attempted = Date.now()
    onChange()
    let transport = null
    try {
      transport = await createMcpTransport(server.command)
      server.transport = transport
      // a connection that ends on its own, its process gone or its address unreachable, is opened again before the
      // next turn
      transport.onclose = () => {
        if (servers.get(name) !== server || server.transport !== transport || !server.enabled || server.status !== 'connected') return
        server.status = 'idle'
        server.connection = null
        server.transport = null
        onChange()
      }
      // tools go under the server's name here, so two of the same program, like one per account, stay apart
      const connection = await connectMCP({
        name,
        prefix: name,
        transport: () => transport,
      })
      // switched off or replaced while it was connecting
      if (servers.get(name) !== server || !server.enabled || server.transport !== transport) {
        await connection.close().catch(() => {})
        return
      }
      server.connection = connection
      server.known = connection.tools
      server.status = 'connected'
    } catch (err) {
      // a server that never answered is not left running
      transport?.close().catch(() => {})
      // closed, switched off or replaced while it was connecting
      if (servers.get(name) !== server || !server.enabled || (transport && server.transport !== transport)) return
      // the server wants the person to sign in, which they start themselves
      const signIn = isUnauthorized(err)
      const said = server.transport?.stderr?.split('\n').at(-1)
      server.status = signIn ? 'signin' : 'error'
      server.error = signIn ? null : [String(err.message || err), said].filter(Boolean).join(': ').slice(0, 300)
      server.connection = null
      server.transport = null
    }
    onChange()
  }

  async function disconnect(name) {
    const server = servers.get(name)
    if (!server) return
    const { connection, transport } = server
    server.connection = null
    server.transport = null
    if (connection) await connection.close().catch(() => {})
    else if (transport) await transport.close().catch(() => {})
  }

  // brings one server in line with its switches; connecting and closing
  // run in the background, so nothing waits on a slow server
  function apply(name) {
    const server = servers.get(name)
    if (!server) return
    const enabled = effective(name)
    if (enabled === server.enabled && (enabled ? server.status !== 'disabled' : true)) return
    server.enabled = enabled
    if (enabled) {
      server.status = 'idle'
      if (awake) connect(name).catch(() => {})
    } else {
      server.status = 'disabled'
      server.error = null
      disconnect(name).catch(() => {})
    }
    onChange()
  }

  return {
    // resolves once every switched-on server has connected or failed, or
    // after `ms`, whichever is first: a turn's tools are fixed as it starts,
    // so one starting the moment its session does, as a scheduled run's,
    // would otherwise go without servers still coming up
    // the switched-on servers not yet connected or failed, by name
    starting() {
      return [...servers.values()].filter((s) => s.enabled && (s.status === 'idle' || s.status === 'connecting' || retryable(s))).map((s) => s.name)
    },
    ready(ms) {
      wake()
      if (!connecting.size) return Promise.resolve()
      let timer
      return Promise.race([
        Promise.allSettled([...connecting]),
        new Promise((resolve) => { timer = setTimeout(resolve, ms) }),
      ]).finally(() => clearTimeout(timer))
    },
    // the session is in use: its servers start, and stay until it has gone idleMs unused
    wake,
    // its servers closed now, as after idleMs unused
    rest,
    connectAll() {
      touch()
      const pending = []
      for (const server of servers.values()) {
        if (server.enabled) pending.push(connect(server.name))
      }
      return Promise.allSettled(pending)
    },
    // reads both files again and follows them: servers added, removed or
    // changed elsewhere, and switches flipped in another session
    async sync() {
      registry = await readRegistry()
      projectConfig = await readProjectConfig(root)
      const wanted = new Map([
        ...Object.entries(registry.servers).map(([name, command]) => [name, { command, scope: 'global' }]),
        ...Object.entries(projectConfig.servers).map(([name, command]) => [name, { command, scope: 'project' }]),
        ...Object.entries(sessionServers).map(([name, command]) => [name, { command, scope: 'session' }]),
      ])
      for (const name of [...servers.keys()]) {
        if (wanted.has(name)) continue
        disconnect(name).catch(() => {})
        servers.delete(name)
      }
      for (const [name, { command, scope }] of wanted) {
        const server = servers.get(name)
        if (!server) {
          register(name, command, scope)
          if (awake && servers.get(name).enabled) connect(name).catch(() => {})
          continue
        }
        server.scope = scope
        if (server.command !== command) {
          server.command = command
          disconnect(name).catch(() => {})
          server.status = server.enabled ? 'idle' : 'disabled'
          if (awake && server.enabled) connect(name).catch(() => {})
        }
        apply(name)
      }
      onChange()
    },
    // on or off for this session only; null follows the project and global
    setSessionEnabled(name, enabled) {
      if (enabled === null || enabled === undefined) sessionSettings.delete(name)
      else sessionSettings.set(name, !!enabled)
      apply(name)
    },
    async add(name, command, scope = 'global') {
      if (scope === 'project') {
        const config = await readProjectConfig(root)
        config.servers[name] = command
        await writeProjectConfig(root, config)
        projectConfig = config
      } else {
        const next = await readRegistry()
        next.servers[name] = command
        await writeRegistry(next)
        registry = next
      }
      register(name, command, scope)
      if (servers.get(name).enabled) { touch(); await connect(name) }
      else onChange()
    },
    async update(name, command) {
      const server = servers.get(name)
      if (!server) return
      if (server.scope === 'project') {
        const config = await readProjectConfig(root)
        config.servers[name] = command
        await writeProjectConfig(root, config)
        projectConfig = config
      } else {
        const next = await readRegistry()
        next.servers[name] = command
        await writeRegistry(next)
        registry = next
      }
      await disconnect(name)
      server.command = command
      server.status = server.enabled ? 'idle' : 'disabled'
      server.error = null
      onChange()
      if (server.enabled) { touch(); await connect(name) }
    },
    async remove(name) {
      const scope = servers.get(name)?.scope
      if (scope === 'project') {
        const config = await readProjectConfig(root)
        delete config.servers[name]
        await writeProjectConfig(root, config)
        projectConfig = config
      } else {
        const next = await readRegistry()
        delete next.servers[name]
        delete next.disabled[name]
        await writeRegistry(next)
        registry = next
      }
      await disconnect(name)
      servers.delete(name)
      onChange()
    },
    // the project's switch: off here, or back to on (overriding a global off)
    async toggle(name) {
      const server = servers.get(name)
      if (!server) return
      const config = await readProjectConfig(root)
      if (server.enabled) config.disabled[name] = true
      else if (globalEnabled(name)) delete config.disabled[name]
      else config.disabled[name] = false
      await writeProjectConfig(root, config)
      projectConfig = config
      sessionSettings.delete(name)
      apply(name)
    },
    reconnect(name) {
      touch()
      return disconnect(name).then(() => connect(name))
    },
    // a browser sign-in to a server that asks for one; open is handed the
    // address to send the person to, the default browser when left out
    async signIn(name, { open } = {}) {
      const server = servers.get(name)
      if (!server) throw new Error(`no MCP server ${name}`)
      const spec = parseServerSpec(server.command)
      if (spec.type !== 'http') throw new Error(`${name} runs on this computer and has no sign-in`)
      await browserSignIn(spec.url, open ? { open } : {})
      touch()
      await disconnect(name)
      await connect(name)
    },
    async signOut(name) {
      const server = servers.get(name)
      if (!server) return
      const spec = parseServerSpec(server.command)
      if (spec.type === 'http') forgetSignIn(spec.url)
      touch()
      await disconnect(name)
      await connect(name)
    },
    list() {
      return [...servers.values()].map((s) => ({
        name: s.name,
        command: s.command,
        scope: s.scope,
        enabled: s.enabled,
        globalEnabled: globalEnabled(s.name),
        projectEnabled: projectSetting(s.name),
        sessionEnabled: sessionSettings.has(s.name) ? sessionSettings.get(s.name) : null,
        status: s.status,
        error: s.error,
        // a server whose line cannot be read is listed with its error, and never hides the others
        signedIn: (() => { try { const spec = parseServerSpec(s.command); return spec.type === 'http' && hasSignIn(spec.url) } catch { return false } })(),
        // a resting server's tools are the ones it had, which it has again once the session wakes
        toolCount: (s.connection?.tools ?? (s.status === 'idle' ? s.known : [])).length,
        tools: (s.connection?.tools ?? (s.status === 'idle' ? s.known : [])).map((t) => ({ name: t.name, description: t.description || '', schema: t.schema ?? null })),
      }))
    },
    tools() {
      return [...servers.values()]
        .filter((s) => s.connection && s.enabled)
        .flatMap((s) => s.connection.tools.map((tool) => liveTool(s, tool)))
    },
    closeAll() {
      awake = false
      clearTimeout(idleTimer)
      idleTimer = null
      return Promise.allSettled([...servers.keys()].map(disconnect))
    },
    terminateAll() {
      awake = false
      clearTimeout(idleTimer)
      idleTimer = null
      for (const server of servers.values()) {
        if (server.transport?.terminate) server.transport.terminate()
        else if (server.transport?.pid) { try { process.kill(server.transport.pid, 'SIGTERM') } catch {} }
      }
    },
  }
}
