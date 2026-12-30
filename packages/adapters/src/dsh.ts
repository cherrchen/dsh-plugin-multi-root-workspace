/**
 * DSH Host integration for S6-4: provider facts, composition health,
 * run binding, capability gates and installation/continuity checks.
 *
 * This module is pure with respect to product I/O: it observes supplied
 * Host/Provider values, derives states from real references and epochs, and
 * returns structured decisions. It never grants access; Authority Admission
 * remains the only positive authorization source.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/dsh
 */

import type {
  Admission,
  AuthorityFacade,
  Denial,
  Protection,
  Result,
  Stamp,
  Task,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  compileCapabilityRules,
  enhancedRemedy,
  evaluateCapabilityNeed,
  isCapabilityDenial,
  resolveCapabilitySet,
  type CapabilityId,
  type CapabilityNeed,
  type CapabilityRule,
  type CapabilityVerdict,
  type Fact,
  type Hash,
  type Id,
  type Mode,
  type Platform,
  type Profile,
  type U64,
  type Verdict,
} from '@dsh-plugin-multi-root-workspace/domain'

/** Shared provider brand symbol used by the execution package. */
export const PROVIDER_BRAND = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider')
/** Non-enumerable provider metadata published by the execution package. */
export const PROVIDER_META = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider-meta')

export type ProviderKind = 'fs' | 'sandbox'
export type ProviderImplementation = 'native' | 'enhanced' | 'foreign' | 'unknown'
export type ActivationState = 'absent' | 'pending' | 'assembling' | 'active' | 'refused' | 'inert'
export type HealthState = 'starting' | 'ready' | 'degraded' | 'invalid-composition' | 'unavailable'
export type CompatVerdict = 'supported' | 'incomplete' | 'mixed' | 'unsupported'
export type GateName = 'schema' | 'completeness' | 'evidence' | 'condition' | 'consistency' | 'regression'
export type CapabilityStatus = 'SUPPORTED' | 'CONDITIONAL' | 'UNSUPPORTED' | 'UNVERIFIED'

/** Observable fact about one provider reference. Unknown values are null. */
export type ProviderFact = Readonly<{
  kind: ProviderKind
  implementation: string | null
  branded: boolean | null
  generation: U64 | null
  activation?: Id
  artifact?: Hash
  intact: boolean
  reason?: string
}>

type BrandMeta = Readonly<{
  kind: ProviderKind
  boot: object
  activation: Id
  generation: U64
  artifact: Hash
}>

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
}

function readMeta(value: unknown): BrandMeta | undefined {
  if (!isRecord(value)) return undefined
  const meta = value[PROVIDER_META]
  if (!isRecord(meta)) return undefined
  if (meta.kind !== 'fs' && meta.kind !== 'sandbox') return undefined
  if (!isRecord(meta.boot) && typeof meta.boot !== 'function') return undefined
  if (typeof meta.activation !== 'string' || meta.activation.length === 0) return undefined
  if (typeof meta.generation !== 'string' || meta.generation.length === 0) return undefined
  if (typeof meta.artifact !== 'string' || !/^[0-9a-f]{64}$/u.test(meta.artifact)) return undefined
  return {
    kind: meta.kind,
    boot: meta.boot as object,
    activation: meta.activation as Id,
    generation: meta.generation as U64,
    artifact: meta.artifact as Hash,
  }
}

function looksLikeNativeFs(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.resolve === 'function'
    && typeof value.writeText === 'function'
    && (typeof value.readText === 'function' || typeof value.list === 'function' || typeof value.readBytes === 'function')
}

function looksLikeNativeSandbox(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.confine === 'function'
}

/** Inspect one provider reference without invoking it or serializing internals. */
export function inspectProvider(value: unknown, kind: ProviderKind): ProviderFact {
  if (!isRecord(value)) {
    return {
      kind,
      implementation: null,
      branded: null,
      generation: null,
      intact: false,
      reason: 'provider-missing',
    }
  }
  const brand = value[PROVIDER_BRAND]
  const meta = readMeta(value)
  if (brand !== undefined) {
    if (brand !== kind) {
      return { kind, implementation: 'foreign', branded: false, generation: null, intact: false, reason: 'provider-kind-mismatch' }
    }
    if (meta === undefined || meta.kind !== kind) {
      return { kind, implementation: 'foreign', branded: true, generation: null, intact: false, reason: 'provider-copy' }
    }
    return {
      kind,
      implementation: 'enhanced',
      branded: true,
      generation: meta.generation,
      activation: meta.activation,
      artifact: meta.artifact,
      intact: true,
    }
  }
  if (kind === 'fs' && looksLikeNativeFs(value)) {
    return { kind, implementation: 'native', branded: false, generation: null, intact: true }
  }
  if (kind === 'sandbox' && looksLikeNativeSandbox(value)) {
    return { kind, implementation: 'native', branded: false, generation: null, intact: true }
  }
  return { kind, implementation: 'unknown', branded: null, generation: null, intact: false, reason: 'provider-unknown' }
}

export type ProviderPairOptions = Readonly<{
  requireEnhanced?: boolean
  boot?: object
  activation?: Id
  generation?: U64
  artifact?: Hash
}>

export type ProviderPair = Readonly<{
  kind: 'native' | 'enhanced'
  facts: Readonly<{ fs: ProviderFact; sandbox: ProviderFact }>
}>

/** Validate that the two live providers form one complete, same-generation pair. */
export function validateProviderPair(
  fs: unknown,
  sandbox: unknown,
  options: ProviderPairOptions = {},
): Result<ProviderPair> {
  const fsFact = inspectProvider(fs, 'fs')
  const sandboxFact = inspectProvider(sandbox, 'sandbox')
  const facts = { fs: fsFact, sandbox: sandboxFact }
  const enhancedTouched = fsFact.implementation === 'enhanced' || sandboxFact.implementation === 'enhanced'
    || fsFact.branded === true || sandboxFact.branded === true
    || fsFact.implementation === 'foreign' || sandboxFact.implementation === 'foreign'
  const pairFailure = (code: string, reason: string): Result<ProviderPair> => fail(code, reason, {
    contract: 'TGT-LOCAL-AUTH',
    missing: ['composition.guard'],
    scope: 'host',
    remedy: 'explicitly cold-start the host with a complete same-generation provider pair',
  })
  if (enhancedTouched) {
    if (fsFact.implementation !== 'enhanced' || sandboxFact.implementation !== 'enhanced') {
      return pairFailure('provider-brand-mismatch', 'Enhanced providers must both be branded with this bundle brand')
    }
    const fsMeta = readMeta(fs)!
    const sandboxMeta = readMeta(sandbox)!
    if (fsMeta.boot !== sandboxMeta.boot || fsMeta.activation !== sandboxMeta.activation
      || fsMeta.generation !== sandboxMeta.generation || fsMeta.artifact !== sandboxMeta.artifact) {
      return pairFailure('provider-brand-mismatch', 'Enhanced fs and sandbox providers do not share one boot reference and generation')
    }
    if (options.boot !== undefined && (options.boot !== fsMeta.boot || options.boot !== sandboxMeta.boot)) {
      return pairFailure('provider-brand-mismatch', 'Enhanced provider boot reference differs from the expected boot fact')
    }
    if (options.activation !== undefined && (options.activation !== fsMeta.activation || options.activation !== sandboxMeta.activation)) {
      return pairFailure('provider-brand-mismatch', 'Enhanced provider activation differs from the expected activation')
    }
    if (options.generation !== undefined && (options.generation !== fsMeta.generation || options.generation !== sandboxMeta.generation)) {
      return pairFailure('provider-brand-mismatch', 'Enhanced provider generation differs from the expected generation')
    }
    if (options.artifact !== undefined && (options.artifact !== fsMeta.artifact || options.artifact !== sandboxMeta.artifact)) {
      return pairFailure('provider-brand-mismatch', 'Enhanced provider artifact differs from the expected artifact')
    }
    return ok({ kind: 'enhanced', facts })
  }
  if (fsFact.implementation !== 'native' || sandboxFact.implementation !== 'native') {
    const code = fsFact.implementation === 'native' && sandboxFact.implementation === 'native'
      ? 'invalid-composition'
      : (fsFact.implementation === 'native' || sandboxFact.implementation === 'native' || fsFact.implementation === 'foreign' || sandboxFact.implementation === 'foreign'
        ? 'provider-brand-mismatch'
        : 'invalid-composition')
    return pairFailure(code, 'Native fs and sandbox providers must both be complete native services')
  }
  if (options.requireEnhanced === true) {
    return pairFailure('provider-brand-mismatch', 'Enhanced mode requires the branded same-generation provider pair')
  }
  return ok({ kind: 'native', facts })
}

