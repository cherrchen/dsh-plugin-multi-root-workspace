import { fileURLToPath } from 'node:url'
import { runCommand } from '../../scripts/lib/spawn-child.mjs'
import { processSurvivor } from '../../scripts/lib/process-supervisor.mjs'
import { runWindowsJob } from '../../scripts/lib/windows-job.mjs'

const MAX_OUTPUT_BYTES = 64 * 1024

export function boundedCollector(limit = MAX_OUTPUT_BYTES) {
  let bytes = 0
  let truncated = false
  const chunks = []
  return {
    write(chunk) {
      const value = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk))
      const remaining = Math.max(0, limit - bytes)
      if (remaining > 0) chunks.push(value.subarray(0, remaining))
      if (value.length > remaining) truncated = true
      bytes += value.length
    },
    result() {
      const retained = Buffer.concat(chunks, Math.min(bytes, limit))
      let end = retained.length
      while (end > 0 && (retained[end - 1] & 0xc0) === 0x80) end--
      return { text: retained.subarray(0, end).toString('utf8'), bytes, truncated }
    },
  }
}

/**
 * Own a real child, capture bounded streams, and reap its process tree.
 * Cleanup is null when no process started, never an assumed success.
 */
export async function runHarnessChild(command, args, { timeoutMs = 5_000, cwd, signal, env = {} } = {}) {
  if (signal?.aborted) {
    return {
      code: null, signal: null, timedOut: false, spawned: false, cleanup: null,
      error: 'interrupted by cancelled', elapsedMs: 0,
      stdout: boundedCollector().result(), stderr: boundedCollector().result(),
    }
  }
  const stdout = boundedCollector()
  const stderr = boundedCollector()
  const started = Date.now()
  let rootPid
  const onSpawn = child => {
    // The PowerShell host is not the owned child. Only the side-channel result
    // may replace this host PID with the actual Job Object child PID.
    rootPid = process.platform === 'win32' ? undefined : child.pid
    child.stdout.on('data', chunk => stdout.write(chunk))
    child.stderr.on('data', chunk => stderr.write(chunk))
  }
  const options = {
    cwd, env: { ...process.env, ...env }, timeoutMs, signal,
    stdio: ['ignore', 'pipe', 'pipe'], onSpawn,
  }
  const supervisor = process.platform === 'win32' ? 'windows-job-object' : 'posix-process-group'
  try {
    const result = process.platform === 'win32'
      ? await runWindowsJob(command, args, options)
      : await runCommand(command, args, options)
    if (result.ownedPid !== undefined) rootPid = result.ownedPid
    const timedOut = result.timedOut === true
    const cleanup = rootPid === undefined ? null : (process.platform !== 'win32' || result.cleanupVerified === true) && !(await processSurvivor(rootPid))
    return {
      ...result, code: timedOut ? null : result.code, timedOut, spawned: rootPid !== undefined,
      cleanup, elapsedMs: Date.now() - started, stdout: stdout.result(), stderr: stderr.result(), supervisor,
      ...(timedOut ? { error: `${command} timed out after ${timeoutMs} ms` } : {}),
    }
  } catch (error) {
    return {
      code: null, signal: null, timedOut: /timed out/u.test(error.message), startFailure: error.startFailure === true,
      error: error.message, spawned: rootPid !== undefined,
      cleanup: rootPid === undefined ? null : !(await processSurvivor(rootPid)),
      elapsedMs: Date.now() - started,
      stdout: stdout.result(), stderr: stderr.result(),
      supervisor,
    }
  }
}

export async function runNodeFixture(source, args = [], options = {}) {
  return runHarnessChild(process.execPath, ['--input-type=module', '-e', source, ...args], options)
}

/** Exercise a child only through the crash-point interface. */
export async function runCrashPoint(name, fixture, options = {}) {
  const result = await runHarnessChild(process.execPath, [fixture, name], options)
  const matched = /^CRASH_POINT:([^\n]+)$/mu.exec(result.stdout.text)
  if (matched?.[1] !== name) throw new Error(`Crash point ${name} was not observed (exit ${result.code})`)
  return { name, ...result }
}

/** Run an explicit child refusal probe and require observable numeric refusal. */
export async function runRefusalProbe(name, fixture, options = {}) {
  const result = await runHarnessChild(process.execPath, [fixture, name], options)
  const refused = /^REFUSED:([^\n]+)$/mu.exec(result.stdout.text)
  if (refused?.[1] !== name || result.timedOut || !result.spawned
    || result.signal !== null || result.interrupted !== undefined
    || !Number.isInteger(result.code) || result.code <= 0) {
    throw new Error(`Refusal probe ${name} did not reject in its child fixture`)
  }
  return { name, ...result }
}

/** Real loopback port assertion. fake mode is a labelled plan, never a pass. */
export async function assertPortContract({ fixture, port, fake = false, mode = 'host', timeoutMs = 5_000, signal } = {}) {
  if (fake) return { status: 'NOT_RUN', reason: 'fake port adapter is not a runtime assertion', mode, port }
  const result = await runNodeFixture(fixture, [String(port)], { timeoutMs, signal })
  if (result.code !== 0) throw new Error(`Port fixture failed: ${result.stderr.text || result.error}`)
  const match = /^PORT_BIND:(\d+)$/mu.exec(result.stdout.text)
  if (match === null || Number(match[1]) !== port) throw new Error('Port fixture did not bind the requested port')
  return { status: 'PASS', mode, port, stdout: result.stdout, elapsedMs: result.elapsedMs }
}

export const harnessRoot = fileURLToPath(new URL('../../', import.meta.url))
export function fixturePath(name) {
  return fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))
}
