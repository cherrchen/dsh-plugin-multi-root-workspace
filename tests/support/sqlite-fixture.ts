/**
 * Real-SQLite test fixture for the Authority storage adapter.
 *
 * Test-only: it creates private 0700 directories, temporary Store layouts,
 * deterministic identifiers, test leases and proof resolvers. It never mocks
 * SQLite, the filesystem or child processes.
 */

import { ensureWindowsUserOwner } from './windows.ts'
import { createWindowsPrivateFile, windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from './node-ts.ts'
import type {
  Access,
  Change,
  Hash,
  Id,
  Key,
  Membership,
  Platform,
  RootAggregate,
  StoreId,
  U64,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Budget,
  IdentityBinding,
  Lease,
  PhysicalAnchor,
  Plan,
  PlanEffect,
  PlanExecution,
  Receipt,
  RegistryRootRecord,
  RegistryTransaction,
  Result,
  Stamp,
} from '../../packages/application/src/ports.ts'
import { fail, ok } from '../../packages/application/src/ports.ts'
import { canonicalJson, sha256Hex } from '../../packages/application/src/use-cases.ts'
import {
  openSqliteStore,
  type OpenSqliteStoreOptions,
  type SqliteRegistryStore,
} from '../../packages/adapters/src/sqlite.ts'

/** Branded-id helpers for readable test data. */
export const asId = (value: string): Id => value as Id
export const asStoreId = (value: string): StoreId => value as StoreId
export const asHash = (value: string): Hash => value as Hash
export const asU64 = (value: string): U64 => value as U64
export const asOpaque = (value: string): OpaqueLike => value as OpaqueLike

type OpaqueLike = Parameters<OpenSqliteStoreOptions['resolveProof']>[0]

/** Repository root, derived from this fixture file's location. */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

let uuidCounter = 0

/** Generate a deterministic UUID-shaped Id for test rows. */
export function nextUuid(): Id {
  uuidCounter += 1
  return `00000000-0000-4000-8000-${uuidCounter.toString(16).padStart(12, '0')}` as Id
}

/** Reset the deterministic UUID counter. */
export function resetUuidCounter(): void {
  uuidCounter = 0
}

/** Timestamp used by deterministic fixtures. */
export const FIXTURE_TIMESTAMP = '2026-01-01T00:00:00.000Z'

/**
 * Test lease implementing the application Lease port with explicit control
 * over held/lost state and optional term identity fields.
 */
export class TestLease implements Lease {
  readonly store: StoreId
  readonly ownerInstance?: Id
  readonly leaseNonce?: Hash
  private released = false
  private override: Result<true> | null = null

  constructor(options: {
    store: StoreId
    ownerInstance?: Id | null
    leaseNonce?: Hash | null
    released?: boolean
  }) {
    this.store = options.store
    if (options.ownerInstance !== undefined && options.ownerInstance !== null) this.ownerInstance = options.ownerInstance
    if (options.leaseNonce !== undefined && options.leaseNonce !== null) this.leaseNonce = options.leaseNonce
    this.released = options.released ?? false
  }

  assertHeld(): Result<true> {
    if (this.override !== null) return this.override
    if (this.released) return fail('lease-lost', 'the test lease was released')
    return ok(true)
  }

  /** Release the lease; later assertions fail with lease-lost. */
  release(): void {
    this.released = true
  }

  /** Force every later assertion to fail with lease-lost. */
  lose(reason = 'the test lease lost its kernel lock'): void {
    this.override = fail('lease-lost', reason)
  }

  async dispose(): Promise<void> {
    this.released = true
  }
}

/** Build a budget with a monotonic deadline. */
export function createBudget(
  now: () => number = () => performance.now(),
  windowMs = 60_000,
): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: now() + windowMs }
}

/** Options accepted by {@link createSqliteFixture}. */
export type SqliteFixtureOptions = {
  unprotected?: boolean
  store?: StoreId
  platform?: Platform
  now?: () => number
  resolveProof?: (proof: OpaqueLike) => PlanExecution | undefined
  directory?: string
  identityDirectory?: string
}

