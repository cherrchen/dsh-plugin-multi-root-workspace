/**
 * Real-SQLite integration of the legacy JSON migration state machine,
 * high-water rollback detection and anti-migration export.
 *
 * Every test opens a real `registry.sqlite` + `identity.sqlite` group through
 * `@dsh-plugin-multi-root-workspace/adapters/sqlite` in a fresh temp directory
 * and writes real legacy JSON files. No database, lease or process behavior is
 * mocked.
 */
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { prepareTestSession, SessionStore } from '../support/session.ts'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { mountCompat } from '../support/compat.ts'
import { MultiRootProviders } from '../../src/providers.ts'
import MultiRootScopeService from '../../src/scope.ts'
import { Context } from '@deepseek-ai/cordis'
import { confirmInstalledMigration, installProfile } from '../../src/production/launcher.ts'
import { managedSessionOrigin, resolveRootLiveSession, readInstalledRoots, rootOriginOf } from '../../src/production/root-gate.ts'
import { existingStoreIdentity } from '../../src/authority/native.ts'
import { lockLegacySource, installerDirectory } from '../../src/production/legacy-source.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { installedAuthority, stageAuthorityLaunch } from '../../src/production/installed-authority.ts'
import { startAuthorityHost, provisionAuthorityStore, authorityStorePaths, planProfileInstallation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { mkdirSync, renameSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'
import { DatabaseSync } from 'node:sqlite'
import { prepareWindowsDatabases } from '../support/sqlite-fixture.ts'
import { prepareProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { startAuthorityTestHost } from '../support/authority-host.ts'
import { readFileSync, writeFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Budget, Lease, Plan, PlanExecution, RegistryTransaction } from '@dsh-plugin-multi-root-workspace/application/ports'
import { LocalReferenceTable, fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Hash, Id, Opaque, Platform, StoreId, U64, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createHash } from 'node:crypto'
import {
  SQLITE_ACTIVATION_VERSION,
  SQLITE_EMPTY_RECEIPT_DIGEST,
  SQLITE_PROTOCOL_VERSION,
  SQLITE_REGISTRY_APPLICATION_ID,
  SQLITE_REGISTRY_DDL_FINGERPRINT,
  SQLITE_SCHEMA_VERSION,
  SQLITE_SEMANTICS_VERSION,
  openSqliteStore,
  type SqliteRegistryStore,
} from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { renameProfile } from '../../packages/authority/src/profile.ts'
import { commitRollbackExport, rollbackDraft } from '../../packages/authority/src/rollback.ts'
import { canonicalJson, createConfirmationBinding, type ConfirmationBinding } from '../../packages/application/src/use-cases.ts'
import {
  decodeLegacyLocalRegistry,
  decodeLegacyRemoteRegistry,
  legacySourceDigest,
  LEGACY_REMOTE_ACTIONS,
} from '../../packages/authority/src/legacy-json.ts'
import {
  EMPTY_RECEIPT_DIGEST,
  continueMigration,
  prepareMigrationSeal,
  verifyInstalledMigration,
  evaluateRollbackCompatibility,
  exportForRollback,
  importLegacyRegistry,
  migrationAllowsOpen,
  readMigrationRecord,
  sealMigration,
  verifyHighWater,
  type LegacyMigrationInput,
  type MigrationConfirmation,
  type OldWriterIsolationEvidence,
  type RollbackCandidate,
  type StoreCompatibilityVector,
} from '../../packages/authority/src/migration.ts'

// Legacy source records use POSIX spellings, independently of the receiving SQLite host.
const PLATFORM: Platform = process.platform === 'win32' ? 'linux' : process.platform as Platform

function sha256(value: string | Uint8Array): Hash {
  return createHash('sha256').update(value).digest('hex') as Hash
}

function budget(): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 20_000 }
}

class TestLease implements Lease {
  readonly store: StoreId
  private held = true

  constructor(store: StoreId) {
    this.store = store
  }

  assertHeld() {
    return this.held ? ok(true as const) : fail('lease-lost', 'the test lease is no longer held')
  }

  async dispose(): Promise<void> {
    this.held = false
  }
}

interface StoreHandle {
  store: SqliteRegistryStore
  lease: TestLease
  directory: string
  identityDirectory: string
  gen: U64
}

let base: string
let handles: StoreHandle[]
const executions = new Map<Opaque, PlanExecution>()

beforeEach(() => {
  base = mkdtempSync(join(realpathSync.native(process.env.DSH_AUTHORITY_FIXTURE_ROOT ?? tmpdir()), 'mrw-migration-'))
  handles = []
  executions.clear()
})

afterEach(async () => {
  await Promise.allSettled(handles.map(handle => handle.store.dispose()))
  rmSync(base, { recursive: true, force: true })
})

async function openStore(storeId: string, options: Readonly<{
  directory?: string
  identityDirectory?: string
  resolveProof?: (proof: Opaque) => PlanExecution | undefined
}> = {}): Promise<StoreHandle> {
  const directory = options.directory ?? join(base, 'stores', storeId)
  const identityDirectory = options.identityDirectory ?? join(base, 'identity')
  prepareWindowsDatabases(directory, identityDirectory)
  const opened = await openSqliteStore({
    store: storeId as StoreId,
    directory,
    identityDirectory,
    resolveProof: options.resolveProof ?? (proof => executions.get(proof)),
  })
  if (!opened.ok) throw new Error(`openSqliteStore failed: ${opened.error.code}: ${opened.error.message}`)
  const lease = new TestLease(storeId as StoreId)
  const recovered = await opened.value.recover(lease, budget())
  if (!recovered.ok) throw new Error(`recover failed: ${recovered.error.code}: ${recovered.error.message}`)
  const handle: StoreHandle = { store: opened.value, lease, directory, identityDirectory, gen: recovered.value.gen }
  handles.push(handle)
  return handle
}

/** Close one Store handle so a later test step reopens the same files. */
async function closeHandle(handle: StoreHandle): Promise<void> {
  await handle.store.dispose()
}

function localDocument(workspaces: Record<string, unknown>): string {
  return JSON.stringify({
    unit: { name: 'multi_root_workspace', version: 1 },
    global: null,
    tables: { roots: workspaces },
  })
}

function remoteDocument(workspaces: Record<string, unknown>): string {
  return JSON.stringify({
    unit: { name: 'multi_root_workspace_remote', version: 1 },
    global: null,
    tables: { grants: workspaces },
  })
}

function rootRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = { id: 'root-1', path: '/data/root', addedAt: '2026-01-01T00:00:00.000Z' }
  const declaresGrant = 'recordedPath' in over || 'readOnlyRecordedPath' in over || 'readWriteRecordedPath' in over
  return { ...base, ...(declaresGrant ? {} : { recordedPath: '/data/root' }), ...over }
}

function remoteGrantRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    environmentId: 'build-01',
    rootId: 'app',
    displayPath: '/work/app',
    verifiedTarget: { kind: 'path', value: '/work/app' },
    configVersion: 'cfg-1',
    bindingDigest: 'a'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
    grantId: '11111111-1111-4111-8111-111111111111',
    ...over,
  }
}

function isolationFor(sourceDigest: Hash, withRemote = false, platform = PLATFORM): OldWriterIsolationEvidence {
  const legacyRoot = platform === process.platform ? join(base, 'legacy') : '/fixture/legacy'
  return {
    sourceDigest,
    legacyDomains: withRemote
      ? ['multi_root_workspace', 'multi_root_workspace_remote']
      : ['multi_root_workspace'],
    writerStopped: { proof: 'a'.repeat(64) as Hash, stoppedAt: '2026-12-16T00:00:00.000Z' },
    lock: { path: platform === process.platform ? join(legacyRoot, 'multi_root_workspace.lock') : legacyRoot + '/multi_root_workspace.lock', heldExclusive: true, attestation: 'b'.repeat(64) as Hash },
    controlledInstall: { manifest: 'c'.repeat(64) as Hash, excludesOldWriter: true },
    medium: { legacyRoot, identity: 'd'.repeat(64) as Hash },
  }
}

function confirmationFor(record: Readonly<{ op: Id; sourceDigest: Hash; evidenceDigest: Hash | null }>, token = 'migration-confirmation-secret'): MigrationConfirmation {
  return {
    plan: 'plan-migrate-1' as Id,
    token,
    op: record.op,
    sourceDigest: record.sourceDigest,
    evidenceDigest: record.evidenceDigest ?? ('0'.repeat(64) as Hash),
  }
}

async function migrationInput(
  handle: StoreHandle,
  op: string,
  local: string,
  over: Readonly<{
    remote?: string
    claims?: LegacyMigrationInput['claims']
    isolation?: OldWriterIsolationEvidence
    confirmation?: MigrationConfirmation
  }> = {},
): Promise<LegacyMigrationInput> {
  return {
    op: op as Id,
    store: handle.store,
    lease: handle.lease,
    budget: budget(),
    platform: PLATFORM,
    local,
    ...(over.remote === undefined ? {} : { remote: over.remote }),
    ...(over.claims === undefined ? {} : { claims: over.claims }),
    ...(over.isolation === undefined ? {} : { isolation: over.isolation }),
    ...(over.confirmation === undefined ? {} : { confirmation: over.confirmation }),
  }
}

async function rowOf(handle: StoreHandle, op: string) {
  const result = await readMigrationRecord({ store: handle.store, lease: handle.lease, budget: budget(), op: op as Id })
  if (!result.ok) throw new Error(`readMigrationRecord failed: ${result.error.code}: ${result.error.message}`)
  return result.value
}

async function snapshotOf(handle: StoreHandle) {
  const result = handle.store.snapshot(handle.lease)
  if (!result.ok) throw new Error(`snapshot failed: ${result.error.code}: ${result.error.message}`)
  return result.value
}

function keyOf(handle: StoreHandle, spelling: string): WorkspaceKey {
  return { store: handle.store.store, primarySpelling: spelling }
}

function physicalAnchor(canonical: string) {
  return {
    platform: PLATFORM,
    proofKind: 'apfs-fileid',
    format: 'apfs-fileid-v1',
    method: 'fstatat',
    version: '1',
    canonical,
    volume: 'a'.repeat(64) as Hash,
    object: 'b'.repeat(64) as Hash,
    reuse: 'c'.repeat(64) as Hash,
  }
}

function seedPlan(request: string, digest: Hash): { plan: Plan; proof: Opaque } {
  const plan: Plan = {
    id: `plan-${request}` as Id,
    digest,
    version: {
      hostRun: 'host-run-1' as Id,
      composition: 'e'.repeat(64) as Hash,
      compositionEpoch: '0' as U64,
      capabilityEpoch: '0' as U64,
      registration: '1' as U64,
      gen: '1' as U64,
      rev: '0' as U64,
      incarnations: [],
    },
    summary: [`seed commit ${request}`],
  }
  const proof = `proof-${request}` as Opaque
  executions.set(proof, {
    actor: 'actor-1' as Id,
    kind: 'add',
    plan,
    planCanonical: canonicalJson({ op: 'seed', request }),
    scopeDigest: 'f'.repeat(64) as Hash,
    receiptId: `receipt-${request}` as Id,
    consumption: null,
    execute: () => ok({ summary: [`seeded ${request}`] }),
  })
  return { plan, proof }
}

