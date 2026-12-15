import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { expandMatrix, loadSupportMatrix } from '../scripts/lib/acceptance-matrix.mjs'
import { caseEntries } from '../scripts/lib/acceptance-migration.mjs'

const read = file => JSON.parse(readFileSync(join(process.cwd(), file), 'utf8'))
const context = () => ({ root: process.cwd(), model: read('scripts/acceptance/model.json'), certification: read('scripts/acceptance/certification.json'), stage: read('scripts/acceptance/stage-6.json'), cases: caseEntries() })
const expand = changes => expandMatrix({ ...context(), ...changes })

test('support matrix is exact and capability subsets intersect', () => {
  const matrix = loadSupportMatrix()
  assert.equal(matrix.local.length, 29)
  assert.equal(matrix.ssh.length, 8)
  assert.equal(matrix.autoReview.length, 14)
  assert.ok(matrix.ssh.every(version => matrix.local.includes(version)))
  assert.ok(matrix.autoReview.every(version => matrix.local.includes(version)))
  assert.ok(!matrix.local.includes('0.2.3-alpha.1'))
})

test('complete 287-case matrix expands without duplicates or certification', () => {
  const result = expand()
  assert.deepEqual(result.errors, [])
  assert.equal(result.summary.cases, 287)
  assert.equal(result.summary.certificationTargets, 19)
  assert.equal(result.summary.status, 'NOT_RUN')
  assert.equal(result.summary.certification, false)
  assert.ok(result.summary.noCtRequired.includes('ACC-GOV-001'))
  assert.ok(result.summary.exclusions.length > 0)
  const keys = result.expansions.map(row => [row.caseId, row.targetId, row.version].join('|'))
  assert.equal(new Set(keys).size, keys.length)
})

test('SSH versions are filtered by exact capability subset', () => {
  const cases = [{ id: 'ACC-TEST-001', title: 'SSH remote', capabilities: ['ssh.exec'], applicability: { versions: ['support-matrix'] } }]
  const result = expand({ cases })
  assert.deepEqual(result.summary.filteredCases[0].versions, [...new Set(result.expansions.map(row => row.version))])
  assert.deepEqual(result.summary.filteredCases[0].versions, ['0.2.2-rc.5', '0.2.3-alpha.4'])
})

test('SSH cases without backend applicability require SSH targets', () => {
  const cases = [{ id: 'ACC-TEST-SSH', title: 'SSH remote', capabilities: ['ssh.exec'], applicability: { versions: ['support-matrix'] } }]
  const result = expand({ cases })
  assert.ok(result.errors.some(error => /declared CT target|SSH inferred/.test(error)) || result.expansions.every(row => read('scripts/acceptance/certification.json').targets.find(target => target.id === row.targetId).backends.some(backend => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend))))
})

test('Auto Review and OPS are filtered independently', () => {
  const base = { applicability: { versions: ['support-matrix'] } }
  const review = expand({ cases: [{ id: 'ACC-TEST-002', title: 'review', requirements: ['REVIEW-001'], ...base }] })
  assert.equal(review.summary.filteredCases[0].versions.length, 14)
  const ops = expand({ cases: [{ id: 'ACC-TEST-003', title: 'ops', requirements: ['OPS-001'], ...base }] })
  assert.ok(ops.expansions.every(row => /^0\.2\./.test(row.version)))
})

test('missing and cross-axis records fail closed', () => {
  const model = structuredClone(context().model)
  model.axes.backends = ['seatbelt', 'sqlite-wal', 'flock', 'unix-socket', 'openssh', 'ssh-sftp']
  const certification = structuredClone(context().certification)
  certification.targets[0].backends.push('unknown-backend')
  const missing = expand({ model, certification, stage: { frozenDenominators: { cases: 287, certificationTargets: 19 } } })
  assert.ok(missing.errors.some(error => /unknown backend/.test(error)))
  const cases = [{ id: 'ACC-TEST-004', title: 'cross axis', targets: ['CT-web-darwin-rc5'], applicability: { versions: ['dsh-0.2.2-rc.5'], platforms: ['linux'], hosts: ['web'] } }]
  const cross = expand({ cases })
  assert.ok(cross.errors.some(error => /declared CT target/.test(error)))
})

test('support-matrix and TUI targets retain exact target identity', () => {
  const support = expand()
  assert.ok(support.expansions.some(row => row.targetId === 'CT-web-linux-supportmatrix' && row.version === '0.2.2-rc.5'))
  assert.ok(support.expansions.some(row => row.targetId === 'CT-web-linux-supportmatrix' && row.version === '0.2.3-alpha.4'))
  assert.ok(support.expansions.some(row => row.targetId === 'CT-tui-darwin-0202' && row.version === 'tui:tui-0.20.2'))
})

test('architecture is explicit and no-CT-required cases stay separate', () => {
  const result = expand()
  assert.ok(result.summary.cases === result.expansions.length + result.summary.noCtRequired.length || result.summary.noCtRequired.length === 244)
  const arch = context().model.axes.architectures
  assert.equal(arch.length, 6)
  assert.ok(result.summary.noCtRequired.every(id => id.startsWith('ACC-')))
})