export type DesiredModeState = Readonly<{ mode: Mode; version: U64; explicit: boolean }>

export type RunningState = Readonly<{
  run: Id
  generation: U64
  activation?: Id
  artifact: Hash
  compositionEpoch: U64
  install?: Hash
  config?: Hash
  connection?: Hash
  exited?: boolean
}>

export type AuthorityState = Readonly<{
  role: 'owner' | 'follower' | 'none'
  gen?: U64
  connected: boolean
}>

export type VerifiedState = Readonly<{
  context: Hash | null
  capabilityEpoch: U64
  enabled: readonly string[]
  missingMandatory?: readonly string[]
  missingOptional?: readonly string[]
}>

export type LifecycleDiagnostic = Readonly<{
  code: string
  message: string
  contract?: string
  scope?: 'operation' | 'root' | 'tool' | 'session' | 'host'
}>

export type ObservedFact = Readonly<{
  effective?: Mode | null
  health?: HealthState
  reason?: string
}>

export type LifecycleInput = Readonly<{
  desired: DesiredModeState
  effective: Mode | null
  activation: ActivationState
  running: RunningState | null
  providers: Readonly<{ fs: unknown; sandbox: unknown }>
  protection?: readonly Protection[]
  verified: VerifiedState
  authority: AuthorityState
  managed?: boolean
  pendingRestart?: boolean
  stagedInstall?: boolean
  pendingIntent?: boolean
  installContinuous?: boolean
  expectedArtifact?: Hash
  expectedGeneration?: U64
  expectedActivation?: Id
  guardIntact?: boolean
  expectedRun?: Id
  expectedBoot?: object
  compositionEpoch?: U64
  lastObserved?: ObservedFact
}>

export type CompositionState = Readonly<{
  desired: DesiredModeState
  effective: Mode | null
  activation: ActivationState
  health: HealthState
  pendingRestart: boolean
  running: RunningState | null
  providers: Readonly<{ fs: ProviderFact; sandbox: ProviderFact }>
  protection: readonly Protection[]
  verified: VerifiedState
  authority: AuthorityState
  intact: boolean
  ready: boolean
  compositionEpoch: U64
  refusal?: Denial
  diagnostics: readonly LifecycleDiagnostic[]
  lastObserved?: ObservedFact
}>

const ZERO_U64 = '0' as U64

const COMPOSITION_FAILURE = {
  contract: 'TGT-LOCAL-AUTH',
  missing: ['composition.guard'],
  scope: 'host' as const,
  remedy: 'explicitly cold-start the host with a complete same-generation provider pair',
}

function lifecycleDenial(code: string, message: string, extra: Partial<Denial> = {}): Denial {
  return {
    code,
    message,
    ...COMPOSITION_FAILURE,
    ...extra,
  }
}

function normalizeProtection(
  protection: readonly Protection[],
  canProtect: boolean,
  reason: string,
): readonly Protection[] {
  return protection.map(row => {
    if (canProtect || row.state !== 'effective') return row
    return { ...row, state: 'unknown' as const, reason }
  })
}

/**
 * Derive composition health, protection projection and restart state from the
 * live provider pair, running instance, epochs and capability facts.
 *
 * The five axes (desired, effective, activation, health, running) remain
 * independently represented. `ready` is derived on every call and is never an
 * authorization ticket.
 */
