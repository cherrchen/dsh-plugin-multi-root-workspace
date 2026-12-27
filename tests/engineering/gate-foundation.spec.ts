import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { planMatrix } from '../../scripts/ci/plan.mjs'
import { artifactName, platformForImage, verifyFoundationResults, verifyResults } from '../../scripts/ci/gate.mjs'
import { DSH_BASELINE_VERSION, ENTRY_COMMIT, ENTRY_SIGNATURE, FROZEN_COMMIT, REQUIRED_COMMANDS, planPlatformLanes, recordRequiredChecks, verifyFoundationEvidence } from '../../scripts/ci/platform-lanes.mjs'
import { verifyPlatformEvidence } from '../../scripts/ci/check-platform-evidence.mjs'
import { atomicWriteJson } from '../../scripts/lib/test-evidence.mjs'

const sha = 'a'.repeat(40)
const develop = {
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop', GITHUB_SHA: sha,
  GITHUB_RUN_ID: '987', GITHUB_RUN_ATTEMPT: '2',
}
const workflow = { ciRunId: '987', ciAttempt: 2 }

function versionFixtures() {
  const plan = [{ os: 'ubuntu-latest', group: 1, node: '24.22.3', versions: ['1.0.0'] }]
  const artifact = artifactName(plan[0]!)
  const identity = { runId: `${sha}-ubuntu-latest-group-1`, group: '1', scope: 'group', platform: 'linux', version: '1.0.0' }
  return {
    plan, artifact, identity,
    records: [{ artifact, record: { ...plan[0], version: '1.0.0', sha, platform: 'linux', status: 'success' } }],
    reports: [{ artifact, version: '1.0.0', report: { schemaVersion: 1, identity, complete: true, cases: [{ file: 'tests/example.spec.ts', name: 'works', state: 'passed' }] } }],
  }
}

function foundationFixtures() {
  const evidence = {
    schemaVersion: 1, complete: true, sha, platform: process.platform,
    commands: Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, { status: 'success', sha, platform: process.platform }])),
  }
  const results = REQUIRED_COMMANDS.map(command => ({ command, status: 'success', sha, platform: process.platform }))
  return { evidence, results }
}

