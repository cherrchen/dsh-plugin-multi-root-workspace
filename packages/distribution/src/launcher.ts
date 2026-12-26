/**
 * S6-4 launcher: activation intents, single-claim cold start, migration
 * preferences/notices and LC-1 to LC-4 retirement records.
 *
 * The Coordinator owns only intent and assembly lifecycle. It never holds a
 * grant, never writes the Registry Store, and never turns a claim into a
 * success marker. Claims are single-use anti-duplication records; both
 * Enhanced providers read one shared trusted boot reference.
 *
 * @module @dsh-plugin-multi-root-workspace/distribution/launcher
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { Hash, Id, Mode, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'

export type HostKind = 'web' | 'desktop' | 'tui' | 'cli'
export type IntentState = 'pending' | 'claimed' | 'cancelled' | 'expired' | 'failed'

/** Input to register one restart activation intent. */
export type ActivationIntentInput = Readonly<{
  id?: Id
  profileId: Id
  bindingEpoch: U64
  targetMode: Mode
  desiredVersion: U64
  targetHost: HostKind
  predecessorRun: Id
  install: Hash
  coreDigest: Hash
  overlayDigest: Hash
  schema: 1
  expiresAtMs: number
}>

/** Durable intent record; no grant and no success marker. */
export type ActivationIntentRecord = ActivationIntentInput & Readonly<{
  id: Id
  state: IntentState
  createdAtMs: number
  claimedBy?: Id
  generation?: U64
  bootNonce?: Hash
  failure?: string
}>

/** One startup claim request; every field must match the pending intent. */
export type StartupClaimRequest = Readonly<{
  intentId: Id
  profileId: Id
  bindingEpoch: U64
  targetMode: Mode
  desiredVersion: U64
  targetHost: HostKind
  predecessorRun: Id
  install: Hash
  coreDigest: Hash
  overlayDigest: Hash
  schema: 1
  cleanExitObserved: boolean
  installationContinuity: 'continuous' | 'unknown' | 'replaced' | 'unverified'
  uniqueInstallation?: boolean
  explicitConfirmation?: boolean
  nowMs?: number
}>

/** A single-use claim; the private boot object is read by both providers. */
export type StartupClaim = Readonly<{
  claimId: Id
  intentId: Id
  run: Id
  generation: U64
  bootNonce: Hash
  activation: Id
  boot: object
  targetMode: Mode
  profileId: Id
  install: Hash
  coreDigest: Hash
  overlayDigest: Hash
  claimedAtMs: number
}>

/** Persistence seam for the private activation domain. */
export interface ActivationStore {
  readIntent(id: Id): ActivationIntentRecord | undefined
  writeIntent(record: ActivationIntentRecord, mode: 'create' | 'replace'): Result<true>
  listIntents(): readonly ActivationIntentRecord[]
  hasClaim(intentId: Id): boolean
  readClaim(intentId: Id): StartupClaim | undefined
  createClaim(intentId: Id, make: (generation: U64) => StartupClaim): Result<StartupClaim>
  writeFailure(intentId: Id, failure: string): void
}

function digestJson(value: unknown): Hash {
  return createHash('sha256').update(canonicalJson(value)).digest('hex') as Hash
}

function intentMatches(record: ActivationIntentRecord, request: StartupClaimRequest): boolean {
  return record.profileId === request.profileId
    && record.bindingEpoch === request.bindingEpoch
    && record.targetMode === request.targetMode
    && record.desiredVersion === request.desiredVersion
    && record.targetHost === request.targetHost
    && record.predecessorRun === request.predecessorRun
    && record.install === request.install
    && record.coreDigest === request.coreDigest
    && record.overlayDigest === request.overlayDigest
    && record.schema === request.schema
}