export function deriveCompositionState(input: LifecycleInput): CompositionState {
  const pair = validateProviderPair(input.providers.fs, input.providers.sandbox, {
    ...(input.expectedBoot === undefined ? {} : { boot: input.expectedBoot }),
    ...(input.expectedActivation === undefined ? {} : { activation: input.expectedActivation }),
    ...(input.expectedGeneration === undefined ? {} : { generation: input.expectedGeneration }),
    ...(input.expectedArtifact === undefined ? {} : { artifact: input.expectedArtifact }),
  })
  const pairFacts = pair.ok ? pair.value.facts : {
    fs: inspectProvider(input.providers.fs, 'fs'),
    sandbox: inspectProvider(input.providers.sandbox, 'sandbox'),
  }
  const diagnostics: LifecycleDiagnostic[] = []
  let health: HealthState = 'starting'
  let invalid = false
  let intact = false
  let refusal: Denial | undefined
  let effective: Mode | null = input.effective
  let lastObserved = input.lastObserved

  const invalidate = (code: string, message: string): void => {
    health = 'invalid-composition'
    invalid = true
    intact = false
    if (effective !== null) lastObserved = { ...(lastObserved ?? {}), effective }
    effective = null
    refusal = lifecycleDenial(code, message)
    diagnostics.push({ code, message, contract: 'TGT-LOCAL-AUTH', scope: 'host' })
  }

  if (!pair.ok) {
    invalidate(pair.error.code, pair.error.message)
  } else {
    intact = true
  }

  if (intact && input.guardIntact === false) {
    invalidate('invalid-composition', 'the running composition lost its entry guard')
  }
  const running = input.running
  if (intact && running !== null) {
    if (input.expectedRun !== undefined && input.expectedRun !== running.run) {
      invalidate('stale-running-instance', 'the running instance belongs to another HostRun')
    } else if (running.exited === true) {
      invalidate('stale-running-instance', 'the running host instance has exited')
    } else if (input.expectedGeneration !== undefined && running.generation !== input.expectedGeneration) {
      invalidate('invalid-composition', 'the running generation does not match the expected boot generation')
    } else if (input.expectedActivation !== undefined && running.activation !== input.expectedActivation) {
      invalidate('invalid-composition', 'the running activation does not match the expected activation')
    } else if (input.expectedArtifact !== undefined && running.artifact !== input.expectedArtifact) {
      invalidate('invalid-composition', 'the running artifact does not match the expected artifact')
    } else if (input.compositionEpoch !== undefined && running.compositionEpoch !== input.compositionEpoch) {
      invalidate('stale-composition', 'the running compositionEpoch is stale')
    }
  }
  if (intact && input.expectedBoot !== undefined && pair.ok && pair.value.kind !== 'enhanced') {
    invalidate('provider-brand-mismatch', 'the expected boot reference requires the same-generation Enhanced pair')
  }
  if (intact && pair.ok && input.effective !== null
    && ((input.effective === 'enhanced') !== (pair.value.kind === 'enhanced'))) {
    invalidate('invalid-composition', 'the declared effective mode differs from the live provider pair')
  }

  let activation = input.activation
  if (input.installContinuous === false) {
    activation = 'inert'
    diagnostics.push({ code: 'installation-continuity-unknown', message: 'installation continuity could not be verified', contract: 'TGT-DISTRIBUTION', scope: 'host' })
  }
  let verified: VerifiedState = {
    ...input.verified,
    enabled: [...input.verified.enabled],
    ...(input.verified.missingMandatory === undefined ? {} : { missingMandatory: [...input.verified.missingMandatory] }),
    ...(input.verified.missingOptional === undefined ? {} : { missingOptional: [...input.verified.missingOptional] }),
  }

  const cleanNative = pair.ok && pair.value.kind === 'native'
    && input.managed !== true
    && (activation === 'absent' || activation === 'inert')

  if (!invalid) {
    if (activation === 'inert') {
      health = 'starting'
      effective = null
    } else if (activation === 'refused') {
      health = 'invalid-composition'
      intact = false
      if (effective !== null) lastObserved = { ...(lastObserved ?? {}), effective }
      effective = null
      refusal = lifecycleDenial('invalid-composition', 'the activation intent was refused')
      diagnostics.push({ code: 'invalid-composition', message: 'the activation intent was refused', contract: 'TGT-LOCAL-AUTH', scope: 'host' })
    } else if (!input.authority.connected || input.authority.role === 'none') {
      health = 'degraded'
      refusal = lifecycleDenial('authority-unavailable', 'the Authority connection is not available')
      diagnostics.push({ code: 'authority-unavailable', message: 'the Authority connection is not available', contract: 'TGT-AUTHORITY', scope: 'host' })
    } else if ((input.verified.missingMandatory?.length ?? 0) > 0) {
      health = 'unavailable'
      refusal = lifecycleDenial('capability-missing', 'mandatory capabilities are not available', {
        missing: [...(input.verified.missingMandatory ?? [])],
        scope: 'operation',
      })
      diagnostics.push({ code: 'capability-missing', message: 'mandatory capabilities are not available', contract: 'TGT-CAPABILITY', scope: 'operation' })
    } else if (cleanNative) {
      health = 'starting'
    } else if (activation === 'pending') {
      if (running !== null && !running.exited && input.effective !== null && pair.ok) {
        health = 'ready'
      } else {
        health = 'starting'
      }
    } else if (activation === 'active') {
      if (running !== null && !running.exited && pair.ok && effective !== null) {
        health = 'ready'
      } else {
        health = 'starting'
      }
    }
  }

  if (health !== 'ready') intact = !invalid ? intact && pair.ok : false
  else intact = true

  if (health === 'degraded' || activation === 'inert' || activation === 'assembling') {
    verified = {
      ...verified,
      context: null,
      enabled: [],
    }
  } else if (invalid) {
    verified = { ...verified, context: null, enabled: [] }
  } else if (input.verified.missingOptional !== undefined && input.verified.missingOptional.length > 0) {
    const absent = new Set(input.verified.missingOptional)
    verified = { ...verified, enabled: verified.enabled.filter(cap => !absent.has(cap)) }
  }
  if (input.verified.missingMandatory !== undefined && input.verified.missingMandatory.length > 0) {
    const absent = new Set(input.verified.missingMandatory)
    verified = { ...verified, enabled: verified.enabled.filter(cap => !absent.has(cap)) }
  }

  const currentEffective = effective
  const pendingRestart = input.pendingRestart !== undefined
    ? input.pendingRestart
    : input.stagedInstall === true
      || input.pendingIntent === true
      || activation === 'pending'
      || (currentEffective !== null && input.desired.mode !== currentEffective)
      || (cleanNative && input.desired.mode !== 'native')

  const canProtect = intact && health === 'ready' && pair.ok && !cleanNative
  const protection = normalizeProtection(
    input.protection ?? [],
    canProtect,
    health === 'invalid-composition' ? 'composition-invalid' : cleanNative ? 'not-activated' : 'composition-not-ready',
  )

  return {
    desired: input.desired,
    effective,
    activation,
    health,
    pendingRestart,
    running,
    providers: pairFacts,
    protection,
    verified,
    authority: input.authority,
    intact,
    ready: health === 'ready',
    compositionEpoch: input.compositionEpoch ?? ZERO_U64,
    ...(refusal === undefined ? {} : { refusal }),
    diagnostics,
    ...(lastObserved === undefined ? {} : { lastObserved }),
  }
}

/* -------------------------------------------------------------------------- */
/* Run binding and epochs                                                     */
/* -------------------------------------------------------------------------- */

export type RunBindingInput = Readonly<{
  profile: Profile
  hostRun?: Id
  role: 'owner' | 'follower' | 'none'
  install: Hash
  artifact: Hash
  config?: Hash
  connection?: Hash
  authorityGeneration: U64
  providers: Readonly<{ fs: unknown; sandbox: unknown }>
  guardIntact: boolean
  activation?: Id
  generation?: U64
  platform?: Platform
}>

export type RunBinding = Readonly<{
  profile: Profile
  hostRun: Id
  role: 'owner' | 'follower' | 'none'
  install: Hash
  artifact: Hash
  config: Hash
  connection: Hash
  authorityGeneration: U64
  providers: Readonly<{ fs: ProviderFact; sandbox: ProviderFact }>
  guardIntact: boolean
  activation?: Id
  generation?: U64
  platform: Platform
  compositionHash: Hash
  compositionEpoch: U64
  capabilityEpoch: U64
}>

const providerRefs = new WeakMap<object, string>()
let providerRefCounter = 0

function providerRef(value: unknown): string {
  if (!isRecord(value)) return 'absent'
  const existing = providerRefs.get(value)
  if (existing !== undefined) return existing
  providerRefCounter += 1
  const created = `provider-${providerRefCounter}`
  providerRefs.set(value, created)
  return created
}

function nextEpoch(value: U64 | undefined): U64 {
  let parsed: bigint
  try {
    parsed = BigInt(value ?? '0')
  } catch {
    parsed = 0n
  }
  return `${parsed + 1n}` as U64
}

function defaultPlatformOf(): Platform {
  if (process.platform === 'win32') return 'win32'
  if (process.platform === 'darwin') return 'darwin'
  return 'linux'
}

function bindingIdentity(binding: {
  profile: Profile
  hostRun: Id
  install: Hash
  artifact: Hash
  providers: Readonly<{ fs: ProviderFact; sandbox: ProviderFact }>
  guardIntact: boolean
  activation?: Id
  generation?: U64
  fsRef: string
  sandboxRef: string
}): Hash {
  return sha256Hex(canonicalJson({
    profile: binding.profile,
    hostRun: binding.hostRun,
    install: binding.install,
    artifact: binding.artifact,
    providers: {
      fs: {
        implementation: binding.providers.fs.implementation,
        branded: binding.providers.fs.branded,
        generation: binding.providers.fs.generation ?? null,
        activation: binding.providers.fs.activation ?? null,
        artifact: binding.providers.fs.artifact ?? null,
        intact: binding.providers.fs.intact,
        ref: binding.fsRef,
      },
      sandbox: {
        implementation: binding.providers.sandbox.implementation,
        branded: binding.providers.sandbox.branded,
        generation: binding.providers.sandbox.generation ?? null,
        activation: binding.providers.sandbox.activation ?? null,
        artifact: binding.providers.sandbox.artifact ?? null,
        intact: binding.providers.sandbox.intact,
        ref: binding.sandboxRef,
      },
    },
    guardIntact: binding.guardIntact,
    activation: binding.activation ?? null,
    generation: binding.generation ?? null,
  }))
}

