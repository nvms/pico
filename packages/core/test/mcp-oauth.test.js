import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const example = join(dirname(require.resolve('@modelcontextprotocol/sdk/package.json')), '..', 'esm', 'examples', 'server', 'simpleStreamableHttp.js')

// a port no other program holds right now, as the system hands one out
const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})

async function until(check, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('timed out')
}

test('a server that wants OAuth asks for sign-in, is signed in once, and every later session is let in', { timeout: 60000 }, async (t) => {
  const MCP_PORT = await freePort()
  const AUTH_PORT = await freePort()
  const home = await mkdtemp(join(tmpdir(), 'pico-oauth-'))
  process.env.PICO_HOME = home
  const server = spawn(process.execPath, [example, '--oauth'], { env: { ...process.env, MCP_PORT: String(MCP_PORT), MCP_AUTH_PORT: String(AUTH_PORT) }, stdio: 'ignore' })
  t.after(async () => { server.kill(); await rm(home, { recursive: true, force: true }) })
  await until(async () => (await fetch(`http://localhost:${AUTH_PORT}/.well-known/oauth-authorization-server`)).ok)

  const { createMcpRuntime } = await import(`../src/mcp.js?${Date.now()}`)
  const root = join(home, 'project')
  await mkdir(root, { recursive: true })
  await writeFile(join(home, 'mcp.json'), JSON.stringify({ servers: { demo: `http://localhost:${MCP_PORT}/mcp` } }))

  const first = await createMcpRuntime({ root })
  await first.connectAll()
  assert.equal(first.list()[0].status, 'signin', JSON.stringify(first.list()[0]))
  assert.equal(first.list()[0].signedIn, false)

  // the demo approves at once, so the browser is a plain request that follows its redirect
  await first.signIn('demo', { open: (url) => fetch(url).then((r) => r.text()) })
  const after = first.list()[0]
  assert.equal(after.status, 'connected', JSON.stringify(after))
  assert.ok(after.toolCount > 0)
  assert.equal(after.signedIn, true)
  await first.closeAll()

  const second = await createMcpRuntime({ root })
  await second.connectAll()
  assert.equal(second.list()[0].status, 'connected')
  await second.closeAll()
})

test('a sign-in approved in a browser on another machine finishes with the address that browser landed on', { timeout: 60000 }, async (t) => {
  const MCP_PORT = await freePort()
  const AUTH_PORT = await freePort()
  const home = await mkdtemp(join(tmpdir(), 'pico-oauth-'))
  process.env.PICO_HOME = home
  const server = spawn(process.execPath, [example, '--oauth'], { env: { ...process.env, MCP_PORT: String(MCP_PORT), MCP_AUTH_PORT: String(AUTH_PORT) }, stdio: 'ignore' })
  t.after(async () => { server.kill(); await rm(home, { recursive: true, force: true }) })
  await until(async () => (await fetch(`http://localhost:${AUTH_PORT}/.well-known/oauth-authorization-server`)).ok)

  const { startSignIn, hasSignIn } = await import(`../src/mcp-auth.js?${Date.now()}`)
  const url = `http://localhost:${MCP_PORT}/mcp`
  const flow = startSignIn(url)
  assert.equal(flow.input, 'redirect')
  // the browser elsewhere follows the page's redirects, but cannot load this machine's own address at the end
  let at = (await flow.page).url
  while (new URL(at).pathname !== '/callback') at = new URL((await fetch(at, { redirect: 'manual' })).headers.get('location'), at).href
  await assert.rejects(flow.finish('not an address'), /not the address/)
  await flow.finish(at)
  assert.equal(hasSignIn(url), true)
})

test('a session that found a server wanting sign-in connects at its next turn once another program signed in', { timeout: 60000 }, async (t) => {
  const MCP_PORT = await freePort()
  const AUTH_PORT = await freePort()
  const home = await mkdtemp(join(tmpdir(), 'pico-oauth-'))
  process.env.PICO_HOME = home
  const server = spawn(process.execPath, [example, '--oauth'], { env: { ...process.env, MCP_PORT: String(MCP_PORT), MCP_AUTH_PORT: String(AUTH_PORT) }, stdio: 'ignore' })
  t.after(async () => { server.kill(); await rm(home, { recursive: true, force: true }) })
  await until(async () => (await fetch(`http://localhost:${AUTH_PORT}/.well-known/oauth-authorization-server`)).ok)

  const stamp = Date.now()
  const { createMcpRuntime } = await import(`../src/mcp.js?${stamp}`)
  const { signIn } = await import(`../src/mcp-auth.js?${stamp}`)
  const root = join(home, 'project')
  await mkdir(root, { recursive: true })
  const url = `http://localhost:${MCP_PORT}/mcp`
  await writeFile(join(home, 'mcp.json'), JSON.stringify({ servers: { demo: url } }))
  const session = await createMcpRuntime({ root })
  await session.connectAll()
  assert.equal(session.list()[0].status, 'signin')
  assert.deepEqual(session.starting(), [])

  await signIn(url, { open: (page) => fetch(page).then((r) => r.text()) })
  assert.deepEqual(session.starting(), ['demo'])
  await session.ready(20000)
  assert.equal(session.list()[0].status, 'connected')
  await session.closeAll()
})