describe('same-commit CI gate fixtures', () => {
  it('keeps every product release lane and requires all existing results', () => {
    const plan = planMatrix(true)
    const records = plan.flatMap(entry => entry.versions.map(version => ({
      artifact: artifactName(entry), record: { ...entry, version, sha, platform: platformForImage(entry.os), status: 'success' },
    })))
    const reports = plan.flatMap(entry => entry.versions.map(version => ({
      artifact: artifactName(entry), version,
      report: {
        schemaVersion: 1, complete: true,
        identity: { runId: `${sha}-${entry.os}-group-${entry.group}`, group: String(entry.group), scope: 'group', platform: platformForImage(entry.os), version },
        cases: [{ file: 'tests/example.spec.ts', name: 'works', state: 'passed' }],
      },
    })))
    assert.equal(verifyResults(plan, sha, records, reports), records.length)
    assert.throws(() => verifyResults(plan, sha, records.slice(1), reports.slice(1)), /Missing result/u)
    assert.throws(() => verifyResults(plan, sha, [...records, records[0]], reports), /duplicate result/u)
    assert.throws(() => verifyResults(plan, 'b'.repeat(40), records, reports), /mismatched result/u)
    assert.throws(() => verifyResults(plan, sha, records), /Missing report/u)
    assert.throws(() => verifyResults(plan, sha, records, reports.map((item, index) => index ? item : {
      ...item, report: { ...item.report, complete: false },
    })), /Invalid report/u)
  })

  it('rejects missing, duplicate, failed and mismatched foundation command evidence', () => {
    const { evidence, results } = foundationFixtures()
    assert.equal(verifyFoundationResults(sha, results, [evidence]), REQUIRED_COMMANDS.length)
    assert.throws(() => verifyFoundationResults(sha, results.slice(1), [evidence]), /Missing required command result/u)
    assert.throws(() => verifyFoundationResults(sha, [...results, results[0]], [evidence]), /Duplicate foundation command/u)
    assert.throws(() => verifyFoundationResults(sha, results.map(item => item.command === 'coverage:check' ? { ...item, status: 'failed' } : item), [evidence]), /Unsuccessful or mismatched/u)
    assert.throws(() => verifyFoundationResults('b'.repeat(40), results, [evidence]), /Mismatched foundation evidence SHA/u)
    assert.throws(() => verifyFoundationResults(sha, results, [{ ...evidence, commands: {} }]), /Missing required command result/u)
    assert.throws(() => verifyFoundationResults(sha, results, [{ ...evidence, commands: { ...evidence.commands, extra: { status: 'success', sha, platform: process.platform } } }]), /Unexpected foundation command/u)
    assert.throws(() => verifyFoundationResults(sha, results, [{ ...evidence, commands: { ...evidence.commands, 'coverage:check': { status: 'success', sha, platform: 'other' } } }]), /Mismatched command evidence/u)
  })

  it('binds every develop result and Vitest report to the exact run, attempt and image', () => {
    const { plan, records, reports } = versionFixtures()
    const record = records[0]!.record
    const identity = reports[0]!.report.identity
    const runId = identity.runId + '-987-2'
    Object.assign(record, workflow, { runner: 'ubuntu-latest' })
    identity.runId = runId
    const check = (env = develop) => verifyResults(plan, sha, records, reports, env)
    assert.equal(check(), 1)
    for (const change of [{ ciRunId: '988' }, { ciAttempt: 1 }, { ciAttempt: '2' }, { runner: 'ubuntu-22.04' }]) {
      Object.assign(record, change)
      assert.throws(() => check(), /mismatched result/u)
      Object.assign(record, workflow, { runner: 'ubuntu-latest' })
    }
    for (const suffix of ['', '-987-1', '-986-2']) {
      identity.runId = sha + '-ubuntu-latest-group-1' + suffix
      assert.throws(() => check(), /Mismatched report identity/u)
    }
    identity.runId = runId
    for (const invalid of ['', '0', '01', '1.1', '-1', '9007199254740992']) {
      assert.throws(() => check({ ...develop, GITHUB_RUN_ATTEMPT: invalid }), /Invalid develop workflow/u)
      assert.throws(() => check({ ...develop, GITHUB_RUN_ID: invalid }), /Invalid develop workflow/u)
    }
    assert.throws(() => check({ ...develop, GITHUB_SHA: 'e'.repeat(40) }), /Invalid develop workflow/u)
  })

  it('pins the foundation file and every observed command to the same develop attempt', () => {
    const directory = mkdtempSync(join(tmpdir(), 'foundation-attempt-'))
    try {
      const path = join(directory, 'foundation.jsonl')
      const checks = Object.fromEntries(REQUIRED_COMMANDS.map(command => ['CHECK_' + command.replaceAll(':', '_').toUpperCase(), 'success']))
      recordRequiredChecks(path, { ...develop, ...checks })
      const evidence = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(verifyFoundationEvidence(evidence, sha, develop), REQUIRED_COMMANDS.length)
      const pr = { ...develop, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop' }
      assert.equal(verifyFoundationEvidence(evidence, sha, pr), REQUIRED_COMMANDS.length)
      assert.throws(() => verifyFoundationEvidence({ ...evidence, ciAttempt: 1 }, sha, develop), /foundation workflow/u)
      for (const change of [{ ciRunId: '986' }, { ciAttempt: 1 }, { runner: 'ubuntu-22.04' }]) {
        const copy = structuredClone(evidence)
        Object.assign(copy.commands['acceptance:check'], change)
        assert.throws(() => verifyFoundationEvidence(copy, sha, develop), /command evidence identity/u)
      }
      assert.throws(() => verifyFoundationEvidence(foundationFixtures().evidence, sha, develop), /foundation workflow/u)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('rejects a different attempt or Windows label inside a platform artifact', () => {
    const directory = mkdtempSync(join(tmpdir(), 'platform-attempt-'))
    try {
      const path = (id: string) => join(directory, 'ci-platform-' + id, 'platform-safety.jsonl')
      const lanes = planPlatformLanes(develop)
      for (const lane of lanes) {
        atomicWriteJson(path(lane.id), {
          schemaVersion: 1, complete: true, status: 'PASS', certification: 'NOT_RUN',
          ...workflow, runner: lane.os, sha, platform: lane.platform, mode: lane.mode,
          backend: lane.plannedBackend, plannedBackend: lane.plannedBackend,
          entry: ENTRY_COMMIT, entrySignature: ENTRY_SIGNATURE, frozenCommit: FROZEN_COMMIT,
          checks: ['normal-child', 'timeout-cleanup', 'crash-point', 'refusal-probe'],
        })
      }
      assert.equal(verifyPlatformEvidence(directory, sha, develop), 3)
      const win = path(lanes.find(lane => lane.platform === 'win32')!.id)
      const record = JSON.parse(readFileSync(win, 'utf8'))
      assert.equal(record.runner, 'windows-2025')
      for (const change of [{ ciRunId: '986' }, { ciAttempt: 1 }, { runner: 'windows-latest' }, { ciAttempt: undefined }]) {
        atomicWriteJson(win, { ...record, ...change })
        assert.throws(() => verifyPlatformEvidence(directory, sha, develop), /platform workflow/u)
      }
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('runs the real platform safety fixtures and keeps certification NOT_RUN', () => {
    const evidencePath = join(tmpdir(), `stage6-safety-${process.pid}.jsonl`)
    try {
      execFileSync(process.execPath, ['scripts/harness/platform-safety.mjs'], {
        env: {
          ...process.env, ...develop, DSH_PLATFORM: process.platform,
          CI_PLATFORM_RUNNER: planPlatformLanes(develop).find(lane => lane.platform === process.platform)!.os,
          DSH_PLATFORM_MODE: 'source-safety-scaffold', DSH_PLATFORM_BACKEND: 'planned-backend',
          CI_PLATFORM_EVIDENCE: evidencePath,
        },
        stdio: 'pipe',
      })
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8').trim())
      assert.equal(evidence.status, 'PASS')
      assert.equal(evidence.ciRunId, workflow.ciRunId)
      assert.equal(evidence.ciAttempt, workflow.ciAttempt)
      assert.equal(evidence.runner, planPlatformLanes(develop).find(lane => lane.platform === process.platform)!.os)
      assert.equal(evidence.certification, 'NOT_RUN')
      assert.deepEqual(evidence.checks, ['normal-child', 'timeout-cleanup', 'crash-point', 'refusal-probe'])
    } finally {
      rmSync(evidencePath, { force: true })
    }
  })

  it('defines only exact pinned NOT_RUN platform safety lanes', () => {
    const lanes = planPlatformLanes()
    assert.equal(DSH_BASELINE_VERSION, '0.2.2-rc.5')
    assert.equal(ENTRY_COMMIT, 'd7f94f2740ce29b075cd5be1dcaafa8759240038')
    assert.equal(ENTRY_SIGNATURE, 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e')
    assert.equal(FROZEN_COMMIT, 'b8b6cc95108d5e6431540e040065c4886e457d2d')
    assert.deepEqual(lanes.map(lane => lane.id), [
      'darwin-source-safety-scaffold-posix-process-group',
      'linux-source-safety-scaffold-posix-process-group',
      'win32-source-safety-scaffold-windows-job-object',
    ])
    for (const lane of lanes) assert.equal(lane.mode, 'source-safety-scaffold')
    for (const lane of lanes) {
      assert.equal(lane.version, DSH_BASELINE_VERSION)
      assert.equal(lane.status, 'NOT_RUN')
      assert.equal(lane.required, true)
      assert.equal(lane.certification, false)
    }
  })

  it('CLI gate rejects missing or mismatched foundation evidence', () => {
    const root = mkdtempSync(join(tmpdir(), 'stage6-gate-'))
    try {
      const { plan, artifact, records, reports } = versionFixtures()
      const lane = join(root, artifact, 'ubuntu-latest', 'group-1', '1.0.0')
      mkdirSync(lane, { recursive: true })
      atomicWriteJson(join(lane, 'result.json'), records[0]!.record)
      atomicWriteJson(join(lane, 'vitest-cases.json'), reports[0]!.report)
      const { evidence } = foundationFixtures()
      const evidencePath = join(tmpdir(), `stage6-foundation-${process.pid}.json`)
      writeFileSync(evidencePath, JSON.stringify(evidence))
      const env = {
        ...process.env, GITHUB_EVENT_NAME: '', CI_MATRIX: JSON.stringify({ include: plan }), GITHUB_SHA: sha,
        PLAN_RESULT: 'success', VERIFY_RESULT: 'success', NODE26_RESULT: 'success', PLATFORM_RESULT: 'success',
        CI_FOUNDATION_EVIDENCE: evidencePath,
      }
      execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })
      writeFileSync(evidencePath, JSON.stringify({ ...evidence, sha: 'b'.repeat(40) }))
      assert.throws(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' }), /Mismatched foundation evidence SHA/u)
      writeFileSync(evidencePath, JSON.stringify({ ...evidence, commands: {} }))
      assert.throws(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' }), /Missing required command result/u)
      assert.ok(readFileSync(evidencePath, 'utf8').includes('complete'))
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(join(tmpdir(), `stage6-foundation-${process.pid}.json`), { force: true })
    }
  })
})
