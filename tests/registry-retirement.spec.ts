/**
 * G/I retirement contract for the SHIPPED `multi-root-registry` row.
 *
 * The public row is the supervised-only service: with no staged installed
 * authority it must be a stable, fully denying `storage-failed` that NEVER
 * recreates the retired JSON authority — no lease file, no domain open, no
 * IPC, no recovery scheduler, no scope publication — even when a seeded
 * legacy `multi_root_workspace*.json` store sits on valid storage paths and
 * the operator repeatedly calls `refresh()`/`add()`. The same class is what
 * the package's root export re-exports, so both specifiers get the battery.
 *
 * The second block pins the ownership rules of review LC-2: a Registry row
 * pins ITS staged startup at construction (a staged-but-unactivated launch),
 * and a row that sees no ownable startup — one already consumed, bound to a
 * host, retired, or marked `supervisedEntry` — must neither declare the
 * scope admission proof nor dispose the startup it found.
 *
 * @module tests/registry-retirement
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MultiRootRegistry, { DOMAIN_NAME } from '../src/registry.ts'
import * as RootExport from '../src/index.ts'
import MultiRootScopeService from '../src/scope.ts'
import { RootValidationError } from '../src/roots.ts'
import { WorktreeError } from '../src/worktrees/errors.ts'
import { RemoteAdmissionError } from '../src/remote/contract.ts'
import { installedAuthority, stageAuthorityLaunch } from '../src/production/installed-authority.ts'
import { mountCompat } from './support/compat.ts'
import { mountProviderGate } from './support/providers.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  fixture?.dispose()
  fixture = undefined as never
})

/**
 * Mount the production-shaped stack MINUS the registry: the real storage
 * backend, domain facility, scope and both gates. The caller then stages a
 * launch (or not) and mounts the shipped slim row itself.
 */
