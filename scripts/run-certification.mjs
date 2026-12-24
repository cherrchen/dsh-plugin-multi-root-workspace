#!/usr/bin/env node
/**
 * S6-6 certification runner.
 *
 * Lanes are explicit, exact, and local: a lane runs only for its declared
 * platform and records only the target it names. Missing Host artifacts or
 * unavailable lanes are reported as BLOCKED/NOT_RUN/UNVERIFIED, never PASS.
 * Artifact checks always run against both real tarballs and never certify a
 * Host target by themselves.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CERTIFICATION_ARTIFACTS,
  CERTIFICATION_ROOT,
  REPO_ROOT,
  checkCertificationRegistry,
  gitIdentity,
  readDualArtifactManifest,
  readTargets,
  runArtifactChecks,
  runCapabilityCheck,
} from './lib/certification.mjs'
import { redactText, redactValue, runBounded } from './lib/certification-execution.mjs'
import { refactorLane, REFACTOR_DSH } from './ci/plan.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import {
  profileMetadata,
  readAllCertificationTargets,
  resolveCertificationProfile,
} from './lib/certification-profile.mjs'

const LANES_FILE = 'scripts/certification/lanes.json'
const EXPECTED_LANE_COUNT = 19

function parseArgs(args) {
  const options = { lane: 'artifact', json: false, requireCertified: false, commit: 'HEAD', report: `${CERTIFICATION_ROOT}/report.json`, profile: undefined }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') options.json = true
    else if (arg === '--windows-guest') options.windowsGuest = true
    else if (arg === '--branch-plan') options.branchPlan = true
    else if (arg === '--require-certified') options.requireCertified = true
    else if (arg === '--lane') options.lane = args[++index]
    else if (arg === '--commit') options.commit = args[++index]
    else if (arg === '--report') options.report = args[++index]
    else if (arg === '--profile') {
      const value = args[++index]
      if (value === undefined || value.trim() === '') throw new Error('--profile requires a profile id')
      options.profile = value
    } else if (arg === '--help') {
      console.log('usage: node scripts/run-certification.mjs [--lane artifact|status|lanes] [--json] [--commit <rev>] [--profile <id>] [--require-certified] [--branch-plan] [--windows-guest]')
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  if (typeof options.lane !== 'string' || !['artifact', 'status', 'lanes'].includes(options.lane)) {
    throw new Error(`unknown lane: ${String(options.lane)}`)
  }
  if (typeof options.commit !== 'string' || options.commit === '') throw new Error('--commit requires a revision')
  return options
}

/**
 * Extract the last parseable JSON object from command stdout. Returns
 * `{found:true,value}` or `{found:false,malformed}`; text that looks like JSON
 * but cannot be parsed is reported as malformed so callers fail closed.
 */
export function extractLastJsonObject(stdout) {
  if (typeof stdout !== 'string') return { found: false, malformed: false }
  const text = stdout.trim()
  if (text === '') return { found: false, malformed: false }
  try {
    const parsed = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { found: true, value: parsed }
  } catch { /* try line/object candidates below */ }
  const lines = text.split(/\r?\n/u)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === '') continue
    const start = line.indexOf('{')
    if (start === -1) continue
    const candidate = line.slice(start)
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { found: true, value: parsed }
    } catch { /* keep scanning earlier lines */ }
  }
  // Multi-line JSON after leading log lines: try every line that begins an object.
  const starts = []
  for (let index = lines.length - 1; index >= 0 && starts.length < 64; index -= 1) {
    if (lines[index].includes('{')) starts.push(index)
  }
  for (const lineIndex of starts) {
    const original = text
    const marker = lines[lineIndex]
    const offset = original.lastIndexOf(marker)
    if (offset === -1) continue
    const braceOffset = original.indexOf('{', offset)
    if (braceOffset === -1) continue
    const candidate = original.slice(braceOffset).trim()
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return { found: true, value: parsed }
    } catch { /* try next */ }
  }
  return { found: false, malformed: text.includes('{') || text.includes('}') }
}

