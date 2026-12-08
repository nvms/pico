// an MCP server under a shell, as npm exec runs one, with a child of its own that outlives stdin closing; it writes
// the pids of all three to the file it is given
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const lingering = spawn('sleep', ['1000'], { stdio: 'ignore' })
appendFileSync(process.argv[2], `${process.ppid}\n${process.pid}\n${lingering.pid}\n`)
process.on('SIGTERM', () => {})
const server = new McpServer({ name: 'tree', version: '1.0.0' })
server.tool('ping', 'answers pong', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
await server.connect(new StdioServerTransport())