/**
 * Create the per-HostRun binding used for capability resolution and stamp
 * validation. Epochs advance only when their input facts change.
 */
export function createRunBinding(input: RunBindingInput, previous?: RunBinding): Result<RunBinding> {
  const hostRun = input.hostRun ?? input.profile.run
  if (hostRun !== input.profile.run) {
    return fail('host-run-mismatch', 'hostRun must equal the bound Profile run', {
      contract: 'TGT-HOST',
      scope: 'host',
      remedy: 'resolve the Profile and live Session in one HostRun',
    })
  }
  const pair = validateProviderPair(input.providers.fs, input.providers.sandbox, {
    ...(input.activation === undefined ? {} : { activation: input.activation }),
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
  })
  const pairFacts = pair.ok ? pair.value.facts : {
    fs: inspectProvider(input.providers.fs, 'fs'),
    sandbox: inspectProvider(input.providers.sandbox, 'sandbox'),
  }
  const providers = { fs: pairFacts.fs, sandbox: pairFacts.sandbox }
  const fsRef = providerRef(input.providers.fs)
  const sandboxRef = providerRef(input.providers.sandbox)
  const base = {
    profile: input.profile,
    hostRun,
    role: input.role,
    install: input.install,
    artifact: input.artifact,
    config: input.config ?? sha256Hex('config:' + input.profile.id),
    connection: input.connection ?? sha256Hex('connection:' + input.profile.id),
    authorityGeneration: input.authorityGeneration,
    providers,
    guardIntact: input.guardIntact && pair.ok,
    ...(input.activation === undefined ? {} : { activation: input.activation }),
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    platform: input.platform ?? defaultPlatformOf(),
  }
  const compositionHash = bindingIdentity({ ...base, fsRef, sandboxRef })
  const compositionChanged = previous !== undefined && (
    previous.compositionHash !== compositionHash
      || previous.guardIntact !== base.guardIntact
      || previous.activation !== base.activation
      || previous.generation !== base.generation
  )
  const capabilityChanged = previous !== undefined && (
    compositionChanged
      || previous.config !== base.config
      || previous.connection !== base.connection
      || previous.authorityGeneration !== base.authorityGeneration
      || previous.platform !== base.platform
  )
  const compositionEpoch = previous === undefined
    ? ('1' as U64)
    : compositionChanged ? nextEpoch(previous.compositionEpoch) : previous.compositionEpoch
  const capabilityEpoch = previous === undefined
    ? ('1' as U64)
    : capabilityChanged ? nextEpoch(previous.capabilityEpoch) : previous.capabilityEpoch
  return ok({ ...base, compositionHash, compositionEpoch, capabilityEpoch })
}

/** Compare the identity-defining fields of two run bindings. */
export function sameRunBinding(left: RunBinding, right: RunBinding): boolean {
  return left.profile.id === right.profile.id
    && left.profile.store === right.profile.store
    && left.hostRun === right.hostRun
    && left.role === right.role
    && left.install === right.install
    && left.artifact === right.artifact
    && left.config === right.config
    && left.connection === right.connection
    && left.authorityGeneration === right.authorityGeneration
    && left.compositionHash === right.compositionHash
    && left.compositionEpoch === right.compositionEpoch
    && left.capabilityEpoch === right.capabilityEpoch
    && left.guardIntact === right.guardIntact
}

export type StampExpectation = Readonly<{
  gen?: U64
  rev?: U64
  incarnations?: readonly Id[]
  registration?: U64
}>

/** Reject stamps computed from a previous composition or capability epoch. */
export function validateRunStamp(
  stamp: Stamp,
  binding: RunBinding,
  expectation: StampExpectation = {},
): Result<true> {
  if (stamp.hostRun !== binding.hostRun) {
    return fail('session-stale', 'the admission stamp belongs to another HostRun', {
      contract: 'TGT-LOCAL-AUTH',
      scope: 'session',
    })
  }
  if (stamp.composition !== binding.compositionHash || stamp.compositionEpoch !== binding.compositionEpoch) {
    return fail('stale-composition', 'the admission stamp was computed from a previous composition', {
      contract: 'TGT-LOCAL-AUTH',
      scope: 'host',
      remedy: 're-admit the call against the current composition binding',
    })
  }
  if (expectation.gen !== undefined && stamp.gen !== expectation.gen) {
    return fail('authority-changed', 'the admission stamp belongs to a previous Authority generation', {
      contract: 'TGT-AUTHORITY',
      scope: 'host',
    })
  }
  if (stamp.capabilityEpoch !== binding.capabilityEpoch) {
    return fail('stale-authorization', 'the admission stamp was computed from previous capability evidence', {
      contract: 'TGT-LOCAL-AUTH',
      scope: 'host',
    })
  }
  if (expectation.rev !== undefined && stamp.rev !== expectation.rev) {
    return fail('stale-authorization', 'the admission stamp revision is stale', { contract: 'TGT-AUTHORITY', scope: 'host' })
  }
  if (expectation.registration !== undefined && stamp.registration !== expectation.registration) {
    return fail('stale-authorization', 'the admission stamp registration is stale', { contract: 'TGT-LOCAL-AUTH', scope: 'host' })
  }
  if (expectation.incarnations !== undefined
    && (expectation.incarnations.length !== stamp.incarnations.length
      || expectation.incarnations.some((id, index) => stamp.incarnations[index] !== id))) {
    return fail('stale-authorization', 'the admission stamp incarnations changed', { contract: 'TGT-AUTHORITY', scope: 'host' })
  }
  return ok(true)
}

/* -------------------------------------------------------------------------- */
/* Capability catalogue gates and resolver                                    */
/* -------------------------------------------------------------------------- */

export type CapabilityDefinition = Readonly<{
  id: CapabilityId
  guarantee: string
  owner: string
  kind: 'mandatory' | 'optional' | 'operation'
  platforms: readonly Platform[]
  nativeProof: boolean
}>

export type CapabilityEvidenceRecord = Readonly<{
  id: Id
  report: Hash
  revision: string
  contexts: readonly Id[]
  caps: readonly CapabilityId[]
  scope: 'portable' | 'native'
  cases: readonly Id[]
  negative: readonly Id[]
  result: 'pass' | 'partial' | 'fail' | 'not-run'
}>

export type CapabilityCatalog = Readonly<{
  schema: 1
  contexts?: readonly Id[]
  definitions: readonly CapabilityDefinition[]
  rules: readonly CapabilityRule[]
  evidence?: readonly CapabilityEvidenceRecord[]
}>

export type SixGateInput = Readonly<{
  catalog: CapabilityCatalog
  context: Id
  need: CapabilityNeed
  facts: Readonly<Partial<Record<Fact, boolean>>>
  baseline?: Readonly<Record<string, string>>
  approvedChanges?: readonly string[]
  modeRemedy?: Parameters<typeof enhancedRemedy>[0]
  correlation?: Id
}>

export type GateOutcome = Readonly<{ ok: boolean; code?: string; reason?: string }>

export type SixGateResult = Readonly<{
  ok: boolean
  gates: Readonly<Record<GateName, GateOutcome>>
  available: ReadonlySet<CapabilityId>
  verdicts: ReadonlyMap<CapabilityId, CapabilityVerdict>
  missingMandatory: readonly CapabilityId[]
  missingOptional: readonly CapabilityId[]
  denial?: Denial
}>

