#!/usr/bin/env node
/**
 * Stage 5C.2 transaction / migration crash lane.
 *
 * Uses the Core's deterministic pause hooks to kill a real child exactly:
 *   - after the SQLite COMMIT and before the committed notification;
 *   - during a legacy-v1 migration, after the pending marker is durable.
 * The parent then reopens the same Profile and proves the committed revision is
 * durable, the pending migration fails admission closed, retrying completes it,
 * and a different source is refused as a conflict.
 */
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const packageRoot = resolve(option('package') ?? '')
const outDir = resolve(option('out') ?? '')
if (!packageRoot || !existsSync(packageRoot)) throw new Error('--package must point at the staged package')
if (!outDir) throw new Error('--out is required')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-tx-')))
chmodSync(home, 0o700)
process.env.DSH_HOME = home
for (const directory of ['profiles', 'identity', 'host']) mkdirSync(join(home, directory), { recursive: true, mode: 0o700 })
const { core } = await import('file://' + join(packageRoot, 'lib', 'stage5c2', 'core-api.js'))
core.index.ensureIdentityIndex(home).close()
const profileDir = join(home, 'profiles', 'p')
mkdirSync(profileDir, { recursive: true, mode: 0o700 })
const ctx = core.context.createHostContext({ home, profileName: 'p' })
core.identity.initializeProfile(ctx)
await core.authority.provisionAuthority(ctx)
const view = core.identity.openProfile(ctx)
const root = join(home, 'root'); mkdirSync(root, { recursive: true, mode: 0o700 })
const ro = join(home, 'legacy-ro'); const rw = join(home, 'legacy-rw'); const inherit = join(home, 'legacy-inherit')
for (const path of [ro, rw, inherit]) mkdirSync(path, { recursive: true, mode: 0o700 })
const legacyPath = join(home, 'multi_root_workspace.json')
writeFileSync(legacyPath, JSON.stringify({ tables: { roots: { [root]: { roots: [
  { id: 'ro', readOnlyRecordedPath: ro },
  { id: 'rw', readWriteRecordedPath: rw },
  { id: 'inherit', recordedPath: inherit },
] } } } }))

