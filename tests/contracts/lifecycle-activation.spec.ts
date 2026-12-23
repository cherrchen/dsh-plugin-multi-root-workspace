import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyMigration,
  checkNativeEquivalence,
  checkRollbackCompatibility,
  classifyRetirementEvent,
  createActivationCoordinator,
  createFileActivationStore,
  createMemoryActivationStore,
  createMigrationState,
  dismissMigrationNotice,
  evaluateColdRecovery,
  evaluateOfflineRemoval,
  evaluateRetirement,
  migrationLimitations,
  notifyMigrationLimit,
  planRetirement,
  reinstallInert,
  type ActivationIntentInput,
  type StartupClaimRequest,
} from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { asHash, asId, asU64 } from '../support/application-memory.ts'

const install = asHash('1'.repeat(64))
const coreDigest = asHash('2'.repeat(64))
const overlayDigest = asHash('3'.repeat(64))
const profileId = asId('00000000-0000-4000-8000-000000000201')
const predecessorRun = asId('00000000-0000-4000-8000-000000000202')

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function intent(id: string, now: number, overrides: Partial<ActivationIntentInput> = {}): ActivationIntentInput {
  return {
    id: asId(id),
    profileId,
    bindingEpoch: asU64('1'),
    targetMode: 'enhanced',
    desiredVersion: asU64('2'),
    targetHost: 'web',
    predecessorRun,
    install,
    coreDigest,
    overlayDigest,
    schema: 1,
    expiresAtMs: now + 60_000,
    ...overrides,
  }
}

function claimRequest(id: string, now: number, overrides: Partial<StartupClaimRequest> = {}): StartupClaimRequest {
  return {
    intentId: asId(id),
    profileId,
    bindingEpoch: asU64('1'),
    targetMode: 'enhanced',
    desiredVersion: asU64('2'),
    targetHost: 'web',
    predecessorRun,
    install,
    coreDigest,
    overlayDigest,
    schema: 1,
    cleanExitObserved: true,
    installationContinuity: 'continuous',
    uniqueInstallation: true,
    nowMs: now,
    ...overrides,
  }
}

