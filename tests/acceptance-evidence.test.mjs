import { execFileSync, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { artifactKey } from '../scripts/lib/artifact-store.mjs'
import { MANDATORY_CAPABILITIES } from '../scripts/lib/capability-catalog.mjs'
import { TUI_ADAPTATION_BASELINE, TUI_NPM_INTEGRITY_SHA512 } from '../scripts/lib/tui-provenance.mjs'
import { buildCertificationRequirements } from '../scripts/lib/certification-requirements.mjs'
import { CERTIFICATION_ARTIFACTS, normalizeDualManifest } from '../scripts/lib/certification.mjs'
import { checkEvidence, evidenceIndexWriter, historyDigest, indexRuns, MAX_EVIDENCE_BYTES, MAX_INDEX_BYTES, readEvidenceRegistry, recordEvidence, sha256, summarizeEvidenceFrom, verifiedProductHistory } from '../scripts/lib/acceptance-evidence.mjs'

const caseId = 'ACC-GOV-001'
const spec = 'ACC-GOV-001: 冻结分母与登记完整性'
const makeRoot = () => mkdtempSync(join(tmpdir(), 'dsh-evidence-'))
const git = (root, ...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim()
const commitOf = (root, rev = 'HEAD') => git(root, 'rev-parse', rev)
const treeOf = (root, rev = 'HEAD') => git(root, 'rev-parse', rev + '^{tree}')
const rootWith = (t, { noCt = false, matrix = false, tui = false, capabilities = [], level = 'integration', implementationStage = 'ci', versions = ['support-matrix'], requirements = [] } = {}) => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of [
    ...['dsh-version', 'auto-review-contract'].map(name => ['src/compat/' + name + '.ts', readFileSync('src/compat/' + name + '.ts')]),
    ['scripts/acceptance/model.json', JSON.stringify({ axes: { modes: ['native', 'enhanced'], hosts: ['web', 'desktop', 'tui', 'cli'], platforms: ['darwin', 'linux', 'win32'], versions: ['support-matrix', 'dsh-0.2.2-rc.5', 'tui-0.20.2'], artifacts: ['dsh', 'dsh-electron', 'tui-npm'], backends: ['seatbelt', 'bwrap', 'sqlite-wal', 'openssh'], architectures: ['plugin-host-seams'] }, shards: { '5F-A': { caseFile: 'case.json' } } })],
    ['scripts/acceptance/certification.json', JSON.stringify({ schema: 1, targets: [
      { id: 'CT-web-darwin-rc5', host: 'web', platform: 'darwin', dshVersion: matrix ? 'support-matrix' : 'dsh-0.2.2-rc.5', artifact: 'dsh', modes: ['native', 'enhanced'], backends: ['seatbelt', 'sqlite-wal', 'openssh'] },
      { id: 'CT-desktop-darwin-rc5', host: 'desktop', platform: 'darwin', dshVersion: 'dsh-0.2.2-rc.5', artifact: 'dsh-electron', modes: ['native', 'enhanced'], backends: ['seatbelt', 'sqlite-wal', 'openssh'] },
      { id: 'CT-tui-darwin-0202', host: 'tui', platform: 'darwin', dshVersion: 'tui-0.20.2', artifact: 'tui-npm', modes: ['native', 'enhanced'], backends: ['seatbelt', 'sqlite-wal', 'openssh'] },
    ] })],
    ['scripts/acceptance/cases/case.json', JSON.stringify([{ id: caseId, title: '冻结分母与登记完整性', targets: noCt ? undefined : [tui ? 'CT-tui-darwin-0202' : 'CT-web-darwin-rc5'], evidence: { level, requirements }, capabilities, applicability: { versions, modes: ['native', 'enhanced'], platforms: ['darwin'] }, verification: { implementation_stage: implementationStage, assertions: [{ kind: 'state', expect: 'registry intact' }, { kind: 'deny', expect: 'deny mutation', effect: 'no write' }] } }])],
  ]) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), text) }
  git(root, 'init', '-q')
  git(root, 'add', 'scripts', 'src')
  git(root, 'commit', '--no-gpg-sign', '-qm', 'Fixture specification')
  mkdirSync(join(root, 'tests'), { recursive: true })
  writeFileSync(join(root, 'tests/registry.test.mjs'), "test('registry fixture', () => {})\n")
  git(root, 'add', 'tests')
  git(root, 'commit', '--no-gpg-sign', '-qm', 'Fixture tested commit')
  return root
}
const input = (root, changes = {}) => {
  const runId = changes.runId ?? randomUUID()
  const assertionObjects = [
    { expected: 'registry intact', actual: 'intact', result: 'pass' },
    { expected: 'deny mutation', actual: 'denied', result: 'pass' },
  ]
  const testedCommit = commitOf(root)
  const testedTree = treeOf(root)
  const identity = {
    runId, caseId, testedCommit, specCommit: testedCommit, stage: 'ci', verificationClass: 'execution-runtime',
    targetId: 'CT-web-darwin-rc5', entry: 'tests/registry.test.mjs',
    runtime: { hostRun: 'run-1', cpuArch: 'arm64', build: 'rc5', artifactSha256: 'd'.repeat(64), variant: 'default', testedTree, artifactSourceCommit: testedCommit, artifactSourceTree: testedTree },
    axes: { modes: ['native'], hosts: ['web'], platforms: ['darwin'], versions: ['dsh-0.2.2-rc.5'], artifacts: ['dsh'], backends: ['seatbelt'], architectures: ['plugin-host-seams'] },
  }
  for (const key of ['axes', 'targetId', 'runtime', 'stage', 'executor', 'verificationClass', 'correctionOf']) if (Object.hasOwn(changes, key)) identity[key] = changes[key]
  if (changes.executor) identity.retryOf = changes.retryOf ?? null
  const lines = [
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'state', expect: 'registry intact', actual: 'intact', result: changes.assertionObjects?.[0].result ?? 'pass', output: 'observed registry intact' },
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'artifact', output: 'independent artifact digest captured' },
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:01Z', kind: 'deny', expect: 'deny mutation', effect: 'no write', zeroSideEffect: true, actual: 'denied', result: 'pass', output: 'write scan: absent' },
  ]
  if (changes.executor && changes.time) for (const event of lines) event.time = changes.time
  const evidencePath = '.engineering/acceptance/runs/' + runId + '.jsonl'
  const envelopePath = '.engineering/acceptance/runs/' + runId + '.json'
  mkdirSync(join(root, evidencePath, '..'), { recursive: true })
  const body = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
  writeFileSync(join(root, evidencePath), body)
  writeFileSync(join(root, envelopePath), JSON.stringify({ schema: 1, ...identity, sha256: createHash('sha256').update(body.trimEnd()).digest('hex') }) + '\n')
  const run = {
    schema: 1, spec, ...identity, retryOf: null, time: '2026-12-14T00:00:00Z',
    assertionObjects,     assertions: assertionObjects.map(row => 'EXPECTED: ' + row.expected + ' => ACTUAL: ' + row.actual), observation: 'External filesystem scan observed no mutation', negativePathAbsence: 'no write', evidencePath, evidenceSha256: createHash('sha256').update(readFileSync(join(root, evidencePath))).digest('hex'), envelopePath, envelopeSha256: createHash('sha256').update(readFileSync(join(root, envelopePath))).digest('hex'), reproduction: 'node --test tests/registry.test.mjs',
    review: { status: 'accepted', reviewer: 'independent-reviewer', time: '2026-12-14T00:01:00Z' }, ...changes,
  }
  return run
}
const record = (root, changes) => recordEvidence({ root, input: input(root, changes) })

test('retry retention keeps the failed run and links the retry', t => {
  const root = rootWith(t)
  const failed = record(root, { review: { status: 'rejected' } })
  const retry = record(root, { retryOf: failed.runId })
  const registry = JSON.parse(readFileSync(join(root, '.engineering/acceptance/index.json'), 'utf8'))
  assert.deepEqual(registry.runs.map(run => run.runId), [failed.runId, retry.runId])
  assert.equal(registry.runs[0].review.status, 'rejected')
  assert.equal(registry.runs[1].retryOf, failed.runId)
})

test('rejects wrong case/spec/commit identity and immutable run ids', t => {
  const root = rootWith(t)
  assert.throws(() => record(root, { caseId: 'ACC-GOV-002' }), /unknown caseId/)
  assert.throws(() => record(root, { spec: 'forged' }), /spec/)
  assert.throws(() => record(root, { testedCommit: 'b'.repeat(40) }), /must name a real commit/)
  const run = record(root)
  assert.throws(() => record(root, { runId: run.runId }), /immutable runId/)
})

test('rejects missing evidence and digest mismatch', t => {
  const root = rootWith(t)
  assert.throws(() => record(root, { evidencePath: '.engineering/acceptance/runs/missing' }), /missing evidence/)
  const run = input(root)
  writeFileSync(join(root, run.evidencePath), 'forged')
  assert.throws(() => recordEvidence({ root, input: run }), /sha256 mismatch/)
})

