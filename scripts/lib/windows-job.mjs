#!/usr/bin/env node
/** Windows owned Job Object child runner. */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'

import { resolveResourcePolicy } from './resource-policy.mjs'

const runner = fileURLToPath(new URL('./windows-job-runner.ps1', import.meta.url))

export async function runWindowsJob(command, args, options = {}) {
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
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runner, request], { stdio: options.stdio ?? 'inherit', windowsHide: true })
  options.onSpawn?.(child)
  let interrupted
  const onAbort = () => { interrupted = 'cancelled'; void child.kill('SIGTERM') }
  if (options.signal?.aborted) onAbort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const onSigint = () => { interrupted = 'SIGINT'; void child.kill('SIGTERM') }
  const onSigterm = () => { interrupted = 'SIGTERM'; void child.kill('SIGTERM') }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  let spawnError
  child.once('error', error => { spawnError = error })
  try {
    const [code, signal] = await once(child, 'close')
    if (spawnError !== undefined) throw spawnError
    let runnerResult = {}
    try { runnerResult = JSON.parse(readFileSync(resultPath, 'utf8')) } catch { /* A missing structured result is a failed start below. */ }
    if (interrupted) throw new Error(command + ' interrupted by ' + interrupted)
    if (runnerResult.started !== true || !Number.isInteger(runnerResult.ownedPid) || runnerResult.ownedPid <= 0) {
      const error = new Error(runnerResult.startError ?? 'Windows child did not start')
      error.startFailure = true
      throw error
    }
    if (runnerResult.cleanupVerified !== true) {
      throw new Error(runnerResult.startError ?? 'Windows Job cleanup was not verified')
    }
    options.onOwnedPid?.(runnerResult.ownedPid)
    return { code: code ?? (signal === null ? 0 : 1), signal, interrupted, timedOut: runnerResult.timedOut === true, cleanupVerified: runnerResult.cleanupVerified === true, ownedPid: runnerResult.ownedPid }
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    options.signal?.removeEventListener('abort', onAbort)
    rmSync(directory, { recursive: true, force: true })
  }
}
