#!/usr/bin/env node
/** Windows owned Job Object child runner. */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

import { resolveResourcePolicy } from './resource-policy.mjs'

const runner = fileURLToPath(new URL('./windows-job-runner.ps1', import.meta.url))

export async function runWindowsJob(command, args, options = {}) {
  if (options.signal?.aborted) throw new Error(command + ' interrupted by cancelled')
  const directory = mkdtempSync(join(tmpdir(), 'dsh-job-'))
  const request = join(directory, 'request.json')
  const resultPath = join(directory, 'result.json')
  writeFileSync(request, JSON.stringify({
    command, args, resultPath, nodePath: process.execPath,
    shell: options.shell === true,
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    timeoutMs: options.timeoutMs ?? resolveResourcePolicy().timeoutMs,
    graceMs: options.graceMs ?? resolveResourcePolicy().cleanupGraceMs,
  }))
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const powershellCandidate = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const powershell = existsSync(powershellCandidate) ? powershellCandidate : 'powershell.exe'
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, request], { stdio: options.stdio ?? 'inherit', windowsHide: true })
  options.onSpawn?.(child)
  const stdoutChunks = []
  const stderrChunks = []
  const appendChunk = (target, chunk) => {
    target.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  if (Array.isArray(options.stdio) && options.stdio[1] === 'pipe') child.stdout?.on('data', chunk => appendChunk(stdoutChunks, chunk))
  if (Array.isArray(options.stdio) && options.stdio[2] === 'pipe') child.stderr?.on('data', chunk => appendChunk(stderrChunks, chunk))
  let interrupted
  let runnerResult
  let removalError
  // Keep the supervisor alive across CreateProcess -> Assign -> Resume. Killing
  // it here could strand a suspended process outside the Job.
  let cancelError
  const interrupt = reason => {
    if (interrupted) return
    interrupted = reason
    try { writeFileSync(resultPath + '.cancel', reason, { flag: 'wx' }) }
    catch (error) { cancelError = error }
  }
  const onAbort = () => interrupt('cancelled')
  if (options.signal?.aborted) onAbort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const onSigint = () => interrupt('SIGINT')
  const onSigterm = () => interrupt('SIGTERM')
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  let spawnError
  child.once('error', error => { spawnError = error })
  let outcome
  let outcomeError
  try {
    const [code, signal] = await once(child, 'close')
    if (spawnError !== undefined) {
      spawnError.interrupted = interrupted
      throw spawnError
    }
    runnerResult = {}
    try { runnerResult = JSON.parse(readFileSync(resultPath, 'utf8')) } catch { /* A missing structured result is a failed start below. */ }
    if (cancelError) {
      cancelError.interrupted = interrupted
      throw cancelError
    }
    if (interrupted && runnerResult.cleanupVerified === true) {
      const error = new Error(command + ' interrupted by ' + interrupted)
      error.interrupted = interrupted
      error.cleanupVerified = true
      throw error
    }
    if (runnerResult.started !== true || !Number.isInteger(runnerResult.ownedPid) || runnerResult.ownedPid <= 0) {
      const error = new Error(runnerResult.startError ?? 'Windows child did not start')
      error.startFailure = true
      error.interrupted = interrupted
      error.timedOut = runnerResult.timedOut === true
      throw error
    }
    if (runnerResult.cleanupVerified !== true) {
      const error = new Error(runnerResult.startError ?? 'Windows Job cleanup was not verified')
      error.interrupted = interrupted
      error.timedOut = runnerResult.timedOut === true
      throw error
    }
    options.onOwnedPid?.(runnerResult.ownedPid)
    outcome = {
      code: code ?? (signal === null ? 0 : 1),
      signal,
      interrupted,
      timedOut: runnerResult.timedOut === true,
      cleanupVerified: runnerResult.cleanupVerified === true,
      ownedPid: runnerResult.ownedPid,
      ...(stdoutChunks.length === 0 ? {} : { stdout: Buffer.concat(stdoutChunks).toString('utf8') }),
      ...(stderrChunks.length === 0 ? {} : { stderr: Buffer.concat(stderrChunks).toString('utf8') }),
    }
  } catch (error) {
    outcomeError = error
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    options.signal?.removeEventListener('abort', onAbort)
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch (error) {
      // The removal failure must not erase the first interruption or the
      // Job's timeout evidence already established above.
      if (error !== null && typeof error === 'object') {
        error.interrupted = interrupted
        error.timedOut = runnerResult?.timedOut === true
        error.cleanupVerified = false
      }
      removalError = error
    }
  }
  // As before, a removal failure replaces the result in flight.
  const failure = removalError ?? outcomeError
  if (failure !== undefined) throw failure
  return outcome
}