test('deny assertions require an explicit zero-side-effect observation', async t => {
  const root = rootWith(t)
  const run = input(root)
  const lines = readFileSync(join(root, run.evidencePath), 'utf8').trim().split('\n').map(JSON.parse)
  lines[2].zeroSideEffect = false
  writeFileSync(join(root, run.evidencePath), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  envelope.sha256 = createHash('sha256').update(readFileSync(join(root, run.evidencePath), 'utf8').trimEnd()).digest('hex')
  writeFileSync(join(root, run.envelopePath), JSON.stringify(envelope) + '\n')
  run.evidenceSha256 = createHash('sha256').update(readFileSync(join(root, run.evidencePath))).digest('hex')
  run.envelopeSha256 = createHash('sha256').update(readFileSync(join(root, run.envelopePath))).digest('hex')
  assert.throws(() => recordEvidence({ root, input: run }), /zero-side-effect/)
})

test('retains an independently observed denial side effect as failure only', async t => {
  const root = rootWith(t)
  const run = input(root, { review: { status: 'rejected' }, negativePathAbsence: 'write observed',
    observation: 'The independent file scan found a new file.' })
  const lines = readFileSync(join(root, run.evidencePath), 'utf8').trim().split('\n').map(JSON.parse)
  const actual = 'write observed'
  Object.assign(lines[2], { zeroSideEffect: false, output: 'write scan: present', result: 'fail', actual })
  Object.assign(run.assertionObjects[1], { actual, result: 'fail' })
  run.assertions[1] = 'EXPECTED: deny mutation => ACTUAL: ' + actual
  const hash = value => createHash('sha256').update(value).digest('hex')
  const transcript = lines.map(line => JSON.stringify(line)).join('\n')
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  const body = JSON.stringify({ ...envelope, sha256: hash(transcript) }) + '\n'
  writeFileSync(join(root, run.evidencePath), transcript + '\n')
  writeFileSync(join(root, run.envelopePath), body)
  run.evidenceSha256 = hash(transcript + '\n')
  run.envelopeSha256 = hash(body)
  assert.throws(() => recordEvidence({ root, input: { ...run, review: { status: 'accepted' } } }), /failed assertions/)
  const failed = recordEvidence({ root, input: run })
  const { summary, errors } = checkEvidence({ root })
  assert.deepEqual(errors, [])
  assert.equal(summary.failedAssertions, 1)
  assert.equal(summary.accepted, 0)
  const { assessRun, assertionReport } = await import('../scripts/check-stage6-product.mjs')
  assert.equal(assessRun(failed, { commit: run.testedCommit, tree: run.runtime.testedTree },
    { artifactManifest: { artifacts: [{ name: run.runtime.variant, tarballSha256: run.runtime.artifactSha256 }] } }), 'FAIL')
  const item = JSON.parse(readFileSync(join(root, 'scripts/acceptance/cases/case.json')))[0]
  const history = [{ runId: failed.runId, status: 'FAIL' }]
  const byId = new Map([[failed.runId, failed]])
  const report = assertionReport(item, 'FAIL', history, byId)
  assert.deepEqual(report.map(row => row.status), ['UNVERIFIED', 'FAIL'])
  assert.equal(report[1].observations[0].actualSha256, hash(actual))
  const retry = record(root, { retryOf: failed.runId })
  history.push({ runId: retry.runId, retryOf: failed.runId, status: 'PARTIAL' })
  byId.set(retry.runId, retry)
  const next = assertionReport(item, 'PARTIAL', history, byId)
  assert.equal(next[1].status, 'PARTIAL')
  assert.deepEqual(next[1].observations.map(row => [row.current, row.result]), [[false, 'fail'], [true, 'pass']])
})

test('serializes evidence writers and only resumes byte-identical immutable copies', t => {
  const root = rootWith(t)
  const run = input(root)
  const lock = join(root, '.engineering/acceptance/.record-lock')
  const copy = join(root, '.engineering/acceptance/runs', run.runId + '-run.json')
  mkdirSync(lock)
  assert.throws(() => recordEvidence({ root, input: run }), /writer is busy/)
  rmSync(lock, { recursive: true })
  const body = JSON.stringify(run, null, 2) + '\n'
  writeFileSync(copy, body, { flag: 'wx' })
  assert.throws(() => recordEvidence({ root, input: { ...run, observation: 'changed' } }), /immutable runId/)
  assert.equal(readFileSync(copy, 'utf8'), body)
  assert.deepEqual(recordEvidence({ root, input: run }), run)
  assert.equal(checkEvidence({ root }).summary.accepted, 1)
  writeFileSync(copy, '{}')
  assert.throws(() => record(root, { review: { status: 'pending' } }), /immutable run file differ/)
})

test('static and fixture evidence is isolated and never certified', async t => {
  const root = rootWith(t)
  const run = input(root)
  const lines = readFileSync(join(root, run.evidencePath), 'utf8').trim().split('\n').map(JSON.parse)
  lines.forEach(line => { line.fixture = true })
  writeFileSync(join(root, run.evidencePath), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  envelope.sha256 = createHash('sha256').update(readFileSync(join(root, run.evidencePath), 'utf8').trimEnd()).digest('hex')
  writeFileSync(join(root, run.envelopePath), JSON.stringify(envelope) + '\n')
  run.evidenceSha256 = createHash('sha256').update(readFileSync(join(root, run.evidencePath))).digest('hex')
  run.envelopeSha256 = createHash('sha256').update(readFileSync(join(root, run.envelopePath))).digest('hex')
  assert.throws(() => recordEvidence({ root, input: run }), /fixture/)
  const empty = input(root)
  writeFileSync(join(root, empty.evidencePath), '')
  empty.evidenceSha256 = createHash('sha256').update('').digest('hex')
  empty.envelopeSha256 = createHash('sha256').update(readFileSync(join(root, empty.envelopePath))).digest('hex')
  assert.throws(() => recordEvidence({ root, input: empty }), /static\/forged/)
  const summary = summarizeEvidenceFrom(root)
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
})

test('cross-axis and unreviewed records fail closed', t => {
  const root = rootWith(t)
  const axes = input(root).axes
  axes.platforms = ['darwin', 'linux']
  const cross = input(root)
  cross.axes = axes
  assert.throws(() => recordEvidence({ root, input: cross }), /crosses case applicability/)
  const pendingInput = input(root, { review: { status: 'pending' } })
  const pending = recordEvidence({ root, input: pendingInput })
  assert.equal(pending.runId, pendingInput.runId)
  const pendingResult = checkEvidence({ root })
  assert.deepEqual(pendingResult.errors, [])
  assert.equal(pendingResult.summary.pendingReview, 1)
  assert.equal(pendingResult.summary.status, 'NOT_RUN')
  assert.equal(pendingResult.summary.certification, false)
  assert.throws(() => record(root, { stage: '5f' }), /not runtime evidence/)
})

test('accepted evidence rejects failed assertions and mismatched event identity', t => {
  const root = rootWith(t)
  const failed = input(root)
  failed.assertionObjects[0].result = 'fail'
  failed.assertions[0] = 'EXPECTED: registry intact => ACTUAL: intact'
  assert.throws(() => recordEvidence({ root, input: failed }), /failed assertions/)
  const forged = input(root)
  const lines = readFileSync(join(root, forged.evidencePath), 'utf8').trim().split('\n').map(line => { const event = JSON.parse(line); event.caseId = 'ACC-GOV-002'; return JSON.stringify(event) }).join('\n') + '\n'
  writeFileSync(join(root, forged.evidencePath), lines)
  forged.evidenceSha256 = createHash('sha256').update(lines).digest('hex')
  const envelope = JSON.parse(readFileSync(join(root, forged.envelopePath), 'utf8'))
  envelope.sha256 = createHash('sha256').update(lines.trimEnd()).digest('hex')
  const envelopeText = JSON.stringify(envelope) + '\n'
  writeFileSync(join(root, forged.envelopePath), envelopeText)
  forged.envelopeSha256 = createHash('sha256').update(envelopeText).digest('hex')
  assert.throws(() => recordEvidence({ root, input: forged }), /identity mismatch/)
})

test('evidence binds to an existing exact certification target and axes', t => {
  const root = rootWith(t)
  const accepted = record(root)
  assert.deepEqual(checkEvidence({ root }).errors, [])
  assert.equal(accepted.targetId, 'CT-web-darwin-rc5')
  const missing = input(root)
  delete missing.targetId
  assert.throws(() => recordEvidence({ root, input: missing }), /missing field targetId/)
  assert.throws(() => record(root, { targetId: 'CT-unknown' }), /unknown targetId/)
  assert.throws(() => record(root, { targetId: 'not-a-target' }), /targetId must name/)
  assert.throws(() => record(root, { axes: { ...input(root).axes, hosts: ['desktop'] } }), /axes\.hosts must exactly match target CT-web-darwin-rc5/)
  assert.throws(() => record(root, { axes: { ...input(root).axes, backends: ['bwrap'] } }), /axes\.backends must be a subset of target CT-web-darwin-rc5/)
  assert.throws(() => record(root, { targetId: 'CT-desktop-darwin-rc5', axes: { ...input(root).axes, hosts: ['desktop'], artifacts: ['dsh-electron'] } }), /not declared by case/)
})

test('retry retains exact target and axes combination and keeps failure history separate', t => {
  const root = rootWith(t)
  const assertionObjects = input(root).assertionObjects
  assertionObjects[0].result = 'fail'
  const failedInput = input(root, { assertionObjects, review: { status: 'rejected' }, time: '2026-12-14T00:00:00Z' })
  failedInput.assertionObjects[0].result = 'fail'
  failedInput.assertions = failedInput.assertionObjects.map(row => 'EXPECTED: ' + row.expected + ' => ACTUAL: ' + row.actual)
  const failed = recordEvidence({ root, input: failedInput })
  assert.throws(() => record(root, { retryOf: failed.runId, time: '2026-12-14T00:01:00Z', axes: { ...input(root).axes, modes: ['enhanced'] } }), /retry must retain exact target and axes combination/)
  const retry = record(root, { retryOf: failed.runId, time: '2026-12-14T00:02:00Z' })
  const result = checkEvidence({ root })
  assert.deepEqual(result.errors, [])
  const summary = result.summary
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
  assert.equal(summary.total, 2)
  assert.equal(summary.accepted, 1)
  assert.equal(summary.pendingReview, 0)
  assert.equal(summary.rejected, 1)
  assert.equal(summary.failedAssertions, 1)
  assert.equal(summary.combinations.length, 1)
  const [combination] = summary.combinations
  assert.equal(combination.caseId, caseId)
  assert.equal(combination.targetId, 'CT-web-darwin-rc5')
  assert.equal(combination.testedCommit, commitOf(root))
  assert.equal(combination.status, 'accepted')
  assert.deepEqual(combination.history.map(({ runId, retryOf, reviewStatus, assertionResult }) => ({ runId, retryOf, reviewStatus, assertionResult })), [
    { runId: failed.runId, retryOf: null, reviewStatus: 'rejected', assertionResult: 'fail' },
    { runId: retry.runId, retryOf: failed.runId, reviewStatus: 'accepted', assertionResult: 'pass' },
  ])
  assert.deepEqual(summary.acceptedCombinations, [combination.key])
  assert.equal(summary.acceptedCombinationCount, 1)
  assert.equal(summary.coveredCombinations, 1)
  assert.equal(summary.acceptedCases, 1)
  assert.equal(summary.coveredCases, 1)
})

test('pending and rejected history do not invalidate checkEvidence or hide duplicate accepted runs', t => {
  const root = rootWith(t)
  const accepted = record(root, { time: '2026-12-14T00:00:00Z' })
  const pending = record(root, { review: { status: 'pending' }, time: '2026-12-14T00:01:00Z' })
  assert.deepEqual(checkEvidence({ root }).errors, [])
  assert.throws(() => record(root, { time: '2026-12-14T00:02:00Z' }), /duplicate accepted run/)
  const indexPath = join(root, '.engineering/acceptance/index.json')
  const index = JSON.parse(readFileSync(indexPath, 'utf8'))
  const review = { status: 'accepted', reviewer: 'independent-reviewer', time: '2026-12-14T00:03:00Z' }
  index.runs.find(run => run.runId === pending.runId).review = review
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')
  const runFile = join(root, '.engineering/acceptance/runs', pending.runId + '-run.json')
  const stored = JSON.parse(readFileSync(runFile, 'utf8'))
  stored.review = review
  writeFileSync(runFile, JSON.stringify(stored, null, 2) + '\n')
  const result = checkEvidence({ root })
  assert.ok(result.errors.some(error => error.runId === pending.runId && /duplicate accepted run/.test(error.message)))
  assert.ok(result.errors.every(error => error.runId !== accepted.runId))
})

test('check reports tampered indexed evidence without changing the run', async t => {
  const root = rootWith(t)
  const run = record(root)
  writeFileSync(join(root, run.evidencePath), '{}')
  const indexed = JSON.parse(readFileSync(join(root, '.engineering/acceptance/index.json'), 'utf8'))
  indexed.runs[0].evidenceSha256 = createHash('sha256').update('{}').digest('hex')
  indexed.runs[0].envelopeSha256 = createHash('sha256').update(readFileSync(join(root, run.envelopePath))).digest('hex')
  writeFileSync(join(root, '.engineering/acceptance/index.json'), JSON.stringify(indexed))
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  envelope.sha256 = createHash('sha256').update('{}').digest('hex')
  writeFileSync(join(root, run.envelopePath), JSON.stringify(envelope) + '\n')
  const stored = JSON.parse(readFileSync(join(root, '.engineering/acceptance/index.json'), 'utf8'))
  stored.runs[0].evidenceSha256 = createHash('sha256').update('{}').digest('hex')
  stored.runs[0].envelopeSha256 = createHash('sha256').update(readFileSync(join(root, run.envelopePath))).digest('hex')
  writeFileSync(join(root, '.engineering/acceptance/index.json'), JSON.stringify(stored))
  const result = checkEvidence({ root })
  assert.ok(result.errors.length > 0)
  assert.equal(JSON.parse(readFileSync(join(root, '.engineering/acceptance/index.json'), 'utf8')).runs.length, 1)
})

test('matrix targets admit only expanded exact versions and one actual combination', t => {
  const root = rootWith(t, { matrix: true, capabilities: ['ssh'] })
  const axes = input(root).axes
  const version = value => ({ axes: { ...axes, versions: [value] } })
  record(root, version('dsh-0.2.2-rc.5'))
  record(root, version('dsh-0.2.3-alpha.4'))
  assert.equal(checkEvidence({ root }).summary.acceptedCombinationCount, 2)
  assert.throws(() => record(root, version('support-matrix')), /must be exact/)
  assert.throws(() => record(root, version('dsh-0.1.5-rc.2')), /outside exact matrix/)
  assert.throws(() => record(root, version('dsh-0.2.3-alpha.1')), /outside exact matrix/)
  for (const [axis, values] of Object.entries({ modes: ['native', 'enhanced'], backends: ['seatbelt', 'sqlite-wal', 'openssh'] })) {
    assert.throws(() => record(root, { axes: { ...axes, [axis]: values } }), /one actual value/)
  }
  assert.throws(() => record(root, version('tui-0.20.2')), /outside exact matrix/)
})

test('TUI exact target evidence accepts only canonical tui-0.20.2 and rejects wrong tokens', t => {
  const root = rootWith(t, { tui: true, versions: ['tui-0.20.2'] })
  const base = input(root)
  const axes = { ...base.axes, hosts: ['tui'], versions: ['tui-0.20.2'], artifacts: ['tui-npm'] }
  const accepted = record(root, { targetId: 'CT-tui-darwin-0202', axes })
  assert.equal(accepted.targetId, 'CT-tui-darwin-0202')
  assert.deepEqual(accepted.axes.versions, ['tui-0.20.2'])
  const { errors, summary } = checkEvidence({ root })
  assert.deepEqual(errors, [])
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
  assert.equal(summary.accepted, 1)
  assert.equal(summary.combinations[0].targetId, 'CT-tui-darwin-0202')
  for (const version of ['tui:tui-0.20.2', '0.20.2', 'support-matrix']) {
    assert.throws(() => record(root, { targetId: 'CT-tui-darwin-0202', axes: { ...axes, versions: [version] } }), /must be exact/, version)
  }
  for (const version of ['tui-0.20.2:tui-0.20.2', 'tui-0.20.3']) {
    assert.throws(() => record(root, { targetId: 'CT-tui-darwin-0202', axes: { ...axes, versions: [version] } }), /outside exact matrix/, version)
  }
  assert.throws(() => record(root, { targetId: 'CT-tui-darwin-0202', axes: { ...axes, versions: ['dsh-0.2.2-rc.5'] } }), /outside exact matrix/)
})

test('non-CT evidence stays separate and can use exact releases outside model literals', t => {
  const root = rootWith(t, { noCt: true })
  const axes = { ...input(root).axes, versions: ['dsh-0.1.5-rc.2'] }
  const runtime = { hostRun: 'unit-1', cpuArch: 'arm64', build: 'source', variant: 'default', nonArtifactReason: 'source test', testedTree: treeOf(root) }
  record(root, { axes, runtime, targetId: null })
  assert.throws(() => record(root, { axes }), /requires targetId null/)
  const { summary, errors } = checkEvidence({ root })
  assert.deepEqual(errors, [])
  assert.equal(summary.combinations[0].targetId, null)
  assert.equal(summary.certification, false)
  assert.throws(() => record(rootWith(t, { level: 'static' })), /not runtime evidence/)
})

test('spec, host run, cpu, build, artifact, variant and assertion observations cannot be relabelled', t => {
  const root = rootWith(t)
  const { runtime } = input(root)
  const otherCommit = commitOf(root, 'HEAD~1')
  const otherTree = treeOf(root, 'HEAD~1')
  const expectations = {
    hostRun: [/identity mismatch/, /runtime identity/],
    cpuArch: [/identity mismatch/, /runtime identity/],
    build: [/identity mismatch/, /runtime identity/],
    variant: [/identity mismatch/, /runtime identity/],
    artifactSha256: [/identity mismatch/, /artifact source identity requires an artifact digest/],
    testedTree: [/does not match testedCommit tree/, /runtime tree identity/],
    artifactSourceCommit: [/artifactSourceCommit must equal testedCommit/, /artifactSourceCommit must equal testedCommit/],
    artifactSourceTree: [/artifactSourceTree must equal testedCommit tree/, /artifactSourceTree must equal testedCommit tree/],
  }
  assert.deepEqual(Object.keys(runtime).sort(), Object.keys(expectations).sort())
  for (const key of Object.keys(runtime)) {
    const run = input(root)
    run.runtime[key] = key === 'artifactSha256' ? 'a'.repeat(64) : key === 'testedTree' || key === 'artifactSourceTree' ? otherTree : key === 'artifactSourceCommit' ? otherCommit : 'other'
    assert.throws(() => recordEvidence({ root, input: run }), expectations[key][0], key)
    delete run.runtime[key]
    assert.throws(() => recordEvidence({ root, input: run }), expectations[key][1], key)
  }
  const run = input(root)
  run.assertionObjects[0].actual = 'different'
  run.assertions[0] = 'EXPECTED: registry intact => ACTUAL: different'
  assert.throws(() => recordEvidence({ root, input: run }), /runtime assertion mismatch/)
  assert.throws(() => record(root, { specCommit: 'f'.repeat(40) }), /specCommit/)
  const failed = record(root, { review: { status: 'rejected' } })
  assert.throws(() => record(root, { retryOf: failed.runId, runtime: { ...runtime, variant: 'other' } }), /retry must retain exact/)
  record(root, { retryOf: failed.runId, runtime: { ...runtime, hostRun: 'run-2' } })
  assert.deepEqual(checkEvidence({ root }).summary.combinations[0].history.map(row => row.runtime.hostRun).sort(), ['run-1', 'run-2'])
  writeFileSync(join(root, 'scripts/acceptance/obligations.json'), '{}')
  git(root, 'add', 'scripts')
  assert.throws(() => summarizeEvidenceFrom(root), /specCommit/)
  assert.equal(checkEvidence({ root }).summary.accepted, 0)
})

test('run stage must be at or after case implementation stage and static stays rejected', t => {
  const staged = rootWith(t, { implementationStage: 'stage-6' })
  record(staged, { stage: 'stage-6' })
  record(staged, { stage: 'release' })
  assert.equal(checkEvidence({ root: staged }).summary.accepted, 2)
  const runtimeCase = rootWith(t)
  assert.throws(() => record(runtimeCase, { stage: 'stage-6' }), /precedes the case implementation stage/)
  assert.throws(() => record(runtimeCase, { stage: '5f' }), /not runtime evidence/)
  assert.throws(() => record(rootWith(t, { level: 'static' })), /not runtime evidence/)
})

test('no-CT TUI exact versions associate with targetId null and stay non-certifying', t => {
  const root = rootWith(t, { noCt: true, versions: ['tui-0.20.2'] })
  const axes = { ...input(root).axes, versions: ['tui-0.20.2'], hosts: ['tui'] }
  const run = record(root, { axes, targetId: null })
  assert.equal(run.targetId, null)
  assert.throws(() => record(root, { axes, targetId: 'CT-web-darwin-rc5' }), /requires targetId null/)
  const { errors, summary } = checkEvidence({ root })
  assert.deepEqual(errors, [])
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
  assert.equal(summary.combinations[0].targetId, null)
})

test('specCommit tracks stage-6.json when present and fails closed on invalid commits', t => {
  const root = rootWith(t)
  writeFileSync(join(root, 'scripts/acceptance/stage-6.json'), JSON.stringify({ schema: 1 }) + '\n')
  assert.throws(() => record(root), /specCommit/)
  git(root, 'add', 'scripts')
  git(root, 'commit', '--no-gpg-sign', '-qm', 'stage specification')
  const specCommit = git(root, 'rev-parse', 'HEAD')
  record(root, { specCommit })
  writeFileSync(join(root, 'scripts/acceptance/stage-6.json'), JSON.stringify({ schema: 2 }) + '\n')
  assert.throws(() => record(root, { specCommit }), /specCommit/)
  assert.throws(() => record(root, { specCommit: 'f'.repeat(40) }), /valid commit/)
})

test('runtime artifact and non-artifact identity rules fail closed', t => {
  const root = rootWith(t)
  const withReason = input(root)
  withReason.runtime = { ...withReason.runtime, nonArtifactReason: 'source test' }
  assert.throws(() => recordEvidence({ root, input: withReason }), /invalid artifact identity/)
  const required = rootWith(t, { noCt: true, requirements: ['artifact'] })
  const sourceRuntimeFor = root => ({ hostRun: 'unit-1', cpuArch: 'arm64', build: 'source', variant: 'default', nonArtifactReason: 'memory source run', testedTree: treeOf(root) })
  const axes = { ...input(required).axes, versions: ['dsh-0.2.2-rc.5'] }
  assert.throws(() => record(required, { axes, targetId: null, runtime: sourceRuntimeFor(required) }), /artifact digest is required/)
  const packed = rootWith(t, { noCt: true, level: 'packed' })
  assert.throws(() => record(packed, { axes, targetId: null, runtime: sourceRuntimeFor(packed) }), /artifact digest is required/)
  const source = rootWith(t, { noCt: true })
  const accepted = record(source, { axes, targetId: null, runtime: sourceRuntimeFor(source) })
  assert.equal(accepted.runtime.nonArtifactReason, 'memory source run')
  const { errors, summary } = checkEvidence({ root: source })
  assert.deepEqual(errors, [])
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
})

test('retry rejects changed stage, spec commit, target and runtime identity except hostRun', t => {
  const root = rootWith(t)
  const failed = record(root, { review: { status: 'rejected' } })
  const runtime = input(root).runtime
  const otherCommit = commitOf(root, 'HEAD~1')
  const otherTree = treeOf(root, 'HEAD~1')
  for (const key of ['cpuArch', 'build', 'artifactSha256', 'variant']) {
    const value = key === 'artifactSha256' ? 'e'.repeat(64) : 'different'
    assert.throws(() => record(root, { retryOf: failed.runId, runtime: { ...runtime, [key]: value } }), /retry must retain exact/)
  }
  assert.throws(() => record(root, { retryOf: failed.runId, runtime: { ...runtime, testedTree: otherTree } }), /retry must retain exact/)
  assert.throws(() => record(root, { retryOf: failed.runId, runtime: { ...runtime, artifactSourceCommit: otherCommit } }), /retry must retain exact/)
  assert.throws(() => record(root, { retryOf: failed.runId, runtime: { ...runtime, artifactSourceTree: otherTree } }), /retry must retain exact/)
  assert.throws(() => record(root, { retryOf: failed.runId, verificationClass: 'shared-logic' }), /retry must retain exact/)
  assert.throws(() => record(root, { retryOf: failed.runId, stage: 'release' }), /retry must retain exact/)
  assert.throws(() => record(root, { retryOf: failed.runId, targetId: 'CT-desktop-darwin-rc5' }), /retry must retain exact/)
  git(root, 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'next commit')
  assert.throws(() => record(root, { retryOf: failed.runId, specCommit: git(root, 'rev-parse', 'HEAD') }), /retry must retain exact/)
})

test('envelope digest and required evidence fields fail closed', t => {
  const root = rootWith(t)
  const missing = input(root)
  delete missing.envelopePath
  assert.throws(() => recordEvidence({ root, input: missing }), /missing field envelopePath/)
  const missingCommit = input(root)
  delete missingCommit.testedCommit
  assert.throws(() => recordEvidence({ root, input: missingCommit }), /missing field testedCommit/)
  const classless = input(root)
  delete classless.verificationClass
  assert.throws(() => recordEvidence({ root, input: classless }), /missing field verificationClass/)
  assert.throws(() => record(root, { verificationClass: 'self-attested' }), /verificationClass must be one of/)
  const run = input(root)
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  envelope.sha256 = '0'.repeat(64)
  const text = JSON.stringify(envelope) + '\n'
  writeFileSync(join(root, run.envelopePath), text)
  run.envelopeSha256 = createHash('sha256').update(text).digest('hex')
  assert.throws(() => recordEvidence({ root, input: run }), /evidence envelope digest mismatch/)
})

const rewriteEvidence = (root, run, { mutateLines, mutateEnvelope } = {}) => {
  const lines = readFileSync(join(root, run.evidencePath), 'utf8').trim().split('\n').map(JSON.parse)
  if (mutateLines) mutateLines(lines)
  const body = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
  writeFileSync(join(root, run.evidencePath), body)
  const envelope = JSON.parse(readFileSync(join(root, run.envelopePath), 'utf8'))
  if (mutateEnvelope) mutateEnvelope(envelope)
  envelope.sha256 = createHash('sha256').update(body.trimEnd()).digest('hex')
  const envelopeText = JSON.stringify(envelope) + '\n'
  writeFileSync(join(root, run.envelopePath), envelopeText)
  run.evidenceSha256 = createHash('sha256').update(body).digest('hex')
  run.envelopeSha256 = createHash('sha256').update(envelopeText).digest('hex')
}

test('testedCommit binds to a real unambiguous commit, its tree and the artifact source commit', t => {
  const root = rootWith(t)
  const testedCommit = commitOf(root)
  const testedTree = treeOf(root)
  const otherCommit = commitOf(root, 'HEAD~1')
  const otherTree = treeOf(root, 'HEAD~1')
  const treeObject = git(root, 'rev-parse', testedCommit + '^{tree}')
  assert.notEqual(testedTree, otherTree)
  for (const forged of ['b'.repeat(40), 'abc1234', testedCommit.toUpperCase(), treeObject, 'HEAD']) {
    assert.throws(() => record(root, { testedCommit: forged }), /testedCommit must (?:be a full lowercase commit SHA|name a real commit)/, forged)
  }
  assert.throws(() => record(root, { testedCommit: otherCommit }), /does not match testedCommit tree/)
  const { runtime } = input(root)
  const missingTree = { ...runtime }
  delete missingTree.testedTree
  assert.throws(() => record(root, { runtime: missingTree }), /runtime tree identity/)
  assert.throws(() => record(root, { runtime: { ...runtime, testedTree: otherTree } }), /does not match testedCommit tree/)
  assert.throws(() => record(root, { runtime: { ...runtime, artifactSourceCommit: otherCommit } }), /artifactSourceCommit must equal testedCommit/)
  assert.throws(() => record(root, { runtime: { ...runtime, artifactSourceTree: otherTree } }), /artifactSourceTree must equal testedCommit tree/)
  const missingSourceCommit = { ...runtime }
  delete missingSourceCommit.artifactSourceCommit
  assert.throws(() => record(root, { runtime: missingSourceCommit }), /artifactSourceCommit must equal testedCommit/)
  const missingSourceTree = { ...runtime }
  delete missingSourceTree.artifactSourceTree
  assert.throws(() => record(root, { runtime: missingSourceTree }), /artifactSourceTree must equal testedCommit tree/)
  const sourceWithArtifactSource = { hostRun: 'source-1', cpuArch: 'arm64', build: 'source', variant: 'default', nonArtifactReason: 'source run', testedTree, artifactSourceCommit: testedCommit, artifactSourceTree: testedTree }
  assert.throws(() => record(root, { runtime: sourceWithArtifactSource }), /artifact source identity requires an artifact digest/)
})

test('cross-commit envelope, event and run identity splicing is rejected', t => {
  const root = rootWith(t)
  const testedCommit = commitOf(root)
  const otherCommit = commitOf(root, 'HEAD~1')
  const otherTree = treeOf(root, 'HEAD~1')
  const otherRuntime = runtime => ({ ...runtime, testedTree: otherTree, artifactSourceCommit: otherCommit, artifactSourceTree: otherTree })
  const splicedRun = input(root)
  splicedRun.testedCommit = otherCommit
  splicedRun.runtime = otherRuntime(splicedRun.runtime)
  assert.throws(() => recordEvidence({ root, input: splicedRun }), /evidence identity mismatch/)
  const eventSplice = input(root)
  rewriteEvidence(root, eventSplice, { mutateLines: lines => { for (const line of lines) { line.testedCommit = otherCommit; line.runtime = otherRuntime(line.runtime) } } })
  assert.throws(() => recordEvidence({ root, input: eventSplice }), /evidence event identity mismatch/)
  const envelopeSplice = input(root)
  rewriteEvidence(root, envelopeSplice, { mutateEnvelope: envelope => { envelope.testedCommit = otherCommit; envelope.runtime = otherRuntime(envelope.runtime) } })
  assert.throws(() => recordEvidence({ root, input: envelopeSplice }), /evidence identity mismatch/)
  const accepted = record(root)
  assert.equal(accepted.testedCommit, testedCommit)
})

test('verificationClass separates shared-logic acceptance from runtime coverage', t => {
  const root = rootWith(t)
  const shared = record(root, { verificationClass: 'shared-logic', time: '2026-12-14T00:00:00Z' })
  assert.equal(shared.verificationClass, 'shared-logic')
  let result = checkEvidence({ root })
  assert.deepEqual(result.errors, [])
  let summary = result.summary
  assert.equal(summary.status, 'NOT_RUN')
  assert.equal(summary.certification, false)
  assert.deepEqual(summary.acceptedByClass, { 'shared-logic': 1, 'authority-runtime': 0, 'execution-runtime': 0, 'host-runtime': 0, 'artifact-runtime': 0 })
  assert.equal(summary.accepted, 1)
  assert.equal(summary.acceptedCases, 0)
  assert.equal(summary.coveredCases, 0)
  assert.deepEqual(summary.missingCases, [caseId])
  assert.equal(summary.sharedLogicCases, 1)
  assert.deepEqual(summary.acceptedCombinations, [])
  assert.equal(summary.acceptedCombinationCount, 0)
  assert.deepEqual(summary.sharedLogicCombinations, [summary.combinations[0].key])
  assert.equal(summary.combinations[0].verificationClass, 'shared-logic')
  assert.throws(() => record(root, { verificationClass: 'shared-logic', time: '2026-12-14T00:01:00Z' }), /duplicate accepted run/)
  const runtimeRun = record(root, { verificationClass: 'authority-runtime', time: '2026-12-14T00:02:00Z' })
  assert.equal(runtimeRun.verificationClass, 'authority-runtime')
  result = checkEvidence({ root })
  assert.deepEqual(result.errors, [])
  summary = result.summary
  assert.equal(summary.accepted, 2)
  assert.equal(summary.acceptedByClass['shared-logic'], 1)
  assert.equal(summary.acceptedByClass['authority-runtime'], 1)
  assert.equal(summary.acceptedCases, 1)
  assert.equal(summary.coveredCases, 1)
  assert.deepEqual(summary.missingCases, [])
  assert.equal(summary.acceptedCombinationCount, 1)
  assert.equal(summary.coveredCombinations, 1)
  assert.equal(summary.sharedLogicCases, 1)
  assert.equal(summary.combinations.length, 2)
  assert.equal(summary.combinations.find(item => item.verificationClass === 'shared-logic').status, 'accepted')
  assert.throws(() => record(root, { verificationClass: 'authority-runtime', time: '2026-12-14T00:03:00Z' }), /duplicate accepted run/)
  const failed = record(root, { verificationClass: 'shared-logic', review: { status: 'rejected' }, time: '2026-12-14T00:04:00Z' })
  assert.throws(() => record(root, { retryOf: failed.runId, verificationClass: 'authority-runtime', time: '2026-12-14T00:05:00Z' }), /retry must retain exact/)
})

test('specCommit drift is rejected while testedCommit resolves to a real commit', t => {
  const root = rootWith(t)
  const specCommit = commitOf(root)
  record(root, { specCommit })
  writeFileSync(join(root, 'scripts/acceptance/obligations.json'), '{}')
  assert.throws(() => record(root, { specCommit }), /specCommit does not match the current acceptance specification/)
  git(root, 'add', 'scripts')
  git(root, 'commit', '--no-gpg-sign', '-qm', 'Spec revision')
  const nextSpec = commitOf(root)
  record(root, { specCommit: nextSpec })
  assert.throws(() => record(root, { specCommit }), /specCommit does not match the current acceptance specification/)
  writeFileSync(join(root, 'scripts/acceptance/obligations.json'), '{"drift":true}')
  assert.throws(() => record(root, { specCommit: nextSpec }), /specCommit does not match the current acceptance specification/)
  assert.throws(() => record(root, { specCommit: 'f'.repeat(40) }), /valid commit/)
})

test('transfer pins the full history and refuses truncation, duplicate shards and replaced observations', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const failed = record(root, { review: { status: 'rejected' } })
  const retry = record(root, { retryOf: failed.runId })
  const path = join(root, 'archive')
  const { indexSha256: digest } = transfer({ root, sources: [{ path: root }], destination: path })
  const restore = sources => transfer({ root, importing: true, sources, destination: join(root, 'restored') })
  assert.throws(() => restore([{ path, digest: '0'.repeat(64) }]), /digest/)
  assert.throws(() => restore([{ path, digest }, { path, digest }]), /EEXIST/)
  const file = join(path, 'runs', retry.runId + '.jsonl')
  const body = readFileSync(file)
  writeFileSync(file, body.subarray(0, -1))
  assert.throws(() => restore([{ path, digest }]), /digest/)
  writeFileSync(file, body)
  const index = join(path, 'index.json')
  const original = readFileSync(index)
  const truncated = JSON.stringify({ schema: 1, runs: [retry] })
  writeFileSync(index, truncated)
  assert.throws(() => restore([{ path, digest: createHash('sha256').update(truncated).digest('hex') }]), /retryOf/)
  writeFileSync(index, original)
  assert.deepEqual(restore([{ path, digest }]), { runs: 2, indexSha256: digest })
  assert.throws(() => restore([{ path, digest }]), /fresh destination/)
})

test('splits large UTF-8 indexes, verifies each part, and resumes after an independent transfer', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const observation = '实'.repeat(2 * 1024 * 1024)
  const first = record(root, { observation, review: { status: 'rejected' } })
  const second = record(root, { observation, retryOf: first.runId, review: { status: 'pending' } })
  const third = record(root, { observation, retryOf: second.runId, review: { status: 'pending' } })
  const archive = join(root, 'archive')
  const { indexSha256: digest } = transfer({ root, sources: [{ path: root }], destination: archive })
  const index = JSON.parse(readFileSync(join(archive, 'index.json'), 'utf8'))
  assert.equal(index.parts.length, 2)
  const paths = index.parts.map(hash => join(archive, 'index-' + hash + '.json'))
  const bodies = paths.map(path => readFileSync(path))
  assert.ok(bodies.every(body => body.length <= MAX_INDEX_BYTES))
  assert.ok(bodies[0].length + bodies[1].length > MAX_INDEX_BYTES)
  const recovered = join(root, 'recovered')
  git(root, 'clone', '--quiet', '--no-hardlinks', root, recovered)
  assert.equal(git(recovered, 'status', '--porcelain'), '')
  assert.equal(commitOf(recovered), commitOf(root))
  assert.equal(treeOf(recovered), treeOf(root))
  const restore = () => transfer({ root: recovered, importing: true, sources: [{ path: archive, digest }],
    destination: join(recovered, '.engineering/acceptance') })
  writeFileSync(paths[1], bodies[1].subarray(0, -1))
  assert.throws(restore, /part digest mismatch/)
  writeFileSync(paths[1], bodies[1])
  assert.deepEqual(restore(), { runs: 3, indexSha256: digest })
  const directory = join(recovered, '.engineering/acceptance')
  const partFiles = () => readdirSync(directory).filter(file => file.startsWith('index-'))
  const old = indexRuns(directory, readFileSync(join(directory, 'index.json'), 'utf8'))
  assert.equal(old.next().value.runId, first.runId)
  const last = record(recovered, { retryOf: third.runId })
  assert.deepEqual([...old].map(row => row.runId), [second.runId, third.runId])
  assert.equal(partFiles().length, 2)
  assert.ok(!partFiles().includes('index-' + index.parts[1] + '.json'))
  assert.deepEqual(paths.map(path => readFileSync(path)), bodies)
  const { runs } = readEvidenceRegistry(recovered)
  assert.deepEqual(runs.map(r => r.runId), [first, second, third, last].map(r => r.runId))
  assert.equal(historyDigest(runs), createHash('sha256').update(JSON.stringify(runs)).digest('hex'))
  assert.deepEqual(checkEvidence({ root: recovered }).errors, [])
  const current = readFileSync(join(directory, 'index.json'), 'utf8')
  const orphan = evidenceIndexWriter(join(directory, 'index.json'))
  for (const run of [first, third, second]) orphan.append(run)
  // Simulate a stop after writing a part, before publishing the new root.
  assert.equal(readFileSync(join(directory, 'index.json'), 'utf8'), current)
  assert.equal(partFiles().length, 3)
  const priorTail = join(directory, 'index-' + JSON.parse(current).parts.at(-1) + '.json')
  const snapshot = join(recovered, 'alias')
  linkSync(priorTail, snapshot)
  record(recovered, { review: { status: 'pending' } })
  assert.equal(partFiles().length, 4)
  assert.deepEqual(readFileSync(snapshot), readFileSync(priorTail))
  assert.deepEqual(checkEvidence({ root: recovered }).errors, [])
})