/** In-memory activation store for shared logic and deterministic tests. */
export function createMemoryActivationStore(initialGeneration = 0): ActivationStore {
  const intents = new Map<Id, ActivationIntentRecord>()
  const claims = new Map<Id, StartupClaim>()
  const failures = new Map<Id, string>()
  let generation = initialGeneration
  return {
    readIntent(id) { return intents.get(id) },
    writeIntent(record, mode) {
      if (mode === 'create' && intents.has(record.id)) {
        return fail('intent-exists', 'an activation intent with this id already exists')
      }
      if (mode === 'replace' && !intents.has(record.id)) {
        return fail('intent-missing', 'the activation intent no longer exists')
      }
      intents.set(record.id, record)
      return ok(true)
    },
    listIntents() { return [...intents.values()] },
    hasClaim(intentId) { return claims.has(intentId) },
    readClaim(intentId) { return claims.get(intentId) },
    createClaim(intentId, make) {
      if (intents.get(intentId)?.state !== 'pending' || claims.has(intentId)) return fail('claim-consumed', 'this activation intent was already claimed')
      generation += 1
      const claim = make(`${generation}` as U64)
      claims.set(intentId, claim)
      return ok(claim)
    },
    writeFailure(intentId, failure) {
      failures.set(intentId, failure)
      const record = intents.get(intentId)
      if (record !== undefined) intents.set(intentId, { ...record, state: 'failed', failure })
    },
  }
}

function atomicWriteJson(path: string, value: unknown, exclusive: boolean): Result<true> {
  const data = JSON.stringify(value) + '\n'
  const flags = exclusive ? 'wx' : 'w'
  let fd: number | undefined
  try {
    fd = openSync(path, flags, 0o600)
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    return ok(true)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : String(error)
    if (code === 'EEXIST') return fail('claim-consumed', 'the activation record already exists')
    return fail('activation-store-failed', `could not persist activation record: ${String(code ?? error)}`)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* preserve the original write error */ }
    }
  }
}

/**
 * Durable activation store in a private directory. Single-claim exclusivity is
 * provided by the OS `wx` create, so concurrent processes cannot share a
 * claim; a crashed claimant leaves the exclusive file and is never reverted.
 */
