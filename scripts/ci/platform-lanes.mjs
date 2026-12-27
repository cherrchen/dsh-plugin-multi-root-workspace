#!/usr/bin/env node
/** Exact Stage 6 platform plans; no plan entry claims certification. */
import { appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const DSH_BASELINE_VERSION = '0.2.2-rc.5'
export const ENTRY_COMMIT = 'd7f94f2740ce29b075cd5be1dcaafa8759240038'
export const ENTRY_SIGNATURE = 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e'
export const FROZEN_COMMIT = 'b8b6cc95108d5e6431540e040065c4886e457d2d'
export const REQUIRED_COMMANDS = Object.freeze([
  'acceptance:check', 'acceptance:test', 'acceptance:evidence', 'acceptance:migration',
  'acceptance:matrix', 'workspace:check', 'workspace:build', 'coverage:check',
])

// A PR follows its destination. A tag, a source branch name and an
// unrecognized event cannot opt into the develop-only runner policy.
export function workflowTarget(env) {
  return env.GITHUB_EVENT_NAME === 'pull_request'
    ? env.GITHUB_BASE_REF
    : ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
      ? /^refs\/heads\/(.+)$/u.exec(env.GITHUB_REF ?? '')?.[1]
      : undefined
}

export function windowsImage(env) {
  return workflowTarget(env) === 'develop' ? 'windows-2025' : 'windows-latest'
}

// Never infer the current attempt from the evidence being checked.
export function workflowAttempt(env, sha = env.GITHUB_SHA) {
  if (workflowTarget(env) !== 'develop') return undefined
  const { GITHUB_RUN_ID: ciRunId, GITHUB_RUN_ATTEMPT: attempt } = env
  const decimal = value => typeof value === 'string' && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value))
  if (!decimal(ciRunId) || !decimal(attempt) || typeof sha !== 'string' || sha !== env.GITHUB_SHA || !/^[0-9a-f]{40}$/u.test(sha)) {
    throw new Error('Invalid develop workflow SHA, run ID or attempt')
  }
  return { ciRunId, ciAttempt: Number(attempt) }
}

export function matchesAttempt(value, attempt, runner) {
  return !attempt || (value?.ciRunId === attempt.ciRunId && value?.ciAttempt === attempt.ciAttempt && value?.runner === runner)
}

export function groupRunId(sha, os, group, attempt) {
  return `${sha}-${os}-group-${group}` + (attempt ? `-${attempt.ciRunId}-${attempt.ciAttempt}` : '')
}

const platforms = [
  { platform: 'darwin', os: 'macos-latest', backend: 'posix-process-group' },
  { platform: 'linux', os: 'ubuntu-latest', backend: 'posix-process-group' },
  { platform: 'win32', backend: 'windows-job-object' },
]

export function planPlatformLanes(env = process.env) {
  return platforms.map(host => ({
    id: `${host.platform}-source-safety-scaffold-${host.backend}`,
    platform: host.platform, os: host.os ?? windowsImage(env), backend: 'planned-backend', plannedBackend: host.backend,
    mode: 'source-safety-scaffold', version: DSH_BASELINE_VERSION,
    required: true, certification: false, status: 'NOT_RUN',
  }))
}

export function recordRequiredChecks(path, env = process.env) {
  if (path === undefined) throw new Error('CI_CHECKS_FILE is required')
  const attempt = workflowAttempt(env)
  const identity = { sha: env.GITHUB_SHA, platform: process.platform,
    ...(attempt && { ...attempt, runner: 'ubuntu-latest' }) }
  const evidence = {
    schemaVersion: 1, complete: true,
    ...identity,
    commands: Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, {
      status: env[`CHECK_${command.replaceAll(':', '_').toUpperCase()}`] === 'success' ? 'success' : 'missing',
      ...identity,
    }])),
  }
  appendFileSync(path, `${JSON.stringify(evidence)}\n`)
}

