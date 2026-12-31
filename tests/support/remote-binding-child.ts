/** Independent offline enrollment. The read phase never creates a feature contribution. */
import assert from 'node:assert/strict'
import { realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createRootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import { createManagedHost, createFeatureComposition, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { readInstallationPlan, pinInstallationPlan, serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { createInitialSettings } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import { existingStoreIdentity } from '../../src/authority/native.ts'
import { inspectProfileDirectory } from '../../packages/distribution/src/internal/profile-authority.ts'
import { observeInstallationMedium, installerDirectory } from '../../src/production/legacy-source.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { captureRemoteSource } from '../../src/production/managed-remote-deployment.ts'
import { supervisedRemoteInput } from '../../src/production/managed-remote-runtime.ts'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import { mountDshNativeWorld } from './lifecycle-fixtures.ts'
import { startAuthorityTestHost } from './authority-host.ts'
import { testScope } from './execution-fixtures.ts'
import { provideReadySshProfile } from './ssh-profile.ts'
import { asId, asOpaque } from './application-memory.ts'

const base = process.argv[2]!
const phase = process.argv[3]!
const primary = join(base, 'primary')
const release = '0.2.2-rc.5'

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

await serveManagedChild(async launch => {
  const { profile, mode, install, artifact } = launch
  const legacy = join(base, 'legacy')
  const journal = installerDirectory(legacy)
  const record = readInstallationPlan(journal)
  const pinned = pinInstallationPlan(journal, record)
  const observed = observeInstallationMedium(legacy)
  const plan = record.reservation
  for (const key of ['store', 'id', 'anchor', 'bindingEpoch'] as const) assert.equal(profile[key], plan.profile[key])
  assert.equal(record.medium, observed.digest)
  const paths = [legacy, join(base, 'ipc'), join(base, 'store'), primary]
  const identities = paths.map(path => existingStoreIdentity(path))
  const boundariesCurrent = () => pinned() && observed.current() && paths.every((path, index) => {
    const fresh = existingStoreIdentity(path)
    return fresh.root === path && fresh.id === identities[index]!.id
  })
  const checked = must(await inspectProfileDirectory(primary, {
    signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000,
  }))
  assert.equal(checked.locator, plan.locator)
  assert.equal(checked.anchor, profile.anchor)
  assert(boundariesCurrent())
  let lease: RegistryAuthorityLease | undefined
  const current = () => boundariesCurrent() && lease?.isCurrent() === true
  const mediumGuard = {
    current, digest: observed.digest,
    async acquire() {
      if (!boundariesCurrent()) return false
      lease ??= await RegistryAuthorityLease.acquire(observed.lock, false)
      return current()
    },
  }
  const auth = await startAuthorityTestHost({
    root: join(base, 'store'), endpointDirectory: join(base, 'ipc'), primaryRoot: primary,
    store: profile.store, profileId: profile.id, run: profile.run, anchor: profile.anchor,
    bindingEpoch: profile.bindingEpoch, health: sha256Hex('health'), installedLocator: plan.locator, allowRestricted: false,
    ownerOptions: {
      maxAdditionalRoots: 2, mediumGuard, boundariesCurrent, policyCurrent: boundariesCurrent,
      install, artifact, activation: profile.bindingEpoch,
      protectedPaths: paths.slice(0, 3).map((path, i) => ({ path, kind: i ? 'registry-medium' : 'registry-lease' })),
      primaryDirectory: path => path === primary && realpathSync.native(path) === path && statSync(path).isDirectory()
        ? ok(path) : fail('identity-unverified', 'unexpected primary'),
    },
  })
  assert(current())
  must(await auth.bindOrigin())
  must(await auth.register())
  const world = mode === 'native' ? await mountDshNativeWorld(primary) : undefined
  assert(process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32')
  const scope = testScope({ key: auth.key, primary, roots: [], mode, platform: process.platform })
  const host = must(createManagedHost({
    ...launch, hostKind: launch.host, budget: auth.budget, authority: auth.facade,
    authorityGeneration: auth.authorityHost.generation, scopeResolver: () => ok(scope),
    ...(world ? { providers: world } : {
      enhanced: { sandboxBase: argv => ({ argv }), resolveInvocation: () => fail('invalid-ref', 'offline') },
    }),
  }))
  const releaseHost = async () => {
    try { await world?.dispose(); await auth.dispose() } finally { await lease?.release() }
  }
  try {
    if (mode === 'enhanced') {
      assert(host.enhanced && host.currentState().ready && host.currentState().effective === mode)
      const grants = async () => must(await auth.facade.readRemoteGrants!(auth.origin, auth.budget))
      if (phase === 'register') {
        assert.equal((await grants()).length, 0)
        await register(host, auth, scope, install)
      } else assert.equal(phase, 'read')
      const rows = await grants()
      assert.equal(rows.length, process.platform === 'win32' ? 0 : 1)
      writeFileSync(join(base, phase + '.digest'), digestValue(rows), { flag: 'wx', mode: 0o600 })
    }
    return { host, release: releaseHost }
  } catch (error) {
    await host.dispose()
    await releaseHost()
    throw error
  }
})

async function register(host: ManagedHost, auth: Awaited<ReturnType<typeof startAuthorityTestHost>>,
  scope: ReturnType<typeof testScope>, install: ReturnType<typeof sha256Hex>) {
  const { profile } = host
  const { origin } = auth
  const environmentId = 'env-a', rootId = 'root-a', platform = 'linux', hostKey = 'SHA256:' + 'A'.repeat(43)
  const connection = { host: 'offline.invalid', port: 22 }
  const pin = { ...connection, type: 'ssh-ed25519', fingerprint: hostKey }
  const optIns = { directoryListing: 'stable-path', fileSearch: 'stable-path' }
  const body = { environmentId, rootId, path: '/srv/root', actions: ['read'], optIns }
  const manifest = JSON.stringify({
    schemaVersion: 1, configVersion: 'v1',
    environments: [{ environmentId, platform, account: 'alice', hostKey, namespace: 'ns-a',
      transport: 'sftp', helper: null, connection, transfer: { maxBytes: 8388608, timeoutMs: 15000 }, credentialIsolation: 'unattested' }],
    bindings: [{ primary, environmentId, rootId, path: body.path, actions: body.actions, ...optIns, transfers: [] }],
    revocations: [],
  })
  const stop = new AbortController()
  const proof = Object.freeze({
    profileId: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, anchor: profile.anchor, install,
    version: 'v1', manifest, enabled: true, riskConfirmed: true, controlPlaneReady: true, deploymentVerified: true,
    signal: stop.signal,
    async read() {
      return { connections: [{ connectionId: asId('00000000-0000-4000-8000-000000000001'), environmentId, ...connection, user: 'alice', platform: 'linux' as const,
        hostKeyFingerprint: hostKey, credentialRef: 'offline-placeholder' }], hostKeys: [{ ...pin, digest: digestValue(pin) }] }
    },
  })
  const bind = captureRemoteSource({ inspectRemoteFiles: () => proof })!({}, profile)!
  const live = () => host.currentState().ready && host.currentState().effective === 'enhanced' &&
    host.enhanced?.fs === host.providers.fs && host.enhanced?.sandbox === host.providers.sandbox
  const ctx = new Context()
  ctx.provide('multiRootCompat', { report: { release, verdict: 'supported' } } as never)
  const installation = { profile, install }
  const missing = bind(installation, live)!
  assert.equal(supervisedRemoteInput(ctx, profile, release, missing, live), undefined)
  assert(!missing.current())
  provideReadySshProfile(ctx, base, release)
  const lease = bind(installation, live)!
  try {
    const input = supervisedRemoteInput(ctx, profile, release, lease, live)
    assert(input && input.current(profile, 'v1') && input.enabled() && input.riskConfirmed())
    assert(!input.current(profile, 'v2'))
    assert(!input.current({ ...profile }, 'v1'))
    const deny = async () => fail('remote-disabled', 'offline')
    const state = createInitialSettings({ desiredMode: 'enhanced', effectiveMode: 'enhanced', values: {} })
    const composition = must(await createFeatureComposition({
      host, release, applyInitialSettings: false,
      sessions: () => [{ id: origin.session, epoch: origin.epoch, header: { cwd: primary }, live: true }],
      rootsView: async () => {
        const current = must(await auth.facade.list(origin, auth.budget))
        assert.equal(current.rows.length, 0)
        return ok(createRootsView({ key: auth.key, version: current.version, primaryRoot: primary,
          sessionMode: 'workspace-write', mode: 'enhanced', scope, rows: [], limit: 16, count: 0 }))
      },
      settings: () => ({ ...state, values: { ...state.values, remoteMode: 'personal',
        get remoteEnvironments() { return input.current(profile, 'v1') && input.enabled() },
        get remoteRiskConfirmed() { return input.current(profile, 'v1') && input.riskConfirmed() },
      } }),
      remote: {
        manifest: input.manifest, environment: input.environment,
        store: { load: () => input.store.load(), update: deny },
        hostKeys: {
          scanCandidates: deny, saveKnownHosts: deny, parseKnownHosts: line => ok([JSON.parse(line)]),
          async currentPin(hostname, port) {
            const meta = must(await input.store.load())
            const key = meta.hostKeys.find(k => k.host === hostname && k.port === port)
            return key ? ok(JSON.stringify({ type: key.type, fingerprint: key.fingerprint })) : deny()
          },
        },
        transport: {
          async capabilities() { return ok({ read: true, list: true, 'sftp-search-v1': true }) },
          async pinHost() { return ok([{ type: pin.type, fingerprint: hostKey }]) },
          async open() { return ok({ handle: asOpaque('offline'), async dispose() {} }) },
          async probe(_, path) { return ok({ kind: 'path', value: path }) },
          async close() {},
          stat: deny, list: deny, read: deny, stage: deny, publishNew: deny, spawnBound: deny,
        },
      },
    }))
    try {
      // The installed environment uses the default SSH platform list, before initiator checks.
      if (process.platform === 'win32') {
        const decision = must(await composition.remote.refresh())
        assert(!decision.mounted && decision.code === 'platform-mismatch')
        assert.deepEqual(decision.tools, [])
        return
      }
      let accepted = false, presented = 0
      let record: unknown
      const trusted = composition.host('web', {
        kernelTrusted: true,
        async confirmFeaturePlan(plan) {
          assert(input.current(profile, 'v1') && input.enabled() && input.riskConfirmed())
          assert(plan.kind === 'remote-bind' && plan.planId && plan.planDigest)
          assert.deepEqual(plan.origin, { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun })
          const details = plan.details as Record<string, unknown>
          assert.deepEqual(details.workspace, { store: profile.store, primarySpelling: primary })
          assert.equal(details.deployment, 'v1')
          assert.equal(details.state, 'registered')
          for (const [key, value] of Object.entries(body)) assert.deepEqual(details[key], value)
          presented++
          record = details.record
          return ok(accepted ? 'confirmed' : 'rejected')
        },
      })
      const propose = () => trusted.feature({ feature: 'remote', endpoint: 'remote.bind', sessionId: origin.session, body })
      const rejected = await propose()
      assert(!rejected.ok && rejected.error.code === 'admission-denied')
      assert.equal(presented, 1)
      const grants = async () => must(await auth.facade.readRemoteGrants!(origin, auth.budget))
      assert.equal((await grants()).length, 0)
      accepted = true
      must(await propose())
      assert.equal(presented, 2)
      assert.deepEqual(await grants(), [record])
      stop.abort()
      assert(!input.current(profile, 'v1') && input.signal.aborted)
    } finally { await composition.dispose() }
  } finally { lease.revoke(); await ctx.fiber.dispose() }
}
