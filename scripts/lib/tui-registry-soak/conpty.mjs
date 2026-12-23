// Windows counterpart of bridge.py. Only the JSON protocol goes to stdout.
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'

if (process.platform !== 'win32') throw new Error('ConPTY requires Windows')
const require = createRequire(import.meta.url)
const pty = createRequire(require.resolve('@deepseek-ai/dsh-subprocess-local'))('node-pty')
const terminal = pty.spawn(process.argv[2], process.argv.slice(3), {
  cwd: process.cwd(), env: process.env, cols: 140, rows: 36, useConpty: true, useConptyDll: true, name: 'xterm-256color',
})
const send = row => process.stdout.write(JSON.stringify(row) + '\n')
send({ pid: terminal.pid })
let stopped = false
const stop = () => {
  if (stopped) return
  stopped = true
  terminal.kill()
}
const input = createInterface({ input: process.stdin })
terminal.onData(data => {
  if (!stopped && data.includes('\x1b[6n')) terminal.write('\x1b[1;1R')
  send({ data: Buffer.from(data).toString('base64') })
})
terminal.onExit(({ exitCode }) => {
  stopped = true
  send({ exitStatus: exitCode })
  input.close()
  process.stdin.pause()
})
input.on('line', line => {
  const command = JSON.parse(line)
  if (command.signalGroup || command.signal) stop()
  else if (!stopped && typeof command.write === 'string') terminal.write(command.write)
})
input.once('close', stop)
