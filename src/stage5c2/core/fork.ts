// @ts-nocheck
/**
 * Fork & legacy migration (SP-27C).
 *
 * A plain disk copy of an active Profile is never adopted: the identity gate
 * refuses it (physical binding + global index) and the fork flow refuses a
 * target that already contains a store. The supported path is an explicit fork
 * from a consistent SQLite backup of the source authority:
 *
 *   planFork  -> private plan dir with a sqlite backup + revalidated grant items
 *   commitFork -> host one-time confirmation, new Store ID, fresh authority
 *                 generation, journaled prepare/commit across index/state/DB
 *   recoverFork -> deterministic completion/abort of an interrupted fork
 *
 * Nothing is inherited implicitly: secrets, active connections, lease/token
 * material, commits and receipts are never copied; only explicitly selected,
 * revalidated local grants are re-inserted with provenance.
 */
import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CoreError, assert } from './errors.ts';
import { consumeCapabilityInTransaction, requireCapability } from './capability.ts';
import { loadHostContext } from './context.ts';
import { assertSecureFile, createProtectedFile, ensureSecureDir, verifyStoreFiles, withSecureUmask } from './secure-store.ts';
import {
  abortPreparing, activateIdentity, getByIdentity, insertPreparing, listIdentities, openIndex,
} from './index.ts';
import { loadFlock } from './kernel.ts';
import { identityDigest, openProfile, readIdentityState, storePaths } from './identity.ts';
import { openLatestAuthorityForFork, snapshotProfileAuthority } from './authority.ts';
import {
  atomicWriteJson, ensureDir, fileExists, fileIdentity, nowIso, physicalIdentity, randomId,
  readJsonStrict, sha256File, sha256Hex, stableJson,
} from './util.ts';
import { crashAt, pauseAt } from './testhooks.ts';

export const FORK_SCHEMA = 1;
export const FORK_JOURNAL = '.r4-op.json';

export const forksRoot = (home) => join(home, 'forks');
export const planDirFor = (home, planId) => join(forksRoot(home), planId);
export const planPathFor = (home, planId) => join(planDirFor(home, planId), 'plan.json');

export function forkPlanDigest(plan) {
  return sha256Hex(stableJson(plan.digestBase));
}

function assertEmptyTarget(targetCtx, facts) {
  const paths = storePaths(facts.profileDir);
  if (fileExists(paths.state)) throw new CoreError('fork-target-contains-store',
    'the fork target already contains a store identity (plain copy or previous fork); explicit clearing is required', { target: facts.profileDir });
  if (fileExists(paths.root)) throw new CoreError('fork-target-contains-store',
    'the fork target already contains a store directory; explicit clearing is required', { target: facts.profileDir });
}

/**
 * Read-only fork plan: consistent source snapshot + revalidated inherit items.
 * No authorization is created here.
 */