export function verifyFoundationEvidence(value, sha, env = process.env) {
  const attempt = workflowAttempt(env, sha)
  const errors = []
  if (value?.schemaVersion !== 1 || value.complete !== true) errors.push('Invalid or incomplete foundation evidence')
  if (value?.commands === null || typeof value?.commands !== 'object' || Array.isArray(value?.commands)) errors.push('Invalid foundation command collection')
  if (value?.sha !== sha) errors.push('Mismatched foundation evidence SHA')
  if (value?.platform !== process.platform) errors.push('Mismatched foundation evidence platform')
  if (!matchesAttempt(value, attempt, 'ubuntu-latest')) errors.push('Mismatched foundation workflow attempt or runner')
  for (const command of REQUIRED_COMMANDS) {
    const result = value?.commands?.[command]
    if (result === undefined) {
      errors.push(`Missing required command result: ${command}`)
      continue
    }
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      errors.push(`Invalid command result: ${command}`)
      continue
    }
    if (result?.status !== 'success') errors.push(`Missing required command result: ${command}`)
    if (result?.sha !== sha || result?.platform !== process.platform || !matchesAttempt(result, attempt, 'ubuntu-latest')) errors.push(`Mismatched command evidence identity: ${command}`)
  }
  for (const command of Object.keys(value?.commands ?? {})) {
    if (!REQUIRED_COMMANDS.includes(command)) errors.push(`Unexpected foundation command result: ${command}`)
  }
  if (errors.length > 0) throw new Error(errors.join('\n'))
  return REQUIRED_COMMANDS.length
}

export function verifyIdentity(sha = 'HEAD') {
  for (const commit of [ENTRY_SIGNATURE, ENTRY_COMMIT, FROZEN_COMMIT]) {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { stdio: 'pipe' })
  }
  const parent = execFileSync('git', ['show', '-s', '--format=%P', ENTRY_COMMIT], { encoding: 'utf8' }).trim()
  if (parent !== ENTRY_SIGNATURE) throw new Error('Stage 6 entry does not descend directly from the signed design commit')
  execFileSync('git', ['merge-base', '--is-ancestor', ENTRY_COMMIT, 'HEAD'], { stdio: 'pipe' })
  execFileSync('git', ['merge-base', '--is-ancestor', FROZEN_COMMIT, 'HEAD'], { stdio: 'pipe' })
  execFileSync('git', ['merge-base', '--is-ancestor', ENTRY_COMMIT, sha], { stdio: 'pipe' })
  execFileSync('git', ['merge-base', '--is-ancestor', FROZEN_COMMIT, sha], { stdio: 'pipe' })
  const signatureState = execFileSync('git', ['show', '-s', '--format=%G?', ENTRY_COMMIT], { encoding: 'utf8' }).trim()
  return { parent, signatureState, cryptographicVerification: 'NOT_RUN' }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--record-checks') recordRequiredChecks(process.env.CI_CHECKS_FILE)
  else if (process.argv[2] === '--verify-identity') {
    if (process.env.GITHUB_SHA) {
      execFileSync('git', ['cat-file', '-e', `${process.env.GITHUB_SHA}^{commit}`], { stdio: 'pipe' })
      if (execFileSync('git', ['rev-parse', `${process.env.GITHUB_SHA}^{commit}`], { encoding: 'utf8' }).trim() !== process.env.GITHUB_SHA) {
        throw new Error('GITHUB_SHA does not identify the checked-out commit')
      }
      if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== process.env.GITHUB_SHA) {
        throw new Error('Checked-out HEAD does not match GITHUB_SHA')
      }
    }
    const identity = verifyIdentity(process.env.GITHUB_SHA || 'HEAD')
    console.log(`Verified commit objects and signed-design ancestry; cryptographic signature state=${identity.signatureState} (informational)`)
  } else if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `platform_matrix=${JSON.stringify({ include: planPlatformLanes() })}\n`)
  else console.log(JSON.stringify({ version: DSH_BASELINE_VERSION, entry: ENTRY_COMMIT, signedDesign: ENTRY_SIGNATURE, frozenCommit: FROZEN_COMMIT, lanes: planPlatformLanes() }, null, 2))
}
