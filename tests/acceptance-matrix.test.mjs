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
  assert.equal(result.summary.expansions, 6150)
  assert.equal(result.expansions.length, 6150)
  assert.ok(result.expansions.every(row => !row.version.startsWith('tui:') && row.version !== 'support-matrix'))
})

test('SSH versions are filtered by exact capability subset', () => {
  const cases = [{ id: 'ACC-TEST-001', title: 'SSH remote', capabilities: ['ssh.exec'], applicability: { versions: ['support-matrix'] } }]
  const result = expand({ cases })
  assert.deepEqual(result.summary.filteredCases[0].versions, [...new Set(result.expansions.map(row => row.version))])
  assert.deepEqual(result.summary.filteredCases[0].versions, loadSupportMatrix().ssh)
})

test('SSH cases with declared CT require SSH targets', () => {
  const cases = [{ id: 'ACC-TEST-SSH', targets: ['CT-web-darwin-rc5'], title: 'SSH remote', capabilities: ['ssh.exec'], applicability: { versions: ['support-matrix'] } }]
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
  assert.ok(cross.errors.some(error => /no expansion/.test(error)))
})

test('support-matrix and TUI targets retain exact target identity', () => {
  const support = expand()
  assert.ok(support.expansions.some(row => row.targetId === 'CT-web-linux-supportmatrix' && row.version === '0.2.2-rc.5'))
  assert.ok(support.expansions.some(row => row.targetId === 'CT-web-linux-supportmatrix' && row.version === '0.2.3-alpha.4'))
  assert.ok(support.expansions.some(row => row.targetId === 'CT-tui-darwin-0202' && row.version === 'tui-0.20.2'))
  assert.ok(support.expansions.filter(row => row.targetId?.startsWith('CT-tui-')).every(row => row.version === 'tui-0.20.2'))
  assert.ok(support.expansions.every(row => !row.version.startsWith('tui:') && row.version !== 'support-matrix'))
})

test('actual ACC-PLAT-017 exclusions retain Web and CLI SSH evidence targets', () => {
  const item = structuredClone(caseEntries().find(item => item.id === 'ACC-PLAT-017'))
  const result = expand({ cases: [item], stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } })
  assert.deepEqual(result.errors, [])
  const ids = result.summary.targetExclusions.map(row => row.target).sort()
  assert.deepEqual(ids, ['CT-desktop-win32-rc5', 'CT-tui-win32-0202'])
  assert.ok(result.summary.targetExclusions.every(row => row.code === 'frozen-target-no-ssh-backend'))
  assert.ok(!result.expansions.some(row => ids.includes(row.targetId)))
  assert.ok(result.expansions.some(row => row.targetId === 'CT-web-win32-rc5'))
  assert.ok(result.expansions.some(row => row.targetId === 'CT-cli-win32-rc5'))
  item.applicability.exclusions = []
  assert.ok(expand({ cases: [item], stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } }).errors.some(error => /no expansion/.test(error)))
})

test('support-matrix target expands all 29 exact versions', () => {
  const cases = caseEntries().filter(item => ['ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015'].includes(item.id))
  const expected = [...loadSupportMatrix().local].sort()
  for (const item of cases) {
    const result = expand({ cases: [item], stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } })
    assert.deepEqual(result.errors, [])
    const versions = result.expansions.filter(row => row.targetId === 'CT-web-linux-supportmatrix').map(row => row.version)
    assert.equal(versions.length, 29)
    assert.equal(new Set(versions).size, 29)
    assert.deepEqual([...versions].sort(), expected)
    assert.ok(versions.every(version => !version.startsWith('tui') && !version.startsWith('dsh-')))
  }
})

test('TUI targets expand only canonical tui-0.20.2 versions', () => {
  const item = caseEntries().find(item => item.id === 'ACC-HOST-003')
  const result = expand({ cases: [item], stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } })
  assert.deepEqual(result.errors, [])
  assert.ok(result.expansions.length > 0)
  assert.ok(result.expansions.every(row => row.version === 'tui-0.20.2' && row.targetId?.startsWith('CT-tui-')))
  assert.deepEqual([...new Set(result.expansions.map(row => row.targetId))].sort(), ['CT-tui-darwin-0202', 'CT-tui-linux-0202', 'CT-tui-win32-0202'])
  assert.ok(result.summary.filteredCases.every(row => row.versions.every(version => version === 'tui-0.20.2')))
})