/** Validate the complete lane document against certification.json targets. */
export function validateLanes(document, targets) {
  const errors = []
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { errors: ['lanes.json must be a JSON object'], lanes: [] }
  }
  if (document.schema !== 1) errors.push('lanes.json schema must be 1')
  if (!Array.isArray(document.lanes)) return { errors: [...errors, 'lanes.json must carry a lanes array'], lanes: [] }
  const lanes = document.lanes
  if (lanes.length !== EXPECTED_LANE_COUNT) errors.push(`lanes.json must declare exactly ${EXPECTED_LANE_COUNT} lanes, got ${lanes.length}`)
  const targetById = new Map((Array.isArray(targets) ? targets : []).map(target => [target.id, target]))
  const expectedTargetIds = [...targetById.keys()].sort()
  const seenLaneIds = new Set()
  const seenTargetIds = new Map()
  for (const [index, lane] of lanes.entries()) {
    const label = lane !== null && typeof lane === 'object' && typeof lane.id === 'string' ? lane.id : `lanes[${index}]`
    if (lane === null || typeof lane !== 'object' || Array.isArray(lane)) {
      errors.push(`${label}: lane must be an object`)
      continue
    }
    if (typeof lane.id !== 'string' || lane.id.trim() === '') errors.push(`${label}: lane id is required`)
    else if (seenLaneIds.has(lane.id)) errors.push(`${label}: duplicate lane id`)
    else seenLaneIds.add(lane.id)
    if (!Array.isArray(lane.targets) || lane.targets.length !== 1 || typeof lane.targets[0] !== 'string') {
      errors.push(`${label}: lane must name exactly one exact CT target`)
      continue
    }
    const targetId = lane.targets[0]
    if (!targetId.startsWith('CT-')) errors.push(`${label}: lane target ${JSON.stringify(targetId)} is not an exact CT target`)
    if (seenTargetIds.has(targetId)) errors.push(`${label}: target ${targetId} is listed by more than one lane`)
    else seenTargetIds.set(targetId, lane.id)
    const target = targetById.get(targetId)
    if (target === undefined) {
      errors.push(`${label}: unknown target ${targetId}`)
    } else {
      if (lane.host !== target.host) errors.push(`${label}: host ${JSON.stringify(lane.host)} differs from target host ${JSON.stringify(target.host)}`)
      if (lane.platform !== target.platform) errors.push(`${label}: platform ${JSON.stringify(lane.platform)} differs from target platform ${JSON.stringify(target.platform)}`)
      if (target.host === 'tui') {
        const noteText = `${typeof lane.sourceMapping === 'string' ? lane.sourceMapping : ''} ${Array.isArray(lane.notes) ? lane.notes.join(' ') : ''} ${typeof lane.note === 'string' ? lane.note : ''}`
        if (!noteText.includes('SOURCE_MAPPING_UNVERIFIED')) errors.push(`${label}: TUI lane must document SOURCE_MAPPING_UNVERIFIED metadata/notes`)
      }
      if (lane.requiresArtifact !== true) errors.push(`${label}: lane must require the dual artifact manifest`)
      if (!Array.isArray(lane.command) || lane.command.length === 0 || lane.command.some(part => typeof part !== 'string' || part.trim() === '')) {
        errors.push(`${label}: lane command must be a non-empty executable command array`)
      }
      if (lane.markers !== undefined && (!Array.isArray(lane.markers) || lane.markers.some(marker => typeof marker !== 'string'))) {
        errors.push(`${label}: lane markers must be an array of strings`)
      }
    }
  }
  const actualTargetIds = [...seenTargetIds.keys()].sort()
  if (actualTargetIds.length !== EXPECTED_LANE_COUNT) {
    errors.push(`lanes must cover exactly ${EXPECTED_LANE_COUNT} unique targets, got ${actualTargetIds.length}`)
  }
  for (const expected of expectedTargetIds) {
    if (!seenTargetIds.has(expected)) errors.push(`lanes do not cover target ${expected}`)
  }
  for (const actual of actualTargetIds) {
    if (!targetById.has(actual)) errors.push(`lane target ${actual} is not declared by certification.json`)
  }
  if (expectedTargetIds.length !== actualTargetIds.length) {
    errors.push(`certification targets (${expectedTargetIds.length}) and lane targets (${actualTargetIds.length}) differ`)
  }
  return { errors, lanes }
}

function resolveCommand(command, root, commit) {
  return command.map(part => part
    .replaceAll('{node}', process.execPath)
    .replaceAll('{root}', root)
    .replaceAll('{commit}', commit))
}

