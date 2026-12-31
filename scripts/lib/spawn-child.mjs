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
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { readBounded } from './bounded-read.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { ownedDescendants, rememberOwned, rememberRoot, superviseTermination, trackedSpawns } from './process-supervisor.mjs'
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
 * @param refreshDescendants - newly observed records during POSIX teardown.
 */
export async function terminateGroup(pid, graceMs = resolveResourcePolicy().cleanupGraceMs, descendants = [], notBeforeMs = 0, refreshDescendants) {
  const result = await superviseTermination(pid, { graceMs, descendants, notBeforeMs, refreshDescendants })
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
    onCleanup,
    graceMs = resolveResourcePolicy().cleanupGraceMs,
    signal,
  } = options
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`[process] invalid timeout ${timeoutMs}`)
  if (IS_WINDOWS && (shell || cleanup)) {
    const result = await runWindowsJob(command, args, { cwd, env, stdio, timeoutMs, graceMs, onSpawn, signal, shell })
    if (result.timedOut && !result.interrupted) {
      const failure = new Error(`${command} timed out after ${timeoutMs} ms`)
      failure.interrupted = 'timeout'
      failure.cleanupVerified = result.cleanupVerified === true
      throw failure
    }
    if (result.interrupted !== undefined) {
      const failure = new Error(`${command} interrupted by ${result.interrupted}`)
      failure.interrupted = result.interrupted
      failure.cleanupVerified = result.cleanupVerified === true
      throw failure
    }
    return result
  }
  const inheritedTracking = env.DSH_PROCESS_TRACKING_FILE
  // Nested supervisors have separate lifetimes. Never consume the outer
  // hook stream (which may also contain sibling commands) as our own.
  const trackingDirectory = cleanup && !IS_WINDOWS ? mkdtempSync(join(tmpdir(), 'dsh-process-')) : undefined
  const trackingFile = trackingDirectory === undefined ? undefined : join(trackingDirectory, 'children')
  const startedAt = Date.now()
  let child
  let sampleTimer
  let timer
  let interrupted
  const observed = new Map()
  const cleaned = new Set()
  let sampling
  let tracking
  let samplingError
  let cancellation
  let exitCleanup
  let cleanupError
  let reclamation
  let seenByLastPass = 0
  // A quiet pass only proves the currently proven set. Newly proven
  // generations each get a fresh pass inside this bounded window; a closed
  // window is failure, never a quiet success.
  const settleMs = Math.max(4 * graceMs, 2000)
  let trackingSize
  const recordTracked = (final = false, polling = false) => {
    if (trackingFile === undefined) return
    try {
      // Only the extra in-grace polls may skip an unchanged append-only
      // file. Normal samples and both strict final reads still parse it.
      if (polling && statSync(trackingFile).size === trackingSize) return
      const bytes = readBounded(trackingFile, resolveResourcePolicy().maxFileReadBytes)
      for (const row of trackedSpawns(bytes.toString('utf8'), child.pid, final)) {
        rememberOwned(observed, child.pid, row)
      }
      trackingSize = bytes.length
    } catch (error) { if (error?.code !== 'ENOENT') samplingError = error }
  }
  const cleanupObserved = async () => {
    seenByLastPass = observed.size
    try {
      // A slow sibling can outlive several TERM-spawned generations. Feed
      // changes into this pass even after close stops the sampling timer.
      const supplied = new Map(observed)
      function* refreshDescendants() {
        recordTracked(false, true)
        for (const [pid, row] of observed) {
          if (supplied.get(pid) === row) continue
          supplied.set(pid, row)
          yield row
        }
      }
      const result = await terminateGroup(child.pid, graceMs, [...supplied.values()], startedAt, refreshDescendants)
      for (const pid of result.cleaned ?? []) cleaned.add(pid)
      return result
    } catch (error) {
      // Later passes may still reap newly proven descendants. They cannot
      // retroactively verify an earlier failure.
      cleanupError ??= error
    }
  }
  const recordDescendants = (final = false) => {
    if (!cleanup || child.pid === undefined) return Promise.resolve()
    recordTracked(final)
    const rootIdentity = observed.get(child.pid)
    if (!rootIdentity || child.exitCode !== null || child.signalCode !== null) return sampling ?? Promise.resolve()
    if (sampling === undefined) {
      sampling = ownedDescendants(child.pid, { notBeforeMs: startedAt, rootIdentity }).then(rows => {
        for (const row of rows) rememberOwned(observed, child.pid, row)
        recordTracked(final)
      }).catch(error => { samplingError = error }).finally(() => { sampling = undefined })
    }
    return sampling
  }
  const reapOnExit = async () => {
    // A TERM handler can spawn the next proven generation while it exits.
    // The hook records a spawn before its spawner can die, so re-reading the
    // private record after each bounded pass reveals every new generation
    // until a pass ends over a stable record. Only that quiet pass converges.
    await cancellation
    const deadline = Date.now() + settleMs
    for (;;) {
      await recordDescendants()
      const proven = observed.size
      const pass = await cleanupObserved()
      await recordDescendants()
      if (pass !== undefined && observed.size === proven) break
      if (samplingError !== undefined || Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  // First interruption wins. An abort reason may carry its own structured
  // kind; a bare AbortError means the caller cancelled.
  const interruptionOf = reason => reason?.interrupted ?? (reason?.name === 'AbortError' ? 'cancelled' : 'SIGTERM')
  const forward = value => {
    interrupted ??= value instanceof Event ? interruptionOf(value.target?.reason) : value
    if (child.pid !== undefined) {
      if (!exitCleanup) cancellation ??= cleanupObserved()
      void recordDescendants()
    }
  }
  const onSigint = () => forward('SIGINT')
  const onSigterm = () => forward('SIGTERM')
  const finish = async () => {
    clearTimeout(timer)
    if (sampleTimer !== undefined) clearInterval(sampleTimer)
    signal?.removeEventListener('abort', forward)
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    if (!cleanup || child?.pid === undefined) return
    await tracking
    await (exitCleanup ??= reapOnExit())
    // Every hook writer is dead once converged; a torn tail can only be
    // corruption now, so both final reads are strict. Rows the strict read
    // reveals get their own bounded pass; rows the last pass spawned count
    // as pending and are never a quiet success.
    await recordDescendants(true)
    const verified = await cleanupObserved()
    await recordDescendants(true)
    const pending = Math.max(0, observed.size - seenByLastPass)
    const survivors = verified?.survivors ?? []
    const settled = verified !== undefined && pending === 0
    const ok = settled && cleanupError === undefined && samplingError === undefined
    reclamation = {
      ok,
      converged: settled,
      observed: [...observed.keys()],
      cleaned: [...cleaned],
      survivors,
      pending,
      residual: ok ? 0 : Math.max(1, survivors.length + pending),
      ...(!ok && { reason: samplingError !== undefined ? 'tracking-record-unconfirmed' : cleanupError !== undefined ? 'cleanup-failed' : 'reclamation-unconfirmed' }),
    }
    if (cleanupError !== undefined) {
      cleanupError.reclamation ??= reclamation
      throw cleanupError
    }
    if (samplingError !== undefined) {
      samplingError.reclamation ??= reclamation
      throw samplingError
    }
    if (!settled) {
      const failure = new Error(`[process] reclamation for pid ${child.pid} did not converge`)
      failure.reclamation = reclamation
      throw failure
    }
    return reclamation
  }
  const failures = []
  let outcome
  try {
    const effectiveTracking = trackingFile ?? inheritedTracking
    const trackingHook = effectiveTracking === undefined ? undefined : TRACKING_HOOK
    child = spawn(command, args, {
      cwd,
      env: effectiveTracking === undefined ? env : { ...env, DSH_PROCESS_TRACKING_FILE: effectiveTracking, NODE_OPTIONS: nodeOptionsWith(env, trackingHook) },
      stdio,
      detached: !IS_WINDOWS,
      windowsHide: true,
      shell,
    })
    if (!IS_WINDOWS && child.pid !== undefined) {
      try { rememberRoot(observed, child, startedAt) } catch (error) { samplingError = error }
    }
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
    if (cleanup) sampleTimer = setInterval(() => { void recordDescendants() }, 500)
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal }))
      child.once('exit', () => {
        if (cleanup && child.pid !== undefined) exitCleanup ??= reapOnExit()
      })
      onSpawn?.(child)
      if (signal?.aborted) forward(interruptionOf(signal.reason))
      tracking = recordDescendants()
      timer = setTimeout(() => forward('timeout'), timeoutMs)
      signal?.addEventListener('abort', forward, { once: true })
    })
    if (interrupted === 'timeout') {
      const failure = new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs} ms`)
      failure.interrupted = 'timeout'
      throw failure
    }
    if (interrupted !== undefined) {
      const failure = new Error(`${command} ${args.join(' ')} interrupted by ${interrupted}`,
        interrupted === 'cancelled' ? { cause: signal.reason } : undefined)
      failure.interrupted = interrupted
      throw failure
    }
    outcome = { code: result.code ?? (result.signal === null ? 0 : 1), signal: result.signal }
  } catch (error) {
    failures.push(error)
  }
  // Both cleanup steps must run, even after a synchronous launch failure.
  // Preserve the first failure without turning a partial cleanup into a receipt.
  let report
  try { report = await finish() } catch (error) { failures.push(error) }
  let teardownVerified = false
  try {
    if (trackingDirectory !== undefined) rmSync(trackingDirectory, { recursive: true, force: true })
    if (report) onCleanup?.(report)
    teardownVerified = report !== undefined && report.ok === true
  } catch (error) {
    // A withheld receipt is still evidence: keep it on the removal or
    // callback failure so consumers can distinguish "no receipt" from
    // "receipt computed but teardown unfinished".
    if (error !== null && typeof error === 'object') error.reclamation ??= report
    failures.push(error)
  }
  if (failures.length > 1) {
    const composite = new AggregateError(failures, 'Command cleanup failed after: ' + failures[0]?.message, { cause: failures[0] })
    composite.interrupted = failures.map(item => item?.interrupted).find(item => item !== undefined)
    composite.reclamation = failures.map(item => item?.reclamation).find(item => item !== undefined) ?? report
    composite.cleanupVerified = false
    throw composite
  }
  if (failures.length) {
    const failure = failures[0]
    if (failure !== null && typeof failure === 'object') {
      failure.reclamation ??= report
      if (failure.interrupted !== undefined) failure.cleanupVerified = teardownVerified
    }
    throw failure
  }
  return outcome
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
