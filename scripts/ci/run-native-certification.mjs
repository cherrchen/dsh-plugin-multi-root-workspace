#!/usr/bin/env node
/**
 * Collect real Host certification records for the profile targets on one
 * platform. One execution per required acceptance case covers the case slot,
 * the native mode slot, the scoped artifact slot and the selected backend.
 * A representative case with the alias artifact covers the second artifact
 * slot; every declared backend gets at least one execution. Enhanced mode is
 * planned by default for targets that declare it and must still pass the real
 * Host restart-prompt probe (missing activation is reported BLOCKED, never
 * PASS).
 *
 * The script never fabricates coverage: it calls the exact `certify-host`
 * executor, which enforces clean Git identity, the dual-artifact manifest,
 * isolated packed installation and sealed per-case records.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CERTIFICATION_ARTIFACTS } from '../../packages/distribution/src/internal/certification.ts'
import { main as certifyMain } from '../certify-host.mjs'
import { buildCertificationRequirements } from '../lib/certification-requirements.mjs'
import { resolveCertificationProfile } from '../lib/certification-profile.mjs'

const PRIMARY_BACKENDS = Object.freeze({ darwin: 'seatbelt', linux: 'bwrap', win32: 'windows-acl' })
const CASE_BACKENDS = Object.freeze({
  'ACC-HOST-001': 'sqlite-wal',
  'ACC-HOST-003': 'sqlite-wal',
  'ACC-HOST-004': 'sqlite-wal',
  'ACC-HOST-010': 'flock',
  'ACC-HOST-007': 'flock',
  'ACC-PLAT-005': 'windows-job',
  'ACC-PLAT-007': 'named-pipe',
  'ACC-PLAT-006': 'sqlite-wal',
  'ACC-PLAT-008': 'unix-socket',
  'ACC-PLAT-011': 'landlock',
})
const REMOTE_BACKEND_CASES = Object.freeze({
  openssh: ['ACC-PLAT-018', 'ACC-PLAT-017'],
  'ssh-sftp': ['ACC-PLAT-018', 'ACC-PLAT-017'],
  'wsl-bridge': ['ACC-PLAT-017'],
})
const ARTIFACT_CASES = Object.freeze({
  web: 'ACC-HOST-016',
  desktop: 'ACC-HOST-015',
  tui: 'ACC-HOST-017',
})
const ENHANCED_CASES = Object.freeze({
  web: ['ACC-HOST-018', 'ACC-HOST-001'],
  desktop: ['ACC-HOST-018', 'ACC-HOST-002'],
  tui: ['ACC-HOST-018', 'ACC-HOST-003'],
})

function parseArgs(argv) {
  const options = {
    evidence: undefined,
    profile: undefined,
    hosts: ['web', 'desktop', 'tui'],
    targets: [],
    modes: ['native', 'enhanced'],
    enhancedCase: 'ACC-HOST-018',
    windowsGuest: false,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[++index]
      if (value === undefined || value === '') throw new Error(`${arg} requires a value`)
      return value
    }
    if (arg === '--evidence') options.evidence = next()
    else if (arg === '--profile') options.profile = next()
    else if (arg === '--hosts') options.hosts = next().split(',').filter(Boolean)
    else if (arg === '--target') options.targets.push(next())
    else if (arg === '--modes') options.modes = next().split(',').filter(Boolean)
    else if (arg === '--enhanced-case') options.enhancedCase = next()
    else if (arg === '--windows-guest') options.windowsGuest = true
    else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

const USAGE = 'usage: node scripts/ci/run-native-certification.mjs --evidence <dir> [--profile <id>] [--hosts web,desktop,tui] [--target <id>]... [--modes native[,enhanced]] [--enhanced-case <case>] [--windows-guest] [--json]'

function caseSlotsFor(requirements, targetId) {
  const seen = new Set()
  const slots = []
  for (const slot of requirements) {
    if (slot?.targetId !== targetId || typeof slot.caseId !== 'string') continue
    const key = `${slot.caseId}\u0000${slot.version ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    slots.push({ caseId: slot.caseId, version: slot.version })
  }
  return slots
}

/** Deterministic plan covering every required slot class for one target. */
export function planTargetRuns({ target, requirements, platform, modes = ['native', 'enhanced'], enhancedCase = 'ACC-HOST-018' }) {
  const caseSlots = caseSlotsFor(requirements, target.id)
  if (caseSlots.length === 0) throw new Error(`target ${target.id} has no required case slots`)
  for (const mode of modes) {
    if (!target.modes.includes(mode)) throw new Error(`mode ${mode} is not declared by ${target.id}`)
  }
  const primary = PRIMARY_BACKENDS[platform] !== undefined && target.backends.includes(PRIMARY_BACKENDS[platform])
    ? PRIMARY_BACKENDS[platform]
    : target.backends[0]
  if (primary === undefined) throw new Error(`target ${target.id} declares no backends`)
  const chooseBackend = caseId => {
    const mapped = CASE_BACKENDS[caseId]
    return mapped !== undefined && target.backends.includes(mapped) ? mapped : primary
  }
  const runs = []
  const seen = new Set()
  const add = (caseId, mode, artifactName, backend) => {
    if (!caseSlots.some(slot => slot.caseId === caseId)) {
      throw new Error(`case ${caseId} is not required by ${target.id}`)
    }
    if (!target.modes.includes(mode)) throw new Error(`mode ${mode} is not declared by ${target.id}`)
    if (!target.backends.includes(backend)) throw new Error(`backend ${backend} is not declared by ${target.id}`)
    const key = [caseId, mode, artifactName, backend].join('\u0000')
    if (seen.has(key)) return
    seen.add(key)
    runs.push({ caseId, mode, artifactName, backend })
  }
  const scopedArtifact = CERTIFICATION_ARTIFACTS[0]
  const aliasArtifact = CERTIFICATION_ARTIFACTS[1]
  for (const slot of caseSlots) add(slot.caseId, 'native', scopedArtifact, chooseBackend(slot.caseId))
  const coveredBackends = new Set(runs.map(run => run.backend))
  for (const backend of target.backends) {
    if (coveredBackends.has(backend)) continue
    const preferred = (REMOTE_BACKEND_CASES[backend] ?? []).find(caseId => caseSlots.some(slot => slot.caseId === caseId))
    add(preferred ?? caseSlots[0].caseId, 'native', scopedArtifact, backend)
    coveredBackends.add(backend)
  }
  const aliasCase = caseSlots.find(slot => slot.caseId === ARTIFACT_CASES[target.host]) ?? caseSlots[0]
  add(aliasCase.caseId, 'native', aliasArtifact, chooseBackend(aliasCase.caseId))
  if (modes.includes('enhanced')) {
    const preferred = [enhancedCase, ...(ENHANCED_CASES[target.host] ?? [])]
    const enhancedSlot = preferred
      .map(caseId => caseSlots.find(slot => slot.caseId === caseId))
      .find(slot => slot !== undefined) ?? caseSlots[0]
    add(enhancedSlot.caseId, 'enhanced', scopedArtifact, primary)
  }
  return { primary, runs }
}

