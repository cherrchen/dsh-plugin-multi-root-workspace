#!/usr/bin/env node
/** Start a real pinned DSH host with the evidence control overlay. Harness only. */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
const args = process.argv.slice(2)
const opt = n => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : undefined }
const home = resolve(opt('home') ?? process.env.DSH_HOME)
const profile = opt('profile') ?? 'p'
const control = resolve(opt('control') ?? '')
const dsh = opt('dsh-bin') ?? process.env.DSH_BIN
const overlay = join(import.meta.dirname, 'control.overlay.yml')
const extra = []
for (let i = 0; i < args.length; i++) if (args[i] === '--extra-patch') extra.push(args[i + 1])
const env = { ...process.env, DSH_HOME: home, STAGE5C2_CONTROL_DIR: control }
if (opt('activation-id')) env.STAGE5C2_ACTIVATION_ID = opt('activation-id')
if (opt('peer-policy') === 'lab-children') env.DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED = '1'
const childArgs = ['--profile', profile, '--patch', overlay]
for (const p of extra) childArgs.push('--patch', p)
const child = spawn(dsh, childArgs, { cwd: home, env, stdio: 'inherit' })
const readyFile = join(control, 'ready.json')
const readyTimer = setInterval(() => {
  if (existsSync(readyFile)) {
    clearInterval(readyTimer)
    process.stdout.write('STAGE5C2_HOST_READY ' + readyFile + '\n')
  }
}, 200)
if (typeof readyTimer.unref === 'function') readyTimer.unref()
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { try { child.kill(signal) } catch {} })
child.on('exit', (code, signal) => { process.stdout.write(JSON.stringify({ hostExited: true, code, signal }) + '\n'); process.exit(code ?? 0) })
child.on('error', error => { process.stderr.write(String(error) + '\n'); process.exit(4) })