export function createFileActivationStore(directory: string): ActivationStore {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const intentPath = (id: Id) => join(directory, `intent-${id}.json`)
  const claimPath = (id: Id) => join(directory, `claim-${id}.json`)
  const claimCache = new Map<Id, StartupClaim>()
  const generationPath = (n: number) => join(directory, `generation-${String(n).padStart(20, '0')}.mark`)
  const failurePath = (id: Id) => join(directory, `failure-${id}.json`)
  const readJson = <T>(path: string): T | undefined => {
    try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return undefined }
  }
  const writeIntentFile = (record: ActivationIntentRecord, mode: 'create' | 'replace'): Result<true> => {
    const target = intentPath(record.id)
    if (mode === 'replace') {
      const temp = join(directory, `intent-${record.id}.tmp-${randomUUID()}`)
      const written = atomicWriteJson(temp, record, true)
      if (!written.ok) return written
      try {
        renameSync(temp, target)
        return ok(true)
      } catch {
        return fail('activation-store-failed', 'could not replace the activation intent')
      }
    }
    return atomicWriteJson(target, record, true)
  }
  const scan = (prefix: string): string[] => {
    try { return readdirSync(directory).filter(name => name.startsWith(prefix)) } catch { return [] }
  }
  // A cancelled or expired intent and a successful claim must never both win.
  // Never steal an abandoned lock. After a crash the user can issue a new intent.
  const transition = <T>(id: Id, action: () => Result<T>): Result<T> => {
    const lock = join(directory, `transition-${id}.lock`)
    try {
      mkdirSync(lock, { mode: 0o700 })
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? fail('claim-consumed', 'another transition reserved this intent')
        : fail('activation-store-failed', 'could not reserve the activation transition')
    }
    try {
      const current = readJson<ActivationIntentRecord>(intentPath(id))
      if (current?.state === 'cancelled') return fail('intent-cancelled', 'the activation intent was cancelled')
      if (current?.state === 'expired') return fail('intent-expired', 'the activation intent expired')
      if (current?.state !== 'pending' || existsSync(claimPath(id))) {
        return fail('claim-consumed', 'the activation intent is no longer pending')
      }
      return action()
    } finally {
      // A claim is terminal. Keep its reservation so Windows contenders never
      // race a delete-pending directory while the winner publishes its intent.
      if (!existsSync(claimPath(id))) {
        try { rmdirSync(lock) } catch { /* an abandoned lock keeps this intent closed */ }
      }
    }
  }
  return {
    readIntent(id) {
      return readJson<ActivationIntentRecord>(intentPath(id))
    },
    writeIntent(record, mode) {
      if (mode === 'replace' && (record.state === 'cancelled' || record.state === 'expired')) {
        return transition(record.id, () => writeIntentFile(record, mode))
      }
      const claim = existsSync(claimPath(record.id))
      if (claim && record.state !== 'claimed') {
        return fail('claim-consumed', 'the activation intent already has a claim')
      }
      return writeIntentFile(record, mode)
    },
    listIntents() {
      return scan('intent-').flatMap(name => {
        if (!name.endsWith('.json')) return []
        const record = readJson<ActivationIntentRecord>(join(directory, name))
        return record === undefined ? [] : [record]
      })
    },
    hasClaim(intentId) {
      return existsSync(claimPath(intentId))
    },
    readClaim(intentId) {
      const cached = claimCache.get(intentId)
      if (cached !== undefined) return cached
      const loaded = readJson<StartupClaim>(claimPath(intentId))
      if (loaded !== undefined) claimCache.set(intentId, loaded)
      return loaded
    },
    createClaim(intentId, make) {
      return transition<StartupClaim>(intentId, () => {
        let fd: number
        try {
          fd = openSync(claimPath(intentId), 'wx', 0o600)
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : String(error)
          return code === 'EEXIST'
            ? fail('claim-consumed', 'another concurrent launch consumed this activation intent')
            : fail('activation-store-failed', 'could not reserve the activation claim: ' + code)
        }
        try {
          let next = 1
          for (const name of readdirSync(directory)) {
            if (/^generation-[0-9]{20}\.mark$/u.test(name)) {
              next = Math.max(next, Number.parseInt(name.slice('generation-'.length), 10) + 1)
            }
          }
          for (;;) {
            if (!Number.isSafeInteger(next)) throw new Error('generation exhausted')
            const reserved = atomicWriteJson(generationPath(next), { generation: next }, true)
            if (reserved.ok) break
            if (reserved.error.code !== 'claim-consumed') throw new Error(reserved.error.code)
            next += 1
          }
          const claim = make(`${next}` as U64)
          writeFileSync(fd, JSON.stringify(claim) + '\n')
          fsyncSync(fd)
          closeSync(fd)
          claimCache.set(intentId, claim)
          return ok(claim)
        } catch {
          try { closeSync(fd) } catch { /* descriptor already closed */ }
          return fail('activation-store-failed', 'the activation claim was reserved but not completed')
        }
      })
    },
    writeFailure(intentId, failure) {
      atomicWriteJson(failurePath(intentId), { intentId, failure }, false)
      const record = readJson<ActivationIntentRecord>(intentPath(intentId))
      if (record !== undefined) writeIntentFile({ ...record, state: 'failed', failure }, 'replace')
    },
  }
}

export type ActivationCoordinatorOptions = Readonly<{
  store?: ActivationStore
  now?: () => number
  newId?: () => Id
}>

export interface ActivationCoordinator {
  registerIntent(input: ActivationIntentInput): Result<ActivationIntentRecord>
  cancelIntent(id: Id): Result<ActivationIntentRecord>
  expireIntents(nowMs?: number): Result<readonly ActivationIntentRecord[]>
  status(id?: Id): Result<Readonly<{ intents: readonly ActivationIntentRecord[]; claim?: StartupClaim }>>
  claim(request: StartupClaimRequest): Result<StartupClaim>
  failStartup(claim: StartupClaim, reason: string): Result<ActivationIntentRecord>
  bootReference(claim: StartupClaim): Result<Readonly<{ boot: object; activation: Id; generation: U64 }>>
}