export async function planFork({ sourceCtx, targetCtx, inherit = 'selected', selection = null }) {
  const source = openProfile(sourceCtx);
  const facts = targetCtx.assertCurrent();
  assertEmptyTarget(targetCtx, facts);
  const planId = randomId();
  const dir = ensureDir(planDirFor(source.ctx.home, planId), 0o700);
  const snapshotPath = join(dir, 'snapshot.db');
  const snapshot = await snapshotProfileAuthority(source, snapshotPath);
  assert(snapshot.storeId === source.storeId, 'snapshot-store-mismatch', 'the snapshot does not belong to the source store');
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  let grants; let settings; let authorityRow;
  try {
    authorityRow = db.prepare('SELECT * FROM authority WHERE id = 1').get() ?? null;
    grants = db.prepare('SELECT key, access, canonical_path, dev, ino, provenance FROM grants ORDER BY key').all();
    settings = db.prepare('SELECT namespace, key, value FROM settings ORDER BY namespace, key').all();
  } finally { db.close(); }
  assert(authorityRow !== null, 'snapshot-invalid', 'the source snapshot has no authority row');
  const items = grants.map((grant) => {
    let status = 'valid';
    let reason = null;
    let current = null;
    try { current = physicalIdentity(grant.canonical_path); } catch { status = 'invalid'; reason = 'path-missing'; }
    if (current !== null) {
      const redirected = current.realpath !== grant.canonical_path
        || (grant.dev !== null && (Number(grant.dev) !== current.dev || Number(grant.ino) !== current.ino));
      if (redirected) { status = 'invalid'; reason = 'redirected-or-replaced'; }
    }
    return {
      key: grant.key, access: grant.access, canonicalPath: grant.canonical_path,
      dev: grant.dev === null ? null : Number(grant.dev), ino: grant.ino === null ? null : Number(grant.ino),
      status, reason, current: current === null ? null : { realpath: current.realpath, dev: current.dev, ino: current.ino },
    };
  });
  const validKeys = items.filter((item) => item.status === 'valid').map((item) => item.key);
  const selected = inherit === 'none' ? [] : (Array.isArray(selection) && selection !== null ? selection.filter((key) => validKeys.includes(key)) : validKeys);
  const digestBase = {
    schema: FORK_SCHEMA,
    sourceStoreId: source.storeId,
    sourceRevision: snapshot.revision,
    sourceGeneration: snapshot.generation,
    targetProfileName: facts.profileName,
    targetBinding: facts.binding,
    snapshotDigest: snapshot.digest,
    inherit,
    items: items.map((item) => ({ key: item.key, status: item.status, canonicalPath: item.canonicalPath, access: item.access })),
    selected,
  };
  const plan = {
    schema: FORK_SCHEMA, planId, createdAt: nowIso(), status: 'planned',
    sourceStoreId: source.storeId, sourceProfileName: source.ctx.profileName,
    sourceRevision: snapshot.revision, sourceGeneration: snapshot.generation,
    snapshotPath, snapshotDigest: snapshot.digest, snapshotIntegrity: snapshot.integrity,
    targetProfileName: facts.profileName, targetDir: facts.profileDir, targetBinding: facts.binding,
    inherit, digeselected: selected, selected, items, settingsCount: settings.length,
    digestBase,
  };
  plan.planDigest = forkPlanDigest(plan);
  atomicWriteJson(planPathFor(source.ctx.home, planId), plan, 0o600);
  return {
    ok: true, planId, planDigest: plan.planDigest, sourceStoreId: source.storeId,
    sourceRevision: plan.sourceRevision, sourceGeneration: plan.sourceGeneration,
    targetProfileName: plan.targetProfileName, targetDir: plan.targetDir,
    preselected: selected, items,
    requiresConfirmation: true,
  };
}

export function loadForkPlan(home, planId) {
  const path = planPathFor(home, planId);
  if (!fileExists(path)) throw new CoreError('fork-plan-missing', 'the fork plan does not exist', { planId });
  return readJsonStrict(path, 'fork-plan-missing');
}

/**
 * Commit a planned fork. Host one-time confirmation is bound to the exact
 * plan digest; the target gets a new Store ID and a fresh authority generation.
 */
