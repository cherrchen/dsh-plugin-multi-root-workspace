import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createNativeTransport } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { createNodeGitInventory } from '@dsh-plugin-multi-root-workspace/adapters/git'
import { createAuthorityFollower } from '@dsh-plugin-multi-root-workspace/authority/follower'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Profile, Id, Origin, U64, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { loadNativeIpc } from '../../packages/adapters/src/ipc/native.ts'

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
  return result.value
}

const [base, encoded, mode, phase] = process.argv.slice(2)
assert(base && encoded && (mode === 'native' || mode === 'enhanced'))
const id = () => randomUUID() as Id
const profile: Profile = { ...JSON.parse(encoded), run: id() }
const { store, anchor, bindingEpoch } = profile
const key = { store, primarySpelling: join(base, 'primary') }
const origin: Origin = { key, agent: id(), session: id(), epoch: id(), hostRun: profile.run,
  cwd: key.primarySpelling, policy: sha256Hex('policy') }
const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 15000 }
const install = sha256Hex('mrw-s6-2-install:' + anchor)
const native = await loadNativeIpc(undefined, { expectedUid: process.getuid?.() ?? -1, allowRestricted: false })
const transport = createNativeTransport({
  profileBinding: sha256Hex(canonicalJson({ profile: profile.id, epoch: bindingEpoch, locator: anchor, anchor, store })),
  store, endpointDirectory: join(base, 'endpoints'), installKey: authorityStorePaths(join(base, 'authority'), store).installKey,
  generation: () => '0' as U64, bindingEpoch: () => bindingEpoch, hostRun: () => profile.run,
  artifact: sha256Hex('mrw-s6-2-artifact:' + anchor), activation: '1' as U64, install,
})
const binding = sha256Hex('binding:' + profile.run)
const follower = createAuthorityFollower({ profile, health: anchor, transport,
  // Same supervised registration as the SSH gate but under the read-only peer
  // observation: this Follower never holds the writer lock.
  sshRegistrationCurrent: registration => registration.binding === binding && registration.runtime.mode === mode,
  reminderRegistrationPeer: registration => registration.binding === binding && registration.runtime.mode === mode })
try {
  must(await follower.connect(budget))
  must(await follower.facade.register({
    runtime: { run: profile.run, processInstance: native.selfProcessInstance(), install, bindingEpoch,
      composition: sha256Hex(mode), compositionEpoch: '1' as U64, capabilityEpoch: '1' as U64,
      mode, capabilities: sha256Hex('capabilities') },
    binding, version: '0' as U64, domains: [{ key, scope: sha256Hex(canonicalJson(key)), version: '0' as U64,
      use: 'grant', routes: [{ id: 'authority.execution' as Id, class: 'ordered' }] }],
  }, budget))
  must(await follower.facade.bindOrigin(origin, budget))
  const before = must(await follower.facade.management(origin, budget))
  const candidates = must(await createNodeGitInventory().discover(key.primarySpelling, budget))
    .filter(c => c.kind === 'B').map(({ id, proof }) => ({ id, proof }))
  assert.equal(candidates.length, 1)
  const read = { op: 'read', candidates } as const
  const { revision, epoch } = must(await follower.reminders(origin, budget, read))
  assert.deepEqual(before.rows, [])
  if (phase === 'first') {
    assert.equal(revision, 0)
  } else if (phase === 'reset') {
    assert.equal(revision, 3)
    const persisted = must(await follower.reminders(origin, budget, read))
    assert.deepEqual(persisted.ignored, [candidates[0]!.id])
    assert.deepEqual(persisted.snoozed, persisted.ignored)
    const reset = must(await follower.reminders(origin, budget, { op: 'reset', revision, epoch, candidates: [] }))
    assert.equal(reset.revision, 4)
  } else {
    assert.equal(phase, 'write')
    assert.equal(revision, 1)
    const ignore = { op: 'ignore', candidates, revision, epoch } as const
    assert.equal((await follower.reminders(origin, budget, { ...ignore, epoch: sha256Hex('old') })).ok, false)
    assert.equal((await follower.reminders(origin, budget, { ...ignore,
      candidates: [{ ...candidates[0]!, proof: sha256Hex('stale') }] })).ok, false)
    const results = await Promise.all([follower.reminders(origin, budget, ignore), follower.reminders(origin, budget, ignore)])
    assert.equal(results.filter(r => r.ok).length, 1)
    assert.equal((await follower.reminders(origin, budget, ignore)).ok, false)
    assert.deepEqual(must(await follower.reminders(origin, budget, read)).ignored, [candidates[0]!.id])
    const snoozed = must(await follower.reminders(origin, budget, {
      op: 'snooze', mode: 'until-new-worktree', epoch, revision: 2, candidates,
    }))
    assert.equal(snoozed.revision, 3)
    assert.deepEqual(snoozed.snoozed, [candidates[0]!.id])
  }
  assert.deepEqual(must(await follower.facade.management(origin, budget)), before)
  must(await follower.facade.unbindOrigin(origin, budget))
  assert.equal((await follower.reminders(origin, budget, read)).ok, false)
  const live = { ...origin, session: id() }
  must(await follower.facade.bindOrigin(live, budget))
  const prior = must(await follower.reminders(live, budget, read))
  await follower.dispose()
  assert.equal((await follower.reminders(live, budget, {
    op: 'reset', candidates: [], epoch: prior.epoch, revision: prior.revision,
  })).ok, false)
} finally {
  await follower.dispose()
}