/** Create the activation coordinator over memory or file persistence. */
export function createActivationCoordinator(options: ActivationCoordinatorOptions = {}): ActivationCoordinator {
  const store = options.store ?? createMemoryActivationStore()
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => randomUUID() as Id)

  const reconciled = (record: ActivationIntentRecord): ActivationIntentRecord => {
    if (record.state !== 'pending') return record
    const claim = store.readClaim(record.id)
    if (claim === undefined) {
      return store.hasClaim(record.id)
        ? { ...record, state: 'claimed' }
        : record
    }
    return {
      ...record,
      state: 'claimed',
      claimedBy: claim.claimId,
      generation: claim.generation,
      bootNonce: claim.bootNonce,
    }
  }

  const issued = new WeakSet<StartupClaim>()
  const coordinator: ActivationCoordinator = {
    registerIntent(input) {
      if (input.schema !== 1 || input.targetHost === undefined || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= now()) {
        return fail('invalid-intent', 'the activation intent is malformed or already expired')
      }
      const id = input.id ?? newId()
      const record: ActivationIntentRecord = { ...input, id, state: 'pending', createdAtMs: now() }
      const stored = store.writeIntent(record, 'create')
      if (!stored.ok) return stored
      return ok(record)
    },
    cancelIntent(id) {
      const record = store.readIntent(id)
      if (record === undefined) return fail('intent-missing', 'the activation intent does not exist')
      const current = reconciled(record)
      if (current.state !== 'pending') {
        return fail(current.state === 'claimed' ? 'claim-consumed' : 'intent-not-pending',
          'only a pending activation intent can be cancelled')
      }
      const cancelled: ActivationIntentRecord = { ...current, state: 'cancelled' }
      const written = store.writeIntent(cancelled, 'replace')
      if (!written.ok) return written
      return ok(cancelled)
    },
    expireIntents(nowMs = now()) {
      const changes: ActivationIntentRecord[] = []
      for (const raw of store.listIntents()) {
        const record = reconciled(raw)
        if (record.state !== 'pending' || nowMs < record.expiresAtMs) continue
        const expired: ActivationIntentRecord = { ...record, state: 'expired' }
        const written = store.writeIntent(expired, 'replace')
        if (!written.ok) return written
        changes.push(expired)
      }
      return ok(changes)
    },
    status(id) {
      if (id !== undefined) {
        const record = store.readIntent(id)
        if (record === undefined) return fail('intent-missing', 'the activation intent does not exist')
        const current = reconciled(record)
        const claim = store.readClaim(id)
        return ok({
          intents: [current],
          ...(claim === undefined ? {} : { claim }),
        })
      }
      const intents = store.listIntents().map(reconciled)
      return ok({ intents })
    },
    claim(request) {
      const requestNow = now()
      if (request.installationContinuity === 'unknown' || request.installationContinuity === 'unverified') {
        if (request.explicitConfirmation !== true) {
          return fail('installation-continuity-unknown', 'explicit confirmation is required when installation continuity is unknown')
        }
      }
      if (request.installationContinuity === 'replaced' && request.explicitConfirmation !== true) {
        return fail('installation-continuity-unknown', 'a replaced installation requires explicit confirmation before claim')
      }
      if (request.uniqueInstallation !== true) {
        return fail('installation-continuity-unknown', 'the installed copy is not unique')
      }
      if (!request.cleanExitObserved) {
        return fail('clean-exit-unverified', 'the previous instance did not report a verified clean exit')
      }
      // Avoid opening the replaceable intent during publication. A claim
      // reserved while the read was in progress also takes precedence.
      if (store.hasClaim(request.intentId)) return fail('claim-consumed', 'this activation intent was already claimed')
      const raw = store.readIntent(request.intentId)
      if (store.hasClaim(request.intentId)) {
        return fail('claim-consumed', 'this activation intent was already claimed and cannot be replayed')
      }
      if (raw === undefined) return fail('intent-missing', 'the activation intent does not exist')
      const record = reconciled(raw)
      const denyState = (): Result<StartupClaim> => {
        if (record.state === 'claimed' || record.state === 'failed') return fail('claim-consumed', 'the activation intent is no longer pending')
        if (record.state === 'cancelled') return fail('intent-cancelled', 'the activation intent was cancelled')
        if (record.state === 'expired') return fail('intent-expired', 'the activation intent has expired')
        return fail('intent-mismatch', 'the activation intent does not match this launch')
      }
      if (record.state !== 'pending') return denyState()
      if (!Number.isSafeInteger(record.expiresAtMs) || requestNow >= record.expiresAtMs) {
        const expired: ActivationIntentRecord = { ...record, state: 'expired' }
        const written = store.writeIntent(expired, 'replace')
        if (!written.ok) return written
        return fail('intent-expired', 'the activation intent has expired')
      }
      if (!intentMatches(record, request)) return denyState()
      const bootNonce = digestJson({ intentId: record.id, bootInstance: randomUUID() })
      const claimId = newId()
      const created = store.createClaim(record.id, generation => ({
        claimId,
        intentId: record.id,
        run: newId(),
        generation,
        bootNonce,
        activation: newId(),
        boot: Object.freeze({ claimId, bootNonce, generation }),
        targetMode: record.targetMode,
        profileId: record.profileId,
        install: record.install,
        coreDigest: record.coreDigest,
        overlayDigest: record.overlayDigest,
        claimedAtMs: requestNow,
      }))
      if (!created.ok) return created
      const claim = Object.freeze(created.value)
      const claimed: ActivationIntentRecord = {
        ...record,
        state: 'claimed',
        claimedBy: claimId,
        generation: claim.generation,
        bootNonce,
      }
      const written = store.writeIntent(claimed, 'replace')
      if (!written.ok) return written
      issued.add(claim)
      return ok(claim)
    },
    failStartup(claim, reason) {
      const record = store.readIntent(claim.intentId)
      if (record === undefined) return fail('intent-missing', 'the activation intent does not exist')
      const persisted = store.readClaim(claim.intentId)
      if (persisted?.claimId !== claim.claimId || persisted.bootNonce !== claim.bootNonce || reconciled(record).state !== 'claimed') {
        return fail('claim-consumed', 'the startup claim is no longer current')
      }
      issued.delete(claim)
      store.writeFailure(claim.intentId, reason)
      if (store.readIntent(claim.intentId)?.state !== 'failed') return fail('activation-store-failed', 'could not record startup failure')
      return ok({ ...record, state: 'failed', failure: reason })
    },
    bootReference(claim) {
      if (claim.targetMode !== 'enhanced') {
        return fail('invalid-intent', 'only an Enhanced launch reads the shared boot reference')
      }
      const persisted = store.readClaim(claim.intentId)
      if (!issued.has(claim)
        || persisted === undefined || persisted.boot !== claim.boot || persisted.bootNonce !== claim.bootNonce) {
        return fail('claim-consumed', 'the boot reference does not belong to the persisted claim')
      }
      const intent = store.readIntent(claim.intentId)
      if (intent?.state !== 'claimed') return fail('claim-consumed', 'the launch is no longer active')
      // Local coordination can inspect this reference but cannot publish a
      // supervised HostRun. Only the launcher's inherited channel can do that.
      return ok({ boot: persisted.boot, activation: persisted.activation, generation: persisted.generation })
    },
  }
  return coordinator
}

