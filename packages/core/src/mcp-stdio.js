import { spawn } from 'node:child_process'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'

const windows = process.platform === 'win32'
const GRACE_MS = 2000
const STDERR_KEPT = 2000

// every server process still running, ended with this program however it exits
const running = new Set()
let ending = false
function endWithProcess() {
  if (ending) return
  ending = true
  process.once('exit', () => { for (const pid of running) killTree(pid, 'SIGKILL') })
}

// a server and everything it started: on Linux and macOS it leads a process group of its own, so npm exec's shell
// and the node under it go with it
function killTree(pid, signal) {
  if (windows) {
    try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
    return
  }
  try { process.kill(-pid, signal) } catch {}
}

function treeAlive(pid) {
  if (windows) return false
  try { process.kill(-pid, 0); return true } catch { return false }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref())

// an MCP transport over a server's stdin and stdout, as the SDK's stdio transport, whose close ends the server's
// whole process tree
export function createStdioTransport({ command, args = [], env = {}, cwd }) {
  let child = null
  let closed = false
  let stderr = ''
  const buffer = new ReadBuffer()

  const transport = {
    onclose: undefined,
    onerror: undefined,
    onmessage: undefined,
    get pid() { return child?.pid ?? null },
    // the end of what the server printed to stderr, which says why one that stopped did
    get stderr() { return stderr.trim() },

    start() {
      if (child) throw new Error('already started')
      return new Promise((resolve, reject) => {
        child = spawn(command, args, {
          env: { ...getDefaultEnvironment(), ...env },
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          detached: !windows,
          windowsHide: true,
          cwd,
        })
        const pid = child.pid
        child.on('error', (error) => { reject(error); transport.onerror?.(error) })
        child.on('spawn', () => {
          running.add(pid)
          endWithProcess()
          resolve()
        })
        // whatever the server left running is ended with it
        child.on('exit', () => {
          killTree(pid, 'SIGKILL')
          running.delete(pid)
        })
        child.on('close', () => {
          if (closed) return
          closed = true
          transport.onclose?.()
        })
        child.stdin.on('error', (error) => transport.onerror?.(error))
        child.stdout.on('error', (error) => transport.onerror?.(error))
        child.stdout.on('data', (chunk) => {
          buffer.append(chunk)
          for (;;) {
            let message
            try { message = buffer.readMessage() } catch (error) { transport.onerror?.(error); continue }
            if (message === null) break
            transport.onmessage?.(message)
          }
        })
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (text) => { stderr = (stderr + text).slice(-STDERR_KEPT) })
      })
    },

    send(message) {
      return new Promise((resolve, reject) => {
        if (!child?.stdin.writable) return reject(new Error('not connected'))
        if (child.stdin.write(serializeMessage(message))) resolve()
        else child.stdin.once('drain', resolve)
      })
    },

    // stdin closed first, so a server can finish by itself; then the whole tree is asked to stop, then made to
    async close() {
      const proc = child
      if (!proc || closed) return
      const pid = proc.pid
      const exited = new Promise((resolve) => proc.once('close', resolve))
      try { proc.stdin.end() } catch {}
      if (proc.exitCode === null && proc.signalCode === null) await Promise.race([exited, sleep(GRACE_MS)])
      if (treeAlive(pid) || (proc.exitCode === null && proc.signalCode === null)) {
        killTree(pid, 'SIGTERM')
        const until = Date.now() + GRACE_MS
        while (treeAlive(pid) && Date.now() < until) await sleep(100)
        killTree(pid, 'SIGKILL')
      }
      buffer.clear()
    },

    // ends the tree at once, for a program about to exit
    terminate() {
      if (child?.pid) killTree(child.pid, 'SIGTERM')
    },
  }
  return transport
}