const CAPABILITY_ID = /^[a-z][a-z0-9]*([.][a-z][a-z0-9]*)+$/u
const SHA256 = /^[0-9a-f]{64}$/u
const PLATFORMS: readonly Platform[] = ['darwin', 'linux', 'win32']

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function evidenceValid(evidence: CapabilityEvidenceRecord): boolean {
  return isText(evidence.id)
    && typeof evidence.report === 'string' && SHA256.test(evidence.report)
    && isText(evidence.revision)
    && Array.isArray(evidence.contexts) && evidence.contexts.length > 0 && evidence.contexts.every(isText)
    && Array.isArray(evidence.caps) && evidence.caps.length > 0 && evidence.caps.every(isText)
    && (evidence.scope === 'portable' || evidence.scope === 'native')
    && Array.isArray(evidence.cases) && evidence.cases.length > 0 && evidence.cases.every(isText)
    && Array.isArray(evidence.negative) && evidence.negative.length > 0 && evidence.negative.every(isText)
    && (evidence.result === 'pass' || evidence.result === 'partial' || evidence.result === 'fail' || evidence.result === 'not-run')
}

function verdictOf(
  resolved: ReadonlyMap<CapabilityId, CapabilityVerdict>,
  cap: CapabilityId,
): CapabilityStatus {
  const verdict = resolved.get(cap)
  if (verdict === undefined) return 'UNVERIFIED'
  if (verdict.status === 'supported') return 'SUPPORTED'
  if (verdict.status === 'conditional') return 'CONDITIONAL'
  if (verdict.status === 'unsupported') return 'UNSUPPORTED'
  return 'UNVERIFIED'
}

function evidenceFailure(
  rules: readonly CapabilityRule[],
  context: Id,
  evidence: readonly CapabilityEvidenceRecord[] | undefined,
): string | undefined {
  const byId = new Map((evidence ?? []).map(record => [record.id, record]))
  for (const rule of rules) {
    if (!rule.contexts.includes(context)) continue
    if (rule.verdict.status !== 'SUPPORTED' && rule.verdict.status !== 'CONDITIONAL') continue
    for (const id of rule.verdict.evidence) {
      const record = byId.get(id)
      if (record === undefined) return `evidence ${id} is missing for ${rule.cap}`
      if (!evidenceValid(record)) return `evidence ${id} is malformed`
      if (record.result !== 'pass') return `evidence ${id} result is ${record.result}`
      if (!record.contexts.includes(context)) return `evidence ${id} does not cover context ${context}`
      if (!record.caps.includes(rule.cap)) return `evidence ${id} does not cover ${rule.cap}`
    }
  }
  return undefined
}

function baselineDirection(before: string, after: CapabilityStatus): 'upgrade' | 'downgrade' | undefined {
  const rank: Record<string, number> = { UNSUPPORTED: 0, UNVERIFIED: 1, CONDITIONAL: 2, SUPPORTED: 3 }
  const left = rank[before]
  const right = rank[after]
  if (left === undefined || right === undefined) return 'upgrade'
  if (right > left && after === 'SUPPORTED') return 'upgrade'
  if (right < left && (before === 'SUPPORTED' || before === 'CONDITIONAL')) return 'downgrade'
  if (right > left) return 'upgrade'
  return undefined
}

/**
 * Evaluate all six frozen gates for one operation capability need. The gates
 * never manufacture support: missing evidence, unknown conditions, incomplete
 * definitions and unapproved baseline changes fail closed.
 */
export function evaluateSixGates(input: SixGateInput): SixGateResult {
  const gates: Record<GateName, GateOutcome> = {
    schema: { ok: true },
    completeness: { ok: true },
    evidence: { ok: true },
    condition: { ok: true },
    consistency: { ok: true },
    regression: { ok: true },
  }
  const catalog = input.catalog
  const schemaProblems: string[] = []
  if (catalog === null || typeof catalog !== 'object' || catalog.schema !== 1) schemaProblems.push('catalog schema must be 1')
  if (!Array.isArray(catalog?.definitions) || catalog.definitions.length === 0) schemaProblems.push('definitions must be non-empty')
  if (!Array.isArray(catalog?.rules)) schemaProblems.push('rules must be an array')
  if (catalog?.contexts !== undefined && (!Array.isArray(catalog.contexts) || catalog.contexts.length === 0 || new Set(catalog.contexts).size !== catalog.contexts.length)) {
    schemaProblems.push('contexts must be a unique non-empty array')
  }
  if (!schemaProblems.some(problem => problem.startsWith('definitions') || problem.startsWith('rules'))) {
    const seenDefinitions = new Set<string>()
    for (const definition of catalog.definitions) {
      if (!isText(definition.id) || !CAPABILITY_ID.test(definition.id)) schemaProblems.push(`invalid definition id ${String(definition.id)}`)
      if (seenDefinitions.has(definition.id)) schemaProblems.push(`duplicate definition ${definition.id}`)
      seenDefinitions.add(definition.id)
      if (!isText(definition.guarantee) || !isText(definition.owner)) schemaProblems.push(`definition ${definition.id} lacks guarantee or owner`)
      if (definition.kind !== 'mandatory' && definition.kind !== 'optional' && definition.kind !== 'operation') schemaProblems.push(`definition ${definition.id} has invalid kind`)
      if (!Array.isArray(definition.platforms) || definition.platforms.length === 0 || definition.platforms.some(platform => !PLATFORMS.includes(platform))) {
        schemaProblems.push(`definition ${definition.id} has invalid platforms`)
      }
      if (typeof definition.nativeProof !== 'boolean') schemaProblems.push(`definition ${definition.id} has invalid nativeProof`)
    }
    for (const record of catalog.evidence ?? []) {
      if (!evidenceValid(record)) schemaProblems.push(`evidence ${String(record?.id)} is malformed`)
    }
  }
  const compiled = compileCapabilityRules(catalog?.rules ?? [], input.context)
  if (!compiled.ok) schemaProblems.push(compiled.error.message)
  if (schemaProblems.length > 0) {
    gates.schema = { ok: false, code: 'invalid-capability-registry', reason: schemaProblems[0]! }
  }
  const compiledMap: ReadonlyMap<CapabilityId, Verdict> = compiled.ok ? compiled.value : new Map()

  const definitionsById = new Map((catalog?.definitions ?? []).map(definition => [definition.id, definition]))
  if (gates.schema.ok) {
    const missingDefs: string[] = []
    for (const cap of input.need.all) if (!definitionsById.has(cap)) missingDefs.push(cap)
    for (const entry of input.need.extra) for (const cap of entry.require) if (!definitionsById.has(cap)) missingDefs.push(cap)
    for (const definition of catalog.definitions) {
      if (definition.kind === 'mandatory' && !compiledMap.has(definition.id)) missingDefs.push(definition.id)
    }
    if (missingDefs.length > 0) {
      gates.completeness = {
        ok: false,
        code: 'capability-definition-missing',
        reason: `missing capability definitions: ${[...new Set(missingDefs)].join(', ')}`,
      }
    }
  }

  if (gates.schema.ok) {
    const failure = evidenceFailure(catalog.rules, input.context, catalog.evidence)
    if (failure !== undefined) gates.evidence = { ok: false, code: 'capability-evidence-missing', reason: failure }
  }

  let available = new Set<CapabilityId>()
  let verdicts: ReadonlyMap<CapabilityId, CapabilityVerdict> = new Map()
  let missingMandatory: CapabilityId[] = []
  let missingOptional: CapabilityId[] = []
  let conditionDenial: Denial | undefined
  if (gates.schema.ok && gates.evidence.ok) {
    const resolved = resolveCapabilitySet(catalog.rules, input.context, input.facts)
    if (!resolved.ok) {
      gates.condition = { ok: false, code: 'capability-condition-unavailable', reason: resolved.error.message }
    } else {
      available = new Set(resolved.value.available)
      verdicts = resolved.value.verdicts
      for (const definition of catalog.definitions) {
        if (available.has(definition.id)) continue
        if (definition.kind === 'mandatory') missingMandatory.push(definition.id)
        else if (definition.kind === 'optional' && compiledMap.has(definition.id)) missingOptional.push(definition.id)
      }
      const correlation = input.correlation ?? ('00000000-0000-4000-8000-000000000001' as Id)
      const needResult = evaluateCapabilityNeed(input.need, available, input.facts, {
        correlation,
        ...(input.modeRemedy === undefined ? {} : { modeRemedy: input.modeRemedy }),
      })
      if (!needResult.ok) {
        const error = needResult.error
        const missingCaps = isCapabilityDenial(error) ? error.missing : []
        const unproven = missingCaps.some(cap => verdicts.get(cap as CapabilityId)?.reason === 'condition-unavailable')
        const code = unproven ? 'capability-condition-unavailable' : error.code
        conditionDenial = isCapabilityDenial(error)
          ? {
              code,
              message: error.message,
              contract: error.contract,
              missing: error.missing,
              scope: error.scope,
              remedy: error.remedy,
              correlation: error.correlation,
              ...(error.requiredMode === undefined ? {} : { requiredMode: error.requiredMode }),
            }
          : { code, message: error.message, contract: input.need.contract }
        gates.condition = { ok: false, code, reason: error.message }
      }
    }
  }

  if (gates.schema.ok) {
    if (missingMandatory.length > 0) {
      gates.consistency = {
        ok: false,
        code: 'capability-missing',
        reason: `mandatory capabilities unavailable: ${missingMandatory.join(', ')}`,
      }
    }
  }

  if (gates.schema.ok && input.baseline !== undefined) {
    const approved = new Set(input.approvedChanges ?? [])
    for (const [rawCap, beforeStatus] of Object.entries(input.baseline)) {
      if (!CAPABILITY_ID.test(rawCap)) continue
      const cap = rawCap as CapabilityId
      const after = verdictOf(verdicts, cap)
      const direction = baselineDirection(beforeStatus, after)
      if (direction === undefined) continue
      if (!approved.has(rawCap) && !approved.has(`${rawCap}:${direction}`)) {
        gates.regression = {
          ok: false,
          code: 'capability-regression',
          reason: `${rawCap} ${direction} from ${beforeStatus} to ${after} lacks an approved change`,
        }
        break
      }
    }
  }

  const ok = Object.values(gates).every(gate => gate.ok)
  const firstFailure = (Object.entries(gates) as Array<[GateName, GateOutcome]>).find(([, gate]) => !gate.ok)
  let denial: Denial | undefined = conditionDenial
  if (!ok && denial === undefined && firstFailure !== undefined) {
    const code = firstFailure[1].code ?? 'capability-gate-failed'
    denial = {
      code,
      message: firstFailure[1].reason ?? 'capability gate failed',
      contract: input.need.contract,
      ...(missingMandatory.length > 0 ? { missing: missingMandatory } : {}),
      ...(gates.condition.ok ? { scope: input.need.denialScope } : {}),
      remedy: 'verify the required capabilities and evidence for this exact host context',
      ...(input.correlation === undefined ? {} : { correlation: input.correlation }),
    }
  }
  if (!ok && denial !== undefined) {
    denial = { ...denial, ...(firstFailure?.[1].code === undefined ? {} : { code: firstFailure[1].code }) }
  }
  if (denial !== undefined && denial.code === 'capability-missing' && denial.scope === 'host') {
    denial = { ...denial, code: 'capability-unsupported-on-host' }
  }
  return {
    ok,
    gates,
    available,
    verdicts,
    missingMandatory,
    missingOptional,
    ...(denial === undefined ? {} : { denial }),
  }
}

