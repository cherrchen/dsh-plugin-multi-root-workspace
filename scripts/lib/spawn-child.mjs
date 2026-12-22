/**
 * Child-process runner with resource-safe teardown.
 *
 * Every engineering stage runs in its own process. The parent waits for it to
 * exit before starting the next stage, and after exit kills any process that
 * survived in its process group (Vitest workers, esbuild services, browser
 * helpers, watchers). That is what keeps a long verification flow from
 * accumulating children.
 *
 * The process-group trick is POSIX-only (`detached: true`); Windows assigns supervised
 * processes to a Job Object before resuming their primary thread. `DSH_PROCESS_CLEANUP=0` opts out for debugging.
 *
 * @module scripts/lib/spawn-child
 */

import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { ownedDescendants, superviseTermination } from './process-supervisor.mjs'
import { runWindowsJob } from './windows-job.mjs'
import { nodeOptionsWith } from './node-options.mjs'

const IS_WINDOWS = process.platform === 'win32'
const TRACKING_HOOK = fileURLToPath(new URL('./process-tracking-hook.cjs', import.meta.url))

/**
 * Whether leftovers are reaped.
 * @returns the policy value read from the environment (default on).
 */
export function cleanupEnabled() {
  return process.env.DSH_PROCESS_CLEANUP !== '0' && process.env.DSH_PROCESS_CLEANUP !== 'false'
}


/**
 * Terminate a spawned child's process group.
 * @param pid - the child's pid (its process-group id on POSIX).
 * @param graceMs - time between SIGTERM and SIGKILL.
 * @param descendants - previously observed descendants.
 * @param notBeforeMs - when ownership started; Windows filters older rows.
 */
export async function terminateGroup(pid, graceMs = resolveResourcePolicy().cleanupGraceMs, descendants = [], notBeforeMs = 0) {
  const result = await superviseTermination(pid, { graceMs, descendants, notBeforeMs })
  if (!result.ok) throw new Error(`[process] cleanup failed for pid ${pid}: ${result.survivors.join(', ') || result.reason}`)
  return result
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
    timeoutMs = resolveResourcePolicy().timeoutMs,
    cleanup = cleanupEnabled(),
    shell = IS_WINDOWS && /\.cmd$/iu.test(command),
    onSpawn,
    signal,
  } = options
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`[process] invalid timeout ${timeoutMs}`)
  if (IS_WINDOWS && (shell || cleanup)) {
    const result = await runWindowsJob(command, args, { cwd, env, stdio, timeoutMs, onSpawn, signal, shell })
    if (result.timedOut && !result.interrupted) throw new Error(`${command} timed out after ${timeoutMs} ms`)
    if (result.interrupted !== undefined) throw new Error(`${command} interrupted by ${result.interrupted}`)
    return result
  }
  const inheritedTracking = env.DSH_PROCESS_TRACKING_FILE
  const trackingDirectory = cleanup && !IS_WINDOWS && inheritedTracking === undefined ? mkdtempSync(join(tmpdir(), 'dsh-process-')) : undefined
  const trackingFile = trackingDirectory === undefined ? undefined : join(trackingDirectory, 'children')
  const effectiveTracking = inheritedTracking ?? trackingFile
  const trackingHook = effectiveTracking === undefined ? undefined : TRACKING_HOOK
  const startedAt = Date.now()
  const child = spawn(command, args, {
    cwd,
    env: effectiveTracking === undefined ? env : { ...env, DSH_PROCESS_TRACKING_FILE: effectiveTracking, NODE_OPTIONS: nodeOptionsWith(env, trackingHook) },
    stdio,
    detached: !IS_WINDOWS,
    windowsHide: true,
    shell,
  })
  onSpawn?.(child)
  let timer
  let interrupted
  const observed = new Map()
  let sampling
  let tracking
  let samplingError
  let cleanupPromise
  const cleanupObserved = () => {
    cleanupPromise ??= terminateGroup(child.pid, undefined, [...observed.values()], startedAt)
    return cleanupPromise
  }
  const recordDescendants = () => {
    if (!cleanup || child.pid === undefined) return Promise.resolve()
    const recordTracked = () => {
      if (trackingFile === undefined) return
      try {
        for (const line of readFileSync(trackingFile, 'utf8').split('\n')) {
          const [pidText, startedText] = line.trim().split(/\s+/u)
          const pid = Number(pidText)
          const startedAtMs = Number(startedText)
          if (Number.isInteger(pid) && pid > 0 && !observed.has(pid)) {
            observed.set(pid, Number.isFinite(startedAtMs) && startedAtMs > 0 ? { pid, startedAtMs } : { pid })
          }
        }
      } catch (error) { if (error?.code !== 'ENOENT') samplingError = error }
    }
    recordTracked()
    if (sampling === undefined) {
      sampling = ownedDescendants(child.pid).then(rows => {
        for (const row of rows) if (!observed.has(row.pid)) observed.set(row.pid, row)
        recordTracked()
      }).catch(error => { samplingError = error }).finally(() => { sampling = undefined })
    }
    return sampling
  }
  const forward = value => {
    interrupted = value instanceof Event ? (value.target?.reason?.name === 'AbortError' ? 'cancelled' : 'SIGTERM') : value
    if (child.pid !== undefined) {
      void cleanupObserved().catch(() => {})
      void recordDescendants()
    }
  }
  const onSigint = () => forward('SIGINT')
  const onSigterm = () => forward('SIGTERM')
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  const sampleTimer = cleanup ? setInterval(() => { void recordDescendants() }, 500) : undefined
  let finishing
  const finish = () => {
    finishing ??= (async () => {
    clearTimeout(timer)
    if (sampleTimer !== undefined) clearInterval(sampleTimer)
    await tracking
    signal?.removeEventListener('abort', forward)
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    if (cleanup && child.pid !== undefined) {
      await recordDescendants()
      await cleanupObserved()
      await recordDescendants()
      cleanupPromise = undefined
      await cleanupObserved()
    }
    if (trackingDirectory !== undefined) rmSync(trackingDirectory, { recursive: true, force: true })
    if (samplingError !== undefined) throw samplingError
    })()
    return finishing
  }
  try {
    if (signal?.aborted) forward(signal.reason?.name === 'AbortError' ? 'cancelled' : 'SIGTERM')
    tracking = recordDescendants()
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }))
      child.once('exit', () => {
        // The root is exiting now: start cleanup from the ownership snapshot
        // before reparenting hides its descendants from later process tables.
        if (cleanup && child.pid !== undefined) void recordDescendants().then(() => cleanupObserved()).catch(() => {})
      })
      timer = setTimeout(() => forward('timeout'), timeoutMs)
      signal?.addEventListener('abort', forward, { once: true })
    })
    if (interrupted === 'timeout') throw new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs} ms`)
    if (interrupted !== undefined) throw new Error(`${command} ${args.join(' ')} interrupted by ${interrupted}`)
    const outcome = { code: result.code ?? (result.signal === null ? 0 : 1), signal: result.signal }
    await finish()
    return outcome
  } finally {
    await finish()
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
  if (name === 'pnpm') return runCommand(name, args, { shell: IS_WINDOWS, ...options })
  const binary = resolve(options.cwd ?? process.cwd(), 'node_modules', '.bin', IS_WINDOWS ? `${name}.cmd` : name)
  return runCommand(binary, args, { shell: IS_WINDOWS, ...options })
}