/** Temporary Store layout plus proof registry and helpers. */
export type SqliteFixture = {
  root: string
  storeId: StoreId
  directory: string
  identityDirectory: string
  registryPath: string
  identityPath: string
  platform: Platform
  now: () => number
  proofs: Map<OpaqueLike, PlanExecution>
  nextId(): Id
  open(overrides?: Partial<OpenSqliteStoreOptions>): Promise<Result<SqliteRegistryStore>>
  createLease(options?: {
    ownerInstance?: Id | null
    leaseNonce?: Hash | null
    store?: StoreId
    released?: boolean
  }): TestLease
  budget(windowMs?: number): Budget
  registerProof(execution: PlanExecution, proof?: OpaqueLike): OpaqueLike
  commit(
    store: SqliteRegistryStore,
    lease: Lease,
    gen: U64,
    spec?: FixtureCommitSpec,
  ): Result<Receipt>
  cleanup(): Promise<void>
}

/** Specification for one fixture commit. */
export type FixtureCommitSpec = PlanExecutionOverrides & {
  plan?: Plan
  planArg?: Plan
  request?: Id
  proof?: OpaqueLike
  gen?: U64
}

/**
 * Create a temporary private Store layout. Callers are responsible for setting
 * `process.umask(0o077)` before opening files.
 */
export function createSqliteFixture(options: SqliteFixtureOptions = {}): SqliteFixture {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'mrw-sqlite-'))
  const storeId = options.store ?? asStoreId('store-fixture-1')
  const platform = options.platform ?? (process.platform as Platform)
  const directory = options.directory ?? join(root, 'store')
  const identityDirectory = options.identityDirectory ?? join(root, 'identity')
  if (process.platform === 'win32' && !options.unprotected) {
    prepareWindowsDatabases(directory, identityDirectory)
  } else {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    mkdirSync(identityDirectory, { recursive: true, mode: 0o700 })
  }
  const now = options.now ?? (() => performance.now())
  const proofs = new Map<OpaqueLike, PlanExecution>()
  let proofCounter = 0
  const opened = new Set<SqliteRegistryStore>()
  const fixture: SqliteFixture = {
    root,
    storeId,
    directory,
    identityDirectory,
    registryPath: join(directory, 'registry.sqlite'),
    identityPath: join(identityDirectory, 'identity.sqlite'),
    platform,
    now,
    proofs,
    nextId: nextUuid,
    async open(overrides = {}) {
      const resolveProof = (proof: OpaqueLike): PlanExecution | undefined => {
        const resolved = overrides.resolveProof?.(proof) ?? options.resolveProof?.(proof)
        if (resolved !== undefined) return resolved
        return proofs.get(proof)
      }
      const result = await openSqliteStore({
        store: storeId,
        directory,
        identityDirectory,
        resolveProof,
        platform,
        id: nextUuid,
        now,
        ...overrides,
      })
      if (result.ok) opened.add(result.value)
      return result
    },
    createLease(leaseOptions = {}) {
      const ownerInstance = leaseOptions.ownerInstance === undefined ? nextUuid() : leaseOptions.ownerInstance
      const leaseNonce = leaseOptions.leaseNonce === undefined
        ? asHash(sha256Hex(`lease-${ownerInstance ?? 'fieldless'}-${Date.now()}-${Math.random()}`))
        : leaseOptions.leaseNonce
      return new TestLease({
        store: leaseOptions.store ?? storeId,
        ownerInstance,
        leaseNonce,
        ...(leaseOptions.released === undefined ? {} : { released: leaseOptions.released }),
      })
    },
    budget(windowMs = 60_000) {
      return createBudget(now, windowMs)
    },
    registerProof(execution: PlanExecution, proof?: OpaqueLike): OpaqueLike {
      proofCounter += 1
      const token = proof ?? asOpaque(`fixture-proof-${proofCounter}`)
      proofs.set(token, execution)
      return token
    },
    commit(store, lease, gen, spec = {}) {
      const plan = spec.plan ?? makePlan()
      const execution = makePlanExecution(plan, spec)
      const proof = this.registerProof(execution, spec.proof)
      const request = spec.request ?? nextUuid()
      return store.commit(lease, spec.gen ?? gen, request, spec.planArg ?? plan, proof)
    },
    async cleanup() {
      for (const store of opened) await store.dispose()
      opened.clear()
      rmSync(root, { recursive: true, force: true })
    },
  }
  return fixture
}