test('rejects ambiguous, nested, repeated, malformed and unbounded part lists', () => {
  const repeated = 'a'.repeat(64)
  const nested = JSON.stringify({ schema: 1, parts: [repeated, 'b'.repeat(64)] })
  const hash = createHash('sha256').update(nested).digest('hex')
  for (const index of [{ parts: [] }, { parts: [hash] }, { parts: [hash, hash] },
    { runs: [], parts: [hash, repeated] }, { parts: ['../escape', hash] },
    { parts: Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(64, '0')) }]) {
    assert.throws(() => [...indexRuns('.', JSON.stringify({ schema: 1, ...index }), () => assert.fail('unexpected read'))], /invalid evidence/)
  }
  assert.throws(() => [...indexRuns('.', JSON.stringify({ schema: 1, parts: [hash, repeated] }), () => nested)], /invalid evidence part/)
})

test('merges bounded shards across a retry without counting input padding as output', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const failed = record(root, { review: { status: 'rejected' } })
  const retry = record(root, { retryOf: failed.runId })
  const sources = [failed, retry].map((run, i) => {
    const path = join(root, 'part-' + i)
    cpSync(join(root, '.engineering/acceptance'), path, {
      recursive: true, filter: file => !file.includes(i === 0 ? retry.runId : failed.runId),
    })
    const body = JSON.stringify({ schema: 1, runs: [run] }).padEnd(9 * 1024 * 1024)
    writeFileSync(join(path, 'index.json'), body)
    return { path, digest: createHash('sha256').update(body).digest('hex') }
  })
  const destination = join(root, 'merged')
  assert.throws(() => transfer({ root, sources: [...sources].reverse(), importing: true, destination }), /retryOf/)
  assert.equal(transfer({ root, sources, importing: true, destination }).runs, 2)
  assert.deepEqual(JSON.parse(readFileSync(join(destination, 'index.json'))).runs, [failed, retry])
})

test('product review rejects mixed identities, self review, unobserved denials and missing mandatory combinations', async t => {
  const { assessRun, verifyCombinations, partition, readReview } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = recordEvidence({ root, input: sealedInput(root) })
  const hash = value => createHash('sha256').update(value).digest('hex')
  const candidate = { commit: run.testedCommit, tree: run.runtime.testedTree, dirty: false }
  const cert = { artifactManifest: { artifacts: [{ name: run.runtime.variant, tarballSha256: run.runtime.artifactSha256 }] }, verdicts: [{ targetId: run.targetId }] }
  for (const invalid of [{ fixture: true }, { verificationClass: 'shared-logic' }, { testedCommit: 'a'.repeat(40) },
    { specCommit: '0'.repeat(40) }, { runtime: { ...run.runtime, testedTree: 'b'.repeat(40) } },
    { runtime: { ...run.runtime, artifactSha256: '1'.repeat(64) } }, { review: { status: 'accepted', reviewer: run.entry } }]) {
    assert.equal(assessRun({ ...run, ...invalid }, candidate, cert), 'UNVERIFIED')
  }
  assert.throws(() => partition([]), /denominator/)
  const item = JSON.parse(readFileSync(join(root, 'scripts/acceptance/cases/case.json')))[0]
  const slot = { kind: 'mandatory', basis: 'fixture', executor: run.executor, reviewer: run.review.reviewer, runId: run.runId,
    targetId: run.targetId, axes: run.axes, verificationClass: run.verificationClass, artifactSha256: run.runtime.artifactSha256,
    observations: run.assertionObjects.map((a, index) => ({ index, actualSha256: hash(a.actual), rawSha256: hash('raw'), absenceSha256: hash('snapshot') })) }
  const { decisionAxesValidator } = await import('../scripts/lib/acceptance-evidence.mjs')
  const validAxes = decisionAxesValidator(root)
  const verify = (combinations, status = 'PASS') => verifyCombinations(item, { status, level: item.evidence.level, combinations },
    [run], [{ runId: run.runId, status: assessRun(run, candidate, cert) }], validAxes)
  assert.equal(verify([slot], 'FAIL'), false)
  assert.equal(verify([{ ...slot, executor: slot.reviewer + ' ' }]), false)
  const optional = { kind: 'optional', basis: 'additional mode', targetId: slot.targetId, axes: { ...slot.axes, modes: ['enhanced'] } }
  assert.equal(verify([slot, optional]), true)
  for (const kind of ['optional', 'excluded']) {
    for (const axis of ['platforms', 'versions', 'hosts', 'artifacts', 'backends']) {
      assert.equal(verify([slot, { ...optional, kind, axes: { ...optional.axes, [axis]: ['foreign'] } }]), false)
    }
  }
  assert.equal(verify([slot]), true)
  const reviewed = [{ caseId: item.id, runId: run.runId, status: 'PARTIAL' },
    { caseId: item.id, runId: randomUUID(), status: 'PARTIAL' }]
  assert.equal(verifyCombinations(item, { status: 'PASS', level: item.evidence.level, combinations: [slot] },
    [run], reviewed, validAxes), false)
  const paired = { ...run, runId: reviewed[1].runId, runtime: { ...run.runtime, variant: CERTIFICATION_ARTIFACTS[1], artifactSha256: hash('alias') } }
  const alias = { ...slot, runId: paired.runId, artifactSha256: paired.runtime.artifactSha256 }
  const pair = (rows, slots) => verifyCombinations(item,
    { status: 'PASS', level: item.evidence.level, combinations: slots }, rows, reviewed, validAxes)
  assert.equal(pair([run, paired], [slot, alias]), true)
  assert.equal(pair([run, paired], [slot, { ...alias, artifactSha256: slot.artifactSha256 }]), false)
  assert.equal(pair([run, { ...paired, runtime: run.runtime }], [slot, { ...alias, artifactSha256: slot.artifactSha256 }]), false)
  assert.equal(pair([run, paired], [{ ...optional, axes: slot.axes }, slot, alias]), false)
  for (const combinations of [[], [slot, slot],
    [slot, { kind: 'excluded', basis: 'conflicting', targetId: slot.targetId, axes: slot.axes }],
    [slot, { kind: 'optional', basis: 'missing axes', targetId: slot.targetId, axes: {} }],
    [{ ...slot, executor: slot.reviewer }], [{ ...slot, observations: [] }],
    [{ ...slot, observations: [slot.observations[0], { ...slot.observations[1], absenceSha256: undefined }] }],
    ...['hosts', 'versions', 'platforms', 'modes', 'backends'].map(axis => [{ ...slot, axes: { ...slot.axes, [axis]: ['foreign'] } }])]) {
    assert.equal(verify(combinations), false)
  }
  const file = join(root, 'review.json')
  for (const invalid of [{ openIssues: ['P0'] }, { waivers: ['temporary'] }]) {
    const body = JSON.stringify({ schema: 1, candidate, historySha256: hash(JSON.stringify([run])), waivers: [], openIssues: [], ...invalid })
    writeFileSync(file, body)
    assert.throws(() => readReview(file, hash(body), candidate, [run]), /open issues/)
  }
})

