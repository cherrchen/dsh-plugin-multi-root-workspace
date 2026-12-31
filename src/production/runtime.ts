/**
 * Production distribution runtime for the root multi-root workspace plugin.
 *
 * One runtime is created per application Context (normalized through
 * rootContext) and owns exactly one ManagedHost, one S6-5 FeatureComposition
 * and the shared OpsFeature state machine. Installed contexts use the same
 * private Authority for management and execution. Ordinary contexts retain
 * the root Registry and Scope adapters.
 */

import { isDeepStrictEqual } from 'node:util'
import { createSessionRegistration } from './registration.ts'
import { watchFullTransitions } from './full-transition.ts'
import { supervisedRemoteInput } from './managed-remote-runtime.ts'
import { disposeInstalledAuthority, installedAuthority, installedRemoteDeployment, observeColdOwner } from './installed-authority.ts'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Id, OriginRef, StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { captureLiveAuthority, attachSupervisedOps, authorizeEnhancedDispatch, authorizeNativeDispatch, createManagedHost, createFeatureComposition, type FeatureComposition, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { PROVIDER_BRAND, PROVIDER_META } from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import type { ReviewForkGatePort, ReviewLoaderPort } from '@dsh-plugin-multi-root-workspace/features/review'
import type { OpsFeature } from '@dsh-plugin-multi-root-workspace/features/ops'
import type { HostRequestContext, HostSession } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { SETTINGS_FIELD_KEYS, createInitialSettings, type SettingsState } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import type { RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import type {} from '../compat.ts'
import type {} from '../registry.ts'
import type {} from '../scope.ts'
import type {} from '../skills.ts'
import type {} from '../ops-compatibility.ts'
import { MultiRootFileSystem } from '../fs.ts'
import { MultiRootSandboxProvider } from '../sandbox.ts'
import { productionWorktreeSettings, publishWorktreeFeatureGate } from '../compat/worktree-settings.ts'
import { getSharedContextFeature } from './context-feature.ts'
import { productionIdentity, retireProductionIdentity, type ProductionIdentity } from './identity.ts'
import { getSharedOpsFeature, releaseSharedOpsFeatureIfOrphaned } from './ops-feature.ts'
import {
  createRootAuthorityFacade,
  createRootFeatureGate,
  rootHostSessions,
  rootOriginOf,
  rootRootsView,
  rootScopeAuthorityAvailable,
  takeInstalledOps,
  type FeatureGate,
  type RootAuthorityFacade,
} from './root-gate.ts'
import { productionRootContext } from './root-context.ts'

export type AutoReviewHooks = Readonly<{
  loader?: ReviewLoaderPort
  forkGate?: ReviewForkGatePort
}>

export interface ProductionRuntime {
  readonly ctx: Context
  readonly identity: ProductionIdentity
  readonly profile: ProductionIdentity['profile']
  readonly store: StoreId
  readonly hostRun: Id
  readonly gate: FeatureGate
  readonly authority: RootAuthorityFacade
  readonly managedHost: ManagedHost
  readonly composition: FeatureComposition
  readonly opsFeature: OpsFeature
  /** The live root provider references used to build the native host port. */
  readonly liveProviders: Readonly<{ fs: unknown; sandbox: unknown }>
  readonly sessions: () => readonly HostSession[]
  readonly rootsView: (context: HostRequestContext) => Promise<Result<RootsView>>
  readonly originOf: (sessionId: string) => Result<OriginRef>
  setAutoReviewHooks(hooks: AutoReviewHooks): () => void
  dispose(): Promise<void>
}

interface RuntimeEntry {
  readonly identity: ProductionIdentity
  readonly promise: Promise<Result<ProductionRuntime>>
  runtime?: ProductionRuntime
  closing?: boolean
}

const runtimes = new WeakMap<Context, RuntimeEntry>()

type SettingsMutation = Readonly<{ op: 'set'; path: readonly string[]; value: unknown }>
type SettingsFormsLike = Readonly<{
  writable?: boolean
  describe(): readonly Readonly<{ ns: string; revision: number }>[]
  mutate(ns: string, ops: readonly SettingsMutation[], expectedRevision?: number): Promise<void>
  configure?: unknown
  installSection?: unknown
}>

const VOLATILE_SETTINGS_TARGETS: Readonly<Record<string, Readonly<{
  ns: string
  path: readonly string[]
  value(after: SettingsState, explicit: Readonly<Record<string, unknown>>): unknown
}>>> = Object.freeze({
  mode: {
    ns: 'multi-root-skills',
    path: ['preferEnhanced'],
    value: (after, explicit) => (Object.hasOwn(explicit, 'mode') ? explicit.mode === 'enhanced' : after.desiredMode === 'enhanced'),
  },
  skillsGlobal: {
    ns: 'multi-root-skills',
    path: ['enabled'],
    value: (after, explicit) => (Object.hasOwn(explicit, 'skillsGlobal') ? explicit.skillsGlobal : after.values.skillsGlobal),
  },
  worktreeSuggestions: {
    ns: 'multi-root-worktrees',
    path: ['enabled'],
    value: (after, explicit) => (Object.hasOwn(explicit, 'worktreeSuggestions') ? explicit.worktreeSuggestions : after.values.worktreeSuggestions),
  },
})

function modernSettingsForms(root: Context): SettingsFormsLike | undefined {
  const forms = root.get('settings') as SettingsFormsLike | undefined
  if (forms === undefined || typeof forms.describe !== 'function' || typeof forms.mutate !== 'function' ||
    typeof forms.configure !== 'function' || typeof forms.installSection === 'function') return undefined
  return forms
}

function settingsWriterError(key: string) {
  return fail<never>('settings-owner-unavailable', `edit ${key} through its authoritative Settings owner`)
}

const VOLATILE_SETTINGS_NAMESPACES = Object.freeze([...new Set(Object.values(VOLATILE_SETTINGS_TARGETS).map(target => target.ns))])

/** Write the volatile Host settings rows that this runtime can prove to exist. */
function writeVolatileSettings(root: Context, revisions: ReadonlyMap<string, number>) {
  return async (input: Readonly<{
    before: SettingsState
    after: SettingsState
    changedKeys: readonly string[]
    explicitKeys: readonly string[]
    explicitValues: Readonly<Record<string, unknown>>
  }>): Promise<Result<void>> => {
    const keys = [...new Set([...input.changedKeys, ...input.explicitKeys])]
    const groups = new Map<string, SettingsMutation[]>()
    for (const key of keys) {
      const target = VOLATILE_SETTINGS_TARGETS[key]
      if (target === undefined) return settingsWriterError(key)
      const ops = groups.get(target.ns) ?? []
      ops.push({ op: 'set', path: target.path, value: target.value(input.after, input.explicitValues) })
      groups.set(target.ns, ops)
    }
    if (groups.size === 0) return ok(undefined)
    if (groups.size !== 1) {
      return fail('settings-owner-unavailable', 'write one authoritative Settings namespace at a time')
    }
    const [ns, ops] = [...groups.entries()][0]!
    const forms = modernSettingsForms(root)
    if (forms === undefined || forms.writable !== true) return settingsWriterError(keys[0] ?? ns)
    const revision = revisions.get(ns)
    if (revision === undefined || !Number.isInteger(revision) || revision < 0) return settingsWriterError(keys[0] ?? ns)
    try {
      await forms.mutate(ns, ops, revision)
    } catch (error) {
      if (error !== null && typeof error === 'object' && Reflect.get(error, 'code') === 'SETTINGS_CONFLICT') {
        return fail('SETTINGS_CONFLICT', error instanceof Error ? error.message : 'the settings form changed before saving')
      }
      return fail('settings-owner-unavailable', error instanceof Error ? error.message : 'the authoritative Settings write failed')
    }
    return ok(undefined)
  }
}

/**
 * Wrap a genuine root provider in a transparent native port.
 *
 * The root bundle brands its provider rows with the plugin-wide provider
 * symbol; that symbol is also the distribution Enhanced brand, so passing the
 * branded root wrapper directly would be classified as a provider-copy.
 * This port delegates every property/method to the live root provider and
 * exposes neither brand metadata nor fabricated methods. It is created only
 * for the actual MultiRootFileSystem/MultiRootSandboxProvider pair; any
 * missing, foreign or partial pair is passed through unchanged and fails the
 * distribution provider validation.
 */
function nativeProviderPort<T extends object>(live: T): T {
  const target = Object.create(null) as object
  return new Proxy(target, {
    get(_target, property) {
      if (property === PROVIDER_BRAND || property === PROVIDER_META || property === 'then') return undefined
      const value = Reflect.get(live, property, live)
      return typeof value === 'function' ? value.bind(live) : value
    },
    has(_target, property) {
      if (property === PROVIDER_BRAND || property === PROVIDER_META) return false
      return Reflect.has(live, property)
    },
    getOwnPropertyDescriptor(_target, property) {
      if (property === PROVIDER_BRAND || property === PROVIDER_META) return undefined
      const descriptor = Reflect.getOwnPropertyDescriptor(live, property)
      return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
    },
  }) as T
}

function liveProviderPair(ctx: Context): {
  readonly liveFs: unknown
  readonly liveSandbox: unknown
  readonly fs: unknown
  readonly sandbox: unknown
} {
  const liveFs: unknown = ctx.get('fs' as never)
  const liveSandbox: unknown = ctx.get('sandbox' as never)
  if (typeof liveFs === 'object' && liveFs !== null && liveFs instanceof MultiRootFileSystem
    && typeof liveSandbox === 'object' && liveSandbox !== null && liveSandbox instanceof MultiRootSandboxProvider) {
    return {
      liveFs,
      liveSandbox,
      fs: nativeProviderPort(liveFs),
      sandbox: nativeProviderPort(liveSandbox),
    }
  }
  return { liveFs, liveSandbox, fs: liveFs, sandbox: liveSandbox }
}

async function createProductionRuntime(root: Context, identity: ProductionIdentity): Promise<Result<ProductionRuntime>> {
  const providers = liveProviderPair(root)
  const release = root.get('multiRootCompat')?.release
  const controller = new AbortController()
  const budget: Budget = {
    signal: controller.signal,
    deadlineMonoMs: Number.MAX_SAFE_INTEGER,
  }
  const active = () => !controller.signal.aborted && productionIdentity(root) === identity
  const retired = () => fail<never>('session-stale', 'the HostRun has ended')
  const sharedGate = createRootFeatureGate(root)
  const gate: FeatureGate = {
    probe: async origin => active() ? sharedGate.probe(origin) : retired(),
    run: async (request, requestBudget, body) => active() ? sharedGate.run(request, requestBudget, body) : retired(),
  }
  const sessions = () => active() ? rootHostSessions(root) : []
  const rootsView: ProductionRuntime['rootsView'] = async context => active() ? rootRootsView(root, context) : retired()
  const installed = installedAuthority(root)
  const attached = installed?.host
  const transport = attached?.facade
  const connectedAtStartup = attached && captureLiveAuthority(attached, true)
  let registration: ReturnType<typeof createSessionRegistration> | undefined
  const authority: RootAuthorityFacade = createRootAuthorityFacade(root, installed ? {
    hold: async (origin, input) => registration ? registration.register(origin, input) : fail('registration-required', 'Host not assembled'),
    checkRegistered(owner, original, projection, stamp) {
      if (!registration || registration.current !== original ||
        !registration.matchesExecution(owner, projection.origin.key, stamp, projection.capabilities)) {
        return fail('stale-authorization', 'the execution registration changed')
      }
      // The live precheck includes the original channel and business readiness.
      return this.check(projection)
    },
    check(projection) {
      if (!registration || !active()) return fail('authority-unavailable', 'Host is inactive')
      const checked = managedHost.precheck()
      if (!checked.ok) return checked
      if (projection) {
        const binding = managedHost.binding
        const stamp = projection.admission.stamps.find(row => row.hostRun === binding.hostRun)
        if (!stamp || stamp.gen !== binding.authorityGeneration || stamp.composition !== binding.compositionHash ||
          stamp.compositionEpoch !== binding.compositionEpoch || stamp.capabilityEpoch !== binding.capabilityEpoch ||
          projection.capabilities !== sha256Hex(canonicalJson(checked.value.verified)) || projection.mode !== checked.value.effective) {
          return fail('stale-composition', 'execution does not match this Host binding')
        }
      }
      return ok(true as const)
    },
  } : undefined)
  let registrationFailed = false
  const authorityConnectedNow = (): boolean => {
    if (registrationFailed) return false
    if (!installed) return root.get('multiRootRegistry')?.available === true && rootScopeAuthorityAvailable(root)
    // The deployment can be withdrawn while start() is awaiting a Host call.
    // Keep this check on the business path so retirement can still drain.
    if (installed.launch.deploymentCurrent && !installed.launch.deploymentCurrent()) return false
    const host = installed.host
    return !installed.retired && installed.identity === identity && host !== undefined && host === attached &&
      connectedAtStartup?.() === true && host.facade === transport &&
      isDeepStrictEqual(host.profile, identity.profile) && host.generation === identity.generation && installed.policyCurrent?.() === true
  }
  const overlay = installed?.launch.enhanced
  const mode = overlay ? 'enhanced' : 'native'
  const worktreeSettings = productionWorktreeSettings(root)
  let hooks: AutoReviewHooks = {}
  let hookToken = 0
  const initialSettings = createInitialSettings({
    effectiveMode: mode,
    values: {
      opsCompatibility: false,
      autoReview: false,
      worktreeSuggestions: false,
      remoteEnvironments: false,
      remoteRiskConfirmed: false,
    },
  })
  const settingsRevisions = new Map<string, number>()
  const versionRevisions = new Map<string, number>()
  const settingsVersionBase = BigInt(initialSettings.version)
  let settingsVersionFloor = settingsVersionBase
  let settingsRevisionEpoch = 0n
  let settingsScanStarted = false
  const scanSettingsVersion = (): string => {
    const forms = modernSettingsForms(root)
    const record = (ns: string, revision: number | undefined): void => {
      const previous = versionRevisions.get(ns)
      if (revision !== undefined) {
        if (previous === undefined) {
          if (settingsScanStarted) settingsRevisionEpoch += 1n
        } else if (revision > previous) {
          settingsRevisionEpoch += BigInt(revision - previous)
        } else if (revision < previous) {
          settingsRevisionEpoch += 1n
        }
        versionRevisions.set(ns, revision)
        settingsRevisions.set(ns, revision)
      } else {
        if (versionRevisions.delete(ns)) settingsRevisionEpoch += 1n
        settingsRevisions.delete(ns)
      }
    }
    if (forms !== undefined) {
      try {
        const descriptors = forms.describe()
        for (const ns of VOLATILE_SETTINGS_NAMESPACES) {
          const descriptor = descriptors.find(row => row.ns === ns)
          record(ns, descriptor !== undefined && Number.isInteger(descriptor.revision) && descriptor.revision >= 0 ? descriptor.revision : undefined)
        }
      } catch {
        for (const ns of VOLATILE_SETTINGS_NAMESPACES) record(ns, undefined)
      }
    } else {
      for (const ns of VOLATILE_SETTINGS_NAMESPACES) record(ns, undefined)
    }
    settingsScanStarted = true
    const candidate = settingsVersionBase + settingsRevisionEpoch
    if (candidate > settingsVersionFloor) settingsVersionFloor = candidate
    return `${settingsVersionFloor}`
  }
  // Settings rows may mount after the composition. Their published values
  // remain live even for consumers retaining the original settings object.
  // Each row projects only on read: a single-field read must not consult,
  // pay for or fail on an unrelated owner.
  const settings: SettingsState = {
    ...initialSettings,
    liveKeys: ['mode', 'skillsGlobal', 'worktreeSuggestions'],
    get version() { return scanSettingsVersion() as SettingsState['version'] },
    get desiredMode() { return root.get('multiRootSkills')?.desiredMode ?? mode },
    get values() {
      const values: Record<string, unknown> = { ...initialSettings.values }
      const live: Readonly<Record<string, () => unknown>> = {
        skillsGlobal: () => root.get('multiRootSkills')?.enabled ?? initialSettings.values.skillsGlobal,
        worktreeSuggestions: () => worktreeSettings.enabled(),
        autoReview: () => hooks.loader !== undefined,
        opsCompatibility: () => root.get('multiRootOpsCompatibility')?.enabled === true,
        remoteEnvironments: () => root.get('multiRootRegistry')?.remoteEnabled === true,
      }
      for (const [key, read] of Object.entries(live)) {
        Object.defineProperty(values, key, { get: read, enumerable: true, configurable: true })
      }
      return values
    },
    get editableKeys() {
      const forms = modernSettingsForms(root)
      if (forms === undefined || forms.writable !== true) return []
      let described: readonly Readonly<{ ns: string; revision: number }>[]
      try {
        described = forms.describe()
      } catch {
        return []
      }
      const present = new Set(described.flatMap(row =>
        Number.isInteger(row.revision) && row.revision >= 0 ? [row.ns] : []))
      return SETTINGS_FIELD_KEYS.filter(key => {
        const target = VOLATILE_SETTINGS_TARGETS[key]
        return target !== undefined && present.has(target.ns)
      })
    },
  }
  const settingsState = () => settings
  const ticket = installed?.launch.ticket
  if (ticket && release !== ticket.release) return fail('invalid-composition', 'the installed DSH release differs from certification')
  const enhanced = overlay && ticket && installed?.launch.supervisedEntry
    ? (await import('./native.ts')).enhancedBinding(root, ticket.release) : undefined
  if (overlay && !enhanced) return fail('invalid-composition', 'missing supervised Enhanced entry')
  const native = !overlay && ticket && installed?.launch.supervisedEntry
    ? (await import('./native.ts')).nativeBinding(root, ticket.release) : undefined
  const managedResult = createManagedHost({
    ...(ticket ? { ticket } : {}),
    profile: identity.profile,
    hostKind: installedAuthority(root)?.launch.hostKind ?? 'web',
    bridge: { settingsState },
    desired: {
      get mode() { return settings.desiredMode },
      get explicit() { return settings.desiredMode === 'enhanced' },
      version: overlay?.version ?? settings.version,
    },
    mode,
    ...(enhanced && overlay ? { enhanced: enhanced.options, coreDigest: overlay.coreDigest, overlayDigest: overlay.overlayDigest,
      boot: overlay.boot, activation: overlay.activation, generation: overlay.generation }
      : { providers: native?.providers ?? { fs: providers.fs, sandbox: providers.sandbox } }),
    ...(native ? { native: native.native } : {}),
    artifact: identity.artifact,
    install: identity.install,
    config: identity.config,
    connection: identity.connection,
    authority,
    authorityGeneration: authority.generation,
    authorityConnected: authorityConnectedNow(),
    ...(installed ? {
      authorityLive: authorityConnectedNow,
      // Mandatory set from capabilities-v1. No verified context means no Ready.
      mandatoryCapabilities: ['identity.origin', 'composition.guard', 'authority.live', 'store.private', 'admission.ordered', 'dispatch.bound'],
    } : {}),
    scopeResolver: input => authority.resolveScope(input),
    budget,
  })
  if (!managedResult.ok) return managedResult
  const managedHost = managedResult.value
  watchFullTransitions(root, managedHost)
  if ((native || enhanced) && ticket) {
    try {
      const mounted = enhanced ? await enhanced.mount(managedHost) : native!.mount(managedHost)
      if (!mounted.ok) {
        await managedHost.dispose()
        return mounted
      }
      if (enhanced) await authorizeEnhancedDispatch(ticket, managedHost)
      else await authorizeNativeDispatch(ticket, managedHost)
      if (!managedHost.currentState().ready) throw new Error('dispatch unavailable')
    } catch {
      await managedHost.dispose()
      return fail('invalid-composition', 'supervised dispatch installation was not confirmed')
    }
  }
  const sharedOps = getSharedOpsFeature(root)
  const sharedContext = getSharedContextFeature(root)
  const reviewLoader: ReviewLoaderPort = {
    async loadImplementation(baseline) {
      const hook = hooks.loader
      if (hook === undefined) {
        return fail('auto-review-loader-unavailable', 'the root Auto Review loader hook is not configured')
      }
      return await hook.loadImplementation(baseline)
    },
  }
  const reviewForkGate: ReviewForkGatePort = {
    async verify(input) {
      const hook = hooks.forkGate
      if (hook === undefined) {
        return fail('auto-review-fork-gate-unavailable', 'the root Auto Review fork gate hook is not configured')
      }
      return await hook.verify(input)
    },
  }
  const remoteLease = enhanced && ticket ? installedRemoteDeployment(root) : undefined
  const supervisedRemoteFiles = remoteLease && enhanced && ticket
    ? supervisedRemoteInput(root, identity.profile, ticket.release, remoteLease, () => {
      const state = managedHost.currentState()
      return active() && authorityConnectedNow() && state.ready && state.effective === 'enhanced' && enhanced.remoteCurrent()
    }) : undefined
  const contextHome = root.get('multiRootScope')?.dshHomeConfig
  const compositionResult = await createFeatureComposition({
    ...(supervisedRemoteFiles && { supervisedRemoteFiles }),
    host: managedHost,
    sessions,
    rootsView,
    settings: settingsState,
    settingsWriteUnavailable: SETTINGS_FIELD_KEYS.filter(key => key !== 'effectiveMode'),
    settingsWrite: writeVolatileSettings(root, settingsRevisions),
    ...(release === undefined ? {} : { release }),
    context: {
      prebuilt: sharedContext.feature,
      ...(contextHome?.kind === 'configured' ? { dshHome: contextHome.path } : {}),
    },
    ops: { prebuilt: sharedOps.feature },
    review: { loader: reviewLoader, forkGate: reviewForkGate },
    worktrees: { settings: worktreeSettings },
    applyInitialSettings: false,
  })
  if (!compositionResult.ok) {
    remoteLease?.revoke()
    try { await managedHost.dispose() } catch { /* fixed cleanup */ }
    return compositionResult
  }
  const composition = compositionResult.value
  if (ticket && installed?.launch.supervisedEntry) {
    const attachedOps = attachSupervisedOps(ticket, managedHost, composition, () => {
      if (!active() || !registration || !authorityConnectedNow() || installed.launch.ticket !== ticket ||
        !installed.launch.supervisedEntry || root.get('multiRootCompat')?.release !== ticket.release) return false
      const settings = root.get('multiRootOpsCompatibility')
      const token = settings?.token
      return token === sharedOps.feature.captureToken() && (!token || !!root.get('settings'))
    }, (frame, limit) => takeInstalledOps(managedHost, frame, limit))
    if (!attachedOps.ok) {
      remoteLease?.revoke()
      try { await composition.dispose() } finally { await managedHost.dispose() }
      return attachedOps
    }
  }
  const releaseWorktreeGate = publishWorktreeFeatureGate(root, () => composition.worktrees.isEnabled())
  const unsubscribers: Array<() => void> = []
  if (installed?.host) {
    registration = createSessionRegistration(root, installed.host, managedHost)
    installed.currentRegistration = registration.current
    observeColdOwner(root, managedHost, controller.signal, () => {
      const entry = runtimes.get(root)
      if (!entry?.closing || entry.identity !== identity || entry.runtime?.managedHost !== managedHost) return
      return registration?.snapshot(controller.signal)
    })
    const hold = registration.register
    const observe = async (id: string) => {
      const ref = rootOriginOf(root, id)
      if (!active() || !ref.ok) return
      const registered = await hold(ref.value, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        deadlineMonoMs: performance.now() + 10_000,
      })
      if (!registered.ok && active() && registered.error.code !== 'session-stale') {
        registrationFailed = true
        managedHost.setAuthorityConnected(false)
      }
    }
    unsubscribers.push(root.on('session/created', session => { void observe(session.id) }, { global: true }))
    for (const session of sessions()) await observe(session.id)
  }
  const connected = (): void => {
    managedHost.setAuthorityConnected(authorityConnectedNow())
  }
  try {
    const scope = root.get('multiRootScope')
    const unsubscribe = scope?.subscribe(connected)
    if (typeof unsubscribe === 'function') unsubscribers.push(unsubscribe)
  } catch {
    // A missing scope service leaves the host disconnected until its next precheck.
  }
  let contextFiber: Fiber | undefined
  try {
    if (!installed) contextFiber = root.inject(['multiRootRegistry'], scoped => {
      connected()
      scoped.effect(() => () => { connected() }, 'multi-root runtime authority sync')
    })
  } catch {
    contextFiber = undefined
  }
  connected()
  let disposed: Promise<void> | undefined
  const runtime: ProductionRuntime = {
    ctx: root,
    identity,
    profile: identity.profile,
    store: identity.store,
    hostRun: identity.profile.run,
    gate,
    authority,
    managedHost,
    composition,
    opsFeature: composition.ops,
    liveProviders: enhanced ? managedHost.providers : { fs: providers.liveFs, sandbox: providers.liveSandbox },
    sessions,
    rootsView,
    originOf: sessionId => controller.signal.aborted || productionIdentity(root) !== identity
      ? fail('session-stale', 'the HostRun has ended')
      : rootOriginOf(root, sessionId),
    setAutoReviewHooks(next) {
      const token = ++hookToken
      hooks = {
        ...(next.loader === undefined ? {} : { loader: next.loader }),
        ...(next.forkGate === undefined ? {} : { forkGate: next.forkGate }),
      }
      return () => {
        if (hookToken !== token) return
        hookToken += 1
        hooks = {}
      }
    },
    dispose() {
      disposed ??= (async () => {
        const entry = runtimes.get(root)
        if (entry?.runtime === runtime) {
          if (installed) entry.closing = true
          else runtimes.delete(root)
        }
        retireProductionIdentity(root, identity)
        remoteLease?.revoke()
        controller.abort()
        let closed = true
        for (const unsubscribe of unsubscribers.splice(0).reverse()) {
          try { unsubscribe() } catch { closed = false }
        }
        if (contextFiber !== undefined) {
          try { await contextFiber.dispose() } catch { closed = false }
        }
        try { await composition.dispose() } catch { closed = false }
        try { releaseWorktreeGate() } catch { closed = false }
        try {
          await managedHost.dispose()
          if (closed) await registration?.retire(controller.signal)
        } catch {
          closed = false
        } finally {
          try { await disposeInstalledAuthority(root) } finally {
            if (entry && entry === runtimes.get(root) && entry.identity === identity) runtimes.delete(root)
          }
        }
        if (!runtimes.has(root)) releaseSharedOpsFeatureIfOrphaned(root)
        if (installed && !closed) throw new Error('retirement-incomplete')
      })()
      return disposed
    },
  }
  try {
    root.effect(() => async () => { await disposeProductionRuntime(root) }, 'multi-root production runtime')
  } catch {
    // The Context is already tearing down; the returned runtime remains
    // explicitly disposable by its owner.
  }
  if (installed) {
    // Prebuilt Context and Ops features may have retained the root gate before
    // assembly. Resolve the same live composition as all other features.
    installed.currentFeatures = () => {
      if (!active() || installed.retired || !registration) return fail('authority-unavailable', 'Host is inactive')
      const ready = managedHost.precheck()
      if (!ready.ok) return ready
      if (!ticket || !installed.launch.supervisedEntry) return fail('authority-unavailable', 'supervised dispatch is unavailable')
      return ok(composition.gate)
    }
  }
  return { ok: true, value: runtime }
}

/** Return the one cached ProductionRuntime for this application Context. */
export async function getProductionRuntime(ctx: Context): Promise<Result<ProductionRuntime>> {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  if (runtimes.get(root)?.closing) return fail('authority-unavailable', 'supervised authority is shutting down')
  if (startup && (!startup.host || startup.identity !== productionIdentity(root))) {
    return fail('authority-unavailable', 'supervised authority is not attached')
  }
  const existing = runtimes.get(root)
  if (existing !== undefined) {
    const result = await existing.promise
    return existing.closing ? fail('authority-unavailable', 'supervised authority is shutting down') : result
  }
  let identity: ProductionIdentity
  try {
    identity = productionIdentity(root)
  } catch {
    return fail('invalid-composition', 'the production identity could not be resolved')
  }
  const creation = createProductionRuntime(root, identity).catch(error =>
    fail<ProductionRuntime>('invalid-composition', `the production runtime could not be created: ${error instanceof Error ? error.message : String(error)}`))
  const entry: RuntimeEntry = { promise: creation, identity }
  runtimes.set(root, entry)
  const result = await creation
  if (runtimes.get(root) === entry) {
    if (result.ok) entry.runtime = result.value
    else {
      retireProductionIdentity(root, identity)
      runtimes.delete(root)
      await disposeInstalledAuthority(root)
    }
  }
  return entry.closing ? fail('authority-unavailable', 'supervised authority is shutting down') : result
}

/** Dispose and forget the cached ProductionRuntime for this application Context. */
export async function disposeProductionRuntime(ctx: Context): Promise<void> {
  const root = productionRootContext(ctx)
  const pending = runtimes.get(root)
  // Cordis disposes Registry and runtime effects concurrently. Keep the
  // supervised entry reachable until its ordered retirement has settled.
  if (pending && installedAuthority(root)) pending.closing = true
  else runtimes.delete(root)
  if (pending === undefined) { await disposeInstalledAuthority(root); return }
  retireProductionIdentity(root, pending.identity)
  try {
    const result = await pending.promise
    if (result.ok) await result.value.dispose()
  } catch {
    // Teardown is best-effort and idempotent.
  }
}
