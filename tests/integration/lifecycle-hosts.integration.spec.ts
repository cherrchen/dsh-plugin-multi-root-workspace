import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Id, Invocation, Protection, Result, Stamp } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createStoreId, type ClassifiedRoot, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  createLifecycleStatusView,
  createRootsView,
  parseLifecycleStatusView,
  parseRevealView,
  parseRootsView,
  type RevealView,
  type RootsView,
} from '@dsh-plugin-multi-root-workspace/application/views'
import { symbols, type Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { loadRuntimeModule } from '../../scripts/lib/dsh-runtime.mjs'
import { installToolExecutor, executeTool, listToolDefinitions } from '../support/tool-executor.ts'
import { createManagedHost, mountManagedDispatch, type DispatchPort, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createEnforcement, type ExecutionEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { createEnhancedProviders } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createCapabilityResolver,
  deriveCompositionState,
  validateProviderPair,
  validateRunStamp,
  type CapabilityCatalog,
  type CapabilityDefinition,
  type CapabilityEvidenceRecord,
} from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import { parseWorkspaceCommand } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { createInitialSettings, parseSettingsView } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import {
  asId,
  asOpaque,
  asU64,
  memoryOrigin,
} from '../support/application-memory.ts'
import {
  mountDshNativeWorld,
  startLifecycleAuthority,
  type DshNativeWorld,
  type LifecycleAuthorityHost,
} from '../support/lifecycle-fixtures.ts'
import { createTestAuthority, directScope, targetsForPaths, testScope } from '../support/execution-fixtures.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'

const hosts: LifecycleAuthorityHost[] = []
const worlds: DshNativeWorld[] = []
const managedHosts: ManagedHost[] = []
const cleanups: Array<() => void> = []
const providerVersion = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')
let base: string
let primary: string
let extra: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-lh-')))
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
  const created = createStoreId('store-lh-' + randomUUID().slice(0, 8))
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

async function setup(options: { restart?: Fixture; withProcess?: boolean; capabilityCatalog?: CapabilityCatalog; capabilityContext?: Id; capabilityBaseline?: Record<string, string>; approvedCapabilities?: string[] } = {}): Promise<Fixture> {
  const auth = await startLifecycleAuthority({
    root: join(base, 'authority'),
    endpointDirectory: join(base, 'endpoints'),
    primaryRoot: primary,
    platform: platform(),
    store: options.restart?.auth.profile.store ?? shortStore(),
    ...(options.restart === undefined ? {} : { profileId: options.restart.auth.profile.id }),
    fakePhysicalPaths: [primary, extra],
  })
  hosts.push(auth)
  must(await auth.bindOrigin())
  must(await auth.register())
  if (!options.restart) must(await auth.addRoot(extra, 'read-write'))
  const view = must(await auth.list())
  const member = view.rows[0]?.id ?? options.restart?.member
  if (!member) throw new Error('missing fixture member')
  const world = await mountDshNativeWorld(primary, { withProcess: options.withProcess === true })
  worlds.push(world)
  const artifact = sha256Hex('artifact:' + member)
  const install = sha256Hex('install:' + member)
  const scope = testScope({
    key: auth.key,
    primary,
    roots: view.rows.map(row => ({ id: row.id, path: extra, access: row.access })),
    mode: 'native',
    platform: platform(),
  })
  const protection: Protection[] = [{
    origin: { session: asId(String(world.session.id)), epoch: asId(randomUUID()), hostRun: auth.profile.run },
    key: auth.key,
    restriction: sha256Hex('restriction'),
    version: null,
    state: 'effective',
  }]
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
    protection,
    ...(options.capabilityCatalog === undefined ? {} : { capabilityCatalog: options.capabilityCatalog }),
    ...(options.capabilityBaseline === undefined ? {} : { capabilityBaseline: options.capabilityBaseline }),
    ...(options.approvedCapabilities === undefined ? {} : { approvedCapabilities: options.approvedCapabilities }),
    ...(options.capabilityContext === undefined ? {} : { capabilityContext: options.capabilityContext }),
  }))
  managedHosts.push(managed)
  return { auth, member, world, managed, artifact, install }
}

async function rootView(auth: LifecycleAuthorityHost, member: string, mode: 'native' | 'enhanced', primaryRoot?: string): Promise<Result<RootsView>> {
  const list = await auth.facade.list(auth.origin, auth.budget)
  if (!list.ok) return list
  const rows: ClassifiedRoot[] = list.value.rows.map((row, index) => ({
    key: auth.key,
    rootRef: asId(row.id),
    id: asId(row.id),
    access: row.access,
    recordedPath: extra,
    canonical: extra,
    state: row.state,
    ...(row.reason === undefined ? {} : { reason: row.reason }),
    denyBoundary: extra,
    addedAt: '2026-01-01T00:00:00.000Z',
    skillsEnabled: false,
    position: index,
  }))
  const active = list.value.rows.filter(row => row.id === member && row.state === 'available')
  const scope = testScope({
    key: auth.key,
    primary,
    roots: active.map(row => ({ id: member, path: extra, access: row.access })),
    mode,
    platform: platform(),
  })
  return ok(createRootsView({
    key: auth.key,
    version: list.value.version,
    primaryRoot: primaryRoot ?? primary,
    sessionMode: 'workspace-write',
    mode,
    scope,
    rows,
    limit: 16,
    count: rows.length,
  }))
}

function stampOf(binding: ManagedHost['binding'], overrides: Partial<Stamp> = {}): Stamp {
  return {
    hostRun: binding.hostRun,
    composition: binding.compositionHash,
    compositionEpoch: binding.compositionEpoch,
    capabilityEpoch: binding.capabilityEpoch,
    registration: asU64('1'),
    gen: asU64('1'),
    rev: asU64('0'),
    incarnations: [],
    ...overrides,
  }
}