/** Default stamp used by fixture plans. */
export function defaultStamp(overrides: Partial<Stamp> = {}): Stamp {
  return {
    hostRun: asId('00000000-0000-4000-8000-000000000001'),
    composition: asHash(sha256Hex('composition')),
    compositionEpoch: asU64('0'),
    capabilityEpoch: asU64('0'),
    registration: asU64('1'),
    gen: asU64('1'),
    rev: asU64('0'),
    incarnations: [],
    ...overrides,
  }
}

/** Build a Plan with a digest derived from its canonical fields. */
export function makePlan(overrides: {
  id?: Id
  digest?: Hash
  version?: Stamp
  summary?: readonly string[]
} = {}): Plan {
  const id = overrides.id ?? nextUuid()
  const version = overrides.version ?? defaultStamp()
  const summary = overrides.summary ?? ['fixture plan']
  const digest = overrides.digest ?? sha256Hex(canonicalJson({ id, version, summary }))
  return { id, digest, version, summary }
}

/** Overrides for a fixture PlanExecution. */
export type PlanExecutionOverrides = {
  actor?: Id
  kind?: Change['kind']
  planCanonical?: string
  scopeDigest?: Hash
  receiptId?: Id
  consumption?: { nonce: Id; capabilityDigest: Hash } | null
  summary?: readonly string[]
  apply?: (tx: RegistryTransaction) => void | Result<PlanEffect>
}

/** Build a PlanExecution resolved by the fixture proof resolver. */
export function makePlanExecution(plan: Plan, options: PlanExecutionOverrides = {}): PlanExecution {
  const actor = options.actor ?? asId('00000000-0000-4000-8000-0000000000a1')
  const kind = options.kind ?? 'add'
  const planCanonical = options.planCanonical ?? canonicalJson({
    v: 1,
    plan,
    payload: { fixture: true, request: plan.id },
    effects: { grants: [] },
  })
  const scopeDigest = options.scopeDigest ?? sha256Hex(planCanonical)
  const receiptId = options.receiptId ?? nextUuid()
  const consumption = options.consumption === undefined ? null : options.consumption
  const summary = options.summary ?? ['fixture effect']
  return {
    actor,
    kind,
    plan,
    planCanonical,
    scopeDigest,
    receiptId,
    consumption,
    execute(tx: RegistryTransaction): Result<PlanEffect> {
      if (options.apply !== undefined) {
        const applied = options.apply(tx)
        if (applied !== undefined) return applied
      }
      return ok({ summary })
    },
  }
}

/** Build a physical anchor with deterministic digests. */
export function makePhysicalAnchor(overrides: Partial<PhysicalAnchor> = {}): PhysicalAnchor {
  const canonical = overrides.canonical ?? '/workspace/extra'
  return {
    platform: overrides.platform ?? 'darwin',
    proofKind: overrides.proofKind ?? 'darwin-directory-proof',
    format: overrides.format ?? 'apfs',
    method: overrides.method ?? 'fixture-fstat',
    version: overrides.version ?? '1',
    canonical,
    volume: overrides.volume ?? asHash(sha256Hex('volume-uuid')),
    object: overrides.object ?? asHash(sha256Hex(`object-${canonical}`)),
    reuse: overrides.reuse ?? asHash(sha256Hex('reuse-proof')),
  }
}

/** Build a root record for a verified or legacy root. */
export function makeRootRecord(overrides: {
  ref?: Id
  canonical?: string
  legacy?: boolean
  physical?: PhysicalAnchor | null
} = {}): RegistryRootRecord {
  const ref = overrides.ref ?? nextUuid()
  const canonical = overrides.canonical ?? '/workspace/extra'
  if (overrides.legacy === true || overrides.physical === null) {
    return {
      root: { ref, anchor: { kind: 'pending-record', canonical } },
      proofKind: 'legacy',
      physical: null,
    }
  }
  const physical = overrides.physical ?? makePhysicalAnchor({ canonical })
  return {
    root: {
      ref,
      anchor: {
        kind: 'verified',
        canonical: physical.canonical,
        volume: physical.volume,
        object: physical.object,
        reuse: physical.reuse,
      },
    },
    proofKind: physical.proofKind,
    physical,
  }
}

/** Options for building one fixture root aggregate. */
export type SeedRootOptions = {
  canonical?: string
  spelling?: string
  alias?: string
  aliasId?: string
  access?: Access
  position?: number
  memberId?: Id
  rootRef?: Id
  incarnation?: Id
  skillsEnabled?: boolean
  addedAt?: string
  legacy?: boolean
}

