import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdmissionDomain, Budget, Invocation, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createStoreId, createWorkspaceKey, type CapabilityId, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { computeRoster } from '../../packages/authority/src/admission.ts'
import type { Barrier } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  asId,
  asU64,
} from '../support/application-memory.ts'
import {
  ChildAuthorityHost,
  spawnChildAuthority,
  startLifecycleAuthority,
  mountDshNativeWorld,
  type DshNativeWorld,
  type LifecycleAuthorityHost,
} from '../support/lifecycle-fixtures.ts'
import { testScope } from '../support/execution-fixtures.ts'

const children: ChildAuthorityHost[] = []
const hosts: LifecycleAuthorityHost[] = []
const worlds: DshNativeWorld[] = []
const cleanups: Array<() => void> = []
let base: string
let primary: string
let extra: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-lc-')))
  primary = join(base, 'primary')
  extra = join(base, 'extra')
  mkdirSync(primary, { recursive: true, mode: 0o700 })
  mkdirSync(extra, { recursive: true, mode: 0o700 })
  mkdirSync(join(base, 'endpoints'), { recursive: true, mode: 0o700 })
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.dispose().catch(() => undefined)
  for (const host of hosts.splice(0).reverse()) await host.dispose().catch(() => undefined)
  for (const child of children.splice(0).reverse()) await child.stop().catch(() => undefined)
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function storeId(): StoreId {
  const created = createStoreId('store-lc-' + randomUUID().slice(0, 8))
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

function platform(): 'darwin' | 'linux' | 'win32' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function authorityPaths() {
  return {
    root: join(base, 'authority'),
    endpointDirectory: join(base, 'endpoints'),
  }
}

async function followerOf(ownerIdentity: {
  store: StoreId
  profileId: string
  anchor: string
  bindingEpoch: string
  primaryRoot: string
  fakePhysicalPaths: readonly string[]
}): Promise<LifecycleAuthorityHost> {
  const host = await startLifecycleAuthority({
    ...authorityPaths(),
    primaryRoot: ownerIdentity.primaryRoot,
    platform: platform(),
    store: ownerIdentity.store,
    profileId: ownerIdentity.profileId,
    anchor: ownerIdentity.anchor as never,
    bindingEpoch: ownerIdentity.bindingEpoch as never,
    fakePhysicalPaths: ownerIdentity.fakePhysicalPaths,
  })
  hosts.push(host)
  return host
}

async function bindHost(host: LifecycleAuthorityHost): Promise<string> {
  expect(host.authorityHost.role).toBe('follower')
  const version = must(await host.register())
  must(await host.bindOrigin())
  return version
}

it('rejects direct Native activation without inherited proof before touching providers or storage', async () => {
  const world = await mountDshNativeWorld(primary)
  worlds.push(world)
  const { openSupervised, nativeBinding } = await import('../../src/production/native.ts')
  const { installedAuthority } = await import('../../src/production/installed-authority.ts')
  const fs = world.fs as typeof world.ctx.fs
  const sandbox = world.sandbox as typeof world.ctx.sandbox
  const original = { write: fs.writeText, confine: sandbox.confine }
  const legacy = join(base, 'unselected')
  await expect(openSupervised(world.ctx, legacy)).rejects.toThrow('private-launch-required')
  expect(() => nativeBinding(world.ctx, '0.2.2-rc.5')).toThrow('invalid-composition')
  expect(installedAuthority(world.ctx)).toBeUndefined()
  expect(fs.writeText).toBe(original.write)
  expect(sandbox.confine).toBe(original.confine)
  expect(existsSync(legacy)).toBe(false)
  expect(existsSync(authorityPaths().root)).toBe(false)
})

describe('S6-4 real composition across two live Hosts', () => {
  it('keeps independent enforcement bindings across two live Hosts sharing one profile', async () => {
    const store = storeId()
    const profileId = randomUUID()
    const anchor = sha256Hex('anchor:' + primary)
    const ownerChild = spawnChildAuthority(base, 'owner', {
      ...authorityPaths(),
      primaryRoot: primary,
      store,
      profileId,
      run: randomUUID(),
      anchor: anchor as never,
      bindingEpoch: '1' as never,
      platform: platform(),
      allowRestricted: true,
      fakePhysicalPaths: [primary, extra],
    })
    children.push(ownerChild)
    const ready = await ownerChild.ready
    if (!ready.ready) throw new Error('owner child failed: ' + JSON.stringify(ready.error) + ' ' + ownerChild.stderr.join('').slice(-500))
    expect(ready.role).toBe('owner')
    expect((await ownerChild.send('register')).ok).toBe(true)
    expect((await ownerChild.send('bindOrigin')).ok).toBe(true)

    const shared = { store, profileId, anchor, bindingEpoch: '1', primaryRoot: primary, fakePhysicalPaths: [primary, extra] }
    const hostA = await followerOf(shared)
    const hostB = await followerOf(shared)
    await bindHost(hostA)
    await bindHost(hostB)
    expect(hostA.authorityHost.generation).toBe(hostB.authorityHost.generation)

    const added = await hostA.addRoot(extra, 'read-write')
    expect(added.ok, added.ok ? '' : added.error.code + ': ' + added.error.message).toBe(true)
    const view = must(await hostA.list())
    expect(view.rows).toHaveLength(1)
    const memberId = view.rows[0]!.id

    const worldA = await mountDshNativeWorld(primary)
    const worldB = await mountDshNativeWorld(primary)
    worlds.push(worldA, worldB)
    const artifact = sha256Hex('artifact:lifecycle')
    const install = sha256Hex('install:lifecycle')
    const scope = testScope({
      primary,
      roots: [{ id: memberId, path: extra, access: 'read-write' }],
      mode: 'native',
      platform: platform(),
    })
    const sharedOptions = {
      hostKind: 'web' as const,
      mode: 'native' as const,
      artifact: artifact as never,
      install: install as never,
      scopeResolver: () => ({ ok: true as const, value: scope }),
      budget: (hostA.budget as Budget),
    }
    const inert = must(createManagedHost({
      ...sharedOptions, managed: false, profile: hostA.profile, providers: worldA,
      authority: hostA.facade, authorityGeneration: hostA.authorityHost.generation,
    }))
    expect(inert.currentState()).toMatchObject({ ready: false, activation: 'absent', effective: 'native' })
    expect(inert.precheck().ok).toBe(false)
    await inert.dispose()
    let probeFailed = false
    let observations = 0
    const checked = must(createManagedHost({
      ...sharedOptions, profile: hostA.profile, providers: worldA, authority: hostA.facade,
      authorityLive: () => {
        observations++
        if (probeFailed) throw new Error('probe unavailable')
        return hostA.authorityHost.connected
      },
      mandatoryCapabilities: ['identity.origin'],
    }))
    expect(checked.currentState().refusal?.code).toBe('capability-missing')
    const capabilities = { context: sha256Hex('fixture'), capabilityEpoch: checked.binding.capabilityEpoch,
      enabled: ['identity.origin'] }
    must(checked.applyChange({ capabilities }))
    expect(checked.currentState().ready).toBe(true)
    observations = 0
    expect(must(checked.precheck()).ready).toBe(true)
    expect(observations).toBe(1)
    probeFailed = true
    expect(checked.precheck()).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
    expect(observations).toBe(2)
    expect(checked.currentState()).toMatchObject({ ready: false, health: 'degraded' })
    probeFailed = false
    must(checked.applyChange({ capabilities: { ...capabilities, context: null } }))
    expect(checked.currentState().ready).toBe(false)
    const restored: string[] = []
    checked.ownDispatch(() => { restored.push('delegate') })
    checked.ownDispatch(() => { restored.push('guard'); throw new Error('cleanup failed') })
    await expect(checked.dispose()).rejects.toThrow('managed Host cleanup incomplete')
    await expect(checked.dispose()).rejects.toThrow('managed Host cleanup incomplete')
    expect(restored).toEqual(['guard', 'delegate'])
    const managedA = must(createManagedHost({
      ...sharedOptions,
      profile: hostA.profile,
      providers: { fs: worldA.fs, sandbox: worldA.sandbox },
      authority: hostA.facade,
      authorityGeneration: hostA.authorityHost.generation,
      budget: hostA.budget,
    }))
    const managedB = must(createManagedHost({
      ...sharedOptions,
      profile: hostB.profile,
      providers: { fs: worldB.fs, sandbox: worldB.sandbox },
      authority: hostB.facade,
      authorityGeneration: hostB.authorityHost.generation,
      budget: hostB.budget,
    }))
    expect(managedA.currentState().health).toBe('ready')
    expect(managedB.currentState().health).toBe('ready')
    expect(managedA.currentState().ready).toBe(true)
    expect(managedB.currentState().ready).toBe(true)
    expect(managedA.binding.hostRun).toBe(hostA.profile.run)
    expect(managedB.binding.hostRun).toBe(hostB.profile.run)
    expect(managedA.binding.hostRun).not.toBe(managedB.binding.hostRun)
    expect(managedA.binding.profile.id).toBe(hostB.profile.id)
    expect(managedA.binding.compositionHash).not.toBe(managedB.binding.compositionHash)
    expect(managedA.binding.providers.fs.implementation).toBe('native')
    expect(managedB.binding.providers.sandbox.implementation).toBe('native')

    const running = managedA.currentState().running
    must(managedA.applyChange({
      desired: { mode: 'enhanced', version: asU64('2'), explicit: true },
      activationState: 'pending',
      capabilities: { context: null, capabilityEpoch: asU64('1'), enabled: ['optional'], missingOptional: ['optional'] },
    }))
    expect(managedA.currentState()).toMatchObject({
      ready: true, running, effective: 'native', pendingRestart: true, verified: { enabled: [] },
    })
    expect(managedA.gateCall()).toMatchObject({ ok: false, error: { code: 'admission-required' } })
    const invocationA: Invocation = { ...hostA.invocation([{ member: memberId, components: [] }]), kind: 'read' }
    const invocationB: Invocation = { ...hostB.invocation([{ member: memberId, components: [] }]), kind: 'read' }
    const admit = vi.spyOn(hostA.facade, 'admit')
    const resultA = await managedA.runManaged(invocationA, hostA.budget, async () => ({ ok: true as const, value: 'host-a' }))
    expect(resultA).toEqual({ ok: true, value: 'host-a' })
    const resultB = await managedB.runManaged(invocationB, hostB.budget, async () => ({ ok: true as const, value: 'host-b' }))
    expect(resultB).toEqual({ ok: true, value: 'host-b' })

    // The grant is shared, but a missing Host capability must stop execution
    // before A asks the real Owner for admission. The Host capability requirement and catalog are synthetic.
    expect(admit).toHaveBeenCalledTimes(1)
    admit.mockClear()
    const body = vi.fn(async () => ({ ok: true as const, value: 'unexpected' }))
    const cap = 'files.local' as CapabilityId
    const context = hostA.profile.run
    try {
      const denied = await managedA.runManaged(
        { ...invocationA, call: asId(randomUUID()) }, hostA.budget, body, {
          context,
          catalog: {
            schema: 1, contexts: [context], rules: [],
            definitions: [{ id: cap, guarantee: 'local files', owner: 'arch', kind: 'operation',
              platforms: ['darwin', 'linux', 'win32'], nativeProof: false }],
          },
          need: { operation: invocationA.tool, contract: 'TGT-HOST', denialScope: 'host', all: [cap], extra: [] },
        })
      expect(denied).toMatchObject({ ok: false, error: { code: 'capability-unsupported-on-host', missing: [cap] } })
      expect(admit).not.toHaveBeenCalled()
      expect(body).not.toHaveBeenCalled()
    } finally { admit.mockRestore() }

    managedA.setAuthorityConnected(false)
    expect(managedA.currentState().health).toBe('degraded')
    expect(managedA.currentState().ready).toBe(false)
    expect(managedB.currentState().health).toBe('ready')
    expect(managedB.currentState().ready).toBe(true)
    const deniedA = await managedA.runManaged(invocationA, hostA.budget, async () => ({ ok: true as const, value: 'never' }))
    expect(deniedA.ok).toBe(false)
    if (!deniedA.ok) expect(deniedA.error.code).toBe('authority-unavailable')
    const stillB = await managedB.precheck()
    expect(stillB.ok).toBe(true)
    await managedA.dispose()
    await managedB.dispose()
  }, 30_000)

  it('rejects new admissions during closing and discards late acknowledgements after takeover', async () => {
    const baseHost = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primary,
      platform: platform(),
      fakePhysicalPaths: [primary, extra],
    })
    hosts.push(baseHost)
    expect(baseHost.authorityHost.role).toBe('owner')
    const routeLocal = asId('route-local')
    const key = baseHost.key
    const domain: AdmissionDomain = {
      key,
      scope: sha256Hex('domain-scope'),
      version: asU64('0'),
      use: 'grant',
      routes: [{ id: routeLocal, class: 'local' }],
    }
    must(await baseHost.bindOrigin())
    const registeredVersion = must(await baseHost.register([domain]))
    const added = await baseHost.addRoot(extra, 'read-write')
    expect(added.ok).toBe(true)
    const member = must(await baseHost.list()).rows[0]!.id
    // A second live Host sharing the same profile is registered before closing.
    const peer = await followerOf({
      store: baseHost.profile.store,
      profileId: baseHost.profile.id,
      anchor: baseHost.profile.anchor,
      bindingEpoch: baseHost.profile.bindingEpoch,
      primaryRoot: primary,
      fakePhysicalPaths: [primary, extra],
    })
    const peerVersion = await bindHost(peer)
    const binding = sha256Hex('binding:' + baseHost.profile.run)
    const roster = computeRoster([{
      run: baseHost.profile.run,
      bindingDigest: binding,
      domains: [{ ...domain, version: registeredVersion }],
      phase: 'admitted',
    }, {
      run: peer.profile.run,
      bindingDigest: sha256Hex('binding:' + peer.profile.run),
      domains: [{
        key: peer.key,
        scope: sha256Hex(peer.key.primarySpelling),
        version: peerVersion,
        use: 'grant',
        routes: [{ id: asId('ordered'), class: 'ordered' }],
      }],
      phase: 'admitted',
    }], [key])
    const plan = must(await baseHost.propose({ kind: 'remove', member } as never))
    const interaction = must(await baseHost.facade.bindInteraction(plan.id, baseHost.budget))
    const token = must(await baseHost.facade.approve(plan.id, interaction, baseHost.budget))
    const request = asId(randomUUID())
    const unsealed = await baseHost.facade.submit(plan.id, token, request, baseHost.budget)
    expect(unsealed.ok).toBe(false)
    if (!unsealed.ok) expect(unsealed.error.code).toBe('closing-required')

    const barrier: Barrier = {
      change: plan.id,
      epoch: baseHost.authorityHost.generation,
      scope: plan.digest,
      base: plan.version.rev,
      roster,
      binding,
    }
    const accepted = await baseHost.facade.barrier({ ...barrier, keys: [key] }, baseHost.budget)
    expect(accepted).toEqual({ ok: true, value: 'barrier-accepted' })
    const blockedAdmit = await baseHost.facade.admit({
      ...baseHost.invocation([{ member, components: [] }]),
      kind: 'read',
    }, baseHost.budget)
    expect(blockedAdmit.ok).toBe(false)
    if (!blockedAdmit.ok) expect(blockedAdmit.error.code).toBe('closing-required')

    // The peer observes the same closing barrier.
    const peerAdmit = await peer.admit({ ...peer.invocation([{ member, components: [] }]), kind: 'read' })
    expect(peerAdmit.ok).toBe(false)
    if (!peerAdmit.ok) expect(peerAdmit.error.code).toBe('closing-required')

    const unproven = await baseHost.facade.blocked({
      ...barrier,
      sealed: [{
        scope: domain.scope,
        version: registeredVersion,
        routes: [routeLocal],
        binding,
        entryClosed: sha256Hex('entry-closed'),
        copiesInvalidated: sha256Hex('copies'),
        queueDisposition: sha256Hex('queue'),
      }],
    }, baseHost.budget)
    expect(unproven).toMatchObject({ error: { code: 'seal-invalid' } })
    const seal = baseHost.closures.close(baseHost.profile.run, { ...domain, version: registeredVersion }, { kind: 'blocked', barrier })
    const sealed = await baseHost.facade.blocked({ ...barrier, sealed: [seal] }, baseHost.budget)
    expect(sealed).toEqual({ ok: true, value: 'block-recorded' })

    // Simulated takeover: dispose owner and start a fresh owner on the same Store.
    await baseHost.dispose()
    hosts.splice(hosts.indexOf(baseHost), 1)
    const successor = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primary,
      platform: platform(),
      store: baseHost.profile.store,
      profileId: baseHost.profile.id,
      anchor: baseHost.profile.anchor,
      bindingEpoch: baseHost.profile.bindingEpoch,
      fakePhysicalPaths: [primary, extra],
    })
    hosts.push(successor)
    expect(successor.authorityHost.role).toBe('owner')
    expect(BigInt(successor.authorityHost.generation)).toBe(BigInt(baseHost.authorityHost.generation) + 1n)
    const lateResume = await peer.facade.resume({ ...barrier, revision: plan.version.rev, decision: 'committed' }, peer.budget)
    expect(lateResume.ok).toBe(false)
    if (!lateResume.ok) expect(['authority-changed', 'barrier-not-found', 'authority-disconnected', 'outcome-unknown']).toContain(lateResume.error.code)
    const lateAdmit = await peer.facade.admit({
      ...peer.invocation([{ member, components: [] }]),
      kind: 'read',
    }, peer.budget)
    expect(lateAdmit.ok).toBe(false)
    const staleRegistration = await peer.register()
    expect(staleRegistration.ok).toBe(false)
    if (!staleRegistration.ok) expect(['stale-registration', 'authority-changed', 'authority-disconnected']).toContain(staleRegistration.error.code)
  }, 30_000)

  it('preserves unrelated domains while overlapping risk domains remain uncertain', async () => {
    const store = storeId()
    const primaryB = join(base, 'primary-b')
    const rootB = join(base, 'root-b')
    mkdirSync(primaryB, { recursive: true, mode: 0o700 })
    mkdirSync(rootB, { recursive: true, mode: 0o700 })
    const profileId = randomUUID()
    const anchor = sha256Hex('anchor:' + primary)
    const owner = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primary,
      platform: platform(),
      store,
      profileId,
      anchor: anchor as never,
      bindingEpoch: '1' as never,
      fakePhysicalPaths: [primary, extra, rootB],
    })
    hosts.push(owner)
    const hostB = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primaryB,
      platform: platform(),
      store,
      profileId,
      anchor: anchor as never,
      bindingEpoch: '1' as never,
      fakePhysicalPaths: [primary, extra, primaryB, rootB],
    })
    hosts.push(hostB)
    remainingHost(hostB)
    expect(owner.authorityHost.role).toBe('owner')
    expect(hostB.authorityHost.role).toBe('follower')

    const routeLocal = asId('route-local-b')
    const domainA: AdmissionDomain = {
      key: owner.key,
      scope: sha256Hex('scope-a'),
      version: asU64('0'),
      use: 'grant',
      routes: [{ id: routeLocal, class: 'local' }],
    }
    must(await owner.bindOrigin())
    const versionA = must(await owner.register([domainA]))
    must(await hostB.register())
    must(await hostB.bindOrigin())
    const addedA = await owner.addRoot(extra, 'read-write')
    expect(addedA.ok).toBe(true)
    const addedB = await hostB.addRoot(rootB, 'read-write')
    expect(addedB.ok).toBe(true)
    const memberA = must(await owner.list()).rows[0]!.id
    const viewB = must(await hostB.list())
    expect(viewB.rows).toHaveLength(1)
    const memberB = viewB.rows[0]!.id

    // A second Host sharing key A is registered before the closing barrier.
    const overlapping = await followerOf({
      store,
      profileId,
      anchor,
      bindingEpoch: '1',
      primaryRoot: primary,
      fakePhysicalPaths: [primary, extra, rootB],
    })
    const overlappingVersion = await bindHost(overlapping)
    const bindingA = sha256Hex('binding:' + owner.profile.run)
    const roster = computeRoster([{
      run: owner.profile.run,
      bindingDigest: bindingA,
      domains: [{ ...domainA, version: versionA }],
      phase: 'admitted',
    }, {
      run: overlapping.profile.run,
      bindingDigest: sha256Hex('binding:' + overlapping.profile.run),
      domains: [{
        key: overlapping.key,
        scope: sha256Hex(overlapping.key.primarySpelling),
        version: overlappingVersion,
        use: 'grant',
        routes: [{ id: asId('ordered'), class: 'ordered' }],
      }],
      phase: 'admitted',
    }], [owner.key])
    const plan = must(await owner.propose({ kind: 'remove', member: memberA } as never))
    const interaction = must(await owner.facade.bindInteraction(plan.id, owner.budget))
    const token = must(await owner.facade.approve(plan.id, interaction, owner.budget))
    expect((await owner.facade.submit(plan.id, token, asId(randomUUID()), owner.budget)).ok).toBe(false)
    const barrier: Barrier = {
      change: plan.id,
      epoch: owner.authorityHost.generation,
      scope: plan.digest,
      base: plan.version.rev,
      roster,
      binding: bindingA,
    }
    must(await owner.facade.barrier({ ...barrier, keys: [owner.key] }, owner.budget))

    const blockedA = await owner.facade.admit({
      ...owner.invocation([{ member: memberA, components: [] }]),
      kind: 'read',
    }, owner.budget)
    expect(blockedA.ok).toBe(false)
    if (!blockedA.ok) expect(blockedA.error.code).toBe('closing-required')

    const allowedB = await hostB.admit({
      ...hostB.invocation([{ member: memberB, components: [] }]),
      kind: 'read',
    })
    expect(allowedB.ok).toBe(true)

    // The overlapping Host is also closed while its closure remains unproven.
    const overlappingAdmit = await overlapping.admit({
      ...overlapping.invocation([{ member: memberA, components: [] }]),
      kind: 'read',
    })
    expect(overlappingAdmit.ok).toBe(false)
    if (!overlappingAdmit.ok) expect(overlappingAdmit.error.code).toBe('closing-required')

    // After takeover the old closure proof is not reused; overlapping domains stay uncertain.
    await owner.dispose()
    hosts.splice(hosts.indexOf(owner), 1)
    const successor = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primary,
      platform: platform(),
      store,
      profileId,
      anchor: anchor as never,
      bindingEpoch: '1' as never,
      fakePhysicalPaths: [primary, extra, rootB],
    })
    hosts.push(successor)
    expect(successor.authorityHost.role).toBe('owner')
    const lateOverlap = await overlapping.facade.admit({
      ...overlapping.invocation([{ member: memberA, components: [] }]),
      kind: 'read',
    }, overlapping.budget)
    expect(lateOverlap.ok).toBe(false)
    const independentB = await hostB.list()
    expect(independentB.ok).toBe(false)
    if (!independentB.ok) expect(['authority-changed', 'authority-disconnected', 'outcome-unknown', 'session-stale']).toContain(independentB.error.code)
  }, 30_000)

  it('refreshes without writing and keeps the session origin distinct from effective cwd', async () => {
    const host = await startLifecycleAuthority({
      ...authorityPaths(),
      primaryRoot: primary,
      platform: platform(),
      fakePhysicalPaths: [primary, extra],
    })
    hosts.push(host)
    must(await host.bindOrigin())
    must(await host.register())
    const added = await host.addRoot(extra, 'read-write')
    expect(added.ok).toBe(true)
    const before = must(await host.list())
    expect(before.rows).toHaveLength(1)
    const dbPath = join(authorityPaths().root, 'stores')
    const fileBefore = readFileSync(join(dbPath, (await import('node:fs')).readdirSync(dbPath)[0]!, 'registry.sqlite'))
    const statBefore = statSync(join(dbPath, (await import('node:fs')).readdirSync(dbPath)[0]!, 'registry.sqlite')).mtimeMs
    const refreshed = must(await host.facade.refresh(host.origin, host.budget))
    expect(refreshed.version.rev).toBe(before.version.rev)
    expect(refreshed.version.gen).toBe(before.version.gen)
    const after = must(await host.list())
    expect(after.version.rev).toBe(before.version.rev)
    const dir = (await import('node:fs')).readdirSync(dbPath)[0]!
    expect(readFileSync(join(dbPath, dir, 'registry.sqlite')).equals(fileBefore)).toBe(true)
    expect(statSync(join(dbPath, dir, 'registry.sqlite')).mtimeMs).toBe(statBefore)
    const origin = host.origin
    expect(origin.cwd).toBe(primary)
    expect(origin.key.primarySpelling).toBe(primary)
    const moved = { ...origin, cwd: join(primary, 'sub') }
    expect(moved.key.primarySpelling).toBe(primary)
    const wrongKey = await createWorkspaceKey(host.profile.store, join(primary, 'sub'))
    expect(wrongKey.ok).toBe(true)
    if (wrongKey.ok) expect(wrongKey.value.primarySpelling).not.toBe(origin.key.primarySpelling)
  }, 20_000)
})

function remainingHost(host: LifecycleAuthorityHost): void {
  expect(hosts.includes(host)).toBe(true)
}