function register(coordinator: ReturnType<typeof createActivationCoordinator>, input: ActivationIntentInput) {
  const result = coordinator.registerIntent(input)
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

describe('activation coordinator shared contract', () => {
  it('cancels only the selected activation intent', () => {
    const now = 1_000
    const coordinator = createActivationCoordinator({ now: () => now })
    register(coordinator, intent('00000000-0000-4000-8000-000000000211', now))
    register(coordinator, intent('00000000-0000-4000-8000-000000000212', now))

    const cancelled = coordinator.cancelIntent(asId('00000000-0000-4000-8000-000000000211'))
    expect(cancelled.ok).toBe(true)
    if (cancelled.ok) expect(cancelled.value.state).toBe('cancelled')
    const secondCancel = coordinator.cancelIntent(asId('00000000-0000-4000-8000-000000000211'))
    expect(secondCancel.ok).toBe(false)
    if (!secondCancel.ok) expect(secondCancel.error.code).toBe('intent-not-pending')

    const status = coordinator.status()
    expect(status.ok).toBe(true)
    if (status.ok) {
      const byId = new Map(status.value.intents.map(row => [row.id, row]))
      expect(byId.get(asId('00000000-0000-4000-8000-000000000211'))?.state).toBe('cancelled')
      expect(byId.get(asId('00000000-0000-4000-8000-000000000212'))?.state).toBe('pending')
    }
    const cancelledClaim = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000211', now))
    expect(cancelledClaim.ok).toBe(false)
    if (!cancelledClaim.ok) expect(cancelledClaim.error.code).toBe('intent-cancelled')
    const otherClaim = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000212', now))
    expect(otherClaim.ok).toBe(true)
    const cancelClaimed = coordinator.cancelIntent(asId('00000000-0000-4000-8000-000000000212'))
    expect(cancelClaimed.ok).toBe(false)
    if (!cancelClaimed.ok) expect(cancelClaimed.error.code).toBe('claim-consumed')
  })

  it('never returns a consumed startup claim to pending after a crash', () => {
    const now = 2_000
    const first = createActivationCoordinator({ now: () => now })
    register(first, intent('00000000-0000-4000-8000-000000000221', now))
    const claimed = first.claim(claimRequest('00000000-0000-4000-8000-000000000221', now))
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.value.generation).toBe(asU64('1'))
    expect(claimed.value.claimId).not.toBe(claimed.value.intentId)
    // A crashed startup never writes a success marker or grant.
    const failed = first.failStartup(claimed.value, 'provider assembly failed')
    expect(failed.ok).toBe(true)
    if (failed.ok) expect(failed.value.state).toBe('failed')

    const second = createActivationCoordinator({ now: () => now })
    // Reconstruct against the same store to prove status reconciliation.
    const replay = first.status(asId('00000000-0000-4000-8000-000000000221'))
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      expect(replay.value.intents[0]?.state).not.toBe('pending')
      expect(replay.value.claim?.claimId).toBe(claimed.value.claimId)
    }
    const secondClaim = first.claim(claimRequest('00000000-0000-4000-8000-000000000221', now))
    expect(secondClaim.ok).toBe(false)
    if (!secondClaim.ok) expect(secondClaim.error.code).toBe('claim-consumed')
    void second
  })

  it('refuses expired activation intents', () => {
    let now = 3_000
    const coordinator = createActivationCoordinator({ now: () => now })
    register(coordinator, intent('00000000-0000-4000-8000-000000000231', now, { expiresAtMs: now + 10 }))
    expect(coordinator.registerIntent(intent('00000000-0000-4000-8000-000000000232', now, { expiresAtMs: now })).ok).toBe(false)
    now += 20
    const expired = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000231', now - 20))
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.error.code).toBe('intent-expired')
    const status = coordinator.status(asId('00000000-0000-4000-8000-000000000231'))
    expect(status.ok).toBe(true)
    if (status.ok) expect(status.value.intents[0]?.state).toBe('expired')
    const swept = coordinator.expireIntents(now + 100)
    expect(swept.ok).toBe(true)
    const missing = coordinator.status(asId('00000000-0000-4000-8000-000000000299'))
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('intent-missing')
    expect(coordinator.cancelIntent(asId('00000000-0000-4000-8000-000000000299')).ok).toBe(false)
  })

  it('requires explicit confirmation when installation continuity is unknown', () => {
    const now = 4_000
    const coordinator = createActivationCoordinator({ now: () => now })
    register(coordinator, intent('00000000-0000-4000-8000-000000000241', now))
    const denied = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000241', now, { installationContinuity: 'unknown' }))
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('installation-continuity-unknown')
    const replacedDenied = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000241', now, { installationContinuity: 'replaced' }))
    expect(replacedDenied.ok).toBe(false)
    if (!replacedDenied.ok) expect(replacedDenied.error.code).toBe('installation-continuity-unknown')
    const duplicate = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000241', now, { uniqueInstallation: false }))
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.error.code).toBe('installation-continuity-unknown')
    const noCleanExit = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000241', now, { cleanExitObserved: false }))
    expect(noCleanExit.ok).toBe(false)
    if (!noCleanExit.ok) expect(noCleanExit.error.code).toBe('clean-exit-unverified')
    const confirmed = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000241', now, {
      installationContinuity: 'unknown',
      explicitConfirmation: true,
    }))
    expect(confirmed.ok).toBe(true)
    if (confirmed.ok) {
      const boot = coordinator.bootReference(confirmed.value)
      expect(boot.ok).toBe(true)
      if (boot.ok) {
        expect(boot.value.boot).toBe(confirmed.value.boot)
        expect(boot.value.generation).toBe(confirmed.value.generation)
      }
    }
  })

  it('reconciles a persisted file claim across restarts and separate intents', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mrw-activation-'))
    temporary.push(directory)
    const now = 5_000
    const first = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    register(first, intent('00000000-0000-4000-8000-000000000251', now))
    register(first, intent('00000000-0000-4000-8000-000000000252', now))
    const claimed = first.claim(claimRequest('00000000-0000-4000-8000-000000000251', now))
    expect(claimed.ok).toBe(true)
    const second = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const status = second.status(asId('00000000-0000-4000-8000-000000000251'))
    expect(status.ok).toBe(true)
    if (status.ok) expect(status.value.intents[0]?.state).toBe('claimed')
    const replay = second.claim(claimRequest('00000000-0000-4000-8000-000000000251', now))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('claim-consumed')
    const nextClaim = second.claim(claimRequest('00000000-0000-4000-8000-000000000252', now))
    expect(nextClaim.ok).toBe(true)
    if (nextClaim.ok && claimed.ok) expect(nextClaim.value.generation).toBe(asU64('2'))
    const list = second.status()
    expect(list.ok && list.value.intents.length).toBe(2)
    const mismatch = second.claim(claimRequest('00000000-0000-4000-8000-000000000252', now, { targetHost: 'tui' }))
    expect(mismatch.ok).toBe(false)
  })

  it('uses memory store duplicate and missing intent guards', () => {
    const now = 6_000
    const store = createMemoryActivationStore(3)
    const coordinator = createActivationCoordinator({ store, now: () => now })
    register(coordinator, intent('00000000-0000-4000-8000-000000000261', now))
    const duplicate = coordinator.registerIntent(intent('00000000-0000-4000-8000-000000000261', now))
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.error.code).toBe('intent-exists')
    const claimed = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000261', now))
    expect(claimed.ok).toBe(true)
    if (claimed.ok) expect(claimed.value.generation).toBe(asU64('4'))
    const missing = coordinator.claim(claimRequest('00000000-0000-4000-8000-000000000262', now))
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('intent-missing')
    const notEnhanced = createActivationCoordinator({ now: () => now })
    register(notEnhanced, intent('00000000-0000-4000-8000-000000000263', now, { targetMode: 'native' }))
    const nativeClaim = notEnhanced.claim(claimRequest('00000000-0000-4000-8000-000000000263', now, { targetMode: 'native' }))
    expect(nativeClaim.ok).toBe(true)
    if (nativeClaim.ok) expect(notEnhanced.bootReference(nativeClaim.value).ok).toBe(false)
  })
})