/** Build Membership for a fixture root. */
export function makeMembership(key: Key, memberId: Id, rootRef: Id, options: SeedRootOptions = {}): Membership {
  const canonical = options.canonical ?? '/workspace/extra'
  return {
    key,
    memberId,
    rootRef,
    spelling: options.spelling ?? canonical,
    ...(options.alias === undefined ? {} : { alias: options.alias }),
    ...(options.aliasId === undefined ? {} : { aliasId: options.aliasId }),
    addedAt: options.addedAt ?? FIXTURE_TIMESTAMP,
    position: options.position ?? 0,
    skillsEnabled: options.skillsEnabled ?? true,
  }
}

/** Build a Grant matching a root record. */
export function makeGrant(
  key: Key,
  grantOptions: {
    memberId: Id
    rootRef: Id
    root: RegistryRootRecord
    access?: Access
    incarnation?: Id
    grantEpoch?: U64
    availabilityEpoch?: U64
  },
): RootAggregate['grant'] {
  const anchor = grantOptions.root.root.anchor
  return {
    key,
    memberId: grantOptions.memberId,
    rootRef: grantOptions.rootRef,
    access: grantOptions.access ?? 'inherit',
    canonical: anchor.canonical,
    anchor,
    grantEpoch: grantOptions.grantEpoch ?? asU64('1'),
    availabilityEpoch: grantOptions.availabilityEpoch ?? asU64('1'),
    incarnation: grantOptions.incarnation ?? nextUuid(),
  }
}

/** Seed workspace, root, membership and grant inside an open transaction. */
export function seedAggregate(
  tx: RegistryTransaction,
  key: Key,
  options: SeedRootOptions = {},
): { rootRef: Id; memberId: Id; incarnation: Id; rootRecord: RegistryRootRecord; membership: Membership } {
  const rootRecord = makeRootRecord({
    ...(options.rootRef === undefined ? {} : { ref: options.rootRef }),
    ...(options.canonical === undefined ? {} : { canonical: options.canonical }),
    ...(options.legacy === undefined ? {} : { legacy: options.legacy }),
  })
  const memberId = options.memberId ?? nextUuid()
  const incarnation = options.incarnation ?? nextUuid()
  const membership = makeMembership(key, memberId, rootRecord.root.ref, options)
  const grant = makeGrant(key, {
    memberId,
    rootRef: rootRecord.root.ref,
    root: rootRecord,
    ...(options.access === undefined ? {} : { access: options.access }),
    incarnation,
  })
  tx.ensureWorkspace(key)
  tx.putRoot(rootRecord)
  tx.putMembership(membership)
  tx.putGrant(grant)
  return { rootRef: rootRecord.root.ref, memberId, incarnation, rootRecord, membership }
}

/** Build a unique workspace key for the fixture's Store. */
export function makeKey(store: StoreId, primarySpelling = '/workspace/primary'): Key {
  return { store, primarySpelling }
}

/** Build an IdentityBinding with unique defaults. */
export function makeIdentityBinding(overrides: {
  profile?: Id
  store?: StoreId
  locator?: Hash
  anchor?: Hash
  epoch?: U64
  phase?: IdentityBinding['phase']
  sourceStore?: StoreId | null
  operation?: Id | null
} = {}): IdentityBinding {
  const profile = overrides.profile ?? nextUuid()
  return {
    profile,
    locator: overrides.locator ?? asHash(sha256Hex(`locator-${profile}`)),
    anchor: overrides.anchor ?? asHash(sha256Hex(`anchor-${profile}`)),
    store: overrides.store ?? asStoreId('store-fixture-1'),
    epoch: overrides.epoch ?? asU64('1'),
    phase: overrides.phase ?? 'active',
    sourceStore: overrides.sourceStore ?? null,
    operation: overrides.operation ?? null,
  }
}

/** URL of the adapter entry module for child-process scripts. */
export function sqliteModuleUrl(): string {
  return pathToFileURL(join(REPO_ROOT, 'packages/adapters/src/sqlite.ts')).href
}

/** URL of this fixture module for child-process scripts. */
export function fixtureModuleUrl(): string {
  return pathToFileURL(join(REPO_ROOT, 'tests/support/sqlite-fixture.ts')).href
}

/**
 * Child-process prelude. It imports the adapter and this fixture through tsx,
 * exposing `adapter` and `fixture` bindings.
 */