const childPath = join(HERE, 'transaction-child.mjs')
const runChild = async (mode, pausePoint, extraEnv) => {
  const hooks = join(outDir, 'hooks-' + mode)
  const child = spawn(process.execPath, [childPath, packageRoot, home, mode], {
    env: { ...process.env, DSH_HOME: home, R4_TEST_HOOKS: '1', R4_PAUSE_AT: pausePoint, R4_TEST_HOOKS_DIR: hooks, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const exited = new Promise(resolvePromise => child.on('exit', (code, signal) => resolvePromise({ code, signal })))
  const ready = hooks + '.' + pausePoint + '.ready'
  for (let attempt = 0; attempt < 200 && !existsSync(ready); attempt += 1) await sleep(100)
  if (!existsSync(ready)) { child.kill('SIGKILL'); throw new Error(mode + ' child did not reach ' + pausePoint + ': ' + log) }
  child.kill('SIGKILL')
  const outcome = await Promise.race([exited, sleep(5000)])
  writeFileSync(join(outDir, 'logs', mode + '.log'), log)
  return { outcome, log }
}

// ── 1. Kill after COMMIT, before notification. ───────────────────────────────
const commitRun = await runChild('grant', 'after-commit-before-notify')
expect('commit_child_was_killed', commitRun.outcome.signal === 'SIGKILL' || commitRun.outcome.code === null, commitRun.outcome)
const reopened = await core.authority.openOwner(ctx, { ownerId: 'reopen-after-commit' })
const afterCommit = await reopened.status()
expect('commit_durable_after_kill', afterCommit.revision === 1 && afterCommit.grants['commit-root']?.access === 'inherit', { revision: afterCommit.revision, grants: afterCommit.grants })
expect('commit_and_receipt_durable', afterCommit.commits.length === 1 && afterCommit.receipts.length === 1, { commits: afterCommit.commits.length, receipts: afterCommit.receipts.length })
const admission = await reopened.admit({ root: 'commit-root', sessionMode: 'workspace-write' })
expect('admission_after_reopen', admission.allowed === true && admission.access === 'inherit' && admission.effectiveAccess === 'read-write', admission)
const mode = statSync(join(home, 'profiles', 'p', '.r4-store', 'authority', 'authority.db')).mode & 0o777
expect('db_creation_mode_0600', mode === 0o600, { mode: mode.toString(8) })
await reopened.dispose({ reason: 'tx-lane' })

// ── 2. Kill BEFORE COMMIT: the whole transaction rolls back, including the
// one-shot capability consumption; the same capability can be retried. ──────
const rollbackRoot = join(home, 'rollback-root'); mkdirSync(rollbackRoot, { recursive: true, mode: 0o700 })
const rollbackArgs = { key: 'rollback-root', path: rollbackRoot, access: 'inherit' }
const rollbackCapability = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
  planDigest: core.digestOf({ op: 'grant-root', args: rollbackArgs }),
  oneShot: true, ttlMs: 60_000, issuedBy: 'tx-lane',
})
const preCommitRun = await runChild('grant', 'after-mutate', {
  TX_ROOT_KEY: rollbackArgs.key, TX_ROOT_PATH: rollbackRoot, TX_ACCESS: 'inherit',
  TX_REQUEST_ID: 'tx-precommit', TX_CAPABILITY: rollbackCapability.token,
})
expect('precommit_child_was_killed', preCommitRun.outcome.signal === 'SIGKILL' || preCommitRun.outcome.code === null, preCommitRun.outcome)
const afterPreCommit = await core.authority.openOwner(ctx, { ownerId: 'reopen-after-precommit' })
const preCommitStatus = await afterPreCommit.status()
expect('precommit_transaction_rolled_back', preCommitStatus.revision === 1 && preCommitStatus.grants['rollback-root'] === undefined && preCommitStatus.commits.length === 1, { revision: preCommitStatus.revision, grants: Object.keys(preCommitStatus.grants), commits: preCommitStatus.commits.length })
const rollbackRetry = await afterPreCommit.grantRoot({ ...rollbackArgs, capability: rollbackCapability, requestId: 'tx-precommit-retry' })
expect('precommit_capability_not_consumed', rollbackRetry?.ok === true && rollbackRetry?.revision === 2, rollbackRetry)
const rollbackStatus = await afterPreCommit.status()
expect('precommit_retry_durable', rollbackStatus.grants['rollback-root']?.access === 'inherit', rollbackStatus.grants['rollback-root'])
const authorityDir = join(home, 'profiles', 'p', '.r4-store', 'authority')
const sidecarModes = ['-wal', '-shm'].map(suffix => { try { return (statSync(join(authorityDir, 'authority.db' + suffix)).mode & 0o777).toString(8) } catch { return 'missing' } })
const dirMode = (statSync(authorityDir).mode & 0o777).toString(8)
expect('db_wal_shm_creation_modes_0600', sidecarModes.every(modeValue => modeValue === '600') && dirMode === '700', { wal: sidecarModes[0], shm: sidecarModes[1], dir: dirMode })
await afterPreCommit.dispose({ reason: 'tx-lane' })

// ── 2. Kill during migration; admission fails closed; retry completes. ───────
const migrateRun = await runChild('migrate', 'during-migration')
expect('migration_child_was_killed', migrateRun.outcome.signal === 'SIGKILL' || migrateRun.outcome.code === null, migrateRun.outcome)
const recovery = await core.authority.openOwner(ctx, { ownerId: 'reopen-after-migration-kill' })
let pendingCode = null
try { await recovery.admit({ root: 'anything' }) } catch (error) { pendingCode = error?.code ?? String(error) }
expect('pending_migration_fails_closed', pendingCode === 'migration-pending', { code: pendingCode })
const pendingMarker = join(home, 'profiles', 'p', '.r4-store', 'authority', 'migrations', 'pending-legacy-v1.json')
expect('pending_marker_durable', existsSync(pendingMarker), null)
const preview = core.authority.previewLegacyMigration(legacyPath)
const migrateCapability = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['migrate-legacy-v1'],
  planDigest: preview.planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'tx-lane',
})
const completed = await recovery.migrateLegacyV1({ legacyPath, capability: migrateCapability, requestId: 'tx-migrate-retry' })
expect('migration_retry_completes', completed?.ok === true && completed?.migrated?.length === 3, { migrated: completed?.migrated?.map(item => item.access) })
expect('pending_marker_removed', !existsSync(pendingMarker), null)
const migratedStatus = await recovery.status()
expect('migration_preserves_three_states', Object.values(migratedStatus.grants).some(grant => grant.access === 'read-only') && Object.values(migratedStatus.grants).some(grant => grant.access === 'inherit') && Object.values(migratedStatus.grants).some(grant => grant.access === 'read-write'), Object.fromEntries(Object.entries(migratedStatus.grants).map(([key, value]) => [key, value.access])))
const secondPath = join(home, 'second_legacy.json')
writeFileSync(secondPath, JSON.stringify({ tables: { roots: { '/other': { roots: [{ id: 'x', recordedPath: ro }] } } } }))
const secondPreview = core.authority.previewLegacyMigration(secondPath)
const secondCapability = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['migrate-legacy-v1'],
  planDigest: secondPreview.planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'tx-lane',
})
let conflictCode = null
try { await recovery.migrateLegacyV1({ legacyPath: secondPath, capability: secondCapability, requestId: 'tx-conflict' }) } catch (error) { conflictCode = error?.code ?? String(error) }
expect('different_source_refused', conflictCode === 'legacy-conflict', { code: conflictCode })