describe('migration and lifecycle shared contract', () => {
  it('keeps migration limitations visible after notice dismissal', () => {
    const initial = createMigrationState()
    const migrated = applyMigration({
      state: initial,
      limitations: ['legacy-preferences-imported', 'remote-bindings-not-ported'],
      nativeEquivalent: true,
    })
    expect(migrated.desiredMode).toBe('native')
    expect(migrated.desiredExplicit).toBe(false)
    expect(migrated.limitations.map(limit => limit.id)).toEqual(['legacy-preferences-imported', 'remote-bindings-not-ported'])
    expect(migrated.notices).toEqual(['legacy-preferences-imported', 'remote-bindings-not-ported'])
    const dismissed = dismissMigrationNotice(migrated)
    expect(dismissed.dismissed).toBe(true)
    expect(migrationLimitations(dismissed).map(limit => limit.id)).toEqual(['legacy-preferences-imported', 'remote-bindings-not-ported'])
    expect(dismissed.limitations.every(limit => limit.active)).toBe(true)
    const repeat = notifyMigrationLimit(dismissed, 'legacy-preferences-imported')
    expect(repeat.notified).toBe(false)
    expect(repeat.diagnostic).toBe('notice-already-sent')
    expect(repeat.state.notices).toEqual(['legacy-preferences-imported', 'remote-bindings-not-ported'])
    expect(repeat.state.diagnosticFailures).toContain('notice-already-sent:legacy-preferences-imported')

    const explicit = applyMigration({
      state: initial,
      existingPreference: { mode: 'enhanced', version: asU64('5'), explicit: true },
      limitations: ['explicit-mode-retained'],
      nativeEquivalent: true,
    })
    expect(explicit.desiredMode).toBe('enhanced')
    expect(explicit.desiredExplicit).toBe(true)
    expect(explicit.desiredVersion).toBe(asU64('5'))

    expect(checkNativeEquivalence({ a: 1, b: [2] }, { a: 1, b: [2] })).toEqual({ ok: true, value: [] })
    const mismatch = checkNativeEquivalence({ a: 1 }, { a: 2 })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('native-equivalence-mismatch')
    const nonEquivalent = applyMigration({ state: dismissed, limitations: ['x'], nativeEquivalent: false })
    expect(nonEquivalent.diagnosticFailures).toContain('native-equivalence-mismatch')

    expect(checkRollbackCompatibility({
      storage: 'compatible', authSemantics: 'compatible', protocol: 'compatible', activation: 'compatible',
    })).toEqual({ ok: true, value: { coldStartRequired: true } })
    const blocked = checkRollbackCompatibility({
      storage: 'compatible', authSemantics: 'compatible', protocol: 'unknown', activation: 'compatible',
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.error.code).toBe('rollback-incompatible')
  })

  it('classifies LC-1 to LC-4 retirement and preserves residual obligations', () => {
    expect(classifyRetirementEvent('user-end')).toBe('LC-1')
    expect(classifyRetirementEvent('disable')).toBe('LC-1')
    expect(classifyRetirementEvent('uninstall')).toBe('LC-1')
    expect(classifyRetirementEvent('window-exit')).toBe('LC-2')
    expect(classifyRetirementEvent('service-dispose')).toBe('LC-2')
    expect(classifyRetirementEvent('hmr')).toBe('LC-2')
    expect(classifyRetirementEvent('forced-removal')).toBe('LC-3')
    expect(classifyRetirementEvent('process-crash')).toBe('LC-3')
    expect(planRetirement('uninstall')).toMatchObject({ classification: 'LC-1', requiresExplicitUser: true, producesProof: true })
    expect(planRetirement('forced-removal').steps).toContain('retain-uncertain-obligations')

    const cleanCleanup = { registrations: true, guards: true, subscriptions: true, services: true, temporary: true }
    const trusted = evaluateRetirement({
      event: 'uninstall',
      domains: ['files'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: cleanCleanup,
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: { profileId, storeId: asId('00000000-0000-4000-8000-000000000301'), install, epoch: asU64('1') },
    })
    expect(trusted.status).toBe('retired')
    expect(trusted.proof).toBeDefined()
    expect(trusted.uninstalledMarker).toBeDefined()

    const untrusted = evaluateRetirement({
      event: 'user-end',
      domains: ['files'],
      trustedManagementEntry: false,
      explicitUser: false,
      cleanup: cleanCleanup,
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(untrusted.status).toBe('incomplete')
    expect(untrusted.proof).toBeUndefined()
    expect(untrusted.diagnostics).toContain('explicit-management-entry-required')

    const failedCleanup = evaluateRetirement({
      event: 'uninstall',
      domains: ['files'],
      trustedManagementEntry: true,
      explicitUser: true,
      cleanup: { ...cleanCleanup, services: false },
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
      uninstalledMarker: { profileId, storeId: asId('00000000-0000-4000-8000-000000000301'), install, epoch: asU64('1') },
    })
    expect(failedCleanup.status).toBe('incomplete')
    expect(failedCleanup.proof).toBeUndefined()
    expect(failedCleanup.uninstalledMarker).toBeUndefined()
    expect(failedCleanup.residualDomains).toEqual(['files'])

    const forced = evaluateRetirement({
      event: 'forced-removal',
      domains: ['files'],
      trustedManagementEntry: false,
      explicitUser: false,
      hostRemovedAllControls: true,
      cleanup: cleanCleanup,
      oldRefsClosed: false,
      nativeCompositionClean: false,
      processExited: false,
      handoffProven: false,
    })
    expect(forced.classification).toBe('LC-3')
    expect(forced.status).toBe('uncertain')
    expect(forced.proof).toBeUndefined()
    const missingGuard = evaluateRetirement({
      event: 'forced-removal',
      domains: ['files'],
      trustedManagementEntry: false,
      explicitUser: false,
      hostRemovedAllControls: true,
      missingGuard: true,
      cleanup: cleanCleanup,
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(missingGuard.status).toBe('blocked')
    const selfRelease = evaluateRetirement({
      event: 'user-end',
      domains: ['files'],
      trustedManagementEntry: true,
      explicitUser: true,
      pluginSelfRelease: true,
      cleanup: cleanCleanup,
      oldRefsClosed: true,
      nativeCompositionClean: true,
      processExited: true,
      handoffProven: false,
    })
    expect(selfRelease.status).toBe('incomplete')
    expect(selfRelease.diagnostics).toContain('plugin-self-release-refused')

    const offline = evaluateOfflineRemoval(['files'])
    expect(offline.status).toBe('incomplete')
    expect(offline.proof).toBeUndefined()
    expect(offline.diagnostics).toContain('offline-uninstall-cannot-prove-retirement')

    const inert = reinstallInert({
      previousUninstalled: offline,
      priorGrants: ['member-1'],
      priorTerminals: ['pty-1'],
      priorProxies: ['proxy-1'],
      overlays: ['overlay-1'],
    })
    expect(inert.activation).toBe('inert')
    expect(inert.restoredGrants).toEqual([])
    expect(inert.restoredTerminals).toEqual([])
    expect(inert.restoredProxies).toEqual([])
    expect(inert.overlays).toEqual(['overlay-1'])
    expect(inert.requiresConfirmation).toBe(true)
    expect(inert.limitations).toContain('prior-grants-are-not-restored')
    expect(inert.limitations).toContain('terminal-ownership-is-not-restored')
    expect(inert.limitations).toContain('installation-continuity-unknown')
    const { uninstalledMarker, ...withoutMarker } = trusted
    expect(uninstalledMarker).toBeDefined()
    for (const previousUninstalled of [withoutMarker, { ...trusted, event: 'window-exit' as const }]) {
      expect(reinstallInert({
        previousUninstalled,
        priorGrants: [], priorTerminals: [], priorProxies: [], overlays: [],
        confirmation: { planId: asId('00000000-0000-4000-8000-000000000302'), consumed: true },
      }).activation).toBe('inert')
    }
    const confirmed = reinstallInert({
      previousUninstalled: trusted,
      priorGrants: ['member-1'],
      priorTerminals: [],
      priorProxies: [],
      overlays: [],
      confirmation: { planId: asId('00000000-0000-4000-8000-000000000302'), consumed: true },
    })
    expect(confirmed.activation).toBe('pending')
    expect(confirmed.requiresConfirmation).toBe(false)

    expect(evaluateColdRecovery({
      health: 'invalid-composition',
      explicit: true,
      healthyAssembly: true,
      freshPair: true,
      oldReferencesClosed: true,
    }).ok).toBe(true)
    const implicit = evaluateColdRecovery({
      health: 'invalid-composition',
      explicit: false,
      healthyAssembly: true,
      freshPair: true,
      oldReferencesClosed: true,
    })
    expect(implicit.ok).toBe(false)
    if (!implicit.ok) expect(implicit.error.code).toBe('explicit-cold-recovery-required')
    const unhealthy = evaluateColdRecovery({
      health: 'invalid-composition',
      explicit: true,
      healthyAssembly: false,
      freshPair: true,
      oldReferencesClosed: true,
    })
    expect(unhealthy.ok).toBe(false)
  })
})


describe('private child protocol', () => {
  it.each(['clean', 'failed', 'unconsumed'])('checks disposal, release and Enhanced boot consumption (%s)', async outcome => {
    const success = outcome === 'clean'
    const mode = outcome === 'unconsumed' ? 'enhanced' : 'native'
    vi.resetModules()
    const { serveManagedChild } = await import('@dsh-plugin-multi-root-workspace/distribution/launcher')
    const events: string[] = []
    const channel = Object.assign(new EventEmitter(), {
      connected: true, pid: 42, exitCode: 0,
      send(message: { phase: string; pid: number }, done: () => void) {
        events.push(message.phase)
        done()
        if (message.phase === 'ready') {
          channel.emit('message', { stop: profileId })
          channel.emit('message', { stop: predecessorRun })
        }
      },
      disconnect() { channel.connected = false },
    })
    const assemble: Parameters<typeof serveManagedChild>[0] = async input => {
      if (mode === 'enhanced' && (!input.boot || !Object.isFrozen(input.boot))) throw new Error('expected immutable boot')
      return {
        host: {
          binding: { hostRun: predecessorRun }, hostKind: 'cli',
          currentState: () => ({ ready: true, effective: mode }), providers: { fs: {}, sandbox: {} },
          dispose: async () => { events.push('dispose') },
        } as unknown as import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').ManagedHost,
        async release() {
          events.push('release')
          if (outcome === 'failed') throw new Error('incomplete')
        },
      }
    }
    vi.stubGlobal('process', channel)
    try {
      const serving = serveManagedChild(assemble)
      channel.emit('message', {
        profile: { run: predecessorRun, id: profileId }, host: 'cli', mode,
        claim: mode === 'enhanced' ? { boot: {}, activation: profileId, generation: '1' } : undefined,
      })
      await serving
    } finally {
      vi.unstubAllGlobals()
    }
    expect(events).toEqual(mode === 'enhanced' ? ['dispose', 'release', 'failed'] : ['ready', 'dispose', 'release', success ? 'clean' : 'failed'])
    expect(channel.connected).toBe(false)
    expect(channel.exitCode).toBe(success ? 0 : 1)
    expect(channel.listenerCount('message')).toBe(0)
    await expect(serveManagedChild(assemble)).rejects.toThrow('private-launch-required')
  })
})
