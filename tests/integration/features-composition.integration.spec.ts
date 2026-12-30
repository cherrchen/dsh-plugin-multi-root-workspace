import { fileURLToPath } from 'node:url'
import { openLaunchSupervisor } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { installCli } from '../support/managed-boot-fixture.ts'
import { NODE_SOURCE_ARGS } from '../support/node-ts.ts'
import { createFilesFeature } from '@dsh-plugin-multi-root-workspace/features/files'
import { privateRemoteReads } from '../../packages/distribution/src/internal/managed-remote-files.ts'
import { requireFeatureAdmission } from '../../packages/distribution/src/internal/feature-gate.ts'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createApplicationWorktreeRegistryPort,
  createFileWindowsInitiatorDeploymentStore,
  createFileWindowsInitiatorStore,
} from '../../packages/distribution/src/internal/feature-adapters.ts'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWindowsInitiatorPorts } from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import { createWindowsInitiatorManager, type RemoteToolDefinition } from '@dsh-plugin-multi-root-workspace/features/remote'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import { fail, ok, type AuthorityControlFacade, type Id, type Protection, type Receipt, type Result, type U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createStoreId, type ClassifiedRoot, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { createRootsView, type RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createManagedHost, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createFeatureComposition } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createInitialSettings, type SettingsState } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import type { HostContribution, HostPlanConfirmationRequest, HostSession } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { mountDshNativeWorld, startLifecycleAuthority, type DshNativeWorld, type LifecycleAuthorityHost } from '../support/lifecycle-fixtures.ts'
import { testScope } from '../support/execution-fixtures.ts'
import { asId, asU64 } from '../support/application-memory.ts'
import { prepareProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { createPlatformFixture } from '../support/platform-fixture.ts'

const cleanup: Array<() => void> = []
const hosts: LifecycleAuthorityHost[] = []
const worlds: DshNativeWorld[] = []
const managedHosts: ManagedHost[] = []

beforeEach(() => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-comp-')))
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const managed of managedHosts.splice(0).reverse()) await managed.dispose().catch(() => undefined)
  for (const world of worlds.splice(0).reverse()) await world.dispose().catch(() => undefined)
  for (const host of hosts.splice(0).reverse()) await host.dispose().catch(() => undefined)
  for (const run of cleanup.splice(0).reverse()) run()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function storeId(): StoreId {
  return must(createStoreId('store-comp-' + Math.random().toString(16).slice(2, 10)))
}

describe('S6-5 unified composition over a real ManagedHost', () => {
  it('serializes deployment record CAS across restarts and preserves immutable proof fields', async () => {
    const fixture = createPlatformFixture('deploy-cas')
    cleanup.push(() => fixture.dispose())
    const paths = must(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const profile = fixture.profile
    const first = createFileWindowsInitiatorDeploymentStore(paths.directory, profile)
    const second = createFileWindowsInitiatorDeploymentStore(paths.directory, profile)
    const empty = must(await first.load())
    expect(empty).toEqual({ version: 0, records: [] })
    const selection = { kind: 'windows-openssh' as const }
    const record = {
      selectionId: asId('selection-1'),
      selection,
      deploymentId: asId('win-deploy-1'),
      pins: ['kind=windows-openssh', `helper=${'a'.repeat(64)}`],
      treeDigest: 'b'.repeat(64) as never,
      evidenceDigest: 'c'.repeat(64) as never,
      proofDigest: 'd'.repeat(64) as never,
      recordedAtMonoMs: 1234,
    }
    const writes = await Promise.all([
      first.compareAndSwap(0, [record]),
      second.compareAndSwap(0, [record]),
    ])
    expect(writes.filter(result => result.ok)).toHaveLength(1)
    await first.dispose()
    await second.dispose()
    const reloaded = createFileWindowsInitiatorDeploymentStore(paths.directory, profile)
    const loaded = must(await reloaded.load())
    expect(loaded.version).toBe(1)
    expect(loaded.records).toEqual([record])
    expect(await reloaded.compareAndSwap(0, [record])).toMatchObject({
      ok: false, error: { code: 'revision-conflict' },
    })
    const invalid = await reloaded.compareAndSwap(1, [{ ...record, proofDigest: 'not-a-digest' as never }])
    expect(invalid).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
    await reloaded.dispose()
  })

  it('serializes selection CAS across stores and reloads the winner', async () => {
    const fixture = createPlatformFixture('selection-cas')
    cleanup.push(() => fixture.dispose())
    const paths = must(await prepareProtectedStore({ root: fixture.root, store: fixture.store }))
    const profile = fixture.profile
    const first = createFileWindowsInitiatorStore(paths.directory, profile)
    const second = createFileWindowsInitiatorStore(paths.directory, profile)
    const empty = must(await first.load())
    const writes = await Promise.all([first.compareAndSwap(0, empty), second.compareAndSwap(0, empty)])
    expect(writes.filter(result => result.ok)).toHaveLength(1)
    expect(must(await first.load()).version).toBe(1)
    expect(must(await second.load()).version).toBe(1)
    expect(await first.compareAndSwap(0, empty)).toMatchObject({ ok: false, error: { code: 'revision-conflict' } })
  })

  it('routes Files, Context, Review, OPS and Remote through live Host surfaces and revalidates lifecycle state', async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-comp-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const primary = join(base, 'primary')
    const extra = join(base, 'extra')
    const data = join(base, 'feature-data')
    const endpoints = join(base, 'endpoints')
    mkdirSync(primary, { recursive: true, mode: 0o700 })
    mkdirSync(extra, { recursive: true, mode: 0o700 })
    mkdirSync(data, { recursive: true, mode: 0o700 })
    mkdirSync(endpoints, { recursive: true, mode: 0o700 })
    writeFileSync(join(primary, 'hello.txt'), 'hello primary')
    writeFileSync(join(extra, 'add.txt'), 'hello extra')
    writeFileSync(join(extra, 'AGENTS.md'), 'additional root instructions')
    const auth = await startLifecycleAuthority({
      root: join(base, 'authority'),
      endpointDirectory: endpoints,
      primaryRoot: primary,
      store: storeId(),
      fakePhysicalPaths: [primary, extra],
    })
    hosts.push(auth)
    must(await auth.bindOrigin())
    must(await auth.register())
    must(await auth.addRoot(extra, 'read-write'))
    const list = must(await auth.list())
    const member = list.rows[0]!.id
    const world = await mountDshNativeWorld(primary)
    worlds.push(world)
    const liveEpoch = auth.origin.epoch
    const liveId = auth.origin.session
    const liveSession: HostSession = { id: liveId, epoch: liveEpoch, header: { cwd: primary }, live: true }
    let sessions: HostSession[] = [liveSession]
    const view = async (): Promise<Result<RootsView>> => {
      const current = await auth.facade.list(auth.origin, auth.budget)
      if (!current.ok) return current
      const rows: ClassifiedRoot[] = current.value.rows.map((row, index) => ({
        key: auth.key,
        rootRef: row.id,
        id: row.id,
        access: row.access,
        recordedPath: row.id === member ? extra : row.id,
        canonical: row.id === member ? extra : row.id,
        state: row.state,
        ...(row.reason === undefined ? {} : { reason: row.reason }),
        denyBoundary: extra,
        addedAt: '2026-01-01T00:00:00.000Z',
        skillsEnabled: true,
        position: index,
      }))
      const active = rows.filter(row => row.state === 'available')
      const scope = testScope({
        key: auth.key,
        primary,
        roots: active.map(row => ({ id: row.id, path: row.canonical!, access: row.access })),
        mode: 'native',
        platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      })
      return ok(createRootsView({
        key: auth.key,
        version: current.value.version,
        primaryRoot: primary,
        sessionMode: 'workspace-write',
        mode: 'native',
        scope,
        rows,
        limit: 16,
        count: rows.length,
      }))
    }
    const protection: Protection[] = [{
      origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run },
      key: auth.key,
      restriction: sha256Hex('restriction'),
      version: null,
      state: 'effective',
    }]
    const initialView = must(await view())
    const scope = testScope({
      key: auth.key,
      primary,
      roots: initialView.rows.filter(row => row.state === 'available').map(row => ({ id: row.id, path: row.path, access: row.access as 'inherit' | 'read-only' | 'read-write' })),
      mode: 'native',
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    })
    void protection
    const managed = must(createManagedHost({
      profile: auth.profile,
      hostKind: 'web',
      mode: 'native',
      providers: { fs: world.fs, sandbox: world.sandbox },
      artifact: sha256Hex('artifact') as never,
      install: sha256Hex('install') as never,
      authority: auth.facade,
      authorityGeneration: auth.authorityHost.generation,
      budget: auth.budget,
      scopeResolver: () => ok(scope),
    }))
    managedHosts.push(managed)
    let settingsState: SettingsState = createInitialSettings({ desiredMode: 'native', effectiveMode: 'native', values: { instructionsBudget: 0 } })
    const reviewLoader = {
      async loadImplementation() {
        return { ok: true, value: { baseline: '0.2.2' as const, implementation: './auto-review-current.js' } }
      },
    }
    const reviewForkGate = { async verify() { return ok(true) } }
    const created = await createFeatureComposition({
      host: managed,
      sessions: () => sessions,
      rootsView: async () => await view(),
      settings: () => settingsState,
      release: '0.2.3-alpha.4',
      dataDirectory: data,
      files: { viewerCandidates: { canOpen: () => true, hasFloatController: () => true } },
      review: { loader: reviewLoader, forkGate: reviewForkGate },
      // This positive control supplies the modern Settings prerequisite
      // separately from both the release and the user's preference.
      ops: { settingsAvailable: true },
      applyInitialSettings: true,
    })
    const composition = must(created)
    const web: HostContribution = composition.host('web', {
      kernelTrusted: true,
      interactionProvider: () => 'trusted-user-interaction' as never,
    })
    expect(web.available).toBe(true)
    const untrusted = composition.host('tui', { kernelTrusted: false })
    expect(untrusted.available).toBe(false)
    const statusCall = { feature: 'remote', endpoint: 'remote.status', sessionId: liveId }
    expect(await untrusted.feature(statusCall)).toMatchObject({ ok: false, error: { code: 'kernel-untrusted' } })
    const desktop = composition.host('desktop', { kernelTrusted: true, windowId: 'second' })
    const tui = composition.host('tui', { kernelTrusted: true })
    for (const surface of [web, desktop, tui]) {
      for (const [name, endpoint, body] of [
        ['files', 'files.list', { root: 'primary' }], ['context', 'context.topology', {}],
        ['review', 'review.context', {}], ['ops', 'ops.status', {}], ['remote', 'remote.status', {}],
      ] as const) {
        const response = must(await surface.feature({ feature: name, endpoint, sessionId: liveId, body }))
        expect(response.binding.session.id).toBe(liveId)
      }
      expect((await surface.feature({ ...statusCall, body: { primaryRoot: primary } })).ok).toBe(false)
    }
    await desktop.dispose()
    expect((await desktop.feature(statusCall)).ok).toBe(false)
    expect((await tui.feature(statusCall)).ok).toBe(true)
    await tui.dispose()

    const feature = async (name: 'files' | 'context' | 'worktrees' | 'review' | 'ops' | 'remote', endpoint: string, body?: unknown): Promise<Result<unknown>> => {
      const result = await web.feature({
        feature: name,
        endpoint,
        sessionId: liveId,
        ...(body === undefined ? {} : { body }),
      })
      return result.ok ? ok(result.value.value) : result
    }

    const listed = await feature('files', 'files.list', { root: 'primary' })
    expect(listed.ok, listed.ok ? '' : listed.error.message).toBe(true)
    if (listed.ok) {
      const value = listed.value as { entries: readonly { name: string }[] }
      expect(value.entries.map(entry => entry.name)).toContain('hello.txt')
    }
    const forged = await feature('files', 'files.list', { root: 'primary', origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run } })
    expect(forged.ok).toBe(false)
    if (!forged.ok) expect(forged.error.code).toBe('invalid-arguments')
    const readExtra = await feature('files', 'files.read', { root: { kind: 'additional', rootId: member }, relativePath: 'add.txt' })
    expect(readExtra.ok).toBe(true)
    const topology = await feature('context', 'context.topology')
    expect(topology.ok, topology.ok ? '' : topology.error.message).toBe(true)
    const prepared = await feature('context', 'context.prepare')
    expect(prepared.ok, prepared.ok ? '' : prepared.error.message).toBe(true)
    if (prepared.ok) expect(JSON.stringify(prepared.value)).not.toContain('additional root instructions')
    const catalog = await feature('context', 'skills.catalog')
    expect(catalog.ok, catalog.ok ? '' : catalog.error.message).toBe(true)
    const reviewBuild = await feature('review', 'review.context', {})
    expect(reviewBuild.ok, reviewBuild.ok ? '' : reviewBuild.error.message).toBe(true)
    const reviewOversized = await feature('review', 'review.context', { maxBytes: 65_537 })
    expect(reviewOversized.ok).toBe(false)
    if (!reviewOversized.ok) expect(reviewOversized.error.code).toBe('invalid-arguments')
    const reviewNegative = await feature('review', 'review.context', { maxBytes: -1 })
    expect(reviewNegative.ok).toBe(false)
    const opsStatus = await feature('ops', 'ops.status')
    expect(opsStatus.ok).toBe(true)
    if (opsStatus.ok) expect((opsStatus.value as { enabled: boolean }).enabled).toBe(false)
    const remoteStatus = await feature('remote', 'remote.status')
    expect(remoteStatus.ok).toBe(true)
    if (remoteStatus.ok) expect((remoteStatus.value as { decision: { mounted: boolean } }).decision.mounted).toBe(false)
    const windowsStatus = await feature('remote', 'remote.windows.status')
    expect(windowsStatus.ok).toBe(true)
    if (windowsStatus.ok) expect((windowsStatus.value as { stage: string }).stage).toBe('unset')
    const unprotectedManage = await feature('remote', 'remote.manage', { op: 'hostKey.scan', request: { host: 'example.invalid', port: 22 } })
    expect(unprotectedManage.ok).toBe(false)
    const forgedProtectedManage = await feature('remote', 'remote.manage', {
      op: 'hostKey.scan',
      request: {
        channel: '/multi-root-workspace-ssh-settings',
        protected: true,
        host: 'example.invalid',
        port: 22,
      },
    })
    expect(forgedProtectedManage.ok).toBe(false)
    if (!forgedProtectedManage.ok) expect(forgedProtectedManage.error.code).toBe('unprotected-channel')
    const panelConfirmDenied = await feature('remote', 'remote.windows.confirm', {
      selectionId: 'missing-selection',
      confirmed: true,
    })
    expect(panelConfirmDenied.ok).toBe(false)
    if (!panelConfirmDenied.ok) expect(panelConfirmDenied.error.code).toBe('unprotected-channel')
    const protectedStatus = await web.protectedRequest({ op: 'remote.windows.status', sessionId: liveId })
    expect(protectedStatus.ok, protectedStatus.ok ? '' : protectedStatus.error.message).toBe(true)
    if (protectedStatus.ok) expect((protectedStatus.value as { stage: string }).stage).toBe('unset')
    const missingInteraction = await composition.protectedRequest({
      op: 'remote.windows.confirm',
      body: { selectionId: 'missing-selection' },
    })
    expect(missingInteraction.ok).toBe(false)
    if (!missingInteraction.ok) expect(missingInteraction.error.code).toBe('confirmation-required')
    const protectedConfirm = await web.protectedRequest({
      op: 'remote.windows.confirm',
      sessionId: liveId,
      body: { selectionId: 'missing-selection' },
    })
    expect(protectedConfirm.ok).toBe(false)
    if (!protectedConfirm.ok) expect(protectedConfirm.error.code).not.toBe('confirmation-required')
    const protectedSettings = await web.protectedRequest({
      op: 'settings.apply',
      body: { baseVersion: '1', values: { instructionsBudget: 0 } },
    })
    expect(protectedSettings.ok, protectedSettings.ok ? '' : protectedSettings.error.message).toBe(true)
    if (protectedSettings.ok) {
      expect(protectedSettings.value).toMatchObject({
        requiresRestart: false,
        view: { kind: 'settings', version: '2' },
      })
    }
    const staleSettings = await web.protectedRequest({
      op: 'settings.apply',
      body: { baseVersion: '1', values: { instructionsBudget: 0 } },
    })
    expect(staleSettings.ok).toBe(false)
    if (!staleSettings.ok) expect(staleSettings.error.code).toBe('SETTINGS_CONFLICT')
    const panelSettings = await feature('remote', 'settings.apply' as never, { baseVersion: '2', values: {} })
    expect(panelSettings.ok).toBe(false)
    const worktreeDisabled = await feature('worktrees', 'worktreePrompt', {})
    expect(worktreeDisabled.ok).toBe(false)
    if (!worktreeDisabled.ok) expect(worktreeDisabled.error.code).toBe('worktree/not-enabled')

    // Enable explicit features through the single settings update route.
    settingsState = createInitialSettings({
      desiredMode: 'native',
      effectiveMode: 'native',
      version: '2' as never,
      values: { autoReview: true, opsCompatibility: true, worktreeSuggestions: false, instructionsBudget: 65_536 },
    })
    must(await composition.applySettings(settingsState))
    const preparedAfterBudget = await feature('context', 'context.prepare')
    expect(preparedAfterBudget.ok, preparedAfterBudget.ok ? '' : preparedAfterBudget.error.message).toBe(true)
    if (preparedAfterBudget.ok) expect(JSON.stringify(preparedAfterBudget.value)).toContain('additional root instructions')
    const opsEnabled = await feature('ops', 'ops.status')
    expect(opsEnabled.ok).toBe(true)
    if (opsEnabled.ok) expect((opsEnabled.value as { enabled: boolean }).enabled).toBe(true)
    const reviewEnabled = await feature('review', 'review.status')
    expect(reviewEnabled.ok).toBe(true)
    if (reviewEnabled.ok) expect((reviewEnabled.value as { status: string }).status).toBe('enabled')
    let sideEffect = 0
    const denied = await composition.runGuardedOps({
      trustedDispatch: true,
      origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run },
      operation: 'ops.test',
      explicitDenyBoundary: true,
    }, auth.budget, async () => { sideEffect += 1; return ok('unsafe') })
    expect(denied.ok).toBe(false)
    expect(sideEffect).toBe(0)
    const allowed = await composition.runGuardedOps({
      trustedDispatch: true,
      origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run },
      operation: 'ops.test',
    }, auth.budget, async () => { sideEffect += 1; return ok('safe') })
    expect(allowed.ok, allowed.ok ? '' : allowed.error.message).toBe(true)
    expect(sideEffect).toBe(1)
    const dispatchGuard = managed.opsDispatchGuard()
    expect(dispatchGuard).toBeDefined()
    let guardedBodyCalls = 0
    const guardDenied = await dispatchGuard!({
      trustedDispatch: true,
      origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run },
      operation: 'ops.dispatch',
      explicitDenyBoundary: true,
    }, auth.budget, async () => { guardedBodyCalls += 1; return ok('unsafe') })
    expect(guardDenied.ok).toBe(false)
    expect(guardedBodyCalls).toBe(0)
    const guardAllowed = await dispatchGuard!({
      trustedDispatch: true,
      origin: { session: liveId, epoch: liveEpoch, hostRun: auth.profile.run },
      operation: 'ops.dispatch',
    }, auth.budget, async () => { guardedBodyCalls += 1; return ok('safe') })
    expect(guardAllowed.ok, guardAllowed.ok ? '' : guardAllowed.error.message).toBe(true)
    expect(guardedBodyCalls).toBe(1)

    const opsRouteDenied = await feature('ops', 'ops.guard', { operation: 'ops.test' })
    expect(opsRouteDenied.ok).toBe(true)
    if (opsRouteDenied.ok) expect((opsRouteDenied.value as { allowed: boolean }).allowed).toBe(false)
    const directGuard = await composition.protectedRequest({
      op: 'remote.windows.status',
      body: {},
    } as never)
    expect(directGuard.ok).toBe(false)

    // Session replacement and disposal must stale the same Host surface.
    sessions = [{ ...liveSession, epoch: asId('session-stale') }]
    const stale = await feature('files', 'files.list', { root: 'primary' })
    expect(stale.ok).toBe(false)
    sessions = [liveSession]
    await web.dispose()
    const disposed = await feature('files', 'files.list', { root: 'primary' })
    expect(disposed.ok).toBe(false)
    await composition.dispose()
  }, 30_000)


  it('discovers real Git linked worktrees, registers one through the real Authority, and tracks sidecar ownership', async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-comp-wt-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const main = join(base, 'main')
    const linked = join(base, 'linked')
    const other = join(base, 'other')
    mkdirSync(main, { recursive: true, mode: 0o700 })
    writeFileSync(join(main, 'README.md'), 'repo\n')
    const git = (cwd: string, args: readonly string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    git(main, ['init', '-b', 'main'])
    git(main, ['config', 'user.email', 'worktree-test@example.com'])
    git(main, ['config', 'user.name', 'Worktree Test'])
    git(main, ['add', '.'])
    git(main, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'initial'])
    git(main, ['worktree', 'add', '-b', 'linked-branch', linked])
    git(main, ['worktree', 'add', '-b', 'other-branch', other])
    const canonicalMain = realpathSync.native(main)
    const canonicalLinked = realpathSync.native(linked)
    const canonicalOther = realpathSync.native(other)

    const auth = await startLifecycleAuthority({
      root: join(base, 'authority'),
      endpointDirectory: join(base, 'endpoints'),
      primaryRoot: canonicalLinked,
      store: storeId(),
      fakePhysicalPaths: [canonicalLinked, canonicalMain, canonicalOther],
    })
    hosts.push(auth)
    must(await auth.bindOrigin())
    must(await auth.register())
    const world = await mountDshNativeWorld(canonicalLinked)
    worlds.push(world)
    const liveId = auth.origin.session
    const liveEpoch = auth.origin.epoch
    const liveSession: HostSession = { id: liveId, epoch: liveEpoch, header: { cwd: canonicalLinked }, live: true }
    const sessions = () => [liveSession]
    const rootsView = async (): Promise<Result<RootsView>> => {
      const current = await auth.facade.management(auth.origin, auth.budget)
      if (!current.ok) return current
      const rows: ClassifiedRoot[] = current.value.rows.map((row, index) => ({
        key: auth.key,
        rootRef: row.member.id,
        id: row.member.id,
        access: row.member.access,
        recordedPath: row.path,
        canonical: row.path,
        state: row.member.state,
        ...(row.member.reason === undefined ? {} : { reason: row.member.reason }),
        denyBoundary: row.path,
        addedAt: row.addedAt,
        skillsEnabled: row.skillsEnabled,
        position: index,
      }))
      const scope = testScope({
        key: auth.key,
        primary: canonicalLinked,
        roots: rows.filter(row => row.state === 'available').map(row => ({ id: row.id, path: row.canonical!, access: row.access })),
        mode: 'native',
        platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      })
      return ok(createRootsView({
        key: auth.key,
        version: current.value.version,
        primaryRoot: canonicalLinked,
        sessionMode: 'workspace-write',
        mode: 'native',
        scope,
        rows,
        limit: 16,
        count: rows.length,
      }))
    }
    const initialView = must(await rootsView())
    const scope = testScope({
      key: auth.key,
      primary: canonicalLinked,
      roots: initialView.rows.filter(row => row.state === 'available').map(row => ({ id: row.id, path: row.path, access: row.access as 'inherit' | 'read-only' | 'read-write' })),
      mode: 'native',
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    })
    const managed = must(createManagedHost({
      profile: auth.profile,
      hostKind: 'web',
      mode: 'native',
      providers: { fs: world.fs, sandbox: world.sandbox },
      artifact: sha256Hex('artifact-wt') as never,
      install: sha256Hex('install-wt') as never,
      authority: auth.facade,
      authorityGeneration: auth.authorityHost.generation,
      budget: auth.budget,
      scopeResolver: () => ok(scope),
    }))
    managedHosts.push(managed)
    const settingsState = createInitialSettings({
      desiredMode: 'native', effectiveMode: 'native',
      values: { worktreeSuggestions: true },
    })
    const created = await createFeatureComposition({
      host: managed,
      sessions,
      rootsView,
      settings: () => settingsState,
      release: '0.2.3-alpha.4',
      dataDirectory: join(base, 'feature-data'),
      worktrees: {
        application: {
          authority: auth.facade,
          host: auth.hostContext,
          sessionFor: async () => ok(auth.session()),
        },
      },
    })
    const composition = must(created)
    const web = composition.host('web', { kernelTrusted: true })
    const call = async (endpoint: string, body?: unknown): Promise<Result<unknown>> => {
      const result = await web.feature({ feature: 'worktrees', endpoint, sessionId: liveId, ...(body === undefined ? {} : { body }) })
      return result.ok ? ok(result.value.value) : result
    }
    const prompted = await call('worktreePrompt', { fresh: true })
    expect(prompted.ok, prompted.ok ? '' : prompted.error.message).toBe(true)
    const view = prompted.ok ? prompted.value as { status: string; prompts: readonly { id: string; kind: string; path: string }[] } : undefined
    expect(view?.status).toBe('active')
    const bPrompt = view?.prompts.find(prompt => prompt.kind === 'B')
    expect(bPrompt, JSON.stringify(view?.prompts)).toBeDefined()
    expect(bPrompt!.path).toBe(canonicalOther)
    const resolved = await call('worktreePromptResolve', { promptIds: [bPrompt!.id], action: 'add', access: 'read-write' })
    expect(resolved.ok, resolved.ok ? '' : resolved.error.message).toBe(true)
    const answer = resolved.ok ? resolved.value as { resolved: readonly { status: string }[]; skipped: readonly unknown[] } : undefined
    expect(answer?.skipped).toEqual([])
    expect(answer?.resolved).toHaveLength(1)
    expect(answer?.resolved[0]?.status).toBe('added')
    const authList = must(await auth.facade.list(auth.origin, auth.budget))
    expect(authList.rows.length).toBeGreaterThanOrEqual(1)
    expect(authList.rows.some(row => row.access === 'read-write' || row.access === 'inherit')).toBe(true)
    const listed = await call('worktreeList')
    expect(listed.ok, listed.ok ? '' : listed.error.message).toBe(true)
    const listedView = listed.ok ? listed.value as { prompts: readonly { kind: string }[] } : undefined
    expect(listedView?.prompts).toHaveLength(1)
    expect(listedView?.prompts[0]?.kind).toBe('A')
    const managedAfter = must(await auth.facade.management(auth.origin, auth.budget))
    const bRow = managedAfter.rows.find(row => row.path === canonicalOther)
    expect(bRow, 'the added worktree must appear as a real management row').toBeDefined()
    const bMember = bRow!.member
    rmSync(canonicalOther, { recursive: true, force: true })
    const cleaned = await call('worktreeCleanup', { rootIds: [bMember.id] })
    expect(cleaned.ok, cleaned.ok ? '' : cleaned.error.message).toBe(true)
    const cleanupAnswer = cleaned.ok ? cleaned.value as { removed: readonly string[] } : undefined
    expect(cleanupAnswer?.removed).toEqual([bMember.id])
    const afterCleanup = must(await auth.facade.list(auth.origin, auth.budget))
    expect(afterCleanup.rows.some(row => row.id === bMember.id)).toBe(false)
    await composition.dispose()
  }, 45_000)


  it.each(['same-path replacement', 'receipt unavailable', 'management rejected'] as const)(
    'keeps the original worktree request after %s',
    async fault => {
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-comp-wr-')))
      cleanup.push(() => rmSync(base, { recursive: true, force: true }))
      const primary = join(base, 'primary')
      const other = join(base, 'other')
      mkdirSync(primary, { recursive: true, mode: 0o700 })
      mkdirSync(other, { recursive: true, mode: 0o700 })
      const canonicalPrimary = realpathSync.native(primary)
      const canonicalOther = realpathSync.native(other)
      const auth = await startLifecycleAuthority({
        root: join(base, 'authority'),
        endpointDirectory: join(base, 'endpoints'),
        primaryRoot: canonicalPrimary,
        store: storeId(),
        fakePhysicalPaths: [canonicalPrimary, canonicalOther],
      })
      hosts.push(auth)
      must(await auth.bindOrigin())
      must(await auth.register())
      let first: Receipt | undefined
      let original: Id | undefined
      let replacement: Id | undefined
      const authority: AuthorityControlFacade = {
        ...auth.facade,
        submit: async (...args: Parameters<AuthorityControlFacade['submit']>) => {
          const committed = await auth.facade.submit(...args)
          if (!committed.ok) return committed
          first = committed.value
          original = must(await auth.facade.list(auth.origin, auth.budget)).rows[0]!.id
          if (fault !== 'same-path replacement') return committed
          must(await auth.removeRoot(original))
          must(await auth.addRoot(canonicalOther, 'read-only'))
          replacement = must(await auth.facade.list(auth.origin, auth.budget)).rows[0]!.id
          expect(replacement).not.toBe(original)
          return committed
        },
        receipt: async (...args: Parameters<AuthorityControlFacade['receipt']>) => {
          if (fault === 'receipt unavailable') return fail('authority-unavailable', 'receipt unavailable')
          return await auth.facade.receipt(...args)
        },
        management: async (...args: Parameters<AuthorityControlFacade['management']>) => {
          if (fault === 'management rejected') throw new Error('management rejected')
          return await auth.facade.management(...args)
        },
      }
      const port = createApplicationWorktreeRegistryPort({
        authority,
        host: auth.hostContext,
        sessionFor: async () => ok(auth.session()),
        list: async (_origin, budget) => {
          const view = await auth.facade.management(auth.origin, budget)
          if (!view.ok) return view
          return ok(view.value.rows.map(row => ({
            id: row.member.id,
            access: row.member.access,
            path: row.path,
            addedAt: row.addedAt,
          })))
        },
      })
      const result = await port.addNew(auth.origin, { path: canonicalOther, access: 'read-only', proof: sha256Hex('proof') }, auth.budget)
      expect(first, 'the wrapped submit must observe the original commit').toBeDefined()
      expect(original, 'the committed member must be listed').toBeDefined()
      expect(result).toEqual({
        ok: false,
        error: {
          code: 'outcome-unknown',
          message: 'the committed worktree membership could not be verified',
          correlation: first!.request,
        },
      })
      const after = must(await auth.facade.list(auth.origin, auth.budget))
      expect(after.rows).toHaveLength(1)
      if (fault === 'same-path replacement') {
        expect(replacement, 'the replacement member must be registered').toBeDefined()
        expect(after.rows[0]!.id).toBe(replacement)
        expect(after.version.rev).toBe(String(BigInt(first!.rev) + 2n) as U64)
      } else {
        expect(after.rows[0]!.id).toBe(original)
        expect(after.version.rev).toBe(first!.rev)
      }
      const kept = must(await auth.facade.receipt(auth.origin, first!.request, auth.budget))
      expect(kept).toEqual(first)
    })


  async function remoteFixture(restricted = false) {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-cr-')))
    cleanup.push(() => rmSync(base, { recursive: true, force: true }))
    const primary = join(base, 'primary')
    const remoteRoot = join(base, 'remote-root')
    const authorityRoot = join(base, 'a')
    const endpointDirectory = join(base, 'e')
    const featureData = join(base, 'feature-data')
    const remoteStoreDir = join(featureData, 'remote')
    for (const dir of [primary, remoteRoot, endpointDirectory, featureData, remoteStoreDir]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    void authorityRoot
    writeFileSync(join(remoteRoot, 'remote.txt'), 'remote content')
    writeFileSync(join(primary, 'local.txt'), 'local')
    const HOST_KEY = `SHA256:${'A'.repeat(43)}`
    const BRAND = 'dsh-plugin-multi-root-workspace'
    const PACKAGES = ['@deepseek-ai/dsh-ssh', '@deepseek-ai/dsh-fs-ssh', '@deepseek-ai/dsh-subprocess-ssh', '@deepseek-ai/dsh-sandbox-ssh']
    const env = {
      environmentId: 'env-a', platform: 'linux', account: 'alice', hostKey: HOST_KEY, namespace: 'ns-a',
      transport: 'sftp', helper: null, connection: { host: 'host-a.example', port: 22 },
      transfer: { maxBytes: 8 * 1024 * 1024, timeoutMs: 15_000 }, credentialIsolation: 'unattested',
    }
    const manifest = {
      schemaVersion: 1,
      configVersion: 'cfg-comp-1',
      environments: [env],
      bindings: [{
        primary: primary, environmentId: 'env-a', rootId: 'root-a', path: '/srv/root',
        actions: ['read', 'write'],
        directoryListing: 'stable-path', filePreview: 'stable-path', fileSearch: 'stable-path', fileDownload: 'stable-path',
        transfers: [{ direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } }],
      }],
      revocations: [],
    }
    const connectionId = asId('conn-1') as Id
    const hostKeyDigest = digestValue({ host: 'host-a.example', port: 22, type: 'ssh-ed25519', fingerprint: HOST_KEY })
    const helperPath = join(base, 'helper-fixture')
    const helper = { path: helperPath, sha256: sha256Hex('fixture') }
    let windowsDirectory: string | undefined
    let generation: Id | null = null
    if (process.platform === 'win32') {
      const fixture = createPlatformFixture('composition-b')
      cleanup.push(() => fixture.dispose())
      windowsDirectory = must(await prepareProtectedStore({ root: fixture.root, store: fixture.store })).directory
      writeFileSync(helperPath, 'fixture')
      const journal = createFileWindowsInitiatorDeploymentStore(windowsDirectory, fixture.profile)
      const manager = createWindowsInitiatorManager({
        platform: 'win32',
        store: createFileWindowsInitiatorStore(windowsDirectory, fixture.profile),
        ports: createWindowsInitiatorPorts({ helper, deploymentStore: journal }),
      })
      const prepared = must(await manager.prepare({ kind: 'windows-openssh' }))
      generation = must(await manager.confirmSwitch(prepared.selectionId, true)).generation
      expect(generation).toBeTruthy()
      await manager.dispose()
      await journal.dispose()
    }
    const seeded = {
      settings: {},
      connections: [{
        connectionId,
        environmentId: 'env-a',
        host: 'host-a.example',
        port: 22,
        user: 'alice',
        platform: 'linux' as const,
        hostKeyFingerprint: HOST_KEY,
        credentialRef: 'cred-canary-ref',
        ...(generation === null ? {} : { initiator: { backend: 'windows-openssh', generation } }),
      }],
      hostKeys: [{ host: 'host-a.example', port: 22, type: 'ssh-ed25519', fingerprint: HOST_KEY, digest: hostKeyDigest }],
      grants: [],
    }
    writeFileSync(join(remoteStoreDir, 'remote-settings.json'), JSON.stringify(seeded), { mode: 0o600 })
    const auth = await startLifecycleAuthority({
      root: authorityRoot,
      endpointDirectory,
      primaryRoot: primary,
      store: storeId(),
      fakePhysicalPaths: [primary],
    })
    hosts.push(auth)
    must(await auth.bindOrigin())
    must(await auth.register())
    const world = await mountDshNativeWorld(primary)
    worlds.push(world)
    const liveId = auth.origin.session
    const liveEpoch = auth.origin.epoch
    const liveSession: HostSession = { id: liveId, epoch: liveEpoch, header: { cwd: primary }, live: true }
    let liveSessions: HostSession[] = [liveSession]
    let localViews = 0
    const rootsView = async (): Promise<Result<RootsView>> => {
      localViews++
      const current = await auth.facade.list(auth.origin, auth.budget)
      if (!current.ok) return current
      const rows: ClassifiedRoot[] = current.value.rows.map((row, index) => ({
        key: auth.key, rootRef: row.id, id: row.id, access: row.access, recordedPath: primary, canonical: primary,
        state: row.state, ...(row.reason === undefined ? {} : { reason: row.reason }), denyBoundary: primary,
        addedAt: '2026-01-01T00:00:00.000Z', skillsEnabled: true, position: index,
      }))
      const view = createRootsView({
        key: auth.key, version: current.value.version, primaryRoot: primary, sessionMode: 'workspace-write', mode: 'native',
        scope: testScope({ key: auth.key, primary, roots: [], mode: 'native', platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux' }),
        rows, limit: 16, count: rows.length,
      })
      return ok(view)
    }
    const scope = testScope({
      key: auth.key, primary, roots: [], mode: 'native',
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    })
    const managed = must(createManagedHost({
      profile: auth.profile, hostKind: 'web', mode: 'native', providers: { fs: world.fs, sandbox: world.sandbox },
      artifact: sha256Hex('artifact-remote') as never, install: sha256Hex('install-remote') as never,
      authority: auth.facade, authorityGeneration: auth.authorityHost.generation, budget: auth.budget,
      scopeResolver: () => ok(scope),
    }))
    managedHosts.push(managed)
    if (restricted) requireFeatureAdmission(managed)
    let handleSeq = 0
    const handles = new Map<string, string>()
    const resolvePath = (basePath: string, relativePath: string): string => {
      const target = join(basePath, ...relativePath.split('/').filter(Boolean))
      if (target !== basePath && !target.startsWith(basePath + sep)) throw new Error('escaped remote root')
      return target
    }
    const tools = new Map<string, RemoteToolDefinition>()
    const logs: unknown[] = []
    let diagnostic = ''
    let failures = 0
    const transport = {
      async capabilities() { return ok({ read: true, write: true, list: true, publishNew: true, verifyDigest: true, exec: true, 'sftp-search-v1': true, 'sftp-download-v1': true, 'sftp-binary-v1': true }) },
      async pinHost() { return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }]) },
      async open(_endpoint: { path: string }) {
        if (diagnostic) {
          failures++
          return fail('connection-lost', diagnostic)
        }
        const id = `handle-${++handleSeq}`
        handles.set(id, remoteRoot)
        return ok({ handle: id as never, async dispose() {} })
      },
      async probe(_handle: unknown, path: string) { return ok({ kind: 'path' as const, value: path }) },
      async stat(handle: unknown, relativePath: string) {
        const path = resolvePath(handles.get(String(handle)) ?? remoteRoot, relativePath)
        try {
          const info = statSync(path)
          return ok({ kind: info.isDirectory() ? 'dir' as const : 'file' as const, size: String(info.size) as never })
        } catch { return ok({ kind: 'absent' as const, size: '0' as never }) }
      },
      async list(handle: unknown, relativePath: string) {
        const path = resolvePath(handles.get(String(handle)) ?? remoteRoot, relativePath)
        return ok(readdirSync(path, { withFileTypes: true }).map(entry => ({ name: entry.name, dir: entry.isDirectory() })))
      },
      async read(handle: unknown, relativePath: string) {
        const path = resolvePath(handles.get(String(handle)) ?? remoteRoot, relativePath)
        const bytes = readFileSync(path)
        const digest = createHash('sha256').update(bytes).digest('hex') as never
        return ok({
          async pull(offset: never, limit: number) {
            const start = Number(offset)
            return ok(new Uint8Array(bytes.subarray(start, start + limit)))
          },
          async finish() { return ok({ size: String(bytes.byteLength) as never, sha256: digest }) },
          async dispose() {},
        })
      },
      async close(handle: unknown) { handles.delete(String(handle)) },
      async spawnBound() { return fail('capability-missing', 'spawn not implemented in files composition fixture') },
      async stage() { return fail('capability-missing', 'stage not implemented in files composition fixture') },
      async publishNew() { return fail('capability-missing', 'publish not implemented in files composition fixture') },
    }
    const hostKeys = {
      async scanCandidates() { return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }]) },
      parseKnownHosts() { return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }]) },
      async saveKnownHosts() { return ok(true as const) },
      async currentPin() { return ok(`host-a.example ${HOST_KEY}`) },
    }
    const settingsState: SettingsState = createInitialSettings({
      desiredMode: 'native', effectiveMode: 'native',
      values: { remoteEnvironments: true, remoteRiskConfirmed: true, remoteMode: 'personal' },
    })
    let nowMs = 1_000
    const created = await createFeatureComposition({
      host: managed,
      sessions: () => liveSessions,
      rootsView,
      settings: () => settingsState,
      release: '0.2.3-alpha.4',
      dataDirectory: featureData,
      remote: {
        ...(windowsDirectory === undefined ? {} : { windows: { directory: windowsDirectory, artifacts: { helper } } }),
        confirmTtlMs: 10_000,
        nowMonoMs: () => performance.now() + nowMs,
        toolRegistry: {
          register(tool) { tools.set(tool.name, tool) },
          unregister(name) { tools.delete(name) },
        },
        onToolFailure(event) { logs.push(event) },
        manifest,
        transport,
        hostKeys,
        storeDirectory: remoteStoreDir,
        environment: {
          sshRelease: '0.2.3-alpha.4',
          supportedSshReleases: ['0.2.3-alpha.4'],
          supportedDshReleases: ['0.2.3-alpha.4'],
          packages: PACKAGES,
          platform: 'linux',
          supportedPlatforms: ['linux', 'darwin'],
          providerBrand: BRAND,
          expectedProviderBrand: BRAND,
          controlPlaneReady: true,
          deploymentVerified: true,
        },
      },
    })
    const composition = must(created)
    const bind = { feature: 'remote', endpoint: 'remote.bind', sessionId: liveId,
      body: { environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read', 'write'] } }
    return { composition, auth, localViews: () => localViews, HOST_KEY, liveId, liveEpoch, liveSession, tools, logs, bind, remoteStoreDir, helperPath,
      setDiagnostic(value: string) { diagnostic = value },
      setSessions(value: HostSession[]) { liveSessions = value },
      advanceClock() { nowMs += 20_000 },
      failures: () => failures,
      handlesOpened: () => handleSeq }
  }

  it('supervised remote reads cannot replace a missing registered reader with a live ordinary Authority', async () => {
    const { composition, liveId, auth, handlesOpened, localViews } = await remoteFixture(true)
    const bridge = composition.filesRemoteBridge!
    const reads = privateRemoteReads(bridge.authorization)
    const files = createFilesFeature({ gate: composition.gate, authorization: reads.authorization, remote: bridge.io })
    try {
      const remote = reads.bind(files)(() => !composition.disposed,
        origin => origin === auth.origin ? () => !composition.disposed : undefined)
      const before = localViews()
      const request = { sessionId: liveId, environmentId: 'env-a', rootId: 'root-a' }
      expect(await remote.list(auth.origin, request, auth.budget))
        .toMatchObject({ ok: false, error: { code: 'binding-changed' } })
      expect(await remote.search(auth.origin, { ...request, query: 'remote' }, auth.budget))
        .toMatchObject({ ok: false, error: { code: 'binding-changed' } })
      expect(localViews()).toBe(before)
      expect(handlesOpened()).toBe(0)
      await composition.dispose()
      expect(remote.current()).toBe(false)
    } finally {
      await files.dispose()
      await composition.dispose()
    }
  })

  it('denies restricted remote Files without a supervised dispatch or a registered reader', async () => {
    const { composition, liveId, auth, handlesOpened, localViews } = await remoteFixture(true)
    const web = composition.host('web', { kernelTrusted: true })
    const root = { environmentId: 'env-a', rootId: 'root-a' }
    const file = { ...root, relativePath: 'remote.txt' }
    const before = localViews()
    for (const [operation, body] of [
      ['list', root],
      ['search', { ...root, query: 'remote' }],
      ['download', file],
      ['downloadCancel', { ...file, transferId: '11111111-1111-4111-8111-111111111111' }],
      ['openPreview', { ...file, rowKind: 'file' }],
      ['waitForAuthorizationChange', { ...root, authorization: sha256Hex('unissued') }],
    ] as const) {
      const result = await web.feature({ feature: 'files', endpoint: `files.remote.${operation}`, sessionId: liveId, body })
      expect(result, operation).toMatchObject({ ok: false, error: { code: 'capability-condition-unavailable' } })
    }
    expect(localViews()).toBe(before)
    for (const purpose of ['list', 'search', 'download', 'preview'] as const) {
      const result = await composition.remote.filesAuthorization.authorize({
        ...root, origin: auth.origin, purpose, budget: auth.budget,
      })
      expect(result, purpose).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
      const bridged = await composition.filesRemoteBridge?.authorization.authorize({
        ...root, sessionId: liveId, origin: auth.origin, purpose,
      }, auth.budget)
      expect(bridged, purpose).toMatchObject({ ok: false, error: { code: 'binding-changed' } })
    }
    expect(handlesOpened()).toBe(0)
    await composition.dispose()
  })

  it('binds trusted confirmation to the initiating contribution and persists only workspace-scoped grants', async () => {
    const { composition, auth, bind, liveId } = await remoteFixture()
    const grants = async (origin = auth.origin) => must(await auth.facade.readRemoteGrants!(origin, auth.budget))
    let foreignCalls = 0
    const other = composition.host('web', {
      kernelTrusted: true, interactionProvider: () => 'foreign' as never,
      confirmFeaturePlan: async () => { foreignCalls++; return ok('confirmed' as const) },
    })
    const unavailable = composition.host('web', { kernelTrusted: true })
    expect((await unavailable.feature(bind)).ok).toBe(false)
    const closing = composition.host('web', {
      kernelTrusted: true,
      async confirmFeaturePlan() { await closing.dispose(); return ok('confirmed' as const) },
    })
    expect((await closing.feature(bind)).ok).toBe(false)
    expect(await grants()).toEqual([])
    const abandoned = Promise.withResolvers<HostPlanConfirmationRequest>()
    const closed = composition.host('web', {
      kernelTrusted: true, interactionProvider: () => 'trusted-interaction' as never,
      async presentRemoteBinding(request) { abandoned.resolve(request) },
    })
    const cancelled = closed.feature(bind)
    const stale = await abandoned.promise
    await closed.dispose()
    expect((await cancelled).ok).toBe(false)
    expect((await other.protectedRequest({ op: 'remote.bind.confirm', sessionId: liveId, body: { planId: stale.planId } })).ok).toBe(false)
    expect(await grants()).toEqual([])
    const pending = Promise.withResolvers<HostPlanConfirmationRequest>()
    const initiator = composition.host('web', {
      kernelTrusted: true, interactionProvider: () => 'trusted-interaction' as never,
      async presentRemoteBinding(plan) { pending.resolve(plan) },
    })
    const result = initiator.feature(bind)
    const plan = await pending.promise
    expect(plan.consequences.join(' ')).toContain('across sessions until revoked or invalidated')
    expect(plan.details).toMatchObject({ workspace: auth.key, actions: ['read', 'write'] })
    const confirm = { op: 'remote.bind.confirm', sessionId: liveId, body: { planId: plan.planId, planDigest: plan.planDigest, confirmed: true } }
    expect((await other.protectedRequest(confirm)).ok).toBe(false)
    expect((await other.protectedRequest({ op: 'remote.bind.cancel', sessionId: liveId, body: { planId: plan.planId } })).ok).toBe(false)
    expect(await grants()).toEqual([])
    must(await initiator.protectedRequest(confirm))
    must(await result)
    expect((await initiator.protectedRequest(confirm)).ok).toBe(false)
    expect(foreignCalls).toBe(0)
    const peer = { ...auth.origin, session: asId('same-workspace'), epoch: asId('peer-epoch') }
    const distinct = { ...peer, session: asId('another-workspace'), key: { ...auth.key, primarySpelling: auth.key.primarySpelling + '-other' } }
    must(await auth.facade.bindOrigin(peer, auth.budget))
    must(await auth.facade.bindOrigin(distinct, auth.budget))
    expect(await grants(peer)).toMatchObject([{ state: 'registered' }])
    expect(await grants(distinct)).toEqual([])
    must(await initiator.feature({ ...bind, endpoint: 'remote.revoke', body: { environmentId: 'env-a', rootId: 'root-a' } }))
    expect(await grants(peer)).toMatchObject([{ state: 'revoked' }])
    await composition.dispose()
  }, 45_000)

  it('ACC-REMOTE-022 keeps removed and replaced connections withheld across recreation until fresh workspace consent', async () => {
    const { composition, HOST_KEY, bind, handlesOpened } = await remoteFixture()
    const web = composition.host('web', { kernelTrusted: true, confirmFeaturePlan: async () => ok('confirmed' as const) })
    const connection = {
      connectionId: 'conn-1', environmentId: 'env-a', host: 'host-a.example', port: 22, user: 'alice',
      platform: 'linux', hostKeyFingerprint: HOST_KEY, credentialRef: 'cred-canary-ref',
    }
    const manage = (op: string, request: unknown) => web.protectedRequest({ op: 'remote.manage', body: { op, request } })
    const state = async () => must(await web.feature({ feature: 'remote', endpoint: 'remote.list', sessionId: bind.sessionId })).value
    must(await web.feature(bind))
    must(await manage('connection.save', { connection }))
    expect(await state()).toMatchObject([{ state: 'registered' }])
    const before = handlesOpened()
    must(await manage('connection.remove', { environmentId: 'env-a' }))
    expect(await state()).toMatchObject([{ state: 'withheld' }])
    must(await manage('connection.save', { connection }))
    expect(await state()).toMatchObject([{ state: 'withheld' }])
    const denied = await web.feature({ feature: 'remote', endpoint: 'remote.copy', sessionId: bind.sessionId, body: {
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'remote.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'forbidden.txt' },
    } })
    expect(must(denied).value).toMatchObject({ status: 'denied', code: 'endpoint-withheld' })
    expect(handlesOpened()).toBe(before)
    must(await web.feature(bind))
    expect(await state()).toMatchObject([{ state: 'registered' }])
    must(await manage('connection.save', { connection: { ...connection, credentialRef: 'different-ref' } }))
    must(await manage('connection.save', { connection }))
    expect(await state()).toMatchObject([{ state: 'withheld' }])
    await composition.dispose()
  }, 45_000)

  it('ACC-REMOTE-019 excludes transport secrets from model tool messages, Host panel projections and failure logs', async () => {
    const { composition, auth, bind, tools, logs, failures, setDiagnostic } = await remoteFixture()
    const web = composition.host('web', { kernelTrusted: true, confirmFeaturePlan: async () => ok('confirmed' as const) })
    must(await web.feature(bind))
    const markers = ['cred-canary-ref', 'private-key-canary', 'socket-ticket-canary', 'raw-ssh-canary']
    setDiagnostic(markers.join(' '))
    const tool = tools.get('remote_copy')!
    const input = {
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'remote.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'out.txt' },
    }
    const result = await tool.execute(input, { origin: auth.origin, budget: auth.budget })
    const model = { tools: [...tools.values()], messages: [{ role: 'tool', content: result }] }
    const panel = await Promise.all(['remote.status', 'remote.list'].map(async endpoint =>
      must(await web.feature({ feature: 'remote', endpoint, sessionId: bind.sessionId })).value))
    expect(panel[1]).toMatchObject([{ environmentId: 'env-a', rootId: 'root-a' }])
    const failure = must(await web.feature({
      feature: 'remote', endpoint: 'remote.invokeTool', sessionId: bind.sessionId, body: { tool: tool.name, input },
    }))
    panel.push(failure.value)
    expect(failure.value).toMatchObject({ status: 'denied', code: 'connection-failed' })
    expect(failures()).toBe(2)
    expect(result).toMatchObject({ ok: true, value: { status: 'denied', code: 'connection-failed' } })
    const event = { tool: 'remote_copy', code: 'connection-failed', message: 'the remote connection failed' }
    expect(logs).toEqual([event, event])
    for (const surface of [model, panel, logs]) {
      const text = JSON.stringify(surface)
      for (const marker of markers) expect(text).not.toContain(marker)
      expect(text).not.toContain('credentialRef')
    }
    await composition.dispose()
  }, 45_000)

  it('mounts the real remote feature over a seeded file store and serves remote Files through the Host route', async () => {
    const { composition, auth, HOST_KEY, liveId, liveEpoch, liveSession, remoteStoreDir, helperPath, setSessions, advanceClock, handlesOpened } = await remoteFixture()
    let confirmOutcome: 'confirmed' | 'rejected' | 'expired' = 'rejected'
    let switchSessionDuringConfirm = false
    let advanceClockDuringConfirm = false
    const web = composition.host('web', {
      kernelTrusted: true,
      confirmFeaturePlan: async plan => {
        if (plan.sessionId !== liveId || !plan.summary.includes('remote-bind') || plan.details?.rootId !== 'root-a') return ok('rejected' as const)
        if (switchSessionDuringConfirm) {
          switchSessionDuringConfirm = false
          setSessions([{ ...liveSession, epoch: asId('switched-session') }])
          return ok('confirmed' as const)
        }
        if (advanceClockDuringConfirm) {
          advanceClockDuringConfirm = false
          advanceClock()
          return ok('confirmed' as const)
        }
        return ok(confirmOutcome)
      },
    })
    const call = async (featureName: 'remote' | 'files', endpoint: string, body?: unknown): Promise<Result<unknown>> => {
      const result = await web.feature({ feature: featureName, endpoint, sessionId: liveId, ...(body === undefined ? {} : { body }) })
      return result.ok ? ok(result.value.value) : result
    }
    const managedScan = await web.protectedRequest({
      op: 'remote.manage',
      body: { op: 'hostKey.scan', request: { host: 'host-a.example', port: 22 } },
    })
    expect(managedScan.ok, managedScan.ok ? '' : managedScan.error.message).toBe(true)
    if (managedScan.ok) expect(managedScan.value).toEqual([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
    const forgedPanelManage = await call('remote', 'remote.manage', {
      op: 'hostKey.scan',
      request: { host: 'host-a.example', port: 22 },
    })
    expect(forgedPanelManage.ok).toBe(false)
    if (!forgedPanelManage.ok) expect(forgedPanelManage.error.code).toBe('unprotected-channel')
    const status = await call('remote', 'remote.status')
    expect(status.ok).toBe(true)
    if (status.ok) expect((status.value as { decision: { mounted: boolean; tools: readonly string[] } }).decision.mounted).toBe(true)
    const rejectedBind = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read'],
    })
    expect(rejectedBind.ok).toBe(false)
    if (!rejectedBind.ok) expect(rejectedBind.error.code).toBe('admission-denied')
    confirmOutcome = 'expired'
    const expiredBind = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read'],
    })
    expect(expiredBind.ok).toBe(false)
    if (!expiredBind.ok) expect(expiredBind.error.code).toBe('admission-changed')
    confirmOutcome = 'confirmed'
    advanceClockDuringConfirm = true
    const deadlineBind = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read'],
    })
    expect(deadlineBind.ok).toBe(false)
    if (!deadlineBind.ok) expect(deadlineBind.error.code).toBe('admission-changed')
    switchSessionDuringConfirm = true
    const switchedBind = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read'],
    })
    expect(switchedBind.ok).toBe(false)
    if (!switchedBind.ok) expect(['session-stale', 'admission-changed']).toContain(switchedBind.error.code)
    expect(must(await auth.facade.readRemoteGrants!(auth.origin, auth.budget))).toEqual([])
    setSessions([liveSession])
    const bound = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root',
      actions: ['read', 'write'],
      optIns: { directoryListing: 'stable-path', filePreview: 'stable-path', fileSearch: 'stable-path', fileDownload: 'stable-path' },
    })
    expect(bound.ok, bound.ok ? '' : bound.error.message).toBe(true)
    const origin = { session: liveId, epoch: liveEpoch, hostRun: auth.origin.hostRun }
    const persisted = must(await auth.facade.readRemoteGrants!(origin, auth.budget))
    expect(persisted).toMatchObject([{ key: auth.key, environmentId: 'env-a', rootId: 'root-a', state: 'registered' }])
    const metadata = JSON.parse(readFileSync(join(remoteStoreDir, 'remote-settings.json'), 'utf8'))
    expect(metadata.grants).toEqual([])
    const listing = await call('files', 'files.remote.list', { environmentId: 'env-a', rootId: 'root-a' })
    expect(listing.ok, listing.ok ? '' : listing.error.message).toBe(true)
    if (listing.ok) {
      const entries = (listing.value as { entries: readonly { name: string; type: string }[] }).entries
      expect(entries.some(entry => entry.name === 'remote.txt' && entry.type === 'file')).toBe(true)
    }
    const downloaded = await call('files', 'files.remote.download', { environmentId: 'env-a', rootId: 'root-a', relativePath: 'remote.txt' })
    expect(downloaded.ok, downloaded.ok ? '' : downloaded.error.message).toBe(true)
    if (downloaded.ok) {
      const bytes = (downloaded.value as { bytes: Uint8Array }).bytes
      expect(new TextDecoder().decode(bytes)).toBe('remote content')
    }
    const opened = await call('files', 'files.remote.openPreview', { environmentId: 'env-a', rootId: 'root-a', relativePath: 'remote.txt' })
    expect(opened.ok, opened.ok ? '' : opened.error.message).toBe(true)
    if (opened.ok) {
      const resource = (opened.value as { resource: string }).resource
      const preview = await call('files', 'files.remote.readPreview', { resource })
      expect(preview.ok, preview.ok ? '' : preview.error.message).toBe(true)
      if (preview.ok) {
        const content = preview.value as { bytes: Uint8Array }
        expect(new TextDecoder().decode(content.bytes)).toBe('remote content')
      }
    }
    must(await call('remote', 'remote.revoke', { environmentId: 'env-a', rootId: 'root-a' }))
    expect(must(await auth.facade.readRemoteGrants!(origin, auth.budget))).toMatchObject([{ state: 'revoked' }])
    writeFileSync(join(remoteStoreDir, 'remote-settings.json'), JSON.stringify({ ...metadata, grants: [must(bound)] }))
    expect((await call('files', 'files.remote.list', { environmentId: 'env-a', rootId: 'root-a' })).ok).toBe(false)
    expect(must(await call('remote', 'remote.list'))).toMatchObject([{ state: 'revoked' }])
    const repeatedBind = await call('remote', 'remote.bind', {
      environmentId: 'env-a', rootId: 'root-a', path: '/srv/root', actions: ['read', 'write'],
    })
    expect(repeatedBind.ok, repeatedBind.ok ? '' : repeatedBind.error.message).toBe(true)
    expect(must(await auth.facade.readRemoteGrants!(origin, auth.budget))).toMatchObject([{ state: 'registered' }])
    if (process.platform === 'win32') {
      writeFileSync(helperPath, 'changed')
      const before = handlesOpened()
      expect((await call('files', 'files.remote.list', { environmentId: 'env-a', rootId: 'root-a' })).ok).toBe(false)
      expect(handlesOpened()).toBe(before)
      expect(await web.protectedRequest({
        op: 'remote.manage',
        body: { op: 'hostKey.scan', request: { host: 'host-a.example', port: 22 } },
      })).toMatchObject({ ok: false, error: { code: 'windows-initiator-unavailable' } })
    }
    await composition.dispose()
  }, 45_000)
})