test('support-matrix applicability keeps canonical TUI target version alongside exact DSH versions', () => {
  const certificationTargets = context().certification.targets.length
  const result = expand({
    cases: [{ id: 'ACC-TEST-MIXED', title: 'mixed', targets: ['CT-web-linux-supportmatrix', 'CT-tui-darwin-0202'], applicability: { versions: ['support-matrix'], hosts: ['web', 'tui'] } }],
    stage: { frozenDenominators: { cases: 1, certificationTargets } },
  })
  assert.deepEqual(result.errors, [])
  const supportVersions = result.expansions.filter(row => row.targetId === 'CT-web-linux-supportmatrix').map(row => row.version)
  assert.deepEqual([...supportVersions].sort(), [...loadSupportMatrix().local].sort())
  assert.deepEqual(result.expansions.filter(row => row.targetId === 'CT-tui-darwin-0202').map(row => row.version), ['tui-0.20.2'])
  assert.ok(result.expansions.every(row => !row.version.startsWith('tui:')))
})

test('target exclusions require declared identities and cannot replace available expansions', () => {
  const cases = [{ id: 'ACC-TEST-EXCLUSION', title: 'exclusion', targets: ['CT-web-darwin-rc5'], applicability: { versions: ['dsh-0.2.2-rc.5'], exclusions: [{ target: 'CT-web-darwin-rc5', versions: ['dsh-0.2.2-rc.5'], code: 'frozen-target-no-ssh-backend', reason: 'test' }] } }]
  assert.ok(expand({ cases }).errors.some(error => /cannot replace available target expansion/.test(error)))
  const missing = expand({ cases: [{ id: 'ACC-TEST-MISSING', title: 'missing', targets: ['CT-desktop-win32-rc5'], applicability: { versions: ['dsh-0.2.2-rc.5'], hosts: ['desktop'], platforms: ['win32'], artifacts: ['dsh-electron'], backends: ['openssh'] } }] })
  assert.ok(missing.errors.some(error => /no expansion/.test(error)))
})

test('forged SSH exclusion codes and missing exclusions fail closed', () => {
  const sshCase = { id: 'ACC-TEST-SSH-EXCLUSION', title: 'SSH', capabilities: ['ssh'], requirements: ['REMOTE-001'], targets: ['CT-desktop-win32-rc5'], applicability: { versions: ['dsh-0.2.2-rc.5'], hosts: ['desktop'], platforms: ['win32'], artifacts: ['dsh-electron'], backends: ['openssh'], exclusions: [{ target: 'CT-desktop-win32-rc5', versions: ['dsh-0.2.2-rc.5'], code: 'frozen-target-no-ssh-backend', reason: 'frozen local target' }] } }
  assert.deepEqual(expand({ cases: [sshCase], stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } }).errors, [])
  assert.ok(!expand({ cases: [sshCase] }).expansions.some(row => row.targetId === 'CT-desktop-win32-rc5'))
  const removed = structuredClone(sshCase)
  removed.applicability.exclusions = []
  assert.ok(expand({ cases: [removed] }).errors.some(error => /no expansion/.test(error)))
  const forged = structuredClone(sshCase)
  forged.capabilities = []
  forged.requirements = []
  assert.ok(expand({ cases: [forged] }).errors.some(error => /forged SSH exclusion basis/.test(error)))
  const unknown = structuredClone(sshCase)
  unknown.applicability.exclusions[0].target = 'CT-web-win32-rc5'
  assert.ok(expand({ cases: [unknown] }).errors.some(error => /unknown exact version|forged SSH/.test(error)))
})

