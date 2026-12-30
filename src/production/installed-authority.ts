/** Application-private handoff from the supervised launcher to the Registry row. */
import type { Context } from '@deepseek-ai/cordis'
import {
  attachInstalledAuthority,
  type AuthorityHost,
  type InstalledAuthority,
  type ManagedHost,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { installedRunCurrent, readInstallationPlan, pinInstallationPlan } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { canonicalJson, sha256Hex, parseRootLimit } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Result, type Stamp, type WorkspaceKey } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ProtectedBoundary } from '@dsh-plugin-multi-root-workspace/domain'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { existingStoreIdentity } from '../authority/native.ts'
import { isWindowsNetworkOrDevicePath } from '../windows-runner-contract.ts'
import { RegistryAuthorityLease } from '../registry-lease.ts'
import { installerDirectory, lockLegacySource, observeInstallationMedium } from './legacy-source.ts'
import { type Hash, type Id } from '@dsh-plugin-multi-root-workspace/domain'
import { installProductionIdentity, profileDirectory, retireProductionIdentity, type ProductionIdentity } from './identity.ts'
import { productionRootContext } from './root-context.ts'
import type { FeatureGate } from './root-gate.ts'
import { installSessionProposals } from './managed-session-ids.ts'
import { takeRemoteDeployment, type RemoteLease } from './managed-remote-deployment.ts'

type LockedLegacy = Awaited<ReturnType<typeof lockLegacySource>>
type MigrationDecision = Readonly<{
  profile: Id
  store: InstalledAuthority['profile']['store']
  epoch: InstalledAuthority['profile']['bindingEpoch']
  claims: Parameters<typeof lockLegacySource>[2]['claims']
  operation: Id
  source: Hash
  plan: Id
  digest: Hash
  request: Id
  session: Id
}>
export type Installation =
  | { kind: 'fresh'; operation: Id; verifyNoLegacy: () => boolean }
  | { kind: 'legacy'; claim: Parameters<typeof lockLegacySource>[2]; verify: Parameters<typeof lockLegacySource>[3]
      confirm?: (decision: MigrationDecision, signal: AbortSignal) => Promise<{ plan: Id; digest: Hash; request: Id } | null> }

type Launch = InstalledAuthority & {
  journalDigest?: Hash
  maxAdditionalRoots?: number
  supervisedEntry?: true
  deploymentCurrent?: () => boolean
  enhanced?: NonNullable<ReturnType<typeof import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').takeInheritedAuthority>>['enhanced']
  ticket?: NonNullable<ReturnType<typeof import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').takeInheritedAuthority>>['ticket']
  installation?: Installation
  reservation?: {
    recover: boolean
    lookup(): import('@dsh-plugin-multi-root-workspace/distribution/launcher').SealRequest | undefined
    remember(request: import('@dsh-plugin-multi-root-workspace/distribution/launcher').SealRequest): void
    locked(digest: Hash, current: () => boolean): Promise<string>
  }
  config: Hash
  connection: Hash
  hostKind: 'web' | 'desktop' | 'tui' | 'cli'
}

type Startup = {
  /** Set by the assembled runtime only. A selected launch never falls back to the compatibility Registry. */
  currentFeatures?: () => Result<FeatureGate>
  currentRegistration?: (host: ManagedHost, key: WorkspaceKey, stamp: Stamp) => boolean
  management?: {
    host: ManagedHost
    managementCurrent?: () => boolean
    confirm?: import('./managed-change.ts').ConfirmRoots
    lookupApproved?: import('./managed-change.ts').LookupApproved
    canOfferWrite(sessionId: string): boolean
    remoteFiles?: import('./managed-remote-panel.ts').ManagedRemotePanel
    skills?: import('./managed-skills-panel.ts').ManagedSkillsPanel
    discoverWorktrees?: NonNullable<ReturnType<typeof import('@dsh-plugin-multi-root-workspace/distribution/bootstrap').supervisedWorktreeDiscovery>>
    worktrees?: import('./managed-worktree-panel.ts').ManagedWorktreePanel
  }
  limit?: number
  policyCurrent?: () => boolean
  identity?: ProductionIdentity
  launch: Launch
  retired?: boolean
  consumed: boolean
  host?: AuthorityHost
  legacy?: LockedLegacy
  freshLease?: RegistryAuthorityLease
}

const starts = new WeakMap<Context, Startup>()
const remote = new WeakMap<Startup, RemoteLease>()