describe('legacy JSON migration on real SQLite', () => {
  it('seals an imported Store through Owner confirmation, consumption and receipt lookup', async () => {
    const store = 'store-seal' as StoreId
    const root = join(base, 'authority')
    const paths = await prepareProtectedStore({ root, store })
    if (!paths.ok) throw new Error(paths.error.message)
    const handle = await openStore(store, paths.value)
    const primaryRoot = join(base, 'primary')
    const local = localDocument({ [primaryRoot]: { roots: [] } })
    const sourceDigest = sha256(local)
    const isolation = isolationFor(sourceDigest, false, process.platform as Platform)
    const profileId = 'profile-migration' as Id
    const anchor = sha256(primaryRoot)
    expect(handle.store.identity.bind({
      profile: profileId, store, locator: anchor, anchor, epoch: '1' as U64,
      sourceStore: null, operation: null, phase: 'active',
    }).ok).toBe(true)
    expect((await verifyHighWater({ store: handle.store, lease: handle.lease })).ok).toBe(true)
    const op = 'op-owner' as Id
    const imported = await importLegacyRegistry({ ...await migrationInput(handle, op, local, { isolation }), platform: process.platform as Platform })
    if (!imported.ok) throw new Error(imported.error.message)
    await closeHandle(handle)
    const host = await startAuthorityTestHost({
      root, store, profileId, anchor, primaryRoot, endpointDirectory: join(base, 'ipc'),
      migrationSource: id => id === op ? { local, isolation, platform: process.platform as Platform } : undefined,
    })
    function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }
    try {
      unwrap(await host.register())
      unwrap(await host.bindOrigin())
      const { facade, budget: b } = host
      expect(await facade.list(host.origin, b)).toMatchObject({ error: { code: 'migration-pending' } })
      expect(await facade.refresh(host.origin, b)).toMatchObject({ error: { code: 'migration-pending' } })
      const selection = unwrap(await facade.bindSelection({ kind: 'migrate', op, sourceDigest }, b))
      const plan = unwrap(await facade.propose({ kind: 'migrate', selection }, b))
      expect((await facade.approve(plan.id, 'unknown' as Opaque, b)).ok).toBe(false)
      const interaction = unwrap(await facade.bindInteraction(plan.id, b))
      const token = unwrap(await facade.approve(plan.id, interaction, b))
      const request = 'request-migrate' as Id
      const receipt = unwrap(await facade.submit(plan.id, token, request, b))
      expect(unwrap(await host.receipt(request))).toEqual(receipt)
      expect((await facade.list(host.origin, b)).ok).toBe(true)
      expect((await facade.submit(plan.id, token, 'other' as Id, b)).ok).toBe(false)
    } finally { await host.dispose() }
    const reopened = await openStore(store, paths.value)
    expect(await rowOf(reopened, op)).toMatchObject({ stage: 'sealed' })
  })

  it('keeps a claimed installation reserved when its source is replaced during the final publication check', async () => {
    // Locate the last callback on a real, unchanged installation. The number
    // of implementation checks is not part of the installation contract.
    async function sample(tag: string, changeAt?: number) {
      const dir = join(base, 'profile' + tag)
      const root = join(base, 'store' + tag)
      const legacyRoot = join(base, 'legacy' + tag)
      const endpointDirectory = join(base, 'ipc' + tag)
      for (const path of [dir, endpointDirectory, legacyRoot]) mkdirSync(path, { mode: 0o700 })
      const local = localDocument({ [dir]: { roots: [] } })
      const file = join(legacyRoot, 'multi_root_workspace.json')
      writeFileSync(file, local)
      const isolation = isolationFor(sha256(local), false, process.platform as Platform)
      const ctx = new Context()
      await ctx.plugin(MultiRootScopeService)
      await mountCompat(ctx)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
      await ctx.plugin(MultiRootFileSystem, { cwd: dir })
      await ctx.plugin(MultiRootSandboxProvider, {})
      await ctx.plugin(MultiRootProviders)
      ctx.provide('profileContext', { dir } as never)
      const session = prepareTestSession(ctx.sessions, SessionId('installer'), { meta: { cwd: dir } })
      const leave = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      let checks = 0
      let replaced = false
      let prompts = 0
      let store: StoreId | undefined
      function row(file: string, sql: string) {
        const db = new DatabaseSync(file, { readOnly: true })
        try { return db.prepare(sql).get() } finally { db.close() }
      }
      try {
        const code = await installProfile(ctx, {
          root, legacyRoot, endpointDirectory, config: sha256('config'), health: sha256('health'),
          host: 'cli', sessionId: session.id, budget: budget(),
          inspect: () => ({ install: isolation.controlledInstall.manifest, coreDigest: sha256('core'),
            overlayDigest: sha256('patch'), artifact: sha256('artifact'), exclusion: isolation.writerStopped.proof }),
          authorize({ profile, operation }) {
            store = profile.store
            const { database, identityDatabase } = authorityStorePaths(root, store)
            return {
              kind: 'legacy',
              claim: {
                profile: profile.id, store, epoch: profile.bindingEpoch, op: operation,
                claims: [{ primarySpelling: dir }],
                isolation: {
                  ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash },
                  lock: { ...isolation.lock, path: join(legacyRoot, 'multi_root_workspace.lock') },
                },
              },
              verify() {
                if (existsSync(database) && !existsSync(join(root, '.installation-v1')) &&
                  row(database, 'SELECT stage FROM migration')?.stage === 'imported' &&
                  row(identityDatabase, 'SELECT phase FROM binding')?.phase === 'reserved' && ++checks === changeAt) {
                  renameSync(file, file + '.original')
                  writeFileSync(file, local)
                  replaced = true
                }
                return true
              },
              async confirm() { prompts++; return null },
            }
          },
        }).then(({ receipt }) => receipt && !receipt.ok ? receipt.error.code : 'unexpected success',
          (error: Error) => error.message)
        const { database, identityDatabase } = authorityStorePaths(root, store!)
        expect(readFileSync(file, 'utf8')).toBe(local)
        if (replaced) expect(readFileSync(file + '.original', 'utf8')).toBe(local)
        return { code, replaced, checks, prompts,
          phase: row(identityDatabase, 'SELECT phase FROM binding')?.phase,
          stage: row(database, 'SELECT stage FROM migration')?.stage,
          receipts: row(database, 'SELECT count(*) AS n FROM receipt')?.n }
      } finally { leave(); await ctx.fiber.dispose() }
    }
    const control = await sample('a')
    expect(control).toMatchObject({ code: 'confirmation-required', replaced: false,
      prompts: 1, phase: 'active', stage: 'imported', receipts: 0 })
    expect(control.checks).toBeGreaterThan(0)
    expect(await sample('b', control.checks)).toMatchObject({ code: 'legacy-writer-not-isolated', replaced: true,
      prompts: 0, phase: 'reserved', stage: 'imported', receipts: 0 })
  }, 60_000)

  it.each(['changed document', 'released lock'])(
    'revalidates the claimed source after the last verifier callback (%s)', async fault => {
      const dir = join(base, 'profile')
      const local = localDocument({ [dir]: { roots: [] } })
      const isolation = isolationFor(sha256(local), false, process.platform as Platform)
      const legacyRoot = isolation.medium.legacyRoot
      for (const path of [dir, legacyRoot]) mkdirSync(path, { mode: 0o700 })
      const file = join(legacyRoot, 'multi_root_workspace.json')
      writeFileSync(file, local)
      const plan = await planProfileInstallation(dir, budget())
      if (!plan.ok) throw new Error(plan.error.code)
      const { profile, operation: op } = plan.value
      let checks = 0
      let last: number | undefined
      let interrupt: (() => void) | undefined
      let closing: Promise<void> | undefined
      const held = await lockLegacySource(legacyRoot, profile, {
        profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, op,
        claims: [{ primarySpelling: dir }],
        isolation: { ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
      }, () => {
        if (++checks === last) interrupt?.()
        return true
      })
      try {
        checks = 0
        expect(held.read(op)).toBeDefined()
        last = checks
        checks = 0
        const change = vi.fn(() => {
          if (fault === 'changed document') writeFileSync(file, local + ' ')
          else closing = held.dispose()
        })
        interrupt = change
        const actual = held.read(op)
        expect(change).toHaveBeenCalledTimes(1)
        expect(actual).toBeUndefined()
      } finally { await (closing ?? held.dispose()) }
    },
  )

  it.each(['exclusion lost on cancel', 'runtime after commit', 'cleanup after commit', 'acknowledged', 'lost receipt', 'before send', 'session re-entry during approval', 'session re-entry during lookup'])('recovers the installer reservation after cancellation without reclaiming the old domain (%s)', async variant => {
    const dir = join(base, 'profile')
    const root = join(base, 'store')
    const endpointDirectory = join(base, 'ipc')
    const local = localDocument({ [dir]: { roots: [] } })
    const isolation = isolationFor(sha256(local), false, process.platform as Platform)
    const legacyRoot = isolation.medium.legacyRoot
    for (const path of [dir, endpointDirectory, legacyRoot]) mkdirSync(path, { mode: 0o700 })
    const file = join(legacyRoot, 'multi_root_workspace.json')
    writeFileSync(file, local)
    const proposals: Id[] = []
    const requests: Id[] = []
    let submissions = 0
    let reentered = false
    let isolated = true
    async function attempt(recover?: Id, source = isolation) {
      const ctx = new Context()
      await ctx.plugin(MultiRootScopeService)
      await mountCompat(ctx)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
      await ctx.plugin(MultiRootFileSystem, { cwd: dir })
      await ctx.plugin(MultiRootSandboxProvider, {})
      await ctx.plugin(MultiRootProviders)
      ctx.provide('profileContext', { dir } as never)
      const session = prepareTestSession(ctx.sessions, SessionId('installer'), { meta: { cwd: dir } })
      let exit = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      try {
        return await installProfile(ctx, {
          root, legacyRoot, endpointDirectory, config: sha256('config'), health: sha256('health'),
          host: 'cli', sessionId: session.id, budget: budget(), ...(recover && { recover }),
          inspect: () => ({ install: isolation.controlledInstall.manifest, coreDigest: sha256('core'),
            overlayDigest: sha256('patch'), artifact: sha256('artifact'), exclusion: isolation.writerStopped.proof }),
          authorize({ profile, operation }) {
            if (recover && variant === 'session re-entry during approval') {
              let ended = false
              const stop = ctx.on('session/disposed', old => { if (old === session) ended = true }, { global: true })
              try {
                exit()
                exit = ctx.sessions.enter(session)
                ctx.sessions.announce(session)
                reentered = ended && ctx.sessions.get(session.id) === session
              } finally { stop() }
            }
            return {
              kind: 'legacy', verify: () => isolated,
              claim: {
                profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, op: operation,
                claims: [{ primarySpelling: dir }],
                isolation: { ...source, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
              },
              async confirm({ plan, digest, request }) {
                proposals.push(plan)
                if (variant === 'exclusion lost on cancel') isolated = false
                if (!recover || variant === 'session re-entry during approval') return null
                requests.push(request)
                const api = installedAuthority(ctx)!.host!.facade
                const submit = api.submit.bind(api)
                vi.spyOn(api, 'submit').mockImplementation(async (...args) => {
                  submissions++
                  if (variant === 'before send') throw new Error('interrupted before send')
                  const result = await submit(...args)
                  if (variant === 'lost receipt') throw new Error('reply lost')
                  return result
                })
                if (variant === 'lost receipt') vi.spyOn(api, 'receipt').mockRejectedValueOnce(new Error('lookup lost'))
                if (variant === 'session re-entry during lookup') {
                  const lookup = api.receipt.bind(api)
                  vi.spyOn(api, 'receipt').mockImplementationOnce(async (...args) => {
                    const receipt = await lookup(...args)
                    const original = rootOriginOf(ctx, session.id)
                    exit()
                    exit = ctx.sessions.enter(session)
                    ctx.sessions.announce(session)
                    const next = rootOriginOf(ctx, session.id)
                    reentered = !!(receipt.ok && receipt.value && original.ok && next.ok && original.value.epoch !== next.value.epoch)
                    return receipt
                  })
                }
                return { plan, digest, request }
              },
            }
          },
        })
      } finally { exit(); await ctx.fiber.dispose() }
    }
    if (variant === 'acknowledged') {
      writeFileSync(file, '{')
      await expect(attempt(undefined, { ...isolation, sourceDigest: sha256('{') })).rejects.toThrow('migration-conflict')
      expect(existsSync(installerDirectory(legacyRoot))).toBe(false)
      expect(existsSync(root)).toBe(false)
      writeFileSync(file, local)
    }
    if (variant === 'exclusion lost on cancel') {
      const error = await attempt().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ message: 'retirement-incomplete', cause: { message: 'confirmation-required' } })
      expect((error as AggregateError).errors.map(item => item.message)).toEqual([
        'confirmation-required', 'Runtime disposal failed',
      ])
      expect(submissions).toBe(0)
      expect(readFileSync(file, 'utf8')).toBe(local)
      return
    }
    const first = await attempt()
    expect(first.receipt).toMatchObject({ error: { code: 'confirmation-required' } })
    await expect(attempt()).rejects.toThrow('installation-continuity-unknown')
    if (variant === 'session re-entry during approval') {
      const acquire = vi.spyOn(RegistryAuthorityLease, 'acquire')
      try {
        await expect(attempt(first.reservation.operation)).rejects.toThrow('installation-continuity-unknown')
        expect(reentered).toBe(true)
        expect(acquire).not.toHaveBeenCalled()
        expect(proposals).toHaveLength(1)
        expect(submissions).toBe(0)
        expect(readFileSync(file, 'utf8')).toBe(local)
      } finally { acquire.mockRestore() }
      return
    }
    if (variant === 'runtime after commit') {
      const authority = await import('../../src/production/installed-authority.ts')
      const retire = authority.disposeInstalledAuthority
      let calls = 0
      const disposal = vi.spyOn(authority, 'disposeInstalledAuthority').mockImplementation(async ctx => {
        await retire(ctx)
        if (++calls === 1) throw new Error(dir)
        disposal.mockRestore()
      })
      try {
        const error = await attempt(first.reservation.operation).catch((cause: unknown) => cause)
        expect(calls).toBe(2)
        expect(submissions).toBe(1)
        expect(error).toMatchObject({ message: 'retirement-incomplete' })
        expect((error as AggregateError).errors.map(item => item.message)).toEqual(['Runtime disposal failed'])
      } finally { disposal.mockRestore() }
      for (let i = 0; i < 2; i++) {
        const recovered = await attempt(first.reservation.operation)
        expect(recovered.reservation).toEqual(first.reservation)
        expect(recovered.receipt).toMatchObject({ ok: true, value: { request: requests[0], rev: '1' } })
      }
      expect(submissions).toBe(1)
      expect(requests).toHaveLength(1)
      expect(proposals).toHaveLength(2)
      return
    }
    if (variant === 'cleanup after commit') {
      const runtime = await import('../../src/production/runtime.ts')
      const authority = await import('../../src/production/installed-authority.ts')
      const close = runtime.disposeProductionRuntime
      const retire = authority.disposeInstalledAuthority
      const order: string[] = []
      const runtimeDisposal = vi.spyOn(runtime, 'disposeProductionRuntime').mockImplementationOnce(async ctx => {
        await close(ctx)
        order.push('runtime')
        throw new Error(dir)
      })
      const authorityDisposal = vi.spyOn(authority, 'disposeInstalledAuthority').mockImplementation(async ctx => {
        await retire(ctx)
        if (order.length) {
          authorityDisposal.mockRestore() // Context teardown calls the idempotent entry again.
          order.push('authority')
          throw new Error(root)
        }
      })
      try {
        const error = await attempt(first.reservation.operation).catch((cause: unknown) => cause)
        expect(order).toEqual(['runtime', 'authority'])
        expect(error).toMatchObject({ message: 'retirement-incomplete' })
        expect((error as AggregateError).errors.map(item => item.message)).toEqual([
          'Runtime disposal failed', 'Authority disposal failed',
        ])
      } finally { runtimeDisposal.mockRestore(); authorityDisposal.mockRestore() }
      for (let i = 0; i < 2; i++) {
        const recovered = await attempt(first.reservation.operation)
        expect(recovered.reservation).toEqual(first.reservation)
        expect(recovered.receipt).toMatchObject({ ok: true, value: { request: requests[0], rev: '1' } })
      }
      expect(submissions).toBe(1)
      expect(requests).toHaveLength(1)
      expect(proposals).toHaveLength(2)
      return
    }
    const second = await attempt(first.reservation.operation)
    expect(second.reservation).toEqual(first.reservation)
    const unknown = { error: { code: 'outcome-unknown', correlation: requests[0] } }
    const committed = { ok: true, value: { request: requests[0], rev: '1' } }
    if (variant === 'session re-entry during lookup') {
      expect(second.receipt).toMatchObject({ error: { message: expect.stringContaining('retirement-incomplete') } })
    }
    if (variant === 'session re-entry during lookup') expect(reentered).toBe(true)
    expect(second.receipt).toMatchObject(variant === 'acknowledged' ? committed : unknown)
    if (variant === 'lost receipt') {
      const child = spawnSync(process.execPath, [
        ...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href,
        fileURLToPath(new URL('../support/installer-recovery-child.ts', import.meta.url)),
      ], {
        input: JSON.stringify({ dir, root, endpointDirectory, isolation, recover: first.reservation.operation }),
        timeout: 40_000, encoding: 'utf8', maxBuffer: 65536,
      })
      expect(child.status, child.stderr.split('\n').find(line => line.startsWith('Error:'))).toBe(0)
      expect(JSON.parse(child.stdout)).toMatchObject({ prompted: false, receipt: committed })
    }
    const cold = await attempt(first.reservation.operation)
    expect(cold.receipt).toMatchObject(variant === 'before send' ? unknown : committed)
    if (variant === 'acknowledged') expect(cold.receipt).toEqual(second.receipt)
    expect(requests).toHaveLength(1)
    expect(submissions).toBe(1)
    expect(proposals).toHaveLength(2)
    expect(new Set(proposals).size).toBe(2)
    expect(readFileSync(file, 'utf8')).toBe(local)
    const db = new DatabaseSync(authorityStorePaths(root, first.reservation.profile.store).database, { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS n FROM receipt').get()).toEqual({ n: variant === 'before send' ? 0 : 1 })
    } finally { db.close() }
    const journal = new DatabaseSync(authorityStorePaths(installerDirectory(legacyRoot), 'profile-reservation-v1' as StoreId).database)
    try {
      expect(journal.prepare("UPDATE seal_request SET seal=replace(seal,substr(seal,1,1),'z')").run().changes).toBe(1)
    } finally { journal.close() }
    await expect(attempt(first.reservation.operation)).rejects.toThrow('installation-continuity-unknown')
    expect(submissions).toBe(1)
  }, 60_000)

  it.each([
    'normal', 'lost reply', 'lost receipt', 'timeout after commit', 'wrong request', 'wrong digest', 'wrong revision', 'wrong reply', 'index unavailable', 'source lost during lookup',
  ])('holds the original writer lock across Registry activation, migration approval and shutdown (%s)', async variant => {
    const dir = join(base, 'profile')
    const root = join(base, 'store')
    const endpointDirectory = join(base, 'ipc')
    for (const path of [dir, endpointDirectory]) mkdirSync(path, { mode: 0o700 })
    const b = budget()
    function take<T>(result: { ok: true; value: T } | { ok: false; error: { code: string } }): T {
      if (!result.ok) throw new Error(result.error.code)
      return result.value
    }
    const { profile, locator, operation: op } = take(await planProfileInstallation(dir, b))
    const local = localDocument({ [dir]: { roots: [] } })
    const sourceDigest = sha256(local)
    const isolation = isolationFor(sourceDigest, false, process.platform as Platform)
    const legacyRoot = isolation.medium.legacyRoot
    mkdirSync(legacyRoot, { mode: 0o700 })
    const file = join(legacyRoot, 'multi_root_workspace.json')
    writeFileSync(file, local)
    const claim = {
      profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, claims: [{ primarySpelling: dir }], op,
      isolation: { ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
    }
    let retired = false
    let decision = 'cancel'
    const plans: Id[] = []
    const open = (cold = false) => mountRegistryStack(legacyRoot, {}, { beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
      await ctx.plugin(MultiRootFileSystem, { cwd: dir })
      await ctx.plugin(MultiRootSandboxProvider, {})
      ctx.provide('profileContext', { dir } as never)
      const session = prepareTestSession(ctx.sessions, SessionId('installer'), { meta: { cwd: dir } })
      const exit = ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      ctx.effect(() => exit, 'installer fixture session')
      stageAuthorityLaunch(ctx, {
        root, endpointDirectory, profile: cold ? { ...profile, run: crypto.randomUUID() as Id } : profile, locator, budget: b, hostKind: 'cli',
        config: sha256('config'), connection: sha256('connection'), artifact: sha256('artifact'),
        install: isolation.controlledInstall.manifest, health: sha256('health'), activation: profile.bindingEpoch,
        ...(cold ? {} : { installation: { kind: 'legacy', claim, verify: () => retired, async confirm(input) {
          plans.push(input.plan)
          expect(input).toMatchObject({ operation: op, source: sourceDigest, profile: profile.id, claims: claim.claims })
          if (decision === 'changed') retired = false
          if (decision === 'cancel') return null
          return { plan: input.plan, digest: decision === 'stale' ? sha256('stale') : input.digest, request: input.request }
        } } }),
      })
    } })
    const blocked = await open()
    try {
      expect(installedAuthority(blocked.ctx)?.host).toBeUndefined()
      expect(existsSync(root)).toBe(false)
      expect(existsSync(isolation.lock.path)).toBe(false)
    } finally { await blocked.dispose() }
    retired = true
    const active = await open()
    try {
      const host = installedAuthority(active.ctx)?.host
      expect(host?.role, active.registry.unavailable).toBe('owner')
      const api = host!.facade
      const second = prepareTestSession(active.ctx.sessions, SessionId('second'), { meta: { cwd: dir } })
      const leave = active.ctx.sessions.enter(second)
      active.ctx.sessions.announce(second)
      active.ctx.effect(() => leave, 'second installer fixture session')
      const other = take(rootOriginOf(active.ctx, 'second'))
      take(await api.bindOrigin(managedSessionOrigin(active.ctx, take(resolveRootLiveSession(active.ctx, other))), b))
      const origin = take(rootOriginOf(active.ctx, 'installer'))
      const view = () => readInstalledRoots(active.ctx, origin, b, 'management')
      expect(await view()).toMatchObject({ error: { code: 'migration-pending' } })
      await expect(RegistryAuthorityLease.acquire(isolation.lock.path)).rejects.toMatchObject({ code: 'registry-contended' })
      for (decision of ['cancel', 'stale']) {
        expect(await confirmInstalledMigration(active.ctx, 'installer', b)).toMatchObject({ error: { code: 'confirmation-required' } })
        expect(await view()).toMatchObject({ error: { code: 'migration-pending' } })
        expect((await api.cancel(plans.at(-1)!, b)).ok).toBe(false)
      }
      decision = 'changed'
      expect(await confirmInstalledMigration(active.ctx, 'installer', b)).toMatchObject({ error: { code: 'legacy-conflict' } })
      expect(await view()).toMatchObject({ error: { code: 'authority-changed' } })
      retired = true
      expect(await api.cancel(plans.at(-1)!, b)).toMatchObject({ error: { code: 'not-found' } })
      expect(await view()).toMatchObject({ error: { code: 'migration-pending' } })
      decision = 'confirmed'
      const submit = api.submit.bind(api)
      const attempts = vi.spyOn(api, 'submit').mockImplementation(async (...args) => {
        const result = await submit(...args)
        if (result.ok && variant === 'timeout after commit') return fail('timeout', 'reply timed out')
        if (result.ok && variant === 'wrong reply') return ok({ ...result.value, id: 'mismatched' as Id })
        if (variant !== 'normal' && variant !== 'source lost during lookup' && variant !== 'index unavailable' && result.ok) throw new Error('reply lost after commit')
        return result
      })
      const bound = managedSessionOrigin(active.ctx, take(resolveRootLiveSession(active.ctx, origin)))
      const lookup = api.receipt.bind(api)
      const observed = vi.spyOn(api, 'receipt').mockImplementationOnce(async (...args) => {
        if (variant === 'lost receipt') throw new Error('receipt interrupted')
        const found = await lookup(...args)
        if (!found.ok || !found.value) return found
        if (variant === 'source lost during lookup') retired = false
        if (variant === 'wrong request') return ok({ ...found.value, request: 'unrelated' as Id })
        if (variant === 'wrong digest') return ok({ ...found.value, digest: sha256('unrelated') })
        if (variant === 'wrong revision') return ok({ ...found.value, rev: '2' as typeof found.value.rev })
        return found
      })
      const blockedIndex = variant === 'index unavailable'
      const index = blockedIndex ? new DatabaseSync(authorityStorePaths(root, profile.store).identityDatabase) : undefined
      const result = await (async () => {
        try {
          index?.exec("CREATE TRIGGER fail_advance BEFORE UPDATE ON high_water BEGIN SELECT RAISE(ABORT, 'index offline'); END")
          return await confirmInstalledMigration(active.ctx, 'installer', b)
        } finally {
          if (index) {
            try {
              index.exec('DROP TRIGGER fail_advance')
              expect(index.prepare('SELECT rev FROM high_water').get()?.rev).toBe(0)
            } finally { index.close() }
          }
        }
      })()
      if (variant === 'source lost during lookup') {
        expect(retired).toBe(false)
        retired = true
      }
      const uncertain = blockedIndex || variant === 'lost receipt' || variant === 'source lost during lookup' || variant.startsWith('wrong')
      const lookups = observed.mock.calls.length
      observed.mockRestore()
      expect(attempts, result.ok ? undefined : result.error.code).toHaveBeenCalledTimes(1)
      if (uncertain) {
        expect(result).toMatchObject({ ok: false, error: { code: 'outcome-unknown', correlation: attempts.mock.calls[0]![2] } })
      }
      const receipt = result.ok ? result.value : take(await api.receipt(bound, result.error.correlation!, b))!
      if (!uncertain) expect(result.ok).toBe(true)
      expect(lookups).toBe(1)
      attempts.mockRestore()
      expect(new Set(plans).size).toBe(4)
      expect(take(await api.receipt(bound, receipt.request, b))).toEqual(receipt)
      expect(installedAuthority(active.ctx)?.host?.connected).toBe(true)
      expect(installedAuthority(active.ctx)?.host?.businessReady).toBe(!blockedIndex)
      if (blockedIndex) expect(await view()).toMatchObject({ error: { code: 'outcome-unknown' } })
      else expect(take(await view()).version.rev).toBe(receipt.rev)
      expect(readFileSync(file, 'utf8')).toBe(local)
    } finally { await active.dispose() }
    await (await RegistryAuthorityLease.acquire(isolation.lock.path)).release()
    if (variant === 'index unavailable') {
      const recovered = await open(true)
      try {
        expect(installedAuthority(recovered.ctx)?.host?.role, recovered.registry.unavailable).toBe('owner')
        expect(installedAuthority(recovered.ctx)?.host?.businessReady).toBe(true)
        const ref = take(rootOriginOf(recovered.ctx, 'installer'))
        expect(take(await readInstalledRoots(recovered.ctx, ref, b, 'management')).version.rev).toBe('1')
        expect(plans).toHaveLength(4)
      } finally { await recovered.dispose() }
    }
    const reopened = await openStore(profile.store, authorityStorePaths(root, profile.store))
    if (variant === 'index unavailable') {
      expect(take(reopened.store.identity.highWater(profile.store))?.rev).toBe('1')
      expect(take(reopened.store.commitsForGen(reopened.lease))).toHaveLength(1)
    }
    const sealed = await rowOf(reopened, op)
    expect(sealed).toMatchObject({ stage: 'sealed' })
    const newLocator = sha256('renamed')
    const rename = () => renameProfile({
      profile: profile.id, op: 'rename' as Id, store: reopened.store, lease: reopened.lease, budget: b, newLocator,
      plan: { plan: 'rename-plan' as Id, token: 'confirmed', fromEpoch: profile.bindingEpoch,
        oldLocator: locator, newLocator, oldAnchor: profile.anchor, newAnchor: profile.anchor,
        oldLocatorExited: true, exitProof: sha256('exit'), continuityProof: sha256('continuity') },
    })
    const moved = take(await rename())
    expect(take(await rename()).idempotent).toBe(true)
    expect(verifyInstalledMigration(moved.binding.operation, [sealed!]).ok).toBe(true)
    expect(verifyInstalledMigration(moved.binding.operation, [])).toMatchObject({ error: { code: 'migration-conflict' } })
  })

  it('rejects lost migration cursors on replay and on takeover before advancing the term', async () => {
    const root = join(base, 'authority')
    const endpointDirectory = join(base, 'endpoints')
    mkdirSync(endpointDirectory, { mode: 0o700 })
    const b = budget()
    const planned = await planProfileInstallation(base, b)
    if (!planned.ok) throw new Error(planned.error.code)
    const { profile, operation: op, locator } = planned.value
    const local = localDocument({ [base]: { roots: [] } })
    const isolation = isolationFor(sha256(local), false, process.platform as Platform)
    const legacyRoot = isolation.medium.legacyRoot
    mkdirSync(legacyRoot, { mode: 0o700 })
    writeFileSync(join(legacyRoot, 'multi_root_workspace.json'), local)
    const claim = {
      profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, claims: [{ primarySpelling: base }], op,
      isolation: { ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
    }
    const legacy = await lockLegacySource(legacyRoot, profile, claim, () => true)
    try {
      const input = { profile, root, locator, operation: op, legacy, budget: b }
      const first = await provisionAuthorityStore(input)
      expect(first.ok).toBe(true)
      expect(await provisionAuthorityStore(input)).toEqual(first)
      const database = authorityStorePaths(root, profile.store).database
      const db = new DatabaseSync(database)
      const header = () => db.prepare('SELECT gen,rev FROM meta').get()
      const before = header()
      try {
        const row = db.prepare('SELECT evidence_digest,cursor FROM migration WHERE op=?').get(op)!
        const cursor = JSON.parse(Buffer.from(row.cursor as Uint8Array).toString())
        const denied = async () => {
          expect(await provisionAuthorityStore(input)).toMatchObject({ error: { code: 'migration-conflict' } })
          expect(await startAuthorityHost({ profile, root, locator, endpointDirectory, budget: b }))
            .toMatchObject({ error: { code: 'migration-conflict' } })
          expect(header()).toEqual(before)
        }
        expect(db.prepare('UPDATE migration SET evidence_digest=zeroblob(32) WHERE op=?').run(op).changes).toBe(1)
        await denied()
        for (const altered of [{ stateDigest: '0'.repeat(64) }, { isolationDigest: '0'.repeat(64) },
          { counts: { ...cursor.counts, grants: cursor.counts.grants + 1 } }]) {
          db.prepare('UPDATE migration SET evidence_digest=?,cursor=? WHERE op=?')
            .run(row.evidence_digest!, Buffer.from(JSON.stringify({ ...cursor, ...altered })), op)
          await denied()
        }
        expect(db.prepare('DELETE FROM migration WHERE op=?').run(op).changes).toBe(1)
        await denied()
      } finally { db.close() }
    } finally { await legacy.dispose() }
  })

  it('imports locked JSON before publication, then seals through the Owner and verifies the receipt', async () => {
    const store = 'store-seal' as StoreId
    const root = join(base, 'authority')
    const primaryRoot = join(base, 'primary')
    const local = localDocument({ [primaryRoot]: { roots: [] } })
    const sourceDigest = sha256(local)
    const op = 'op-owner' as Id
    const profileId = 'profile-migration' as Id
    const anchor = sha256(primaryRoot)
    const profile = { id: profileId, store, bindingEpoch: '1' as U64, anchor, run: 'install' as Id }
    const isolation = isolationFor(sourceDigest, false, process.platform as Platform)
    const legacyRoot = isolation.medium.legacyRoot
    mkdirSync(legacyRoot, { mode: 0o700 })
    const path = join(legacyRoot, 'multi_root_workspace.json')
    writeFileSync(path, local)
    const claim = {
      profile: profileId, store, epoch: profile.bindingEpoch, claims: [{ primarySpelling: primaryRoot }], op,
      isolation: { ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
    }
    let retired = false
    const acquire = () => lockLegacySource(legacyRoot, profile, claim, () => retired)
    await expect(acquire()).rejects.toThrow('legacy-writer-not-isolated')
    expect(existsSync(isolation.lock.path)).toBe(false)
    retired = true
    await expect(lockLegacySource(legacyRoot, profile, { ...claim, claims: [] }, () => true))
      .rejects.toThrow('legacy-writer-not-isolated')
    expect(existsSync(isolation.lock.path)).toBe(false)
    const other = await RegistryAuthorityLease.acquire(isolation.lock.path)
    try { await expect(acquire()).rejects.toMatchObject({ code: 'registry-contended' }) }
    finally { await other.release() }
    const legacy = await acquire()
    try {
      const input = { root, profile, operation: op, budget: budget(), locator: anchor, legacy }
      expect(await provisionAuthorityStore({ ...input, profile: { ...profile, id: 'unclaimed' as Id } }))
        .toMatchObject({ error: { code: 'profile-mismatch' } })
      expect(existsSync(root)).toBe(false)
      writeFileSync(path, local + ' ')
      expect((await provisionAuthorityStore(input)).ok).toBe(false)
      expect(existsSync(root)).toBe(false)
      writeFileSync(path, local)
      unwrap(await provisionAuthorityStore(input))
      const host = await startAuthorityTestHost({
        root, store, profileId, anchor, primaryRoot, endpointDirectory: join(base, 'ipc'),
        migrationSource: legacy.read,
      })
      function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
        if (!result.ok) throw new Error(result.error.message)
        return result.value
      }
      try {
        unwrap(await host.register())
        unwrap(await host.bindOrigin())
        const { facade, budget: b } = host
        expect(await facade.list(host.origin, b)).toMatchObject({ error: { code: 'migration-pending' } })
        expect(await facade.refresh(host.origin, b)).toMatchObject({ error: { code: 'migration-pending' } })
        const selection = unwrap(await facade.bindSelection({ kind: 'migrate', op, sourceDigest }, b))
        const plan = unwrap(await facade.propose({ kind: 'migrate', selection }, b))
        expect((await facade.approve(plan.id, 'unknown' as Opaque, b)).ok).toBe(false)
        const interaction = unwrap(await facade.bindInteraction(plan.id, b))
        const token = unwrap(await facade.approve(plan.id, interaction, b))
        const request = 'request-migrate' as Id
        const receipt = unwrap(await facade.submit(plan.id, token, request, b))
        expect(unwrap(await host.receipt(request))).toEqual(receipt)
        expect((await facade.list(host.origin, b)).ok).toBe(true)
        expect((await facade.submit(plan.id, token, 'other' as Id, b)).ok).toBe(false)
      } finally { await host.dispose() }
      expect(readFileSync(path, 'utf8')).toBe(local)
      retired = false
      expect(legacy.read(op)).toBeUndefined()
    } finally { await legacy.dispose() }
    expect(legacy.read(op)).toBeUndefined()
    const reopened = await openStore(store, authorityStorePaths(root, store))
    expect(await rowOf(reopened, op)).toMatchObject({ stage: 'sealed' })
  })

  it('records pending with the source digest and imports nothing until the old writer is isolated', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/work/primary': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
    })
    const result = await importLegacyRegistry(await migrationInput(handle, 'op-pending', raw))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('legacy-writer-not-isolated')
    expect(result.error.missing).toContain('isolation')

    const row = await rowOf(handle, 'op-pending')
    expect(row).toMatchObject({ op: 'op-pending', sourceDigest: sha256(raw), stage: 'pending', cursor: null })
    expect(row?.evidenceDigest).toMatch(/^[0-9a-f]{64}$/)
    const snapshot = await snapshotOf(handle)
    expect(snapshot.workspaces).toEqual([])
    expect(snapshot.aggregates).toEqual([])
    expect(snapshot.remoteGrants).toEqual([])
    const open = migrationAllowsOpen(row)
    expect(open.ok).toBe(false)
    if (!open.ok) expect(open.error.code).toBe('migration-pending')

    // An attestation missing the controlled installation or writer-stop proof is still pending.
    const partialEvidence = isolationFor(sha256(raw))
    const mutableEvidence = partialEvidence as { controlledInstall: { manifest: Hash; excludesOldWriter: boolean } }
    mutableEvidence.controlledInstall.excludesOldWriter = false
    const retried = await importLegacyRegistry(await migrationInput(handle, 'op-pending', raw, { isolation: partialEvidence }))
    expect(retried.ok).toBe(false)
    if (!retried.ok) {
      expect(retried.error.code).toBe('legacy-writer-not-isolated')
      expect(retried.error.missing).toContain('controlledInstall.excludesOldWriter')
    }
    const stillPending = await rowOf(handle, 'op-pending')
    expect(stillPending?.stage).toBe('pending')
    expect((await snapshotOf(handle)).aggregates).toEqual([])
  })

  it('rejects incomplete isolation evidence before importing any grants', async () => {
    const handle = await openStore('store-isolation')
    const raw = localDocument({ '/work/primary': { roots: [rootRecord()] } })
    const isolation = isolationFor(sha256(raw))
    const invalid = {
      ...isolation, sourceDigest: sha256('unrelated'), legacyDomains: [],
      writerStopped: { proof: '' as Hash, stoppedAt: '' },
      lock: { path: 'relative', heldExclusive: false, attestation: '' as Hash },
      medium: { legacyRoot: 'relative', identity: '' as Hash },
      controlledInstall: { manifest: '' as Hash, excludesOldWriter: false },
    }
    const input = await migrationInput(handle, 'op-isolation', raw)
    for (const [proof, expected] of [
      [invalid, ['sourceDigest', 'legacyDomains.local', 'writerStopped.proof', 'writerStopped.stoppedAt',
        'lock.path', 'lock.heldExclusive', 'lock.attestation', 'medium.legacyRoot', 'medium.identity',
        'controlledInstall.manifest', 'controlledInstall.excludesOldWriter']],
      [{}, ['writerStopped', 'lock', 'medium', 'controlledInstall']],
    ] as const) {
      const result = await importLegacyRegistry({ ...input, isolation: proof as unknown as OldWriterIsolationEvidence })
      expect(result).toMatchObject({ ok: false, error: { code: 'legacy-writer-not-isolated', missing: expect.arrayContaining(expected) } })
      expect((await snapshotOf(handle)).aggregates).toEqual([])
      expect((await rowOf(handle, 'op-isolation'))?.stage).toBe('pending')
    }
  })

  it.each(['extra', 'unchecked', 'removed'])('records a terminal conflict on changed imported rows (%s)', async fault => {
    const handle = await openStore('changed-import')
    const raw = localDocument({ '/work/primary': { roots: [rootRecord()] } })
    const input = await migrationInput(handle, 'op-drift', raw, { isolation: isolationFor(sha256(raw)) })
    const imported = await importLegacyRegistry(input)
    if (!imported.ok) throw new Error(imported.error.code)
    const key = keyOf(handle, '/work/primary')
    const changed = await handle.store.mutate(handle.lease, handle.gen, tx => {
      if (fault === 'extra') tx.ensureWorkspace(keyOf(handle, '/work/foreign'))
      if (fault === 'unchecked') tx.setLegacyChecked(key, false)
      if (fault === 'removed') tx.removeMember(key, 'root-1' as Id)
      return ok(null)
    }, budget())
    expect(changed.ok).toBe(true)
    const seal = { ...input, confirmation: confirmationFor(imported.value.record) }
    expect(await sealMigration(seal)).toMatchObject({ error: { code: 'migration-conflict' } })
    const conflict = await rowOf(handle, input.op)
    expect(conflict?.stage).toBe('conflict')
    expect(await continueMigration(input)).toMatchObject({ error: { code: 'migration-conflict' } })
    expect(await rowOf(handle, input.op)).toEqual(conflict)
  })

  it('repairs missing evidence on a pending row and rejects a failed seal without publishing success', async () => {
    const handle = await openStore('resume-evidence')
    const raw = localDocument({ '/work/primary': { roots: [rootRecord()] } })
    const input = await migrationInput(handle, 'op-repair', raw)
    expect((await importLegacyRegistry(input)).ok).toBe(false)
    const db = new DatabaseSync(join(handle.directory, 'registry.sqlite'))
    try {
      db.exec("UPDATE migration SET evidence_digest=NULL")
      const verified = { ...input, isolation: isolationFor(sha256(raw)) }
      const imported = await continueMigration(verified)
      if (!imported.ok) throw new Error(imported.error.code)
      expect(imported.value.record.evidenceDigest).not.toBeNull()
      db.exec(`CREATE TRIGGER stop_seal BEFORE UPDATE ON migration WHEN NEW.stage='sealed'
        BEGIN SELECT RAISE(ABORT, 'media failure'); END`)
      const seal = { ...verified, confirmation: confirmationFor(imported.value.record) }
      expect((await sealMigration(seal)).ok).toBe(false)
      expect((await rowOf(handle, input.op))?.stage).toBe('imported')
      db.exec('DROP TRIGGER stop_seal')
      expect(await sealMigration(seal)).toMatchObject({ ok: true, value: { stage: 'sealed' } })
    } finally { db.close() }
  })

  it('preserves the winning source when two pending registrations race', async () => {
    const handle = await openStore('race-source')
    const sources = [localDocument({ '/one': { roots: [] } }), localDocument({ '/two': { roots: [] } })]
    const inputs = await Promise.all(sources.map(raw => migrationInput(handle, 'same-operation', raw)))
    const results = await Promise.all(inputs.map(input => importLegacyRegistry(input)))
    const codes = results.map(result => result.ok ? 'unexpected' : result.error.code)
    expect(codes.slice().sort()).toEqual(['legacy-conflict', 'legacy-writer-not-isolated'])
    const winner = codes.indexOf('legacy-writer-not-isolated')
    expect(await rowOf(handle, 'same-operation')).toMatchObject({ stage: 'pending', sourceDigest: sha256(sources[winner]!) })
  })

  it('refuses changed isolation on direct seal and binds replay to the consumed plan', async () => {
    const handle = await openStore('direct-seal')
    const raw = localDocument({ '/work/primary': { roots: [rootRecord()] } })
    const isolation = isolationFor(sha256(raw))
    const input = await migrationInput(handle, 'op-direct', raw, { isolation })
    const imported = await importLegacyRegistry(input)
    if (!imported.ok) throw new Error(imported.error.code)
    const record = imported.value.record
    const confirmation = confirmationFor(record)
    const changed = { ...isolation, medium: { ...isolation.medium, identity: sha256('replacement') } }
    expect(await sealMigration({ ...input, confirmation, isolation: changed })).toMatchObject({ error: { code: 'migration-conflict' } })
    expect(await rowOf(handle, input.op)).toEqual(record)
    const sealed = await sealMigration({ ...input, confirmation })
    if (!sealed.ok) throw new Error(sealed.error.code)
    expect(migrationAllowsOpen({ ...sealed.value.record, cursor: null }).ok).toBe(false)
    expect(await sealMigration({ ...input, confirmation: { ...confirmation, plan: 'other' as Id } }))
      .toMatchObject({ error: { code: 'confirmation-used' } })
    expect(await rowOf(handle, input.op)).toEqual(sealed.value.record)
  })

  it('binds sealing to the imported cursor, operation and source even after preparation', async () => {
    const handle = await openStore('seal-cursor')
    const raw = localDocument({ '/work/primary': { roots: [rootRecord()] } })
    const digest = sha256(raw)
    const unverified = await migrationInput(handle, 'op-cursor', raw)
    const input = { ...unverified, isolation: isolationFor(digest) }
    expect(await continueMigration(input)).toMatchObject({ error: { code: 'migration-absent' } })
    expect(await importLegacyRegistry({ ...input, op: '' as Id })).toMatchObject({ error: { code: 'invalid-migration-operation' } })
    expect(await sealMigration(input)).toMatchObject({ error: { code: 'confirmation-required' } })
    expect(prepareMigrationSeal(input, sha256('other'))).toMatchObject({ error: { code: 'legacy-conflict' } })
    expect(prepareMigrationSeal(unverified, digest)).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
    expect(prepareMigrationSeal(input, digest)).toMatchObject({ error: { code: 'migration-conflict' } })
    expect(prepareMigrationSeal({ ...input, local: '{' }, digest).ok).toBe(false)
    const imported = await importLegacyRegistry(input)
    if (!imported.ok) throw new Error(imported.error.code)
    const record = imported.value.record
    const valid = confirmationFor(record)
    for (const patch of [{ plan: '' as Id }, { token: '' }, { op: 'foreign' as Id }, { sourceDigest: sha256('other') }]) {
      expect(await sealMigration({ ...input, confirmation: { ...valid, ...patch } })).toMatchObject({
        error: { code: 'confirmation-invalid' },
      })
    }
    const prepared = prepareMigrationSeal(input, digest)
    if (!prepared.ok || !record.cursor) throw new Error('expected a prepared import')
    const original = JSON.parse(record.cursor)
    const broken = [
      null, '{', '{}', JSON.stringify({ v: 1, phase: 'unknown' }),
      ...[{ stateDigest: '' }, { counts: {} }, { phase: 'sealed', confirmation: false },
        { phase: 'sealed', confirmation: { plan: '', tokenDigest: '' } }, { phase: 'conflict', code: '' },
        { isolationDigest: sha256('different lock') }].map(change => JSON.stringify({ ...original, ...change })),
    ]
    for (const cursor of broken) {
      const result = await handle.store.mutate(handle.lease, handle.gen, tx => {
        tx.putMigration({ ...record, cursor })
        return prepared.value.seal(tx, valid.plan, sha256(valid.token))
      }, budget())
      expect(result).toMatchObject({ error: { code: 'migration-conflict' } })
      expect(await rowOf(handle, input.op)).toEqual(record)
    }
    expect(await sealMigration({ ...input, confirmation: valid })).toMatchObject({ ok: true, value: { stage: 'sealed' } })
  })

  it('imports, verifies counts and digest, and seals only after consuming a bound confirmation', async () => {
    const handle = await openStore('store-migration')
    const local = localDocument({
      '/work/primary': {
        roots: [
          rootRecord({ id: 'r-inherit', path: '/data/inherit', recordedPath: '/data/inherit', alias: 'Inherit', aliasId: 'inherit-root', skillsEnabled: true }),
          rootRecord({ id: 'r-read', path: '/data/read', readOnlyRecordedPath: '/data/read' }),
          rootRecord({ id: 'r-write', path: '/data/Write Root', readWriteRecordedPath: '/data/Write Root', alias: 'Write Root', aliasId: 'write-root', skillsEnabled: false }),
        ],
      },
      '/work/empty': { roots: [] },
    })
    const remote = remoteDocument({
      '/work/primary': {
        grants: [
          remoteGrantRecord(),
          remoteGrantRecord({ rootId: 'withheld-root', verifiedTarget: { kind: 'object', value: 'obj-42' }, bindingDigest: '0'.repeat(64), grantId: undefined }),
        ],
      },
    })
    const sourceDigest = legacySourceDigest({ local: sha256(local), remote: sha256(remote) })
    const isolation = isolationFor(sourceDigest, true)

    const imported = await importLegacyRegistry(await migrationInput(handle, 'op-import', local, { remote, isolation }))
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.value).toMatchObject({
      stage: 'imported',
      open: false,
      counts: {
        workspaces: 2,
        tombstones: 1,
        members: 3,
        grants: 3,
        remoteGrants: 2,
        withheldRemoteGrants: 1,
        isolated: 0,
        metadataWarnings: 0,
      },
      confirmationPlan: null,
    })
    expect(imported.value.record).toMatchObject({ op: 'op-import', sourceDigest, stage: 'imported' })

    const snapshot = await snapshotOf(handle)
    expect(snapshot.workspaces.map(row => [row.key.primarySpelling, row.legacyChecked])).toEqual([
      ['/work/empty', true],
      ['/work/primary', true],
    ])
    expect(snapshot.aggregates).toHaveLength(3)
    const byId = new Map(snapshot.aggregates.map(aggregate => [aggregate.aggregate.membership.memberId, aggregate] as const))
    const inherit = byId.get('r-inherit' as Id)!
    expect(inherit.aggregate.root.anchor).toEqual({ kind: 'pending-record', canonical: '/data/inherit' })
    expect(inherit.proofKind).toBe('legacy')
    expect(inherit.physical).toBeNull()
    expect(inherit.aggregate.grant).toMatchObject({
      access: 'inherit',
      canonical: '/data/inherit',
      grantEpoch: '1',
      availabilityEpoch: '1',
    })
    expect(inherit.aggregate.grant.incarnation).toMatch(/^legacy-grant-[0-9a-f]{32}$/)
    expect(inherit.aggregate.membership).toMatchObject({
      spelling: '/data/inherit',
      alias: 'Inherit',
      aliasId: 'inherit-root',
      skillsEnabled: true,
      addedAt: '2026-01-01T00:00:00.000Z',
      position: 0,
    })
    expect(byId.get('r-read' as Id)!.aggregate.grant.access).toBe('read-only')
    expect(byId.get('r-read' as Id)!.aggregate.membership).toMatchObject({ aliasId: 'read', skillsEnabled: false })
    expect(byId.get('r-write' as Id)!.aggregate.grant.access).toBe('read-write')
    expect(byId.get('r-write' as Id)!.aggregate.membership).toMatchObject({ spelling: '/data/Write Root', aliasId: 'write-root', skillsEnabled: false })

    expect(snapshot.remoteGrants).toHaveLength(2)
    const registered = snapshot.remoteGrants.find(grant => grant.rootId === 'app')!
    expect(registered).toMatchObject({
      environmentId: 'build-01',
      digest: 'a'.repeat(64),
      incarnation: '11111111-1111-4111-8111-111111111111',
      target: '{"kind":"path","v":1,"value":"/work/app"}',
      actions: LEGACY_REMOTE_ACTIONS,
      state: 'registered',
    })
    const withheld = snapshot.remoteGrants.find(grant => grant.rootId === 'withheld-root')!
    expect(withheld).toMatchObject({ digest: '0'.repeat(64), state: 'withheld' })
    expect(withheld.incarnation).toMatch(/^legacy-remote-[0-9a-f]{32}$/)

    const importedOpen = migrationAllowsOpen(imported.value.record)
    expect(importedOpen.ok).toBe(false)

    // A wrong confirmation does not seal.
    const wrongPlan = confirmationFor(imported.value.record)
    const wrongSeal = await sealMigration(await migrationInput(handle, 'op-import', local, {
      remote,
      isolation,
      confirmation: { ...wrongPlan, evidenceDigest: '0'.repeat(64) as Hash },
    }))
    expect(wrongSeal.ok).toBe(false)
    if (!wrongSeal.ok) expect(wrongSeal.error.code).toBe('confirmation-invalid')
    expect((await rowOf(handle, 'op-import'))?.stage).toBe('imported')

    const confirmation = confirmationFor(imported.value.record)
    const sealed = await sealMigration(await migrationInput(handle, 'op-import', local, { remote, isolation, confirmation }))
    expect(sealed.ok).toBe(true)
    if (!sealed.ok) return
    expect(sealed.value).toMatchObject({ stage: 'sealed', open: true, confirmationPlan: 'plan-migrate-1' })
    const sealedRow = await rowOf(handle, 'op-import')
    expect(sealedRow?.stage).toBe('sealed')
    expect(sealedRow?.evidenceDigest).toBe(imported.value.record.evidenceDigest)
    const cursor = JSON.parse(sealedRow!.cursor!) as { v: number; phase: string; confirmation: { plan: string; tokenDigest: string } }
    expect(cursor).toMatchObject({ v: 1, phase: 'sealed', confirmation: { plan: 'plan-migrate-1' } })
    expect(cursor.confirmation.tokenDigest).toBe(sha256('migration-confirmation-secret'))
    expect(sealedRow!.cursor).not.toContain('migration-confirmation-secret')
    expect(migrationAllowsOpen(sealedRow).ok).toBe(true)
    // Repeating the same call with the same confirmation is idempotent.
    const again = await sealMigration(await migrationInput(handle, 'op-import', local, { remote, isolation, confirmation }))
    expect(again.ok).toBe(true)
    if (again.ok) expect(again.value).toMatchObject({ stage: 'sealed', open: true })
    // A different confirmation cannot replace the consumed one.
    const different = await sealMigration(await migrationInput(handle, 'op-import', local, {
      remote,
      isolation,
      confirmation: confirmationFor(imported.value.record, 'another-token'),
    }))
    expect(different.ok).toBe(false)
    if (!different.ok) expect(different.error.code).toBe('confirmation-used')
    // The sealed rows are unchanged.
    const after = await snapshotOf(handle)
    expect(after.aggregates).toHaveLength(3)
    expect(after.remoteGrants).toHaveLength(2)
  })

  it('returns legacy-conflict for a different source digest, keeps pending unchanged, and continues the same digest', async () => {
    const handle = await openStore('store-migration')
    const first = localDocument({ '/work/primary': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] } })
    const second = localDocument({ '/work/primary': { roots: [rootRecord({ id: 'r2', path: '/data/two', recordedPath: '/data/two' })] } })
    const pending = await importLegacyRegistry(await migrationInput(handle, 'op-conflict', first))
    expect(pending.ok).toBe(false)

    const conflicting = await importLegacyRegistry(await migrationInput(handle, 'op-conflict', second, { isolation: isolationFor(sha256(second)) }))
    expect(conflicting.ok).toBe(false)
    if (!conflicting.ok) expect(conflicting.error.code).toBe('legacy-conflict')
    const still = await rowOf(handle, 'op-conflict')
    expect(still).toMatchObject({ stage: 'pending', sourceDigest: sha256(first), cursor: null })
    expect((await snapshotOf(handle)).aggregates).toEqual([])

    // Same operation and source digest continues with the original mapping.
    const continued = await continueMigration(await migrationInput(handle, 'op-conflict', first, { isolation: isolationFor(sha256(first)) }))
    expect(continued.ok).toBe(true)
    if (continued.ok) expect(continued.value).toMatchObject({ stage: 'imported', open: false })
    expect((await snapshotOf(handle)).aggregates.map(aggregate => aggregate.aggregate.membership.memberId)).toEqual(['r1'])

    // After sealing, a different source is still refused and the row stays sealed.
    const record = (await rowOf(handle, 'op-conflict'))!
    const sealed = await sealMigration(await migrationInput(handle, 'op-conflict', first, {
      isolation: isolationFor(sha256(first)),
      confirmation: confirmationFor(record),
    }))
    expect(sealed.ok).toBe(true)
    const reopened = await importLegacyRegistry(await migrationInput(handle, 'op-conflict', second, { isolation: isolationFor(sha256(second)) }))
    expect(reopened.ok).toBe(false)
    if (!reopened.ok) expect(reopened.error.code).toBe('legacy-conflict')
    expect((await rowOf(handle, 'op-conflict'))?.stage).toBe('sealed')
    expect((await snapshotOf(handle)).aggregates).toHaveLength(1)
  })

  it('refuses to merge a legacy import into a Store that already holds authorization rows', async () => {
    const handle = await openStore('store-migration')
    const key = keyOf(handle, '/work/existing')
    const seeded = await handle.store.mutate(handle.lease, handle.gen, (tx) => {
      tx.ensureWorkspace(key)
      tx.setLegacyChecked(key, true)
      tx.putRoot({ root: { ref: 'existing-root' as Id, anchor: { kind: 'pending-record', canonical: '/data/existing' } }, proofKind: 'legacy', physical: null })
      tx.putMembership({ key, memberId: 'existing-member' as Id, rootRef: 'existing-root' as Id, spelling: '/data/existing', addedAt: '2026-01-01T00:00:00.000Z', position: 0, skillsEnabled: false })
      tx.putGrant({
        key,
        memberId: 'existing-member' as Id,
        rootRef: 'existing-root' as Id,
        access: 'read-only',
        canonical: '/data/existing',
        anchor: { kind: 'pending-record', canonical: '/data/existing' },
        grantEpoch: '1' as U64,
        availabilityEpoch: '1' as U64,
        incarnation: 'existing-incarnation' as Id,
      })
      return ok(null)
    }, budget())
    expect(seeded.ok).toBe(true)

    const raw = localDocument({ '/work/primary': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] } })
    const result = await importLegacyRegistry(await migrationInput(handle, 'op-merge', raw, { isolation: isolationFor(sha256(raw)) }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('migration-conflict')
    const row = await rowOf(handle, 'op-merge')
    expect(row?.stage).toBe('conflict')
    const snapshot = await snapshotOf(handle)
    expect(snapshot.aggregates).toHaveLength(1)
    expect(snapshot.aggregates[0]!.aggregate.membership.spelling).toBe('/data/existing')
    expect(snapshot.workspaces.map(ws => ws.key.primarySpelling)).toEqual(['/work/existing'])
  })

  it('isolates corrupted entries without importing a valid sibling', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/work/primary': {
        roots: [
          rootRecord({ id: 'good', path: '/data/good', recordedPath: '/data/good' }),
          rootRecord({ id: 'ambiguous', path: '/data/ambiguous', recordedPath: '/data/ambiguous', readOnlyRecordedPath: '/data/ambiguous' }),
        ],
      },
    })
    const result = await importLegacyRegistry(await migrationInput(handle, 'op-corrupt', raw, { isolation: isolationFor(sha256(raw)) }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('invalid-legacy-record')
    expect(result.error.missing).toEqual(['ambiguous-grant'])
    const row = await rowOf(handle, 'op-corrupt')
    expect(row).toMatchObject({ stage: 'conflict', sourceDigest: sha256(raw) })
    const parsedCursor = JSON.parse(row!.cursor!) as { phase: string; code: string; isolated: number }
    expect(parsedCursor).toMatchObject({ phase: 'conflict', code: 'invalid-legacy-record', isolated: 1 })
    const snapshot = await snapshotOf(handle)
    expect(snapshot.aggregates).toEqual([])
    expect(snapshot.workspaces).toEqual([])
    const open = migrationAllowsOpen(row)
    expect(open.ok).toBe(false)
    if (!open.ok) expect(open.error.code).toBe('invalid-legacy-record')
  })

  it('rolls back the import transaction and records conflict when storage rejects a legacy row', async () => {
    const handle = await openStore('store-migration')
    const overlongId = 'x'.repeat(300)
    const raw = localDocument({
      '/work/primary': {
        roots: [
          rootRecord({ id: 'good', path: '/data/good', recordedPath: '/data/good' }),
          rootRecord({ id: overlongId, path: '/data/long-id', recordedPath: '/data/long-id' }),
        ],
      },
    })
    const decoded = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(true)
    const result = await importLegacyRegistry(await migrationInput(handle, 'op-rollback', raw, { isolation: isolationFor(sha256(raw)) }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.code).toBe('migration-conflict')
    expect(result.error.message).toContain('rejected')
    const row = await rowOf(handle, 'op-rollback')
    expect(row?.stage).toBe('conflict')
    // Nothing from the transaction survived: not even the valid sibling or its root row.
    const snapshot = await snapshotOf(handle)
    expect(snapshot.aggregates).toEqual([])
    expect(snapshot.workspaces).toEqual([])
    expect(snapshot.remoteGrants).toEqual([])
  })

  it('copies canonical-key records once to the claimed spelling and keeps the old key as an empty tombstone', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/real/workspace': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
    })
    const claims = [{ primarySpelling: '/link/workspace', legacyKey: '/real/workspace' }]
    const sourceDigest = sha256(raw)
    const imported = await importLegacyRegistry(await migrationInput(handle, 'op-copy', raw, {
      claims,
      isolation: isolationFor(sourceDigest),
    }))
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    const snapshot = await snapshotOf(handle)
    expect(snapshot.workspaces.map(row => [row.key.primarySpelling, row.legacyChecked])).toEqual([
      ['/link/workspace', true],
      ['/real/workspace', true],
    ])
    expect(snapshot.aggregates).toHaveLength(1)
    expect(snapshot.aggregates[0]!.aggregate.membership.key.primarySpelling).toBe('/link/workspace')
    expect(snapshot.aggregates[0]!.aggregate.membership.spelling).toBe('/data/one')

    const record = (await rowOf(handle, 'op-copy'))!
    const sealed = await sealMigration(await migrationInput(handle, 'op-copy', raw, {
      claims,
      isolation: isolationFor(sourceDigest),
      confirmation: confirmationFor(record),
    }))
    expect(sealed.ok).toBe(true)

    // The old canonical document cannot be imported a second time: the one-time copy is closed.
    const replay = await importLegacyRegistry(await migrationInput(handle, 'op-copy-again', raw, {
      claims,
      isolation: isolationFor(sourceDigest),
    }))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('migration-conflict')
    const after = await snapshotOf(handle)
    expect(after.aggregates).toHaveLength(1)
    expect(after.workspaces.map(row => row.key.primarySpelling)).toEqual(['/link/workspace', '/real/workspace'])
  })

  it('rejects a canonical copy that would merge into a spelling that already holds records', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/real/workspace': { roots: [rootRecord({ id: 'r-real', path: '/data/real', recordedPath: '/data/real' })] },
      '/link/workspace': { roots: [rootRecord({ id: 'r-link', path: '/data/link', recordedPath: '/data/link' })] },
    })
    const result = await importLegacyRegistry(await migrationInput(handle, 'op-merge-canonical', raw, {
      claims: [{ primarySpelling: '/link/workspace', legacyKey: '/real/workspace' }],
      isolation: isolationFor(sha256(raw)),
    }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('legacy-conflict')
    expect((await rowOf(handle, 'op-merge-canonical'))?.stage).toBe('conflict')
    expect((await snapshotOf(handle)).aggregates).toEqual([])
  })

  it('resumes an interrupted migration after reopening the Store and converges to one sealed copy', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/work/primary': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
    })
    const sourceDigest = sha256(raw)
    const pending = await importLegacyRegistry(await migrationInput(handle, 'op-resume', raw))
    expect(pending.ok).toBe(false)

    // Reopen before the import: the pending row and digest survive.
    await closeHandle(handle)
    const reopened = await openStore('store-migration', { directory: handle.directory, identityDirectory: handle.identityDirectory })
    expect((await rowOf(reopened, 'op-resume'))?.stage).toBe('pending')

    const imported = await continueMigration(await migrationInput(reopened, 'op-resume', raw, { isolation: isolationFor(sourceDigest) }))
    expect(imported.ok).toBe(true)
    if (imported.ok) expect(imported.value).toMatchObject({ stage: 'imported', open: false })

    // Reopen between import and seal: no duplicate rows and the confirmation still seals.
    await closeHandle(reopened)
    const reopenedAgain = await openStore('store-migration', { directory: handle.directory, identityDirectory: handle.identityDirectory })
    const beforeSeal = await snapshotOf(reopenedAgain)
    expect(beforeSeal.aggregates).toHaveLength(1)
    const record = (await rowOf(reopenedAgain, 'op-resume'))!
    const confirmation = confirmationFor(record, 'resume-confirmation-secret')
    const sealed = await sealMigration(await migrationInput(reopenedAgain, 'op-resume', raw, {
      isolation: isolationFor(sourceDigest),
      confirmation,
    }))
    expect(sealed.ok).toBe(true)
    if (sealed.ok) expect(sealed.value).toMatchObject({ stage: 'sealed', open: true })
    const after = await snapshotOf(reopenedAgain)
    expect(after.aggregates).toHaveLength(1)
    expect(after.aggregates[0]!.aggregate.membership.memberId).toBe('r1')
    expect((await rowOf(reopenedAgain, 'op-resume'))?.stage).toBe('sealed')
  })

  it('never resurrects a removed grant from an old legacy copy', async () => {
    const handle = await openStore('store-migration')
    const raw = localDocument({
      '/work/primary': {
        roots: [
          rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' }),
          rootRecord({ id: 'r2', path: '/data/two', recordedPath: '/data/two' }),
        ],
      },
    })
    const sourceDigest = sha256(raw)
    const imported = await importLegacyRegistry(await migrationInput(handle, 'op-revoke', raw, { isolation: isolationFor(sourceDigest) }))
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    const sealed = await sealMigration(await migrationInput(handle, 'op-revoke', raw, {
      isolation: isolationFor(sourceDigest),
      confirmation: confirmationFor(imported.value.record),
    }))
    expect(sealed.ok).toBe(true)

    const key = keyOf(handle, '/work/primary')
    const removed = await handle.store.mutate(handle.lease, handle.gen, (tx) => {
      tx.removeMember(key, 'r1' as Id)
      return ok(null)
    }, budget())
    expect(removed.ok).toBe(true)
    expect((await snapshotOf(handle)).aggregates.map(aggregate => aggregate.aggregate.membership.memberId)).toEqual(['r2'])

    // An old copy of the legacy document still lists r1. Importing it again must not restore r1.
    const replay = await importLegacyRegistry(await migrationInput(handle, 'op-revoke-replay', raw, { isolation: isolationFor(sourceDigest) }))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('migration-conflict')
    const afterReplay = await snapshotOf(handle)
    expect(afterReplay.aggregates.map(aggregate => aggregate.aggregate.membership.memberId)).toEqual(['r2'])
    expect(afterReplay.workspaces).toHaveLength(1)
    expect(afterReplay.workspaces[0]!.legacyChecked).toBe(true)

    // Removing the last grant leaves the legacy-checked workspace marker; the old copy still cannot revive it.
    const removedLast = await handle.store.mutate(handle.lease, handle.gen, (tx) => {
      tx.removeMember(key, 'r2' as Id)
      return ok(null)
    }, budget())
    expect(removedLast.ok).toBe(true)
    const replayEmpty = await importLegacyRegistry(await migrationInput(handle, 'op-revoke-replay-2', raw, { isolation: isolationFor(sourceDigest) }))
    expect(replayEmpty.ok).toBe(false)
    if (!replayEmpty.ok) expect(replayEmpty.error.code).toBe('migration-conflict')
    const emptySnapshot = await snapshotOf(handle)
    expect(emptySnapshot.migrations.map(row => [row.op, row.stage])).toEqual([['op-revoke', 'sealed']])
    expect(emptySnapshot.aggregates).toEqual([])
    expect(emptySnapshot.workspaces.map(row => [row.key.primarySpelling, row.legacyChecked])).toEqual([['/work/primary', true]])
  })
})

