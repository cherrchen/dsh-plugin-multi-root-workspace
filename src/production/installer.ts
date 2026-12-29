/** Trusted management process only. No loader row, RPC or environment switch. */
import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { canonicalJson, parseRootLimit, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { LocalReferenceTable, type Budget, type Hash, type Id } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { inspectProfileDirectory, planProfileInstallation, type ProfileReservation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { pendingCreation, inspectHostProgram, openLaunchSupervisor, persistInstallationPlan, pinInstallationPlan, readInstallationPlan, sealRequest, type SealRequest, verifyInstalledModes,
  type SupervisorOptions } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { existingStoreIdentity } from '../authority/native.ts'
import { isMultiRootProvider } from '../providers.ts'
import { profileDirectory } from './identity.ts'
import { installerDirectory, observeInstallationMedium } from './legacy-source.ts'
import { activateInstalledAuthority, disposeInstalledAuthority, installedAuthority, stageAuthorityLaunch, type Installation } from './installed-authority.ts'

type Inspection = NonNullable<ReturnType<SupervisorOptions['inspect']>> & {
  /** Digest of independently verified writer retirement and future exclusion. */
  exclusion: Hash
  /** Expected executable entry, content and argv from the verified launch manifest. */
  program?: Hash
}
type Management = Readonly<{
  legacyRoot: string
  root: string
  endpointDirectory: string
  config: Hash
  maxAdditionalRoots?: number
  health: Hash
  host: SupervisorOptions['host']
  /** Trusted installation verifier. Approval is scoped to this exact reservation. */
  inspect(plan: ProfileReservation): Inspection | undefined
}>

function reject(): never { throw new Error('installation-continuity-unknown') }
function requireLive(budget: Budget) {
  if (budget.signal.aborted || !Number.isFinite(budget.deadlineMonoMs) ||
    performance.now() >= budget.deadlineMonoMs) throw new Error('cancelled')
}
function limitOption(input: Management) {
  const limit = parseRootLimit(input.maxAdditionalRoots)
  if (!limit.ok) reject()
  return input.maxAdditionalRoots === undefined ? {} : { maxAdditionalRoots: limit.value }
}
function coordinates(input: Management) {
  const { root, legacyRoot, endpointDirectory, config } = input
  if (![root, legacyRoot, endpointDirectory].every(path => isAbsolute(path) && resolve(path) === path) ||
    realpathSync.native(legacyRoot) !== legacyRoot || realpathSync.native(endpointDirectory) !== endpointDirectory ||
    new Set([root, legacyRoot, endpointDirectory]).size !== 3) reject()
  return sha256Hex(canonicalJson({ root, legacyRoot, endpointDirectory, config, ...limitOption(input), medium: existingStoreIdentity(legacyRoot).id }))
}

function inspect(input: Management, plan: ProfileReservation) {
  const value = input.inspect(structuredClone(plan))
  if (!value) reject()
  const { install, coreDigest, overlayDigest, artifact, exclusion } = value
  if (![install, coreDigest, overlayDigest, artifact, exclusion, input.config, input.health]
    .every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash))) reject()
  // Host-specific capability pins are checked separately on every launch.
  return { value: structuredClone(value), digest: sha256Hex(canonicalJson({ install, coreDigest, overlayDigest, artifact, exclusion })) }
}

type InstallOptions = Management & {
  budget: Budget
  recover?: Id
  authorize(plan: ProfileReservation): Installation | undefined | Promise<Installation | undefined>
  sessionId?: string
}

