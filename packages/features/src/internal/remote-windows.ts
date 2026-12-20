/**
 * Windows SSH initiator (B = Windows OpenSSH, C = WSL2 Bridge) two-phase
 * selection state machine. Universal: every deploy/prove/record/probe effect
 * and the protected selection store enter through injected ports.
 *
 * Pins and tree digests are host-port generated; client requests carrying
 * them are rejected before any port call.
 */
import type { Hash, Id, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { defaultNewId, digestValue, hasOnlyKeys, isHashText, isRecord } from './contracts.ts'
import { WINDOWS_INITIATOR_KINDS, type RemoteErrorCode, type WindowsInitiatorKind } from './remote-support.ts'

export { WINDOWS_INITIATOR_KINDS }
export type { WindowsInitiatorKind }

export type WindowsInitiatorSelection =
  | Readonly<{ kind: 'windows-openssh' }>
  | Readonly<{ kind: 'wsl-bridge'; distribution: string; user?: string }>

export type WindowsInitiatorRecord = Readonly<{
  kind: WindowsInitiatorKind
  distribution?: string
  user?: string
}>

export type WindowsInitiatorStage =
  | 'unset'
  | 'prepared'
  | 'switching'
  | 'active'
  | 'unavailable'
  | 'failed'

export type WindowsInitiatorState = Readonly<{
  version: number
  selection: WindowsInitiatorRecord | null
  backend: WindowsInitiatorKind | null
  stage: WindowsInitiatorStage
  active: boolean
  generation: Id | null
  selectionId: Id | null
  retired: readonly Id[]
  evidenceDigest?: Hash
  failureCode?: RemoteErrorCode
  pendingSelectionId?: Id
  pendingBackend?: WindowsInitiatorKind
  pendingStage?: 'prepared'
}>

export type WindowsInitiatorProbeResult = Readonly<{
  windowsOpenssh: boolean
  wsl: boolean
  trusted: readonly WindowsInitiatorSelection[]
}>

export type WindowsInitiatorDeployment = Readonly<{
  selectionId: Id
  deploymentId: Id
  pins: readonly string[]
  treeDigest: Hash
  evidenceDigest: Hash
}>

export type WindowsInitiatorProof = Readonly<{
  selectionId: Id
  proofDigest: Hash
  proven: true
  deploymentId?: Id
  evidenceDigest?: Hash
  treeDigest?: Hash
  phase?: 'prepare' | 'confirm'
}>

export type WindowsInitiatorPorts = Readonly<{
  probe(request: Readonly<{ platform: string; arch?: string }>): Promise<Result<WindowsInitiatorProbeResult>>
  deploy(request: Readonly<{
    selectionId: Id
    selection: WindowsInitiatorSelection
    version: number
  }>): Promise<Result<WindowsInitiatorDeployment>>
  prove(request: Readonly<{
    selectionId: Id
    selection: WindowsInitiatorSelection
    deployment: WindowsInitiatorDeployment
    phase: 'prepare' | 'confirm'
  }>): Promise<Result<WindowsInitiatorProof>>
  record(request: Readonly<{
    selectionId: Id
    selection: WindowsInitiatorSelection
    deployment: WindowsInitiatorDeployment
    proof: WindowsInitiatorProof
  }>): Promise<Result<Readonly<{ recorded: true }>>>
}>

export interface WindowsInitiatorStore {
  load(): Promise<Result<WindowsInitiatorState>>
  compareAndSwap(expectedVersion: number, next: WindowsInitiatorState): Promise<Result<WindowsInitiatorState>>
}

export type WindowsInitiatorOptions = Readonly<{
  ports: WindowsInitiatorPorts
  store?: WindowsInitiatorStore
  trusted?: readonly WindowsInitiatorSelection[]
  platform?: string
  arch?: string
  wslEnabled?: boolean
  wslDeploymentAcked?: boolean
  bridgeSupported?: boolean
  pendingTtlMs?: number
  nowMonoMs?: () => number
  newId?: () => Id
}>

export type WindowsInitiatorControl = Readonly<{ origin?: OriginRef }>

export type WindowsInitiatorPrepared = Readonly<{
  selectionId: Id
  planId?: Id
  selection: WindowsInitiatorSelection
  backend: WindowsInitiatorKind
  stage: 'prepared'
  deploymentId: Id
  evidenceDigest: Hash
  pins?: readonly string[]
  treeDigest?: Hash
  currentGeneration?: Id | null
  currentBackend?: WindowsInitiatorKind | null
  expiresAtMonoMs?: number
}>

export interface WindowsInitiatorManager {
  resolveSelection(raw: unknown, control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorSelection>>
  prepare(selection: unknown, request?: unknown, control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorPrepared>>
  confirmSwitch(selectionId: Id, confirmed: boolean, control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorState>>
  cancelSwitch(selectionId: Id, control?: WindowsInitiatorControl): Promise<Result<true>>
  status(control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorState>>
  dispose(): Promise<void>
}

const SELECTION_DISTRIBUTION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

function fixed<T>(code: RemoteErrorCode): Result<T> {
  return fail(code, code)
}

function initialState(): WindowsInitiatorState {
  return {
    version: 0,
    selection: null,
    backend: null,
    stage: 'unset',
    active: false,
    generation: null,
    selectionId: null,
    retired: [],
  }
}

function createMemoryStore(initial: WindowsInitiatorState): WindowsInitiatorStore {
  let state = initial
  return {
    async load() {
      return ok(state)
    },
    async compareAndSwap(expectedVersion, next) {
      if (state.version !== expectedVersion) return fixed('revision-conflict')
      state = { ...next, version: expectedVersion + 1 }
      return ok(state)
    },
  }
}

function recordOf(selection: WindowsInitiatorSelection): WindowsInitiatorRecord {
  return selection.kind === 'wsl-bridge'
    ? {
        kind: selection.kind,
        distribution: selection.distribution,
        ...(selection.user === undefined ? {} : { user: selection.user }),
      }
    : { kind: selection.kind }
}

function sameSelection(left: WindowsInitiatorSelection, right: WindowsInitiatorSelection): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'wsl-bridge' && right.kind === 'wsl-bridge') {
    if (left.distribution !== right.distribution) return false
    return left.user === undefined || right.user === undefined || left.user === right.user
  }
  return true
}

function parseSelection(raw: unknown): Result<WindowsInitiatorSelection> {
  if (!isRecord(raw)) return fixed('invalid-selection')
  if (raw.kind === 'windows-openssh') {
    if (!hasOnlyKeys(raw, ['kind'])) return fixed('client-authority-rejected')
    return ok({ kind: 'windows-openssh' })
  }
  if (raw.kind === 'wsl-bridge') {
    if (!hasOnlyKeys(raw, ['kind', 'distribution', 'user'])) return fixed('client-authority-rejected')
    if (typeof raw.distribution !== 'string' || !SELECTION_DISTRIBUTION.test(raw.distribution)) {
      return fixed('invalid-selection')
    }
    if (raw.user !== undefined && (typeof raw.user !== 'string' || raw.user.length === 0 || raw.user.length > 256 || raw.user.trim() !== raw.user)) {
      return fixed('invalid-selection')
    }
    return ok({
      kind: 'wsl-bridge',
      distribution: raw.distribution,
      ...(raw.user === undefined ? {} : { user: raw.user }),
    })
  }
  return fixed('invalid-selection')
}

function parsePrepareRequest(request: unknown): Result<true> {
  if (request === undefined) return ok(true)
  if (!isRecord(request)) return fixed('invalid-request')
  if (Object.keys(request).length === 0) return ok(true)
  const forbidden = ['pin', 'pins', 'treeDigest', 'treeSha256', 'deployed', 'deployment', 'version', 'generation', 'evidenceDigest', 'hostKey', 'hostKeyPin']
  for (const key of forbidden) {
    if (Object.prototype.hasOwnProperty.call(request, key)) return fixed('client-authority-rejected')
  }
  return fixed('client-authority-rejected')
}

function validateDeployment(selectionId: Id, deployment: unknown): Result<WindowsInitiatorDeployment> {
  if (!isRecord(deployment)) return fixed('deployment-failed')
  if (deployment.selectionId !== selectionId) return fixed('deployment-failed')
  if (typeof deployment.deploymentId !== 'string' || deployment.deploymentId.length === 0 || deployment.deploymentId.length > 128) {
    return fixed('deployment-failed')
  }
  if (!Array.isArray(deployment.pins) || deployment.pins.length === 0 || deployment.pins.length > 64) {
    return fixed('deployment-failed')
  }
  const pins: string[] = []
  for (const pin of deployment.pins) {
    if (typeof pin !== 'string' || pin.length === 0 || pin.length > 512 || pin.includes('\0') || /\s/u.test(pin)) {
      return fixed('deployment-failed')
    }
    pins.push(pin)
  }
  if (!isHashText(deployment.treeDigest)) return fixed('deployment-failed')
  const evidenceDigest = isHashText(deployment.evidenceDigest)
    ? deployment.evidenceDigest
    : digestValue({ selectionId, deploymentId: deployment.deploymentId, pins, treeDigest: deployment.treeDigest })
  if (!isHashText(evidenceDigest)) return fixed('deployment-failed')
  return ok({
    selectionId,
    deploymentId: deployment.deploymentId as Id,
    pins,
    treeDigest: deployment.treeDigest,
    evidenceDigest,
  })
}

function validateProof(selectionId: Id, proof: unknown): Result<WindowsInitiatorProof> {
  if (!isRecord(proof)) return fixed('proof-failed')
  if (proof.selectionId !== selectionId) return fixed('proof-failed')
  if (proof.proven !== true) return fixed('proof-failed')
  if (!isHashText(proof.proofDigest)) return fixed('proof-failed')
  if (proof.deploymentId !== undefined && (typeof proof.deploymentId !== 'string' || proof.deploymentId.length === 0 || proof.deploymentId.length > 256)) {
    return fixed('proof-failed')
  }
  if (proof.evidenceDigest !== undefined && !isHashText(proof.evidenceDigest)) return fixed('proof-failed')
  if (proof.treeDigest !== undefined && !isHashText(proof.treeDigest)) return fixed('proof-failed')
  if (proof.phase !== undefined && proof.phase !== 'prepare' && proof.phase !== 'confirm') return fixed('proof-failed')
  return ok({
    selectionId,
    proofDigest: proof.proofDigest,
    proven: true,
    ...(proof.deploymentId === undefined ? {} : { deploymentId: proof.deploymentId as Id }),
    ...(proof.evidenceDigest === undefined ? {} : { evidenceDigest: proof.evidenceDigest }),
    ...(proof.treeDigest === undefined ? {} : { treeDigest: proof.treeDigest }),
    ...(proof.phase === undefined ? {} : { phase: proof.phase }),
  })
}

interface PendingPrepare {
  selection: WindowsInitiatorSelection
  selectionId: Id
  deployment: WindowsInitiatorDeployment
  proof: WindowsInitiatorProof
  baseVersion: number
  evidenceDigest: Hash
  expiresAtMonoMs: number
  owner?: string
}

function controlOwner(control: WindowsInitiatorControl | undefined): string | undefined {
  const origin = control?.origin
  if (origin === undefined) return undefined
  return `${origin.session}\u0000${origin.epoch}\u0000${origin.hostRun}`
}

/**
 * Create one Windows initiator manager. Every transition either leaves the
 * old generation active (pre-confirm failure) or permanently retires it
 * (post-CAS failure); no backend falls back to another.
 */
export function createWindowsInitiatorManager(options: WindowsInitiatorOptions): WindowsInitiatorManager {
  const newId = options.newId ?? defaultNewId
  const platform = options.platform ?? 'win32'
  const arch = options.arch
  const store = options.store ?? createMemoryStore(initialState())
  const trustedOptions = options.trusted ?? []
  const pending = new Map<Id, PendingPrepare>()
  const nowMono = options.nowMonoMs ?? (() => performance.now())
  const pendingTtlMs = Math.max(1, options.pendingTtlMs ?? 60_000)
  let disposed = false
  const pruneExpired = (): void => {
    const now = nowMono()
    for (const [id, entry] of [...pending]) {
      if (now >= entry.expiresAtMonoMs) pending.delete(id)
    }
  }

  const selectionAllowed = async (
    selection: WindowsInitiatorSelection,
  ): Promise<Result<true>> => {
    if (selection.kind === 'windows-openssh') {
      const probe = await options.ports.probe({ platform, ...(arch === undefined ? {} : { arch }) })
      if (!probe.ok) return fixed('windows-initiator-unavailable')
      const probeResult = probe.value
      if (!probeResult.windowsOpenssh) return fixed('windows-initiator-deferred')
      const listed = probeResult.trusted.some(entry => sameSelection(entry, selection))
        || trustedOptions.some(entry => sameSelection(entry, selection))
      if (!listed) return fixed('initiator-not-installed')
      return ok(true)
    }
    // WSL2 Bridge (C): independent capability gates; never fall back to B.
    if (options.wslEnabled === false) return fixed('windows-initiator-deferred')
    if (arch === 'arm64') return fixed('windows-initiator-deferred')
    if (options.bridgeSupported === false) return fixed('windows-initiator-deferred')
    if (options.wslDeploymentAcked === false) return fixed('windows-initiator-deferred')
    const probe = await options.ports.probe({ platform, ...(arch === undefined ? {} : { arch }) })
    if (!probe.ok) return fixed('windows-initiator-unavailable')
    const probeResult = probe.value
    if (!probeResult.wsl) return fixed('windows-initiator-deferred')
    const listed = probeResult.trusted.some(entry => sameSelection(entry, selection))
      || trustedOptions.some(entry => sameSelection(entry, selection))
    if (!listed) return fixed('initiator-not-installed')
    return ok(true)
  }

  const resolveSelection = async (raw: unknown, _control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorSelection>> => {
    if (disposed) return fixed('windows-initiator-unavailable')
    const parsed = parseSelection(raw)
    if (!parsed.ok) return parsed
    if (platform !== 'win32') return fixed('windows-initiator-unavailable')
    const allowed = await selectionAllowed(parsed.value)
    if (!allowed.ok) return allowed
    return ok(parsed.value)
  }

  const prepare = async (
    selectionRaw: unknown,
    request: unknown = undefined,
    control?: WindowsInitiatorControl,
  ): Promise<Result<WindowsInitiatorPrepared>> => {
    if (disposed) return fixed('windows-initiator-unavailable')
    pruneExpired()
    if (pending.size >= 64) return fixed('resource-budget')
    const requestOk = parsePrepareRequest(request)
    if (!requestOk.ok) return requestOk
    const resolved = await resolveSelection(selectionRaw, control)
    if (!resolved.ok) return resolved
    const selection = resolved.value
    const current = await store.load()
    if (!current.ok) return fixed('storage-failed')
    const selectionId = newId()
    const deploymentResult = await options.ports.deploy({ selectionId, selection, version: current.value.version })
    if (!deploymentResult.ok) return fixed('deployment-failed')
    const deployment = validateDeployment(selectionId, deploymentResult.value)
    if (!deployment.ok) return deployment
    const proofResult = await options.ports.prove({
      selectionId,
      selection,
      deployment: deployment.value,
      phase: 'prepare',
    })
    if (!proofResult.ok) return fixed('proof-failed')
    const proof = validateProof(selectionId, proofResult.value)
    if (!proof.ok) return proof
    const owner = controlOwner(control)
    const expiresAtMonoMs = nowMono() + pendingTtlMs
    pending.set(selectionId, {
      selection,
      selectionId,
      deployment: deployment.value,
      proof: proof.value,
      baseVersion: current.value.version,
      evidenceDigest: deployment.value.evidenceDigest,
      expiresAtMonoMs,
      ...(owner === undefined ? {} : { owner }),
    })
    return ok({
      selectionId,
      planId: selectionId,
      selection,
      backend: selection.kind,
      stage: 'prepared',
      deploymentId: deployment.value.deploymentId,
      evidenceDigest: deployment.value.evidenceDigest,
      pins: [...deployment.value.pins],
      treeDigest: deployment.value.treeDigest,
      currentGeneration: current.value.generation,
      currentBackend: current.value.backend,
      expiresAtMonoMs,
    })
  }

  const confirmSwitch = async (
    selectionId: Id,
    confirmed: boolean,
    control?: WindowsInitiatorControl,
  ): Promise<Result<WindowsInitiatorState>> => {
    if (disposed) return fixed('windows-initiator-unavailable')
    if (confirmed !== true) return fixed('confirmation-required')
    pruneExpired()
    const prepared = pending.get(selectionId)
    if (prepared === undefined || prepared.owner !== controlOwner(control)) return fixed('selection-stale')
    if (nowMono() >= prepared.expiresAtMonoMs) {
      pending.delete(selectionId)
      return fixed('selection-stale')
    }
    pending.delete(selectionId)
    const loaded = await store.load()
    if (!loaded.ok) return fixed('storage-failed')
    const current = loaded.value
    if (current.version !== prepared.baseVersion) return fixed('selection-stale')
    const retiredGeneration = current.generation !== null && !current.retired.includes(current.generation)
      ? [...current.retired, current.generation]
      : [...current.retired]
    const switching: WindowsInitiatorState = {
      version: current.version,
      selection: recordOf(prepared.selection),
      backend: prepared.selection.kind,
      stage: 'switching',
      active: false,
      generation: null,
      selectionId,
      retired: retiredGeneration,
    }
    const cas = await store.compareAndSwap(current.version, switching)
    if (!cas.ok) return fixed('revision-conflict')
    // Old generation is now permanently retired. The new generation is
    // activated only if the post-confirm proof succeeds.
    const confirmProof = await options.ports.prove({
      selectionId,
      selection: prepared.selection,
      deployment: prepared.deployment,
      phase: 'confirm',
    })
    let state = cas.value
    if (!confirmProof.ok || !validateProof(selectionId, confirmProof.value).ok) {
      const unavailable: WindowsInitiatorState = {
        ...state,
        version: state.version,
        stage: 'unavailable',
        active: false,
        generation: null,
        failureCode: 'proof-failed',
      }
      const failedCas = await store.compareAndSwap(state.version, unavailable)
      if (!failedCas.ok) return fixed('revision-conflict')
      return ok(failedCas.value)
    }
    const proof = confirmProof.value as WindowsInitiatorProof
    const recorded = await options.ports.record({
      selectionId,
      selection: prepared.selection,
      deployment: prepared.deployment,
      proof,
    })
    if (!recorded.ok || recorded.value.recorded !== true) {
      const unavailable: WindowsInitiatorState = {
        ...state,
        version: state.version,
        stage: 'unavailable',
        active: false,
        generation: null,
        failureCode: 'deployment-failed',
      }
      const failedCas = await store.compareAndSwap(state.version, unavailable)
      if (!failedCas.ok) return fixed('revision-conflict')
      return ok(failedCas.value)
    }
    const active: WindowsInitiatorState = {
      version: state.version,
      selection: recordOf(prepared.selection),
      backend: prepared.selection.kind,
      stage: 'active',
      active: true,
      generation: newId(),
      selectionId,
      retired: state.retired,
      evidenceDigest: prepared.evidenceDigest,
    }
    const activeCas = await store.compareAndSwap(state.version, active)
    if (!activeCas.ok) return fixed('revision-conflict')
    state = activeCas.value
    return ok(state)
  }

  const cancelSwitch = async (selectionId: Id, control?: WindowsInitiatorControl): Promise<Result<true>> => {
    if (disposed) return fixed('windows-initiator-unavailable')
    pruneExpired()
    const prepared = pending.get(selectionId)
    if (prepared === undefined || prepared.owner !== controlOwner(control)) return fixed('selection-stale')
    pending.delete(selectionId)
    return ok(true)
  }

  const status = async (control?: WindowsInitiatorControl): Promise<Result<WindowsInitiatorState>> => {
    if (disposed) return fixed('windows-initiator-unavailable')
    pruneExpired()
    const loaded = await store.load()
    if (!loaded.ok) return fixed('storage-failed')
    const state = loaded.value
    const owner = controlOwner(control)
    const pendingEntry = [...pending.values()].find(entry => entry.owner === owner)
    if (pendingEntry === undefined) return ok(state)
    return ok({
      ...state,
      pendingSelectionId: pendingEntry.selectionId,
      pendingBackend: pendingEntry.selection.kind,
      pendingStage: 'prepared',
    })
  }

  return {
    resolveSelection,
    prepare,
    confirmSwitch,
    cancelSwitch,
    status,
    async dispose() {
      disposed = true
      pending.clear()
    },
  }
}
