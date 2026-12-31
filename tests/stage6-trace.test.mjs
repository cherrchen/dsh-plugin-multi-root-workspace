import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { loadRegistry, REPO_ROOT } from '../scripts/check-acceptance.mjs'
import { decisionAxesValidator, MAX_EVIDENCE_BYTES, sha256 } from '../scripts/lib/acceptance-evidence.mjs'
import { assertStage6Declaration, assertStage6Rebind, assertStage6Scope, stage6HistoryTrace, stage6ProductTrace, stage6ReferenceTrace, stage6SourceTrace } from '../scripts/lib/stage6-trace.mjs'

const { scope, design, receipts, assertions, obligations, exclusions, profiles } = stage6ProductTrace()
const { cases } = loadRegistry()
const due = cases.filter(item => item.verification.implementation_stage === 'stage-6')
const slots = id => scope.cases['ACC-' + id].combinations
const mandatory = row => row.kind === 'mandatory'
const variants = ['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace']
const rc5 = 'dsh-0.2.2-rc.5'
const alpha = 'dsh-0.2.3-alpha.4'
const count = (rows, key) => Object.fromEntries(Object.entries(Object.groupBy(rows, key)).map(([k, v]) => [k, v.length]))

test('T keeps all design, assertion and obligation partitions independent of the E execution inventory', () => {
  assert.deepEqual(Object.keys(scope.cases), due.map(row => row.id))
  assert.equal(due.length, 246)
  assert.equal(due.filter(item => !item.targets?.length).length, 207)
  assert.deepEqual(count(assertions, row => row.stage), { '5f': 26, 'stage-6': 917, ci: 66, release: 21 })
  assert.deepEqual(count(obligations, row => row.kind), { delta: 21, inv: 77, eng: 6, req: 86, vor: 25, x: 13 })
  for (const item of cases) {
    const linked = assertions.filter(row => row.caseId === item.id)
    assert.deepEqual(linked.map(row => row.assertion), item.verification.assertions)
    for (const [i, row] of linked.entries()) {
      assert.equal(row.index, i)
      assert.equal(row.status, 'NOT_RUN')
      assert.deepEqual(row.preconditions, item.verification.preconditions)
      assert.deepEqual(row.notes, item.evidence.notes ?? [])
      assert.deepEqual(row.requires, item.evidence.requirements)
      if (row.assertion.kind === 'deny') assert.ok(row.assertion.effect)
      for (const ref of row.refs) {
        const link = obligations.find(entry => entry.id === ref)
        assert.ok(link.cases.some(c => c.caseId === row.caseId && c.stage === row.stage), row.caseId + ' ' + ref)
      }
    }
  }
  for (const id of ['VOR-13', 'VOR-19']) {
    const links = obligations.find(entry => entry.id === id).cases
    assert.deepEqual(new Set(links.map(row => row.stage)), new Set(['ci', 'release']))
  }
  for (const [index, id] of ['LIFE-011', 'LIFE-012', 'LIFE-013', 'LIFE-014'].entries()) {
    assert.ok(due.find(row => row.id === 'ACC-' + id).title.includes('LC-' + (index + 1)))
    assert.ok(slots(id).some(mandatory))
  }
  assert.deepEqual([profiles.full.expectedTargets, profiles.full.expectedSlots], [19, 559])
  assert.deepEqual([profiles[rc5].expectedTargets, profiles[rc5].expectedSlots], [11, 215])
  assert.equal(design.length, 6150)
  assert.ok(design.every(row => row.status === 'NOT_RUN'))
  assert.equal(design.filter(row => row.selection === 'later-compatibility').length, 4646)
  assert.equal(new Set(design.map(row => JSON.stringify([row.caseId, row.targetId, row.version]))).size, design.length)
})