export async function commitFork({ targetCtx, planId, confirmToken, sourceCtx = null, testHooksDir = null }) {
  const facts = targetCtx.assertCurrent();
  const home = facts.home;
  const plan = loadForkPlan(home, planId);
  assert(plan.schema === FORK_SCHEMA, 'fork-plan-missing', 'unsupported fork plan schema');
  if (plan.status === 'cancelled') throw new CoreError('fork-cancelled', 'this fork plan was cancelled');
  if (plan.status === 'committed') {
    const row = findIdentity(home, plan.targetProfileName);
    if (row !== null && row.status === 'active') {
      return { ok: true, alreadyCommitted: true, targetStoreId: row.store_id, planId };
    }
  }
  assert(plan.targetProfileName === facts.profileName && plan.targetDir === facts.profileDir,
    'fork-plan-missing', 'the fork plan targets a different Profile', { planTarget: plan.targetProfileName, requested: facts.profileName });
  const planDigest = forkPlanDigest(plan);
  assert(planDigest === plan.planDigest, 'fork-plan-missing', 'the fork plan was modified after planning');
  // FR-02: validate the plan-bound capability now, but consume it atomically in
  // the target database transaction (finalizeTargetDb) so a crash before the
  // target commits does not burn the confirmation.
  const capabilityRecord = requireCapability(home, confirmToken, {
    op: 'commit-fork', storeId: plan.sourceStoreId, profileName: facts.profileName, planDigest, consume: false,
  });
  assertEmptyTarget(targetCtx, facts);
  // Per-target kernel flock: two concurrent commits into one Profile target
  // cannot interleave their state/journal writes; the loser is refused cleanly.
  const lockDir = ensureDir(join(home, 'forks', 'locks'), 0o700);
  const targetLockPath = join(lockDir, sha256Hex(facts.profileDir).slice(0, 32) + '.lock');
  const flockApi = await loadFlock();
  const lockFd = openSyncForLock(targetLockPath);
  try {
    try { await flockApi.tryLockExclusive(lockFd); } catch (error) {
      throw new CoreError('fork-target-busy', 'another fork commit is in progress for this Profile target', { cause: error.code ?? null });
    }
    assertEmptyTarget(targetCtx, facts);
  } catch (error) {
    try { closeSyncForLock(lockFd); } catch {}
    throw error;
  }
  let latestSource = null;
  try {
  assert(fileExists(plan.snapshotPath), 'snapshot-missing', 'the fork snapshot is missing');
  assert(sha256File(plan.snapshotPath) === plan.snapshotDigest, 'snapshot-invalid', 'the fork snapshot changed after planning');
  // FR-03: revalidate against the LATEST committed source authority while
  // holding a serialization point (source DB BEGIN IMMEDIATE), not only against
  // the planning-time snapshot. Revoked / downgraded / redirected / changed
  // grants are excluded and recorded with their reason.
  let resolvedSource = sourceCtx;
  if (resolvedSource === null) {
    try { resolvedSource = loadHostContext({ home: facts.home, profileName: plan.sourceProfileName }); } catch (error) {
      throw new CoreError('fork-plan-missing', 'the fork source ProfileContext is unavailable; the latest source authorization cannot be revalidated', { cause: error.code ?? null });
    }
  }
  const sourceProfile = openProfile(resolvedSource);
  latestSource = openLatestAuthorityForFork(sourceProfile);
  assert(latestSource.storeId === plan.sourceStoreId, 'snapshot-store-mismatch', 'the live source authority belongs to a different store');
  assert(latestSource.revision >= plan.sourceRevision, 'authority-rolled-back',
    'the live source revision is behind the planned snapshot; refusing to fork from a rolled-back authority',
    { planned: plan.sourceRevision, live: latestSource.revision });
  const latestByKey = new Map(latestSource.grants.map((grant) => [grant.key, grant]));
  const inherited = [];
  const rejected = [];
  for (const item of plan.items) {
    if (!plan.selected.includes(item.key)) { rejected.push({ key: item.key, reason: 'not-selected' }); continue; }
    const live = latestByKey.get(item.key);
    if (live === undefined) { rejected.push({ key: item.key, reason: 'revoked-at-commit' }); continue; }
    const accessRank = (access) => access === 'read-write' ? 3 : access === 'inherit' ? 2 : 1;
    const plannedRank = accessRank(item.access);
    const liveRank = accessRank(live.access);
    if (liveRank < plannedRank) {
      rejected.push({ key: item.key, reason: 'downgraded-at-commit', planned: item.access, live: live.access });
      continue;
    }
    if (live.canonical_path !== item.canonicalPath) {
      rejected.push({ key: item.key, reason: 'changed-at-commit', planned: item.canonicalPath, live: live.canonical_path });
      continue;
    }
    let current;
    try { current = physicalIdentity(live.canonical_path); } catch { rejected.push({ key: item.key, reason: 'path-missing' }); continue; }
    const redirected = current.realpath !== live.canonical_path
      || (live.dev !== null && (Number(live.dev) !== current.dev || Number(live.ino) !== current.ino));
    if (redirected) { rejected.push({ key: item.key, reason: 'redirected-or-replaced' }); continue; }
    // Never widen: the target keeps the planned stored access. A live upgrade
    // cannot turn a planned read-only/inherit record into read-write.
    inherited.push({ key: item.key, access: item.access,
      canonicalPath: current.realpath, dev: current.dev, ino: current.ino });
  }
  // Deterministic FR-03 concurrency barrier: the caller can pause exactly while
  // the latest source serialization point is held, before the target commits.
  await pauseAt('fork-after-source-read', testHooksDir);
  const targetStoreId = randomId();
  const targetProfile = {
    ctx: targetCtx, dir: facts.profileDir, storeId: targetStoreId, binding: facts.binding,
    paths: storePaths(facts.profileDir),
  };
  const state = {
    schema: 1, storeId: targetStoreId, profileName: facts.profileName, home,
    binding: { realpath: facts.binding.realpath, dev: facts.binding.dev, ino: facts.binding.ino },
    identityRevision: 1, createdAt: nowIso(),
    events: [{ event: 'fork', at: nowIso(), sourceStoreId: plan.sourceStoreId, sourceRevision: plan.sourceRevision,
      sourceRevisionAtCommit: latestSource.revision, planId, inherited: inherited.map((item) => item.key) }],
  };
  const opId = randomId();
  const journal = {
    kind: 'fork', opId, planId, targetStoreId, targetProfileName: facts.profileName,
    sourceStoreId: plan.sourceStoreId, sourceRevision: plan.sourceRevision, sourceGeneration: plan.sourceGeneration,
    sourceRevisionAtCommit: latestSource.revision, sourceGenerationAtCommit: latestSource.generation,
    snapshotPath: plan.snapshotPath, snapshotDigest: plan.snapshotDigest,
    targetBinding: state.binding, state, inherited, rejected, phase: 'prepared', createdAt: nowIso(),
  };
  const journalPath = join(facts.profileDir, FORK_JOURNAL);
  ensureDir(storePaths(facts.profileDir).root, 0o700);
  atomicWriteJson(journalPath, journal, 0o600);
  crashAt('fork-journal');
  const index = openIndex(home);
  try {
    insertPreparing(index, {
      storeId: targetStoreId, profileName: facts.profileName, binding: facts.binding,
      identityRevision: 1, operationId: opId, registeredAt: nowIso(), kind: 'fork',
    });
    journal.phase = 'index-prepared';
    atomicWriteJson(journalPath, journal, 0o600);
    crashAt('fork-index-prepared');
    atomicWriteJson(storePaths(facts.profileDir).state, state, 0o600);
    journal.phase = 'state-written';
    atomicWriteJson(journalPath, journal, 0o600);
    crashAt('fork-state-written');
    await finalizeTargetDb({ targetProfile, journal, capabilityConsumption: {
      tokenDigest: capabilityRecord.tokenDigest, op: 'commit-fork', planDigest, requestId: planId, kind: capabilityRecord.kind,
    } });
    // The target transaction committed: release the source serialization point.
    // A revoke that was waiting may now proceed and only changes the source.
    latestSource.close();
    latestSource = null;
    journal.phase = 'db-committed';
    atomicWriteJson(journalPath, journal, 0o600);
    crashAt('fork-db-committed');
    activateIdentity(index, { operationId: opId, storeId: targetStoreId, stateDigest: identityDigest(state), activatedAt: nowIso() });
    journal.phase = 'activated';
    atomicWriteJson(journalPath, journal, 0o600);
    crashAt('fork-activated');
  } finally { index.close(); }
  rmSync(journalPath, { force: true });
  const committedPlan = { ...plan, status: 'committed', committedAt: nowIso(), targetStoreId,
    inherited: inherited.map((item) => item.key), revalidatedAtCommit: true,
    sourceRevisionAtCommit: journal.sourceRevisionAtCommit, rejectedAtCommit: rejected };
  atomicWriteJson(planPathFor(home, planId), committedPlan, 0o600);
  return {
    ok: true, planId, targetStoreId, targetProfileName: facts.profileName,
    generation: plan.sourceGeneration + 1, revision: plan.sourceRevision,
    sourceRevisionAtCommit: journal.sourceRevisionAtCommit, sourceGenerationAtCommit: journal.sourceGenerationAtCommit,
    inherited: inherited.map((item) => ({ key: item.key, canonicalPath: item.canonicalPath, access: item.access })),
    rejected, sourceStoreId: plan.sourceStoreId,
  };
  } catch (error) {
    // Clean up this attempt's own partial artifacts; never touch a completed
    // identity (another fork may have won the target).
    try {
      const cleanupIndex = openIndex(home);
      try { abortPreparing(cleanupIndex, { operationId: opId, storeId: targetStoreId }); } finally { cleanupIndex.close(); }
      rmSync(journalPath, { force: true });
      const stillActive = findIdentity(home, facts.profileName);
      if (stillActive === null) rmSync(storePaths(facts.profileDir).root, { recursive: true, force: true });
    } catch {}
    throw error;
  } finally {
    try { if (latestSource !== null) latestSource.close(); } catch {}
    try { closeSyncForLock(lockFd); } catch {}
  }
}