/** Run in a dedicated idle installation context, never the serving Host. */
export async function installProfile(ctx: Context, options: InstallOptions) {
  const input = Object.freeze({ ...options })
  requireLive(input.budget)
  const dir = profileDirectory(ctx)
  if (!dir || installedAuthority(ctx) || ctx.get('multiRootRegistry')) reject()
  const session = input.sessionId && ctx.get('sessions')?.get(input.sessionId as never)
  // The Host may enter the same Session object again. Its old approval ended
  // at disposal, including when no Authority was running to observe that event.
  let ended = false
  const stop = session ? ctx.on('session/disposed', old => {
    if (old === session) ended = true
  }, { global: true }) : undefined
  const live = () => !!session && !ended && ctx.get('sessions')?.get(input.sessionId as never) === session
  const releases: Array<[string, () => unknown]> = []
  if (stop) releases.push(['Session listener', stop])
  let outcome: { result: Awaited<ReturnType<typeof installInContext>> } | { error: unknown }
  try {
    outcome = { result: await installInContext(ctx, input, dir, live, releases) }
  } catch (error) {
    outcome = { error }
  }
  const failures: Error[] = []
  for (const [stage, release] of releases.reverse()) {
    try { await release() } catch { failures.push(new Error(stage + ' disposal failed')) }
  }
  if (failures.length) {
    // An uncertain commit must retain its correlation even when loss of
    // the original session also prevents a retirement witness.
    if ('result' in outcome) {
      const { receipt } = outcome.result
      if (receipt && !receipt.ok && receipt.error.code === 'outcome-unknown') {
        const message = [receipt.error.message, 'retirement-incomplete', ...failures.map(e => e.message)].join('; ')
        return { ...outcome.result, receipt: { ...receipt, error: { ...receipt.error, message } } }
      }
    }
    if ('error' in outcome) throw new AggregateError([outcome.error, ...failures], 'retirement-incomplete', { cause: outcome.error })
    const { result } = outcome
    if (result.receipt && !result.receipt.ok) failures.unshift(new Error(result.receipt.error.code))
    throw new AggregateError(failures, 'retirement-incomplete', { cause: failures[0] })
  }
  if ('error' in outcome) throw outcome.error
  return outcome.result
}

/**
 * Snapshot an approval once, before any later await. The caller-owned object
 * stays mutable across awaits; a replaced callback must never turn a negative
 * verification positive, so the exact fields are copied and each management
 * callback is captured once, bound to the original receiver — the supplied
 * object itself is never spread or read again.
 */
function snapshotApproval(value: Installation): Installation {
  if (value.kind === 'fresh') {
    const { operation, verifyNoLegacy } = value
    if (typeof verifyNoLegacy !== 'function') reject()
    return Object.freeze({ kind: 'fresh', operation, verifyNoLegacy: verifyNoLegacy.bind(value) })
  }
  if (value.kind === 'legacy') {
    const { claim, verify, confirm } = value
    if (typeof verify !== 'function' || typeof confirm !== 'function') reject()
    return Object.freeze({ kind: 'legacy', claim: structuredClone(claim), verify: verify.bind(value), confirm: confirm.bind(value) })
  }
  reject()
}