export type CapabilityResolverInput = Readonly<{
  catalog: CapabilityCatalog
  binding: RunBinding
  context?: Id
  baseline?: Readonly<Record<string, string>>
  approvedChanges?: readonly string[]
}>

export type CapabilityResolverRequireInput = Readonly<{
  operation: string
  contract: string
  call: Id
  need: CapabilityNeed
  facts: Readonly<Partial<Record<Fact, boolean>>>
  context?: Id
  stamps?: readonly Stamp[]
  expectation?: StampExpectation
  probes?: Readonly<{ freshness?: 'fresh' | 'stale' | 'unknown' }>
}>

export interface CapabilityResolver {
  readonly key: string
  compile(context?: Id): Result<ReadonlyMap<CapabilityId, CapabilityVerdict>>
  narrow(input: { facts: Readonly<Partial<Record<Fact, boolean>>> }): Result<ReadonlySet<CapabilityId>>
  require(input: CapabilityResolverRequireInput): Result<ReadonlySet<CapabilityId>>
  invalidate(reason?: string): void
  cacheSize(): number
}

/**
 * Capability resolver keyed by exact context, HostRun, composition and
 * capability epochs and Authority generation. Any binding change clears cached
 * verdicts immediately.
 */
export function createCapabilityResolver(input: CapabilityResolverInput): CapabilityResolver {
  // Cache only the static certificate ceiling. A probe result belongs to one
  // call, even when the same binding and capability epoch remain live.
  const cache = new Map<Id, ReadonlySet<CapabilityId>>()
  const binding = input.binding
  const key = `${binding.hostRun}:${binding.compositionEpoch}:${binding.capabilityEpoch}:${binding.authorityGeneration}`
  const contextId = () => input.context ?? input.binding.profile.id
  let retired = false
  const stale = () => fail<never>('stale-composition', 'the capability binding has ended')
  const resolver: CapabilityResolver = {
    get key() { return key },
    compile(context = contextId()) {
      if (retired) return stale()
      const compiled = compileCapabilityRules(input.catalog.rules, context)
      if (!compiled.ok) return fail('invalid-capability-registry', 'capability rules are invalid for this context')
      const verdicts = new Map<CapabilityId, CapabilityVerdict>()
      for (const [cap, verdict] of compiled.value) {
        verdicts.set(cap, verdict.status === 'SUPPORTED'
          ? { status: 'supported' }
          : verdict.status === 'CONDITIONAL'
            ? { status: 'conditional', reason: 'condition-unavailable' }
            : verdict.status === 'UNSUPPORTED'
              ? { status: 'unsupported', reason: verdict.basis }
              : { status: 'unverified', reason: verdict.gap })
      }
      return ok(verdicts)
    },
    narrow({ facts }: { facts: Readonly<Partial<Record<Fact, boolean>>> }) {
      if (retired) return stale()
      let ceiling = cache.get(contextId())
      if (ceiling === undefined) {
        const compiled = resolver.compile()
        if (!compiled.ok) return compiled
        ceiling = new Set([...compiled.value].filter(([, verdict]) =>
          verdict.status === 'supported' || verdict.status === 'conditional').map(([cap]) => cap))
        cache.set(contextId(), ceiling)
      }
      const resolved = resolveCapabilitySet(input.catalog.rules, contextId(), facts)
      if (!resolved.ok) return fail('invalid-capability-registry', resolved.error.message)
      const checked = evidenceFailure(input.catalog.rules, contextId(), input.catalog.evidence)
      const available = new Set<CapabilityId>()
      if (checked === undefined) for (const cap of resolved.value.available) {
        if (ceiling.has(cap)) available.add(cap)
      }
      return ok(available)
    },
    require(requireInput) {
      if (retired) return stale()
      if (requireInput.probes?.freshness !== undefined && requireInput.probes.freshness !== 'fresh') {
        return fail('capability-condition-unavailable', 'capability probes are not fresh', {
          contract: requireInput.contract,
          scope: requireInput.need.denialScope,
        })
      }
      for (const stamp of requireInput.stamps ?? []) {
        const checked = validateRunStamp(stamp, binding, requireInput.expectation)
        if (!checked.ok) return checked as Result<never>
      }
      const context = contextId()
      if (requireInput.context !== undefined && requireInput.context !== context) {
        return fail('stale-composition', 'capability context differs from the bound Host')
      }
      const gates = evaluateSixGates({
        catalog: input.catalog,
        context,
        need: requireInput.need,
        facts: requireInput.facts,
        ...(input.baseline === undefined ? {} : { baseline: input.baseline }),
        ...(input.approvedChanges === undefined ? {} : { approvedChanges: input.approvedChanges }),
        correlation: requireInput.call,
      })
      if (!gates.ok) {
        const error = gates.denial ?? {
          code: 'capability-gate-failed',
          message: 'capability gates rejected the operation',
          contract: requireInput.contract,
        }
        return fail(error.code, error.message, error)
      }
      return ok(gates.available)
    },
    invalidate(reason) {
      if (reason === 'binding-change') retired = true
      cache.clear()
    },
    cacheSize() {
      return cache.size
    },
  }
  return resolver
}