async function mountBaseStack(storeRoot: string) {
  mkdirSync(storeRoot, { recursive: true })
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: storeRoot })
  const facility = new DomainFacility(ctx, { backend: 'json', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.plugin(MultiRootScopeService, {})
  await mountCompat(ctx)
  await mountProviderGate(ctx)
  return { ctx, scope: ctx.multiRootScope }
}

/**
 * Mount the production-shaped stack minus the historical class, ending with
 * the SHIPPED slim registry row — exactly what an explicit public
 * `multi-root-registry` row does in a composition that was never supervised.
 */
async function mountSlimStack(storeRoot: string, registryConfig: Record<string, unknown> = {}, RegistryClass = MultiRootRegistry, beforeMount?: (stack: { ctx: Context; scope: InstanceType<typeof MultiRootScopeService> }) => void) {
  const { ctx, scope } = await mountBaseStack(storeRoot)
  // The hook runs BEFORE the row's init: spies placed here catch every call
  // a constructor or init would make.
  beforeMount?.({ ctx, scope })
  const registryFiber = await ctx.plugin(RegistryClass, {
    promptsRoot: `${storeRoot}/worktree-prompts`,
    leasePath: `${storeRoot}/${DOMAIN_NAME}.lock`,
    sharedStorageRoot: storeRoot,
    ...registryConfig,
  })
  return { ctx, registryFiber, registry: ctx.multiRootRegistry, scope }
}

/** The seeded pre-retirement store: a real read-write grant on an EXISTING sibling directory plus a remote-grants document. */
function seedLegacyStore(storeRoot: string, primary: string, grantTarget: string) {
  const primaryKey = canonicalPath(primary)
  const grantKey = canonicalPath(grantTarget)
  const document = join(storeRoot, `${DOMAIN_NAME}.json`)
  const remoteDocument = join(storeRoot, 'multi_root_workspace_remote.json')
  const bytes = JSON.stringify({
    unit: { name: DOMAIN_NAME, version: 1 },
    global: null,
    tables: { roots: { [primaryKey]: { roots: [{ id: 'legacy-extra', path: grantKey, readWriteRecordedPath: grantKey, addedAt: '2026-01-01T00:00:00.000Z' }] } } },
  })
  const remoteBytes = JSON.stringify({
    unit: { name: 'multi_root_workspace_remote', version: 1 },
    global: null,
    tables: { grants: {} },
  })
  writeFileSync(document, bytes)
  writeFileSync(remoteDocument, remoteBytes)
  return { document, remoteDocument, bytes, remoteBytes }
}

describe('the retired public registry row', () => {
  it('is the same class from the package root export and the registry entry', () => {
    expect(RootExport.MultiRootRegistry).toBe(MultiRootRegistry)
    expect(RootExport.DOMAIN_NAME).toBe(DOMAIN_NAME)
    expect(RootExport.multiRootDomainSpec).toBeDefined()
  })

  for (const [label, RegistryClass] of [
    ['registry entry', MultiRootRegistry],
    ['package root export', RootExport.MultiRootRegistry],
  ] as const) {
    it(`${label}: seeded legacy domains stay inert through repeated refresh and add`, async () => {
      fixture = createFixtureWorkspace(`registry-retirement-${label === 'registry entry' ? 'entry' : 'root'}`)
      const storeRoot = join(fixture.base, 'store')
      mkdirSync(storeRoot, { recursive: true })
      // The grant targets a REAL, existing sibling directory — the strongest
      // possible inert-seed case.
      const seeded = seedLegacyStore(storeRoot, fixture.workspace, fixture.outside)
      let setAdditionalRoots!: ReturnType<typeof vi.spyOn>
      let setRegistryAuthority!: ReturnType<typeof vi.spyOn>
      const { registry, scope } = await mountSlimStack(storeRoot, {}, RegistryClass, ({ scope }) => {
        setAdditionalRoots = vi.spyOn(scope, 'setAdditionalRoots')
        setRegistryAuthority = vi.spyOn(scope, 'setRegistryAuthority')
      })

      expect(registry.authority).toMatchObject({ kind: 'storage-failed', recovery: 'config' })
      expect(registry.available).toBe(false)
      expect(registry.unavailable).toBeTypeOf('string')
      // Construction and init already ran: the publication ports were not
      // called even once — not just "not during the mutations below".
      expect(setAdditionalRoots).not.toHaveBeenCalled()
      expect(setRegistryAuthority).not.toHaveBeenCalled()

      // Repeated reads and mutations over the seeded store: none may touch
      // it — and the candidate is the seeded grant's real existing directory.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect(await registry.refresh(fixture.workspace)).toEqual([])
        expect(registry.list(fixture.workspace)).toEqual([])
        expect(registry.granted(fixture.workspace)).toEqual([])
        const probe = await registry.probeAdd(fixture.workspace, fixture.outside)
        expect(probe.ok).toBe(false)
        await expect(registry.add(fixture.workspace, { path: fixture.outside }))
          .rejects.toThrowError(RootValidationError)
        await expect(registry.setAccess(fixture.workspace, { kind: 'id', id: 'legacy-extra' }, 'read-only'))
          .rejects.toThrowError(RootValidationError)
        await expect(registry.removeAt(fixture.workspace, { kind: 'id', id: 'legacy-extra' }))
          .rejects.toThrowError(RootValidationError)
        await expect(registry.setAlias(fixture.workspace, { kind: 'id', id: 'legacy-extra' }, 'x'))
          .rejects.toThrowError(RootValidationError)
        await expect(registry.recheck(fixture.workspace)).rejects.toThrowError(RootValidationError)
        await expect(registry.worktreeSidecar(fixture.workspace, { op: 'reset' }))
          .rejects.toThrowError(WorktreeError)
        await expect(registry.remoteList(fixture.workspace)).rejects.toThrowError(RemoteAdmissionError)
      }
      const addRefusal = registry.add(fixture.workspace, { path: fixture.outside })
      await expect(addRefusal).rejects.toMatchObject({
        code: 'storage-unavailable', message: expect.stringContaining('preserve legacy data'),
      })
      await expect(addRefusal).rejects.not.toThrow(/remove|delete|repair/iu)

      // No live remote enumeration or settings-file access without an owned
      // trusted startup: both answers are the static empty/config-derived set.
      await expect(registry.windowsWslDistributions()).resolves.toEqual([])
      expect(registry.remoteWslBridgeDistributions).toEqual([])
      expect(registry.remoteWslRuntimeDistributions).toEqual([])

      // A publication made by ANOTHER owner through the shared scope is not
      // this retired row's grant: `granted`/`grantedFor` must not surface it.
      const outsideKey = canonicalPath(fixture.outside)
      scope.setAdditionalRoots(canonicalPath(fixture.workspace), [{ id: 'foreign', path: outsideKey, recordedPath: outsideKey, access: 'read-write' }])
      expect(registry.granted(fixture.workspace)).toEqual([])
      expect(registry.grantedFor({ workspaceRoot: fixture.workspace, mode: 'workspace-write' })).toEqual([])
      // Clear the spy record of the simulated foreign publication before the
      // "never called" assertions below.
      setAdditionalRoots.mockClear()

      // No lock, no domain touch, no backup artifacts, no IPC sockets: the
      // store directory still holds exactly the two seeded documents, byte
      // for byte.
      expect(readdirSync(storeRoot).sort()).toEqual(['multi_root_workspace.json', 'multi_root_workspace_remote.json'])
      expect(readFileSync(seeded.document, 'utf8')).toBe(seeded.bytes)
      expect(readFileSync(seeded.remoteDocument, 'utf8')).toBe(seeded.remoteBytes)
      expect(existsSync(join(storeRoot, `${DOMAIN_NAME}.lock`))).toBe(false)

      // Nothing was ever published BY THIS ROW: the shared scope's only
      // additional-root entry is the simulated foreign publication above,
      // and the publication ports were never called.
      const snapshot = scope.snapshot({ workspaceRoot: fixture.workspace, mode: 'workspace-write' })
      expect(snapshot.additionalRoots).toEqual([outsideKey])
      expect(setAdditionalRoots).not.toHaveBeenCalled()
      expect(setRegistryAuthority).not.toHaveBeenCalled()
      expect(registry.authority.kind).toBe('storage-failed')
    })
  }

  it('rejects config-invalid rows without ever touching storage', async () => {
    fixture = createFixtureWorkspace('registry-retirement-config')
    const storeRoot = join(fixture.base, 'store')
    const { registry } = await mountSlimStack(storeRoot, { sharedStorageRoot: '' })
    expect(registry.authority.kind).toBe('config-invalid')
    await expect(registry.refresh(fixture.workspace)).resolves.toEqual([])
    await expect(registry.add(fixture.workspace, { path: fixture.workspace })).rejects.toMatchObject({ code: 'config-invalid' })
    expect(readdirSync(storeRoot)).toEqual([])
  })
})