// ── 3. Old-generation execution entry: a superseded generation must be refused
// before any mutation, even with a valid plan-bound capability. ─────────────
const genRoot = join(home, 'gen-root'); mkdirSync(genRoot, { recursive: true, mode: 0o700 })
const genArgs = { key: 'gen-root', path: genRoot, access: 'inherit' }
const genCapability = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
  planDigest: core.digestOf({ op: 'grant-root', args: genArgs }), oneShot: true, ttlMs: 60_000, issuedBy: 'tx-lane',
})
const beforeGeneration = await recovery.status()
const raw = new DatabaseSync(join(home, 'profiles', 'p', '.r4-store', 'authority', 'authority.db'))
raw.exec('BEGIN IMMEDIATE')
raw.prepare('UPDATE authority SET generation = generation + 1 WHERE id = 1').run()
raw.exec('COMMIT')
raw.close()
let generationCode = null
try { await recovery.grantRoot({ ...genArgs, capability: genCapability, requestId: 'tx-old-generation' }) } catch (error) { generationCode = error?.code ?? String(error) }
expect('old_generation_refused', generationCode === 'authority-changed', { code: generationCode })
const inspect = new DatabaseSync(join(home, 'profiles', 'p', '.r4-store', 'authority', 'authority.db'), { readOnly: true })
const revisionRow = inspect.prepare("SELECT v FROM meta WHERE k = 'revision'").get()
const genGrant = inspect.prepare('SELECT key FROM grants WHERE key = ?').get('gen-root')
inspect.close()
expect('old_generation_wrote_nothing', Number(revisionRow?.v) === beforeGeneration.revision && genGrant === undefined, { before: beforeGeneration.revision, after: Number(revisionRow?.v), grant: genGrant ?? null })
try { await recovery.dispose({ reason: 'tx-lane' }) } catch {}

const summary = { lane: 'transaction', ok: assertions.every(item => item.ok), packageRoot, home, assertions }
writeFileSync(join(outDir, 'transaction-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
