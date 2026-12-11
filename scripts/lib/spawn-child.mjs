/**
 * Child-process runner with resource-safe teardown.
 *
 * Every engineering stage runs in its own process. The parent waits for it to
 * exit before starting the next stage, and after exit kills any process that
 * survived in its process group (Vitest workers, esbuild services, browser
 * helpers, watchers). That is what keeps a long verification flow from
 * accumulating children.
 *
 * The process-group trick is POSIX-only (`detached: true`); Windows uses
 * `taskkill /t /f`. `DSH_PROCESS_CLEANUP=0` opts out for debugging.
 *
 * @module scripts/lib/spawn-child
 */

import { execFile, spawn } from 'node:child_process'

const IS_WINDOWS = process.platform === 'win32'

/**
 * Whether leftovers are reaped.
 * @returns the policy value read from the environment (default on).
 */
export function cleanupEnabled() {
  return process.env.DSH_PROCESS_CLEANUP !== '0' && process.env.DSH_PROCESS_CLEANUP !== 'false'
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Terminate a spawned child's process group.
 * @param pid - the child's pid (its process-group id on POSIX).
 * @param graceMs - time between SIGTERM and SIGKILL.
 */
export async function terminateGroup(pid, graceMs = 250) {
  if (IS_WINDOWS) {
    await new Promise(resolve => {
      execFile('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, () => resolve())
    })
    return
  }
  if (!groupAlive(pid)) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    return
  }
  await new Promise(resolve => setTimeout(resolve, graceMs))
  if (!groupAlive(pid)) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Exited between the check and the signal.
  }
}

/**
 * Run a child to completion.
 *
 * @param command - executable.
 * @param args - argv.
 * @param options - `{ cwd, env, stdio, timeoutMs, cleanup, shell, onSpawn }`.
 * @returns `{ code, signal }`; `code` is non-zero for a signal exit.
 * @throws when spawning fails or the timeout elapses.
 */
export async function runCommand(command, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdio = 'inherit',
    timeoutMs,
    cleanup = cleanupEnabled(),
    shell = IS_WINDOWS && /\.cmd$/iu.test(command),
    onSpawn,
  } = options
  const child = spawn(command, args, {
    cwd,
    env,
    stdio,
    detached: !IS_WINDOWS,
    windowsHide: true,
    shell,
  })
  onSpawn?.(child)
  let timer
  let timedOut = false
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true
          void terminateGroup(child.pid ?? 0)
        }, timeoutMs)
      }
    })
    if (timedOut) throw new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs} ms`)
    return { code: result.code ?? (result.signal === null ? 0 : 1), signal: result.signal }
  } finally {
    clearTimeout(timer)
    if (cleanup && child.pid !== undefined) await terminateGroup(child.pid)
  }
}

/**
 * Run a package script through pnpm, preferring the pnpm entry Node was
 * started with (the same rule `scripts/check-pack.mjs` uses).
 * @param script - package script name (no `run`).
 * @param extraArgs - forwarded arguments.
 * @param options - forwarded to `runCommand`.
 * @returns the child result.
 */
export function runPnpmScript(script, extraArgs = [], options = {}) {
  const execPath = process.env.npm_execpath ?? ''
  if (/\.[cm]?js$/u.test(execPath)) {
    return runCommand(process.execPath, [execPath, 'run', script, ...extraArgs], options)
  }
  if (execPath !== '') return runCommand(execPath, ['run', script, ...extraArgs], options)
  return runCommand('pnpm', ['run', script, ...extraArgs], { shell: IS_WINDOWS, ...options })
}

/**
 * Run a local `node_modules/.bin` tool and return its result.
 * @param name - binary name.
 * @param args - argv.
 * @param options - forwarded to `runCommand`.
 * @returns the child result.
 */
export function runLocalBin(name, args, options = {}) {
  const binary = IS_WINDOWS ? `${name}.cmd` : name
  return runCommand(binary, args, { shell: IS_WINDOWS, ...options })
}