test('T preserves seven exact axes, declared CTs, no-CT nulls and two independent package names per mandatory product slot', () => {
  const valid = decisionAxesValidator(REPO_ROOT)
  const all = Object.values(scope.cases).flatMap(entry => entry.combinations)
  assert.deepEqual(count(all, row => row.kind), { mandatory: 3189, optional: 160, excluded: 9 })
  assert.ok(Buffer.byteLength(JSON.stringify(scope)) < MAX_EVIDENCE_BYTES)
  for (const item of due) {
    const row = scope.cases[item.id]
    assert.equal(row.level, item.evidence.level)
    assert.deepEqual(new Set(row.combinations.map(slot => slot.targetId)), new Set(item.targets ?? [null]))
    if (item.id === 'ACC-GOV-008' || item.id === 'ACC-HOST-012') continue
    const grouped = new Map()
    for (const slot of row.combinations) {
      assert.ok(valid(item, slot), item.id + ' ' + JSON.stringify(slot))
      assert.ok(slot.basis.trim())
      const key = JSON.stringify([slot.targetId, slot.axes])
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(slot)
      if (slot.exclusionCode) assert.equal(item.id, 'ACC-PLAT-017')
      if (!mandatory(slot)) {
        assert.equal(Object.hasOwn(slot, 'variant'), false)
        assert.equal(Object.hasOwn(slot, 'verificationClass'), false)
      } else {
        assert.notEqual(slot.verificationClass, 'shared-logic')
        assert.ok(design.some(entry => entry.selection === 'stage-6' && entry.caseId === item.id &&
          entry.targetId === slot.targetId && entry.version === slot.axes.versions[0]))
      }
    }
    for (const group of grouped.values()) {
      if (group.some(mandatory)) assert.deepEqual(group.map(slot => slot.variant), variants)
      else assert.equal(group.length, 1)
    }
  }
})

test('T scopes governance and unavailable Linux Desktop exactly, preserving mixed-target observations', () => {
  assert.deepEqual(slots('GOV-008'), [{
    kind: 'mandatory', basis: 'RDR-02 GOV-008 unit/shared-logic', targetId: null, axes: {},
    verificationClass: 'shared-logic', variant: 'governance',
  }])
  const desktop = cases.find(item => item.id === 'ACC-HOST-012')
  assert.deepEqual(slots('HOST-012'), [{ kind: 'excluded', basis: 'no-official-linux-desktop-artifact',
    targetId: 'CT-desktop-linux-rc5', axes: desktop.applicability }])
  assert.equal(assertions.filter(row => row.caseId === desktop.id && row.status === 'NOT_RUN').length, 3)
  for (const id of ['HOST-002', 'HOST-014']) {
    const chosen = slots(id)
    assert.deepEqual(new Set(chosen.filter(mandatory).map(row => row.axes.platforms[0])), new Set(['darwin', 'win32']))
    assert.deepEqual(chosen.filter(row => row.kind === 'excluded'), ['native', 'enhanced'].map(mode => ({
      kind: 'excluded', basis: 'no-official-linux-desktop-artifact', targetId: 'CT-desktop-linux-rc5',
      axes: { modes: [mode], hosts: ['desktop'], platforms: ['linux'], versions: [rc5],
        artifacts: ['dsh-electron'], backends: ['unix-socket'], architectures: ['host-platform-adapter'] },
    })))
    assert.equal(receipts['ACC-' + id][0].status, 'NOT_RUN')
  }
  for (const id of ['HOST-020', 'HOST-021']) {
    assert.ok(receipts['ACC-' + id].some(row => row.companion === 'desktop'))
    assert.ok(slots(id).every(row => row.axes.hosts[0] !== 'desktop'))
  }
  for (const id of ['PLAT-001', 'PLAT-002', 'PLAT-003', 'PLAT-008', 'PLAT-011']) {
    assert.ok(slots(id).some(slot => slot.kind === 'optional' && slot.targetId === 'CT-desktop-linux-rc5'))
    assert.ok(slots(id).some(slot => mandatory(slot) && slot.targetId === 'CT-web-linux-rc5'))
    assert.ok(slots(id).every(slot => slot.kind !== 'excluded'))
  }
})