/* -------------------------------------------------------------------------- */
/* Migration preference, equivalence, one-shot notices and rollback           */
/* -------------------------------------------------------------------------- */

export type MigrationLimit = Readonly<{
  id: string
  description: string
  active: boolean
}>

export type MigrationState = Readonly<{
  desiredMode: Mode
  desiredVersion: U64
  desiredExplicit: boolean
  limitations: readonly MigrationLimit[]
  notices: readonly string[]
  dismissed: boolean
  diagnosticFailures: readonly string[]
}>

export function createMigrationState(initial?: Partial<MigrationState>): MigrationState {
  return {
    desiredMode: initial?.desiredMode ?? 'native',
    desiredVersion: initial?.desiredVersion ?? ('1' as U64),
    desiredExplicit: initial?.desiredExplicit ?? false,
    limitations: initial?.limitations ?? [],
    notices: initial?.notices ?? [],
    dismissed: initial?.dismissed ?? false,
    diagnosticFailures: initial?.diagnosticFailures ?? [],
  }
}

export type MigrationInput = Readonly<{
  state?: MigrationState
  existingPreference?: { mode: Mode; version: U64; explicit: boolean }
  limitations: readonly string[]
  nativeEquivalent: boolean
}>

/** Default to Native, preserve any explicit preference and report limits once. */
export function applyMigration(input: MigrationInput): MigrationState {
  const previous = input.state ?? createMigrationState()
  const preference = input.existingPreference !== undefined && input.existingPreference.explicit
    ? input.existingPreference
    : {
        mode: previous.desiredMode,
        version: previous.desiredVersion,
        explicit: previous.desiredExplicit,
      }
  const limitations = input.limitations.map(id => ({ id, description: id, active: true }))
  const known = new Set(previous.limitations.map(limit => limit.id))
  const merged = [
    ...previous.limitations,
    ...limitations.filter(limit => !known.has(limit.id)),
  ]
  const nextNotices = [...previous.notices]
  for (const limit of limitations) {
    if (nextNotices.includes(limit.id)) continue
    nextNotices.push(limit.id)
  }
  return {
    desiredMode: preference.explicit ? preference.mode : 'native',
    desiredVersion: preference.version,
    desiredExplicit: preference.explicit,
    limitations: merged,
    notices: nextNotices,
    dismissed: previous.dismissed,
    diagnosticFailures: input.nativeEquivalent ? previous.diagnosticFailures : [...previous.diagnosticFailures, 'native-equivalence-mismatch'],
  }
}