/* -------------------------------------------------------------------------- */
/* Admission gate                                                             */
/* -------------------------------------------------------------------------- */

export type ManagedCallInput = Readonly<{
  boundCapabilities?: Readonly<{ catalog: CapabilityCatalog; resolver: CapabilityResolver; context: Id; correlation: Id; requirements?: readonly CapabilityNeed[] }>
  live: LifecycleInput
  cached?: CompositionState
  stamp?: Stamp
  binding?: RunBinding
  expectation?: StampExpectation
  context?: Id
  need?: CapabilityNeed
  catalog?: CapabilityCatalog
  facts?: Readonly<Partial<Record<Fact, boolean>>>
  capability?: {
    available: ReadonlySet<string>
  }
  authorization?: Pick<Admission, 'call' | 'stamps' | 'snapshot'>
  invocationCall?: Id
  probes?: Readonly<{ freshness?: 'fresh' | 'stale' | 'unknown' }>
  correlation?: Id
}>

export type ManagedCallDecision = Readonly<{
  state: CompositionState
  proceed: 'admit'
  reason: string
}>

const ADMISSION_REQUIRED = {
  contract: 'TGT-LOCAL-AUTH',
  scope: 'operation' as const,
  remedy: 'obtain a live Authority admission for this exact invocation',
}

/**
 * Recompute the live composition state and verify that this call may enter
 * Authority admission. A cached Ready flag never authorizes anything; the
 * caller still needs a current, matching Authority admission.
 */
export function gateManagedCall(input: ManagedCallInput): Result<ManagedCallDecision> {
  const state = deriveCompositionState(input.live)
  if (!state.intact || state.health === 'invalid-composition') {
    const error = state.refusal ?? lifecycleDenial('invalid-composition', 'the live composition is invalid')
    return fail(error.code, error.message, error)
  }
  if (state.health === 'degraded' || !state.authority.connected || state.authority.role === 'none') {
    return fail('authority-unavailable', 'the Authority connection is not live', {
      contract: 'TGT-AUTHORITY',
      scope: 'host',
    })
  }
  if (state.health === 'unavailable') {
    return fail(state.refusal?.code ?? 'capability-missing', state.refusal?.message ?? 'mandatory capabilities are unavailable', {
      contract: 'TGT-CAPABILITY',
      scope: 'operation',
    })
  }
  if (state.health === 'starting') {
    return fail('invalid-composition', 'managed entry is not open before the live composition is verified', {
      ...COMPOSITION_FAILURE,
    })
  }
  if (input.binding !== undefined && input.stamp !== undefined) {
    const checked = validateRunStamp(input.stamp, input.binding, input.expectation)
    if (!checked.ok) return checked as Result<never>
  }
  const bound = input.boundCapabilities
  if (bound && ((input.context !== undefined && input.context !== bound.context) ||
    (input.catalog !== undefined && input.catalog !== bound.catalog))) {
    return fail('stale-composition', 'capability evidence differs from the bound Host')
  }
  if (input.need && input.probes?.freshness !== undefined && input.probes.freshness !== 'fresh') {
    return fail('capability-condition-unavailable', 'capability probes are stale', {
      contract: input.need.contract,
      scope: input.need.denialScope,
    })
  }
  if (bound && input.need) {
    const required = bound.requirements?.find(row => row.operation === input.need!.operation)
    if (bound.requirements && (!required || canonicalJson(required) !== canonicalJson(input.need))) {
      return fail('capability-condition-unavailable', 'operation differs from installed requirements')
    }
    const checked = bound.resolver.require({
      operation: input.need.operation, contract: input.need.contract, need: input.need,
      call: bound.correlation,
      context: bound.context, facts: input.facts ?? {},
    })
    if (!checked.ok) return checked
  } else if (input.catalog !== undefined && input.need !== undefined) {
    const facts = input.facts ?? {}
    const gates = evaluateSixGates({
      catalog: input.catalog,
      context: input.context ?? input.binding?.profile.id ?? input.live.desired.version as unknown as Id,
      need: input.need,
      facts,
      ...(input.correlation === undefined ? {} : { correlation: input.correlation }),
    })
    if (!gates.ok) {
      const error = gates.denial ?? { code: 'capability-gate-failed', message: 'capability gates failed' }
      return fail(error.code, error.message, error)
    }
  } else if (input.need !== undefined) {
    if (input.capability === undefined) {
      return fail('capability-condition-unavailable', 'capability availability was not resolved from live evidence', {
        contract: input.need.contract,
        scope: input.need.denialScope,
      })
    }
    const missing = [...input.need.all].filter(cap => !input.capability!.available.has(cap))
    if (missing.length > 0) {
      return fail(input.need.denialScope === 'host' ? 'capability-unsupported-on-host' : 'capability-missing',
        'the operation requires unavailable capabilities', {
          contract: input.need.contract,
          missing,
          scope: input.need.denialScope,
        })
    }
  }
  if (input.authorization === undefined) {
    return fail('admission-required', 'Ready and composition health do not authorize an invocation', ADMISSION_REQUIRED)
  }
  if (input.invocationCall !== undefined && input.authorization.call !== input.invocationCall) {
    return fail('stale-authorization', 'the Authority admission belongs to another invocation', ADMISSION_REQUIRED)
  }
  if (input.stamp !== undefined && !input.authorization.stamps.some(stamp => stamp.hostRun === input.stamp!.hostRun
    && stamp.compositionEpoch === input.stamp!.compositionEpoch && stamp.capabilityEpoch === input.stamp!.capabilityEpoch)) {
    return fail('stale-authorization', 'the Authority admission does not contain a matching stamp', ADMISSION_REQUIRED)
  }
  return ok({ state, proceed: 'admit', reason: 'live composition verified; continue with Authority admission' })
}

/* -------------------------------------------------------------------------- */
/* Installation, dialect and rollback helpers                                 */
/* -------------------------------------------------------------------------- */