test('T keeps exact pins, separate Windows B/C and OS observations without changing the certification profile', () => {
  for (const id of ['HOST-019', 'HOST-025']) {
    const rows = slots(id)
    assert.equal(new Set(rows.map(row => row.targetId)).size, 4)
    assert.ok(rows.every(row => mandatory(row) && row.verificationClass === 'host-runtime'))
    assert.deepEqual(new Set(rows.map(row => row.axes.versions[0])), new Set(id === 'HOST-019' ? [rc5, alpha] : [alpha]))
  }
  for (const id of ['REVIEW-008', 'REVIEW-010']) {
    assert.deepEqual(new Set(slots(id).map(row => row.axes.versions[0])), new Set(['dsh-0.2.1-rc.5', rc5]))
  }
  for (const id of ['OPS-001', 'OPS-010']) {
    assert.ok(receipts['ACC-' + id].some(row => row.companion === 'dsh-0.1.7-rc.2'))
  }
  assert.deepEqual(Object.keys(receipts).filter(id => receipts[id].some(note => note.runner === 'windows-2025')),
    ['ACC-PLAT-004', 'ACC-PLAT-012', 'ACC-PLAT-017'])
  assert.equal(exclusions.length, 2)
  for (const target of exclusions) {
    const rows = slots('PLAT-017').filter(row => row.targetId === target.target)
    assert.equal(rows.length, 2)
    assert.ok(rows.every(row => row.kind === 'excluded' && row.exclusionCode === 'frozen-target-no-ssh-backend' &&
      row.basis === target.reason && row.axes.versions[0] === target.versions[0]))
  }
  for (const id of ['PLAT-017', 'REMOTE-009', 'REMOTE-011', 'REMOTE-018', 'REMOTE-027']) {
    const selected = slots(id).filter(mandatory)
    assert.deepEqual(new Set(selected.map(slot => slot.axes.backends[0])), new Set(['openssh', 'wsl-bridge']))
    assert.ok(selected.every(slot => slot.axes.platforms[0] === 'win32'))
  }
  for (const id of ['CORE-052', 'EXEC-051', 'PLAT-001', 'PLAT-003', 'PLAT-011']) {
    assert.deepEqual(new Set(slots(id).filter(mandatory).map(row => row.axes.backends[0])), new Set(['bwrap', 'landlock']))
  }
  assert.ok(slots('CORE-052').every(row => row.basis.includes('ext4')))
  assert.ok(slots('CORE-053').every(row => row.basis.includes('NTFS')))
})

test('T rejects tampering with the original inventory even when the target count stays unchanged', () => {
  const canonical = JSON.stringify(scope)
  assertStage6Scope(JSON.parse(canonical))
  for (const change of [
    rows => { rows['ACC-GOV-008'].level = 'integration' },
    rows => { rows['ACC-CORE-052'].combinations[0].targetId = 'CT-web-linux-rc5' },
    rows => { rows['ACC-HOST-012'].combinations[0].kind = 'mandatory' },
    rows => { rows['ACC-HOST-014'].combinations.pop() },
    rows => { rows['ACC-HOST-019'].combinations[1].variant = variants[0] },
    rows => { rows['ACC-HOST-025'].combinations[0].axes.versions = [rc5] },
    rows => { rows['ACC-PLAT-017'].combinations.find(row => row.exclusionCode).basis = 'absent' },
    rows => { rows['ACC-EXEC-020'].combinations[0].kind = 'optional' },
  ]) {
    const changed = JSON.parse(canonical)
    change(changed.cases)
    assert.throws(() => assertStage6Scope(changed), /product inventory differs/u)
  }
  // Drift alarm only; E must still receive a digest from independent review.
  assert.equal(sha256(canonical), 'e0bf74a1e33e0faefa665296a1cfeee5af840311e4aa4cf39b2ff3d0ebe13c64')
})

const { additions, shared, runtime, native, resolved } = stage6ReferenceTrace()

test('T resolves original entry labels, assertion ordinals and actual checks, never upgrading adjacent behavior', () => {
  assert.equal(additions.length, 29)
  assert.equal(additions.flatMap(row => row.tests).length, 216)
  assert.equal(additions.flatMap(row => row.responsibilities).length, 325)
  assert.equal(additions.flatMap(row => row.exports).length, 146)
  for (const row of additions) {
    assert.deepEqual(row.exports.map(entry => entry.label), row.targetSymbols)
    assert.deepEqual(row.tests.map(entry => entry.title), row.targetTestNames)
    assert.deepEqual(row.responsibilities.map(entry => entry.caseId), row.caseIds)
    for (const entry of row.exports) {
      if (entry.name === null) {
        assert.equal(entry.label, 'git')
        assert.equal(row.targetEntry, 'packages/features/src/remote.ts')
        assert.equal(entry.relation, 'no-export')
      } else {
        assert.ok(entry.path.startsWith('packages/'))
        assert.ok(entry.line > 0)
      }
    }
    for (const item of row.responsibilities) {
      assert.equal(item.status, 'NOT_RUN')
      assert.deepEqual(item.indices, assertions.filter(ref => ref.caseId === item.caseId).map(ref => ref.index))
    }
  }
  assert.equal(shared.length, 137)
  assert.equal(shared.filter(row => row.relation === 'context-only').length, 46)
  const listing = shared.filter(row => row.caseId === 'ACC-FILES-003')
  assert.equal(listing.length, 2)
  assert.ok(listing.every(row => row.original.index === 0 && row.relation === 'context-only'))
  const binding = listing.find(row => row.testName.includes('read and directoryListing'))
  assert.deepEqual(binding.observation.focus.map(ref => ref.index), [2])
  assert.equal(native.length, 43)
  assert.equal(native.filter(row => row.relation === 'context-only').length, 6)
  for (const { original, observation, relation } of [...shared, ...native]) {
    const item = assertions.find(row => row.caseId === original.caseId && row.index === original.index)
    assert.equal(original.assertionSha256, sha256(JSON.stringify(item.assertion)))
    assert.equal(original.status, 'NOT_RUN')
    if (relation === 'partial') assert.ok(observation.focus.some(ref =>
      ref.caseId === original.caseId && ref.index === original.index))
  }
  for (const [id, phrase] of [['WORKTREE-007', '稍后提醒'], ['OPS-002', 'Auto Review'], ['PLAT-017', '团队']]) {
    const row = shared.find(entry => entry.caseId === 'ACC-' + id && entry.observation.behavior.includes(phrase))
    assert.equal(row.relation, 'context-only')
  }
})