export function bindInstalledRemote(ctx: Context, world: object) {
  const startup = installedAuthority(ctx)
  const bind = takeRemoteDeployment(world)
  if (!bind || !startup || startup.consumed || startup.retired || remote.has(startup)) return
  const { launch } = startup
  if (!launch.supervisedEntry || !launch.enhanced || !launch.ticket) return
  let peer: AuthorityHost | undefined
  let connected: (() => boolean) | undefined
  try {
    const lease = bind(launch, () => {
      if (!startup.host || !startup.identity || startup.identity.profile !== launch.profile ||
        startup.identity.install !== launch.install || startup.launch !== launch ||
        installedAuthority(ctx) !== startup || startup.retired || !startup.policyCurrent?.() ||
        !launch.ticket?.supervised()) return false
      peer ??= startup.host
      connected ??= peer.captureConnection()
      return startup.host === peer && peer.connected && connected() && !startup.retired
    })
    if (lease) remote.set(startup, lease)
  } catch { /* optional input stays unavailable */ }
}

export function revokeInstalledRemote(ctx: Context) {
  const startup = installedAuthority(ctx)
  if (startup) remote.get(startup)?.revoke()
}

export function installedRemoteDeployment(ctx: Context) {
  const startup = installedAuthority(ctx)
  const lease = startup && remote.get(startup)
  return lease?.current() ? lease : undefined
}

type ReadColdExit = NonNullable<NonNullable<Parameters<typeof attachInstalledAuthority>[4]>['coldOwnerExit']>
type ColdExit = NonNullable<ReturnType<ReadColdExit>>
const exits = new WeakMap<Startup, ReadColdExit>()

/** Bind the original private runtime once. This cannot supply installation
 * evidence or enable a dispatch, and it never accepts a retirement frame. */
export function observeColdOwner(ctx: Context, managed: ColdExit['managed'],
  signal: AbortSignal, snapshot: () => Pick<ColdExit, 'version' | 'processInstance' | 'domains'> | undefined) {
  const startup = installedAuthority(ctx)
  const owner = startup?.host
  const identity = startup?.identity
  if (!startup || !owner || !identity || owner.role !== 'owner' || exits.has(startup) ||
    startup.launch.ticket || startup.launch.supervisedEntry || startup.launch.journalDigest || startup.launch.enhanced) return
  const connected = owner.captureConnection()
  // The enclosing coldOwnerExit has just checked the original medium,
  // boundaries and live exclusion proof. Require the same held source.
  const legacy = startup.legacy
  const binding = managed.binding
  exits.set(startup, () => {
    if (installedAuthority(ctx) !== startup || startup.retired || startup.host !== owner || startup.identity !== identity ||
      !connected() || !owner.connected || !signal.aborted || managed.binding !== binding ||
      binding.config !== identity.config || binding.connection !== identity.connection ||
      binding.hostRun !== identity.hostRun || owner.profile !== identity.profile ||
      (legacy ? startup.legacy !== legacy || startup.launch.installation?.kind !== 'legacy' : !startup.freshLease?.isCurrent())) return
    const current = snapshot()
    if (current) return { ...current, managed, owner, signal }
  })
}

/** Called only by trusted assembly before plugin activation. Never read from row config. */
export function stageAuthorityLaunch(ctx: Context, launch: Launch): void {
  const root = productionRootContext(ctx)
  if (starts.has(root) || root.get('multiRootRegistry')) throw new Error('authority-already-selected')
  const action = launch.installation
  const installation = action?.kind === 'legacy'
    ? { installation: Object.freeze({ ...action, claim: structuredClone(action.claim) }) }
    : action ? { installation: Object.freeze({ ...action }) } : {}
  starts.set(root, { launch: Object.freeze({ ...launch, ...installation, profile: Object.freeze({ ...launch.profile }) }), consumed: false })
}

/** A failed or retired supervised launch stays selected and can never retry through JSON. */
export function installedAuthority(ctx: Context): Startup | undefined {
  return starts.get(productionRootContext(ctx))
}

function primaryDirectory(spelling: string) {
  try {
    const local = (path: string) => process.platform !== 'win32' || !isWindowsNetworkOrDevicePath(path)
    if (isAbsolute(spelling) && local(spelling)) {
      const real = realpathSync.native(spelling)
      if (local(real) && statSync(real).isDirectory()) return ok(real)
    }
  } catch { /* A missing primary cannot establish the overlap boundary. */ }
  return fail<never>('identity-unverified', 'the primary directory is unavailable')
}