describe('high-water rollback detection on real identity.sqlite', () => {
  it('verifies continuity across the decimal revision boundary', async () => {
    const handle = await openStore('decimal-hw')
    const verify = () => verifyHighWater({ store: handle.store, lease: handle.lease })
    expect((await verify()).ok).toBe(true)
    for (let i = 1; i <= 10; i++) {
      const { plan, proof } = seedPlan(String(i), sha256(String(i)))
      expect(handle.store.commit(handle.lease, handle.gen, `request-${i}` as Id, plan, proof).ok).toBe(true)
      if (i === 9) expect(await verify()).toMatchObject({ value: { mark: { rev: '9' } } })
    }
    expect(await verify()).toMatchObject({ value: { verdict: { status: 'catch-up', verifiedRevisions: ['10'] } } })
    expect(await verify()).toMatchObject({ value: { verdict: { status: 'match' } } })
  })

  it('initializes, matches and catches up the high-water mark only after real receipts are verified', async () => {
    const handle = await openStore('store-hw')
    expect(EMPTY_RECEIPT_DIGEST).toBe(SQLITE_EMPTY_RECEIPT_DIGEST)
    const first = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.value.verdict).toEqual({
      status: 'initialize',
      mark: { store: 'store-hw', gen: handle.gen, rev: '0', receiptDigest: SQLITE_EMPTY_RECEIPT_DIGEST },
    })
    expect(first.value.advanced).toBe(true)
    expect(first.value.quarantined).toBe(false)
    const stored = handle.store.identity.highWater(handle.store.store)
    expect(stored.ok).toBe(true)
    if (stored.ok) expect(stored.value).toEqual(first.value.mark)

    const second = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.value).toMatchObject({ advanced: false, verdict: { status: 'match' } })

    const digest1 = sha256('plan-one')
    const digest2 = sha256('plan-two')
    const one = seedPlan('one', digest1)
    const two = seedPlan('two', digest2)
    const committedOne = handle.store.commit(handle.lease, handle.gen, 'request-1' as Id, one.plan, one.proof)
    expect(committedOne.ok).toBe(true)
    const committedTwo = handle.store.commit(handle.lease, handle.gen, 'request-2' as Id, two.plan, two.proof)
    expect(committedTwo.ok).toBe(true)
    if (committedTwo.ok) expect(committedTwo.value.rev).toBe('2')

    const catchUp = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(catchUp.ok).toBe(true)
    if (!catchUp.ok) return
    expect(catchUp.value.verdict).toMatchObject({ status: 'catch-up', from: { rev: '0' }, verifiedRevisions: ['1', '2'] })
    expect(catchUp.value.mark).toEqual({ store: 'store-hw', gen: handle.gen, rev: '2', receiptDigest: digest2 })
    expect(catchUp.value.advanced).toBe(true)
    const mark = handle.store.identity.highWater(handle.store.store)
    if (mark.ok) expect(mark.value).toEqual(catchUp.value.mark)

    const matched = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(matched.ok).toBe(true)
    if (matched.ok) expect(matched.value.verdict.status).toBe('match')
  })

  it('quarantines a Store that has commits but no high-water record', async () => {
    const handle = await openStore('store-hw')
    const one = seedPlan('one', sha256('plan-one'))
    const committed = handle.store.commit(handle.lease, handle.gen, 'request-1' as Id, one.plan, one.proof)
    expect(committed.ok).toBe(true)
    const result = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('high-water-missing')
    expect(handle.store.quarantined).toBe(true)
    await closeHandle(handle)
    const reopened = await openSqliteStore({
      store: 'store-hw' as StoreId,
      directory: handle.directory,
      identityDirectory: handle.identityDirectory,
      resolveProof: () => undefined,
    })
    expect(reopened.ok).toBe(true)
    if (!reopened.ok) return
    handles.push({ store: reopened.value, lease: new TestLease('store-hw' as StoreId), directory: handle.directory, identityDirectory: handle.identityDirectory, gen: '0' as U64 })
    const recoverLease = new TestLease('store-hw' as StoreId)
    const recovered = await reopened.value.recover(recoverLease, budget())
    expect(recovered.ok).toBe(false)
    if (!recovered.ok) expect(recovered.error.code).toBe('store-quarantined')
  })

  it('rejects a one-term rollback before recovery can advance the generation', async () => {
    const handle = await openStore('term-rollback')
    expect(handle.store.identity.advanceHighWater({
      store: handle.store.store, rev: '0' as U64, gen: String(BigInt(handle.gen) + 1n) as U64,
      receiptDigest: EMPTY_RECEIPT_DIGEST,
    }).ok).toBe(true)
    const result = await handle.store.recover(new TestLease(handle.store.store), budget())
    expect(result).toMatchObject({ error: { code: 'high-water-ahead' } })
    expect(handle.store.quarantined).toBe(true)
  })

  it('quarantines a high-water mark ahead of the Store', async () => {
    const handle = await openStore('store-hw')
    const initialized = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(initialized.ok).toBe(true)
    const advanced = handle.store.identity.advanceHighWater({
      store: handle.store.store,
      gen: '5' as U64,
      rev: '4' as U64,
      receiptDigest: 'a'.repeat(64) as Hash,
    })
    expect(advanced.ok).toBe(true)
    const result = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('high-water-ahead')
    expect(handle.store.quarantined).toBe(true)
    const snapshot = handle.store.snapshot(handle.lease)
    expect(snapshot.ok).toBe(false)
  })

  it('quarantines a same-revision receipt digest conflict against a restored registry database', async () => {
    // Store A in identity A records commit digest D1 and high-water (rev 1, D1).
    const identityA = join(base, 'identity-a')
    const storeA = await openStore('store-hw', { directory: join(base, 'stores-a', 'store-hw'), identityDirectory: identityA })
    const initialized = await verifyHighWater({ store: storeA.store, lease: storeA.lease })
    expect(initialized.ok).toBe(true)
    const digest1 = sha256('history-one')
    const plan1 = seedPlan('one', digest1)
    expect(storeA.store.commit(storeA.lease, storeA.gen, 'request-1' as Id, plan1.plan, plan1.proof).ok).toBe(true)
    const verifiedA = await verifyHighWater({ store: storeA.store, lease: storeA.lease })
    expect(verifiedA.ok).toBe(true)
    if (verifiedA.ok) expect(verifiedA.value.mark).toMatchObject({ rev: '1', receiptDigest: digest1 })
    await closeHandle(storeA)

    // Alternative history with the same StoreId and revision 1 but a different receipt digest D2.
    const identityB = join(base, 'identity-b')
    const storeB = await openStore('store-hw', { directory: join(base, 'stores-b', 'store-hw'), identityDirectory: identityB })
    // Initialize B's high-water at revision 0 before committing its alternative history.
    expect((await verifyHighWater({ store: storeB.store, lease: storeB.lease })).ok).toBe(true)
    const digest2 = sha256('history-two')
    const plan2 = seedPlan('two', digest2)
    expect(storeB.store.commit(storeB.lease, storeB.gen, 'request-1' as Id, plan2.plan, plan2.proof).ok).toBe(true)
    const verifiedB = await verifyHighWater({ store: storeB.store, lease: storeB.lease })
    expect(verifiedB.ok).toBe(true)
    await closeHandle(storeB)

    // Replace A's registry group with the alternative history; identity A still holds (rev 1, D1).
    for (const name of readdirSync(storeA.directory)) {
      if (name.startsWith('registry.sqlite-')) rmSync(join(storeA.directory, name), { force: true })
    }
    for (const name of readdirSync(storeB.directory)) {
      if (name.startsWith('registry.sqlite')) writeFileSync(join(storeA.directory, name), readFileSync(join(storeB.directory, name)))
    }
    const restored = await openStore('store-hw', { directory: storeA.directory, identityDirectory: identityA })
    const conflict = await verifyHighWater({ store: restored.store, lease: restored.lease })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('high-water-digest-conflict')
    expect(restored.store.quarantined).toBe(true)
  })

  it('refuses to initialize an empty Store under an existing high-water StoreId', async () => {
    const handle = await openStore('store-hw')
    const initialized = await verifyHighWater({ store: handle.store, lease: handle.lease })
    expect(initialized.ok).toBe(true)
    await closeHandle(handle)
    for (const name of readdirSync(handle.directory)) {
      if (name.startsWith('registry.sqlite')) rmSync(join(handle.directory, name), { force: true })
    }
    const reopened = await openSqliteStore({
      store: 'store-hw' as StoreId,
      directory: handle.directory,
      identityDirectory: handle.identityDirectory,
      resolveProof: () => undefined,
    })
    expect(reopened.ok).toBe(false)
    if (!reopened.ok) expect(reopened.error.code).toBe('store-missing')
    expect(existsSync(join(handle.directory, 'registry.sqlite'))).toBe(false)
  })

  it('evaluates four-dimension rollback compatibility from the live Store vector', async () => {
    const handle = await openStore('store-hw')
    const meta = handle.store.info(handle.lease)
    expect(meta.ok).toBe(true)
    const diagnostics = handle.store.diagnostics()
    expect(diagnostics.ok).toBe(true)
    if (!meta.ok || !diagnostics.ok) return
    const current: StoreCompatibilityVector = {
      storageSchema: {
        applicationId: diagnostics.value.applicationId!,
        userVersion: diagnostics.value.userVersion!,
        ddlDigest: diagnostics.value.ddlFingerprint,
      },
      authorizationSemantics: meta.value.semantics,
      authorityProtocol: meta.value.protocol,
      activationContract: meta.value.activation,
    }
    expect(current.storageSchema.applicationId).toBe(SQLITE_REGISTRY_APPLICATION_ID)
    expect(current.storageSchema.userVersion).toBe(SQLITE_SCHEMA_VERSION)
    expect(current.storageSchema.ddlDigest).toBe(SQLITE_REGISTRY_DDL_FINGERPRINT)
    expect(current.authorizationSemantics).toBe(String(SQLITE_SEMANTICS_VERSION))
    expect(current.authorityProtocol).toBe(String(SQLITE_PROTOCOL_VERSION))
    expect(current.activationContract).toBe(String(SQLITE_ACTIVATION_VERSION))

    const exact: RollbackCandidate = {
      installation: 'exact-candidate',
      storageSchema: {
        applicationId: SQLITE_REGISTRY_APPLICATION_ID,
        nativeUserVersion: SQLITE_SCHEMA_VERSION,
        readableUserVersions: [SQLITE_SCHEMA_VERSION],
        writableUserVersions: [SQLITE_SCHEMA_VERSION],
        acceptedDdlDigests: [SQLITE_REGISTRY_DDL_FINGERPRINT],
      },
      authorizationSemantics: {
        supported: [String(SQLITE_SEMANTICS_VERSION) as U64],
        knownCompatible: [],
        rejected: [],
        preservesThreeStateGrants: true,
        preservesNegativeGrants: true,
        preservesRevocations: true,
      },
      authorityProtocol: {
        supported: [String(SQLITE_PROTOCOL_VERSION) as U64],
        knownCompatible: [],
        rejected: [],
        enforcesGenerationFencing: true,
      },
      activationContract: {
        supported: [String(SQLITE_ACTIVATION_VERSION) as U64],
        knownCompatible: [],
        rejected: [],
        preservesExplicitMode: true,
      },
    }
    const compatible = evaluateRollbackCompatibility({ current, candidate: exact })
    expect(compatible).toMatchObject({ compatible: true, code: 'rollback-compatible', deniedBy: [] })

    const olderProtocol = evaluateRollbackCompatibility({
      current,
      candidate: {
        ...exact,
        authorityProtocol: {
          supported: ['1' as U64],
          knownCompatible: [],
          rejected: [],
          enforcesGenerationFencing: true,
        },
      },
    })
    expect(olderProtocol).toMatchObject({ compatible: false, code: 'rollback-unknown', deniedBy: ['authorityProtocol'] })

    const withoutRevocations = evaluateRollbackCompatibility({
      current,
      candidate: {
        ...exact,
        authorizationSemantics: { ...exact.authorizationSemantics, preservesRevocations: false },
      },
    })
    expect(withoutRevocations).toMatchObject({ compatible: false, code: 'rollback-incompatible', deniedBy: ['authorizationSemantics'] })
  })
})

