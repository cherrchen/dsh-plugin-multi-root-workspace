#!/usr/bin/env node
/** Run real owned-child safety fixtures; certification stays explicitly NOT_RUN. */
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runHarnessChild } from '../../tests/support/process-harness.ts'
import { ENTRY_COMMIT, ENTRY_SIGNATURE, FROZEN_COMMIT, planPlatformLanes, workflowAttempt } from '../ci/platform-lanes.mjs'

const lane = planPlatformLanes().find(candidate => candidate.platform === process.env.DSH_PLATFORM)
if (lane === undefined) throw new Error(`Unknown platform: ${process.env.DSH_PLATFORM}`)
const root = new URL('../../tests/fixtures/', import.meta.url)
const run = (file, args = [], timeoutMs = 5_000) => runHarnessChild(
  process.execPath, [fileURLToPath(new URL(file, root)), ...args], { timeoutMs },
)
const attempt = workflowAttempt(process.env)
const runner = process.env.CI_PLATFORM_RUNNER
const identity = { sha: process.env.GITHUB_SHA, platform: lane.platform, mode: lane.mode,
  ...(attempt && { ...attempt, runner }) }
const checks = []
try {
  if (attempt && (runner !== lane.os || process.platform !== lane.platform)) throw new Error('Mismatched platform runner')
  const normal = await run('bounded-output.mjs', [], 15_000)
  if (normal.error !== undefined) throw new Error(normal.error)
  if (normal.code !== 0 || normal.cleanup !== true || !normal.stdout.text.startsWith('hello\n')) {
    throw new Error(`normal child lifecycle failed (code=${normal.code}, cleanup=${normal.cleanup}, spawned=${normal.spawned}, stderr=${normal.stderr.text})`)
  }
  if (normal.supervisor !== lane.plannedBackend) throw new Error(`platform backend mismatch: ${normal.supervisor}`)
  const assertBackend = result => {
    if (result.supervisor !== lane.plannedBackend) throw new Error(`platform backend mismatch: ${result.supervisor}`)
  }
  checks.push('normal-child')
  const timeout = await run('linger.mjs', [], 100)
  if (!timeout.timedOut || timeout.cleanup !== true) throw new Error('timeout cleanup did not occur')
  assertBackend(timeout)
  checks.push('timeout-cleanup')
  const crash = await run('crash-point.mjs', ['owner-follower'])
  assertBackend(crash)
  if (crash.code !== 23 || !crash.stdout.text.includes('CRASH_POINT:owner-follower')) throw new Error('crash-point fixture failed')
  checks.push('crash-point')
  const refusal = await run('refusal-probe.mjs', ['scope-mismatch'])
  assertBackend(refusal)
  if (refusal.code !== 17 || !refusal.stdout.text.includes('REFUSED:scope-mismatch')) throw new Error('refusal fixture failed')
  checks.push('refusal-probe')
  const evidence = {
    schemaVersion: 1, complete: true, status: 'PASS', certification: 'NOT_RUN',
    ...identity,
    backend: normal.supervisor, plannedBackend: lane.plannedBackend,
    ...(lane.platform === 'win32' ? { jobObjectRunner: 'scripts/lib/windows-job-runner.ps1: CreateJobObject, AssignProcessToJobObject, ResumeThread' } : {}),
    entry: ENTRY_COMMIT, entrySignature: ENTRY_SIGNATURE, frozenCommit: FROZEN_COMMIT, checks,
  }
  appendFileSync(process.env.CI_PLATFORM_EVIDENCE, JSON.stringify(evidence) + '\n')
  console.log(`Source safety scaffold PASS; certification NOT_RUN (${lane.platform}, backend=${normal.supervisor})`)
} catch (error) {
  appendFileSync(process.env.CI_PLATFORM_EVIDENCE, JSON.stringify({
    schemaVersion: 1, complete: false, status: 'FAIL', certification: 'NOT_RUN',
    ...identity, error: error.message, checks,
  }) + '\n')
  throw error
}