function managedBoundaries(ctx: Context, launch: Launch, legacy: string, configuredLimit?: number) {
  const limit = parseRootLimit(configuredLimit ?? launch.maxAdditionalRoots)
  if (!limit.ok || (launch.maxAdditionalRoots !== undefined && launch.maxAdditionalRoots !== limit.value)) return
  // Pin the launch policy independently of row teardown. Cordis can remove
  // Scope while the Owner is still acknowledging retirement.
  const home = ctx.get('multiRootScope')?.dshHomeConfig
  if (home?.kind === 'invalid') return
  const protectedPaths: ProtectedBoundary[] = []
  const checks: Array<() => boolean> = []
  function protect(path: string, kind: ProtectedBoundary['kind']) {
    const pinned = primaryDirectory(path)
    if (!pinned.ok) return false
    protectedPaths.push({ kind, path: pinned.value })
    if (path !== pinned.value) protectedPaths.push({ kind, path })
    const identity = existingStoreIdentity(path)
    if (identity.root !== pinned.value) return false
    checks.push(() => {
      const current = existingStoreIdentity(path)
      return current.root === pinned.value && current.id === identity.id
    })
    return true
  }
  if (home?.kind === 'configured' && !protect(home.path, 'dsh-home')) return
  if (!protect(legacy, 'registry-lease') || !protect(launch.endpointDirectory, 'registry-medium')) return
  const root = launch.root
  if (launch.installation && !lstatSync(root, { throwIfNoEntry: false })) {
    protectedPaths.push({ kind: 'registry-medium', path: root })
    let created: string | undefined
    checks.push(() => {
      if (!created && !lstatSync(root, { throwIfNoEntry: false })) return true
      const current = existingStoreIdentity(root)
      created ??= current.id
      return current.root === root && created === current.id
    })
  } else if (!protect(root, 'registry-medium')) return
  return {
    options: { primaryDirectory, protectedPaths, maxAdditionalRoots: limit.value,
      policyCurrent() {
        try {
          if (launch.ticket && !launch.ticket.supervised()) return false
          const live = ctx.get('multiRootScope')?.dshHomeConfig
          return home?.kind === 'configured' ? live?.kind === 'configured' && live.path === home.path
            : live?.kind === home?.kind
        } catch { return false }
      },
    },
    current() {
      try { return checks.every(check => check()) } catch { return false }
    },
  }
}

