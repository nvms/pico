import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, mkdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createMcpRuntime, writeRegistry } from '../src/mcp.js'

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mcp-tree-server.js')
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const state = (runtime) => runtime.list().find((s) => s.name === 'tree')

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pico-mcp-idle-'))
  const previous = process.env.PICO_HOME
  process.env.PICO_HOME = join(dir, 'home')
  const pids = join(dir, 'pids')
  await writeRegistry({ servers: { tree: `sh -c "node ${fixture} ${pids}"` } })
  const root = join(dir, 'project')
  await mkdir(root)
  t.after(async () => {
    if (previous === undefined) delete process.env.PICO_HOME
    else process.env.PICO_HOME = previous
    await rm(dir, { recursive: true, force: true })
  })
  const read = async () => (await readFile(pids, 'utf8')).trim().split('\n').map(Number)
  return { root, read }
}

test('servers wait for the session to wake, rest when it idles, and take their whole tree with them', { skip: process.platform === 'win32' }, async (t) => {
  const { root, read } = await setup(t)
  const runtime = await createMcpRuntime({ root, idleMs: 300 })
  t.after(() => runtime.closeAll())
  await runtime.sync()
  assert.equal(state(runtime).status, 'idle')

  await runtime.ready(10000)
  assert.equal(state(runtime).status, 'connected')
  const first = await read()
  assert.equal(first.length, 3)
  assert.ok(first.every(alive))
  const [ping] = runtime.tools()

  await sleep(400)
  for (let i = 0; i < 50 && first.some(alive); i++) await sleep(100)
  assert.equal(state(runtime).status, 'idle')
  assert.equal(state(runtime).toolCount, 1)
  assert.deepEqual(first.filter(alive), [])

  // a tool held from before the rest starts its server again
  assert.equal(await ping.execute({}), 'pong')
  assert.equal(state(runtime).status, 'connected')
  await runtime.closeAll()
  const second = (await read()).slice(3)
  for (let i = 0; i < 50 && second.some(alive); i++) await sleep(100)
  assert.deepEqual(second.filter(alive), [])
})