const registrationCase = process.platform === 'win32'
  ? 'keeps Enhanced grants empty across processes without Windows initiator evidence'
  : 'persists a confirmed Enhanced remote binding across independent Authority processes'
it(registrationCase, async () => {
  const base = authorityFixtureDirectory('owner')
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
  const { plan, options } = await installCli(base, sha256Hex('cli'))
  const version = asU64('1')
  for (const phase of ['register', 'read']) {
    const root = join(base, phase)
    mkdirSync(root, { mode: 0o700 })
    const supervisor = await openLaunchSupervisor({
      root, profile: plan.profile, host: 'cli', inspect: options.inspect,
      entry: fileURLToPath(new URL('../support/remote-binding-child.ts', import.meta.url)),
      args: [base, phase], execArgv: NODE_SOURCE_ARGS,
      desiredEnhancedVersion: () => version,
      confirmRestart: async p => p.mode === 'enhanced' && p.version === version && p.host === 'cli',
      confirm: async () => false,
    })
    try {
      const first = supervisor.start()
      expect(await first.ready).toBe(true)
      const next = await supervisor.activateEnhanced(first.run, version, Date.now() + 60_000)
      expect(await next.ready).toBe(true)
      expect(await next.stop()).toBe(true)
    } finally { await supervisor.close() }
  }
  const digest = (phase: string) => readFileSync(join(base, phase + '.digest'), 'utf8')
  expect(digest('register')).toMatch(/^[a-f0-9]{64}$/u)
  expect(digest('read')).toBe(digest('register'))
}, 60_000)
