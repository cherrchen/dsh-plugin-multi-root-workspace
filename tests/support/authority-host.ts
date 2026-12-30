/**
 * Test harness binding a live memory Host context to a real S6-2 Authority
 * host (Owner or Follower) through the application use cases.
 *
 * Test-only: it drives the real SQLite store, platform lease/physical identity,
 * authenticated transport and Owner/Follower implementations, but the Host
 * context and candidate tables are deterministic test fixtures and never
 * constitute certification evidence.
 */

import { statSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type {
  Access,
  AdmissionDomain,
  AuthorityControlFacade,
  BoundSelection,
  Budget,
  Hash,
  Id,
  Invocation,
  Origin,
  Plan,
  Platform,
  Profile,
  PhysicalIdentity,
  Receipt,
  Result,
  Stamp,
  U64,
  View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ensureWindowsUserOwner } from './windows.ts'
import { AdapterClosures } from './authority-closures.ts'
import { FakePhysical } from './authority-owner-fakes.ts'
import {
  addRootCommand,
  approveRootPlan,
  getRootReceipt,
  listRoots,
  proposeRootCommand,
  removeRootCommand,
  restoreRootsCommand,
  revokeRootCommand,
  setRootAccessCommand,
  setRootAliasCommand,
  setRootAliasIdCommand,
  setRootSkillsCommand,
  reorderRootCommand,
  submitRootPlan,
  sha256Hex,
  type RootCommand,
  type RootManagementDependencies,
  type RootManagementSession,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  createStoreId,
  createWorkspaceKey,
  isLosslessText,
  type StoreId,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  authorityStorePaths,
  provisionAuthorityStore,
  createAuthorityReferences,
  startAuthorityHost,
  type AuthorityHost,
  type AuthorityHostOptions,
  type AuthorityReferences,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { MemoryHostContext, asId, asOpaque, asU64 } from './application-memory.ts'

function mustDomain<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function hash(label: string): Hash {
  return /^[0-9a-f]{64}$/u.test(label) ? label as Hash : sha256Hex(label)
}

/** Options for one Authority test host. */
export type AuthorityTestHostOptions = {
  readonly profileOperation?: Parameters<typeof startAuthorityHost>[0]['profileOperation']
  readonly migrationSource?: Parameters<typeof startAuthorityHost>[0]['migrationSource']
  readonly root: string
  readonly endpointDirectory: string
  readonly primaryRoot: string
  readonly store?: StoreId
  readonly profileId?: Id
  readonly run?: Id
  readonly bindingEpoch?: U64
  readonly anchor?: Hash
  readonly platform?: Platform
  readonly allowRestricted?: boolean
  readonly budgetMs?: number
  readonly sessionId?: Id
  readonly sessionEpoch?: Id
  readonly agent?: Id
  readonly policy?: Hash
  readonly cwd?: string
  readonly installedLocator?: Hash
  readonly ownerOptions?: Pick<AuthorityHostOptions, 'maxAdditionalRoots' | 'protectedPaths' | 'planTtlMs' |
    'mediumGuard' | 'primaryDirectory' | 'boundariesCurrent' | 'policyCurrent' | 'install' | 'artifact' | 'activation'>
  readonly health?: Hash
  readonly physicalFactory?: (references: AuthorityReferences) => PhysicalIdentity
  readonly fakePhysicalPaths?: readonly string[]
}

/** One started Authority test host plus its application-level helpers. */
export type AuthorityTestHost = {
  readonly closures: AdapterClosures
  readonly authorityHost: AuthorityHost
  readonly hostContext: MemoryHostContext
  readonly references: AuthorityReferences
  readonly facade: AuthorityControlFacade
  readonly profile: Profile
  readonly key: WorkspaceKey
  readonly origin: Origin
  readonly budget: Budget
  readonly session: () => RootManagementSession
  readonly deps: RootManagementDependencies
  register(domains?: readonly AdmissionDomain[], version?: U64): Promise<Result<U64>>
  bindOrigin(): Promise<Result<U64>>
  refresh(): Promise<Result<View>>
  list(): Promise<Result<View>>
  propose(command: RootCommand): Promise<Result<Plan>>
  approve(plan: Plan): Promise<Result<string>>
  submit(plan: Plan, token: string, request?: Id): Promise<Result<Receipt>>
  apply(command: RootCommand): Promise<Result<Receipt>>
  addRoot(path: string, access?: Access): Promise<Result<Receipt>>
  removeRoot(member: string): Promise<Result<Receipt>>
  revokeRoot(member: string): Promise<Result<Receipt>>
  setAccess(member: string, access: Access): Promise<Result<Receipt>>
  setAlias(member: string, alias: string): Promise<Result<Receipt>>
  setAliasId(member: string, aliasId: string): Promise<Result<Receipt>>
  setSkills(member: string, skillsEnabled: boolean): Promise<Result<Receipt>>
  reorder(member: string, before: string | null): Promise<Result<Receipt>>
  restore(selection: BoundSelection): Promise<Result<Receipt>>
  receipt(request: Id): Promise<Result<Receipt | null>>
  invocation(targets?: Invocation['targets']): Invocation
  admit(invocation?: Invocation): Promise<Result<Awaited<ReturnType<AuthorityControlFacade['admit']>>['value']>>
  dispose(): Promise<void>
}

/**
 * Start one real Authority host (Owner first, Follower when the Store lease is
 * already held) and bind a memory Host context to it.
 * @param options - protected root, primary spelling and identity inputs.
 * @returns the test host with application-level helpers.
 */
export async function startAuthorityTestHost(options: AuthorityTestHostOptions): Promise<AuthorityTestHost> {
  ensureWindowsUserOwner()
  const store = options.store ?? mustDomain(createStoreId('store-' + randomUUID()))
  const key = mustDomain(createWorkspaceKey(store, options.primaryRoot))
  const profile: Profile = {
    id: options.profileId ?? asId(randomUUID()),
    store,
    bindingEpoch: options.bindingEpoch ?? asU64('1'),
    anchor: options.anchor ?? hash('anchor:' + options.primaryRoot),
    run: options.run ?? asId(randomUUID()),
  }
  const references = createAuthorityReferences()
  const physical = options.physicalFactory?.(references)
    ?? (options.fakePhysicalPaths === undefined
      ? undefined
      : (() => {
          const fake = new FakePhysical(references.candidates)
          for (const path of options.fakePhysicalPaths!) fake.add(path)
          return fake
        })())
  const budgetMs = options.budgetMs ?? 60_000
  const controller = new AbortController()
  const budget: Budget = { signal: controller.signal, deadlineMonoMs: performance.now() + budgetMs }
  const hostContext = new MemoryHostContext({
    profile,
    key,
    agent: options.agent ?? asId(randomUUID()),
    run: asOpaque('run-' + profile.run),
    live: asOpaque('live-' + randomUUID()),
    sessionId: options.sessionId ?? asId(randomUUID()),
    sessionEpoch: options.sessionEpoch ?? asId(randomUUID()),
    policy: options.policy ?? hash('policy'),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  const locator = options.installedLocator ?? profile.anchor
  const paths = authorityStorePaths(options.root, store)
  if (!statSync(paths.database, { throwIfNoEntry: false })?.size) {
    if (options.installedLocator !== undefined) throw new Error('missing installed Authority')
    const provisioned = await provisionAuthorityStore({
      root: options.root, profile, locator, operation: asId(randomUUID()), budget,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    })
    if (!provisioned.ok) throw new Error(provisioned.error.code + ': ' + provisioned.error.message)
  }
  const closures = new AdapterClosures()
  const started = await startAuthorityHost({
    bindClosureLookup: closures.bind,
    locator,
    ...(options.profileOperation ? { profileOperation: options.profileOperation } : {}),
    ...(options.migrationSource ? { migrationSource: options.migrationSource } : {}),
    profile,
    root: options.root,
    endpointDirectory: options.endpointDirectory,
    budget,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    allowRestricted: options.allowRestricted !== false,
    references,
    ...(physical === undefined ? {} : { physical }),
    health: options.health ?? profile.anchor,
    newId: () => asId(randomUUID()),
    now: () => Date.now(),
    ...(options.ownerOptions ?? {}),
  })
  if (!started.ok) {
    controller.abort()
    return Promise.reject(new Error(started.error.code + ': ' + started.error.message))
  }
  const authorityHost = started.value
  const facade = authorityHost.facade
  const session = (): RootManagementSession => ({
    run: hostContext.run,
    live: hostContext.live,
    sessionId: hostContext.sessionId,
    budget,
  })
  const deps: RootManagementDependencies = {
    host: hostContext,
    authority: facade,
    nowMonoMs: () => performance.now(),
    references: { bindEdit: edit => references.edits.bind(edit) },
  }
  const origin = hostContext.currentOrigin
  let registration: U64 = '0' as U64
  const host: AuthorityTestHost = {
    closures,
    authorityHost,
    hostContext,
    references,
    facade,
    profile,
    key,
    origin,
    budget,
    session,
    deps,
    async register(domains = [{
      key, scope: hash(key.primarySpelling), version: asU64('0'), use: 'grant',
      routes: [{ id: asId('ordered'), class: 'ordered' }],
    }], version = registration) {
      const result = await facade.register({
        runtime: {
          run: profile.run,
          processInstance: hash('process:' + profile.run),
          install: hash('install'),
          bindingEpoch: profile.bindingEpoch,
          composition: hash('composition'),
          compositionEpoch: asU64('1'),
          capabilityEpoch: asU64('1'),
          mode: 'native',
          capabilities: hash('capabilities'),
        },
        binding: hash('binding:' + profile.run),
        version,
        domains,
      }, budget)
      if (result.ok) registration = result.value
      return result
    },
    async bindOrigin() {
      return facade.bindOrigin(origin, budget)
    },
    refresh: () => facade.refresh(origin, budget),
    async list() {
      return listRoots(deps, session())
    },
    propose: command => proposeRootCommand(deps, { ...session(), command }),
    async approve(plan) {
      const interaction = await facade.bindInteraction(plan.id, budget)
      if (!interaction.ok) return interaction
      const token = await approveRootPlan(deps, { planId: plan.id, interaction: interaction.value, budget })
      if (!token.ok) return token
      return ok(token.value as string)
    },
    async submit(plan, token, request = asId(randomUUID())) {
      return submitRootPlan(deps, { planId: plan.id, token: token as never, request, budget })
    },
    async apply(command) {
      const plan = await host.propose(command)
      if (!plan.ok) return plan
      const token = await host.approve(plan.value)
      if (!token.ok) return token
      return host.submit(plan.value, token.value)
    },
    async addRoot(path, access = 'inherit') {
      if (!isLosslessText(path)) return fail('invalid-primary-spelling', 'candidate path must be lossless text')
      const candidate = references.candidates.bind(path)
      return host.apply(addRootCommand(candidate, access))
    },
    removeRoot: member => host.apply(removeRootCommand(asId(member))),
    revokeRoot: member => host.apply(revokeRootCommand(asId(member))),
    setAccess: (member, access) => host.apply(setRootAccessCommand(asId(member), access)),
    setAlias: (member, alias) => host.apply(setRootAliasCommand(asId(member), alias)),
    setAliasId: (member, aliasId) => host.apply(setRootAliasIdCommand(asId(member), aliasId)),
    setSkills: (member, skillsEnabled) => host.apply(setRootSkillsCommand(asId(member), skillsEnabled)),
    reorder: (member, before) => host.apply(reorderRootCommand(asId(member), before === null ? null : asId(before))),
    async restore(selection) {
      const reference = references.selections.bind(selection)
      return host.apply(restoreRootsCommand(reference))
    },
    receipt: request => getRootReceipt(deps, { ...session(), request }),
    invocation(targets = []) {
      return {
        call: asId(randomUUID()),
        origin: { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun },
        env: { kind: 'local', namespace: hash('namespace') },
        tool: 'read_file',
        kind: 'tool',
        args: hash('args'),
        policy: origin.policy,
        limits: hash('limits'),
        targets: [...targets],
      }
    },
    async admit(invocation) {
      const result = await facade.admit(invocation ?? host.invocation(), budget)
      return result as Promise<Result<Awaited<ReturnType<AuthorityControlFacade['admit']>>['value']>>
    },
    async dispose() {
      controller.abort()
      await authorityHost.dispose()
    },
  }
  return host
}

/** Build a minimal root observation helper for tests that classify stored rows. */
export type AuthorityTestStamp = Stamp

/** Windows CI scratch disks can lack the USN journal required by physical identity. */
export function authorityFixtureDirectory(label: 'owner' | 'facade'): string {
  const parent = process.env.DSH_AUTHORITY_FIXTURE_ROOT ??
    (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' ? homedir() : tmpdir())
  return realpathSync.native(mkdtempSync(join(parent, 'mrw-' + label + '-')))
}