describe('anti-migration export on real SQLite', () => {
  async function migratedStore(proofs?: LocalReferenceTable<PlanExecution>) {
    const handle = await openStore('store-export', proofs ? { resolveProof: proof => proofs.resolve(proof) } : {})
    const local = localDocument({
      '/work/primary': {
        roots: [
          rootRecord({ id: 'r1', path: '/data/inherit', recordedPath: '/data/inherit', alias: 'Inherit', aliasId: 'inherit-root', skillsEnabled: true }),
          rootRecord({ id: 'r2', path: '/data/read', readOnlyRecordedPath: '/data/read' }),
          rootRecord({ id: 'r3', path: '/data/write', readWriteRecordedPath: '/data/write' }),
        ],
      },
      '/work/empty': { roots: [] },
    })
    const sourceDigest = sha256(local)
    const imported = await importLegacyRegistry(await migrationInput(handle, 'op-export-migrate', local, { isolation: isolationFor(sourceDigest) }))
    if (!imported.ok) throw new Error(`import failed: ${imported.error.code}: ${imported.error.message}`)
    const sealed = await sealMigration(await migrationInput(handle, 'op-export-migrate', local, {
      isolation: isolationFor(sourceDigest),
      confirmation: confirmationFor(imported.value.record),
    }))
    if (!sealed.ok) throw new Error(`seal failed: ${sealed.error.code}: ${sealed.error.message}`)
    const migration = (await rowOf(handle, 'op-export-migrate'))!
    const meta = handle.store.info(handle.lease)
    if (!meta.ok) throw new Error(meta.error.message)
    return { handle, migration, meta: meta.value, local, sourceDigest }
  }

  function exportConfirmation(over: Record<string, unknown> = {}) {
    return {
      plan: 'plan-rollback-1' as Id,
      token: 'rollback-export-secret',
      op: 'op-export' as Id,
      store: 'store-export' as StoreId,
      sourceRev: '0' as U64,
      destination: 'store-legacy-dest' as StoreId,
      ...over,
    }
  }

  it('commits a separate rollback approval and recovers its decision and receipt after reopen', async () => {
    const proofs = new LocalReferenceTable<PlanExecution>()
    const approvals = new LocalReferenceTable<ConfirmationBinding>()
    const { handle, migration, meta } = await migratedStore(proofs)
    const { store, lease } = handle
    const actor = 'operator' as Id
    const request = 'rollback-request' as Id
    const profile = { id: 'export-profile' as Id, anchor: sha256('export-anchor'), bindingEpoch: meta.bindingEpoch,
      store: store.store, run: 'offline-manager' as Id }
    expect(store.identity.bind({ profile: profile.id, locator: profile.anchor, anchor: profile.anchor,
      store: profile.store, epoch: profile.bindingEpoch, phase: 'active', operation: null, sourceStore: null }).ok).toBe(true)
    const context = {
      actor, profile, target: 'isolated-export' as Opaque, key: keyOf(handle, '/work/primary'),
      origin: { hostRun: profile.run, session: 'session' as Id, epoch: 'session-epoch' as Id },
      version: { hostRun: profile.run, gen: meta.gen, rev: meta.rev, registration: '0' as U64, incarnations: [],
        composition: sha256('offline'), compositionEpoch: '1' as U64, capabilityEpoch: '1' as U64 },
    }
    const confirmation = exportConfirmation({ sourceRev: meta.rev })
    const input = { store, lease, migration, request, budget: budget(), platform: PLATFORM,
      op: confirmation.op, destination: confirmation.destination, confirmation }
    function take<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }
    for (const [source, code] of [
      [{ ...input, budget: { ...input.budget, signal: AbortSignal.abort() } }, 'cancelled'],
      [{ ...input, op: '' as Id }, 'invalid-migration-operation'],
      [{ ...input, request: '' as Id }, 'invalid-rollback-request'],
      [{ ...input, destination: '' as StoreId }, 'invalid-rollback-destination'],
      [{ ...input, confirmation: { ...confirmation, plan: '' as Id } }, 'confirmation-required'],
    ] as const) expect(await exportForRollback(source)).toMatchObject({ error: { code } })
    expect(take(store.receipt(lease, actor, request))).toBeNull()
    const preview = take(await exportForRollback(input))
    const draft = take(rollbackDraft(input, context, preview))
    const submit = (source = input) => commitRollbackExport(source, context, approvals, proofs, 'export-receipt' as Id)
    expect(await submit()).toMatchObject({ error: { code: 'capability-invalid' } })
    const approval = take(createConfirmationBinding({ ...draft, profile, generation: meta.gen, operation: 'migrate',
      nonce: 'export-nonce' as Id, target: context.target, expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    input.confirmation.token = approvals.bind(approval)
    expect((await submit({ ...input, request: 'changed' as Id })).ok).toBe(false)
    expect(take(store.receipt(lease, actor, request))).toBeNull()
    const committed = take(await submit())
    expect(committed.payload.payloadDigest).toBe(preview.payloadDigest)
    expect(approvals.size).toBe(0)
    expect(proofs.size).toBe(0)
    expect((await submit()).ok).toBe(false)
    await closeHandle(handle)
    const reopened = await openStore(profile.store)
    expect(take(reopened.store.receipt(reopened.lease, actor, request))).toEqual(committed.receipt)
    expect(take(await reopened.store.mutate(reopened.lease, reopened.gen,
      tx => ok(tx.readExportDecision(input.op)), budget()))).toEqual(committed.payload.decision)
    expect(take(await verifyHighWater(reopened)).quarantined).toBe(false)
  })

  it('exports the latest legacy-lossless subset only with explicit confirmation and preserves tombstones', async () => {
    const { handle, migration, meta } = await migratedStore()
    const baseInput = {
      op: 'op-export' as Id,
      request: 'request-export-1' as Id,
      destination: 'store-legacy-dest' as StoreId,
      store: handle.store,
      lease: handle.lease,
      budget: budget(),
      platform: PLATFORM,
      migration,
    }
    const wrongRev = await exportForRollback({ ...baseInput, confirmation: exportConfirmation({ sourceRev: '9' as U64 }) })
    expect(wrongRev.ok).toBe(false)
    if (!wrongRev.ok) expect(wrongRev.error.code).toBe('confirmation-invalid')

    const exported = await exportForRollback({ ...baseInput, confirmation: exportConfirmation({ sourceRev: meta.rev }) })
    expect(exported.ok).toBe(true)
    if (!exported.ok) return
    const value = exported.value
    expect(value.decision).toMatchObject({
      op: 'op-export',
      dest: 'store-legacy-dest',
      sourceRev: meta.rev,
      request: 'request-export-1',
    })
    expect(value.decision.payloadDigest).toBe(sha256(canonicalJson({ v: 1, local: value.local, remote: value.remote })))
    expect(value.selection).not.toContain('rollback-export-secret')
    expect(value.selection).toContain(sha256('rollback-export-secret'))
    expect(value).toMatchObject({ rootsExported: 3, workspacesExported: 2, tombstonesExported: 1 })

    // The exported legacy local document re-decodes into the same stored grants and tombstone.
    const decodedLocal = decodeLegacyLocalRegistry({ raw: value.local, platform: PLATFORM })
    expect(decodedLocal.ok).toBe(true)
    if (decodedLocal.ok) {
      expect(decodedLocal.value.workspaces.map(workspace => [workspace.primarySpelling, workspace.tombstone, workspace.entries.length])).toEqual([
        ['/work/empty', true, 0],
        ['/work/primary', false, 3],
      ])
      const entries = decodedLocal.value.workspaces[1]!.entries
      expect(entries.map(entry => [entry.id, entry.path, entry.access, entry.recordedPath, entry.alias ?? null, entry.aliasId ?? null, entry.skillsEnabled])).toEqual([
        ['r1', '/data/inherit', 'inherit', '/data/inherit', 'Inherit', 'inherit-root', true],
        ['r2', '/data/read', 'read-only', '/data/read', null, 'read', false],
        ['r3', '/data/write', 'read-write', '/data/write', null, 'write', true],
      ])
    }
    const decodedRemote = decodeLegacyRemoteRegistry({ raw: value.remote, platform: PLATFORM })
    expect(decodedRemote.ok).toBe(true)
    if (decodedRemote.ok) expect(decodedRemote.value.workspaces).toEqual([])
  })

  it('refuses anti-migration when migration state or deny semantics cannot be represented', async () => {
    const handle = await openStore('store-export')
    // An unsealed migration refuses export before any confirmation is honoured.
    const local = localDocument({ '/work/primary': { roots: [rootRecord({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] } })
    const imported = await importLegacyRegistry(await migrationInput(handle, 'op-unsealed', local, { isolation: isolationFor(sha256(local)) }))
    expect(imported.ok).toBe(true)
    if (imported.ok) {
      const unsealed = await exportForRollback({
        op: 'op-export-unsealed' as Id,
        request: 'request-export-2' as Id,
        destination: 'store-legacy-dest' as StoreId,
        store: handle.store,
        lease: handle.lease,
        budget: budget(),
        platform: PLATFORM,
        migration: imported.value.record,
        confirmation: exportConfirmation({ op: 'op-export-unsealed' as Id, sourceRev: '0' as U64 }),
      })
      expect(unsealed.ok).toBe(false)
      if (!unsealed.ok) expect(unsealed.error.code).toBe('legacy-export-unsealed')
    }

    // A sealed migration with remote registrations cannot be exported losslessly.
    const handleRemote = await openStore('store-export-remote')
    const remote = remoteDocument({ '/work/primary': { grants: [remoteGrantRecord()] } })
    const sourceDigest = legacySourceDigest({ local: sha256(local), remote: sha256(remote) })
    const importedRemote = await importLegacyRegistry(await migrationInput(handleRemote, 'op-remote', local, {
      remote,
      isolation: isolationFor(sourceDigest, true),
    }))
    expect(importedRemote.ok).toBe(true)
    if (importedRemote.ok) {
      const sealedRemote = await sealMigration(await migrationInput(handleRemote, 'op-remote', local, {
        remote,
        isolation: isolationFor(sourceDigest, true),
        confirmation: confirmationFor(importedRemote.value.record),
      }))
      expect(sealedRemote.ok).toBe(true)
      if (sealedRemote.ok) {
        const refused = await exportForRollback({
          op: 'op-export-remote' as Id,
          request: 'request-export-remote' as Id,
          destination: 'store-legacy-dest' as StoreId,
          store: handleRemote.store,
          lease: handleRemote.lease,
          budget: budget(),
          platform: PLATFORM,
          migration: sealedRemote.value.record,
          confirmation: exportConfirmation({ op: 'op-export-remote' as Id, store: 'store-export-remote' as StoreId, sourceRev: '0' as U64 }),
        })
        expect(refused.ok).toBe(false)
        if (!refused.ok) expect(refused.error.code).toBe('legacy-export-remote-unsupported')
      }
    }

    // A verified physical anchor cannot be expressed in legacy JSON: export refuses rather than downgrading it.
    const handleVerified = await openStore('store-export-verified')
    const key = keyOf(handleVerified, '/work/verified')
    const physical = physicalAnchor('/data/verified')
    const rootAnchor = { kind: 'verified' as const, canonical: physical.canonical, volume: physical.volume, object: physical.object, reuse: physical.reuse }
    const seeded = await handleVerified.store.mutate(handleVerified.lease, handleVerified.gen, (tx: RegistryTransaction) => {
      tx.ensureWorkspace(key)
      tx.setLegacyChecked(key, true)
      tx.putRoot({ root: { ref: 'verified-root' as Id, anchor: rootAnchor }, proofKind: 'apfs-fileid', physical })
      tx.putMembership({ key, memberId: 'verified-member' as Id, rootRef: 'verified-root' as Id, spelling: '/data/verified', addedAt: '2026-01-01T00:00:00.000Z', position: 0, skillsEnabled: false })
      tx.putGrant({
        key,
        memberId: 'verified-member' as Id,
        rootRef: 'verified-root' as Id,
        access: 'read-only',
        canonical: '/data/verified',
        anchor: rootAnchor,
        grantEpoch: '1' as U64,
        availabilityEpoch: '1' as U64,
        incarnation: 'verified-incarnation' as Id,
      })
      return ok(null)
    }, budget())
    expect(seeded.ok).toBe(true)
    const refusedVerified = await exportForRollback({
      op: 'op-export-verified' as Id,
      request: 'request-export-verified' as Id,
      destination: 'store-legacy-dest' as StoreId,
      store: handleVerified.store,
      lease: handleVerified.lease,
      budget: budget(),
      platform: PLATFORM,
      migration: null,
      confirmation: exportConfirmation({ op: 'op-export-verified' as Id, store: 'store-export-verified' as StoreId, sourceRev: '0' as U64 }),
    })
    expect(refusedVerified.ok).toBe(false)
    if (!refusedVerified.ok) expect(refusedVerified.error.code).toBe('legacy-export-verified-anchor')
  })
})
