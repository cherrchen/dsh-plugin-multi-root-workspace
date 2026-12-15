import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkEvidence, recordEvidence, summarizeEvidenceFrom } from '../scripts/lib/acceptance-evidence.mjs'

const caseId = 'ACC-GOV-001'
const spec = 'ACC-GOV-001: 冻结分母与登记完整性'
const commit = 'a'.repeat(40)
const makeRoot = () => mkdtempSync(join(tmpdir(), 'dsh-evidence-'))
const rootWith = t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, text] of [
    ['scripts/acceptance/model.json', JSON.stringify({ axes: { modes: ['native', 'enhanced'], hosts: ['web', 'desktop', 'tui', 'cli'], platforms: ['darwin', 'linux', 'win32'], versions: ['dsh-0.2.2-rc.5'], artifacts: ['dsh'], architectures: ['plugin-host-seams'] }, shards: { '5F-A': { caseFile: 'case.json' } } })],
    ['scripts/acceptance/cases/case.json', JSON.stringify([{ id: caseId, title: '冻结分母与登记完整性', applicability: { modes: ['native', 'enhanced'], platforms: ['darwin'] }, verification: { assertions: [{ kind: 'state', expect: 'registry intact' }, { kind: 'deny', expect: 'deny mutation', effect: 'no write' }] } }])],
  ]) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), text) }
  return root
}
const input = (root, changes = {}) => {
  const runId = changes.runId ?? randomUUID()
  const assertionObjects = [
    { expected: 'registry intact', actual: 'intact', result: 'pass' },
    { expected: 'deny mutation', actual: 'denied', result: 'pass' },
  ]
  const lines = [
    { runId, caseId, testedCommit: commit, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'state', expect: 'registry intact', effect: 'intact', output: 'observed registry intact' },
    { runId, caseId, testedCommit: commit, observer: 'external-auditor', time: '2026-12-14T00:00:00Z', kind: 'artifact', output: 'independent artifact digest captured' },
    { runId, caseId, testedCommit: commit, observer: 'external-auditor', time: '2026-12-14T00:00:01Z', kind: 'deny', expect: 'deny mutation', effect: 'no write', zeroSideEffect: true, output: 'write scan: absent' },
  ]
  const evidencePath = '.engineering/acceptance/runs/' + runId + '.jsonl'
  const envelopePath = '.engineering/acceptance/runs/' + runId + '.json'
  mkdirSync(join(root, evidencePath, '..'), { recursive: true })
  const body = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
  writeFileSync(join(root, evidencePath), body)
  writeFileSync(join(root, envelopePath), JSON.stringify({ schema: 1, runId, caseId, testedCommit: commit, sha256: createHash('sha256').update(body.trimEnd()).digest('hex') }) + '\n')
  const run = {
    schema: 1, caseId, spec, testedCommit: commit, runId, retryOf: null, stage: 'ci', time: '2026-12-14T00:00:00Z', entry: 'tests/registry.test.mjs',
    axes: { modes: ['native'], hosts: ['web'], platforms: ['darwin'], versions: ['dsh-0.2.2-rc.5'], artifacts: ['dsh'], architectures: ['plugin-host-seams'] },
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
  assert.throws(() => record(root, { testedCommit: 'b'.repeat(40) }), /evidence identity mismatch/)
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
  const pendingErrors = checkEvidence({ root }).errors.filter(error => error.runId === pending.runId)
  assert.equal(pendingErrors.length, 1)
  assert.match(pendingErrors[0].message, /unreviewed/)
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