function summarizePayloadCoverage(payload, targetId) {
  const raw = payload?.coverage
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { certification: false, certified: 0, targets: 0, verdict: null }
  }
  const verdicts = Array.isArray(raw.verdicts) ? raw.verdicts : []
  const verdict = verdicts.find(item => item?.targetId === targetId)
    ?? (raw.targetId === targetId ? raw : undefined)
  return {
    certification: raw.certification === true,
    certified: Number.isInteger(raw.certified) ? raw.certified : 0,
    targets: Number.isInteger(raw.targets) ? raw.targets : 0,
    verdict: verdict === undefined ? null : redactValue(verdict),
  }
}

/**
 * Execute one lane command and interpret its result. Missing command/platform/
 * artifact => BLOCKED; malformed or mismatched JSON => FAIL; no JSON falls back
 * to exit code + markers.
 */
export async function laneReport(root, lane, manifest, identity, options = {}) {
  const reasons = []
  let status = 'NOT_RUN'
  let result
  if (!Array.isArray(lane.targets)) throw new Error(`lane ${lane.id} requires targets`)
  const targetId = lane.targets.find(id => typeof id === 'string' && id.startsWith('CT-'))
  if (targetId === undefined) throw new Error(`lane ${lane.id} requires an exact CT target`)
  const target = readTargets(root, options.profile === undefined ? {} : { profile: options.profile })
    .find(item => item.id === targetId)
  if (target === undefined) throw new Error(`lane ${lane.id} names unknown target ${targetId}`)
  const platform = options.platform ?? process.platform
  if (lane.platform !== target.platform || lane.host !== target.host) {
    status = 'BLOCKED'
    reasons.push(`lane platform/host ${lane.platform}/${lane.host} differs from target ${target.platform}/${target.host}`)
  } else if (platform !== lane.platform) {
    status = 'BLOCKED'
    reasons.push(`target platform ${lane.platform} is not this runner platform ${platform}`)
  } else if (lane.requiresArtifact !== false && manifest === undefined) {
    status = 'BLOCKED'
    reasons.push('dual artifact manifest is missing; run node scripts/build-artifacts.mjs')
  } else if (!Array.isArray(lane.command) || lane.command.length === 0 || lane.command.some(part => typeof part !== 'string' || part.trim() === '')) {
    status = 'BLOCKED'
    reasons.push(typeof lane.blockedReason === 'string' && lane.blockedReason.length > 0 ? lane.blockedReason : 'lane has no executable command')
  } else {
    const [command, ...args] = resolveCommand(lane.command, root, identity.testedCommit)
    if (existsSync(command) || command === process.execPath || lane.allowPathCommand === true) {
      const policy = resolveResourcePolicy(lane.env ?? {})
      const maxBytes = Math.min(policy.maxLogBytes, 16 * 1024 * 1024)
      const childEnv = {
        ...process.env,
        ...(options.profile === undefined ? {} : { DSH_CERT_MATRIX_PROFILE: options.profile }),
        ...(lane.env ?? {}),
      }
      const captured = await runBounded(command, args, {
        cwd: root,
        env: childEnv,
        maxBytes,
        timeoutMs: options.timeoutMs ?? policy.timeoutMs,
      })
      const output = `${captured.stdout}\n${captured.stderr}`
      const markerResults = (lane.markers ?? []).map(marker => ({ marker, matched: output.includes(marker) }))
      const expectedExit = lane.expectedExit ?? 0
      const extracted = extractLastJsonObject(captured.stdout)
      let payload
      let records = []
      let certified = false
      let coverage = { certification: false, certified: 0, targets: 0, verdict: null }
      let recordRunId
      if (extracted.found) {
        payload = extracted.value
        const validStatuses = new Set(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'UNVERIFIED'])
        if (typeof payload.targetId !== 'string' || payload.targetId !== targetId) {
          status = 'FAIL'
          reasons.push(`lane JSON targetId mismatch: expected ${targetId}, got ${JSON.stringify(payload.targetId)}`)
        } else if (!validStatuses.has(payload.status)) {
          status = 'FAIL'
          reasons.push(`lane JSON status is invalid: ${JSON.stringify(payload.status)}`)
        } else {
          coverage = summarizePayloadCoverage(payload, targetId)
          records = Array.isArray(payload.records) ? redactValue(payload.records.slice(0, 100)) : []
          certified = payload.certified === true
          recordRunId = coverage.verdict?.recordRunId ?? records[0]?.runId
          const payloadReasons = Array.isArray(payload.reasons)
            ? payload.reasons.filter(item => typeof item === 'string').map(item => redactText(item)).slice(0, 30)
            : []
          if (captured.code !== expectedExit) {
            status = 'FAIL'
            reasons.push(`lane command exited ${captured.code}${captured.timedOut ? ' (timeout)' : ''}${captured.overflow ? ' (output overflow)' : ''} while reporting ${payload.status}`)
            if (payloadReasons.length > 0) reasons.push(...payloadReasons)
          } else if (markerResults.some(item => !item.matched)) {
            status = 'FAIL'
            reasons.push(`lane markers failed: ${markerResults.map(item => `${item.marker}=${item.matched}`).join(', ')}`)
          } else {
            status = payload.status
            if (payloadReasons.length > 0) reasons.push(...payloadReasons)
            else reasons.push(`exit ${captured.code}; json status ${payload.status}`)
          }
        }
      } else if (extracted.malformed) {
        status = 'FAIL'
        reasons.push('malformed lane JSON output')
      } else {
        const passed = captured.code === expectedExit && markerResults.every(item => item.matched)
        status = passed ? 'PASS' : 'FAIL'
        reasons.push(`exit ${captured.code}${captured.timedOut ? ' (timeout)' : ''}${captured.overflow ? ' (output overflow)' : ''}; markers ${markerResults.map(item => `${item.marker}=${item.matched}`).join(', ') || 'none'}`)
      }
      if (captured.overflow) reasons.push('lane output exceeded the bounded capture limit')
      result = {
        captured,
        payload,
        markerResults,
        records,
        certified,
        coverage,
        ...(recordRunId === undefined ? {} : { recordRunId }),
      }
    } else {
      status = 'BLOCKED'
      reasons.push(`lane command is unavailable: ${command}`)
    }
  }
  return { target, targetId, laneId: lane.id, status, reasons: [...new Set(reasons)], result }
}