function openSyncForLock(path) {
  return openSync(path, 'w', 0o600);
}
function closeSyncForLock(fd) { try { closeSync(fd); } catch {} }


function readMetaMap(db) {
  return Object.fromEntries(db.prepare('SELECT k, v FROM meta').all().map((row) => [row.k, row.v]));
}

function writeMeta(db, key, value) {
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(key, String(value));
}

async function finalizeTargetDb({ targetProfile, journal, capabilityConsumption = null }) {
  const paths = targetProfile.paths;
  ensureSecureDir(paths.authorityDir);
  ensureSecureDir(paths.migrationsDir);
  if (fileExists(paths.lease) === false) {
    withSecureUmask(() => writeFileSync(paths.lease, '', { mode: 0o600 }));
  }
  assertSecureFile(paths.lease, { exactMode: 0o600 });
  const lockId = fileIdentity(paths.lease);
  const dbExists = fileExists(paths.authorityDb);
  if (!dbExists) {
    // FR-01: the fork target database is created protected BEFORE its content
    // is written; no 0644 window and no post-hoc chmod.
    createProtectedFile(paths.authorityDb);
    writeFileSync(paths.authorityDb, readFileSync(journal.snapshotPath));
    assertSecureFile(paths.authorityDb, { exactMode: 0o600 });
  } else {
    assertSecureFile(paths.authorityDb, { exactMode: 0o600 });
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = withSecureUmask(() => {
    const handle = new DatabaseSync(paths.authorityDb);
    try { handle.exec('PRAGMA busy_timeout = 1000'); } catch {}
    try { handle.exec('PRAGMA journal_mode = WAL'); } catch {}
    try { handle.exec('PRAGMA synchronous = FULL'); } catch {}
    return handle;
  });
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const meta = readMetaMap(db);
      const authority = db.prepare('SELECT * FROM authority WHERE id = 1').get();
      if (authority === null) throw new CoreError('snapshot-invalid', 'the fork snapshot has no authority row');
      if (meta.store_id === targetProfile.storeId) {
        // already finalized by an earlier attempt (crash after COMMIT)
        const provenance = db.prepare("SELECT detail FROM provenance WHERE kind = 'fork'").get();
        if (provenance === undefined || JSON.parse(provenance.detail).planId !== journal.planId) {
          throw new CoreError('fork-recovery-conflict', 'the target database was finalized by a different fork');
        }
        db.exec('COMMIT');
        return { ok: true, idempotent: true };
      }
      if (authority.store_id !== journal.sourceStoreId || meta.store_id !== journal.sourceStoreId) {
        throw new CoreError('snapshot-store-mismatch', 'the snapshot belongs to a different store', { expected: journal.sourceStoreId, found: meta.store_id });
      }
      if (Number(authority.generation) !== journal.sourceGeneration) {
        throw new CoreError('snapshot-invalid', 'the snapshot generation changed after planning');
      }
      // FR-02: consume the plan-bound one-shot confirmation in this same
      // transaction; a crash before COMMIT leaves it unconsumed (retryable), a
      // crash after COMMIT leaves it consumed exactly once.
      if (capabilityConsumption !== null) {
        consumeCapabilityInTransaction(db, capabilityConsumption);
      }
      // Never inherit secrets/connections/lease material/history bodies.
      for (const table of ['grants', 'settings', 'projection', 'commits', 'receipts', 'secrets_ref', 'active_connections', 'provenance', 'capability_consumptions']) {
        db.exec('DELETE FROM ' + table);
      }
      const revision = journal.sourceRevision;
      for (const item of journal.inherited) {
        db.prepare(`INSERT INTO grants (key, access, canonical_path, dev, ino, revision, granted_at, provenance)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(item.key, item.access, item.canonicalPath, item.dev, item.ino, revision, nowIso(),
            JSON.stringify({ source: 'fork', sourceStoreId: journal.sourceStoreId, sourceRevision: revision, planId: journal.planId }));
        db.prepare('INSERT INTO projection (scope, key, value, revision) VALUES (?, ?, ?, ?)')
          .run('root', item.key, JSON.stringify({ access: item.access, canonicalPath: item.canonicalPath, dev: item.dev, ino: item.ino }), revision);
      }
      const dbFile = fileIdentity(paths.authorityDb);
      const dir = journal.targetBinding;
      writeMeta(db, 'schema_version', 2);
      writeMeta(db, 'core_version', '4.1.0-min');
      writeMeta(db, 'protocol', 1);
      writeMeta(db, 'store_id', targetProfile.storeId);
      writeMeta(db, 'dir_dev', dir.dev);
      writeMeta(db, 'dir_ino', dir.ino);
      writeMeta(db, 'db_dev', dbFile.dev);
      writeMeta(db, 'db_ino', dbFile.ino);
      writeMeta(db, 'revision', revision);
      writeMeta(db, 'forked_from', journal.sourceStoreId);
      writeMeta(db, 'fork_plan', journal.planId);
      writeMeta(db, 'fork_source_revision', journal.sourceRevision);
      writeMeta(db, 'fork_source_generation', journal.sourceGeneration);
      writeMeta(db, 'forked_at', nowIso());
      db.prepare(`UPDATE authority SET store_id = ?, owner_id = NULL, generation = ?, lease_id = NULL, lease_pid = NULL,
        lease_started = NULL, lease_dev = ?, lease_ino = ?, protocol = ?, updated_at = ? WHERE id = 1`)
        .run(targetProfile.storeId, journal.sourceGeneration + 1, lockId.dev, lockId.ino, 1, nowIso());
      db.prepare('INSERT INTO provenance (kind, detail, at) VALUES (?, ?, ?)')
        .run('fork', JSON.stringify({
          planId: journal.planId, sourceStoreId: journal.sourceStoreId, sourceRevision: journal.sourceRevision,
          sourceRevisionAtCommit: journal.sourceRevisionAtCommit ?? journal.sourceRevision,
          sourceGeneration: journal.sourceGeneration, targetStoreId: targetProfile.storeId,
          inherited: journal.inherited.map((item) => item.key), rejected: journal.rejected,
          revalidatedAtCommit: true,
        }), nowIso());
      db.prepare("INSERT INTO audit (event, detail, at) VALUES ('fork', ?, ?)")
        .run(JSON.stringify({ planId: journal.planId, sourceStoreId: journal.sourceStoreId }), nowIso());
      const integrity = Object.values(db.prepare('PRAGMA integrity_check').get())[0];
      if (integrity !== 'ok') throw new CoreError('snapshot-invalid', 'the forked database failed its integrity check', { integrity });
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally { db.close(); }
  atomicWriteJson(join(paths.authorityDir, 'revision.marker'), {
    schema: 1, store_id: targetProfile.storeId, revision: journal.sourceRevision,
    generation: journal.sourceGeneration + 1, receipt_digest: 'fork', at: nowIso(),
  }, 0o600);
  assertSecureFile(join(paths.authorityDir, 'revision.marker'), { exactMode: 0o600 });
  verifyStoreFiles({ db: paths.authorityDb });
  return { ok: true, idempotent: false };
}

/** Deterministic recovery of an interrupted fork (target Profile). */
export async function recoverFork(targetCtx) {
  const facts = targetCtx.assertCurrent();
  const home = facts.home;
  const journalPath = join(facts.profileDir, FORK_JOURNAL);
  if (!fileExists(journalPath)) return { ok: true, action: 'none' };
  let journal;
  try { journal = readJsonStrict(journalPath, 'fork-recovery-conflict'); } catch {
    throw new CoreError('fork-recovery-conflict', 'the fork journal is unreadable');
  }
  assert(journal.kind === 'fork', 'fork-recovery-conflict', 'the target journal is not a fork journal');
  const paths = storePaths(facts.profileDir);
  const index = openIndex(home);
  try {
    const row = getByIdentity(index, journal.targetStoreId);
    const state = readStateMaybe(facts.profileDir);
    if (row !== null && row.status === 'active') {
      assert(state !== null, 'fork-recovery-conflict', 'an active fork registration exists without its identity state');
      rmSync(journalPath, { force: true });
      return { ok: true, action: 'completed', targetStoreId: journal.targetStoreId };
    }
    if (row === null && state === null) {
      rmSync(journalPath, { force: true });
      if (fileExists(paths.root)) rmSync(paths.root, { recursive: true, force: true });
      return { ok: true, action: 'aborted', planId: journal.planId };
    }
    if (row !== null && row.status === 'preparing') {
      if (state === null) atomicWriteJson(paths.state, journal.state, 0o600);
      else assert(identityDigest(state) === identityDigest(journal.state), 'fork-recovery-conflict', 'the partial fork state cannot be explained');
      await finalizeTargetDb({
        targetProfile: { paths, storeId: journal.targetStoreId, binding: journal.targetBinding, ctx: targetCtx, dir: facts.profileDir },
        journal,
      });
      activateIdentity(index, { operationId: journal.opId, storeId: journal.targetStoreId, stateDigest: identityDigest(journal.state), activatedAt: nowIso() });
      rmSync(journalPath, { force: true });
      return { ok: true, action: 'completed', targetStoreId: journal.targetStoreId };
    }
    throw new CoreError('fork-recovery-conflict', 'the fork journal, index and state disagree');
  } finally { index.close(); }
}

function readStateMaybe(dir) {
  try { return readIdentityState(dir); } catch { return null; }
}

function findIdentity(home, profileName) {
  const index = openIndex(home);
  try {
    return listIdentities(index).find((row) => row.profile_name === profileName && row.status === 'active') ?? null;
  } finally { index.close(); }
}

export function cancelFork({ home, planId }) {
  const plan = loadForkPlan(home, planId);
  if (plan.status === 'committed') throw new CoreError('fork-cancelled', 'a committed fork cannot be cancelled');
  atomicWriteJson(planPathFor(home, planId), { ...plan, status: 'cancelled', cancelledAt: nowIso() }, 0o600);
  rmSync(join(planDirFor(home, planId), 'snapshot.db'), { force: true });
  return { ok: true, planId, cancelled: true };
}

/** Free-function wrapper: legacy migration requires a live Owner handle. */
export async function migrateLegacyV1(owner, args) {
  return await owner.migrateLegacyV1(args);
}
