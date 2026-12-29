/** Installer-only creation of a fresh Store. Attachment never enters this path. */
import { importLegacyRegistry, migrationOperation, verifyInstalledMigration, verifyHighWater, type MigrationSource } from '@dsh-plugin-multi-root-workspace/authority/owner'
import { withInstallationResources } from './profile-authority.ts'
import { join } from 'node:path'
import { pendingCreation, readInstallationPlan } from './installation-plan.ts'
import { lstatSync } from 'node:fs'
import type { Budget, Hash, Id, IdentityBinding, Platform, Profile, Result, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createPlatformLeaseProvider, installationRecovery, prepareProtectedStore, protectedStorePaths, verifyProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { openSqliteIdentityIndex, openSqliteStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'

/**
 * Reserve a fresh Profile and publish it only after the initial high-water
 * mark is durable. The installer persists the random identities and operation
 * before calling, and must rule out legacy media separately.
 */
export async function provisionAuthorityStore(input: {
  root: string
  platform?: Platform
  profile: Profile
  locator: Hash
  operation: Id
  budget: Budget
  /** The installer keeps the old medium locked across the final Index CAS. */
  verifyInstallation?: () => boolean
  medium?: Hash
  recover?: boolean
  reserve?(): Promise<string>
  onPublished?(binding: IdentityBinding): void
  legacy?: Readonly<{
    profile: Id
    store: Profile['store']
    epoch: U64
    op: Id
    read(op: Id): MigrationSource | undefined
  }>
}): Promise<Result<IdentityBinding>> {
  const { root, profile, locator, budget } = input
  const { store, anchor, bindingEpoch: epoch } = profile
  if (!input.operation || epoch !== '1' || budget.signal.aborted || performance.now() >= budget.deadlineMonoMs) {
    return fail('identity-invalid', 'fresh installation requires a live initial operation')
  }
  const proofCurrent = () => {
    try { return input.verifyInstallation ? input.verifyInstallation() === true : input.medium === undefined }
    catch { return false }
  }
  if (input.medium && !proofCurrent()) return fail('legacy-writer-not-isolated', 'installation medium unavailable')
  const { legacy } = input
  if (legacy && (legacy.profile !== profile.id || legacy.store !== store || legacy.epoch !== epoch)) {
    return fail('profile-mismatch', 'legacy installation belongs to another Profile')
  }
  const source = legacy?.read(input.operation)
  if (legacy && (legacy.op !== input.operation || !source?.claims?.length || !source.isolation)) {
    return fail('legacy-writer-not-isolated', 'controlled source and explicit claims required')
  }
  const operation = sha256Hex(canonicalJson({ legacy: legacy ? {
    claims: source!.claims, isolation: source!.isolation,
  } : null, kind: 'fresh', operation: input.operation, profile: profile.id,
    store, locator, anchor, epoch })) as string as Id
  const bindMedium = (value: Id): Id => input.medium ? ('medium-v1:' + input.medium + ':' + value) as Id : value
  const reservation: IdentityBinding = {
    profile: profile.id, locator, anchor, store, epoch, phase: 'reserved', sourceStore: null, operation: bindMedium(operation),
  }
  const pinned = source ? migrationOperation(input.operation, store, source, operation) : ok(operation)
  if (!pinned.ok) return pinned
  const published: IdentityBinding = { ...reservation, phase: 'active', operation: bindMedium(pinned.value) }
  const publish = (index: import('@dsh-plugin-multi-root-workspace/application/ports').IdentityIndex) => {
    if (!proofCurrent()) return fail('legacy-writer-not-isolated', 'installation proof lost before publication')
    const result = index.update(published, reservation)
    if (result.ok) input.onPublished?.(result.value)
    return result
  }
  // Decode the claim before persisting a reservation. The management
  // callback supplies an address, never a verdict authorizing new media.
  let pending: ReturnType<typeof pendingCreation>
  if (input.reserve) {
    const journal = await input.reserve()
    if (!proofCurrent()) return fail('legacy-writer-not-isolated', 'reservation proof expired')
    const record = readInstallationPlan(journal)
    const expected = record.reservation
    if (!input.medium || input.medium !== record.medium || expected.operation !== input.operation ||
      expected.locator !== locator || expected.profile.id !== profile.id || expected.profile.store !== store ||
      expected.profile.anchor !== anchor || expected.profile.bindingEpoch !== epoch) {
      return fail('profile-mismatch', 'the reservation belongs to another installation')
    }
    pending = pendingCreation(journal, record)
    if (!input.recover && !pending) return fail('identity-missing', 'initial creation proof missing')
  }
  let initial: boolean
  let existing: ReturnType<typeof protectedStorePaths> | undefined
  try {
    initial = !lstatSync(root, { throwIfNoEntry: false })
    if (input.recover === false && !initial) return fail('store-mismatch', 'installation target already exists')
    if (input.recover && ((initial && !pending) || !input.medium || !proofCurrent())) {
      return fail('identity-missing', 'recovery cannot recreate an installation')
    }
    if (!initial) {
      const paths = protectedStorePaths({ root, store })
      if (input.recover || lstatSync(join(root, '.installation-v1'), { throwIfNoEntry: false })) {
        const verified = verifyProtectedStore(paths)
        if (!verified.ok) return verified
        existing = paths
      } else if (!lstatSync(paths.identityDatabase, { throwIfNoEntry: false })?.size) {
        return fail('identity-missing', 'empty or absent Index has no installation proof')
      }
    }
  } catch {
    return fail('store-path-unsafe', 'cannot inspect protected root')
  }
  const layout = existing && input.recover ? ok(existing) : await prepareProtectedStore({ root, store, exclusiveRoot: initial, ...(input.platform ? { platform: input.platform } : {}) })
  if (!layout.ok) return layout
  const { directory, identityDirectory, database } = layout.value
  const recovery = installationRecovery(layout.value, bindMedium(operation))
  if (!recovery.ok) return recovery
  if (pending) {
    if (!recovery.value.pristine() || !pending.current() || !proofCurrent()) {
      return fail('identity-missing', 'creation requires both original protected layouts')
    }
    pending.consume()
    if (!recovery.value.pristine()) return fail('identity-missing', 'installation target changed')
  }
  if (input.medium && !proofCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed before reservation')
  const index = await openSqliteIdentityIndex({
    identityDirectory, createIfMissing: false, requireInitialized: !recovery.value.initialize,
    initializationCurrent: recovery.value.pristine,
  })
  let replay = false
  if (!index.ok) return index
  const checked = await withInstallationResources<Result<IdentityBinding> | undefined>(own => {
    own('Index', index.value)
    try {
      if (input.medium && !proofCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed during Index open')
      if (!recovery.value.storeCurrent()) return fail('identity-missing', 'installation proof changed before reservation')
      const current = index.value.binding(profile.id)
      if (!current.ok) return current
      if (current.value === null) {
        const high = index.value.highWater(store)
        if (!high.ok) return high
        if (high.value || lstatSync(database).size !== 0) return fail('store-mismatch', 'cannot claim an existing Store')
        const bound = index.value.bind(reservation)
        if (!bound.ok) return bound
      } else if (canonicalJson(current.value) === canonicalJson(published)) {
        // A journaled install can lose its reply after the Owner has started.
        // Leave the live checkpoint to strict attachment, never initialize it again.
        if (input.recover && (legacy || input.reserve) && proofCurrent()) return ok(published)
        replay = true
      } else if (canonicalJson(current.value) !== canonicalJson(reservation)) {
        return fail('profile-mismatch', 'installation requires the exact pending reservation')
      }
    } catch {
      return fail('store-missing', 'fresh Store media unavailable')
    }
    return undefined
  })
  if (checked) return checked
  const acquired = await createPlatformLeaseProvider({ directory, store }).acquire(profile, budget)
  if (!acquired.ok) return acquired
  return withInstallationResources<Result<IdentityBinding>>(async own => {
    own('Lease', acquired.value)
    if (input.medium && !proofCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed before opening Store')
    if (!recovery.value.storeCurrent()) return fail('identity-missing', 'installation proof changed before Store open')
    const opened = await openSqliteStore({
      initializationCurrent: recovery.value.canInitializeStore,
      ...(input.medium ? { mediumCurrent: proofCurrent } : {}),
      store, directory, identityDirectory, ...(replay ? { attach: published } : { reservation }), resolveProof: () => undefined,
    })
    if (!opened.ok) return opened
    own('Store', opened.value)
    const { identity } = opened.value
    const state = opened.value.info(acquired.value)
    if (!state.ok) return state
    const meta = state.value
    try { recovery.value.consume() } catch { return fail('identity-missing', 'installation proof changed before consumption') }
    if (legacy) {
      if (meta.bindingEpoch !== epoch || meta.rev !== '0' || (meta.phase !== 'pending' && meta.phase !== 'live')) {
        return fail('store-mismatch', 'legacy import requires a reserved initial Store')
      }
      const lease = acquired.value
      if (replay) {
        const rows = opened.value.installationMigrations(lease)
        if (!rows.ok) return rows
        const verified = verifyInstalledMigration(published.operation, rows.value)
        if (!verified.ok) return verified
        const mark = identity.highWater(store)
        if (!mark.ok) return mark
        if (!mark.value || mark.value.gen !== meta.gen || mark.value.rev !== meta.rev ||
          mark.value.receiptDigest !== sha256Hex('') || meta.phase !== 'live') {
          return fail('store-mismatch', 'published migration state does not match initial checkpoint')
        }
        return ok(published)
      }
      const recovered = await opened.value.recover(lease, budget)
      if (!recovered.ok) return recovered
      const water = await verifyHighWater({ store: opened.value, lease })
      if (!water.ok) return water
      const live = legacy.read(input.operation)
      if (!live || !live.isolation || !live.claims?.length ||
        canonicalJson(live.isolation) !== canonicalJson(source!.isolation) ||
        canonicalJson(live.claims) !== canonicalJson(source!.claims)) {
        return fail('legacy-conflict', 'migration source changed before import')
      }
      const imported = await importLegacyRegistry({
        ...live, op: input.operation, store: opened.value, lease, budget,
      })
      if (!imported.ok) return imported
      if (imported.value.stage !== 'imported' || !legacy.read(input.operation)) {
        return fail('legacy-conflict', 'migration source unavailable at publication')
      }
      const rows = opened.value.installationMigrations(lease)
      if (!rows.ok) return rows
      const verified = verifyInstalledMigration(published.operation, rows.value)
      if (!verified.ok) return verified
      const held = lease.assertHeld()
      if (!held.ok) return held
      if (budget.signal.aborted || performance.now() >= budget.deadlineMonoMs) {
        return fail('authority-unavailable', 'migration stopped before publication')
      }
      return publish(identity)
    }
    if (meta.gen !== '0' || meta.rev !== '0' || meta.bindingEpoch !== epoch || meta.phase !== 'pending') {
      return fail('store-mismatch', 'reserved Store is no longer pristine')
    }
    if (replay) {
      const mark = identity.highWater(store)
      if (!mark.ok) return mark
      if (mark.value?.gen !== '0' || mark.value.rev !== '0' || mark.value.receiptDigest !== sha256Hex('')) {
        return fail('store-mismatch', 'unexpected initial high-water mark')
      }
      return ok(published)
    }
    const held = acquired.value.assertHeld()
    if (!held.ok) return held
    if (input.medium && !proofCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed before checkpoint')
    const mark = identity.advanceHighWater({ store, gen: '0' as U64, rev: '0' as U64, receiptDigest: sha256Hex('') })
    if (!mark.ok) return mark
    if (budget.signal.aborted || performance.now() >= budget.deadlineMonoMs) {
      return fail('authority-unavailable', 'installation stopped before publication')
    }
    return publish(identity)
  })
}