function safeName(value) {
  return String(value).replaceAll(/[^A-Za-z0-9._-]/gu, '_')
}

async function executeRun({ root, evidence, profile, target, run }) {
  const args = [
    '--target', target.id,
    '--case', run.caseId,
    '--mode', run.mode,
    '--artifact', run.artifactName,
    '--backend', run.backend,
    '--profile', profile.id,
    '--json',
  ]
  let result
  try {
    result = await certifyMain(args, root)
  } catch (error) {
    return {
      ...run,
      status: 'FAIL',
      exitCode: 1,
      reason: error instanceof Error ? error.message : String(error),
      report: undefined,
    }
  }
  const report = result.report
  const execution = Array.isArray(report.executions)
    ? report.executions.find(item => item.caseId === run.caseId && item.mode === run.mode
      && item.artifactName === run.artifactName && item.backend === run.backend)
    : undefined
  const caseStatus = execution?.status === 'pass' && execution.sealed === true
    ? 'PASS'
    : execution?.status === 'fail'
      ? 'FAIL'
      : execution?.status === 'blocked'
        ? 'BLOCKED'
        : execution?.status === 'not-run'
          ? 'NOT_RUN'
          : report.status
  const file = join(evidence, `${safeName(target.id)}-${safeName(run.caseId)}-${run.mode}-${safeName(run.artifactName)}-${run.backend}.json`)
  try { writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`) } catch { /* evidence directory checked by caller */ }
  return {
    ...run,
    status: caseStatus,
    targetStatus: report.status,
    exitCode: result.exitCode,
    certified: report.certified === true,
    records: Array.isArray(report.records) ? report.records.length : 0,
    reasons: Array.isArray(report.reasons) ? report.reasons.slice(0, 12) : [],
    ...(execution?.reason === undefined ? {} : { reason: execution.reason }),
    file,
  }
}

export async function collectNativeCertification(options, root = process.cwd(), env = process.env) {
  const evidence = resolve(root, options.evidence)
  mkdirSync(evidence, { recursive: true })
  const profile = resolveCertificationProfile(root, { profile: options.profile, env })
  const built = buildCertificationRequirements(root, { profile: profile.id, env })
  if (built.errors.length > 0) throw new Error(`certification requirements are invalid: ${built.errors.slice(0, 4).join('; ')}`)
  const platform = process.platform
  const targets = built.targets.filter(target =>
    target.platform === platform
    && options.hosts.includes(target.host)
    && (options.targets.length === 0 || options.targets.includes(target.id)))
  if (options.targets.length > 0) {
    const missing = options.targets.filter(id => !targets.some(target => target.id === id))
    if (missing.length > 0) throw new Error(`requested targets are not selectable on ${platform}: ${missing.join(', ')}`)
  }
  const runAll = async () => {
    const results = []
    for (const target of targets) {
      const targetModes = options.modes.filter(mode => target.modes.includes(mode))
      if (targetModes.length === 0) throw new Error(`no requested mode is declared by target ${target.id}`)
      const planned = planTargetRuns({
        target,
        requirements: built.requirements,
        platform,
        modes: targetModes,
        enhancedCase: options.enhancedCase,
      })
      for (const run of planned.runs) {
        process.stderr.write(`[native] ${target.id} ${run.caseId} mode=${run.mode} artifact=${run.artifactName} backend=${run.backend}\n`)
        const outcome = await executeRun({ root, evidence, profile, target, run })
        results.push({ targetId: target.id, ...outcome })
        process.stderr.write(`[native] ${target.id} ${run.caseId} ${run.mode}/${run.artifactName}/${run.backend} -> ${outcome.status}${outcome.records ? ` (${outcome.records} sealed)` : ''}\n`)
      }
    }
    const failed = results.filter(result => result.status === 'FAIL')
    const summary = {
      schema: 1,
      profile: profile.id,
      platform,
      targets: targets.map(target => target.id),
      runs: results.length,
      pass: results.filter(result => result.status === 'PASS').length,
      blocked: results.filter(result => result.status === 'BLOCKED').length,
      notRun: results.filter(result => result.status === 'NOT_RUN').length,
      fail: failed.length,
      results,
    }
    writeFileSync(join(evidence, 'native-matrix.json'), `${JSON.stringify(summary, null, 2)}\n`)
    return { summary, exitCode: failed.length > 0 ? 1 : 0 }
  }
  if (options.windowsGuest && platform === 'win32') {
    const { withCertificationGuest } = await import('./s65/live.mjs')
    return await withCertificationGuest(async guest => {
      const previous = process.env.S66_WINDOWS_GUEST
      process.env.S66_WINDOWS_GUEST = JSON.stringify(guest)
      try {
        return await runAll()
      } finally {
        if (previous === undefined) delete process.env.S66_WINDOWS_GUEST
        else process.env.S66_WINDOWS_GUEST = previous
      }
    })
  }
  return await runAll()
}

export async function main(argv = process.argv.slice(2), root = process.cwd(), env = process.env) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`[native] ${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (typeof options.evidence !== 'string' || options.evidence === '') {
    console.error('[native] --evidence <dir> is required')
    console.error(USAGE)
    return 2
  }
  const { summary, exitCode } = await collectNativeCertification(options, root, env)
  if (options.json) console.log(JSON.stringify(summary, null, 2))
  else console.log(`[native] profile=${summary.profile} platform=${summary.platform} targets=${summary.targets.length} runs=${summary.runs} pass=${summary.pass} blocked=${summary.blocked} notRun=${summary.notRun} fail=${summary.fail}`)
  return exitCode
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(`[native] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