test('a distribution barrel, a tree-shaken Owner and unreachable IPC cannot satisfy the production handoff', async () => {
  const { authorityGraph } = await import('../scripts/check-stage6-product.mjs')
  const { computeMetafileDigest } = await import('../scripts/lib/build-metafile.mjs')
  const ids = authorityGraph(null).missing
  const chunk = { imports: [], dynamicImports: [] }
  const graph = { schema: 1, digest: 'a'.repeat(64), face: 'host', entries: {
    registry: { file: 'lib/registry.js' }, index: { file: 'lib/index.js' }, 'authority-launcher': { file: 'lib/authority-launcher.js' }, unrelated: { file: 'unused.js' },
  },
    chunks: { 'boot.js': { ...chunk, moduleIds: ids }, 'unused.js': chunk,
      'lib/registry.js': { ...chunk, isEntry: true, facadeModuleId: 'src/registry.ts', dynamicImports: ['boot.js'] },
      'lib/index.js': { ...chunk, isEntry: true, facadeModuleId: 'src/index.ts', imports: ['lib/registry.js'] },
      'lib/authority-launcher.js': { ...chunk, isEntry: true, facadeModuleId: 'src/production/launcher.ts', imports: ['boot.js'] } },
    modules: ids.map(id => ({ id, chunk: 'boot.js', renderedLength: 100 })) }
  assert.throws(() => authorityGraph({ ...graph, digest: undefined }), /digest/)
  assert.throws(() => authorityGraph(graph), /digest/)
  graph.digest = computeMetafileDigest(graph)
  assert.equal(authorityGraph(graph).status, 'PASS')
  for (const mutate of [
    meta => { meta.entries.index.file = meta.entries.registry.file },
    meta => { meta.chunks['lib/registry.js'].isEntry = false },
    meta => { meta.chunks['lib/authority-launcher.js'].facadeModuleId = 'src/index.ts' },
  ]) {
    const swapped = structuredClone(graph)
    mutate(swapped)
    swapped.digest = computeMetafileDigest(swapped)
    assert.throws(() => authorityGraph(swapped), /entry identity/)
  }
  for (const entry of ['index', 'authority-launcher']) {
    const detached = structuredClone(graph)
    detached.chunks[detached.entries[entry].file].imports = []
    detached.digest = computeMetafileDigest(detached)
    const result = authorityGraph(detached)
    assert.equal(result.status, 'FAIL')
    assert.deepEqual(result.modules.find(row => row.id.endsWith('/owner.ts')).absentFrom, [entry])
  }
  const contaminated = structuredClone(graph)
  contaminated.modules.push({ id: 'tests/support/historical-registry.ts', chunk: 'unused.js', renderedLength: 1 })
  contaminated.digest = computeMetafileDigest(contaminated)
  assert.equal(authorityGraph(contaminated).status, 'FAIL')
  const chunkOnly = structuredClone(graph)
  chunkOnly.chunks['unused.js'].moduleIds = ['tests/support/historical-registry.ts']
  chunkOnly.digest = computeMetafileDigest(chunkOnly)
  assert.equal(authorityGraph(chunkOnly).status, 'FAIL')
  const unbound = structuredClone(graph)
  unbound.chunks['boot.js'].moduleIds = ids.filter(id => !id.endsWith('/owner.ts'))
  unbound.digest = computeMetafileDigest(unbound)
  assert.deepEqual(authorityGraph(unbound).missing, ['packages/authority/src/owner.ts'])
  graph.modules.find(m => m.id.endsWith('/owner.ts')).renderedLength = 0
  graph.modules.find(m => m.id.endsWith('/transport.ts')).chunk = 'unused.js'
  assert.throws(() => authorityGraph(graph), /digest/)
  graph.digest = computeMetafileDigest(graph)
  assert.deepEqual(authorityGraph(graph).missing, ['packages/authority/src/owner.ts', 'packages/adapters/src/ipc/transport.ts'])
})

test('only linked reviewed retries settle prior failures, with no pending siblings', async () => {
  const { outstandingHistory } = await import('../scripts/check-stage6-product.mjs')
  const failure = { runId: 'a', status: 'FAIL' }
  const retry = { runId: 'b', retryOf: 'a', status: 'FAIL' }
  const accepted = { runId: 'c', retryOf: 'b', status: 'PARTIAL' }
  assert.equal(outstandingHistory([failure, retry, accepted]), undefined)
  assert.equal(outstandingHistory([failure, retry, { ...accepted, retryOf: 'a' }]), 'FAIL')
  assert.equal(outstandingHistory([failure, retry, accepted, { runId: 'd', status: 'UNVERIFIED' }]), 'UNVERIFIED')
})

test('only a matching excluded decision can account for frozen PLAT-017 targets without SSH', async () => {
  const { decisionAxesValidator } = await import('../scripts/lib/acceptance-evidence.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { cases, certification, model } = loadRegistry()
  const item = cases.find(row => row.id === 'ACC-PLAT-017')
  const validate = decisionAxesValidator(process.cwd())
  assert.equal(item.applicability.exclusions.length, 2)
  for (const exclusion of item.applicability.exclusions) {
    const target = certification.targets.find(row => row.id === exclusion.target)
    const slot = { kind: 'excluded', exclusionCode: exclusion.code, targetId: target.id, axes: {
      modes: ['native'], hosts: [target.host], platforms: [target.platform], versions: [target.dshVersion],
      artifacts: [target.artifact], backends: [target.backends[0]], architectures: [model.axes.architectures[0]],
    } }
    assert.equal(validate(item, slot), true)
    for (const patch of [{ kind: 'mandatory' }, { kind: 'optional' }, { exclusionCode: undefined },
      { exclusionCode: 'invented' }, { axes: { ...slot.axes, versions: ['foreign'] } }]) {
      assert.equal(validate(item, { ...slot, ...patch }), false)
    }
  }
})

test('product artifact provenance rejects absent, dirty and mismatched sources before opening media', async t => {
  const { verifyProductArtifacts } = await import('../scripts/check-stage6-product.mjs')
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const candidate = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false }
  const graph = { status: 'PASS' }
  const check = () => verifyProductArtifacts(root, candidate, graph)
  assert.equal((await check()).status, 'NOT_RUN')
  const { rawManifest } = coverageFixture({ candidate, ciRunId: '123', ciAttempt: 2 }, value => sha256(JSON.stringify(value)))
  const { build, packages, provenance } = rawManifest
  const { key } = build
  const dir = join(root, '.engineering')
  const pair = join(dir, 'artifacts', 'dual', key)
  mkdirSync(pair, { recursive: true })
  writeFileSync(join(dir, 'build.json'), JSON.stringify(build))
  assert.equal((await check()).status, 'NOT_RUN')
  for (const change of [{ commit: candidate.tree }, { tree: candidate.commit }, { dirty: true }, { complete: false }]) {
    const source = { ...candidate, complete: true, ...change }
    writeFileSync(join(pair, 'manifest.json'), JSON.stringify({ build, provenance: { ...provenance, source }, isolation: { ok: true } }))
    assert.equal((await check()).status, 'UNVERIFIED')
  }
  writeFileSync(join(pair, 'manifest.json'), JSON.stringify({ ...rawManifest, build: { ...build, libDigest: key } }))
  await assert.rejects(check(), /manifest does not match the active build/)
  for (const patch of [{ artifacts: packages }, { outputs: packages }, { buildKey: key }, { key },
    { packages: [packages[0], packages[0]] },
    { packages: [...packages, packages[0]] }, { packages: [packages[0], { ...packages[1], tarball: 'scoped.tgz' }] }]) {
    writeFileSync(join(pair, 'manifest.json'), JSON.stringify({
      ...rawManifest, isolation: { ok: true }, ...patch,
    }))
    await assert.rejects(check(), /ambiguous or mismatched candidate manifest/)
  }
  writeFileSync(join(dir, 'build.json'), JSON.stringify({ key: '../other' }))
  await assert.rejects(check(), /invalid active build key/)
  assert.equal((await verifyProductArtifacts(root, { ...candidate, dirty: true }, graph)).status, 'NOT_RUN')
})

test('product candidate selects only the shared pair of this exact s66 attempt', async t => {
  const { candidatePair } = await import('../scripts/check-stage6-product.mjs')
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const candidate = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: false }
  const { rawManifest } = coverageFixture({ candidate, ciRunId: '123', ciAttempt: 2 }, value => sha256(JSON.stringify(value)))
  const { build } = rawManifest
  const engineering = join(root, '.engineering')
  const dual = join(engineering, 'artifacts', 'dual')
  const pair = join(dual, build.key)
  mkdirSync(pair, { recursive: true })
  const manifest = JSON.stringify(rawManifest)
  const shared = JSON.stringify({ ...build, manifestSha256: sha256(manifest) })
  writeFileSync(join(pair, 'manifest.json'), manifest)
  writeFileSync(join(engineering, 'build.json'), JSON.stringify(build))
  writeFileSync(join(dual, 's66-123-1.json'), shared)
  const saved = process.env
  t.after(() => { process.env = saved })
  process.env = { ...saved, GITHUB_ACTIONS: 'true', GITHUB_JOB: 's66', GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: candidate.commit }
  const check = () => candidatePair(root, candidate, { status: 'PASS' })
  await assert.rejects(check(), /missing shared pair for this attempt/)
  const stage = join(dual, 's66-123-2.json')
  writeFileSync(stage, shared)
  writeFileSync(join(engineering, 'build.json'), '{}')
  // This fixture has no isolation proof. The selected pair still cannot pass.
  assert.equal((await check()).artifacts.status, 'UNVERIFIED')
  writeFileSync(join(pair, 'manifest.json'), manifest + ' ')
  await assert.rejects(check(), /staged manifest changed/)
  writeFileSync(join(pair, 'manifest.json'), manifest)
  process.env.GITHUB_SHA = candidate.tree
  await assert.rejects(check(), /shared pair does not match the staged Linux commit/)
  process.env.GITHUB_SHA = candidate.commit
  writeFileSync(stage, shared + ' '.repeat(MAX_EVIDENCE_BYTES))
  await assert.rejects(check(), /bounded read limit/)
  process.env.GITHUB_JOB = 'verify'
  await assert.rejects(check(), /invalid active build key/)
})

test('rejects padded self-review, reserved fields and invalid review timestamps', t => {
  const root = rootWith(t)
  for (const reviewer of ['self', 'FIXTURE', ' tests/registry.test.mjs ']) {
    assert.throws(() => record(root, { review: { status: 'accepted', reviewer, time: '2026-12-14T00:01:00Z' } }), /independent reviewer/)
  }
  assert.throws(() => record(root, { __root: null }), /__root/)
  assert.throws(() => record(root, { review: { status: 'accepted', reviewer: 'independent', time: 'unknown' } }), /independent reviewer/)
})

test('only intact prior records support retries and each reopen rechecks the specification', t => {
  const root = rootWith(t)
  const prior = record(root, { review: { status: 'rejected' } })
  record(root, { retryOf: prior.runId })
  assert.equal(checkEvidence({ root }).summary.accepted, 1)
  const file = join(root, '.engineering/acceptance/runs', prior.runId + '-run.json')
  writeFileSync(file, JSON.stringify({ ...prior, __root: 'injected' }))
  const result = checkEvidence({ root })
  assert.equal(result.summary.accepted, 0)
  assert.match(result.errors[0].message, /immutable run file differ/)
  assert.match(result.errors[1].message, /existing retained run/)
  writeFileSync(file, JSON.stringify(prior))
  const model = join(root, 'scripts/acceptance/model.json')
  writeFileSync(model, readFileSync(model, 'utf8') + '\n')
  const reopened = checkEvidence({ root })
  assert.equal(reopened.summary.accepted, 0)
  assert.match(reopened.errors[0].message, /current acceptance specification/)
})

// Synthetic CI and dual-writer receipts. No production manifests or
// certification verdicts are created by the isolated verifier fixtures.
function coverageFixture(scope, blob) {
  const { commit, tree } = scope.candidate
  const inputDigest = sha256('input')
  const buildKey = artifactKey(inputDigest, { platform: 'linux', arch: 'x64', node: '24.22' })
  const libDigest = sha256('lib')
  const runtime = { node: '24.22.3', abi: '137', platform: 'linux', arch: 'x64' }
  const build = { key: buildKey, node: runtime.node, arch: runtime.arch, platform: runtime.platform, inputDigest, libDigest }
  const coreDigest = sha256('common core')
  const normalized = { memberCount: 4, comparisonDigest: coreDigest, normalizedDigest: coreDigest,
    scopedDigest: sha256('scoped files'), aliasDigest: sha256('alias files') }
  const packages = CERTIFICATION_ARTIFACTS.map((name, index) => ({
    name, version: '0.1.0', bytes: 137 + index, sha256: index === 0 ? 'd'.repeat(64) : sha256('tarball alias'),
    tarball: index === 0 ? 'scoped.tgz' : 'alias.tgz',
  }))
  const source = { version: 1, commit, tree, dirty: false, complete: true,
    sourceDigest: sha256('snapshot-v1\0' + commit + '\0' + tree + '\0diff\0') }
  const toolchain = { ...runtime, inputDigest, libDigest, flagsDigest: sha256(JSON.stringify({ ...runtime, buildKey })),
    compiler: '6.0.3', lockfileSha256: sha256('fixture lockfile\n') }
  const artifacts = packages.map(({ name, version, bytes, sha256 }, index) => ({
    name, version, bytes, tarballSha256: sha256, coreDigest,
    packageDigest: index === 0 ? normalized.scopedDigest : normalized.aliasDigest,
  }))
  const provenance = { schema: 1, source, build, toolchain, normalized: { ...normalized, coreDigest }, normalizedDigest: coreDigest,
    artifacts: Object.fromEntries(packages.map(({ name, version, bytes, sha256 }, index) =>
      [index === 0 ? 'scoped' : 'alias', { name, version, bytes, sha256 }])) }
  const manifest = { schema: 1, packages, normalized, build, provenance }
  const shards = ['darwin', 'linux', 'win32'].map(platform => {
    const observed = { platform, arch: platform === 'darwin' ? 'arm64' : 'x64', node: runtime.node, abi: runtime.abi,
      osBuild: platform === 'win32' ? winBuild : 'test build', registrySha256: sha256('sealed registry ' + platform),
      manifestSha256: blob({ ...manifest, packages: packages.map(row => ({ ...row, path: platform + '/' + row.tarball })) }) }
    const metaSha256 = blob({ schema: 1, sha: commit, tree, runId: scope.ciRunId, attempt: scope.ciAttempt, ...observed })
    return { ...observed, metaSha256, records: 80, buildKey, inputDigest, libDigest, artifacts: structuredClone(artifacts) }
  })
  const profile = 'dsh-0.2.2-rc.5'
  const plan = buildCertificationRequirements(process.cwd(), { profile })
  const verdicts = plan.targets.map(({ id }) => {
    const required = plan.requirements.filter(row => row.targetId === id).length
    return { targetId: id, status: 'PASS', certified: true, required, covered: required, missing: [], conflicts: [] }
  })
  const capability = { ok: true, counts: { SUPPORTED: 7 }, unverifiedSourceSupported: 0, errors: [],
    managedIndexSha256: sha256('isolated index reference'),
    mandatory: Object.fromEntries(MANDATORY_CAPABILITIES.map(id => [id, 'SUPPORTED'])),
    gates: Object.fromEntries(['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression'].map(id => [id, { ok: true }])) }
  const complete = { targets: 11, certified: 11, requirements: 215, covered: 215 }
  const formal = { ...complete, ok: true, capability: true, supported: 7, errors: [] }
  const coverage = { schema: 1, sha: commit, tree, runId: scope.ciRunId, attempt: scope.ciAttempt, profile,
    ...complete, shards, records: 240, capability, formal, verdicts }
  const certification = { artifactManifest: { buildKey, inputDigest, libDigest, artifacts }, verdicts }
  return { coverage, certification, candidateManifest: normalizeDualManifest('.', manifest), rawManifest: manifest }
}