async function installInContext(ctx: Context, input: InstallOptions, dir: string, live: () => boolean,
  releases: Array<[string, () => unknown]>) {
  const { legacyRoot, root, endpointDirectory, budget, config, health, recover } = input
  const address = coordinates(input)
  const journal = installerDirectory(legacyRoot)
  const previous = recover === undefined ? undefined : readInstallationPlan(journal)
  const original = previous && observeInstallationMedium(legacyRoot)
  if (previous && (previous.reservation.operation !== recover || previous.coordinates !== address ||
    original?.digest !== previous.medium)) reject()
  let stored = previous && pinInstallationPlan(journal, previous)
  if (!previous && (lstatSync(journal, { throwIfNoEntry: false }) || lstatSync(root, { throwIfNoEntry: false }))) reject()
  const planned = previous ? { ok: true as const, value: previous.reservation } : await planProfileInstallation(dir, budget)
  if (!planned.ok) throw new Error(planned.error.code)
  const plan = planned.value
  const { profile, locator, operation } = plan
  const { digest, value } = inspect(input, plan)
  if (previous && previous.inspection !== digest) reject()
  const preflight = () => {
    requireLive(budget)
    if (profileDirectory(ctx) !== dir || installedAuthority(ctx) || ctx.get('multiRootRegistry') ||
      coordinates(input) !== address || (previous && (!stored?.() || !original?.current())) ||
      (input.sessionId && !live())) reject()
  }
  // Recovery carries a reservation, never the authority to rebind its spelling.
  const actual = await inspectProfileDirectory(dir, budget)
  if (!actual.ok || actual.value.locator !== locator || actual.value.anchor !== profile.anchor) throw new Error('profile-mismatch')
  preflight()
  const supplied = await input.authorize(structuredClone(plan))
  preflight()
  if (!supplied) reject()
  const approval = snapshotApproval(supplied)
  // Keep one physical pin through the last effect. A deployment callback can
  // outlive or change the live Profile, even if its own verdict is positive.
  const candidates = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: candidates })
  const pinned = await physical.pin(candidates.bind(dir), budget)
  if (!pinned.ok) throw new Error('profile-mismatch')
  const sameProfile = () => {
    try {
      if (profileDirectory(ctx) !== dir || realpathSync.native(dir) !== pinned.value.canonical) return false
      const match = physical.compare(pinned.value, profile.anchor)
      return match.ok && match.value === 'same'
    } catch { return false }
  }
  releases.push(['Profile', () => pinned.value.dispose()])
  if (inspect(input, plan).digest !== digest) reject()
  preflight()
  if (!sameProfile()) throw new Error('profile-mismatch')
  if ((approval.kind === 'fresh' ? approval.operation : approval.claim.op) !== operation) reject()
  const authorization = sha256Hex(canonicalJson(approval.kind === 'fresh'
    ? { kind: approval.kind, operation } : { kind: approval.kind, claim: approval.claim }))
  if (previous && authorization !== previous.authorization) reject()
  const branded = () => !!ctx.get('multiRootCompat') && !!ctx.get('multiRootProviders') &&
    isMultiRootProvider(ctx.get('fs'), 'fs') && isMultiRootProvider(ctx.get('sandbox'), 'sandbox')
  if (approval.kind === 'legacy' && (!live() || !approval.confirm || !branded())) reject()
  let lookup: SealRequest | undefined
  let remember: ((request: SealRequest) => void) | undefined
  const bound = () => {
    requireLive(budget)
    // The idle installation context must stay free of a Registry row through
    // every callback: verifyNoLegacy/inspect can leave one mounted before
    // publication, and bound() runs before and after each of them.
    return ctx.get('multiRootRegistry') === undefined &&
      (!input.sessionId || live()) && (approval.kind !== 'legacy' || branded()) &&
      profileDirectory(ctx) === dir && (!stored || stored()) && coordinates(input) === address
  }
  // Verify the live inputs on return from either management callback.
  // The final physical comparison uses the original pin, never a replacement.
  const current = (verify?: () => boolean) => {
    if (!bound() || inspect(input, plan).digest !== digest) return false
    if (verify && (!bound() || verify() !== true || inspect(input, plan).digest !== digest)) return false
    return bound() && sameProfile()
  }
  const installation: Installation = approval.kind === 'fresh'
    ? { ...approval, verifyNoLegacy: () => current(() => approval.verifyNoLegacy()) }
    : { ...approval, verify: claim => current(() => approval.verify(claim)) }
  stageAuthorityLaunch(ctx, {
    ...limitOption(input), root, endpointDirectory, profile: { ...profile, run: randomUUID() as Id }, locator, config, health, budget,
    activation: profile.bindingEpoch, hostKind: input.host, artifact: value.artifact, install: value.install,
    connection: sha256Hex(randomUUID()), installation,
    reservation: {
      recover: !!previous,
      lookup: () => lookup,
      remember(request) {
        if (!remember || lookup) reject()
        remember(request)
      },
      async locked(medium, held) {
        const record = { reservation: plan, coordinates: address, medium, inspection: digest, authorization }
        if (!previous) {
          if (lstatSync(root, { throwIfNoEntry: false })) reject()
          await persistInstallationPlan(journal, record, held)
        }
        stored = pinInstallationPlan(journal, record)
        lookup = sealRequest(journal, record)
        if (!held()) reject()
        remember = request => {
          if (!held()) reject()
          lookup = sealRequest(journal, record, request, held)
          stored = pinInstallationPlan(journal, record)
          if (!lookup || !held()) reject()
        }
        return journal
      },
    },
  })
  releases.push(['Authority', () => disposeInstalledAuthority(ctx)])
  const error = await activateInstalledAuthority(ctx, installedAuthority(ctx)!, legacyRoot)
  if (error) throw new Error(error)
  if (!current()) reject()
  if (installation.kind === 'legacy') {
    const { getProductionRuntime, disposeProductionRuntime } = await import('./runtime.ts')
    // Keep the original disposal promise reachable even if Cordis starts
    // best-effort teardown first and removes the cache entry.
    const runtime = await getProductionRuntime(ctx)
    releases.push(['Runtime', async () => {
      await disposeProductionRuntime(ctx)
      if (runtime.ok) await runtime.value.dispose()
    }])
    if (!runtime.ok) throw new Error(runtime.error.code)
    const { confirmInstalledMigration } = await import('./migration.ts')
    if (!current()) reject()
    const receipt = await confirmInstalledMigration(ctx, input.sessionId!, budget)
    return { reservation: plan, receipt }
  }
  return { reservation: plan }
}

