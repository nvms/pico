import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { createBridge } from '../src/tool-bridge.js'

test('a program calls host tools over MCP: text, data and pictures arrive as what they are', async (t) => {
  const named = await createBridge({ name: 'other' })
  assert.equal(named.server().name, 'other')
  await named.close()
  const bridge = await createBridge()
  const picture = { type: 'image', mimeType: 'image/png', data: 'aGk=' }
  const tool = (name, execute) => ({ name, description: name, schema: {}, execute })
  bridge.setTurn([
    tool('say', async () => 'hello'),
    tool('data', async () => ({ content: ['not', 'mcp'] })),
    tool('look', async () => ({ content: [{ type: 'text', text: 'the page' }, picture] })),
    tool('fail', async () => { throw new Error('no such tab') }),
  ], () => null)
  const { command, args, env } = bridge.server()
  const client = new Client({ name: 'test', version: '1' })
  t.after(async () => { await client.close(); await bridge.close() })
  await client.connect(new StdioClientTransport({ command, args, env }))
  const call = (name) => client.callTool({ name, arguments: {} })
  assert.deepEqual((await call('say')).content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual((await call('data')).content, [{ type: 'text', text: '{"content":["not","mcp"]}' }])
  assert.deepEqual((await call('look')).content, [{ type: 'text', text: 'the page' }, picture])
  const failed = await call('fail')
  assert.deepEqual([failed.isError, failed.content[0].text], [true, 'no such tab'])
})