function reviewFixture(readReview, root, runs, decisions, finalSigner = 'maintainer') {
  const run = runs.findLast(row => !row.revokes)
  const candidate = { commit: run.testedCommit, tree: run.runtime.testedTree, dirty: false }
  const file = join(root, 'review.json')
  mkdirSync(join(root, 'blobs'), { recursive: true })
  const blob = value => {
    const body = typeof value === 'string' ? value : JSON.stringify(value)
    writeFileSync(join(root, 'blobs', sha256(body)), body)
    return sha256(body)
  }
  const scope = { candidate, historySha256: historyDigest(runs), ciRunId: run.runtime.ciRunId, ciAttempt: run.runtime.ciAttempt }
  const { coverage, certification, candidateManifest } = coverageFixture(scope, blob)
  scope.coverageSha256 = blob(coverage)
  const decide = decisions ?? (blob => ({ cases: {
    [run.caseId]: { status: 'PASS', level: 'integration', combinations: [mandatory(run, blob('raw'))] },
  } }))
  const cases = {}
  for (const [id, decision] of Object.entries(decide(blob, scope).cases)) {
    const combinations = decision.combinations.map(slot => ({
      kind: slot.kind, targetId: slot.targetId, basis: slot.basis, axes: slot.axes,
      ...(slot.kind === 'mandatory'
        ? { verificationClass: slot.verificationClass, variant: runs.find(row => row.runId === slot.runId)?.runtime.variant }
        : slot.exclusionCode ? { exclusionCode: slot.exclusionCode } : {}),
    }))
    cases[id] = { level: decision.level, combinations }
  }
  scope.scopeSha256 = blob({ schema: 1, cases })
  const jobs = ['gate', 'releases', 'authority / windows', 'authority / posix (ubuntu-latest)', 'authority / posix (macos-latest)',
    'verify (Node 26.13.1, branch baseline)',
    ...['ubuntu-latest', 'ubuntu-22.04', 'macos-latest'].map(os => 'verify (' + os + ', group 1, Node 24.9.0)'),
    ...['darwin', 'linux', 'win32'].flatMap(platform =>
      ['platform safety scaffold (' + platform + ')', 's66 distribution certification (' + platform + ')'])]
    .map((name, index) => ({ name, databaseId: index + 1, status: 'completed', conclusion: 'success' }))
  const details = { total_count: jobs.length, jobs: jobs.map(job => ({
    id: job.databaseId, name: job.name, run_id: Number(scope.ciRunId), run_attempt: scope.ciAttempt,
    status: 'completed', conclusion: 'success', head_sha: candidate.commit,
    labels: [job.name.includes('windows') || job.name.includes('win32') ? 'windows-2025'
      : job.name.includes('macos') || job.name.includes('darwin') ? 'macos-latest'
        : job.name.includes('22.04') ? 'ubuntu-22.04' : 'ubuntu-latest'],
  })) }
  const ci = { databaseId: Number(scope.ciRunId), attempt: scope.ciAttempt, headSha: candidate.commit,
    workflowName: 'CI', conclusion: 'success', status: 'completed', event: 'workflow_dispatch', headBranch: 'develop',
    url: 'https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/' + scope.ciRunId, jobs }
  const { companionRoster, ...outcome } = decide(blob, scope, details)
  const identities = { source: 'external review roster', finalSigner, scope,
    ...(companionRoster ? { companions: companionRoster } : {}),
    executions: runs.map(row => ({ runId: row.runId, executor: row.executor, reviewer: row.review.reviewer ?? null,
      recordSha256: sha256(JSON.stringify(row)), provenance: 'external personnel record ' + row.runId })) }
  const identitySha256 = blob(identities)
  const review = {
    schema: 1, candidate, historySha256: scope.historySha256, waivers: [], openIssues: [],
    ci: { commit: candidate.commit, tree: candidate.tree, gate: 'success', runId: scope.ciRunId,
      attempt: scope.ciAttempt, evidenceSha256: blob(ci), jobsSha256: blob(details), coverageSha256: scope.coverageSha256 },
    finalSigner: identities.finalSigner, identitySha256, scopeSha256: scope.scopeSha256, ...outcome,
  }
  const decisionsSha256 = sha256(JSON.stringify([review.hostGraphDigest, review.cases, review.obligations]))
  review.reviews = Object.fromEntries(['architecture', 'security', 'hosts', 'evidence'].map(domain => {
    const reviewer = 'review-' + domain
    const reportSha256 = blob({ scope, domain, status: 'PASS', reviewer, decisionsSha256, identitySha256, finding: 'reviewed' })
    return [domain, { status: 'PASS', reviewer, reportSha256 }]
  }))
  const verify = (changes = {}, history = runs, local = certification, pair = candidateManifest) => {
    const body = JSON.stringify({ ...review, ...changes })
    writeFileSync(file, body)
    return readReview(file, sha256(body), candidate, history, local, pair)
  }
  return { ci, details, review, identities, verify, blob, file, candidate, coverage, certification, candidateManifest }
}

test('review attachments pin a single gate and exclude execution identities across combinations', async t => {
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = recordEvidence({ root, input: sealedInput(root) })
  const { ci, details, review, identities, verify, blob, file, candidate } = reviewFixture(readReview, root, [run])
  assert.deepEqual(verify(), review)
  assert.throws(() => readReview(file, 'a'.repeat(64), candidate, [run]), /review digest/)
  assert.throws(() => verify({}, []), /history mismatch/)
  for (const history of [
    [],
    [{ ...run, testedCommit: commitOf(root, 'HEAD~1') }],
    [{ ...run, runtime: { ...run.runtime, ciRunId: '124' } }],
    [{ ...run, runtime: { ...run.runtime, ciAttempt: 1 } }],
  ]) {
    assert.throws(() => verify({ historySha256: historyDigest(history) }, history), /no evidence for this candidate/)
  }
  const [gate] = ci.jobs
  for (const jobs of [[], [gate, { ...gate, conclusion: 'failure' }], [...ci.jobs, gate], [gate],
    ci.jobs.slice(1), ci.jobs.slice(0, -1), [...ci.jobs, { name: 'other', conclusion: 'skipped' }]]) {
    assert.throws(() => verify({ ci: { ...review.ci, evidenceSha256: blob({ ...ci, jobs }) } }), /gate receipt/)
  }
  const win = details.jobs.find(row => row.name === 'authority / windows')
  for (const change of [{ run_id: 124 }, { run_attempt: 1 }, { head_sha: 'c'.repeat(40) }, { labels: ['windows-latest'] },
    { status: 'queued' }, { conclusion: 'skipped' }, { name: 'missing' }]) {
    const mixed = { ...details, jobs: details.jobs.map(job => job === win ? { ...job, ...change } : job) }
    assert.throws(() => verify({ ci: { ...review.ci, jobsSha256: blob(mixed) } }), /gate receipt/)
  }
  for (const change of [{ attempt: 1 }, { attempt: '2' }, { headSha: 'a'.repeat(40) }, { databaseId: 456 },
    { workflowName: 'S6-R' }, { event: 'push' }, { headBranch: 'other' }, { url: 'other' }]) {
    assert.throws(() => verify({ ci: { ...review.ci, evidenceSha256: blob({ ...ci, ...change }) } }), /gate receipt/)
  }
  for (const change of [{ attempt: undefined }, { attempt: '2' }, { runId: '0123' }, { runId: 123 }]) {
    assert.throws(() => verify({ ci: { ...review.ci, ...change } }), /same-commit gate/)
  }
  assert.throws(() => verify({ ci: { ...review.ci, attempt: 3, evidenceSha256: blob({ ...ci, attempt: 3 }) } }), /gate receipt/)
  assert.throws(() => verify({ cases: { other: { combinations: [{ executor: run.review.reviewer.toUpperCase() }] } } }), /executor cannot/)
  assert.throws(() => verify({ reviews: { ...review.reviews, hosts: { ...review.reviews.hosts, reviewer: 'self' } } }), /independent review/)
  assert.throws(() => verify({ reviews: { ...review.reviews, hosts: review.reviews.architecture } }), /independent review/)
  assert.throws(() => verify({ cases: { other: { status: 'PASS' } } }), /independent review/)
  assert.throws(() => verify({ signature: 'approved' }), /signer/)
  for (const change of [{ source: '' }, { executions: [] }, { scope: { ...identities.scope, ciAttempt: 1 } },
    ...[{ executor: 'unverified' }, { reviewer: run.executor }, { provenance: '' }, { recordSha256: 'b'.repeat(64) }]
      .map(change => ({ executions: [{ ...identities.executions[0], ...change }] }))]) {
    assert.throws(() => verify({ identitySha256: blob({ ...identities, ...change }) }), /identity/)
  }
  writeFileSync(join(root, 'blobs', review.reviews.hosts.reportSha256), 'replaced')
  assert.throws(() => verify(), /attachment mismatch/)
})

// These receipts exercise the acceptance tooling in isolated temporary Git
// repositories. They never populate the workspace product evidence store.
const sealedInput = (root, changes = {}) => input(root, {
  executor: 'operator-A', ...changes, runtime: {
    ...input(root).runtime, ciRunId: '123', ciAttempt: 2, build: 'test build', variant: CERTIFICATION_ARTIFACTS[0], ...changes.runtime,
  },
})
const withdrawal = (root, prior, changes = {}) => {
  const runId = randomUUID()
  const event = {
    schema: 1, runId, revokes: prior.runId, originalSha256: sha256(JSON.stringify(prior)),
    reason: 'Incorrect witness attachment', executor: prior.executor,
    review: { status: 'revoked', reviewer: 'independent-auditor', time: '2026-12-15T00:01:00Z' },
    ...changes,
  }
  const report = JSON.stringify({ ...event, finding: 'Witness from the wrong process' })
  writeFileSync(join(root, '.engineering/acceptance/runs', runId + '-revocation.json'), report)
  return { ...event, reportSha256: sha256(report) }
}

test('recovery and correction require the same compact original as the immutable copy', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const prior = recordEvidence({ root, input: sealedInput(root) })
  const file = join(root, '.engineering/acceptance/runs', prior.runId + '-run.json')
  const original = readFileSync(file)
  writeFileSync(file, JSON.stringify(prior, null, 4))
  assert.equal(verifiedProductHistory({ root }).historySha256, historyDigest([prior]))
  const nested = { ...prior, runtime: Object.fromEntries(Object.entries(prior.runtime).reverse()) }
  writeFileSync(file, JSON.stringify(nested))
  assert.throws(() => verifiedProductHistory({ root }), /immutable run file differ/)
  const reordered = Object.fromEntries(Object.entries(prior).reverse())
  assert.notEqual(sha256(JSON.stringify(reordered)), sha256(JSON.stringify(prior)))
  writeFileSync(file, JSON.stringify(reordered))
  const input = withdrawal(root, prior)
  const destination = join(root, 'archive')
  assert.throws(() => recordEvidence({ root, input }), /immutable run file differ/)
  assert.throws(() => transfer({ root, sources: [{ path: root }], destination }), /immutable run file differ/)
  assert.equal(existsSync(destination), false)
  writeFileSync(file, original)
  recordEvidence({ root, input })
  assert.equal(verifiedProductHistory({ root }).historySha256, historyDigest([prior, input]))
})

test('revocations preserve original records, require a new observation and block unlinked or cross-combination retries', async t => {
  const root = rootWith(t)
  const save = input => recordEvidence({ root, input })
  const prior = save(sealedInput(root))
  const bytes = () => [prior.evidencePath, prior.envelopePath, '.engineering/acceptance/runs/' + prior.runId + '-run.json']
    .map(name => sha256(readFileSync(join(root, name))))
  const before = bytes()
  const revoked = withdrawal(root, prior)
  for (const change of [{ reason: ' ' }, { executor: 'other' }, { originalSha256: 'a'.repeat(64) },
    { review: { ...revoked.review, reviewer: 'OPERATOR-A' } }, { review: { ...revoked.review, reviewer: 'self' } },
    { review: { ...revoked.review, time: '2026-11-14T00:01:00Z' } }]) {
    assert.throws(() => save(withdrawal(root, prior, change)), /revocation/)
  }
  assert.throws(() => save({ ...revoked, reportSha256: 'a'.repeat(64) }), /revocation/)
  assert.throws(() => save(sealedInput(root, { retryOf: prior.runId })), /accepted run/)
  save(revoked)
  assert.deepEqual(bytes(), before)
  assert.equal(checkEvidence({ root }).summary.accepted, 0)
  assert.equal(checkEvidence({ root }).summary.revoked, 1)
  assert.throws(() => save(withdrawal(root, prior)), /revocation/)
  const link = { retryOf: prior.runId, correctionOf: revoked.runId, time: '2026-12-16T00:00:00Z',
    review: { status: 'accepted', reviewer: 'fresh-reviewer', time: '2026-12-16T00:01:00Z' } }
  for (const change of [{ correctionOf: randomUUID() }, { retryOf: null }, { time: prior.time },
    { runtime: { ciAttempt: 3 } }, { runtime: { variant: 'different-product' } }]) {
    assert.throws(() => save(sealedInput(root, { ...link, ...change })), /correction|retry/)
  }
  assert.throws(() => save(sealedInput(root)), /correction/)
  const retest = save(sealedInput(root, { ...link, review: { status: 'rejected' } }))
  const accepted = save(sealedInput(root, { retryOf: retest.runId, time: '2026-12-17T00:00:00Z',
    review: { status: 'accepted', reviewer: 'fresh-reviewer', time: '2026-12-17T00:01:00Z' } }))
  const result = checkEvidence({ root })
  assert.deepEqual(result.errors, [])
  assert.deepEqual([result.summary.accepted, result.summary.revoked, result.summary.rejected], [1, 1, 1])
  assert.deepEqual(readEvidenceRegistry(root).runs, [prior, revoked, retest, accepted])
  assert.deepEqual(bytes(), before)
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const path = join(root, 'export')
  const { indexSha256: digest } = transfer({ root, sources: [{ path: root }], destination: path })
  const restore = destination => transfer({ root, importing: true, sources: [{ path, digest }], destination })
  assert.deepEqual(restore(join(root, 'restored')), { runs: 4, indexSha256: digest })
  writeFileSync(join(path, 'runs', revoked.runId + '-revocation.json'), '{}')
  assert.throws(() => restore(join(root, 'bad')), /digest/)
})

test('empty published indexes, CI identity splicing and cross-attempt transfers are rejected', async t => {
  const root = rootWith(t)
  assert.throws(() => [...indexRuns('.', '{"schema":1,"runs":[]}')], /invalid evidence index/)
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const save = input => recordEvidence({ root, input })
  for (const runtime of [{ ciAttempt: '2' }, { ciAttempt: 0 }, { ciRunId: '0123' }, { ciRunId: 123 }]) {
    assert.throws(() => save(sealedInput(root, { runtime })), /CI identity/)
  }
  const proof = sealedInput(root)
  assert.throws(() => save({ ...proof, executor: 'independent-reviewer' }), /identity|independent/)
  assert.throws(() => save({ ...proof, executor: 'operator-b' }), /identity/)
  assert.throws(() => save({ ...proof, verificationClass: 'host-runtime' }), /identity/)
  assert.throws(() => save({ ...proof, runtime: { ...proof.runtime, ciAttempt: 3 } }), /identity/)
  save(proof)
  const path = join(root, 'export')
  const ci = { commit: proof.testedCommit, runId: '123', attempt: 2 }
  const exportBound = ci => transfer({ root, sources: [{ path: root }], destination: path, ci })
  for (const change of [{ attempt: 1 }, { runId: '124' }, { commit: 'a'.repeat(40) }]) {
    assert.throws(() => exportBound({ ...ci, ...change }), /CI identity/)
  }
  const { indexSha256: digest } = exportBound(ci)
  const restore = ci => transfer({ root, sources: [{ path, digest }], importing: true, destination: join(root, 'restore'), ci })
  assert.throws(() => restore({ ...ci, attempt: 3 }), /CI identity/)
  save(sealedInput(root, { runtime: { ciAttempt: 3 } }))
  assert.throws(() => transfer({ root, sources: [{ path: root }], destination: join(root, 'mixed') }), /CI identity/)
  assert.deepEqual(restore(ci), { runs: 1, indexSha256: digest })
})

test('old candidates and other CI attempts remain in history without settling or blocking this attempt', async t => {
  const { productHistory, outstandingHistory, assertionReport } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const first = sealedInput(root, { review: { status: 'rejected' } })
  git(root, 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'Next candidate')
  const second = sealedInput(root, { review: { status: 'pending' }, runtime: { ciAttempt: 1 } })
  const current = sealedInput(root)
  const candidate = { commit: current.testedCommit, tree: current.runtime.testedTree, dirty: false }
  const cert = { artifactManifest: { artifacts: [{ name: current.runtime.variant, tarballSha256: current.runtime.artifactSha256 }] } }
  const ci = { runId: '123', attempt: 2 }
  const runs = [first, second, current]
  const project = rows => productHistory(rows, candidate, cert, ci)
  const history = project(runs)
  assert.deepEqual(history.map(row => row.currentCandidate), [false, false, true])
  assert.equal(outstandingHistory(history), undefined)
  const item = JSON.parse(readFileSync(join(root, 'scripts/acceptance/cases/case.json')))[0]
  const byId = new Map(runs.map(run => [run.runId, run]))
  const assertions = assertionReport(item, 'PARTIAL', history, byId)
  assert.deepEqual(assertions[0].observations.map(row => row.current), [false, false, true])
  const revoked = withdrawal(root, current)
  assert.equal(outstandingHistory(project([...runs, revoked])), 'UNVERIFIED')
  const replacement = sealedInput(root, { retryOf: current.runId, correctionOf: revoked.runId })
  assert.equal(outstandingHistory(project([...runs, revoked, replacement])), undefined)
  const sibling = sealedInput(root, { review: { status: 'pending' } })
  assert.equal(outstandingHistory(project([...runs, revoked, replacement, sibling])), 'UNVERIFIED')
  const failed = sealedInput(root, { review: { status: 'rejected' } })
  failed.assertionObjects[0].result = 'fail'
  assert.equal(outstandingHistory(project([...runs, failed])), 'FAIL')
})

const mandatory = (run, raw) => ({
  kind: 'mandatory', basis: 'observed applicable combination', targetId: run.targetId, axes: run.axes,
  executor: run.executor, reviewer: run.review.reviewer, runId: run.runId, verificationClass: run.verificationClass,
  ...(run.runtime.artifactSha256 ? { artifactSha256: run.runtime.artifactSha256 } : {}),
  observations: run.assertionObjects.map((row, index) => ({
    index, actualSha256: sha256(row.actual), rawSha256: raw, absenceSha256: raw,
  })),
})

function governanceEvidence(root, item) {
  const runtime = { hostRun: 'isolated-node-test', cpuArch: process.arch, build: process.version, variant: 'governance',
    testedTree: treeOf(root), nonArtifactReason: 'GOV-008 unit gate', ciRunId: '123', ciAttempt: 2 }
  const run = input(root, { executor: 'operator', spec: item.id + ': ' + item.title,
    caseId: item.id, verificationClass: 'shared-logic', stage: 'stage-6', targetId: null, axes: {},
    runtime, entry: item.evidence.tests[0], reproduction: 'node --test --test-reporter=tap tests/check-acceptance.test.mjs' })
  const original = JSON.parse(readFileSync(join(root, run.envelopePath)))
  const identity = { ...original, entry: run.entry, caseId: item.id }
  delete identity.sha256
  const events = readFileSync(join(root, run.evidencePath), 'utf8').trim().split('\n').map(JSON.parse)
  run.assertionObjects = item.verification.assertions.map(({ expect, effect }, i) => {
    const event = events[i * 2]
    const actual = i === 0 ? 'zero errors' : 'ten independent rejection diagnostics'
    Object.assign(event, { expect, actual, output: actual, effect })
    return { expected: expect, actual, result: 'pass' }
  })
  run.assertions = run.assertionObjects.map(row => 'EXPECTED: ' + row.expected + ' => ACTUAL: ' + row.actual)
  const body = events.map(event => JSON.stringify({ ...event, ...identity })).join('\n')
  const envelope = JSON.stringify({ ...identity, sha256: sha256(body) })
  writeFileSync(join(root, run.evidencePath), body)
  writeFileSync(join(root, run.envelopePath), envelope)
  return { ...run, evidenceSha256: sha256(body), envelopeSha256: sha256(envelope) }
}

