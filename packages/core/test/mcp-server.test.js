import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { connectServer, formatServerSpec } from '../src/mcp.js'

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mcp-tree-server.js')

test('a host connects one server on its own, calls its tool, and closes it', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pico-mcp-server-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pids = join(dir, 'pids')
  let closed = false
  const server = await connectServer('tree', formatServerSpec({ type: 'stdio', command: process.execPath, args: [fixture, pids] }), { onClose: () => { closed = true } })
  t.after(() => server.close())
  assert.deepEqual(server.tools.map((tool) => [tool.name, tool.description]), [['tree_ping', '[tree] answers pong']])
  assert.equal(await server.tools[0].execute({}), 'pong')
  await server.close()
  assert.equal(closed, true)
})

test('a server that cannot start says why', async () => {
  await assert.rejects(connectServer('nothing', formatServerSpec({ type: 'stdio', command: process.execPath, args: ['-e', 'console.error("no such database"); process.exit(3)'] })), /no such database/)
})