export type InstallationInput = Readonly<{
  versions: Readonly<Record<string, string | undefined>>
  required: readonly string[]
  optional?: readonly string[]
  allowlist: readonly string[]
}>

export type InstallationReport = Readonly<{
  verdict: CompatVerdict
  release: string | undefined
  packages: readonly { name: string; version: string | undefined; required: boolean }[]
  message: string
}>

/** Classify one resolved installation against an exact release allowlist. */
export function classifyInstallationVersions(input: InstallationInput): InstallationReport {
  const names = [...input.required, ...(input.optional ?? [])]
  const packages = names.map(name => ({
    name,
    version: input.versions[name],
    required: input.required.includes(name),
  }))
  const missing = packages.filter(entry => entry.required && entry.version === undefined)
  if (missing.length > 0) {
    return { verdict: 'incomplete', release: undefined, packages, message: `missing required packages: ${missing.map(entry => entry.name).join(', ')}` }
  }
  const releases = [...new Set(packages.flatMap(entry => entry.version === undefined ? [] : [entry.version]))].sort()
  if (releases.length > 1) {
    return { verdict: 'mixed', release: undefined, packages, message: `mixed releases: ${releases.join(', ')}` }
  }
  const release = releases[0]
  if (release === undefined) {
    return { verdict: 'incomplete', release: undefined, packages, message: 'no package version could be read' }
  }
  if (!input.allowlist.includes(release)) {
    return { verdict: 'unsupported', release, packages, message: `release ${release} is not on the exact allowlist` }
  }
  return { verdict: 'supported', release, packages, message: `release ${release} is supported` }
}

export type InstallationContinuityInput = Readonly<{
  expectedInstall: Hash
  observedInstall: Hash | null
  uniqueInstallation: boolean
  uninstalledMarker: boolean
  aliasCopies?: number
  explicitConfirmation?: boolean
}>

export type InstallationContinuity = 'continuous' | 'unknown' | 'replaced'

/** Decide whether an installation is the same continuously verified instance. */
export function classifyInstallationContinuity(input: InstallationContinuityInput): InstallationContinuity {
  if (input.expectedInstall === input.observedInstall
    && input.uniqueInstallation
    && (input.aliasCopies ?? 0) === 0
    && !input.uninstalledMarker) return 'continuous'
  if (input.observedInstall === null || !input.uniqueInstallation || (input.aliasCopies ?? 0) > 0) return 'unknown'
  return 'replaced'
}

export type RollbackVector = 'compatible' | 'incompatible' | 'unknown'

export type RollbackCompatibilityInput = Readonly<{
  storage: RollbackVector
  authSemantics: RollbackVector
  protocol: RollbackVector
  activation: RollbackVector
}>

/** Four-dimensional rollback compatibility; unknown or incompatible rejects. */
export function evaluateRollbackCompatibility(input: RollbackCompatibilityInput): Result<true> {
  const rejected = (Object.entries(input) as Array<[string, RollbackVector]>)
    .filter(([, value]) => value !== 'compatible')
  if (rejected.length > 0) {
    return fail('rollback-incompatible', 'the candidate is not compatible on all four dimensions', {
      contract: 'TGT-DISTRIBUTION',
      scope: 'host',
      remedy: 'keep the current composition and resolve incompatible or unknown dimensions explicitly',
    })
  }
  return ok(true)
}

export type DialectProbeInput = Readonly<{
  platform: Platform
  dialect: 'seatbelt' | 'bwrap' | 'landlock' | 'windows-acl' | 'windows-job' | 'unknown'
  runnerAvailable: boolean
  argsRecognized: boolean
  canSubtractDenies: boolean
  fullAccess: boolean
}>

export type DialectVerdict = Readonly<{
  status: 'SUPPORTED' | 'UNSUPPORTED' | 'UNVERIFIED'
  reason?: string
}>

/** Honest per-platform dialect support verdict; never promotes an unknown runner. */
export function classifyDialect(input: DialectProbeInput): DialectVerdict {
  if (input.dialect === 'unknown' || !input.argsRecognized) {
    return { status: 'UNSUPPORTED', reason: 'dialect-unrecognized' }
  }
  if (!input.runnerAvailable) return { status: 'UNVERIFIED', reason: 'runner-missing' }
  if (input.platform === 'darwin' && input.dialect !== 'seatbelt') {
    return { status: 'UNSUPPORTED', reason: 'platform-dialect-mismatch' }
  }
  if (input.platform === 'linux' && input.dialect !== 'bwrap' && input.dialect !== 'landlock') {
    return { status: 'UNSUPPORTED', reason: 'platform-dialect-mismatch' }
  }
  if (input.platform === 'win32' && input.dialect !== 'windows-acl' && input.dialect !== 'windows-job') {
    return { status: 'UNSUPPORTED', reason: 'platform-dialect-mismatch' }
  }
  if (input.fullAccess && !input.canSubtractDenies) {
    return { status: 'UNSUPPORTED', reason: 'dialect-cannot-subtract-denies' }
  }
  return { status: 'SUPPORTED' }
}

export type HostIntegrationInput = Readonly<{
  host: 'web' | 'desktop' | 'tui' | 'cli'
  mode: Mode
  hasActivationEntry: boolean
  nativeEquivalent: boolean
}>

/** Report which activation surfaces a host can actually offer. */
export function hostActivationCapability(input: HostIntegrationInput): Readonly<{
  declaredModes: readonly Mode[]
  activationAvailable: boolean
  notices: readonly string[]
}> {
  if (!input.hasActivationEntry) {
    return {
      declaredModes: ['native'],
      activationAvailable: false,
      notices: ['this host has no controlled activation entry; only Native remains declared'],
    }
  }
  return {
    declaredModes: input.nativeEquivalent ? ['native', 'enhanced'] : ['native'],
    activationAvailable: true,
    notices: [],
  }
}

/* -------------------------------------------------------------------------- */
/* Host lifecycle integration                                                 */
/* -------------------------------------------------------------------------- */

export type HostLifecycleInspection = Readonly<{
  profile: Profile
  hostRun: Id
  fs: ProviderFact
  sandbox: ProviderFact
  activation: string
  health: string
}>

export interface DshHostLifecycle {
  inspect(run: Profile['run']): Result<HostLifecycleInspection>
  requestRestart?: (intent: Id, budget: Parameters<AuthorityFacade['list']>[1]) => Task<'cancelled' | 'exiting'>
}

export function createHostLifecycle(options: {
  readonly profile: Profile
  readonly providers: () => Readonly<{ fs: unknown; sandbox: unknown }>
  readonly activation?: ActivationState
  readonly health?: HealthState
}): DshHostLifecycle {
  return {
    inspect(run) {
      if (run !== options.profile.run) {
        return fail('profile-mismatch', 'inspection run does not match the live HostRun', {
          contract: 'TGT-HOST',
          scope: 'host',
        })
      }
      const providers = options.providers()
      const pair = validateProviderPair(providers.fs, providers.sandbox)
      const facts = pair.ok ? pair.value.facts : {
        fs: inspectProvider(providers.fs, 'fs'),
        sandbox: inspectProvider(providers.sandbox, 'sandbox'),
      }
      return ok({
        profile: options.profile,
        hostRun: run,
        fs: facts.fs,
        sandbox: facts.sandbox,
        activation: pair.ok ? options.activation ?? 'active' : 'refused',
        health: pair.ok ? options.health ?? 'ready' : 'invalid-composition',
      })
    },
  }
}