test('GOV-008 accepts only the independent unit observations of the complete registry and ten isolated failures', async t => {
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { productHistory, verifyCombinations, readReview } = await import('../scripts/check-stage6-product.mjs')
  const item = loadRegistry().cases.find(row => row.id === 'ACC-GOV-008')
  const root = rootWith(t)
  writeFileSync(join(root, 'scripts/acceptance/cases/case.json'), JSON.stringify([item]))
  git(root, 'add', 'scripts')
  git(root, 'commit', '--no-gpg-sign', '-qm', 'Frozen GOV-008 fixture')
  const evidence = governanceEvidence(root, item)
  for (const change of [{ entry: 'tests/other.mjs' }, { axes: { hosts: ['web'] } }, { stage: 'ci' },
    { targetId: 'CT-web-darwin-rc5' }, { verificationClass: 'host-runtime' }]) {
    assert.throws(() => recordEvidence({ root, input: { ...evidence, ...change } }), /governance scope/)
  }
  const run = recordEvidence({ root, input: evidence })
  const summary = checkEvidence({ root }).summary
  assert.deepEqual([summary.accepted, summary.sharedLogicCases, summary.coveredCases, summary.certification], [1, 1, 0, false])

  // A real TAP transcript from the named positive and each isolated fault.
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const pattern = '^(?:complete registry|rejects (?:a dropped case|a removed obligation|tampered frozen|a dangling obligation|a missing implementation|deny assertions|runtime evidence claims|cross-platform inference|a missing mandatory|a stale traceability))'
  const tap = execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, run.entry],
    { encoding: 'utf8', env, timeout: 60_000 })
  const check = log => reviewFixture(readReview, root, [run], blob => ({
    cases: { [item.id]: { status: 'PASS', level: 'unit', combinations: [mandatory(run, blob(log))] } },
  }))
  const { verify, candidate } = check(tap)
  const review = verify()
  const history = productHistory([run], candidate, {}, review.ci)
  const decision = review.cases[item.id]
  assert.equal(verifyCombinations(item, decision, [run], history), true)
  assert.equal(verifyCombinations(item, { ...decision, level: 'e2e' }, [run], history), false)
  assert.equal(verifyCombinations({ ...item, id: 'ACC-GOV-009' }, decision, [run], history), false)
  const diagnostics = tap.split(/\r?\n/u).filter(line => line.startsWith('# {"caseId":"ACC-GOV-008"'))
  assert.equal(diagnostics.length, 11)
  for (const line of diagnostics) assert.throws(() => check(tap.replace(line, '')).verify(), /GOV-008/)
  for (const invalid of [run.entry, tap.replace('INV-NOPE-999', 'wrong'), tap.replaceAll('complete registry passes the acceptance gate', 'unrelated test'), tap.replace('# fail 0', '# fail 1'),
    tap.replace('"errors":[]', '"errors":["unexpected"]'), tap.replace(diagnostics[0], diagnostics[1])]) {
    assert.throws(() => check(invalid).verify(), /GOV-008/)
  }
})

test('RDR-01 limits only the exact Linux Desktop scope with a separately reviewed receipt and leaves three assertions NOT_RUN', async t => {
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { limitedDecision, assertionReport, obligationStatus, readReview } = await import('../scripts/check-stage6-product.mjs')
  const item = loadRegistry().cases.find(row => row.id === 'ACC-HOST-012')
  const root = rootWith(t)
  const other = sealedInput(root)
  const followUp = { owner: 'host-operator', action: 'validate both modes on official Linux media' }
  const reviewer = 'host-auditor'
  const make = change => reviewFixture(readReview, root, [other], (blob, scope) => {
    const slot = { kind: 'excluded', basis: 'no-official-linux-desktop-artifact', targetId: item.targets[0], axes: item.applicability }
    const basisSha256 = blob({ scope, caseId: item.id, ruling: 'RDR-01', basis: slot.basis, targetId: slot.targetId,
      axes: slot.axes, reviewer, followUp, source: 'inventory', finding: 'no Linux Desktop media', ...change })
    return { cases: { [item.id]: { status: 'LIMITED', ruling: 'RDR-01', level: 'manual', reviewer, followUp,
      combinations: [{ ...slot, basisSha256 }] } } }
  })
  const decision = make().verify().cases[item.id]
  assert.equal(limitedDecision(item, decision, []), true)
  assert.equal(limitedDecision(item, decision, [{ caseId: item.id, currentCandidate: false }]), true)
  assert.equal(limitedDecision(item, decision, [{ caseId: item.id, status: 'FAIL' }]), false)
  assert.equal(limitedDecision(item, decision, [{ caseId: item.id, status: 'PARTIAL' }]), false)
  assert.equal(limitedDecision({ ...item, id: 'ACC-HOST-019' }, decision, []), false)
  for (const change of [{ source: '' }, { finding: '' }, { axes: {} }, { reviewer: 'unrelated' }, { ruling: 'other' }]) {
    assert.throws(() => make(change).verify(), /limitation receipt/)
  }
  const slot = decision.combinations[0]
  for (const change of [{ followUp: null }, { status: 'PASS' }, { reviewer: 'self' }, { ruling: undefined }, { combinations: [] },
    ...[{ targetId: 'CT-desktop-darwin-rc5' }, { kind: 'optional' }, { runId: randomUUID() }, { basisSha256: undefined },
      ...Object.keys(slot.axes).map(axis => ({ axes: { ...slot.axes, [axis]: [] } }))]
      .map(patch => ({ combinations: [{ ...slot, ...patch }] }))]) {
    assert.equal(limitedDecision(item, { ...decision, ...change }, []), false)
  }
  assert.deepEqual(assertionReport(item, 'LIMITED', [], new Map()).map(row => row.status), Array(3).fill('NOT_RUN'))
  const linked = [{ id: item.id, status: 'LIMITED' }, { id: 'other', status: 'PASS' }]
  const basis = { status: 'LIMITED', ruling: 'RDR-01', limitedBy: item.id, evidenceSha256: slot.basisSha256 }
  for (const id of ['VOR-08', 'CD-A05']) {
    assert.equal(obligationStatus(id, basis, linked), 'LIMITED')
    assert.equal(obligationStatus(id, { ...basis, status: 'PASS' }, linked), 'UNVERIFIED')
    assert.equal(obligationStatus(id, basis, linked.concat({ id: 'another', status: 'NOT_RUN' })), 'UNVERIFIED')
  }
  assert.equal(obligationStatus('VOR-01', basis, linked), 'UNVERIFIED')
})

test('a formal review pins the entire T1 inventory and its exact UTF-8 bytes before observing results', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { readStage6Inventory, readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope } = stage6ProductTrace()
  const original = JSON.stringify(scope)
  assert.deepEqual(readStage6Inventory(original).scope, scope)
  assert.throws(() => readStage6Inventory(original + '\n'), /inventory bytes/)
  const omitted = structuredClone(scope)
  omitted.cases['ACC-HOST-002'].combinations.pop()
  assert.throws(() => readStage6Inventory(JSON.stringify(omitted)), /inventory differs/)
  const root = rootWith(t)
  const run = sealedInput(root)
  const { review, candidate, file } = reviewFixture(readReview, root, [run])
  const specified = { ...candidate, spec: sha256('acceptance specification') }
  const body = JSON.stringify({ ...review, candidate: specified })
  writeFileSync(file, body)
  assert.throws(() => readReview(file, sha256(body), specified, [run]), /inventory differs/)
})

// Assemble only the independent verifier's in-memory inputs. These fixtures
// never append runs to the product registry or supply formal trust.
function plannedRuns(base, item, plan) {
  return plan.combinations.filter(slot => slot.kind === 'mandatory').map(slot => {
    const runId = randomUUID()
    return { ...base, runId, caseId: item.id, stage: 'stage-6', targetId: slot.targetId, axes: slot.axes,
      verificationClass: slot.verificationClass,
      runtime: { ...base.runtime, hostRun: runId, cpuArch: slot.axes.platforms[0] === 'darwin' ? 'arm64' : 'x64',
        build: slot.axes.platforms[0] === 'win32' ? winBuild : base.runtime.build,
        variant: slot.variant, artifactSha256: slot.variant === CERTIFICATION_ARTIFACTS[0] ? 'd'.repeat(64) : sha256('tarball alias') },
      assertionObjects: item.verification.assertions.map(a => ({ actual: a.expect, result: 'pass' })) }
  })
}

test('only HOST-002 and HOST-014 can exclude both missing Linux Desktop modes while retaining the other Desktop runs', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview, verifyCombinations, verifyScope } = await import('../scripts/check-stage6-product.mjs')
  const { scope: inventory } = stage6ProductTrace()
  const root = rootWith(t)
  const base = sealedInput(root)
  const followUp = { owner: 'desktop-operator', action: 'repeat on official Linux media when available' }
  for (const item of loadRegistry().cases.filter(row => ['ACC-HOST-002', 'ACC-HOST-014'].includes(row.id))) {
    const plan = inventory.cases[item.id]
    const runs = plannedRuns(base, item, plan)
    const make = (change, reviewer = 'desktop-auditor') => reviewFixture(readReview, root, runs, (blob, scope) => {
      let index = 0
      const combinations = plan.combinations.map(slot => {
        if (slot.kind === 'mandatory') {
          const run = runs[index++]
          return { ...mandatory(run, blob(run.runId)), basis: slot.basis }
        }
        const status = 'NOT_RUN'
        const basisSha256 = blob({ scope, caseId: item.id, targetId: slot.targetId, axes: slot.axes, basis: slot.basis,
          reviewer, followUp, status, source: 'external inventory', finding: 'no official Linux Desktop package', ...change })
        return { ...slot, reviewer, followUp, status, basisSha256 }
      })
      return { cases: { [item.id]: { level: plan.level, status: 'PASS', combinations } } }
    })
    const { cases } = make().verify()
    const decision = cases[item.id]
    const slots = decision.combinations
    const history = runs.map(({ runId }) => ({ caseId: item.id, runId, status: 'PARTIAL' }))
    const verify = combinations => verifyCombinations(item, { ...decision, combinations }, runs, history)
    assert.equal(verify(slots), true)
    const required = { schema: 1, cases: { [item.id]: plan } }
    assert.equal(verifyScope(required, [item], cases, runs), true)
    assert.equal(runs.length, 8)
    assert.deepEqual(slots.filter(row => row.kind === 'excluded').map(row => row.status), ['NOT_RUN', 'NOT_RUN'])
    for (const slot of slots) {
      const combinations = slots.filter(row => row !== slot)
      assert.equal(verifyScope(required, [item], { [item.id]: { ...decision, combinations } }, runs), false)
      assert.equal(verify(combinations), false)
    }
    const first = slots.find(row => row.kind === 'excluded')
    for (const change of [{ status: 'PASS' }, { exclusionCode: 'no-linux' }, { kind: 'optional' }, { reviewer: 'self' },
      { followUp: {} }, { runId: runs[0].runId }, { targetId: 'CT-desktop-darwin-rc5' },
      { basis: 'not selected' }, { axes: { ...first.axes, backends: ['flock'] } }]) {
      assert.equal(verify(slots.map(row => row === first ? { ...row, ...change } : row)), false)
    }
    for (const change of [{ scope: {} }, { caseId: 'ACC-HOST-012' }, { status: 'PASS' }, { source: '' }, { finding: '' },
      { reviewer: 'unrelated' }, { axes: first.axes }, { followUp: {} }]) {
      assert.throws(() => make(change).verify(), /Linux Desktop exclusion receipt/)
    }
    assert.throws(() => make({}, base.executor).verify(), /executor cannot review/)
    assert.throws(() => make({}, 'maintainer').verify(), /invalid final signer/)
  }
})

const winBuild = 'Windows_NT 10.0.26100'
const expectedTuiSha256 = 'f289a94805d4e233c64ff5faa3be3dc2f3652581bf73f0f906182ec3a7449ba3'

// Isolated verifier inputs only. Re-seal altered originals so tests exercise
// their content as well as byte binding to the reviewed execution.
function receiptTranscript(run, alter) {
  const { runId, caseId, specCommit, testedCommit, stage, entry, targetId, runtime, axes, executor,
    verificationClass, correctionOf, retryOf, time } = run
  const event = { runId, caseId, specCommit, testedCommit, stage, entry, targetId, runtime, axes, executor,
    verificationClass, correctionOf, retryOf, time, observer: 'external-auditor', result: 'pass', output: 'observed' }
  const rows = []
  const add = (expect, value) => rows.push({ ...event, kind: 'identity', expect,
    actual: typeof value === 'string' ? value : JSON.stringify(value) })
  if (axes.hosts[0] === 'tui') {
    add('exact TUI npm tarball identity', { name: '@deepseek-harness-tui/dsh-tui', version: '0.20.2',
      integrity: 'sha512-' + Buffer.from(TUI_NPM_INTEGRITY_SHA512, 'hex').toString('base64'),
      tarballSha256: expectedTuiSha256, sourcePin: TUI_ADAPTATION_BASELINE, source: 'verified' })
    add('DSH backend package version', '0.2.2-rc.5')
    add('TUI entry', 'bin/dsh-tui.js')
  } else if (caseId.startsWith('ACC-PLAT-')) {
    add('Windows runner', { job: 's66', runId: runtime.ciRunId, attempt: runtime.ciAttempt, platform: 'win32',
      arch: runtime.cpuArch, osBuild: runtime.build, system: 'Microsoft Windows Server 2025 Datacenter' })
    const backend = axes.backends[0]
    if (caseId === 'ACC-PLAT-017') add('Windows initiator', backend === 'openssh'
      ? { backend, entry: 'System32/OpenSSH/ssh.exe' } : { backend, kernel: '6.6.87.2-microsoft-standard-WSL2' })
  }
  for (const assertion of run.assertionObjects) rows.push({ ...event, ...assertion, kind: 'state' })
  const body = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  return alter ? alter(body, run) : body
}

function receiptFixtures(readReview, root, runs, change = {}, companion, alter) {
  const { caseId } = runs[0]
  const originals = new Map(runs.map(run => [run.runId, receiptTranscript(run, alter)]))
  runs = runs.map(run => ({ ...run, evidenceSha256: sha256(originals.get(run.runId)) }))
  return reviewFixture(readReview, root, runs, (blob, scope, details) => {
    const combinations = runs.map(run => {
      const slot = mandatory(run, blob('observations for ' + run.runId))
      const { axes, runtime, targetId, runId } = run
      const binding = { scope, caseId, runId, targetId, axes, executor: run.executor, reviewer: run.review.reviewer,
        hostRun: runtime.hostRun, recordSha256: sha256(JSON.stringify(run)), source: 'external logs',
        finding: 'observed installed component', rawSha256: blob(originals.get(runId)) }
      if (axes.hosts[0] === 'tui') {
        slot.receiptSha256 = blob({ ...binding, hostVersion: 'tui-0.20.2', dshVersion: 'dsh-0.2.2-rc.5',
          packageName: '@deepseek-harness-tui/dsh-tui', integrity: 'sha512-' + Buffer.from(TUI_NPM_INTEGRITY_SHA512, 'hex').toString('base64'),
          entry: 'bin/dsh-tui.js', backend: { id: 'tui-dsh-backend', actual: '0.2.2-rc.5', result: 'pass' }, ...(!companion && change) })
      } else if (caseId.startsWith('ACC-PLAT-')) {
        const jobName = 's66 distribution certification (win32)'
        const lane = caseId === 'ACC-PLAT-017' ? axes.backends[0] === 'openssh'
          ? { name: 'B', entry: 'System32/OpenSSH/ssh.exe' } : { name: 'C', wslVersion: 2 } : undefined
        slot.receiptSha256 = blob({ ...binding, runner: 'windows-2025', jobId: details?.jobs.find(row => row.name === jobName).id,
          jobName, platform: 'win32', osBuild: winBuild, cpuArch: 'x64', system: 'Microsoft Windows Server 2025 Datacenter',
          lane, ...change })
      }
      if (change.omit) delete slot.receiptSha256
      return slot
    })
    const decision = { level: 'integration', status: 'PASS', combinations }
    const cases = { [caseId]: decision }
    if (!companion) return { cases }
    const companionRoster = [companionFixture(blob, scope, runs[0], decision, companion, change)]
    return { cases, companionRoster }
  })
}

function companionFixture(blob, scope, run, decision, companion, change = {}, hostRun = 'other host') {
  const { caseId } = run
  const executor = 'other operator'
  const reviewer = 'other auditor'
  const desktop = companion === 'desktop'
  const keys = desktop ? ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] : ['denial', 'absence']
  const observations = Object.fromEntries(keys.map(key =>
    [key, { actual: 'observed ' + key, rawSha256: blob('retained output ' + key) }]))
  decision.companionSha256 = blob({ scope, caseId, companion, runId: run.runId, recordSha256: sha256(JSON.stringify(run)),
    hostRun, executor, reviewer, source: 'manual observation roster', finding: 'observed separately',
    host: desktop ? 'desktop' : run.axes.hosts[0], version: desktop ? 'dsh-0.2.2-rc.5' : companion,
    platform: run.axes.platforms[0], mode: run.axes.modes[0], variant: run.runtime.variant,
    artifactSha256: run.runtime.artifactSha256, cpuArch: run.runtime.cpuArch, osBuild: run.runtime.build,
    kind: desktop ? 'manual' : 'deny', observations, ...change })
  return { caseId, hostRun, executor, reviewer, receiptSha256: decision.companionSha256,
    provenance: 'independent roster' }
}