export function sqliteChildPrelude(): string {
  return [
    `const adapter = await import(${JSON.stringify(sqliteModuleUrl())})`,
    `const fixture = await import(${JSON.stringify(fixtureModuleUrl())})`,
    "const { openSqliteStore, SqliteIdentityIndex, openSqliteIdentityIndex, SQLITE_EMPTY_RECEIPT_DIGEST } = adapter",
    '',
  ].join('\n')
}

/**
 * Preload tsx for the child script plus the workspace-source resolver.
 * `--disable-warning` keeps expected engine warnings (Node 22's SQLite and
 * transform notices) out of the empty-stderr assertions; real errors still
 * reach stderr.
 */
const CHILD_IMPORT_ARGS: readonly string[] = [
  ...NODE_CHILD_WARNING_ARGS,
  '--import', 'tsx/esm',
  '--import', SOURCE_LOADER_PATH,
]

function shellQuote(value: string): string {
  return "'" + value.replace(/'/gu, "'\\''") + "'"
}

/** Outcome of a real child-process run. */
export type SqliteChildResult = {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

/**
 * Spawn a real Node child process running a TypeScript module body through
 * tsx. Used for crash-point tests; the child receives no injected mocks.
 */
export function runSqliteChild(script: string, options: { timeoutMs?: number } = {}): Promise<SqliteChildResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [...CHILD_IMPORT_ARGS, '--input-type=module', '-e', script],
      { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
    )
    let stdout = ''
    let stderr = ''
    const timeout = setTimeout(() => {
      child.kill('SIGKILL')
    }, options.timeoutMs ?? 30_000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('close', (status, signal) => {
      clearTimeout(timeout)
      resolvePromise({ status, signal, stdout, stderr })
    })
  })
}

/**
 * Write a child script to a private temporary file and run it through tsx.
 * When `ulimitBlocks` is set the child runs under `bash` with a file-size
 * limit, giving a real disk-full write failure at COMMIT without mocking.
 * @param script Complete ESM TypeScript script source.
 * @param options Optional file-size limit, environment and timeout.
 * @returns Child exit status, signal and captured output.
 */
export async function runSqliteChildFile(
  script: string,
  options: { ulimitBlocks?: number; env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<SqliteChildResult> {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'mrw-child-'))
  const scriptPath = join(directory, 'child.mts')
  writeFileSync(scriptPath, script, { mode: 0o600 })
  try {
    return await new Promise<SqliteChildResult>((resolvePromise, reject) => {
      const command = options.ulimitBlocks === undefined
        ? process.execPath
        : 'bash'
      const importArgs = CHILD_IMPORT_ARGS.map(shellQuote).join(' ')
      const args = options.ulimitBlocks === undefined
        ? [...CHILD_IMPORT_ARGS, scriptPath]
        : ['-c', `ulimit -f ${options.ulimitBlocks}; exec ${shellQuote(process.execPath)} ${importArgs} ${shellQuote(scriptPath)}`]
      const child = spawn(command, args, {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...options.env },
      })
      let stdout = ''
      let stderr = ''
      const timeout = setTimeout(() => {
        child.kill('SIGKILL')
      }, options.timeoutMs ?? 30_000)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk })
      child.stderr.on('data', (chunk: string) => { stderr += chunk })
      child.on('error', error => {
        clearTimeout(timeout)
        reject(error)
      })
      child.on('close', (status, signal) => {
        clearTimeout(timeout)
        resolvePromise({ status, signal, stdout, stderr })
      })
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Pre-create fresh NTFS media with the production owner-only descriptor. Never repair existing directories. */
export function prepareWindowsDatabases(directory: string, identityDirectory: string): void {
  if (process.platform !== 'win32') return
  ensureWindowsUserOwner()
  const win = windowsNative()
  const create = win.k('int CreateDirectoryW(void *, void *)')
  for (const [dir, file] of [[directory, 'registry.sqlite'], [identityDirectory, 'identity.sqlite']] as const) {
    if (existsSync(dir)) continue
    mkdirSync(dirname(dir), { recursive: true })
    if (!win.descriptor(true, sa => create(Buffer.from(dir + '\0', 'utf16le'), sa))) throw new Error('private fixture directory creation failed')
    const result = createWindowsPrivateFile(join(dir, file))
    if (!result.ok) throw new Error(result.error.code)
  }
}