/** Cold boot cannot reserve, provision, claim a legacy domain or repair missing media. */
export async function openInstalledSupervisor(options: Management &
  Pick<SupervisorOptions, 'entry' | 'args' | 'execArgv' | 'confirm' | 'desiredEnhancedVersion' | 'confirmRestart'> & {
    dir: string
    budget: Budget
    readVerifiedCatalog(): string
  }) {
  const input = Object.freeze({ ...options })
  const { dir, budget, root, endpointDirectory, config, health, legacyRoot, host, entry, confirm, readVerifiedCatalog } = input
  requireLive(budget)
  const args = [...(input.args ?? [])]
  const execArgv = [...(input.execArgv ?? [])]
  const program = inspectHostProgram(entry, args, execArgv)
  const journal = installerDirectory(legacyRoot)
  const record = readInstallationPlan(journal)
  const journalDigest = sha256Hex(canonicalJson(record))
  const pinned = pinInstallationPlan(journal, record)
  if (pendingCreation(journal, record)) reject()
  const { reservation } = record
  const { locator, profile } = reservation
  const actual = await inspectProfileDirectory(dir, budget)
  if (!actual.ok || actual.value.locator !== locator || actual.value.anchor !== profile.anchor) reject()
  const medium = observeInstallationMedium(legacyRoot)
  if (medium.digest !== record.medium) reject()
  // Retain the verified directory across management callbacks and later starts.
  const candidates = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: candidates })
  const held = await physical.pin(candidates.bind(dir), budget)
  if (!held.ok) reject()
  let lost = false
  const checkMedium = (authenticate = false) => {
    if (lost) reject()
    try {
      const match = physical.compare(held.value, profile.anchor)
      if (!match.ok || match.value !== 'same' || realpathSync.native(dir) !== held.value.canonical ||
        !pinned() || coordinates(input) !== record.coordinates || realpathSync.native(root) !== root ||
        !medium.current() || (authenticate && (canonicalJson(readInstallationPlan(journal)) !== canonicalJson(record) ||
          observeInstallationMedium(legacyRoot).digest !== record.medium))) reject()
    } catch {
      lost = true
      reject()
    }
  }
  const checked = <T>(read: () => T, authenticate = false): T => {
    checkMedium(authenticate)
    try { return read() } finally { checkMedium() }
  }
  const catalog = () => checked(readVerifiedCatalog)
  const inspectCurrent = () => {
    const { value, digest } = checked(() => inspect(input, reservation), true)
    if (digest !== record.inspection || value.program !== program || !value.evidencePin) reject()
    verifyInstalledModes(value.evidencePin, value.enhancedEvidencePin, catalog(), { ...value, host })
    const { install, coreDigest, artifact, overlayDigest, evidencePin } = value
    return { install, coreDigest, artifact, overlayDigest, evidencePin,
      ...(value.enhancedEvidencePin !== undefined && { enhancedEvidencePin: value.enhancedEvidencePin }) }
  }
  try {
    inspectCurrent()
    requireLive(budget)
    const supervisor = await openLaunchSupervisor({
      root: journal, profile, host, entry, confirm, readVerifiedCatalog: catalog, inspect: inspectCurrent,
      args, execArgv,
      ...(input.desiredEnhancedVersion && { desiredEnhancedVersion: input.desiredEnhancedVersion }),
      ...(input.confirmRestart && { confirmRestart: input.confirmRestart }),
      authorityAddress: { program, journalDigest, root, endpointDirectory, config, health, locator, ...limitOption(input) },
    })
    let closing: Promise<void> | undefined
    return {
      ...supervisor,
      close() {
        // An incomplete drain still owns the pin. Allow the owner to retry.
        return closing ??= supervisor.close().then(async () => {
          // A failed release may already have consumed the descriptor. Keep
          // the rejected promise even if the adapter would now report success.
          try { await held.value.dispose() }
          catch (cause) { throw new Error('retirement-incomplete', { cause }) }
        }, error => {
          closing = undefined
          throw error
        })
      },
    }
  } catch (error) {
    try { await held.value.dispose() }
    catch (release) {
      throw new AggregateError([error, release], 'retirement-incomplete', { cause: error })
    }
    throw error
  }
}