function dispatchCatalog() {
  const ctx = asId('00000000-0000-4000-8000-0000000000c1')
  const evidenceId = asId('00000000-0000-4000-8000-0000000000e1')
  const definitions: CapabilityDefinition[] = [{
    id: 'composition.guard' as never,
    guarantee: 'complete composition',
    owner: 'architecture',
    kind: 'mandatory',
    platforms: ['darwin', 'linux', 'win32'],
    nativeProof: true,
  }]
  const evidence: CapabilityEvidenceRecord[] = [{
    id: evidenceId,
    report: sha256Hex('report'),
    revision: 'r1',
    contexts: [ctx],
    caps: ['composition.guard' as never],
    scope: 'portable',
    cases: [asId('00000000-0000-4000-8000-0000000000e2')],
    negative: [asId('00000000-0000-4000-8000-0000000000e3')],
    result: 'pass',
  }]
  const capabilityCatalog: CapabilityCatalog = {
    schema: 1,
    contexts: [ctx],
    definitions,
    evidence,
    rules: [{
      id: asId('00000000-0000-4000-8000-0000000000f1'),
      contexts: [ctx],
      cap: 'composition.guard' as never,
      verdict: {
        status: 'CONDITIONAL',
        evidence: [evidenceId],
        when: { fact: 'dispatch.known', equals: true },
        otherwise: 'dispatch identity was not established',
      },
    }],
  }
  return { capabilityCatalog, context: ctx }
}