describe('a competing registry row (LC-2)', () => {
  /**
   * A staged-but-unactivated launch: the minimal Launch shape
   * `stageAuthorityLaunch` accepts (it validates nothing at staging time).
   * When the row owns it, `activateInstalledAuthority` then fails honestly
   * at `profileDirectory` because this spec mounts no production identity —
   * which is exactly the state an owned-but-failed startup sits in.
   */
  const launch = (overrides: Record<string, unknown> = {}) => ({
    root: '/nonexistent-fixture-medium',
    endpointDirectory: '/nonexistent-fixture-medium',
    profile: { id: 'p', run: 'r', store: 's', bindingEpoch: 'e' },
    locator: 'fixture',
    install: 'install',
    artifact: 'artifact',
    config: 'config',
    connection: 'connection',
    health: 'health',
    activation: 'epoch',
    hostKind: 'cli',
    budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: 0 },
    ...overrides,
  }) as never

  const registryRowConfig = (storeRoot: string) => ({
    promptsRoot: `${storeRoot}/worktree-prompts`,
    leasePath: `${storeRoot}/${DOMAIN_NAME}.lock`,
    sharedStorageRoot: storeRoot,
  })

  it('owns a staged-not-activated launch: declares admission, consumes it, and disposes only that identity', async () => {
    fixture = createFixtureWorkspace('registry-retirement-owned')
    const storeRoot = join(fixture.base, 'store')
    const { ctx, scope } = await mountBaseStack(storeRoot)
    stageAuthorityLaunch(ctx, launch())
    const startup = installedAuthority(ctx)
    expect(startup).toBeDefined()

    const requireAdmission = vi.spyOn(scope, 'requireAdmission')
    const registryFiber = await ctx.plugin(MultiRootRegistry, registryRowConfig(storeRoot))
    // The row pinned THIS startup: it declared the admission proof and ran
    // the supervised activation (which fails at profileDirectory — no
    // production identity in this stack — leaving consumed, not retired).
    expect(requireAdmission).toHaveBeenCalledTimes(1)
    expect(ctx.multiRootRegistry.authority).toMatchObject({ kind: 'storage-failed' })
    expect(startup!.consumed).toBe(true)
    expect(startup!.retired).not.toBe(true)

    await registryFiber.dispose()
    // Disposal retired the startup this row owned — and only that one.
    expect(startup!.retired).toBe(true)
    expect(installedAuthority(ctx)).toBe(startup)
  })

  for (const [label, prepare] of [
    ['an already-consumed startup', (startup: NonNullable<ReturnType<typeof installedAuthority>>) => { startup.consumed = true }],
    ['a startup already bound to a host', (startup: NonNullable<ReturnType<typeof installedAuthority>>) => { startup.host = {} as never; startup.consumed = true }],
    ['a retired startup', (startup: NonNullable<ReturnType<typeof installedAuthority>>) => { startup.retired = true }],
  ] as const) {
    it(`leaves ${label} untouched: no admission declaration, no activation, no disposal`, async () => {
      fixture = createFixtureWorkspace('registry-retirement-competing')
      const storeRoot = join(fixture.base, 'store')
      const { ctx, scope } = await mountBaseStack(storeRoot)
      stageAuthorityLaunch(ctx, launch())
      const startup = installedAuthority(ctx)
      prepare(startup!)

      const requireAdmission = vi.spyOn(scope, 'requireAdmission')
      const registryFiber = await ctx.plugin(MultiRootRegistry, registryRowConfig(storeRoot))
      // The competing row owns nothing: it neither rewrote the scope's
      // protection nor attempted activation, and it reports the supervised-
      // startup refusal instead of reusing someone else's startup.
      expect(requireAdmission).not.toHaveBeenCalled()
      expect(ctx.multiRootRegistry.authority).toMatchObject({
        kind: 'storage-failed',
        reason: 'managed installation requires supervised startup',
      })
      await registryFiber.dispose()
      // Disposal left the other owner's startup exactly as it found it:
      // still selected, and retired only when it already was.
      expect(installedAuthority(ctx)).toBe(startup)
      expect(startup!.retired === true).toBe(label === 'a retired startup')
    })
  }

  it('leaves a supervisedEntry launch untouched (the managed runtime owns it, never this row)', async () => {
    fixture = createFixtureWorkspace('registry-retirement-supervised')
    const storeRoot = join(fixture.base, 'store')
    const { ctx, scope } = await mountBaseStack(storeRoot)
    stageAuthorityLaunch(ctx, launch({ supervisedEntry: true }))
    const startup = installedAuthority(ctx)

    const requireAdmission = vi.spyOn(scope, 'requireAdmission')
    const registryFiber = await ctx.plugin(MultiRootRegistry, registryRowConfig(storeRoot))
    expect(requireAdmission).not.toHaveBeenCalled()
    expect(ctx.multiRootRegistry.authority).toMatchObject({ kind: 'storage-failed' })
    await registryFiber.dispose()
    expect(installedAuthority(ctx)).toBe(startup)
    expect(startup!.consumed).toBe(false)
    expect(startup!.retired).not.toBe(true)
  })

  it('leaves another context\'s staged startup untouched', async () => {
    fixture = createFixtureWorkspace('registry-retirement-foreign')
    const storeRoot = join(fixture.base, 'store')
    const { ctx, scope } = await mountBaseStack(storeRoot)
    // A startup staged on a DIFFERENT root context is not this row's.
    const other = new Context()
    stageAuthorityLaunch(other, launch())
    expect(installedAuthority(ctx)).toBeUndefined()
    expect(installedAuthority(other)).toBeDefined()

    const requireAdmission = vi.spyOn(scope, 'requireAdmission')
    const registryFiber = await ctx.plugin(MultiRootRegistry, registryRowConfig(storeRoot))
    expect(requireAdmission).not.toHaveBeenCalled()
    expect(ctx.multiRootRegistry.authority).toMatchObject({
      kind: 'storage-failed',
      reason: 'managed installation requires supervised startup',
    })
    await registryFiber.dispose()
    expect(installedAuthority(other)!.retired).not.toBe(true)
    await other.fiber.dispose()
  })
})