export function dismissMigrationNotice(state: MigrationState): MigrationState {
  return { ...state, dismissed: true }
}

/** Query active migration limitations; dismissal never removes them. */
export function migrationLimitations(state: MigrationState): readonly MigrationLimit[] {
  return state.limitations.filter(limit => limit.active)
}

export type NoticeResult = Readonly<{
  state: MigrationState
  notified: boolean
  diagnostic?: string
}>

/** Emit one notice per limitation; repeating it is a diagnostic failure, not a new notice. */
export function notifyMigrationLimit(state: MigrationState, limitationId: string): NoticeResult {
  if (state.notices.includes(limitationId)) {
    return {
      state: { ...state, diagnosticFailures: [...state.diagnosticFailures, `notice-already-sent:${limitationId}`] },
      notified: false,
      diagnostic: 'notice-already-sent',
    }
  }
  return {
    state: { ...state, notices: [...state.notices, limitationId] },
    notified: true,
  }
}

/** Compare native behavior before/after migration without claiming equivalence on gaps. */
export function checkNativeEquivalence(before: unknown, after: unknown): Result<readonly string[]> {
  if (canonicalJson(before) === canonicalJson(after)) return ok([])
  return fail('native-equivalence-mismatch', 'native behavior differs after migration', {
    contract: 'TGT-DISTRIBUTION',
    scope: 'host',
  })
}

export type RollbackVector = 'compatible' | 'incompatible' | 'unknown'
export type RollbackCheck = Readonly<{
  storage: RollbackVector
  authSemantics: RollbackVector
  protocol: RollbackVector
  activation: RollbackVector
}>

/** Only a fully compatible vector permits automatic rollback; unknown blocks. */
export function checkRollbackCompatibility(check: RollbackCheck): Result<Readonly<{ coldStartRequired: true }>> {
  const bad = (Object.entries(check) as Array<[string, RollbackVector]>).filter(([, value]) => value !== 'compatible')
  if (bad.length > 0) {
    return fail('rollback-incompatible', `rollback blocked on ${bad.map(([key]) => key).join(', ')}`, {
      contract: 'TGT-DISTRIBUTION',
      scope: 'host',
    })
  }
  return ok({ coldStartRequired: true })
}

/* -------------------------------------------------------------------------- */
/* LC-1 to LC-4 retirement and explicit cold recovery                         */
/* -------------------------------------------------------------------------- */

export type LifecycleEvent =
  | 'window-exit'
  | 'service-dispose'
  | 'hmr'
  | 'disable'
  | 'user-end'
  | 'uninstall'
  | 'forced-removal'
  | 'process-crash'
  | 'install-replace'
  | 'reinstall'
  | 'rollback'

export type RetirementClass = 'LC-1' | 'LC-2' | 'LC-3' | 'LC-4'
export type RetirementStatus = 'incomplete' | 'retired' | 'blocked' | 'uncertain'

export type CleanupReport = Readonly<{
  registrations: boolean
  guards: boolean
  subscriptions: boolean
  services: boolean
  temporary: boolean
}>

