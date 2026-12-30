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

const [base, encoded, mode] = process.argv.slice(2)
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
// A supervised Follower never holds the original writer lock, so the strict SSH
// gate stays closed. The private reminder port reads the same registration as a
// peer; flipping peerCurrent reproduces a lost medium observation.
let peerCurrent = true
const follower = createAuthorityFollower({ profile, health: anchor, transport,
  sshRegistrationCurrent: () => false,
  reminderRegistrationPeer: registration =>
    peerCurrent && registration.binding === binding && registration.runtime.mode === mode })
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
  assert.equal(revision, 0)
  const ignore = { op: 'ignore', candidates, revision, epoch } as const
  assert.equal((await follower.reminders(origin, budget, { ...ignore, epoch: sha256Hex('old') })).ok, false)
  assert.equal((await follower.reminders(origin, budget, { ...ignore,
    candidates: [{ ...candidates[0]!, proof: sha256Hex('stale') }] })).ok, false)
  const results = await Promise.all([follower.reminders(origin, budget, ignore), follower.reminders(origin, budget, ignore)])
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal((await follower.reminders(origin, budget, ignore)).ok, false)
  assert.deepEqual(must(await follower.reminders(origin, budget, read)).ignored, [candidates[0]!.id])
  const snoozed = must(await follower.reminders(origin, budget, {
    op: 'snooze', mode: 'until-new-worktree', epoch, revision: 1, candidates,
  }))
  assert.equal(snoozed.revision, 2)
  assert.deepEqual(snoozed.snoozed, [candidates[0]!.id])
  assert.deepEqual(must(await follower.facade.management(origin, budget)), before)

  // On the same coexisting Follower the reminder port answered while private
  // SSH admission still rejects through the original writer-lock gate — locally,
  // before any 'ssh' request can reach the Owner.
  const sshInvocation = {
    call: id(), origin: { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun },
    env: { kind: 'ssh' as const, environment: 'env-1', binding: sha256Hex('ssh-env'), deployment: 'dep-1' },
    tool: 'remote_list', kind: 'list', args: sha256Hex('ssh-args'), policy: origin.policy,
    limits: sha256Hex('ssh-limits'), targets: [],
  }
  const deniedSsh = await follower.facade.admitSsh!(sshInvocation as never, budget)
  assert.equal(deniedSsh.ok, false)
  assert.equal(!deniedSsh.ok && deniedSsh.error.code, 'authority-changed')

  // A lost medium observation closes only the reminder port.
  peerCurrent = false
  assert.equal((await follower.reminders(origin, budget, read)).ok, false)
  peerCurrent = true
  assert.equal((await follower.reminders(origin, budget, read)).ok, true)
  // An origin carrying a stale epoch is not the bound one.
  assert.equal((await follower.reminders({ ...origin, epoch: id() }, budget, read)).ok, false)

  // A peer composed without the read-only observation has no trusted reminder
  // port; the strict predicate alone stays fail-closed.
  const bareRun = id()
  const bareProfile: Profile = { ...profile, run: bareRun }
  const bareOrigin: Origin = { ...origin, session: id(), hostRun: bareRun }
  const bare = createAuthorityFollower({ profile: bareProfile, health: anchor,
    transport: createNativeTransport({
      profileBinding: sha256Hex(canonicalJson({ profile: bareProfile.id, epoch: bindingEpoch, locator: anchor, anchor, store })),
      store, endpointDirectory: join(base, 'endpoints'), installKey: authorityStorePaths(join(base, 'authority'), store).installKey,
      generation: () => '0' as U64, bindingEpoch: () => bindingEpoch, hostRun: () => bareProfile.run,
      artifact: sha256Hex('mrw-s6-2-artifact:' + anchor), activation: '1' as U64, install,
    }),
    sshRegistrationCurrent: () => false })
  try {
    must(await bare.connect(budget))
    must(await bare.facade.register({
      runtime: { run: bareRun, processInstance: native.selfProcessInstance(), install, bindingEpoch,
        composition: sha256Hex(mode), compositionEpoch: '1' as U64, capabilityEpoch: '1' as U64,
        mode, capabilities: sha256Hex('capabilities') },
      binding: sha256Hex('binding:' + bareRun), version: '0' as U64, domains: [{ key, scope: sha256Hex(canonicalJson(key)),
        version: '0' as U64, use: 'grant', routes: [{ id: 'authority.execution' as Id, class: 'ordered' }] }],
    }, budget))
    must(await bare.facade.bindOrigin(bareOrigin, budget))
    const denied = await bare.reminders(bareOrigin, budget, read)
    assert.equal(denied.ok, false)
    assert.equal(!denied.ok && denied.error.code, 'session-stale')
  } finally {
    await bare.dispose()
  }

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
