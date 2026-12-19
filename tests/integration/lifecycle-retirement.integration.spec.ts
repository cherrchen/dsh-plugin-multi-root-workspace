import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Invocation, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createStoreId, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createManagedHost, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import {
  classifyRetirementEvent,
  evaluateColdRecovery,
  evaluateOfflineRemoval,
  evaluateRetirement,
  planRetirement,
  reinstallInert,
  retirementSteps,
} from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { asId, asU64 } from '../support/application-memory.ts'
import {
  mountDshNativeWorld,
  startLifecycleAuthority,
  type DshNativeWorld,
  type LifecycleAuthorityHost,
} from '../support/lifecycle-fixtures.ts'
import { testScope } from '../support/execution-fixtures.ts'

const hosts: LifecycleAuthorityHost[] = []
const worlds: DshNativeWorld[] = []
const managedHosts: ManagedHost[] = []
const cleanups: Array<() => void> = []
let base: string
let primary: string
let extra: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-lr-')))
  primary = join(base, 'primary')
  extra = join(base, 'extra')
  mkdirSync(primary, { recursive: true, mode: 0o700 })
  mkdirSync(extra, { recursive: true, mode: 0o700 })
  mkdirSync(join(base, 'endpoints'), { recursive: true, mode: 0o700 })
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const managed of managedHosts.splice(0).reverse()) await managed.dispose().catch(() => undefined)
  for (const world of worlds.splice(0).reverse()) await world.dispose().catch(() => undefined)
  for (const host of hosts.splice(0).reverse()) await host.dispose().catch(() => undefined)
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function platform(): 'darwin' | 'linux' | 'win32' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function shortStore(): StoreId {
  const created = createStoreId('store-lr-' + randomUUID().slice(0, 8))
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

type Fixture = {
  auth: LifecycleAuthorityHost
  member: string
  world: DshNativeWorld
  managed: ManagedHost
  artifact: ReturnType<typeof sha256Hex>
  install: ReturnType<typeof sha256Hex>
}

async function setup(previous?: Fixture): Promise<Fixture> {
  const auth = await startLifecycleAuthority({
    root: join(base, 'authority'),
    endpointDirectory: join(base, 'endpoints'),
    primaryRoot: primary,
    platform: platform(),
    store: previous?.auth.profile.store ?? shortStore(),
    ...(previous === undefined ? {} : { profileId: previous.auth.profile.id }),
    fakePhysicalPaths: [primary, extra],
  })
  hosts.push(auth)
  must(await auth.bindOrigin())
  must(await auth.register())
  if (!previous) must(await auth.addRoot(extra, 'read-write'))
  const view = must(await auth.list())
  const member = view.rows[0]!.id
  const world = await mountDshNativeWorld(primary)
  worlds.push(world)
  const artifact = sha256Hex('artifact:' + member)
  const install = sha256Hex('install:' + member)
  const scope = testScope({
    key: auth.key,
    primary,
    roots: [{ id: member, path: extra, access: 'read-write' }],
    mode: 'native',
    platform: platform(),
  })
  const managed = must(createManagedHost({
    profile: auth.profile,
    hostKind: 'web',
    mode: 'native',
    providers: { fs: world.fs, sandbox: world.sandbox },
    artifact: artifact as never,
    install: install as never,
    authority: auth.facade,
    authorityGeneration: auth.authorityHost.generation,
    budget: auth.budget,
    scopeResolver: () => ok(scope),
  }))
  managedHosts.push(managed)
  return { auth, member, world, managed, artifact, install }
}

function cleanupComplete() {
  return { registrations: true, guards: true, subscriptions: true, services: true, temporary: true }
}

function uninstallMarker(install: ReturnType<typeof sha256Hex>) {
  return {
    profileId: asId(randomUUID()),
    storeId: shortStore() as never,
    install: install as never,
    epoch: asU64('1'),
  }
}

describe('S6-4 real retirement and recovery', () => {
  it('separates window exit and HMR from explicit uninstall and verifies reverse cleanup', async () => {
    const f = await setup()
    const before = must(await f.auth.list())
    const exit = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 5_000 })
    expect(exit.status).toBe(0)
    const windowExit = evaluateRetirement({
      event: 'window-exit',
      domains: ['files', 'process'],
      trustedManagementEntry: false,
      explicitUser: false,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: exit.status === 0,
      handoffProven: true,
    })
    expect(windowExit.classification).toBe('LC-2')
    expect(windowExit.status).toBe('retired')
    expect(windowExit.proof).toBeDefined()
    expect(windowExit.uninstalledMarker).toBeUndefined()
    const hmr = evaluateRetirement({
      event: 'hmr',
      domains: ['files'],
      trustedManagementEntry: false,
      explicitUser: false,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: false,
      handoffProven: true,
    })
    expect(hmr.classification).toBe('LC-2')
    expect(hmr.status).toBe('retired')
    expect(hmr.uninstalledMarker).toBeUndefined()
    const explicit = evaluateRetirement({
      event: 'uninstall',
      domains: ['files', 'process'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: uninstallMarker(f.install),
    })
    expect(explicit.classification).toBe('LC-1')
    expect(explicit.status).toBe('retired')
    expect(explicit.uninstalledMarker).toBeDefined()
    expect(classifyRetirementEvent('hmr')).toBe('LC-2')
    expect(retirementSteps('LC-1')[0]).toBe('stop-new-admissions')
    expect(retirementSteps('LC-1')).toContain('cleanup-registrations-guards-subscriptions-services-temporary')
    expect(planRetirement('window-exit')).toMatchObject({ classification: 'LC-2', requiresExplicitUser: false })

    const host = f.managed.host('web', { sessions: () => [], kernelTrusted: true })
    const listener = () => undefined
    const unsubscribe = host.subscribe(listener)
    expect(host.available).toBe(true)
    await host.dispose()
    expect(host.isDisposed()).toBe(true)
    unsubscribe()
    const surviving = f.managed.host('desktop', { sessions: () => [], kernelTrusted: true })
    expect(surviving.isDisposed()).toBe(false)

    const shell = { execute: async () => undefined, start: async () => undefined }
    const subprocess = { spawn: () => undefined }
    const ptcRuntime = { run: async () => undefined }
    const originalExecute = shell.execute
    const originalStart = shell.start
    const originalSpawn = subprocess.spawn
    const originalRun = ptcRuntime.run
    const structuralSandbox = {
      confine: (argv: readonly string[]) => ({ argv }),
      restrictedArgvPrefix: () => [],
    }
    const installed = f.managed.installProcessFence({
      shell,
      subprocess: subprocess as never,
      ptcRuntime,
    }, {
      sandbox: structuralSandbox as never,
      resolvePolicy: () => ({ mode: 'workspace-write', workspaceRoot: primary }),
      resolveInvocation: () => ok({
        call: asId(randomUUID()),
        origin: { session: asId(randomUUID()), epoch: asId(randomUUID()), hostRun: f.auth.profile.run },
        env: { kind: 'local', namespace: sha256Hex('namespace') as never },
        tool: 'bash',
        kind: 'exec',
        args: sha256Hex('args') as never,
        policy: sha256Hex('policy') as never,
        limits: sha256Hex('limits') as never,
        targets: [],
      }),
    })
    expect(shell.execute).not.toBe(originalExecute)
    expect(subprocess.spawn).not.toBe(originalSpawn)
    installed.restore()
    expect(shell.execute).toBe(originalExecute)
    expect(shell.start).toBe(originalStart)
    expect(subprocess.spawn).toBe(originalSpawn)
    expect(ptcRuntime.run).toBe(originalRun)
    await surviving.dispose()

    const after = must(await f.auth.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.rows.map(row => row.id)).toEqual(before.rows.map(row => row.id))
  }, 30_000)

  it('blocks new calls through controlled handoff and preserves obligations after forced removal', async () => {
    const f = await setup()
    expect(f.managed.currentState().ready).toBe(true)
    const before = must(await f.auth.list())
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const invocation: Invocation = {
      ...f.auth.invocation([{ member: f.member, components: [] }]),
      kind: 'write',
    }
    const inFlight = f.managed.runManaged(invocation, f.auth.budget, async () => {
      started.resolve()
      await release.promise
      return ok('finished-admitted')
    })
    await started.promise

    const handoff = f.managed.retire({
      event: 'window-exit',
      domains: ['files', 'process', 'terminals'],
      trustedManagementEntry: false,
      explicitUser: false,
      cleanup: { ...cleanupComplete(), services: false },
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(handoff.status).toBe('incomplete')
    expect(handoff.proof).toBeUndefined()
    expect(handoff.residualDomains).toEqual(['files', 'process', 'terminals'])
    expect(f.managed.currentState().ready).toBe(false)
    expect(f.managed.currentState().effective).toBeNull()
    expect(f.managed.currentState().activation).toBe('inert')
    const newMarker = join(extra, 'handoff-new-call.txt')
    const blocked = await f.managed.runManaged(invocation, f.auth.budget, async () => {
      writeFileSync(newMarker, 'should not run')
      return ok('never')
    })
    expect(blocked.ok).toBe(false)
    expect(existsSync(newMarker)).toBe(false)
    release.resolve()
    const finished = await inFlight
    expect(finished).toEqual({ ok: true, value: 'finished-admitted' })

    const stillBefore = must(await f.auth.list())
    expect(stillBefore.version.rev).toBe(before.version.rev)

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const childExited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    child.kill('SIGKILL')
    const exited = await childExited
    expect(exited.signal === 'SIGKILL' || exited.code !== 0).toBe(true)
    const forced = evaluateRetirement({
      event: 'forced-removal',
      domains: ['files', 'process', 'terminals'],
      trustedManagementEntry: false,
      explicitUser: false,
      hostRemovedAllControls: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: false,
      nativeCompositionClean: false,
      processExited: false,
      handoffProven: false,
    })
    expect(forced.classification).toBe('LC-3')
    expect(forced.status).toBe('uncertain')
    expect(forced.proof).toBeUndefined()
    expect(forced.uninstalledMarker).toBeUndefined()
    expect(forced.residualDomains).toEqual(['files', 'process', 'terminals'])
    const missingGuard = evaluateRetirement({
      event: 'forced-removal',
      domains: ['files'],
      trustedManagementEntry: false,
      explicitUser: false,
      hostRemovedAllControls: true,
      missingGuard: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(missingGuard.status).toBe('blocked')
    expect(missingGuard.proof).toBeUndefined()
    const selfRelease = evaluateRetirement({
      event: 'user-end',
      domains: ['files'],
      trustedManagementEntry: true,
      explicitUser: true,
      pluginSelfRelease: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(selfRelease.status).toBe('incomplete')
    expect(selfRelease.diagnostics).toContain('plugin-self-release-refused')
    const after = must(await f.auth.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.rows.map(row => row.id)).toEqual(before.rows.map(row => row.id))
  }, 30_000)

  it('keeps failed cleanup visible and refuses restoration without a verified uninstall record', async () => {
    const f = await setup()
    const before = must(await f.auth.list())
    const overlay = join(base, 'owned-overlay')
    mkdirSync(overlay, { recursive: true })
    writeFileSync(join(overlay, 'temporary-state'), 'temp')
    const failedCleanup = evaluateRetirement({
      event: 'uninstall',
      domains: ['files', 'overlay'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: { ...cleanupComplete(), temporary: false, services: false },
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: uninstallMarker(f.install),
    })
    expect(failedCleanup.status).toBe('incomplete')
    expect(failedCleanup.proof).toBeUndefined()
    expect(failedCleanup.uninstalledMarker).toBeUndefined()
    expect(failedCleanup.diagnostics).toContain('cleanup-incomplete')
    expect(failedCleanup.diagnostics).toContain('uninstalled-marker-not-produced')
    expect(existsSync(join(overlay, 'temporary-state'))).toBe(true)

    const refused = reinstallInert({
      previousUninstalled: failedCleanup,
      priorGrants: [f.member],
      priorTerminals: ['terminal-old'],
      priorProxies: ['proxy-old'],
      overlays: [overlay],
      confirmation: { planId: asId(randomUUID()), consumed: true },
    })
    expect(refused.activation).toBe('inert')
    expect(refused.requiresConfirmation).toBe(true)
    expect(refused.restoredGrants).toEqual([])
    expect(refused.restoredTerminals).toEqual([])
    expect(refused.restoredProxies).toEqual([])
    expect(refused.limitations).toContain('uninstall-record-unverified')
    expect(refused.limitations).toContain('terminal-ownership-is-not-restored')
    expect(refused.limitations).toContain('prior-proxies-are-not-restored')
    expect(refused.overlays).toEqual([overlay])

    rmSync(overlay, { recursive: true, force: true })
    expect(existsSync(overlay)).toBe(false)
    const offline = evaluateOfflineRemoval(['files', 'overlay'])
    expect(offline.status).toBe('incomplete')
    expect(offline.proof).toBeUndefined()
    expect(offline.diagnostics).toContain('offline-uninstall-cannot-prove-retirement')
    const verified = evaluateRetirement({
      event: 'uninstall',
      domains: ['files', 'overlay'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: uninstallMarker(f.install),
    })
    expect(verified.status).toBe('retired')
    expect(verified.proof).toBeDefined()
    expect(verified.uninstalledMarker).toBeDefined()
    const after = must(await f.auth.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.rows.map(row => row.id)).toEqual(before.rows.map(row => row.id))
    expect(evaluateColdRecovery({
      health: 'invalid-composition',
      explicit: false,
      healthyAssembly: true,
      freshPair: true,
      oldReferencesClosed: true,
    }).ok).toBe(false)
  }, 30_000)

  it('reinstalls inertly without prior grants, proxies, overlays or terminal ownership', async () => {
    const f = await setup()
    const before = must(await f.auth.list())
    const overlay = join(base, 'reinstall-overlay')
    mkdirSync(overlay, { recursive: true })
    writeFileSync(join(overlay, 'state'), 'owned')
    const uninstalled = evaluateRetirement({
      event: 'uninstall',
      domains: ['files', 'terminals'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: cleanupComplete(),
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: uninstallMarker(f.install),
    })
    expect(uninstalled.status).toBe('retired')
    const inert = reinstallInert({
      previousUninstalled: uninstalled,
      priorGrants: before.rows.map(row => row.id),
      priorTerminals: ['terminal-old'],
      priorProxies: ['proxy-old'],
      overlays: [overlay],
    })
    expect(inert.activation).toBe('inert')
    expect(inert.restoredGrants).toEqual([])
    expect(inert.restoredTerminals).toEqual([])
    expect(inert.restoredProxies).toEqual([])
    expect(inert.overlays).toEqual([overlay])
    expect(inert.requiresConfirmation).toBe(true)
    expect(inert.limitations).toContain('prior-grants-are-not-restored')
    expect(inert.limitations).not.toContain('installation-continuity-unknown')
    const unconfirmed = reinstallInert({
      previousUninstalled: uninstalled,
      priorGrants: before.rows.map(row => row.id),
      priorTerminals: ['terminal-old'],
      priorProxies: [],
      overlays: [overlay],
      confirmation: { planId: asId(randomUUID()), consumed: false },
    })
    expect(unconfirmed.activation).toBe('inert')
    expect(unconfirmed.restoredGrants).toEqual([])
    const confirmed = reinstallInert({
      previousUninstalled: uninstalled,
      priorGrants: before.rows.map(row => row.id),
      priorTerminals: ['terminal-old'],
      priorProxies: ['proxy-old'],
      overlays: [overlay],
      confirmation: { planId: asId(randomUUID()), consumed: true },
    })
    expect(confirmed.activation).toBe('pending')
    expect(confirmed.requiresConfirmation).toBe(false)
    expect(confirmed.restoredGrants).toEqual([])
    expect(confirmed.restoredTerminals).toEqual([])
    expect(confirmed.restoredProxies).toEqual([])
    expect(confirmed.overlays).toEqual([])
    rmSync(overlay, { recursive: true, force: true })
    expect(existsSync(overlay)).toBe(false)

    let current = f
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const old = current
      const record = old.managed.retire({
        event: 'uninstall',
        domains: ['files', 'terminals'],
        trustedManagementEntry: true,
        explicitUser: true,
        cleanup: cleanupComplete(),
        oldRefsClosed: true,
        nativeCompositionClean: true,
        processExited: false,
        handoffProven: true,
        uninstalledMarker: {
          profileId: old.auth.profile.id, storeId: asId(old.auth.profile.store),
          install: old.install, epoch: old.auth.profile.bindingEpoch,
        },
      })
      expect(old.managed.precheck().ok).toBe(false)
      await old.managed.dispose()
      await old.world.dispose()
      await old.auth.dispose()
      const cycle = reinstallInert({
        previousUninstalled: record,
        priorGrants: before.rows.map(row => row.id),
        priorTerminals: ['terminal-' + iteration],
        priorProxies: ['proxy-' + iteration],
        overlays: [],
        confirmation: { planId: asId(randomUUID()), consumed: true },
      })
      expect(cycle.activation).toBe('pending')
      expect(cycle.restoredGrants).toEqual([])
      expect(cycle.restoredTerminals).toEqual([])
      expect(cycle.restoredProxies).toEqual([])
      current = await setup(old)
      expect(current.auth.profile.run).not.toBe(old.auth.profile.run)
      expect(current.member).toBe(f.member)
      const invocation: Invocation = { ...current.auth.invocation([{ member: current.member, components: [] }]), kind: 'write' }
      const marker = join(extra, 'prior-grant-' + iteration)
      const attempt = await current.managed.runManaged(invocation, current.auth.budget, async () => {
        writeFileSync(marker, 'unexpected')
        return ok('unexpected')
      })
      expect(attempt).toMatchObject({ ok: false, error: { code: 'restore-required' } })
      expect(existsSync(marker)).toBe(false)
    }
    const after = must(await current.auth.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.rows).toEqual(before.rows)
    const files = readdirSync(base)
    expect(files.filter(name => /success|grant|ready/u.test(name))).toEqual([])
  }, 30_000)
})
