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
  CERTIFICATION_ROOT,
  REPO_ROOT,
  captureCommand,
  checkCertificationRegistry,
  gitIdentity,
  readDualArtifactManifest,
  readTargets,
  runArtifactChecks,
  runCapabilityCheck,
} from './lib/certification.mjs'

const LANES_FILE = 'scripts/certification/lanes.json'

function parseArgs(args) {
  const options = { lane: 'artifact', json: false, requireCertified: false, commit: 'HEAD', report: `${CERTIFICATION_ROOT}/report.json` }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') options.json = true
    else if (arg === '--require-certified') options.requireCertified = true
    else if (arg === '--lane') options.lane = args[++index]
    else if (arg === '--commit') options.commit = args[++index]
    else if (arg === '--report') options.report = args[++index]
    else if (arg === '--help') {
      console.log('usage: node scripts/run-certification.mjs [--lane artifact|status|lanes] [--json] [--commit <rev>] [--require-certified]')
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function laneReport(root, lane, manifest, identity) {
  const reasons = []
  let status = 'NOT_RUN'
  let result
  if (!Array.isArray(lane.targets)) throw new Error(`lane ${lane.id} requires targets`)
  const targetId = lane.targets.find(id => id.startsWith('CT-'))
  if (targetId === undefined) throw new Error(`lane ${lane.id} requires an exact CT target`)
  const target = readTargets(root).find(item => item.id === targetId)
  if (target === undefined) throw new Error(`lane ${lane.id} names unknown target ${targetId}`)
  if (lane.platform !== target.platform || lane.host !== target.host) {
    status = 'BLOCKED'
    reasons.push(`lane platform/host ${lane.platform}/${lane.host} differs from target ${target.platform}/${target.host}`)
  } else if (process.platform !== lane.platform) {
    status = 'BLOCKED'
    reasons.push(`target platform ${lane.platform} is not this runner platform ${process.platform}`)
  } else if (lane.requiresArtifact !== false && manifest === undefined) {
    status = 'BLOCKED'
    reasons.push('dual artifact manifest is missing; run node scripts/build-artifacts.mjs')
  } else if (!Array.isArray(lane.command) || lane.command.length === 0) {
    status = 'BLOCKED'
    reasons.push(typeof lane.blockedReason === 'string' && lane.blockedReason.length > 0 ? lane.blockedReason : 'lane has no executable command')
  } else {
    const [command, ...args] = lane.command.map(part => part.replaceAll('{root}', root).replaceAll('{commit}', identity.testedCommit))
    if (existsSync(command) || command === process.execPath || lane.allowPathCommand === true) {
      const captured = captureCommand(command, args, { cwd: root, env: lane.env ?? {} })
      const output = `${captured.stdoutTail}\n${captured.stderrTail}`
      const markerResults = (lane.markers ?? []).map(marker => ({ marker, matched: output.includes(marker) }))
      const passed = captured.code === (lane.expectedExit ?? 0) && markerResults.every(item => item.matched)
      status = passed ? 'PASS' : 'FAIL'
      reasons.push(`exit ${captured.code}; markers ${markerResults.map(item => `${item.marker}=${item.matched}`).join(', ') || 'none'}`)
      result = { captured, markerResults }
    } else {
      status = 'BLOCKED'
      reasons.push(`lane command is unavailable: ${command}`)
    }
  }
  return { target, targetId, status, reasons, result }
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const options = parseArgs(args)
  const identity = gitIdentity(root, options.commit)
  const targets = readTargets(root)
  const manifest = readDualArtifactManifest(root)
  let report
  if (options.lane === 'artifact') {
    const artifact = runArtifactChecks(root)
    const capability = runCapabilityCheck(root)
    const coverage = checkCertificationRegistry(root, { commit: options.commit })
    report = {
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
      certification: coverage.certification,
      status: artifact.checks.some(check => check.result === 'fail') ? 'FAIL' : 'NOT_RUN',
      targets: targets.length,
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
    return artifact.checks.some(check => check.result === 'fail') ? 1 : 0
  }
  if (options.lane === 'status') {
    const coverage = checkCertificationRegistry(root, { commit: options.commit })
    report = { schema: 1, lane: 'status', ...coverage, generatedAt: new Date().toISOString() }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else console.log(`[certification] commit ${report.testedCommit.slice(0, 12)} certified=${report.certified}/${report.targets} records=${report.records} distributions=${JSON.stringify(report.distributions)}`)
    return options.requireCertified && !coverage.certification ? 1 : 0
  }
  if (options.lane === 'lanes') {
    const lanesPath = join(root, LANES_FILE)
    const lanes = existsSync(lanesPath) ? JSON.parse(readFileSync(lanesPath, 'utf8'))?.lanes ?? [] : []
    const results = lanes.map(lane => laneReport(root, lane, manifest, identity))
    report = {
      schema: 1,
      lane: 'lanes',
      testedCommit: identity.testedCommit,
      testedTree: identity.testedTree,
      results: results.map(result => ({
        lane: result.targetId,
        targetId: result.targetId,
        status: result.status,
        reasons: result.reasons,
        seconds: result.result?.captured.seconds,
        stdoutSha256: result.result?.captured.stdoutSha256,
        stderrSha256: result.result?.captured.stderrSha256,
      })),
      certification: false,
      status: results.length > 0 && results.every(result => result.status === 'PASS') ? 'PASS' : 'NOT_RUN',
      executed: results.length,
      generatedAt: new Date().toISOString(),
    }
    if (options.json) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`[certification] lanes executed=${results.length} status=${report.status} certification=false`)
      for (const result of results) console.log(`  ${result.status} ${result.targetId}: ${result.reasons.join('; ')}`)
    }
    return results.some(result => result.status === 'FAIL') ? 1 : 0
  }
  throw new Error(`unknown lane: ${options.lane}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`[certification] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
