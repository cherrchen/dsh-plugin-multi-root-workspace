/**
 * Fixture for the installed-attachment cold-Owner retirement suites.
 *
 * It builds the REAL strict attachment — `planProfileInstallation` →
 * `attachInstalledAuthority` with a synthetic `mediumGuard` and `boundaries` —
 * over a private fixture directory, registers one managed 'authority.execution'
 * ordered domain through the Owner facade, and matures the cold witness by
 * really disposing a real `createManagedHost` and aborting its launch signal.
 *
 * Test-only, and the boundary it simulates must stay visible:
 *
 * - REAL: profile pinning, `provisionAuthorityStore`, the platform Store
 *   lease, the SQLite store rows, `attachInstalledAuthority` itself, the
 *   `coldExit` → `orderedInstallation` → `controlledRetirement` gate inside
 *   `facade.retire`, and `createManagedHost` disposal/cleanup bookkeeping.
 * - SYNTHETIC: the `mediumGuard` callbacks (digest/current/acquire/peer), the
 *   `boundaries` policy flags, and the `coldOwnerExit` record. In production
 *   that record is produced by `observeColdOwner` +
 *   `registration.snapshot()` (src/production/installed-authority.ts,
 *   src/production/runtime.ts), which needs the assembled Cordis runtime; the
 *   fixture supplies the identical `{owner, managed, signal, version,
 *   processInstance, domains}` shape instead. The producer side is covered
 *   only on darwin by `tests/integration/production-identity.spec.ts`; this
 *   fixture exercises the consumer-side gate.
 * - PORTABILITY: the endpoint is a private 0700 *directory*; the native
 *   transport maps it to a Unix socket on POSIX or a named pipe on win32, so
 *   no socket spelling is assumed and no platform is skipped. Fixture roots
 *   come from `authorityFixtureDirectory` (Windows-CI USN fallback) and
 *   `ensureWindowsUserOwner` pins the SQLite auxiliary-file owner.
 * - No real deployment, SSH, credentials, network or load is involved; every
 *   digest is an opaque `sha256Hex` label.
 *
 * @module tests/support/installed-owner-retirement
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  fail, ok, type Budget, type Hash, type HostRegistration, type HostRetirement, type Id,
  type Profile, type Result, type Seal, type U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createWorkspaceKey, type ProtectedBoundary, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { nativeTransportAvailability } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import {
  attachInstalledAuthority,
  authorityStorePaths,
  createManagedHost,
  planProfileInstallation,
  provisionAuthorityStore,
  startAuthorityHost,
  type AuthorityHost,
  type ManagedHost,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { mandatory } from '../../packages/distribution/src/internal/launch-evidence.ts'
import { authorityFixtureDirectory } from './authority-host.ts'
import { ensureWindowsUserOwner } from './windows.ts'

const ZERO_U64 = '0' as U64

/** Unwrap a Result or fail the test with the structured denial code. */
export function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function budget(signal?: AbortSignal): Budget {
  return { signal: signal ?? new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
}

/** Synthetic native provider pair: structural shape only, no services. */
const nativeFs = { resolve: () => undefined, writeText: () => undefined, readText: () => undefined }
const nativeSandbox = { confine: () => undefined }

/** The cold-exit record the launcher publishes for a ticketless Owner. */
export type InstalledOwnerExit = Readonly<{
  owner: AuthorityHost
  managed: ManagedHost
  signal: AbortSignal
  version: U64
  processInstance: Hash
  domains: HostRegistration['domains']
}>

/** Durable `host_run` projection the retirement gate must leave consistent. */
export type HostRunRow = { phase: string; version: number; proof: number | null }

export type InstalledOwnerFixture = {
  readonly base: string
  readonly dir: string
  readonly launch: {
    profile: Profile
    locator: Hash
    root: string
    endpointDirectory: string
    budget: Budget
    activation: U64
    artifact: Hash
    install: Hash
    health: Hash
  }
  readonly operation: Id
  /** Mutable witness flags the tamper cases flip. */
  readonly guard: { medium: boolean; peer: boolean; boundaries: boolean; policy: boolean }
  readonly mediumGuard: {
    digest: Hash
    current(): boolean
    acquire(): Promise<boolean>
    peer(): boolean
  }
  /** Aborts the managed Host launch signal — the cold witness never matures live. */
  readonly controller: AbortController
  /** Slot the synthetic `coldOwnerExit` reads; mirrors the launcher's exit map. */
  readonly slot: { exit: InstalledOwnerExit | undefined }
  readonly boundaries: {
    protectedPaths: readonly ProtectedBoundary[]
    primaryDirectory(spelling: string): Result<string>
    maxAdditionalRoots: number
    boundariesCurrent(): boolean
    policyCurrent(): boolean
    coldOwnerExit(): InstalledOwnerExit | undefined
  }
  readonly host: AuthorityHost
  readonly managed: ManagedHost
  readonly processInstance: Hash
  readonly bindingDigest: Hash
  readonly domain: HostRegistration['domains'][number]
  registration(version?: U64): HostRegistration
  registeredDomains(): HostRegistration['domains']
  seal(observed: Record<string, unknown>): HostRetirement
  /** The private witness payload the controlled retirement digests. */
  observed(): Record<string, unknown>
  /** Retire through the real facade with an optionally mutated frame. */
  retire(mutate?: (frame: HostRetirement) => HostRetirement): Promise<Result<U64>>
  /** Durable host_run row for `run` (defaults to this fixture's run). */
  runRow(run?: Id): HostRunRow | undefined
  /** Track a disposer run by `dispose`, latest first. */
  track(dispose: () => Promise<void> | void): void
  /** Dispose the managed host, Authority host and the fixture tree. */
  dispose(): Promise<void>
}

/**
 * Real strict attachment over a fresh private fixture: Owner generation 1,
 * one registered-capable managed Host, no retirement published yet.
 * @returns the fixture; `dispose` removes its tree and both hosts.
 */
export async function createInstalledOwnerFixture(): Promise<InstalledOwnerFixture> {
  ensureWindowsUserOwner()
  const disposers: Array<() => Promise<void> | void> = []
  const base = authorityFixtureDirectory('owner')
  disposers.push(() => rmSync(base, { recursive: true, force: true }))
  const dir = join(base, 'profile')
  const endpointDirectory = join(base, 'endpoints')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(endpointDirectory, { recursive: true, mode: 0o700 })
  const b = budget()
  const plan = must(await planProfileInstallation(dir, b))
  const launch: InstalledOwnerFixture['launch'] = {
    profile: plan.profile,
    locator: plan.locator,
    root: join(base, 'authority'),
    endpointDirectory,
    budget: b,
    activation: plan.profile.bindingEpoch,
    artifact: sha256Hex('artifact'),
    install: sha256Hex('install'),
    health: sha256Hex('health'),
  }
  const guard = { medium: true, peer: true, boundaries: true, policy: true }
  const mediumGuard = {
    digest: sha256Hex('medium'),
    current: () => guard.medium,
    acquire: async () => guard.medium,
    peer: () => guard.peer,
  }
  const controller = new AbortController()
  const slot: InstalledOwnerFixture['slot'] = { exit: undefined }
  const boundaries: InstalledOwnerFixture['boundaries'] = {
    protectedPaths: [{ kind: 'registry-medium', path: launch.root }],
    primaryDirectory(spelling: string) {
      try {
        const real = realpathSync(spelling)
        return statSync(real).isDirectory() ? ok(real) : fail('identity-unverified', 'the primary directory is unavailable')
      } catch {
        return fail('identity-unverified', 'the primary directory is unavailable')
      }
    },
    maxAdditionalRoots: 8,
    boundariesCurrent: () => guard.boundaries,
    policyCurrent: () => guard.policy,
    coldOwnerExit: () => slot.exit,
  }
  const host = must(await attachInstalledAuthority(dir, launch,
    { operation: plan.operation, verify: () => true }, mediumGuard, boundaries))
  disposers.push(() => host.dispose())
  const managed = must(createManagedHost({
    profile: plan.profile,
    hostKind: 'web',
    mode: 'native',
    providers: { fs: nativeFs, sandbox: nativeSandbox },
    artifact: launch.artifact,
    install: launch.install,
    authority: host.facade,
    budget: budget(controller.signal),
    mandatoryCapabilities: [...mandatory],
  }))
  disposers.push(() => managed.dispose())
  const processInstance = sha256Hex('process:' + plan.profile.run)
  const bindingDigest = sha256Hex(canonicalJson(managed.binding))
  const key = must(createWorkspaceKey(plan.profile.store, '/authority/ordered')) as {
    store: StoreId
    primarySpelling: string
  }
  const domain: HostRegistration['domains'][number] = {
    key,
    scope: sha256Hex(canonicalJson(key)),
    version: ZERO_U64,
    use: 'grant',
    routes: [{ id: 'authority.execution' as Id, class: 'ordered' }],
  }
  const registration = (version: U64 = ZERO_U64): HostRegistration => ({
    runtime: {
      run: plan.profile.run,
      processInstance,
      install: launch.install,
      bindingEpoch: plan.profile.bindingEpoch,
      composition: sha256Hex('composition'),
      compositionEpoch: '1' as U64,
      capabilityEpoch: '1' as U64,
      mode: 'native',
      capabilities: sha256Hex('capabilities'),
    },
    binding: bindingDigest,
    version,
    domains: [domain],
  })
  const registeredDomains = (): HostRegistration['domains'] =>
    [{ ...domain, version: '1' as U64 }]
  const seal = (observed: Record<string, unknown>): HostRetirement => {
    const sealed: Seal[] = registeredDomains().map(row => ({
      scope: row.scope,
      version: row.version,
      routes: [],
      binding: bindingDigest,
      entryClosed: sha256Hex(canonicalJson({ observed, routes: row.routes })),
      copiesInvalidated: sha256Hex(canonicalJson({ observed, scope: row.scope, local: [] })),
      queueDisposition: sha256Hex(canonicalJson({ observed, domain: row, closed: true })),
    }))
    return { version: '1' as U64, sealed, retirement: sha256Hex(canonicalJson({ observed, sealed })) }
  }
  const observed = (): Record<string, unknown> => ({
    run: plan.profile.run, gen: '1' as U64, version: '1' as U64, binding: bindingDigest, processInstance,
    stopped: true, running: null, activation: 'inert', effective: null,
  })
  return {
    base, dir, launch, operation: plan.operation, guard, mediumGuard, controller, slot, boundaries,
    host, managed, processInstance, bindingDigest, domain,
    registration, registeredDomains, seal, observed,
    retire(mutate) {
      const frame = seal(observed())
      return host.facade.retire(mutate ? mutate(frame) : frame, launch.budget)
    },
    runRow(run: Id = plan.profile.run) {
      const db = new DatabaseSync(authorityStorePaths(launch.root, launch.profile.store).database, { readOnly: true })
      try {
        return db.prepare('SELECT phase, version, length(retirement_proof) AS proof FROM host_run WHERE run=?').get(run) as
          HostRunRow | undefined
      } finally {
        db.close()
      }
    },
    track(dispose: () => Promise<void> | void) {
      disposers.push(dispose)
    },
    async dispose() {
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
  }
}

/**
 * Register the ordered domain and publish the cold-exit record the launcher
 * would produce — the witness is in place but stays immature until the
 * managed Host is really disposed and its launch signal aborted.
 * @param fixture - a fresh {@link createInstalledOwnerFixture} result.
 * @returns the published exit record for tamper cases.
 */
export async function establishInstalledOwner(fixture: InstalledOwnerFixture): Promise<InstalledOwnerExit> {
  must(await fixture.host.facade.register(fixture.registration(), fixture.launch.budget))
  const exit: InstalledOwnerExit = {
    owner: fixture.host,
    managed: fixture.managed,
    signal: fixture.controller.signal,
    version: '1' as U64,
    processInstance: fixture.processInstance,
    domains: fixture.registeredDomains(),
  }
  fixture.slot.exit = exit
  return exit
}

/** A plain `startAuthorityHost` control: same store machinery, no installed observer. */
export type PlainRetirementControl = {
  readonly host: AuthorityHost
  readonly frame: HostRetirement
  runRow(): HostRunRow | undefined
}

/**
 * Provision and start an ordinary Authority host — provisioned with the same
 * verify shape but started without `orderedInstallation`, so no cold witness
 * port exists at all. Used as the control for the identical sealed frame.
 * @param fixture - the installed fixture it shares a base directory with.
 * @returns the plain host and its sealed frame; `dispose` via the fixture.
 */
export async function startPlainRetirementControl(fixture: InstalledOwnerFixture): Promise<PlainRetirementControl> {
  const root = join(fixture.base, 'plain-authority')
  const profile: Profile = {
    id: randomUUID() as Id,
    store: randomUUID() as Profile['store'],
    anchor: fixture.launch.profile.anchor,
    bindingEpoch: '1' as Profile['bindingEpoch'],
    run: randomUUID() as Id,
  }
  must(await provisionAuthorityStore({
    profile, root, locator: fixture.launch.locator, budget: fixture.launch.budget,
    operation: fixture.operation, verifyInstallation: () => true,
  }))
  // Keep the endpoint spelling short: POSIX transport paths are limited to
  // ~104 bytes and the fixture root already lives deep under tmpdir.
  const endpointDirectory = join(fixture.base, 'ep')
  mkdirSync(endpointDirectory, { recursive: true, mode: 0o700 })
  const { hostRestricted } = await nativeTransportAvailability()
  const host = must(await startAuthorityHost({
    profile,
    locator: fixture.launch.locator,
    root,
    endpointDirectory,
    budget: fixture.launch.budget,
    artifact: fixture.launch.artifact,
    install: fixture.launch.install,
    health: fixture.launch.health,
    activation: fixture.launch.activation,
    allowRestricted: hostRestricted,
  }))
  fixture.track(() => host.dispose())
  const processInstance = sha256Hex('process:plain')
  const key = must(createWorkspaceKey(profile.store, '/authority/ordered'))
  const domain: HostRegistration['domains'][number] = {
    key,
    scope: sha256Hex(canonicalJson(key)),
    version: ZERO_U64,
    use: 'grant',
    routes: [{ id: 'authority.execution' as Id, class: 'ordered' }],
  }
  const bindingDigest = sha256Hex('binding:plain')
  must(await host.facade.register({
    runtime: {
      run: profile.run, processInstance, install: fixture.launch.install,
      bindingEpoch: profile.bindingEpoch, composition: sha256Hex('composition'),
      compositionEpoch: '1' as U64, capabilityEpoch: '1' as U64,
      mode: 'native', capabilities: sha256Hex('capabilities'),
    },
    binding: bindingDigest,
    version: ZERO_U64,
    domains: [domain],
  }, fixture.launch.budget))
  const registered = [{ ...domain, version: '1' as U64 }]
  const observed = {
    run: profile.run, gen: '1' as U64, version: '1' as U64, binding: bindingDigest, processInstance,
    stopped: true, running: null, activation: 'inert', effective: null,
  }
  const sealed: Seal[] = registered.map(row => ({
    scope: row.scope,
    version: row.version,
    routes: [],
    binding: bindingDigest,
    entryClosed: sha256Hex(canonicalJson({ observed, routes: row.routes })),
    copiesInvalidated: sha256Hex(canonicalJson({ observed, scope: row.scope, local: [] })),
    queueDisposition: sha256Hex(canonicalJson({ observed, domain: row, closed: true })),
  }))
  const frame: HostRetirement = { version: '1' as U64, sealed, retirement: sha256Hex(canonicalJson({ observed, sealed })) }
  return {
    host,
    frame,
    runRow() {
      const db = new DatabaseSync(authorityStorePaths(root, profile.store).database, { readOnly: true })
      try {
        return db.prepare('SELECT phase, version, length(retirement_proof) AS proof FROM host_run WHERE run=?').get(profile.run) as
          HostRunRow | undefined
      } finally {
        db.close()
      }
    },
  }
}