test('windows-2025 substitution requires the actual product job, OS, package run and distinct B and WSL2 originals', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope } = stage6ProductTrace()
  const root = rootWith(t)
  const base = sealedInput(root)
  for (const item of loadRegistry().cases.filter(row => ['ACC-PLAT-004', 'ACC-PLAT-012', 'ACC-PLAT-017'].includes(row.id))) {
    const runs = plannedRuns(base, item, scope.cases[item.id])
    const check = change => receiptFixtures(readReview, root, runs, change).verify()
    assert.ok(check())
    for (const change of [{ omit: true }, { runner: 'windows-latest' }, { jobId: 3 }, { jobName: 'authority / windows' },
      { scope: {} }, { targetId: null }, { axes: {} }, { caseId: 'ACC-PLAT-005' }, { runId: randomUUID() },
      { recordSha256: sha256('other') }, { platform: 'linux' }, { system: 'Windows 11' }, { osBuild: 'unknown' },
      { cpuArch: 'arm64' }, { lane: { name: 'C', wslVersion: 1 } }]) {
      assert.throws(() => check(change), /receipt|lane/)
    }
    if (item.id === 'ACC-PLAT-017') {
      const shared = sha256('runtime output for ' + runs[0].runId)
      assert.throws(() => check({ rawSha256: shared }), /shared B\/C/)
    }
  }
})

test('TUI companions pin the npm entry and real DSH backend for both CT and non-CT runs', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope } = stage6ProductTrace()
  const root = rootWith(t)
  for (const item of loadRegistry().cases.filter(row => ['ACC-HOST-003', 'ACC-CORE-013'].includes(row.id))) {
    const run = plannedRuns(sealedInput(root), item, scope.cases[item.id]).find(row => row.axes.hosts[0] === 'tui')
    const check = change => receiptFixtures(readReview, root, [run], change).verify()
    assert.ok(check())
    for (const change of [{ omit: true }, { hostVersion: 'tui-0.20.1' }, { dshVersion: 'dsh-0.2.3-alpha.4' },
      { packageName: 'source' }, { entry: 'other' }, { integrity: 'source' }, { backend: { actual: '0.20.2' } },
      { rawSha256: undefined }, { hostRun: 'borrowed' }, { source: '' }]) {
      assert.throws(() => check(change), /receipt|attachment/)
    }
  }
})

test('run receipt transcripts must contain same-execution TUI and Windows observations', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope } = stage6ProductTrace()
  const root = rootWith(t)
  const base = sealedInput(root)
  const { cases } = loadRegistry()
  const select = id => plannedRuns(base, cases.find(item => item.id === id), scope.cases[id])
  const tui = select('ACC-HOST-003').find(run => run.axes.hosts[0] === 'tui')
  const windows = select('ACC-PLAT-017')
  const b = windows.find(run => run.axes.backends[0] === 'openssh')
  const c = windows.find(run => run.axes.backends[0] === 'wsl-bridge')
  const check = (runs, alter, change = {}) => receiptFixtures(readReview, root, runs, change, undefined, alter).verify()
  for (const run of [tui, b, c]) {
    assert.ok(check([run]))
    assert.throws(() => check([run], undefined, { rawSha256: sha256('unbound') }), /unbound run receipt/)
    for (const alter of [() => 'arbitrary text', body => body.replace(run.runId, randomUUID()),
      body => body.replace('external-auditor', run.executor), body => body.replace('2026-12-14', '2026-12-13'),
      body => body.replace('"ciAttempt":2', '"ciAttempt":1'), body => body.replace('"pass"', '"fail"'),
      body => body + body]) assert.throws(() => check([run], alter), /transcript|identity observation/)
  }
  const replaceActual = (before, after) => body => body.trimEnd().split('\n').map(line => {
    const event = JSON.parse(line)
    if (event.kind === 'identity') event.actual = event.actual.replace(before, after)
    return JSON.stringify(event)
  }).join('\n') + '\n'
  for (const [before, after] of [['bin/dsh-tui.js', 'bin/other.js'], ['0.2.2-rc.5', '0.2.3-alpha.4'],
    [expectedTuiSha256, sha256('another tarball')], ['verified', 'SOURCE_MAPPING_UNVERIFIED'],
    [TUI_ADAPTATION_BASELINE, 'unrelated'], ['sha512-', 'invalid-']]) {
    assert.throws(() => check([tui], replaceActual(before, after)), /TUI|transcript/)
  }
  for (const [run, before, after] of [[b, 'System32/OpenSSH/ssh.exe', 'other/ssh.exe'], [c, 'WSL2', 'WSL1'],
    [c, 'microsoft-standard-WSL2', 'custom-WSL2-extra'], [c, 'WSL2', 'WSL2-other'],
    [b, 's66', 's65'], [c, '"attempt":2', '"attempt":1'], [b, 'win32', 'linux'], [b, 'Server 2025', '11'], [c, 'x64', 'arm64'], [c, '26100', '26101']]) {
    assert.throws(() => check([run], replaceActual(before, after)), /receipt|transcript|lane/)
  }
  const wrong = receiptTranscript(b)
  assert.throws(() => check([b, c], () => wrong), /shared B\/C/)
})

test('independent Desktop language reviews and legacy denials stay separate from the supported product slots', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope, receipts } = stage6ProductTrace()
  const root = rootWith(t)
  const base = sealedInput(root)
  for (const item of loadRegistry().cases) {
    const companion = receipts[item.id]?.find(row => row.companion)?.companion
    if (!companion) continue
    const run = plannedRuns(base, item, scope.cases[item.id]).find(row => row.axes.platforms[0] === 'darwin')
    const check = change => receiptFixtures(readReview, root, [run], change, companion).verify()
    assert.ok(check())
    assert.throws(() => receiptFixtures(readReview, root, [run]).verify(), /missing companion/)
    for (const change of [{ kind: 'unit' }, { hostRun: run.runtime.hostRun }, { runId: randomUUID() },
      { version: 'dsh-0.2.3-alpha.4' }, { observations: {} }, { reviewer: run.executor }, { reviewer: 'unrelated' }]) {
      assert.throws(() => check(change), /companion|cannot review/)
    }
  }
})

test('one continuous language recording cannot serve a different companion execution', async t => {
  const { stage6ProductTrace } = await import('../scripts/lib/stage6-trace.mjs')
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const { scope, receipts } = stage6ProductTrace()
  const root = rootWith(t)
  const base = sealedInput(root)
  const { cases } = loadRegistry()
  const controls = ['ACC-HOST-020', 'ACC-OPS-001'].map(id =>
    plannedRuns(base, cases.find(item => item.id === id), scope.cases[id]).find(row => row.axes.platforms[0] === 'darwin'))
  const check = (host, reuse) => reviewFixture(readReview, root, controls, (blob, binding) => {
    const decisions = {}
    const companionRoster = []
    const recording = blob('single continuous Desktop recording')
    for (const [index, run] of controls.entries()) {
      const id = run.caseId
      const decision = { level: scope.cases[id].level, status: 'PASS', combinations: [mandatory(run, blob(run.runId))] }
      const companion = receipts[id].find(note => note.companion).companion
      const languages = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
      const observations = Object.fromEntries((index ? ['denial', 'absence'] : languages).map(actual =>
        [actual, { actual, rawSha256: index && !reuse ? blob('legacy ' + actual) : recording }]))
      companionRoster.push(companionFixture(blob, binding, run, decision, companion, { observations }, index ? host : 'Desktop'))
      decisions[id] = decision
    }
    return { cases: decisions, companionRoster }
  }).verify()
  assert.ok(check('legacy'))
  assert.throws(() => check('legacy', true), /companion original/)
  for (const host of ['desktop', 'Ｄesktop', 'Desktop ', controls[0].runtime.hostRun.toUpperCase()]) {
    assert.throws(() => check(host), /companion execution/)
  }
})

test('HOST-019 and HOST-025 require their own exact product observations across each version and target', async () => {
  const { loadRegistry } = await import('../scripts/check-acceptance.mjs')
  const { verifyCombinations } = await import('../scripts/check-stage6-product.mjs')
  const { cases, certification, model } = loadRegistry()
  const acceptedAliases = []
  for (const item of cases.filter(row => ['ACC-HOST-019', 'ACC-HOST-025'].includes(row.id))) {
    const runs = item.targets.map(id => {
      const target = certification.targets.find(row => row.id === id)
      const axes = { modes: ['native'], hosts: [target.host], platforms: [target.platform], versions: [target.dshVersion],
        artifacts: [target.artifact], backends: [target.backends[0]], architectures: [model.axes.architectures[0]] }
      return { runId: randomUUID(), targetId: id, caseId: item.id, axes, executor: 'operator', entry: 'host test',
        verificationClass: 'host-runtime', review: { status: 'accepted', reviewer: 'auditor' },
        runtime: { hostRun: id, variant: CERTIFICATION_ARTIFACTS[0], artifactSha256: sha256('tested package') },
        evidenceSha256: sha256('evidence ' + id), assertionObjects: item.verification.assertions.map(a => ({ actual: a.expect, result: 'pass' })) }
    })
    const verify = (rows, change) => {
      const slots = rows.map(run => mandatory(run, sha256('raw ' + run.targetId)))
      change?.(slots)
      return verifyCombinations(item, { status: 'PASS', level: item.evidence.level, combinations: slots },
        rows, rows.map(run => ({ runId: run.runId, caseId: item.id, status: 'PARTIAL' })))
    }
    assert.equal(verify(runs), true)
    assert.equal(verify(runs.slice(0, -1)), false)
    assert.equal(verify(runs, slots => {
      const { targetId, axes } = slots.pop()
      slots.push({ targetId, axes, kind: 'excluded', basis: 'other profile' })
    }), false)
    assert.equal(verify(runs, slots => { slots.at(-1).observations[0].rawSha256 = slots[0].observations[0].rawSha256 }), false)
    const duplicate = structuredClone(runs)
    duplicate.at(-1).runtime.hostRun = runs[0].runtime.hostRun
    assert.equal(verify(duplicate), false)
    const other = structuredClone(runs)
    other.at(-1).axes.versions = ['dsh-0.2.2-rc.5']
    assert.equal(verify(other), false)

    // Same Linux CLI across the two exact versions, then two distinct Host
    // targets of the development pin. Run IDs and retained bytes differ.
    const independent = structuredClone(runs)
    const first = independent.find(row => row.targetId ===
      (item.id === 'ACC-HOST-019' ? 'CT-cli-linux-rc5' : 'CT-web-darwin-alpha4'))
    const second = independent.find(row => row.targetId === 'CT-cli-linux-alpha4')
    assert.notEqual(first.runId, second.runId)
    assert.notEqual(first.evidenceSha256, second.evidenceSha256)
    first.runtime.hostRun = 'Host session 1'
    second.runtime.hostRun = 'Host session 2'
    assert.equal(verify(independent), true)
    for (const alias of ['HOST SESSION 1', 'Ｈost session 1', ' Host session 1 ', ' ＨOST SESSION 1 ']) {
      second.runtime.hostRun = alias
      if (verify(independent)) acceptedAliases.push([item.id, alias])
    }
  }
  assert.deepEqual(acceptedAliases, [])
})

test('parallel processes serialize independent appends or report contention without losing either observation', async t => {
  const root = rootWith(t)
  const runs = [input(root, { review: { status: 'pending' } }), input(root, { review: { status: 'rejected' } })]
  const source = new URL('../scripts/lib/acceptance-evidence.mjs', import.meta.url).href
  const script = [
    "import { readFileSync } from 'node:fs'",
    'import { recordEvidence } from ' + JSON.stringify(source),
    'const [root, path] = process.argv.slice(1)',
    "try { recordEvidence({ root, input: JSON.parse(readFileSync(path, 'utf8')) }) }",
    "catch (error) { if (!error.message.includes('writer is busy')) throw error; process.exitCode = 75 }",
  ].join('\n')
  const results = await Promise.all(runs.map(run => new Promise((resolve, reject) => {
    const file = join(root, run.runId + '-request.json')
    writeFileSync(file, JSON.stringify(run))
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, root, file], { timeout: 30_000 })
    child.on('error', reject)
    child.on('exit', code => resolve(code))
  })))
  assert.ok(results.includes(0))
  for (const [index, code] of results.entries()) {
    assert.ok([0, 75].includes(code))
    if (code === 75) recordEvidence({ root, input: runs[index] })
  }
  assert.deepEqual(checkEvidence({ root }).errors, [])
  assert.deepEqual(readEvidenceRegistry(root).runs.map(r => r.runId).sort(), runs.map(r => r.runId).sort())
  t.diagnostic(JSON.stringify({ concurrentExitCodes: results, retained: 2 }))
})

test('append, transfer and recompute a nonempty 917-row history across a clean independent checkout', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const directory = join(root, '.engineering/acceptance')
  const seed = sealedInput(root, { review: { status: 'pending' }, observation: '实'.repeat(6000) })
  const seedEvent = readFileSync(join(root, seed.evidencePath), 'utf8')
  const seedEnvelope = JSON.parse(readFileSync(join(root, seed.envelopePath), 'utf8'))
  const file = join(directory, 'index.json')
  const writer = evidenceIndexWriter(file)
  const history = createHash('sha256').update('[')
  const original = createHash('sha256')
  const add = (run, first = false) => {
    if (!first) history.update(',')
    history.update(JSON.stringify(run))
    original.update(readFileSync(join(directory, 'runs', run.runId + '-run.json')))
    original.update(readFileSync(join(root, run.evidencePath)))
    original.update(readFileSync(join(root, run.envelopePath)))
  }
  // Seed the long history through the same bounded stream as import. Every
  // row and attachment is re-read and independently validated before export.
  for (let i = 0; i < 914; i++) {
    const runId = randomUUID()
    const run = JSON.parse(JSON.stringify(seed).replaceAll(seed.runId, runId))
    const event = seedEvent.replaceAll(seed.runId, runId)
    const envelope = JSON.stringify({ ...seedEnvelope, runId, sha256: sha256(event.trimEnd()) })
    Object.assign(run, { evidenceSha256: sha256(event), envelopeSha256: sha256(envelope) })
    writeFileSync(join(root, run.evidencePath), event)
    writeFileSync(join(root, run.envelopePath), envelope)
    writeFileSync(join(directory, 'runs', runId + '-run.json'), JSON.stringify(run, null, 2) + '\n')
    writer.append(run)
    add(run, i === 0)
  }
  writer.publish()
  const partFiles = () => readdirSync(directory).filter(name => name.startsWith('index-'))
  assert.equal(partFiles().length, 2)
  for (let i = 0; i < 3; i++) {
    const run = sealedInput(root, { review: { status: i === 1 ? 'rejected' : 'pending' } })
    add(recordEvidence({ root, input: run }))
    assert.equal(partFiles().length, 2)
  }
  const historySha256 = history.update(']').digest('hex')
  const rawSha256 = original.digest('hex')
  const archive = join(root, 'archive')
  const { indexSha256 } = transfer({ root, sources: [{ path: root }], destination: archive })
  const clean = join(root, 'fresh')
  git(root, 'clone', '--quiet', '--no-hardlinks', root, clean)
  assert.equal(git(clean, 'status', '--porcelain'), '')
  assert.equal(commitOf(clean), commitOf(root))
  assert.equal(treeOf(clean), treeOf(root))
  const destination = join(clean, '.engineering/acceptance')
  const restore = () => transfer({ root: clean, importing: true, sources: [{ path: archive, digest: indexSha256 }], destination })
  assert.deepEqual(restore(), { runs: 917, indexSha256 })
  const proof = verifiedProductHistory({ root: clean })
  assert.equal(proof.historySha256, historySha256)
  assert.equal(proof.runs.length, 917)
  assert.equal(proof.runs.filter(r => r.review.status === 'rejected').length, 1)
  assert.equal(proof.runs.filter(r => r.review.status === 'pending').length, 916)
  const restored = createHash('sha256')
  let bytes = 0
  for (const hash of JSON.parse(readFileSync(join(destination, 'index.json'))).parts) {
    bytes += readFileSync(join(destination, 'index-' + hash + '.json')).length
  }
  for (const row of indexRuns(destination, readFileSync(join(destination, 'index.json'), 'utf8'))) {
    restored.update(readFileSync(join(destination, 'runs', row.runId + '-run.json')))
    restored.update(readFileSync(join(clean, row.evidencePath)))
    restored.update(readFileSync(join(clean, row.envelopePath)))
  }
  assert.equal(restored.digest('hex'), rawSha256)
  assert.ok(bytes > MAX_INDEX_BYTES)
  t.diagnostic(JSON.stringify({ fixtureRows: 917, parts: partFiles().length, bytes,
    indexSha256, rawSha256, historySha256, accepted: 0, certification: false }))
})

test('an independently pinned scope cannot lose a required combination, package variant or no-CT responsibility', async t => {
  const { verifyScope } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const row = sealedInput(root)
  const alias = { ...row, runId: randomUUID(), runtime: { ...row.runtime, variant: 'alias' } }
  const noCt = { ...row, runId: randomUUID(), caseId: 'ACC-GOV-002', targetId: null }
  const runs = [row, alias, noCt]
  const cases = [row, noCt].map(run => ({ id: run.caseId, evidence: { level: 'integration' } }))
  const inventory = { schema: 1, cases: {} }
  const decisions = {}
  for (const item of cases) {
    const subset = runs.filter(run => run.caseId === item.id)
    inventory.cases[item.id] = { level: 'integration', combinations: subset.map(run => ({
      kind: 'mandatory', basis: 'observed applicable combination', targetId: run.targetId,
      axes: run.axes, verificationClass: run.verificationClass, variant: run.runtime.variant,
    })) }
    decisions[item.id] = { level: 'integration', combinations: subset.map(run => mandatory(run, sha256(run.runId))).reverse() }
  }
  const verify = (plan, current = runs) => verifyScope(plan, cases, decisions, current)
  assert.equal(verify(inventory), true)
  assert.equal(verify(inventory, [row, noCt]), false)
  const omitted = structuredClone(decisions)
  omitted[row.caseId].combinations.pop()
  assert.equal(verifyScope(inventory, cases, omitted, runs), false)
  for (const change of [
    plan => { delete plan.cases[noCt.caseId] },
    plan => { plan.cases.extra = {} },
    plan => { plan.cases[row.caseId].combinations.pop() },
    plan => { plan.cases[row.caseId].combinations.push(plan.cases[row.caseId].combinations[0]) },
    plan => { plan.cases[row.caseId].combinations[1].variant = row.runtime.variant },
    plan => { plan.cases[row.caseId].combinations[1].kind = 'optional' },
    plan => { plan.cases[row.caseId].combinations[1].verificationClass = 'shared-logic' },
    plan => { plan.cases[noCt.caseId].combinations[0].targetId = row.targetId },
  ]) {
    const plan = structuredClone(inventory)
    change(plan)
    assert.equal(verify(plan), false)
  }
})