export async function activateInstalledAuthority(ctx: Context, startup: Startup, legacyRoot: string | undefined, configuredLimit?: number): Promise<string | undefined> {
  if (startup.retired || startup.consumed) return 'authority-launch-consumed'
  startup.consumed = true
  if (startup.launch.ticket && ctx.get('multiRootCompat')?.release !== startup.launch.ticket.release) return 'invalid-composition'
  const dir = profileDirectory(ctx)
  if (!dir) return 'profile-mismatch'
  const { installation, profile, install, reservation } = startup.launch
  if (!legacyRoot) return 'legacy-writer-not-isolated'
  const boundaries = managedBoundaries(ctx, startup.launch, legacyRoot, configuredLimit)
  if (boundaries && startup.launch.journalDigest) {
    const { hostKind, journalDigest } = startup.launch
    const journal = installerDirectory(legacyRoot)
    const record = readInstallationPlan(journal)
    if (sha256Hex(canonicalJson(record)) !== startup.launch.journalDigest) return 'installation-continuity-unknown'
    const intact = pinInstallationPlan(journal, record)
    const directories = boundaries.current
    boundaries.current = () => intact() && directories()
    const policy = boundaries.options.policyCurrent
    boundaries.options.policyCurrent = () => policy() && intact() && installedRunCurrent(journal, profile, hostKind, journalDigest)
  }
  if (!boundaries) return 'config-invalid'
  startup.limit = boundaries.options.maxAdditionalRoots
  startup.policyCurrent = boundaries.options.policyCurrent
  const medium = installation && legacyRoot ? existingStoreIdentity(legacyRoot) : undefined
  let legacy: LockedLegacy | undefined
  let freshLease: RegistryAuthorityLease | undefined
  try {
    if (installation?.kind === 'fresh') {
      if (!medium || installation.verifyNoLegacy() !== true) return 'legacy-writer-not-isolated'
      freshLease = await RegistryAuthorityLease.acquire(join(medium.root, 'multi_root_workspace.lock'), !reservation?.recover)
    }
    if (installation?.kind === 'legacy') {
      const { claim, verify } = installation
      if (claim.isolation.medium.identity !== medium?.id || claim.isolation.medium.legacyRoot !== medium.root ||
        claim.isolation.controlledInstall.manifest !== install) return 'legacy-writer-not-isolated'
      legacy = await lockLegacySource(claim.isolation.medium.legacyRoot, profile, claim, verify, !reservation?.recover)
    }
    const proof = installation?.kind === 'fresh'
      ? { operation: installation.operation, verify: () => {
        try {
          if (startup.retired || !freshLease?.isCurrent() || !medium || !legacyRoot || existingStoreIdentity(legacyRoot).id !== medium.id) return false
          return installation.verifyNoLegacy() === true && ['multi_root_workspace.json', 'multi_root_workspace_remote.json']
            .every(name => !lstatSync(join(medium.root, name), { throwIfNoEntry: false }))
        } catch { return false }
      } }
      : legacy ? { operation: legacy.op, legacy, verify: () => !!legacy?.read(legacy.op) } : undefined
    if (installation && !proof) return 'legacy-writer-not-isolated'
    const observed = observeInstallationMedium(legacyRoot)
    const intact = () => !startup.retired && boundaries.current() && observed.current()
    const current = () => {
      try {
        if (!intact()) return false
        // The legacy check calls the installer. Revalidate the original
        // medium after that callback, before the final binding update.
        return legacy ? legacy.current() && intact() : freshLease?.isCurrent() ?? false
      } catch { return false }
    }
    const result = await attachInstalledAuthority(dir, startup.launch,
      proof && reservation ? {
        ...proof, recover: reservation.recover,
        reserve: () => reservation.locked(observed.digest, () => current() && proof.verify()),
      } : proof, {
      digest: observed.digest, current,
      // A Follower can never claim the writer lock. Its private reminder and
      // supervised registration checks read the same intact medium instead.
      peer() {
        try { return intact() } catch { return false }
      },
      async acquire() {
        if (!freshLease && !legacy) {
          if (!observed.current()) return false
          try { freshLease = await RegistryAuthorityLease.acquire(observed.lock, false) } catch { return false }
        }
        return current()
      },
    }, { ...boundaries.options, boundariesCurrent: boundaries.current,
      coldOwnerExit: () => current() && startup.legacy === legacy && startup.freshLease === freshLease
        ? exits.get(startup)?.() : undefined })
    if (!result.ok) return result.error.code
    return await publish(ctx, startup, dir, result.value, legacy, freshLease)
  } finally {
    if (freshLease && startup.freshLease !== freshLease) await freshLease.release()
    if (legacy && startup.legacy !== legacy) await legacy.dispose()
  }
}

async function publish(ctx: Context, startup: Startup, dir: string, host: AuthorityHost, legacy?: LockedLegacy, freshLease?: RegistryAuthorityLease): Promise<string | undefined> {
  if (startup.retired || profileDirectory(ctx) !== dir || startup.launch.budget.signal.aborted) {
    await host.dispose()
    return 'profile-mismatch'
  }
  const { profile, artifact, install, config, connection } = startup.launch
  const identity = { profile, hostRun: profile.run, store: profile.store, artifact, install, config,
    connection, generation: host.generation }
  try {
    installSessionProposals(host)
    installProductionIdentity(ctx, identity)
  } catch {
    await host.dispose()
    return 'composition-conflict'
  }
  startup.identity = identity
  if (legacy) startup.legacy = legacy
  if (freshLease) startup.freshLease = freshLease
  startup.host = host
  // Pin the original connection before runtime construction.
  remote.get(startup)?.current()
  return undefined
}

export async function disposeInstalledAuthority(ctx: Context): Promise<void> {
  const startup = installedAuthority(ctx)
  if (!startup) return
  startup.retired = true
  remote.get(startup)?.revoke()
  delete startup.currentFeatures
  delete startup.currentRegistration
  if (!startup.host) return
  const host = startup.host
  delete startup.host
  if (startup.identity) retireProductionIdentity(ctx, startup.identity)
  delete startup.identity
  const legacy = startup.legacy
  delete startup.legacy
  const freshLease = startup.freshLease
  delete startup.freshLease
  try { await host.dispose() } finally {
    await freshLease?.release()
    await legacy?.dispose()
  }
}