export type RetirementRequest = Readonly<{
  event: LifecycleEvent
  domains: readonly string[]
  trustedManagementEntry: boolean
  explicitUser: boolean
  hostRemovedAllControls?: boolean
  missingGuard?: boolean
  pluginSelfRelease?: boolean
  cleanup: CleanupReport
  oldRefsClosed: boolean
  nativeCompositionClean: boolean
  processExited: boolean
  handoffProven: boolean
  uninstalledMarker?: {
    profileId: Id
    storeId: Id
    install: Hash
    epoch: U64
  }
}>

export type RetirementRecord = Readonly<{
  id: Id
  event: LifecycleEvent
  classification: RetirementClass
  status: RetirementStatus
  proof?: Hash
  uninstalledMarker?: NonNullable<RetirementRequest['uninstalledMarker']>
  residualDomains: readonly string[]
  diagnostics: readonly string[]
  steps: readonly string[]
}>

export function classifyRetirementEvent(event: LifecycleEvent): RetirementClass {
  if (event === 'forced-removal' || event === 'process-crash') return 'LC-3'
  if (event === 'user-end' || event === 'disable' || event === 'uninstall') return 'LC-1'
  return 'LC-2'
}

function cleanupComplete(report: CleanupReport): boolean {
  return report.registrations && report.guards && report.subscriptions && report.services && report.temporary
}

/** Produce the reverse-ownership cleanup plan before any retirement record. */
export function retirementSteps(classification: RetirementClass): readonly string[] {
  if (classification === 'LC-3') {
    return ['continue-available-cleanup', 'verify-native-boundary', 'retain-uncertain-obligations']
  }
  return [
    'stop-new-admissions',
    'seal-bindings-and-reusable-increments',
    'cancel-unadmitted-queue',
    'cleanup-registrations-guards-subscriptions-services-temporary',
    'verify-old-references-inert',
    'release-authority-lease',
  ]
}

export function planRetirement(event: LifecycleEvent): Readonly<{
  classification: RetirementClass
  steps: readonly string[]
  requiresExplicitUser: boolean
  producesProof: boolean
}> {
  const classification = classifyRetirementEvent(event)
  return {
    classification,
    steps: retirementSteps(classification),
    requiresExplicitUser: classification === 'LC-1',
    producesProof: classification === 'LC-1' || classification === 'LC-2' || classification === 'LC-4',
  }
}

/** Decide whether the retirement may be recorded as proven. */
export function evaluateRetirement(request: RetirementRequest): RetirementRecord {
  const classification = classifyRetirementEvent(request.event)
  const base: Omit<RetirementRecord, 'id' | 'classification'> = {
    event: request.event,
    status: 'incomplete',
    residualDomains: [...request.domains],
    diagnostics: [],
    steps: retirementSteps(classification),
  }
  const diagnostics: string[] = []
  if (classification === 'LC-1' && (!request.trustedManagementEntry || !request.explicitUser)) {
    diagnostics.push('explicit-management-entry-required')
  }
  if (classification === 'LC-3') {
    if (request.hostRemovedAllControls !== true || request.missingGuard === true || request.pluginSelfRelease === true) {
      diagnostics.push('invalid-lc3-boundary')
      return {
        ...base,
        id: randomUUID() as Id,
        classification,
        status: 'blocked',
        diagnostics,
      }
    }
    return {
      ...base,
      id: randomUUID() as Id,
      classification,
      status: 'uncertain',
      diagnostics: ['forced-removal-does-not-prove-retirement'],
    }
  }
  if (request.pluginSelfRelease === true) diagnostics.push('plugin-self-release-refused')
  const cleanupOk = cleanupComplete(request.cleanup)
  if (!cleanupOk) diagnostics.push('cleanup-incomplete')
  if (!request.oldRefsClosed) diagnostics.push('old-references-not-closed')
  if (!request.processExited && !request.handoffProven) diagnostics.push('continuity-unproven')
  if (!request.nativeCompositionClean) diagnostics.push('native-composition-not-clean')
  const canProve = diagnostics.length === 0
  const isUninstall = request.event === 'uninstall'
  const marker = isUninstall && canProve && request.uninstalledMarker !== undefined ? request.uninstalledMarker : undefined
  if (isUninstall && !canProve) diagnostics.push('uninstalled-marker-not-produced')
  return {
    ...base,
    id: randomUUID() as Id,
    classification,
    status: canProve ? 'retired' : 'incomplete',
    ...(canProve ? { proof: digestJson({ event: request.event, domains: request.domains, cleanup: request.cleanup }) } : {}),
    ...(marker === undefined ? {} : { uninstalledMarker: marker }),
    diagnostics,
  }
}