// One command budget per installed name, sequentially sharing the append-only
// registry. The first command alone cannot certify a two-name target.
export async function runArtifactLanes(lane, execute) {
  const parts = []
  for (const name of CERTIFICATION_ARTIFACTS) {
    const part = await execute({ ...lane, command: [...lane.command, '--artifact', name] })
    parts.push({ name, part })
  }
  const last = parts.at(-1).part
  const records = parts.flatMap(({ part }) => part.result?.records ?? [])
  const failed = parts.some(({ part }) => part.status === 'FAIL')
  const complete = parts.every(({ name, part }) => {
    const executions = part.result?.payload?.executions
    return ['BLOCKED', 'PASS'].includes(part.status) && Array.isArray(executions) && executions.length > 0
      && executions.every(e => e.artifactName === name && e.status === 'pass' && e.sealed === true
        && part.result.records.some(r => r.runId === e.runId && r.artifactName === name && r.status === 'PASS'))
  })
  const certified = complete && last.status === 'PASS' && last.result?.certified === true
    && last.result?.coverage?.verdict?.certified === true
  return {
    targetId: last.targetId, laneId: lane.id,
    status: failed ? 'FAIL' : certified ? 'PASS' : 'BLOCKED',
    reasons: certified ? [] : parts.flatMap(({ name, part }) => part.reasons.map(reason => name + ': ' + reason)),
    result: {
      records, certified, coverage: last.result?.coverage, recordRunId: last.result?.recordRunId,
      commands: parts.map(({ name, part }) => ({
        name, status: part.status, seconds: part.result?.captured?.seconds,
        stdoutSha256: part.result?.captured?.stdoutSha256, stderrSha256: part.result?.captured?.stderrSha256,
      })),
    },
  }
}

function resultForReport(laneResult) {
  const result = laneResult.result
  return {
    lane: laneResult.laneId,
    targetId: laneResult.targetId,
    status: laneResult.status,
    reasons: laneResult.reasons,
    ...(result?.commands ? { commands: result.commands } : {}),
    seconds: result?.captured?.seconds,
    stdoutSha256: result?.captured?.stdoutSha256,
    stderrSha256: result?.captured?.stderrSha256,
    records: result?.records ?? [],
    recordRunIds: (result?.records ?? []).map(record => record?.runId).filter(value => typeof value === 'string'),
    ...(result?.recordRunId === undefined ? {} : { recordRunId: result.recordRunId }),
    certified: result?.certified === true,
    coverage: result?.coverage ?? { certification: false, certified: 0, targets: 0, verdict: null },
  }
}