test('T keeps 251 operational references distinct from native platform observations and the three prior skips', () => {
  assert.equal(runtime.length, 33)
  assert.equal(runtime.flatMap(row => row.references).length, 251)
  assert.equal(resolved.length, 330)
  const all = new Set([
    ...runtime.flatMap(row => row.references), ...native.map(row => row.observation),
    ...additions.flatMap(row => row.tests), ...resolved.map(row => row.observation),
  ])
  assert.equal(all.size, 475)
  for (const row of all) {
    assert.ok(row.focus.length && row.behavior && row.line > 0 && row.status === 'NOT_RUN')
    assert.match(row.declarationSha256, /^[0-9a-f]{64}$/u)
    for (const claim of row.proof) {
      assert.ok(claim.line >= row.line)
      assert.match(claim.hash, /^[0-9a-f]{64}$/u)
    }
  }
  const prior = resolved.filter(row => row.historicalLimitation)
  assert.deepEqual(prior.map(row => row.caseId).sort(), ['ACC-CORE-052', 'ACC-CORE-053', 'ACC-PLAT-017'])
  for (const row of prior) {
    assert.equal(row.historicalLimitation.result, 'SKIPPED')
    assert.equal(row.observation.status, 'NOT_RUN')
    assert.match(row.observation.conditions.join(), row.caseId === 'ACC-CORE-052' ? /DSH_EXT4_ACCEPTANCE/u : /win32/u)
  }
  assert.ok(native.some(row => row.obligation === 'RT-PHYS-01' &&
    row.observation.conditions.join().includes('DSH_DUPLICATE_EXT4')))
  const sqlite = runtime.find(row => row.id === 'RT-SQLITE-01')
  const ipc = runtime.find(row => row.id === 'RT-IPC-02')
  for (const [id, title, caseId, index] of [
    ['RT-IPC-02', 'rejects a stale profile binding epoch with profile-mismatch', 'ACC-CORE-007', 3],
    ['RT-SQLITE-02', 'cancels or times out budgeted recovery and mutation without writing', 'ACC-CORE-072', 2],
  ]) {
    const observation = runtime.find(row => row.id === id).references.find(row => row.title === title)
    assert.equal(observation.contextOnly, true)
    assert.ok(observation.focus.some(ref => ref.caseId === caseId && ref.index === index))
  }
  const critical = [...all].filter(row => row.focus.some(ref =>
    ref.caseId === 'ACC-CORE-007' || ref.caseId === 'ACC-CORE-072'))
  assert.equal(critical.length, 8)
  const crossStore = critical.filter(row => row.focus.some(ref => ref.caseId === 'ACC-CORE-007'))
  assert.equal(crossStore.length, 3)
  assert.ok(crossStore.every(row => row.contextOnly))
  const recovery = critical.filter(row => row.focus.some(ref => ref.caseId === 'ACC-CORE-072') && !row.contextOnly)
  assert.equal(recovery.length, 3)
  assert.equal(recovery.filter(row => row.focus.some(ref => ref.index === 0)).length, 2)
  assert.ok(recovery.every(row => row.focus.every(ref => ref.index !== 2)))
  assert.equal(sqlite.revision.replacement.length, 2)
  assert.equal(ipc.revision.replacement.length, 1)
  for (const row of [sqlite, ipc]) {
    assert.ok(!row.testNames.includes(row.revision.previous))
    assert.ok(row.revision.replacement.every(name => row.testNames.includes(name)))
    assert.ok(row.references.some(ref => ref.title.includes('foreign platforms') && !ref.conditions.join().includes('win32')))
  }
  assert.match(sqlite.references.find(row => row.title === sqlite.revision.replacement[1]).conditions.join(), /skipIf.*win32/u)
  assert.ok(ipc.references.some(row => row.conditions.includes('context.skip()')))
  assert.ok(native.some(row => row.obligation === 'RT-IPC-02' && row.observation.behavior.includes('Windows pipe')))
})