test('only the Windows version group is optional and every reported job belongs to this exact attempt', async t => {
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = sealedInput(root)
  const { review, ci, details, verify, blob } = reviewFixture(readReview, root, [run])
  function addWindowsVersion(job, change) {
    const extra = { ...ci.jobs[0], databaseId: 80, name: 'verify (windows-2025, group 1, Node 24.9.0)', ...job }
    const raw = { ...details.jobs[0], id: extra.databaseId, name: extra.name, labels: ['windows-2025'], ...change }
    const evidenceSha256 = blob({ ...ci, jobs: ci.jobs.concat(extra) })
    const jobsSha256 = blob({ total_count: details.total_count + 1, jobs: details.jobs.concat(raw) })
    return verify({ ci: { ...review.ci, evidenceSha256, jobsSha256 } })
  }
  assert.equal(addWindowsVersion().ci.attempt, 2)
  assert.throws(() => addWindowsVersion({ name: 'verify (windows-latest, group 1, Node 24.9.0)' }), /gate receipt/)
  assert.throws(() => addWindowsVersion({}, { labels: ['windows-latest'] }), /gate receipt/)
  assert.throws(() => addWindowsVersion({}, { run_attempt: 1 }), /gate receipt/)
  for (const name of ['authority / windows', 'platform safety scaffold (win32)', 's66 distribution certification (win32)']) {
    const evidenceSha256 = blob({ ...ci, jobs: ci.jobs.filter(job => job.name !== name) })
    const jobsSha256 = blob({ total_count: details.total_count - 1, jobs: details.jobs.filter(job => job.name !== name) })
    assert.throws(() => verify({ ci: { ...review.ci, evidenceSha256, jobsSha256 } }), /gate receipt/)
  }
  for (const finalSigner of [run.executor.toUpperCase(), run.review.reviewer, 'review-architecture', 'self']) {
    const duplicate = reviewFixture(readReview, root, [run], undefined, finalSigner)
    assert.throws(() => duplicate.verify(), /signer/)
  }
})

test('a formal snapshot rejects locked, truncated and unindexed immutable histories', async t => {
  const { transfer } = await import('../scripts/transfer-acceptance.mjs')
  const root = rootWith(t)
  const first = recordEvidence({ root, input: sealedInput(root, { review: { status: 'rejected' } }) })
  const second = recordEvidence({ root, input: sealedInput(root, { retryOf: first.runId }) })
  const directory = join(root, '.engineering/acceptance')
  const source = join(directory, 'index.json')
  const original = readFileSync(source)
  const exportRuns = () => transfer({ root, sources: [{ path: root }], destination: join(root, 'archive') })
  const lock = join(directory, '.record-lock')
  mkdirSync(lock)
  assert.throws(exportRuns, /locked/)
  assert.throws(() => verifiedProductHistory({ root }), /locked/)
  rmSync(lock, { recursive: true })
  writeFileSync(source, JSON.stringify({ schema: 1, runs: [first] }))
  assert.throws(exportRuns, /unindexed/)
  assert.throws(() => verifiedProductHistory({ root }), /unindexed/)
  assert.throws(() => recordEvidence({ root, input: sealedInput(root, { review: { status: 'pending' } }) }), /unindexed/)
  writeFileSync(source, original)
  assert.equal(verifiedProductHistory({ root }).historySha256, historyDigest([first, second]))
  assert.equal(exportRuns().runs, 2)
})

function atImmutableSize(run, bytes) {
  run.observation = 'x'
  const padding = bytes - Buffer.byteLength(JSON.stringify(run, null, 2) + '\n')
  run.observation += '实'.repeat(Math.floor(padding / 3)) + 'x'.repeat(padding % 3)
  assert.equal(Buffer.byteLength(JSON.stringify(run, null, 2) + '\n'), bytes)
  return run
}

test('refuses the first extra UTF-8 byte of a pretty run before writing a copy and accepts the exact limit', t => {
  const root = rootWith(t)
  record(root, { review: { status: 'rejected' } })
  const index = join(root, '.engineering/acceptance/index.json')
  const before = readFileSync(index)
  const tooLarge = atImmutableSize(input(root), MAX_EVIDENCE_BYTES + 1)
  assert.ok(Buffer.byteLength(JSON.stringify(tooLarge)) < MAX_EVIDENCE_BYTES)
  assert.throws(() => recordEvidence({ root, input: tooLarge }), /immutable evidence run would exceed limit/)
  assert.equal(existsSync(join(root, '.engineering/acceptance/runs', tooLarge.runId + '-run.json')), false)
  assert.deepEqual(readFileSync(index), before)
  const exact = recordEvidence({ root, input: atImmutableSize(input(root), MAX_EVIDENCE_BYTES) })
  const stored = readFileSync(join(root, '.engineering/acceptance/runs', exact.runId + '-run.json'))
  assert.equal(stored.length, MAX_EVIDENCE_BYTES)
  assert.equal(stored.at(-1), 10)
  assert.equal(verifiedProductHistory({ root }).runs.length, 2)
})

test('a full 64-part registry rejects part 65 before writing a copy and can still append to the last part', t => {
  const root = rootWith(t)
  const dir = join(root, '.engineering/acceptance')
  const pending = () => input(root, { review: { status: 'pending' } })
  const part = runs => {
    for (const run of runs) {
      writeFileSync(join(dir, 'runs', run.runId + '-run.json'), JSON.stringify(run, null, 2) + '\n', { flag: 'wx' })
    }
    const text = JSON.stringify({ schema: 1, runs }) + '\n'
    assert.ok(Buffer.byteLength(text) <= MAX_INDEX_BYTES)
    const hash = sha256(text)
    writeFileSync(join(dir, 'index-' + hash + '.json'), text, { flag: 'wx' })
    return hash
  }
  const parts = Array.from({ length: 63 }, () => part([pending()]))
  parts.push(part([atImmutableSize(pending(), MAX_EVIDENCE_BYTES), atImmutableSize(pending(), MAX_EVIDENCE_BYTES - 4096)]))
  const index = join(dir, 'index.json')
  const original = JSON.stringify({ schema: 1, parts }) + '\n'
  writeFileSync(index, original)
  const tooWide = atImmutableSize(pending(), 32768)
  assert.throws(() => recordEvidence({ root, input: tooWide }), /part limit exceeded/)
  assert.equal(existsSync(join(dir, 'runs', tooWide.runId + '-run.json')), false)
  assert.equal(readFileSync(index, 'utf8'), original)
  assert.equal(readdirSync(dir).filter(name => name.startsWith('index-')).length, 64)
  assert.equal(verifiedProductHistory({ root }).runs.length, 65)
  record(root)
  const current = JSON.parse(readFileSync(index, 'utf8'))
  assert.equal(current.parts.length, 64)
  assert.deepEqual(current.parts.slice(0, -1), parts.slice(0, -1))
  assert.notEqual(current.parts.at(-1), parts.at(-1))
  assert.equal(verifiedProductHistory({ root }).runs.length, 66)
})

test('an archived managed index cannot supply independent approval or three-platform originals', async t => {
  const { readReview, verifyManagedCoverage } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = sealedInput(root)
  const { review, candidate, coverage } = reviewFixture(readReview, root, [run])
  const checked = { review, coverage, executors: new Set([run.executor.toLowerCase()]),
    reviewers: new Set([run.review.reviewer, review.reviews.hosts.reviewer]) }
  const pin = { authority: 'isolated-admin', authorizationSha256: sha256('isolated negative test'),
    indexSha256: coverage.capability.managedIndexSha256 }
  const verify = (managedSource, subject = candidate, receipt = checked, evidenceDirectory) =>
    verifyManagedCoverage(process.cwd(), subject, receipt, { managedSource, evidenceDirectory })
  // Only pre-flight rejection paths. No approval or positive managed proof
  // is constructed by this test or by the candidate CLI.
  const malformed = fields => ({ inspectManagedEvidence: () => ({ ...pin, ...fields }),
    readManagedEvidence: () => assert.fail('unbound evidence should not be opened') })
  for (const source of [undefined, pin.indexSha256, pin, coverage.capability, { inspectManagedEvidence: () => pin }]) {
    await assert.rejects(verify(source), /missing independent management source/)
  }
  for (const change of [{ fixture: true }, { authority: '' }, { authority: run.executor.toUpperCase() }, { indexSha256: sha256('unrelated') },
    { authorizationSha256: '' }, { authorizationSha256: pin.indexSha256 }, { authorizationSha256: review.ci.coverageSha256 },
    { authorizationSha256: review.identitySha256 }, { authorizationSha256: review.ci.jobsSha256 },
    ...coverage.shards.flatMap(shard => [shard.metaSha256, shard.manifestSha256, shard.registrySha256]
      .map(authorizationSha256 => ({ authorizationSha256 })))]) {
    await assert.rejects(verify(malformed(change)), /independent approval mismatch/)
  }
  const source = malformed()
  await assert.rejects(verifyManagedCoverage(root, candidate, checked, { managedSource: source }),
    /candidate checkout mismatch/)
  await assert.rejects(verifyManagedCoverage(process.cwd(), candidate, checked, Object.create({ managedSource: source })),
    /missing independent management source/)
  for (const field of ['managedSource', 'inspectManagedEvidence', 'readManagedEvidence']) {
    const management = { managedSource: malformed() }
    management.managedSource.inspectManagedEvidence = () => {
      if (field === 'managedSource') management.managedSource = malformed()
      else management.managedSource[field] = malformed()[field]
      return pin
    }
    await assert.rejects(verifyManagedCoverage(process.cwd(), candidate, checked, management), /management source changed/)
  }
  for (const change of [{ dirty: true }, { commit: 'a'.repeat(40) }, { tree: 'b'.repeat(40) }]) {
    await assert.rejects(verify(source, { ...candidate, ...change }), /candidate or attempt mismatch/)
  }
  for (const change of [{ runId: '456' }, { attempt: 3 }, { profile: 'full' }]) {
    await assert.rejects(verify(source, candidate, { ...checked, coverage: { ...coverage, ...change } }), /candidate or attempt mismatch/)
  }
  const directory = join(root, 'downloaded')
  mkdirSync(directory)
  const check = () => verify(source, candidate, checked, directory)
  const platforms = ['darwin', 'linux', 'win32']
  const created = new Set()
  for (const { platform } of coverage.shards) {
    const missing = platforms.filter(name => !created.has(name))
    await assert.rejects(check(), error => {
      assert.equal(error.code, 'missing-platform-artifact')
      assert.equal(error.message, 'missing platform artifact for ' + missing.join(', '))
      return true
    })
    const dir = join(directory, 's66-evidence-' + platform)
    mkdirSync(dir)
    writeFileSync(join(dir, 's66-meta.json'), JSON.stringify({ platform, attempt: 1 }))
    created.add(platform)
    if (created.size === 1) {
      writeFileSync(join(directory, 'unexpected.txt'), 'invalid')
      await assert.rejects(check(), error => {
        assert.equal(error.code, undefined)
        assert.equal(error.message, 'missing independent three-platform evidence directory')
        return true
      })
      rmSync(join(directory, 'unexpected.txt'))
    }
  }
  await assert.rejects(check(), error => {
    assert.equal(error.code, undefined)
    assert.equal(error.message, 'independent platform shard mismatch')
    return true
  })
  for (const { platform, metaSha256 } of coverage.shards) {
    writeFileSync(join(directory, 's66-evidence-' + platform, 's66-meta.json'), readFileSync(join(root, 'blobs', metaSha256)))
  }
  let calls = 0
  const changed = { ...source, inspectManagedEvidence: () => ++calls === 2 ? { ...pin, authority: run.executor } : pin }
  await assert.rejects(verify(changed, candidate, checked, directory), /management approval changed/)
  assert.equal(calls, 2)
  for (const bytes of ['{}', Buffer.from('{}')]) {
    await assert.rejects(verify({ ...source, readManagedEvidence: () => bytes }, candidate, checked, directory),
      /unbound management index/)
  }
  const rejectRoles = (executor, change = {}) => {
    // Truncated index entries intentionally lack every managed observation.
    const bytes = Buffer.from(JSON.stringify({ schema: 1, authority: pin.authority, authorizationSha256: pin.authorizationSha256,
      testedCommit: candidate.commit, testedTree: candidate.tree, runs: [{ executor }], ...change }))
    const indexSha256 = sha256(bytes)
    const report = { ...coverage, capability: { ...coverage.capability, managedIndexSha256: indexSha256 } }
    return verify({ ...malformed({ indexSha256 }), readManagedEvidence: () => bytes }, candidate,
      { ...checked, coverage: report }, directory)
  }
  for (const executor of [review.finalSigner, run.review.reviewer, review.reviews.hosts.reviewer, pin.authority]) {
    await assert.rejects(rejectRoles(executor.toUpperCase()), /managed executor cannot review or sign/)
  }
  for (const change of [{ schema: 2 }, { fixture: true }, { authority: run.executor },
    { testedCommit: 'e'.repeat(40) }, { testedTree: 'c'.repeat(40) }]) {
    await assert.rejects(rejectRoles(run.executor, change), /management approval or candidate/)
  }
})

test('same-attempt aggregate coverage must match all three platform manifests, local media, mandatory capabilities and actual CPUs', async t => {
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = sealedInput(root)
  const { verify, blob, review, coverage, certification, candidateManifest } = reviewFixture(readReview, root, [run])
  assert.equal(Object.hasOwn(certification.artifactManifest, 'provenance'), false)
  assert.deepEqual(verify(), review)
  const noDigest = structuredClone(candidateManifest)
  delete noDigest.artifacts[0].packageDigest
  assert.throws(() => verify({}, [run], certification, noDigest), /candidate package/)
  assert.throws(() => verify({}, [run], certification, certification.artifactManifest), /candidate pair/)
  const check = report => verify({ ci: { ...review.ci, coverageSha256: blob(report) } })
  for (const change of [
    row => { row.attempt++ },
    row => { row.runId = '234' },
    row => { row.sha = 'a'.repeat(40) },
    row => { row.tree = 'b'.repeat(40) },
    row => { row.profile = 'full' },
    row => { row.formal.covered-- },
    row => { row.formal.ok = false },
    row => { row.capability.mandatory['authority.live'] = 'UNVERIFIED' },
    row => { row.capability.gates.regression.ok = false },
    row => { row.capability.unverifiedSourceSupported = 1 },
    row => { delete row.capability.managedIndexSha256 },
    row => { row.capability.managedIndexSha256 = 'self' },
    row => { row.verdicts[0].covered-- },
    row => { row.verdicts[0].targetId = row.verdicts[1].targetId },
    row => { row.shards.pop() },
    row => { row.shards[2].platform = 'linux' },
    row => { row.shards[1].manifestSha256 = row.shards[0].manifestSha256 },
    row => { row.shards[2].records = 0 },
    row => { row.shards[1].registrySha256 = row.shards[0].registrySha256 },
    row => { row.shards[1].metaSha256 = row.shards[0].metaSha256 },
    row => {
      const meta = JSON.parse(readFileSync(join(root, 'blobs', row.shards[2].metaSha256)))
      row.shards[2].metaSha256 = blob({ ...meta, attempt: 3 })
    },
    row => { row.shards[1].buildKey = sha256('other') },
    row => { row.shards[0].libDigest = sha256('other') },
    row => { row.shards[2].artifacts[1].packageDigest = row.shards[0].artifacts[0].packageDigest },
    row => { row.shards[1].artifacts.pop() },
    row => { row.shards[0].arch = 'x64' },
  ]) {
    const altered = structuredClone(coverage)
    change(altered)
    assert.throws(() => check(altered), /coverage|platform/)
  }
  for (const runtime of [{ variant: 'different-package' }, { artifactSha256: sha256('other') }, { cpuArch: 'x64' },
    { build: 'dsh-0.2.2-rc.5' }]) {
    const mismatch = sealedInput(root, { runtime })
    assert.throws(() => reviewFixture(readReview, root, [mismatch]).verify(), /product package|platform CPU/)
  }
  const { artifactSha256, artifactSourceCommit, artifactSourceTree, ...runtime } = run.runtime
  assert.ok(artifactSha256 && artifactSourceCommit && artifactSourceTree)
  const source = input(root, { executor: 'operator', verificationClass: 'authority-runtime',
    runtime: { ...runtime, variant: 'source observer', nonArtifactReason: 'authority adapter only' } })
  assert.ok(reviewFixture(readReview, root, [source]).verify())
  const { verifyCombinations } = await import('../scripts/check-stage6-product.mjs')
  const { decisionAxesValidator } = await import('../scripts/lib/acceptance-evidence.mjs')
  const item = JSON.parse(readFileSync(join(root, 'scripts/acceptance/cases/case.json')))[0]
  const checkCombination = row => verifyCombinations(item, {
    status: 'PASS', level: item.evidence.level, combinations: [mandatory(row, sha256('raw'))],
  }, [row], [{ caseId: item.id, runId: row.runId, status: 'PARTIAL' }], decisionAxesValidator(root))
  assert.equal(checkCombination(source), true)
  for (const invalid of [
    { ...source, verificationClass: 'artifact-runtime' },
    ...CERTIFICATION_ARTIFACTS.map(variant => ({
      ...source, verificationClass: 'host-runtime', runtime: { ...source.runtime, variant },
    })),
  ]) {
    assert.throws(() => reviewFixture(readReview, root, [invalid]).verify(), /product package/)
    assert.equal(checkCombination(invalid), false)
  }
  const drift = structuredClone(certification)
  drift.artifactManifest.artifacts[0].tarballSha256 = sha256('other')
  assert.throws(() => verify({}, [run], drift), /platform pair/)
  const developer = sealedInput(root, { runtime: { cpuArch: 'x64' } })
  Object.assign(developer, { caseId: 'ACC-HOST-025', targetId: 'CT-cli-linux-alpha4', verificationClass: 'host-runtime',
    axes: { ...developer.axes, versions: ['dsh-0.2.3-alpha.4'], hosts: ['cli'], platforms: ['linux'], backends: ['bwrap'] } })
  assert.ok(!coverage.verdicts.some(row => row.targetId === developer.targetId))
  assert.ok(reviewFixture(readReview, root, [developer]).verify())
  const path = join(root, 'blobs', coverage.shards[2].manifestSha256)
  writeFileSync(path, '{}')
  assert.throws(() => verify(), /attachment mismatch/)
})