describe('S6-4 real Host surfaces and capability gates', () => {
  it('probes Desktop native capabilities independently and refuses unverified external paths', async () => {
    const f = await setup()
    const sessionId = asId(String(f.world.session.id))
    const sessions = () => [{ id: sessionId, epoch: asId('epoch'), header: { cwd: f.world.session.header.cwd }, live: true }]
    let actions = 0
    const desktop = f.managed.host('desktop', {
      sessions, kernelTrusted: true, windowId: 'presentation-only',
      chooseDirectory: async () => ok({ path: extra, reference: asOpaque('candidate') }),
      nativeProbes: { openInApp: () => true, nativeSave: () => { throw new Error('missing') } },
      action: async () => { actions++; return ok({}) },
    })
    expect(desktop.desktopCapabilities).toEqual({
      chooseDirectory: 'available', reveal: 'NOT_RUN', openInApp: 'available', nativeSave: 'NOT_RUN', window: 'NOT_RUN',
    })
    for (const endpoint of ['open-in-app', 'native-save']) {
      expect((await desktop.request({ endpoint, sessionId, body: { path: extra, windowId: 'forged' } })).ok).toBe(false)
    }
    expect(actions).toBe(0)
    const second = f.managed.host('desktop', {
      sessions, kernelTrusted: true, reveal: async () => ok({ kind: 'reveal', path: extra, opened: true }),
      nativeProbes: { nativeSave: () => true, window: () => true },
    })
    expect(second.desktopCapabilities).toEqual({
      chooseDirectory: 'NOT_RUN', reveal: 'available', openInApp: 'NOT_RUN', nativeSave: 'available', window: 'available',
    })
    expect(await desktop.request({ endpoint: 'list', sessionId, windowId: 'forged' }))
      .toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
    expect(await desktop.feature({ feature: 'files', endpoint: 'files.list', sessionId, windowId: 'forged' }))
      .toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
    const web = f.managed.host('web', {
      sessions, kernelTrusted: true,
      action: async () => { actions++; return ok({}) },
    })
    expect(web.desktopCapabilities).toBeUndefined()
    expect(await web.request({ endpoint: 'native-save', sessionId }))
      .toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
    expect(actions).toBe(0)
    await web.dispose()
    await desktop.dispose()
    expect(desktop.available).toBe(false)
    expect(Object.values(desktop.desktopCapabilities!).every(value => value === 'NOT_RUN')).toBe(true)
    await second.dispose()
  })

  it('correlates Web Desktop and TUI state with live Session identity and effective protection', async () => {
    const f = await setup()
    const liveId = asId(String(f.world.session.id))
    const liveEpoch = asId(randomUUID())
    const liveSession = {
      id: liveId,
      epoch: liveEpoch,
      header: { cwd: f.world.session.header.cwd },
      live: true,
    }
    let sessions = [liveSession]
    const initial = await rootView(f.auth, f.member, 'native')
    expect(initial.ok).toBe(true)
    const baseView = must(initial)
    const bridge = (hostId: string) => ({
      sessions: () => sessions,
      kernelTrusted: true,
      rootsView: async (context: { primaryRoot: string }) => await rootView(f.auth, f.member, 'native', context.primaryRoot),
      reveal: async () => ok({ kind: 'reveal' as const, path: extra, opened: true }),
      chooseDirectory: async () => ok({ path: extra, reference: asOpaque('candidate:' + hostId) }),
      interactionProvider: () => asOpaque('trusted-interaction'),
      settingsState: () => createInitialSettings({ desiredMode: 'native', effectiveMode: 'native' }),
    })
    const web = f.managed.host('web', bridge('web'))
    const desktop = f.managed.host('desktop', { ...bridge('desktop'), windowId: 'window-1' })
    const tui = f.managed.host('tui', { ...bridge('tui'), execute: async () => ok(['root-listed']) })
    expect(web.handles).toContain('list')
    expect(desktop.handles).toContain('choose-directory')
    expect(web.handles).not.toContain('choose-directory')
    expect(tui.handles).toContain('status')

    const results = await Promise.all([web, desktop, tui].map(host => host.request({ endpoint: 'list', sessionId: liveId })))
    for (const result of results) {
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      const parsed = parseRootsView(result.value.value)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) {
        expect(parsed.value.primaryRoot).toBe(liveSession.header.cwd)
        expect(parsed.value.rows).toHaveLength(1)
        expect(parsed.value.rows[0]?.ordinal).toBe(1)
        expect(parsed.value.rows[0]?.state).toBe('available')
        expect(parsed.value.writableRoots).toContain(extra)
        const view = parsed.value
        for (const patch of [
          { key: null }, { version: null }, { version: { ...view.version, extra: true } },
          { version: { ...view.version, rev: 0 } }, { version: { ...view.version, incarnations: [null] } },
          { primaryRoot: 'relative' }, { authority: null }, { writableRoots: [1] }, { deniedRoots: [1] },
          { limit: 0 }, { count: -1 }, { rows: [null] }, { unrecognized: true },
        ]) expect(parseRootsView({ ...view, ...patch })).toMatchObject({ error: { code: 'invalid-arguments' } })
        const row = view.rows[0]!
        for (const patch of [
          { extra: true }, { id: 1 }, { state: 'withheld', reason: undefined }, { reason: false },
          { state: 'unknown' }, { ordinal: 0 }, { path: 'relative' }, { skillsEnabled: 1 },
        ]) expect(parseRootsView({ ...view, rows: [{ ...row, ...patch }] })).toMatchObject({ error: { code: 'invalid-arguments' } })
        expect(parseRootsView({ ...view, rows: [{ ...row, state: 'withheld', reason: 'identity-unverified' }] }).ok).toBe(true)
      }
    }
    const statuses = await Promise.all([web, desktop, tui].map(host => host.status(liveId)))
    for (const status of statuses) {
      expect(status.ok).toBe(true)
      if (!status.ok) continue
      const parsed = parseLifecycleStatusView(status.value)
      expect(parsed.ok).toBe(true)
      expect(status.value.health).toBe('ready')
      expect(status.value.ready).toBe(true)
      expect(status.value.protection[0]).toMatchObject({ state: 'effective' })
      expect(status.value.providers.fs.implementation).toBe('native')
      expect(status.value.desired.mode).toBe('native')
      expect(status.value.effective).toBe('native')
      expect(baseView.primaryRoot).toBe(primary)
    }
    expect(statuses[0].ok && statuses[1].ok && statuses[2].ok).toBe(true)
    if (statuses[0].ok && statuses[1].ok && statuses[2].ok) {
      expect(statuses[0].value).toEqual(statuses[1].value)
      expect(statuses[1].value).toEqual(statuses[2].value)
    }

    const settingsViews = await Promise.all([web, desktop, tui].map(host => host.settings(liveId)))
    for (const settings of settingsViews) {
      expect(settings.ok).toBe(true)
      if (!settings.ok) continue
      const parsed = parseSettingsView(settings.value)
      expect(parsed.ok).toBe(true)
      expect(settings.value.desiredMode).toBe('native')
      expect(settings.value.fields.find(field => field.key === 'mode')).toMatchObject({ value: 'native', editable: true, requiresRestart: true })
      expect(settings.value.fields.find(field => field.key === 'effectiveMode')).toMatchObject({ value: 'native', editable: false })
    }

    const reveal = await desktop.request({ endpoint: 'reveal', sessionId: liveId, body: { member: f.member } })
    expect(reveal.ok).toBe(true)
    if (reveal.ok) expect(parseRevealView(reveal.value.value).ok).toBe(true)
    const revealAsRoots = reveal.ok ? parseRootsView(reveal.value.value) : undefined
    expect(revealAsRoots?.ok).toBe(false)

    const forged = await web.request({ endpoint: 'list', sessionId: liveId, primaryRoot: '/elsewhere' })
    expect(forged.ok).toBe(false)
    if (!forged.ok) expect(forged.error.code).toBe('invalid-arguments')
    const noSession = await web.request({ endpoint: 'list', sessionId: asId('missing-session') })
    expect(noSession.ok).toBe(false)
    if (!noSession.ok) expect(noSession.error.code).toBe('invalid-session')
    const modelConfirm = parseWorkspaceCommand({ name: '/workspace-folders', subcommand: 'confirm', args: ['plan-1'], confirm: true })
    expect(modelConfirm.ok).toBe(false)
    if (!modelConfirm.ok) expect(modelConfirm.error.code).toBe('confirmation-required')

    const directory = await desktop.request({ endpoint: 'choose-directory', sessionId: liveId })
    expect(directory.ok).toBe(true)
    if (directory.ok) {
      expect(directory.value.value).toMatchObject({ path: extra })
      expect(typeof (directory.value.value as { reference?: unknown }).reference).toBe('string')
    }
    const webDirectory = await web.request({ endpoint: 'choose-directory', sessionId: liveId })
    expect(webDirectory.ok).toBe(false)

    const command = await (tui as typeof tui & { execute(raw: unknown): Promise<Result<{ output: string }>> })
      .execute({ sessionId: liveId, name: '/workspace-folders', subcommand: 'list', args: [] })
    expect(command.ok).toBe(true)
    if (command.ok) expect(command.value.output).toContain('root-listed')

    // A delayed response loses its Session binding when the live epoch changes.
    const gate = Promise.withResolvers<void>()
    let release: () => void = () => undefined
    const delayed = f.managed.host('web', {
      sessions: () => sessions,
      kernelTrusted: true,
      rootsView: async () => {
        gate.resolve()
        await new Promise<void>(resolve => { release = resolve })
        return ok(baseView)
      },
    })
    const pending = delayed.request({ endpoint: 'list', sessionId: liveId })
    await gate.promise
    sessions = [{ ...liveSession, epoch: asId(randomUUID()) }]
    release()
    const late = await pending
    expect(late.ok).toBe(false)
    if (!late.ok) expect(late.error.code).toBe('session-stale')
    expect(await (tui as unknown as { dispose(): Promise<void> }).dispose()).toBeUndefined()
    expect((desktop as unknown as { isDisposed(): boolean }).isDisposed()).toBe(false)
    await web.dispose()
    expect((desktop as unknown as { isDisposed(): boolean }).isDisposed()).toBe(false)

    // A non-DSH kernel receives no surfaces.
    expect(f.managed.host('tui').available).toBe(false)
    const untrusted = f.managed.host('tui', { sessions: () => sessions, kernelTrusted: false })
    expect(untrusted.available).toBe(false)
    expect(untrusted.handles).toEqual([])
    const untrustedRequest = await untrusted.request({ endpoint: 'list', sessionId: liveId })
    expect(untrustedRequest.ok).toBe(false)
    if (!untrustedRequest.ok) expect(untrustedRequest.error.code).toBe('kernel-untrusted')
  }, 30_000)

  it('denies mixed providers before file process PTY and PTC effects and reports invalid composition', async () => {
    const f = await setup({ withProcess: true })
    expect(f.managed.currentState().health).toBe('ready')
    const dummyEnforcement: ExecutionEnforcement = createEnforcement({
      authority: createTestAuthority().authority,
      resolveScope: () => ok(directScope({ primary })),
    })
    const enhanced = createEnhancedProviders({
      file: { enforcement: dummyEnforcement, resolveInvocation: () => fail('invalid-ref', 'not called') },
      sandbox: { base: argv => ({ argv }) },
      boot: {},
      activation: asId(randomUUID()),
      generation: asU64('9'),
      artifact: f.artifact,
    })
    expect(enhanced.ok).toBe(true)
    if (!enhanced.ok) return
    const mixed = enhanced.value
    const changed = f.managed.applyChange({ providers: { fs: mixed.fs, sandbox: f.world.sandbox } })
    expect(changed.ok).toBe(true)
    const state = f.managed.currentState()
    expect(state.health).toBe('invalid-composition')
    expect(state.ready).toBe(false)
    expect(state.effective).toBeNull()
    expect(state.refusal?.code).toBe('provider-brand-mismatch')
    expect(state.providers.fs).toMatchObject({ implementation: 'enhanced', branded: true })
    expect(state.providers.sandbox).toMatchObject({ implementation: 'native', branded: false })
    expect(state.protection.every(row => row.state !== 'effective')).toBe(true)
    expect(f.managed.lifecycleView().health).toBe('invalid-composition')
    expect(f.managed.lifecycleView().ready).toBe(false)

    const fileEffect = join(extra, 'sg03-file.txt')
    const processMarker = join(extra, 'sg03-process.txt')
    let bodyCalls = 0
    const invocation: Invocation = { ...f.auth.invocation([{ member: f.member, components: [] }]), kind: 'write' }
    const attempt = await f.managed.runManaged(invocation, f.auth.budget, async () => {
      bodyCalls += 1
      writeFileSync(fileEffect, 'effect')
      spawnSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(processMarker)}, 'child')`], { timeout: 5_000 })
      return ok('never')
    })
    expect(attempt.ok).toBe(false)
    if (!attempt.ok) expect(attempt.error.code).toBe('provider-brand-mismatch')
    expect(bodyCalls).toBe(0)
    expect(existsSync(fileEffect)).toBe(false)
    expect(existsSync(processMarker)).toBe(false)
    if (readInstalledVersion('@deepseek-ai/dsh-subprocess-local') !== undefined) expect(f.world.subprocess).toBeDefined()
    if (readInstalledVersion('@deepseek-ai/dsh-ptc-runtime-node') !== undefined) expect(f.world.ptcRuntime).toBeDefined()
    const precheck = f.managed.precheck()
    expect(precheck.ok).toBe(false)
    if (!precheck.ok) expect(precheck.error.code).toBe('provider-brand-mismatch')

    const runtime = f.world.ptcRuntime
    const fence = f.managed.createProcessFence({
      sandbox: f.world.sandbox as never,
      resolvePolicy: () => ({ mode: 'workspace-write', workspaceRoot: primary }),
      resolveInvocation: () => ok({ ...invocation, kind: 'pty', tool: 'terminal_open' }),
      resolveSession: id => id === f.world.session.id ? f.world.session : undefined,
      resolvePtcInvocation: () => ok({ ...invocation, kind: 'ptc', tool: 'run_code' }),
      ...(runtime === undefined ? {} : {
        ptcHost: {
          runtime, supportsPrivateOwnerIsolation: false,
          run: async spec => await runtime.run(spec),
          release: async () => undefined,
        },
      }),
    })
    const marker = f.world.session.id
    const terminal = {
      argv: [process.execPath, '-e', 'process.exit(0)'],
      cwd: primary, env: { DSH_SESSION_ID: marker, DSH_PTY_SESSION_ID: marker },
    }
    await expect(fence.spawnTerminalWithFence(spec => {
      bodyCalls += 1
      return f.world.subprocess!.spawnTerminal(spec)
    }, terminal)).rejects.toMatchObject({ code: 'provider-brand-mismatch' })
    if (runtime !== undefined) {
      expect(await fence.ptc.run({ program: '1 + 1', cwd: primary })).toMatchObject({
        ok: false, error: { code: 'provider-brand-mismatch' },
      })
    }
    expect(bodyCalls).toBe(0)

    const beforeRev = must(await f.auth.list()).version.rev
    expect(f.managed.gateCall().ok).toBe(false)
    expect(must(await f.auth.list()).version.rev).toBe(beforeRev)

    const implicit = f.managed.coldRecover({
      health: 'invalid-composition',
      explicit: false,
      healthyAssembly: true,
      freshPair: true,
      oldReferencesClosed: true,
    })
    expect(implicit.ok).toBe(false)
    const incomplete = f.managed.coldRecover({
      health: 'invalid-composition',
      explicit: true,
      healthyAssembly: true,
      freshPair: false,
      oldReferencesClosed: true,
    })
    expect(incomplete.ok).toBe(false)
    const oldStamp = stampOf(f.managed.binding)
    expect(f.managed.coldRecover({
      health: 'invalid-composition', explicit: true, healthyAssembly: true, freshPair: true, oldReferencesClosed: true,
    }).ok).toBe(false)
    const hotRepair = f.managed.applyChange({
      providers: { fs: f.world.fs, sandbox: f.world.sandbox },
      guardIntact: true,
      activationState: 'active',
    })
    expect(hotRepair.ok).toBe(false)
    expect(f.managed.currentState().ready).toBe(false)
    await f.managed.dispose()
    await f.world.dispose()
    await f.auth.dispose()
    const fresh = await setup({ restart: f })
    expect(fresh.auth.profile.run).not.toBe(f.auth.profile.run)
    expect(fresh.member).toBe(f.member)
    const recovery = fresh.managed.coldRecover({
      health: 'invalid-composition',
      explicit: true,
      healthyAssembly: fresh.managed.currentState().ready,
      freshPair: fresh.world.fs !== f.world.fs && fresh.world.sandbox !== f.world.sandbox,
      oldReferencesClosed: !f.managed.precheck().ok,
    })
    expect(recovery.ok).toBe(true)
    expect(fresh.managed.currentState().ready).toBe(true)
    const stale = validateRunStamp(oldStamp, fresh.managed.binding)
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('session-stale')

    const recoveredFile = join(extra, 'recovered-file.txt')
    const recoveredChild = join(extra, 'recovered-child.txt')
    const nextInvocation: Invocation = { ...fresh.auth.invocation([{ member: fresh.member, components: [] }]), kind: 'write' }
    expect(await fresh.managed.runManaged(nextInvocation, fresh.auth.budget, async () => ok('premature')))
      .toMatchObject({ ok: false, error: { code: 'restore-required' } })
    must(await fresh.auth.restore({ kind: 'restore', members: [{ member: asId(fresh.member), access: 'read-write' }] }))
    const recovered = await fresh.managed.runManaged({ ...nextInvocation, call: asId(randomUUID()) }, fresh.auth.budget, async () => {
      writeFileSync(recoveredFile, 'recovered')
      spawnSync(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(recoveredChild)}, 'child')`], { timeout: 5_000 })
      return ok('recovered')
    })
    expect(recovered).toEqual(ok('recovered'))
    expect(readFileSync(recoveredFile, 'utf8')).toBe('recovered')
    expect(readFileSync(recoveredChild, 'utf8')).toBe('child')
  }, 30_000)

  it('rejects stale projections after revocation and restores access only through a healthy explicit cold start', async () => {
    const f = await setup()
    const liveId = asId(String(f.world.session.id))
    const liveEpoch = asId(randomUUID())
    const sessions = [{
      id: liveId,
      epoch: liveEpoch,
      header: { cwd: f.world.session.header.cwd },
      live: true,
    }]
    const web = f.managed.host('web', {
      sessions: () => sessions,
      kernelTrusted: true,
      rootsView: async (context: { primaryRoot: string }) => await rootView(f.auth, f.member, 'native', context.primaryRoot),
    })
    const initialView = await web.request({ endpoint: 'list', sessionId: liveId })
    expect(initialView.ok).toBe(true)
    if (!initialView.ok) return
    const parsedInitial = parseRootsView(initialView.value.value)
    expect(parsedInitial.ok).toBe(true)
    const initialStatus = await web.status(liveId)
    expect(initialStatus.ok).toBe(true)
    if (initialStatus.ok) expect(initialStatus.value.ready).toBe(true)

    const revoked = await f.auth.revokeRoot(f.member)
    expect(revoked.ok, revoked.ok ? '' : revoked.error.message).toBe(true)
    const afterRevoke = await web.request({ endpoint: 'list', sessionId: liveId })
    expect(afterRevoke.ok).toBe(true)
    if (afterRevoke.ok) {
      const parsed = parseRootsView(afterRevoke.value.value)
      expect(parsed.ok).toBe(true)
      if (parsed.ok && parsedInitial.ok) {
        expect(BigInt(parsed.value.version.rev)).toBeGreaterThan(BigInt(parsedInitial.value.version.rev))
        expect(parsed.value.rows[0]?.state).not.toBe('available')
      }
    }
    const revokedInvocation: Invocation = { ...f.auth.invocation([{ member: f.member, components: [] }]), kind: 'write' }
    const revokedMarker = join(extra, 'revoked-write.txt')
    const revokedAttempt = await f.managed.runManaged(revokedInvocation, f.auth.budget, async () => {
      writeFileSync(revokedMarker, 'should not happen')
      return ok('never')
    })
    expect(revokedAttempt.ok).toBe(false)
    expect(existsSync(revokedMarker)).toBe(false)

    const staleReady = initialStatus.ok ? initialStatus.value : undefined
    f.managed.setAuthorityConnected(false)
    const afterDisconnect = await web.status(liveId)
    expect(afterDisconnect.ok).toBe(true)
    if (afterDisconnect.ok) {
      expect(afterDisconnect.value.ready).toBe(false)
      expect(afterDisconnect.value.health).toBe('degraded')
      expect(afterDisconnect.value.ready).not.toBe(staleReady?.ready)
    }
    const noRecovery = f.managed.coldRecover({
      health: 'degraded',
      explicit: false,
      healthyAssembly: true,
      freshPair: true,
      oldReferencesClosed: true,
    })
    expect(noRecovery.ok).toBe(false)
    await f.managed.dispose()
    await f.world.dispose()
    await f.auth.dispose()
    const fresh = await setup({ restart: f })
    const recovered = fresh.managed.coldRecover({
      health: 'degraded',
      explicit: true,
      healthyAssembly: fresh.managed.currentState().ready,
      freshPair: fresh.world.fs !== f.world.fs && fresh.world.sandbox !== f.world.sandbox,
      oldReferencesClosed: !f.managed.precheck().ok,
    })
    expect(recovered.ok).toBe(true)
    expect(fresh.managed.currentState().health).toBe('ready')
    expect(f.managed.currentState().ready).toBe(false)
    expect((await web.status(liveId)).ok).toBe(false)
    expect((await fresh.auth.restore({ kind: 'restore', members: [{ member: asId(f.member), access: 'read-write' }] })).ok).toBe(false)
    const freshEpoch = asId(randomUUID())
    const restored = await fresh.managed.host('web', {
      kernelTrusted: true,
      sessions: () => [{ id: liveId, epoch: freshEpoch, header: fresh.world.session.header, live: true }],
    }).status(liveId)
    expect(restored.ok).toBe(true)
    if (restored.ok) expect(restored.value.ready).toBe(true)
  }, 30_000)

  it.runIf(providerVersion === '0.2.2-rc.5' || providerVersion === '0.2.3-alpha.4')('reuses the released write tool and rechecks the live DSH guard and final dispatch', async () => {
    const f = await setup()
    const { ctx } = f.world
    const { capabilityCatalog, context } = dispatchCatalog()
    const fibers = [await ctx.plugin(SystemPrompt), await ctx.plugin(Tools)]
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { ensure: async () => primary } as never)
    const fsTool = await loadRuntimeModule('@deepseek-ai/dsh-tool-fs')
    fibers.push(await ctx.plugin(fsTool as never, { write: true, read: false, readImage: false, edit: false, applyPatch: false } as never))
    const names = () => listToolDefinitions(ctx).map(entry => entry.name)
    const versionOf = (name: string) => JSON.parse(readFileSync(join(dirname(createRequire(import.meta.url).resolve(name)), '..', 'package.json'), 'utf8')).version
    const original = names()
    expect(original).toContain('write')
    const path = join(primary, 'real-dispatch.txt')
    let allowed = true
    let observations = 0
    let changeAfterGuard = false
    const unwrap = (value: object) => Reflect.get(value, symbols.original) ?? value
    const release = await ctx.plugin({
      name: 'managed-host-dispatch', inject: ['tools', 'fs', 'sandbox'],
      apply(scoped: Context) {
        const mounted = mountManagedDispatch(f.managed, {
          hostContext: ctx as unknown as DispatchPort,
          services: () => ({ fs: unwrap(scoped.fs), sandbox: unwrap(scoped.sandbox), tools: unwrap(scoped.tools) }),
          installation: () => ({
            required: ['fs', 'tools', 'sandbox'], allowlist: [providerVersion!],
            versions: {
              fs: providerVersion, tools: versionOf('@deepseek-ai/dsh-tools'),
              sandbox: versionOf('@deepseek-ai/dsh-sandbox-local'),
            },
          }),
          native: { fs: SandboxedFileSystem, sandbox: LocalSandboxProvider },
          catalog: capabilityCatalog, context,
          resolve(exec) {
            observations++
            const known = allowed
            if (changeAfterGuard) allowed = false
            return ok({
              invocation: {
                ...f.auth.invocation([]), call: asId(exec.callId), tool: exec.name, kind: 'write',
              },
              budget: f.auth.budget,
              need: { operation: exec.name, contract: 'TGT-LOCAL-AUTH', all: ['composition.guard' as never], extra: [], denialScope: 'operation' },
              facts: { 'dispatch.known': known },
            })
          },
        })
        if (!mounted.ok) throw new Error(mounted.error.code)
        scoped.effect(() => mounted.value)
      },
    })
    const write = async (content: string) => await executeTool(ctx, {
      callId: randomUUID(), name: 'write', args: { file_path: path, content }, signal: new AbortController().signal,
    }) as { isError?: boolean }
    try {
      expect(names()).toEqual(original)
      const good = await write('native')
      expect(good.isError, JSON.stringify(good)).toBe(false)
      expect(observations).toBeGreaterThanOrEqual(3)
      expect(readFileSync(path, 'utf8')).toBe('native')
      changeAfterGuard = true
      const denied = await write('changed')
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied)).toContain('capability-missing')
      allowed = true
      changeAfterGuard = false
      await f.world.withdrawFs()
      const replacement = Object.create(f.world.fs as object)
      const restore = ctx.provide('fs', replacement)
      try {
        expect(f.managed.lifecycleView().health).toBe('invalid-composition')
        const rejected = await write('replaced')
        expect(rejected.isError).toBe(true)
        expect(readFileSync(path, 'utf8')).toBe('native')
      } finally { restore() }
      expect(f.managed.precheck().ok).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe('native')
    } finally {
      await release.dispose()
      for (const fiber of fibers.reverse()) await fiber.dispose()
    }
  }, 30_000)

  it.each([true, false])('pins evidence across caller edits and disposal (approved=%s)', async approved => {
    const { capabilityCatalog, context } = dispatchCatalog()
    const capabilityBaseline = { 'composition.guard': 'UNVERIFIED' }
    const approvedCapabilities = approved ? ['composition.guard:upgrade'] : []
    const f = await setup({ capabilityCatalog, capabilityContext: context, capabilityBaseline, approvedCapabilities })
    const args = {
      need: { operation: 'write', contract: 'TGT-LOCAL-AUTH', all: ['composition.guard' as never], extra: [], denialScope: 'operation' as const },
      facts: { 'dispatch.known': true },
    }
    const expected = approved ? { ok: true } : { ok: false, error: { code: 'capability-regression' } }
    expect(f.managed.precheck(args)).toMatchObject(expected)
    approvedCapabilities.splice(0, approvedCapabilities.length, ...(approved ? [] : ['composition.guard:upgrade']))
    expect(f.managed.precheck(args)).toMatchObject(expected)
    capabilityBaseline['composition.guard'] = 'CONDITIONAL'
    expect(f.managed.precheck(args)).toMatchObject(expected)
    Object.assign(capabilityCatalog, { rules: [], evidence: [] })
    expect(f.managed.precheck(args)).toMatchObject(expected)
    expect(f.managed.applyChange({ config: sha256Hex('rebind') }).ok).toBe(true)
    expect(f.managed.precheck(args)).toMatchObject(expected)
    const current = f.managed.capabilityResolver!
    await f.managed.dispose()
    expect(current.narrow(args)).toMatchObject({ ok: false, error: { code: 'stale-composition' } })
  })

  it('checks six capability gates and the final dispatch policy for direct nested queued and background calls', async () => {
    const { capabilityCatalog, context: ctx } = dispatchCatalog()
    const f = await setup({ capabilityCatalog, capabilityContext: ctx })
    const need = {
      operation: 'write',
      contract: 'TGT-LOCAL-AUTH',
      all: ['composition.guard' as never],
      extra: [],
      denialScope: 'operation' as const,
    }
    const callOptions = {
      catalog: capabilityCatalog,
      need,
      context: ctx,
      correlation: asId('00000000-0000-4000-8000-0000000000f2'),
    }
    let admits = 0
    const originalAdmit = f.auth.facade.admit.bind(f.auth.facade)
    f.auth.facade.admit = async (invocation, budget) => {
      admits += 1
      return await originalAdmit(invocation, budget)
    }
    const invocation = (): Invocation => ({
      ...f.auth.invocation([{ member: f.member, components: [] }]),
      kind: 'write',
    })
    const denied = await f.managed.runManaged(invocation(), f.auth.budget, async () => ok('never'), {
      ...callOptions,
      facts: {},
    })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('capability-condition-unavailable')
    expect(admits).toBe(0)

    const bound = { need, facts: { 'dispatch.known': true } } as const
    for (const [args, code] of [
      [{ ...bound, context: asId(randomUUID()) }, 'stale-composition'],
      [{ ...bound, catalog: { ...capabilityCatalog } }, 'stale-composition'],
      [{ ...callOptions, ...bound, probes: { freshness: 'stale' } }, 'capability-condition-unavailable'],
      [{ ...bound, probes: { freshness: 'unknown' } }, 'capability-condition-unavailable'],
      [{}, 'capability-condition-unavailable'],
    ] as const) {
      const rejected = await f.managed.runManaged(invocation(), f.auth.budget, async () => ok('never'), args)
      expect(rejected).toMatchObject({ ok: false, error: { code } })
      expect(admits).toBe(0)
    }
    const direct = await f.managed.runManaged(invocation(), f.auth.budget, async () => ok('direct'), {
      need,
      facts: { 'dispatch.known': true },
    })
    expect(direct).toEqual(ok('direct'))
    expect(admits).toBe(1)

    const nested = await f.managed.runManaged(invocation(), f.auth.budget, async () => {
      const inner = await f.managed.runManaged(invocation(), f.auth.budget, async () => ok('nested-inner'), {
        ...callOptions,
        facts: { 'dispatch.known': true },
      })
      return inner
    }, { ...callOptions, facts: { 'dispatch.known': true } })
    expect(nested).toEqual(ok('nested-inner'))
    expect(admits).toBe(3)

    const queued = await new Promise<Result<string>>(resolve => {
      setTimeout(() => {
        void f.managed.runManaged(invocation(), f.auth.budget, async () => ok('queued'), {
          ...callOptions,
          facts: { 'dispatch.known': true },
        }).then(resolve)
      }, 5)
    })
    expect(queued).toEqual(ok('queued'))

    const oldStamp = stampOf(f.managed.binding)
    const previous = f.managed.capabilityResolver!
    const probe = { facts: { 'dispatch.known': true } } as const
    expect(previous.narrow(probe).ok).toBe(true)
    const changed = f.managed.applyChange({ config: sha256Hex('final-dispatch-policy') })
    const stale = { ok: false, error: { code: 'stale-composition' } }
    expect(previous.cacheSize()).toBe(0)
    expect(previous.narrow(probe)).toMatchObject(stale)
    expect(previous.compile()).toMatchObject(stale)
    expect(previous.require({ operation: 'write', contract: need.contract, need, call: callOptions.correlation, ...probe })).toMatchObject(stale)
    expect(f.managed.capabilityResolver!.narrow(probe).ok).toBe(true)
    expect(changed.ok).toBe(true)
    const staleCheck = f.managed.precheck({ ...callOptions, facts: { 'dispatch.known': true }, stamp: oldStamp })
    expect(staleCheck.ok).toBe(false)
    if (!staleCheck.ok) expect(staleCheck.error.code).toBe('stale-authorization')

    const background = f.managed.runManaged(invocation(), f.auth.budget, async () => ok('background'), {
      ...callOptions,
      facts: { 'dispatch.known': true },
      stamp: oldStamp,
    })
    const backgroundResult = await background
    expect(backgroundResult.ok).toBe(false)
    if (!backgroundResult.ok) expect(backgroundResult.error.code).toBe('stale-authorization')

    const fresh = await f.managed.runManaged(invocation(), f.auth.budget, async () => ok('after-change'), {
      ...callOptions,
      facts: { 'dispatch.known': true },
    })
    expect(fresh).toEqual(ok('after-change'))
    expect(admits).toBe(5)

    const resolver = createCapabilityResolver({ catalog: capabilityCatalog, binding: f.managed.binding, context: ctx })
    expect(resolver.narrow({ facts: { 'dispatch.known': true } }).ok).toBe(true)
    const providerCheck = validateProviderPair(f.managed.providers.fs, f.managed.providers.sandbox)
    expect(providerCheck.ok).toBe(true)
    const derived = deriveCompositionState({
      desired: { mode: 'native', version: asU64('1'), explicit: true },
      effective: 'native',
      activation: 'active',
      running: null,
      providers: f.managed.providers,
      verified: { context: sha256Hex('ctx'), capabilityEpoch: asU64('1'), enabled: ['composition.guard'] },
      authority: { role: 'owner', gen: asU64('1'), connected: true },
    })
    expect(derived.health).toBe('starting')
    const view = createLifecycleStatusView({
      desired: { mode: 'native', version: asU64('1'), explicit: false },
      effective: 'native',
      activation: 'active',
      health: 'starting',
      pendingRestart: false,
      running: null,
      providers: {
        fs: { kind: 'fs', implementation: 'native', branded: false, generation: null, intact: true },
        sandbox: { kind: 'sandbox', implementation: 'native', branded: false, generation: null, intact: true },
      },
      protection: [],
      verified: { context: null, capabilityEpoch: asU64('1'), enabled: [] },
      authority: { role: 'owner', connected: true },
      ready: false,
      diagnostics: [],
    })
    expect(view.ready).toBe(false)
    expect(parseLifecycleStatusView(view).ok).toBe(true)
    for (const patch of [{ extra: true }, { kind: 'reveal' }, { providers: [] }, { diagnostics: null }, { effective: 1 }, { running: false }]) {
      expect(parseLifecycleStatusView({ ...view, ...patch })).toMatchObject({ error: { code: 'invalid-arguments' } })
    }
    expect(memoryOrigin().key.primarySpelling.length).toBeGreaterThan(0)
    const reveal: RevealView = { kind: 'reveal', path: extra, opened: true }
    expect(parseRevealView(reveal).ok).toBe(true)
    let entered = false
    f.auth.facade.admit = async (request, budget) => {
      const admitted = await originalAdmit(request, budget)
      expect(admitted.ok).toBe(true)
      expect(f.managed.applyChange({ config: sha256Hex('while-admitting') }).ok).toBe(true)
      return admitted
    }
    const interrupted = await f.managed.runManaged(invocation(), f.auth.budget, async () => {
      entered = true
      return ok('never')
    }, bound)
    expect(interrupted).toMatchObject(stale)
    expect(entered).toBe(false)
    const current = f.managed.capabilityResolver!
    f.managed.retire({
      event: 'window-exit', domains: ['files'], trustedManagementEntry: false, explicitUser: false,
      cleanup: { registrations: true, guards: true, subscriptions: true, services: false, temporary: true },
      oldRefsClosed: false, nativeCompositionClean: false, processExited: false, handoffProven: false,
    })
    expect(current.narrow(probe)).toMatchObject(stale)
    await f.managed.dispose()
    expect(current.narrow(probe)).toMatchObject(stale)
    expect(current.cacheSize()).toBe(0)
  }, 30_000)

  it.runIf(providerVersion === '0.2.2-rc.5' || providerVersion === '0.2.3-alpha.4')('wires Native Plan A through the managed composition root and real dispatch seam', async () => {
    const f = await setup()
    const scope = testScope({
      key: f.auth.key,
      primary,
      roots: [{ id: f.member, path: extra, access: 'read-write' }],
      mode: 'native',
      platform: platform(),
    })
    const provider = f.world.fs as { resolve(path: string): Promise<unknown> }
    const targetPath = join(extra, 'wired-native.txt')
    const target = await provider.resolve(targetPath)
    const policy = { mode: 'workspace-write' as const, workspaceRoot: primary }
    const wired = must(createManagedHost({
      profile: f.auth.profile,
      hostKind: 'web',
      mode: 'native',
      providers: { fs: f.world.fs, sandbox: f.world.sandbox },
      artifact: f.artifact,
      install: f.install,
      authority: f.auth.facade,
      authorityGeneration: f.auth.authorityHost.generation,
      budget: f.auth.budget,
      scopeResolver: () => ok(scope),
      native: {
        capability: providerVersion === '0.2.2-rc.5' ? 'rc5' : 'development',
        resolveLive: () => ok({ session: f.world.session, policy: { ...policy } }),
        resolveInvocation: input => ok({
          ...f.auth.invocation(targetsForPaths(scope, input.targets)),
          tool: input.tool,
        }),
        verifyDispatch: ({ request, targetPaths }) => (
          request.method === 'writeText' && request.target === target && targetPaths[0] === targetPath
            ? ok(true as const)
            : fail('native-contract-unsupported', 'unexpected native dispatch')
        ),
        verifyProvider: candidate => candidate === f.world.fs,
      },
    }))
    managedHosts.push(wired)
    expect(wired.nativePlanA).toBeDefined()
    const result = await wired.nativePlanA!.mutate({
      method: 'writeText',
      target,
      targetPath,
      content: 'wired-native',
    })
    expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
    expect(readFileSync(targetPath, 'utf8')).toBe('wired-native')
    const retained = wired.nativePlanA!
    must(wired.applyChange({ guardIntact: false }))
    expect(wired.currentState().ready).toBe(false)
    const denied = await retained.mutate({ method: 'writeText', target, targetPath, content: 'late' })
    expect(denied).toMatchObject({ ok: false, error: { code: 'invalid-composition' } })
    expect(readFileSync(targetPath, 'utf8')).toBe('wired-native')
    await f.managed.dispose()
    expect(f.managed.lifecycleView().ready).toBe(false)
    expect(f.managed.applyChange({ activationState: 'active' }).ok).toBe(false)
    expect(wired.nativePlanA!.capability.name).toBe(providerVersion === '0.2.2-rc.5' ? 'dsh-0.2.2-rc.5' : 'development')
  }, 30_000)
})