test('T rejects a same-named declaration with a changed guard, assertion or callback', () => {
  const observation = resolved.find(row => row.historicalLimitation).observation
  assertStage6Declaration(observation)
  assert.throws(() => assertStage6Declaration({ ...observation, conditions: [] }), /declaration drift/u)
  assert.throws(() => assertStage6Declaration({ ...observation, declarationSha256: '0'.repeat(64) }), /declaration drift/u)
  assert.throws(() => assertStage6Declaration({ ...observation, title: 'not the registered test' }), /declaration drift/u)
  assert.throws(() => assertStage6Declaration({ ...observation, proof: [] }), /declaration drift/u)
  const revised = structuredClone(observation)
  revised.proof[0].hash = '0'.repeat(64)
  assert.throws(() => assertStage6Declaration(revised), /declaration drift/u)
})

const { origins, sourceOnly } = stage6SourceTrace()

test('T preserves each signed historical association, including non-test references and duplicate target paths', () => {
  assert.equal(origins.length, 1218)
  assert.equal(new Set(origins.map(row => row.sourcePath)).size, 291)
  assert.equal(new Set(origins.map(row => row.caseId + '\0' + row.sourcePath)).size, 1218)
  assert.deepEqual(count(origins, row => row.status), { retained: 674, migrated: 544 })
  assert.deepEqual(count(origins, row => row.testNameStatus), { resolved: 330, unresolved: 774, 'not-applicable': 114 })
  for (const [index, row] of origins.entries()) {
    assert.equal(row.index, index)
    assert.equal(row.origin.commit, 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e')
    assert.match(row.origin.object, /^[0-9a-f]{40}$/u)
    assert.equal(row.origin.type, row.sourcePath.endsWith('/') ? 'tree' : 'blob')
    assert.equal(row.statusNow, 'NOT_RUN')
    assert.ok(row.responsibility.length)
    assert.ok(row.responsibility.every(ref => ref.status === 'NOT_RUN' && ref.caseId === row.caseId))
  }
  assert.equal(sourceOnly.length, 114)
  assert.deepEqual(count(sourceOnly, row => row.status), { retained: 87, migrated: 27 })
  assert.equal(new Set(sourceOnly.map(row => row.site.path)).size, 50)
  for (const row of sourceOnly) {
    assert.equal(row.targetTestPath, null)
    assert.equal(row.targetTestName, null)
    assert.equal(row.site.path, row.targetEntry)
    assert.ok(row.site.line > 0 && row.site.anchor && row.site.behavior)
    assert.equal(row.relationNow, row.focus.length ? 'source-reference' : 'context-only')
    assert.ok(row.focus.every(ref => ref.caseId === row.caseId && ref.status === 'NOT_RUN'))
  }
  const pipe = sourceOnly.filter(row => row.caseId === 'ACC-PLAT-007')
  assert.deepEqual(new Set(pipe.map(row => row.sourcePath)), new Set(['src/authority/protocol.ts', 'src/authority/native-win32.ts']))
  assert.equal(new Set(pipe.map(row => row.site.path)).size, 1)
  assert.equal(sourceOnly.find(row => row.caseId === 'ACC-HOST-012').relationNow, 'context-only')
  const cleanup = sourceOnly.find(row => row.caseId === 'ACC-WORKTREE-007')
  assert.equal(cleanup.relationNow, 'context-only')
  assert.match(cleanup.site.behavior, /path\/rootAddedAt/u)
})

const history = stage6HistoryTrace()

test('T compares each historical association with reviewed checks without promoting a partial or adjacent link', () => {
  assert.equal(history.length, origins.length)
  const unnamed = history.filter(row => row.testNameStatus === 'unresolved')
  assert.equal(unnamed.length, 774)
  assert.equal(new Set(unnamed.flatMap(row => row.tests.map(entry =>
    JSON.stringify([entry.testFile, entry.title, entry.branch])))).size, 570)
  assert.equal(new Set(unnamed.map(row => row.targetTestPath)).size, 161)
  assert.equal(new Set(unnamed.map(row => row.targetTestPath + '\0' + row.caseId)).size, 740)
  assert.deepEqual(count(unnamed, row => row.status), { retained: 587, migrated: 187 })
  assert.deepEqual(count(history, row => row.testNameStatus + '/' + row.relationNow), {
    'unresolved/partial': 388, 'unresolved/context-only': 386,
    'resolved/partial': 225, 'resolved/context-only': 105,
    'not-applicable/source-reference': 88, 'not-applicable/context-only': 26,
  })
  for (const [index, row] of history.entries()) {
    const original = origins[index]
    for (const key of Object.keys(original)) assert.deepEqual(row[key], original[key])
    const item = cases.find(entry => entry.id === row.caseId)
    assert.equal(row.obligation.title, item.title)
    assert.deepEqual(row.obligation.assertions, item.verification.assertions)
    assert.deepEqual(row.obligation.preconditions, item.verification.preconditions)
    assert.equal(row.obligation.level, item.evidence.level)
    assert.equal(row.obligation.scope, item.evidence.scope)
    if (row.testNameStatus === 'not-applicable') {
      assert.ok(row.site && !row.tests)
      continue
    }
    assert.ok(row.tests.length)
    if (row.testNameStatus === 'resolved') {
      assert.deepEqual(row.tests.map(entry => entry.title), [row.targetTestName])
    } else {
      assert.equal(row.targetTestName, null)
    }
    for (const entry of row.tests) {
      assert.equal(entry.testFile, row.targetTestPath)
      assert.ok(entry.line && entry.behavior && entry.declarationSha256)
      assert.equal(entry.status, 'NOT_RUN')
    }
    const focus = row.responsibility.filter(ref => row.tests.some(entry =>
      !entry.contextOnly && entry.focus.some(link => link.caseId === row.caseId && link.index === ref.index)))
    assert.deepEqual(row.focus, focus)
    assert.equal(row.relationNow, focus.length ? 'partial' : 'context-only')
  }
  assert.equal(history.filter(row => row.historicalLimitation).length, 3)
  assert.ok(history.filter(row => row.caseId === 'ACC-CORE-007').every(row => !row.focus.length))
  assert.ok(history.filter(row => row.caseId === 'ACC-CORE-072' || row.caseId === 'ACC-WORKTREE-007')
    .every(row => row.focus.every(ref => ref.index !== 2)))
})

test('T keeps the two same-titled guarded parity checks distinct', () => {
  const row = history.find(entry => entry.caseId === 'ACC-CORE-041' && entry.targetTestPath === 'tests/fs-parity.spec.ts')
  const branches = row.tests.filter(entry => entry.branch)
  assert.equal(branches.length, 2)
  const [patch, bytes] = branches
  assert.equal(patch.title, bytes.title)
  assert.match(patch.branch, /patchText/u)
  assert.match(bytes.branch, /writeBytes/u)
  assert.notEqual(patch.proof[0].hash, bytes.proof[0].hash)
  for (const branch of branches) assertStage6Declaration(branch)
  assert.throws(() => assertStage6Declaration({ ...patch, branch: bytes.branch }), /declaration drift/u)
  assert.throws(() => assertStage6Declaration({ ...patch, branch: undefined }), /declaration drift/u)
})

test('T separates exact checks from neighboring API, platform and packaging behavior', () => {
  // Signed migration indices, zero-based. A single source may have both
  // a useful check and a separate, explicitly adjacent declaration.
  for (const index of [85, 149, 245, 1148, 1157, 1180, 1182, 1183, 1217]) {
    assert.equal(history[index].relationNow, 'context-only')
  }
  for (const [index, expected] of [
    [6, [1]], [52, [1]], [103, [0, 1]], [1125, [0, 1]], [1134, [0]], [1142, [1]], [1195, [1]],
  ]) assert.deepEqual(history[index].focus.map(ref => ref.index), expected)
  for (const [index, title] of [[6, 'target contract'], [52, 'appends after'], [1134, 'Windows cleanup']]) {
    assert.equal(history[index].tests.find(entry => entry.title.includes(title)).contextOnly, true)
  }
  const grant = history[52].tests.find(entry => !entry.contextOnly)
  assert.match(grant.title, /VOR-04/u)
  assert.ok(grant.proof.length >= 7)
  const removal = history[478].tests[0]
  assert.equal(removal.declarationSha256, history[977].tests[0].declarationSha256)
  assert.match(removal.behavior, /add-dirs/u)
  assert.ok(removal.proof.length >= 7)
  assert.ok(history[1184].tests[0].proof.length >= 10)
  assert.equal(history[1184].tests[0].declarationSha256, history[1187].tests[0].declarationSha256)
})

test('T keeps the frozen inputs untouched and binds the three reviewed rows only through exact digests and complete groups', () => {
  // The frozen history keeps the original reviewed checks. Each rebind is
  // recorded textually with both declaration digests and both complete
  // assertion groups; the LSP rejection-code rewrite is a different refusal
  // surface, never an equivalent execution path.
  const frozenPath = join(REPO_ROOT, 'scripts/stage6-trace/history.json')
  assert.equal(sha256(readFileSync(frozenPath)), '797f64981dabe4d68886f87100171fdc254e8210864b605ffc78ee8eed03aae3')
  assert.equal(sha256(readFileSync(join(REPO_ROOT, 'scripts/stage6-trace/observations.json'))),
    'ce57bcf6b8623d20a408e7d2112ce2bda6a513a3e6d828722ffb65ca1e2bac1c')
  assert.equal(sha256(readFileSync(join(REPO_ROOT, 'scripts/stage6-trace/sources.json'))),
    'f32dea345e621257bc9063cc4e3e7df2b7df7b83828a4ed3a13e29ecc4fee513')
  const lib = readFileSync(join(REPO_ROOT, 'scripts/lib/stage6-trace.mjs'), 'utf8')
  for (const pin of [
    '797f64981dabe4d68886f87100171fdc254e8210864b605ffc78ee8eed03aae3',
    'ce57bcf6b8623d20a408e7d2112ce2bda6a513a3e6d828722ffb65ca1e2bac1c',
    'f32dea345e621257bc9063cc4e3e7df2b7df7b83828a4ed3a13e29ecc4fee513',
  ]) assert.ok(lib.includes(pin))
  const frozen = JSON.parse(readFileSync(frozenPath, 'utf8'))
  for (const [path, title, sibling, conditions, previousDigest, digest, previous, current] of [
    ['tests/client-worktree.spec.tsx', 'sends the access chosen for each selected row',
      'closes the Dialog on a stale long poll instead of remounting it', [],
      'a871d197c9d6d118705adf268bec274dcec5b8c7abc967183d12032e0c0747a2',
      'c60c1445d30514c300a821980d4f2902abc8f77763f3e30a37b75a220afec9ea',
      ['f7749f1489792ad7487900539af01109f750eda0fbec8a42231e90f485721918',
        '2a0900e84bfc820000d0ac70f041330fccf1c44a96236482d5f0dd86efb12604'],
      ['f7749f1489792ad7487900539af01109f750eda0fbec8a42231e90f485721918',
        'd9791b7515270033e6ce7c202de81f91039816e2e2dbee691322f07b9e926464']],
    ['tests/lsp-workspaces.e2e.ts', 'initializes and pools real stdio servers independently for the primary and additional roots',
      'serves two concurrent sessions by their own primary, and pools three same-named files apart', [],
      'a154ef9c768fdf5e3c87c6c696e972fda22441635cc7a138add901f53472c5fe',
      '7956768af9edd25baf5bfa5323902219384a1f4001178b29e6ff838d7fab95ea',
      ['766822941f80faf1affe6de94509fc5cd679fb87e148868f22b94b74019e4e13',
        'a155d3eab7542095e09a13ae91651c932c605080089c92d0579e0f609f281efd'],
      ['766822941f80faf1affe6de94509fc5cd679fb87e148868f22b94b74019e4e13',
        '0b814d127163db25578cb4abc06c85113ec9ed76ff0fdd7972cbd9184b5c1abd']],
    ['tests/lsp-workspaces.e2e.ts', 'does not route a redirected root to its new target',
      'serves two concurrent sessions by their own primary, and pools three same-named files apart',
      ["it.skipIf(process.platform !== 'win32' && symlinkUnsupportedReason() !== undefined)"],
      '2352d77fe45d79a43df1470891dc04d6faf961eb5ada8d4a474cd06e04fe9890',
      '5b8787a877fa31e1eda0f7fc56802b59cca182b8a9c1e52403decbb8e770662a',
      ['65c19e4237168c80e22b3c5568ddc78f8ec6cd789a165d1bb0424063d415aab0'],
      ['4cd70d2bd14b528698da5fa9244cfdc080bb3f7b3296fb42274ba894e7cee307']],
  ]) {
    const frozenRow = frozen[path].observations.find(entry => entry.title === title)
    // The frozen row still carries the complete original group verbatim.
    assert.deepEqual(frozenRow.checks, previous)
    assert.deepEqual(frozenRow.conditions ?? [], conditions)
    const row = { testFile: path, title, conditions: frozenRow.conditions, checks: frozenRow.checks }
    const rebound = assertStage6Rebind(row)
    assert.equal(rebound.declarationSha256, digest)
    assert.notEqual(digest, previousDigest)
    assert.deepEqual(rebound.conditions, conditions)
    assert.deepEqual(rebound.proof.map(claim => claim.hash), current)
    // Removing any member of the frozen group loses the rebind entirely, and
    // a reordered, duplicated or already-rewritten group is just as rejected.
    const drifted = [previous.slice(0, -1), previous.slice(1), [...previous, previous[0]], current]
    if (previous.length > 1) drifted.push([...previous].reverse())
    for (const checks of drifted) {
      assert.throws(() => assertStage6Rebind({ ...row, checks }), /incomplete rebind group/u)
    }
    // Wrong conditions or a wrong title never reach the rebind.
    assert.throws(() => assertStage6Rebind({ ...row, conditions: ['it.each([0])'] }), /test condition changed/u)
    assert.throws(() => assertStage6Rebind({ ...row, title: title + ' (drifted)' }), /missing or duplicate test/u)
    // A non-canonical path spelling or a fabricated branch is rejected
    // outright instead of degrading to a looser match.
    assert.throws(() => assertStage6Rebind({ ...row, testFile: path.replace('tests/', 'tests/./') }), /invalid test path/u)
    assert.throws(() => assertStage6Rebind({ ...row, branch: '' }), /no reviewed rebind/u)
    if (conditions.length) {
      assert.throws(() => assertStage6Rebind({ ...row, branch: conditions[0] }), /no reviewed rebind/u)
    }
    // A same-file declaration without a reviewed rebind stays rejected.
    assert.throws(() => assertStage6Rebind({ ...row, title: sibling, conditions: [] }), /no reviewed rebind/u)
    // The observation produced through the trace keeps the original proof
    // shape and NOT_RUN status while pinning the current declaration.
    const traced = history.flatMap(entry => entry.tests ?? [])
      .find(entry => entry.testFile === path && entry.title === title)
    assert.equal(traced.status, 'NOT_RUN')
    assert.deepEqual(traced.declarationSha256, digest)
    assert.deepEqual(traced.proof.map(claim => claim.hash), current)
    assert.ok(traced.focus.length)
    assertStage6Declaration(traced)
    const tampered = [
      { ...traced, declarationSha256: '0'.repeat(64) },
      { ...traced, declarationSha256: previousDigest },
      { ...traced, conditions: ['it.each([0])'] },
      { ...traced, title: title + ' (drifted)' },
      { ...traced, branch: '' },
      { ...traced, branch: conditions[0] ?? 'describe.skipIf(process.platform === "win32")' },
      { ...traced, proof: [{ line: traced.proof[0].line, hash: previous.at(-1) }] },
      { ...traced, proof: traced.proof.slice(0, -1) },
      { ...traced, proof: [...traced.proof, traced.proof[0]] },
    ]
    // The complete ordered proof is pinned: dropping either end, duplicating
    // a member or reordering a multi-member group is drift.
    if (traced.proof.length > 1) tampered.push({ ...traced, proof: [...traced.proof].reverse() })
    for (const candidate of tampered) {
      assert.throws(() => assertStage6Declaration(candidate), /declaration drift/u)
    }
    // A non-canonical path spelling is rejected before any declaration work.
    for (const testFile of [path.replace('tests/', 'tests/./'), 'tests//' + path.slice('tests/'.length)]) {
      assert.throws(() => assertStage6Declaration({ ...traced, testFile }), /invalid test path/u)
    }
    // Old assertion text in an unreachable branch still parses, so it must
    // never let the row skip the digest approval. The doctored copy keeps
    // the frozen group visible while the declaration itself drifts.
    if (path === 'tests/lsp-workspaces.e2e.ts' && title.startsWith('initializes')) {
      const tmp = mkdtempSync(join(REPO_ROOT, '.tmp-rebind-'))
      try {
        mkdirSync(join(tmp, 'tests'), { recursive: true })
        const source = readFileSync(join(REPO_ROOT, path), 'utf8')
        const doctored = source.replace(
          ".rejects.toMatchObject({ code: 'lsp-workspace-unproven' })",
          ".rejects.toMatchObject({ code: 'lsp-workspace-unproven' })\n" +
          "    if (false) await expect(query('../out/same.ts')).rejects.toThrow('outside the workspace')")
        assert.notEqual(doctored, source)
        writeFileSync(join(tmp, path), doctored)
        assert.throws(() => assertStage6Rebind(row, tmp), /unreviewed declaration revision/u)
      } finally {
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  }
})
