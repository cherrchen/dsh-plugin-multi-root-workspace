import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { planMatrix } from '../../scripts/ci/plan.mjs'
import { artifactName, platformForImage, verifyFoundationResults, verifyResults } from '../../scripts/ci/gate.mjs'
import { DSH_BASELINE_VERSION, ENTRY_COMMIT, ENTRY_SIGNATURE, FROZEN_COMMIT, REQUIRED_COMMANDS, planPlatformLanes } from '../../scripts/ci/platform-lanes.mjs'
import { atomicWriteJson } from '../../scripts/lib/test-evidence.mjs'

const sha = 'a'.repeat(40)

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

  it('runs the real platform safety fixtures and keeps certification NOT_RUN', () => {
    const evidencePath = join(tmpdir(), `stage6-safety-${process.pid}.jsonl`)
    try {
      execFileSync(process.execPath, ['scripts/harness/platform-safety.mjs'], {
        env: {
          ...process.env, GITHUB_SHA: sha, DSH_PLATFORM: process.platform,
          DSH_PLATFORM_MODE: 'source-safety-scaffold', DSH_PLATFORM_BACKEND: 'planned-backend',
          CI_PLATFORM_EVIDENCE: evidencePath,
        },
        stdio: 'pipe',
      })
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8').trim())
      assert.equal(evidence.status, 'PASS')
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
        ...process.env, CI_MATRIX: JSON.stringify({ include: plan }), GITHUB_SHA: sha,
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