test('frozen target backend changes invalidate only that target exclusion', () => {
  const item = structuredClone(caseEntries().find(item => item.id === 'ACC-PLAT-017'))
  const certification = structuredClone(read('scripts/acceptance/certification.json'))
  const target = certification.targets.find(target => target.id === 'CT-desktop-win32-rc5')
  target.backends = ['windows-acl', 'windows-job', 'sqlite-wal', 'named-pipe', 'openssh']
  const result = expand({ cases: [item], certification, stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } })
  assert.ok(result.errors.some(error => /forged SSH exclusion basis/.test(error)))
  assert.ok(result.errors.some(error => /cannot replace available target expansion CT-desktop-win32-rc5/.test(error)))
  assert.ok(!result.errors.some(error => /CT-tui-win32-0202: forged/.test(error)))
  assert.ok(result.expansions.some(row => row.targetId === 'CT-desktop-win32-rc5'))
  assert.ok(!result.expansions.some(row => row.targetId === 'CT-tui-win32-0202'))
  item.applicability.exclusions[0].versions = ['tui-0.20.2']
  assert.ok(expand({ cases: [item], certification, stage: { frozenDenominators: { cases: 1, obligations: 228, certificationTargets: 19 } } }).errors.some(error => /exclusion has unknown exact version/.test(error)))
})

test('architecture is explicit and no-CT-required cases stay separate', () => {
  const result = expand()
  assert.equal(result.summary.noCtRequired.length, 244)
  assert.deepEqual(new Set(result.expansions.filter(row => row.targetId === null).map(row => row.caseId)), new Set(result.summary.noCtRequired))
  assert.ok(result.expansions.every(row => (row.targetId === null) === result.summary.noCtRequired.includes(row.caseId)))
  const arch = context().model.axes.architectures
  assert.equal(arch.length, 6)
  assert.ok(result.summary.noCtRequired.every(id => id.startsWith('ACC-')))
})

test('no-CT cases expand exact local and TUI versions with targetId null', () => {
  const certificationTargets = context().certification.targets.length
  const local = loadSupportMatrix().local
  const support = expand({
    cases: [{ id: 'ACC-TEST-NOCT', title: 'no CT', applicability: { versions: ['support-matrix'] } }],
    stage: { frozenDenominators: { cases: 1, certificationTargets } },
  })
  assert.deepEqual(support.errors, [])
  assert.equal(support.expansions.length, local.length)
  assert.ok(support.expansions.every(row => row.targetId === null && row.status === 'NOT_RUN'))
  assert.ok(support.expansions.some(row => row.version === '0.1.5-rc.2'))
  const tui = expand({
    cases: [{ id: 'ACC-TEST-TUI', title: 'TUI no CT', applicability: { versions: ['tui-0.20.2'], hosts: ['tui'], platforms: ['darwin'] } }],
    stage: { frozenDenominators: { cases: 1, certificationTargets } },
  })
  assert.deepEqual(tui.errors, [])
  assert.deepEqual(tui.expansions.map(row => ({ targetId: row.targetId, version: row.version, status: row.status })), [
    { targetId: null, version: 'tui-0.20.2', status: 'NOT_RUN' },
  ])
})

test('explicit exact versions filter expansion and reject unsupported versions', () => {
  const certificationTargets = context().certification.targets.length
  const exact = expand({
    cases: [{ id: 'ACC-TEST-EXACT', title: 'exact', applicability: { versions: ['dsh-0.2.2-rc.5', 'tui-0.20.2'], hosts: ['tui'], platforms: ['darwin'] } }],
    stage: { frozenDenominators: { cases: 1, certificationTargets } },
  })
  assert.deepEqual(exact.errors, [])
  assert.deepEqual(exact.expansions.map(row => row.version).sort(), ['0.2.2-rc.5', 'tui-0.20.2'])
  assert.ok(exact.expansions.every(row => row.targetId === null && row.status === 'NOT_RUN'))
  const unsupported = expand({
    cases: [{ id: 'ACC-TEST-UNSUPPORTED', title: 'unsupported', applicability: { versions: ['dsh-9.9.9'] } }],
    stage: { frozenDenominators: { cases: 1, certificationTargets } },
  })
  assert.ok(unsupported.errors.some(error => /unsupported exact version/u.test(error)))
  assert.equal(unsupported.expansions.length, 0)
})

test('shared-logic and memory-scoped cases remain NOT_RUN and never certify', () => {
  const sharedLogic = caseEntries().filter(item => item.evidence?.scope === 'shared-logic').map(item => item.id)
  assert.ok(sharedLogic.length > 0)
  const result = expand()
  assert.equal(result.summary.status, 'NOT_RUN')
  assert.equal(result.summary.certification, false)
  const rows = result.expansions.filter(row => sharedLogic.includes(row.caseId))
  assert.ok(rows.length > 0)
  assert.ok(rows.every(row => row.status === 'NOT_RUN'))
})