function safeCoverage(root, commit, profile) {
  try {
    return {
      coverage: checkCertificationRegistry(root, {
        commit,
        ...(profile === undefined ? {} : { profile }),
      }),
    }
  } catch (error) {
    return { coverage: undefined, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const options = parseArgs(args)
  let profile
  try {
    profile = resolveCertificationProfile(root, options.profile === undefined ? {} : { profile: options.profile })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (options.json) {
      console.log(JSON.stringify({
        schema: 1,
        lane: options.lane,
        status: 'FAIL',
        certification: false,
        certified: 0,
        certifiedTargets: 0,
        targets: 0,
        results: [],
        errors: [message],
      }, null, 2))
    } else console.error(`[certification] ${message}`)
    return 1
  }
  const expectedTargets = profile.expectedTargets
  const selectedProfile = profile.source === 'file' ? profile.id : undefined
  const identity = gitIdentity(root, options.commit)
  const targets = readTargets(root, selectedProfile === undefined ? {} : { profile: selectedProfile })
  let manifest
  try { manifest = readDualArtifactManifest(root) } catch { manifest = undefined }

  if (options.lane === 'artifact') {
    const artifact = runArtifactChecks(root)
    const capability = runCapabilityCheck(root, selectedProfile === undefined ? {} : { env: { DSH_CERT_MATRIX_PROFILE: selectedProfile } })
    const coverage = checkCertificationRegistry(root, {
      commit: options.commit,
      ...(selectedProfile === undefined ? {} : { profile: selectedProfile }),
    })
    const artifactFailed = artifact.checks.some(check => check.result === 'fail')
    const report = {
      schema: 1,
      lane: 'artifact',
      testedCommit: identity.testedCommit,
      testedTree: identity.testedTree,
      dirty: identity.dirty,
      artifacts: manifest?.artifacts.map(item => ({
        name: item.name, version: item.version, tarballSha256: item.tarballSha256, bytes: item.bytes,
      })) ?? [],
      artifactChecks: artifact.checks,
      commands: artifact.commands.map(command => ({
        command: command.command, code: command.code, seconds: command.seconds,
        stdoutSha256: command.stdoutSha256, stderrSha256: command.stderrSha256,
      })),
      capability: {
        available: capability.available,
        code: capability.result.code,
        stdoutSha256: capability.result.stdoutSha256,
        stderrSha256: capability.result.stderrSha256,
        stdoutTail: capability.result.stdoutTail.slice(-2000),
        stderrTail: capability.result.stderrTail.slice(-2000),
      },
      coverage,
      profile: coverage.profile ?? profileMetadata(profile),
      certification: coverage.certification,
      certified: coverage.certified,
      status: artifactFailed ? 'FAIL' : 'NOT_RUN',
      targets: expectedTargets,
      generatedAt: new Date().toISOString(),
    }
    const path = join(root, options.lane === 'artifact' ? `${CERTIFICATION_ROOT}/report.json` : options.report)
    mkdirSync(join(root, CERTIFICATION_ROOT), { recursive: true })
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`)
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`[certification] commit ${identity.testedCommit.slice(0, 12)} artifacts=${report.artifacts.length} artifactChecks=${artifact.checks.map(check => `${check.id}:${check.result}`).join(',')}`)
      console.log(`[certification] capabilityCode=${capability.result.code} certified=${coverage.certified}/${coverage.targets} certification=${coverage.certification}`)
      for (const check of artifact.checks) if (check.result !== 'pass') console.error(`[certification] ${check.id}: ${check.result} (${check.actual})`)
    }
    return artifactFailed ? 1 : 0
  }

  if (options.lane === 'status') {
    const coverage = checkCertificationRegistry(root, {
      commit: options.commit,
      ...(selectedProfile === undefined ? {} : { profile: selectedProfile }),
    })
    const report = {
      schema: 1,
      lane: 'status',
      ...coverage,
      certification: coverage.certification,
      certified: coverage.certified,
      targets: coverage.targets,
      generatedAt: new Date().toISOString(),
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else console.log(`[certification] commit ${report.testedCommit.slice(0, 12)} certified=${report.certified}/${report.targets} records=${report.records} distributions=${JSON.stringify(report.distributions)}`)
    return options.requireCertified && !coverage.certification ? 1 : 0
  }

  // --lane lanes
  const lanesPath = join(root, LANES_FILE)
  const errors = []
  let lanesDocument
  if (!existsSync(lanesPath)) errors.push(`lanes file is missing: ${LANES_FILE}`)
  else {
    try {
      lanesDocument = JSON.parse(readFileSync(lanesPath, 'utf8'))
    } catch (error) {
      errors.push(`lanes.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  let lanes = []
  if (lanesDocument !== undefined) {
    try {
      const fullTargets = readAllCertificationTargets(root)
      const validation = validateLanes(lanesDocument, fullTargets)
      errors.push(...validation.errors)
      lanes = validation.lanes
    } catch (error) {
      errors.push(`lanes validation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const profileTargetIds = new Set(profile.targetIds)
  if (errors.length === 0) {
    lanes = lanes.filter(lane => Array.isArray(lane.targets) && profileTargetIds.has(lane.targets[0]))
    if (lanes.length !== expectedTargets) {
      errors.push(`profile ${profile.id} must select exactly ${expectedTargets} lanes, got ${lanes.length}`)
    }
  }
  const results = []
  if (errors.length === 0) {
    for (const lane of lanes) {
      try {
        const target = targets.find(item => item.id === lane.targets[0])
        if (options.branchPlan && refactorLane() && target && target.host !== 'tui' && target.dshVersion !== 'dsh-' + REFACTOR_DSH) {
          results.push({ targetId: target.id, laneId: lane.id, status: 'NOT_RUN', reasons: ['Outside refactor DSH baseline'] })
          continue
        }
        if (options.branchPlan && refactorLane() && target && target.host !== 'cli') {
          results.push({
            targetId: target.id,
            laneId: lane.id,
            status: 'NOT_RUN',
            reasons: ['Covered by the native certification matrix in this shard'],
          })
          continue
        }
        const selected = options.branchPlan && process.env.S66_RC5 && target?.dshVersion === 'dsh-' + REFACTOR_DSH
          ? { ...lane, env: { ...lane.env, DSH_CERT_DSH_CLI: process.env.S66_RC5 } }
          : lane
        const execute = command => laneReport(root, command, manifest, identity, selectedProfile === undefined ? {} : { profile: selectedProfile })
        if (options.branchPlan && process.platform === 'win32' && target?.id === 'CT-cli-win32-rc5') {
          if (options.windowsGuest) {
            const { withCertificationGuest } = await import('./ci/s65/live.mjs')
            results.push(await withCertificationGuest(guest => runArtifactLanes({
              ...selected, env: { ...selected.env, S66_WINDOWS_GUEST: JSON.stringify(guest) },
            }, execute)))
          } else results.push(await runArtifactLanes(selected, execute))
        } else results.push(await execute(selected))
      } catch (error) {
        results.push({
          targetId: Array.isArray(lane.targets) ? lane.targets[0] : lane.id,
          laneId: lane.id,
          status: 'FAIL',
          reasons: [`lane execution failed: ${error instanceof Error ? error.message : String(error)}`],
        })
      }
    }
  }
  const reported = results.map(resultForReport)
  const coverageResult = safeCoverage(root, options.commit, selectedProfile)
  const coverage = coverageResult.coverage
  if (coverageResult.error !== undefined) errors.push(`coverage recomputation failed: ${coverageResult.error}`)
  const anyFail = reported.some(result => result.status === 'FAIL') || coverageResult.error !== undefined
  const allPass = reported.length === expectedTargets && reported.length > 0 && reported.every(result => result.status === 'PASS')
  const certification = coverage?.certification === true && coverage?.targets === expectedTargets && !anyFail
  const overallStatus = anyFail ? 'FAIL' : (allPass && certification ? 'PASS' : 'NOT_RUN')
  const report = {
    schema: 1,
    lane: 'lanes',
    testedCommit: identity.testedCommit,
    testedTree: identity.testedTree,
    dirty: identity.dirty,
    results: reported,
    coverage: coverage ?? null,
    profile: coverage?.profile ?? profileMetadata(profile),
    certification,
    certified: coverage?.certified ?? 0,
    certifiedTargets: coverage?.certified ?? 0,
    targets: coverage?.targets ?? expectedTargets,
    status: overallStatus,
    executed: reported.length,
    ...(errors.length > 0 ? { errors } : {}),
    generatedAt: new Date().toISOString(),
  }
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`[certification] lanes executed=${reported.length} status=${overallStatus} certification=${certification} certified=${report.certified}/${report.targets}`)
    for (const error of errors) console.error(`[certification] ${error}`)
    for (const result of reported) console.log(`  ${result.status} ${result.targetId}: ${result.reasons.join('; ')}`)
  }
  if (anyFail) return 1
  if (options.requireCertified && !certification) return 1
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(`[certification] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