/** Retirement request for an offline or uncontrolled removal: never fabricates a marker. */
export function evaluateOfflineRemoval(domains: readonly string[]): RetirementRecord {
  return {
    id: randomUUID() as Id,
    event: 'uninstall',
    classification: 'LC-2',
    status: 'incomplete',
    residualDomains: [...domains],
    diagnostics: ['offline-uninstall-cannot-prove-retirement'],
    steps: retirementSteps('LC-2'),
  }
}

export type ReinstallInput = Readonly<{
  previousUninstalled?: RetirementRecord
  priorGrants: readonly string[]
  priorTerminals: readonly string[]
  priorProxies: readonly string[]
  overlays: readonly string[]
  confirmation?: { planId: Id; consumed: boolean }
}>

export type ReinstallState = Readonly<{
  activation: 'inert' | 'pending'
  restoredGrants: readonly string[]
  restoredTerminals: readonly string[]
  restoredProxies: readonly string[]
  overlays: readonly string[]
  requiresConfirmation: boolean
  limitations: readonly string[]
}>

/**
 * Reinstall never resumes old grants, proxies, overlays or terminal ownership.
 * Only a new explicit confirmation can clear the retired state for assembly.
 */
export function reinstallInert(input: ReinstallInput): ReinstallState {
  const previous = input.previousUninstalled
  const verifiedUninstall = previous?.event === 'uninstall' && previous.status === 'retired'
    && previous.proof !== undefined && previous.uninstalledMarker !== undefined
  const confirmed = verifiedUninstall && input.confirmation !== undefined && input.confirmation.consumed
  return {
    activation: confirmed ? 'pending' : 'inert',
    restoredGrants: [],
    restoredTerminals: [],
    restoredProxies: [],
    overlays: confirmed ? [] : [...input.overlays],
    requiresConfirmation: !confirmed,
    limitations: [
      'prior-grants-are-not-restored',
      ...(input.priorTerminals.length > 0 ? ['terminal-ownership-is-not-restored'] : []),
      ...(input.priorProxies.length > 0 ? ['prior-proxies-are-not-restored'] : []),
      ...(verifiedUninstall ? [] : ['installation-continuity-unknown']),
      ...(verifiedUninstall ? [] : ['uninstall-record-unverified']),
    ],
  }
}

export type ColdRecoveryInput = Readonly<{
  health: 'ready' | 'starting' | 'degraded' | 'invalid-composition' | 'unavailable'
  explicit: boolean
  healthyAssembly: boolean
  freshPair: boolean
  oldReferencesClosed: boolean
  reason?: string
}>

/** Only an explicit healthy cold recovery restores access after invalidation. */
export function evaluateColdRecovery(input: ColdRecoveryInput): Result<Readonly<{ accepted: true; explicit: true }>> {
  if (!input.explicit || !input.healthyAssembly || !input.freshPair || !input.oldReferencesClosed) {
    return fail('explicit-cold-recovery-required', 'an explicit healthy cold start is required; no automatic fallback is available', {
      contract: 'TGT-LIFECYCLE',
      scope: 'host',
      remedy: 'close the failed composition, verify a fresh provider pair and explicitly cold-start the host',
    })
  }
  return ok({ accepted: true, explicit: true })
}

export { installedRunCurrent, inspectHostProgram, openLaunchSupervisor, serveManagedChild, type SupervisorOptions } from './internal/supervisor.ts'
export { pendingCreation, sealRequest, type SealRequest, persistInstallationPlan, pinInstallationPlan, readInstallationPlan, type InstallationPlan } from './internal/installation-plan.ts'
export { verifyLaunchEvidence, verifyInstalledModes } from './internal/launch-evidence.ts'
