import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkEvidence, historyDigest, indexRuns, MAX_INDEX_BYTES, readEvidenceRegistry, recordEvidence, summarizeEvidenceFrom } from '../scripts/lib/acceptance-evidence.mjs'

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
  git(root, 'add', 'scripts')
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
  for (const key of ['axes', 'targetId', 'runtime', 'stage']) if (Object.hasOwn(changes, key)) identity[key] = changes[key]
  const lines = [
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'state', expect: 'registry intact', actual: 'intact', result: changes.assertionObjects?.[0].result ?? 'pass', output: 'observed registry intact' },
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'artifact', output: 'independent artifact digest captured' },
    { ...identity, observer: 'external-auditor', time: '2026-12-14T00:00:01Z', kind: 'deny', expect: 'deny mutation', effect: 'no write', zeroSideEffect: true, actual: 'denied', result: 'pass', output: 'write scan: absent' },
  ]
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
  cpSync(join(root, 'scripts'), join(recovered, 'scripts'), { recursive: true })
  cpSync(join(root, 'src'), join(recovered, 'src'), { recursive: true })
  cpSync(join(root, '.git'), join(recovered, '.git'), { recursive: true })
  const restore = () => transfer({ root: recovered, importing: true, sources: [{ path: archive, digest }],
    destination: join(recovered, '.engineering/acceptance') })
  writeFileSync(paths[1], bodies[1].subarray(0, -1))
  assert.throws(restore, /part digest mismatch/)
  writeFileSync(paths[1], bodies[1])
  assert.deepEqual(restore(), { runs: 3, indexSha256: digest })
  const last = record(recovered, { retryOf: third.runId })
  const { runs } = readEvidenceRegistry(recovered)
  assert.deepEqual(runs.map(r => r.runId), [first, second, third, last].map(r => r.runId))
  assert.equal(historyDigest(runs), createHash('sha256').update(JSON.stringify(runs)).digest('hex'))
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
    cpSync(join(root, '.engineering/acceptance'), path, { recursive: true })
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
  const run = record(root)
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
  const slot = { kind: 'mandatory', basis: 'fixture', executor: 'executor', reviewer: run.review.reviewer, runId: run.runId,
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
  const paired = { ...run, runId: reviewed[1].runId, runtime: { ...run.runtime, variant: 'alias', artifactSha256: hash('alias') } }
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
  const graph = { schema: 1, digest: 'a'.repeat(64), face: 'host', entries: { registry: { file: 'registry.js' }, unrelated: { file: 'unused.js' } },
    chunks: { 'registry.js': { imports: [], dynamicImports: ['boot.js'] }, 'boot.js': chunk, 'unused.js': chunk },
    modules: ids.map(id => ({ id, chunk: 'boot.js', renderedLength: 100 })) }
  assert.throws(() => authorityGraph({ ...graph, digest: undefined }), /digest/)
  assert.throws(() => authorityGraph(graph), /digest/)
  graph.digest = computeMetafileDigest(graph)
  assert.equal(authorityGraph(graph).status, 'PASS')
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
  const key = 'c'.repeat(64)
  const dir = join(root, '.engineering')
  const pair = join(dir, 'artifacts', 'dual', key)
  mkdirSync(pair, { recursive: true })
  writeFileSync(join(dir, 'build.json'), JSON.stringify({ key }))
  assert.equal((await check()).status, 'NOT_RUN')
  for (const change of [{ commit: candidate.tree }, { tree: candidate.commit }, { dirty: true }, { complete: false }]) {
    const source = { ...candidate, complete: true, ...change }
    writeFileSync(join(pair, 'manifest.json'), JSON.stringify({ build: { key }, provenance: { source }, isolation: { ok: true } }))
    assert.equal((await check()).status, 'UNVERIFIED')
  }
  const build = { key, inputDigest: 'd'.repeat(64), libDigest: 'e'.repeat(64) }
  const packages = [
    { name: '@dsh-electron/dsh-plugin-multi-root-workspace', tarball: 'scoped.tgz', sha256: '1'.repeat(64) },
    { name: 'dsh-plugin-multi-root-workspace', tarball: 'alias.tgz', sha256: '2'.repeat(64) },
  ]
  writeFileSync(join(dir, 'build.json'), JSON.stringify(build))
  for (const patch of [{ artifacts: packages }, { outputs: packages }, { buildKey: key }, { key },
    { build: { ...build, libDigest: key } }, { packages: [packages[0], packages[0]] },
    { packages: [...packages, packages[0]] }, { packages: [packages[0], { ...packages[1], tarball: 'scoped.tgz' }] }]) {
    writeFileSync(join(pair, 'manifest.json'), JSON.stringify({
      build, packages, provenance: { source: { ...candidate, complete: true } }, isolation: { ok: true }, ...patch,
    }))
    await assert.rejects(check(), /ambiguous or mismatched candidate manifest/)
  }
  writeFileSync(join(dir, 'build.json'), JSON.stringify({ key: '../other' }))
  await assert.rejects(check(), /invalid build key/)
  assert.equal((await verifyProductArtifacts(root, { ...candidate, dirty: true }, graph)).status, 'NOT_RUN')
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

test('review attachments pin a single gate and exclude execution identities across combinations', async t => {
  const { readReview } = await import('../scripts/check-stage6-product.mjs')
  const root = rootWith(t)
  const run = record(root)
  const candidate = { commit: run.testedCommit, tree: run.runtime.testedTree, dirty: false }
  const file = join(root, 'review.json')
  const hash = value => createHash('sha256').update(value).digest('hex')
  mkdirSync(join(root, 'blobs'))
  const blob = value => {
    const body = JSON.stringify(value)
    writeFileSync(join(root, 'blobs', hash(body)), body)
    return hash(body)
  }
  const gate = { name: 'gate', conclusion: 'success' }
  const ci = { databaseId: 123, headSha: candidate.commit, workflowName: 'CI', conclusion: 'success', jobs: [gate] }
  const review = {
    schema: 1, candidate, historySha256: hash(JSON.stringify([run])), waivers: [], openIssues: [],
    reviews: Object.fromEntries(['architecture', 'security', 'hosts', 'evidence'].map(domain => [domain,
      { status: 'PASS', reviewer: 'review-' + domain, reportSha256: blob({ domain }) }])),
    ci: { commit: candidate.commit, tree: candidate.tree, gate: 'success', runId: '123', evidenceSha256: blob(ci) },
  }
  const verify = (changes = {}) => {
    const body = JSON.stringify({ ...review, ...changes })
    writeFileSync(file, body)
    return readReview(file, hash(body), candidate, [run])
  }
  assert.deepEqual(verify(), review)
  for (const jobs of [[], [gate, { ...gate, conclusion: 'failure' }]]) {
    assert.throws(() => verify({ ci: { ...review.ci, evidenceSha256: blob({ ...ci, jobs }) } }), /gate receipt/)
  }
  assert.throws(() => verify({ cases: { other: { combinations: [{ executor: run.review.reviewer }] } } }), /executor cannot/)
  assert.throws(() => verify({ reviews: { ...review.reviews, hosts: { ...review.reviews.hosts, reviewer: 'self' } } }), /independent review/)
  writeFileSync(join(root, 'blobs', review.reviews.hosts.reportSha256), 'replaced')
  assert.throws(() => verify(), /attachment mismatch/)
})
