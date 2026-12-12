// @ts-nocheck
/**
 * Profile identity transaction (SP-27A).
 *
 * The identity state file (per Profile) holds IDENTITY ONLY: store id, profile
 * name, host home, physical binding (realpath/dev/ino), identity revision and
 * an audit trail. It never holds roots, grants, settings or tokens; a state
 * file carrying authorization is refused (identity-stores-authorization), which
 * is the structural fix for the Round 3 design where the identity file WAS the
 * authorization truth source.
 *
 * Cross-file atomicity between the global SQLite identity index and the
 * per-Profile state file cannot be a single filesystem transaction, so the
 * registration is a journaled prepare/commit protocol:
 *
 *   journal(prepared) -> index row(preparing) -> state file -> index row(active) -> journal removed
 *
 * A kill -9 at any stage is recovered deterministically by recoverProfile():
 * an unregistered prepare is aborted (never a usable half identity), a prepared
 * row with no state is completed from the journal, a state file with an active
 * row is finalized, and any state that cannot be explained by the journal/index
 * pair fails closed (identity-recovery-conflict) instead of being rebuilt.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CoreError, assert } from './errors.ts';
import { requireCapability } from './capability.ts';
import { requireHostContext } from './context.ts';
import {
  activateIdentity, ensureIdentityIndex, getByIdentity, insertPreparing, listIdentities,
  openIndex, updateBinding, verifyActiveIdentity,
} from './index.ts';
import { crashAt } from './testhooks.ts';
import {
  atomicWriteJson, fileExists, lstatSafe, nowIso, physicalIdentity, randomId, readJsonIfExists, readJsonStrict,
  removeFile, removeTree, sha256Hex, stableJson,
} from './util.ts';

export const IDENTITY_SCHEMA = 1;
export const STORE_DIRNAME = '.r4-store';
export const STATE_FILE = 'state.json';
export const JOURNAL_FILE = '.r4-op.json';
const AUTHORITY_DIR = 'authority';
const FORBIDDEN_STATE_KEYS = Object.freeze([
  'roots', 'grants', 'doc', 'remotes', 'secretsRef', 'worktreeCleanup', 'projection', 'tokens', 'leases', 'settings',
]);
const MAX_EVENTS = 50;

export function storePaths(profileDir) {
  const root = join(profileDir, STORE_DIRNAME);
  return {
    root,
    state: join(root, STATE_FILE),
    journal: join(profileDir, JOURNAL_FILE),
    authorityDir: join(root, AUTHORITY_DIR),
    authorityDb: join(root, AUTHORITY_DIR, 'authority.db'),
    lease: join(root, AUTHORITY_DIR, 'lease.lock'),
    migrationsDir: join(root, AUTHORITY_DIR, 'migrations'),
  };
}

export function identityDigest(state) {
  return sha256Hex(stableJson(state));
}

function validateStateShape(state, _sourcePath) {
  assert(state !== null && typeof state === 'object' && !Array.isArray(state), 'identity-invalid', 'identity state is not an object');
  for (const key of Object.keys(state)) {
    if (FORBIDDEN_STATE_KEYS.includes(key)) {
      throw new CoreError('identity-stores-authorization',
        'the identity state file contains authorization material (' + key + '); authorization belongs to the live authority only');
    }
  }
  assert(state.schema === IDENTITY_SCHEMA, 'identity-invalid', 'unsupported identity state schema', { schema: state.schema ?? null });
  assert(typeof state.storeId === 'string' && state.storeId.length >= 8, 'identity-invalid', 'identity state lacks storeId');
  assert(typeof state.profileName === 'string' && state.profileName.length > 0, 'identity-invalid', 'identity state lacks profileName');
  assert(typeof state.home === 'string' && state.home.length > 0, 'identity-invalid', 'identity state lacks host home');
  assert(state.binding !== null && typeof state.binding === 'object', 'identity-invalid', 'identity state lacks a physical binding');
  assert(typeof state.binding.realpath === 'string', 'identity-invalid', 'identity binding lacks realpath');
  assert(Number.isInteger(state.binding.dev) && Number.isInteger(state.binding.ino), 'identity-invalid', 'identity binding lacks dev/ino');
  assert(Number.isInteger(state.identityRevision) && state.identityRevision >= 1, 'identity-invalid', 'identity state lacks identityRevision');
  assert(Array.isArray(state.events), 'identity-invalid', 'identity state lacks an event trail');
  return state;
}

export function readIdentityState(profileDir) {
  const path = storePaths(profileDir).state;
  if (!fileExists(path)) {
    throw new CoreError('identity-missing', 'no store identity exists for this Profile; implicit rebuild is refused', { path });
  }
  let state;
  try { state = readJsonStrict(path, 'identity-invalid'); } catch (error) {
    throw new CoreError('identity-corrupt', 'the identity state file is unreadable', { cause: error.code });
  }
  return validateStateShape(state, path);
}

const readStateMaybe = (dir) => {
  const path = storePaths(dir).state;
  if (!fileExists(path)) return null;
  try { return validateStateShape(readJsonStrict(path, 'identity-invalid'), path); } catch { return null; }
};

function assertProfileDir(dir) {
  const info = lstatSafe(dir);
  assert(info !== null, 'context-missing', 'the profile directory does not exist', { dir });
  assert(!info.isSymbolicLink(), 'symlink-profile', 'the profile directory must not be a symlink');
  assert(info.isDirectory(), 'context-missing', 'the profile path is not a directory', { dir });
}

function makeEvent(state, event, detail) {
  const events = [...(state.events ?? []), { event, at: nowIso(), ...detail }];
  return events.slice(-MAX_EVENTS);
}

/**
 * The single identity gate. Returns a verified profile view or throws; there is
 * no optional index or optional home argument that can skip verification.
 */
export function openProfile(ctx) {
  requireHostContext(ctx);
  const facts = ctx.assertCurrent();
  const dir = facts.profileDir;
  assertProfileDir(dir);
  const paths = storePaths(dir);
  if (fileExists(paths.journal)) {
    throw new CoreError('identity-recovery-required',
      'an interrupted identity operation exists for this Profile; run recoverProfile before any store access', { journal: paths.journal });
  }
  const state = readIdentityState(dir);
  assert(state.home === facts.home, 'index-mismatch', 'the identity state belongs to another host home');
  assert(state.profileName === facts.profileName, 'profile-name-mismatch',
    'the identity state profile name does not match the host context (explicit rebind required after a rename)',
    { state: state.profileName, context: facts.profileName });
  const current = physicalIdentity(dir);
  if (current.dev !== state.binding.dev || current.ino !== state.binding.ino) {
    throw new CoreError('identity-changed',
      'the Profile directory is not the physical directory this identity was bound to (copied or replaced store)',
      { recorded: state.binding, current: { realpath: current.realpath, dev: current.dev, ino: current.ino } });
  }
  if (current.realpath !== state.binding.realpath) {
    throw new CoreError('identity-path-changed', 'the Profile directory was renamed; an explicit rebind is required',
      { recorded: state.binding.realpath, current: current.realpath });
  }
  const digest = identityDigest(state);
  const idx = openIndex(facts.home);
  try {
    verifyActiveIdentity(idx, {
      storeId: state.storeId,
      profileName: facts.profileName,
      home: facts.home,
      binding: { realpath: current.realpath, dev: current.dev, ino: current.ino },
      stateDigest: digest,
    });
  } finally { idx.close(); }
  return { ok: true, ctx, dir, storeId: state.storeId, state, digest, binding: current, paths };
}

function buildInitialState({ storeId, profileName, home, binding }) {
  return {
    schema: IDENTITY_SCHEMA,
    storeId,
    profileName,
    home,
    binding: { realpath: binding.realpath, dev: binding.dev, ino: binding.ino },
    identityRevision: 1,
    createdAt: nowIso(),
    events: [{ event: 'init', at: nowIso(), profileName }],
  };
}

function planDigestOf(storeId, from, to) {
  return sha256Hex(stableJson({
    kind: 'r4-rebind', storeId,
    from: { profileName: from.profileName, binding: from.binding },
    to: { profileName: to.profileName, binding: to.binding },
  }));
}

export const rebindPlanDigest = ({ storeId, from, to }) => planDigestOf(storeId, from, to);

/**
 * Registration recovery. Called explicitly (never silently from openProfile)
 * and idempotently by initializeProfile/rebindProfile retries.
 */
export function recoverProfile(ctx) {
  requireHostContext(ctx);
  const facts = ctx.assertCurrent();
  const paths = storePaths(facts.profileDir);
  const journal = readJsonIfExists(paths.journal);
  if (journal === null) return { ok: true, action: 'none' };
  const idx = openIndex(facts.home);
  try {
    return recoverWithIndex(facts, paths, journal, idx);
  } finally { idx.close(); }
}

function recoverWithIndex(facts, paths, journal, idx) {
  assert(journal !== null && typeof journal === 'object', 'identity-recovery-conflict', 'the identity journal is unreadable');
  assert(typeof journal.kind === 'string', 'identity-recovery-conflict', 'the identity journal lacks a kind');
  if (journal.kind === 'init') {
    const row = getByIdentity(idx, journal.storeId);
    const state = readStateMaybe(facts.profileDir);
    if (row !== null && row.status === 'active') {
      assert(state !== null, 'identity-recovery-conflict', 'an active identity registration exists but its state file is missing');
      assert(identityDigest(state) === row.state_digest, 'identity-recovery-conflict', 'the identity state does not match the active registration');
      removeFile(paths.journal);
      return { ok: true, action: 'completed', recovered: true, storeId: journal.storeId, profileName: journal.profileName };
    }
    if (row !== null && row.status === 'preparing') {
      if (state !== null) {
        assert(identityDigest(state) === identityDigest(journal.state), 'identity-recovery-conflict',
          'a partial identity state exists that the journal cannot explain');
      } else {
        atomicWriteJson(paths.state, journal.state);
      }
      activateIdentity(idx, { operationId: journal.opId, storeId: journal.storeId, stateDigest: identityDigest(journal.state), activatedAt: nowIso() });
      removeFile(paths.journal);
      return { ok: true, action: 'completed', recovered: true, storeId: journal.storeId, profileName: journal.profileName };
    }
    if (row === null) {
      if (state !== null) {
        throw new CoreError('identity-recovery-conflict',
          'an identity state file exists without any registration; refusing to adopt or rebuild it');
      }
      removeFile(paths.journal);
      if (fileExists(paths.root) && readdirSync(paths.root).length === 0) removeTree(paths.root);
      return { ok: true, action: 'aborted', recovered: true, storeId: journal.storeId };
    }
    throw new CoreError('identity-recovery-conflict', 'the identity registration is in an unrecoverable status', { status: row.status });
  }
  if (journal.kind === 'rebind') {
    const row = getByIdentity(idx, journal.storeId);
    const state = readStateMaybe(facts.profileDir);
    const toState = journal.to.state;
    const toDigest = journal.to.digest;
    assert(state !== null, 'identity-recovery-conflict', 'the rebind journal exists but the identity state file is missing');
    const stateDigest = identityDigest(state);
    if (row === null) throw new CoreError('identity-recovery-conflict', 'the rebind journal references an unregistered store');
    const rowIsTo = row.status === 'active' && row.profile_name === toState.profileName
      && row.realpath === toState.binding.realpath && Number(row.dev) === toState.binding.dev
      && Number(row.ino) === toState.binding.ino && row.state_digest === toDigest;
    const rowIsFrom = row.status === 'active' && row.profile_name === journal.from.profileName
      && row.realpath === journal.from.binding.realpath && Number(row.dev) === journal.from.binding.dev
      && Number(row.ino) === journal.from.binding.ino && row.state_digest === journal.from.digest;
    if (rowIsTo) {
      if (stateDigest !== toDigest) atomicWriteJson(paths.state, toState);
      removeFile(paths.journal);
      return { ok: true, action: 'completed', recovered: true, storeId: journal.storeId, profileName: toState.profileName };
    }
    if (rowIsFrom) {
      if (stateDigest === journal.from.digest) {
        // The journal is the committed intent of the rebind: complete it
        // deterministically instead of leaving a renamed Profile unusable.
        updateBinding(idx, {
          storeId: journal.storeId,
          from: { profileName: journal.from.profileName, binding: journal.from.binding },
          to: { profileName: toState.profileName, binding: toState.binding, identityRevision: toState.identityRevision },
          stateDigest: toDigest,
          updatedAt: nowIso(),
        });
        atomicWriteJson(paths.state, toState);
        removeFile(paths.journal);
        return { ok: true, action: 'completed', recovered: true, storeId: journal.storeId, profileName: toState.profileName };
      }
      throw new CoreError('identity-recovery-conflict', 'the identity state advanced past the registration during rebind');
    }
    throw new CoreError('identity-recovery-conflict', 'the rebind journal, index row and state file disagree');
  }
  throw new CoreError('identity-recovery-conflict', 'unknown identity journal kind', { kind: journal.kind });
}

/**
 * Identity initialization: journaled prepare/commit between the index and the
 * Profile identity state file. Concurrent initialization of two different
 * Profiles keeps both registrations (index transaction); two initializers of
 * the same target produce exactly one identity (unique constraints + journal).
 */
export function initializeProfile(ctx) {
  requireHostContext(ctx);
  const facts = ctx.assertCurrent();
  const dir = facts.profileDir;
  assertProfileDir(dir);
  const paths = storePaths(dir);
  const idx = openIndex(facts.home);
  try {
    const journal = readJsonIfExists(paths.journal);
    if (journal !== null) {
      const recovered = recoverWithIndex(facts, paths, journal, idx);
      if (recovered.action === 'completed') {
        return { ok: true, storeId: recovered.storeId, profileName: recovered.profileName, recovered: true, action: recovered.action };
      }
      if (fileExists(paths.state)) throw new CoreError('already-initialized', 'a store identity already exists for this Profile');
    }
    if (fileExists(paths.state)) throw new CoreError('already-initialized', 'a store identity already exists for this Profile');
    if (fileExists(paths.root)) {
      const entries = readdirSync(paths.root);
      if (entries.length > 0) {
        throw new CoreError('identity-incomplete', 'the store directory exists without a recoverable identity journal; explicit host repair is required', { entries });
      }
      removeTree(paths.root);
    }
    const binding = physicalIdentity(dir);
    const storeId = randomId();
    const state = buildInitialState({ storeId, profileName: facts.profileName, home: facts.home, binding });
    const opId = randomId();
    const journalRecord = {
      opId, kind: 'init', storeId, profileName: facts.profileName, home: facts.home,
      binding: { realpath: binding.realpath, dev: binding.dev, ino: binding.ino },
      state, phase: 'prepared', createdAt: nowIso(),
    };
    atomicWriteJson(paths.journal, journalRecord);
    crashAt('init-journal');
    insertPreparing(idx, {
      storeId, profileName: facts.profileName, binding, identityRevision: state.identityRevision,
      operationId: opId, registeredAt: nowIso(), kind: 'init',
    });
    journalRecord.phase = 'index-prepared';
    atomicWriteJson(paths.journal, journalRecord);
    crashAt('init-index-prepared');
    atomicWriteJson(paths.state, state);
    journalRecord.phase = 'state-written';
    atomicWriteJson(paths.journal, journalRecord);
    crashAt('init-state-written');
    activateIdentity(idx, { operationId: opId, storeId, stateDigest: identityDigest(state), activatedAt: nowIso() });
    journalRecord.phase = 'activated';
    atomicWriteJson(paths.journal, journalRecord);
    crashAt('init-activated');
    removeFile(paths.journal);
    return { ok: true, storeId, profileName: facts.profileName, binding, revision: state.identityRevision, recovered: false };
  } finally { idx.close(); }
}

/**
 * Explicit rebind after a real rename (name and/or directory). Requires a host
 * confirmation capability bound to the exact from/to plan. A copy (different
 * device/inode) is refused as copy-is-not-rename; a case-only path change needs
 * the explicit caseOnlyConfirmed lane.
 */
export function rebindProfile(ctx, { confirmToken, caseOnlyConfirmed = false, reason = '' }) {
  requireHostContext(ctx);
  const facts = ctx.assertCurrent();
  const dir = facts.profileDir;
  assertProfileDir(dir);
  const paths = storePaths(dir);
  const idx = openIndex(facts.home);
  try {
    const pending = readJsonIfExists(paths.journal);
    if (pending !== null) {
      const recovered = recoverWithIndex(facts, paths, pending, idx);
      if (recovered.action === 'completed') {
        return { ok: true, storeId: recovered.storeId, profileName: recovered.profileName, recovered: true, action: recovered.action };
      }
    }
    const state = readIdentityState(dir);
    assert(state.home === facts.home, 'index-mismatch', 'the identity state belongs to another host home');
    const current = physicalIdentity(dir);
    const sameInode = current.dev === state.binding.dev && current.ino === state.binding.ino;
    if (!sameInode) {
      throw new CoreError('copy-is-not-rename',
        'the rebind target is not the same physical directory; a copied store cannot be adopted by rename',
        { recorded: state.binding, current: { realpath: current.realpath, dev: current.dev, ino: current.ino } });
    }
    if (current.realpath === state.binding.realpath && state.profileName === facts.profileName) {
      return { ok: true, storeId: state.storeId, noop: true, binding: state.binding, profileName: state.profileName };
    }
    const caseOnly = current.realpath !== state.binding.realpath
      && current.realpath.toLowerCase() === state.binding.realpath.toLowerCase();
    if (caseOnly && caseOnlyConfirmed !== true) {
      throw new CoreError('case-only-rename-unconfirmed',
        'a case-only path change requires explicit caseOnlyConfirmed confirmation', { recorded: state.binding.realpath, current: current.realpath });
    }
    const from = { profileName: state.profileName, binding: state.binding, digest: identityDigest(state) };
    const toState = {
      ...state,
      profileName: facts.profileName,
      binding: { realpath: current.realpath, dev: current.dev, ino: current.ino },
      identityRevision: state.identityRevision + 1,
      events: makeEvent(state, 'rebind', {
        from: { profileName: state.profileName, realpath: state.binding.realpath },
        to: { profileName: facts.profileName, realpath: current.realpath },
        reason, caseOnly,
      }),
    };
    const toDigest = identityDigest(toState);
    const planDigest = planDigestOf(state.storeId, { profileName: from.profileName, binding: from.binding },
      { profileName: facts.profileName, binding: toState.binding });
    const capabilityRecord = requireCapability(facts.home, confirmToken, {
      op: 'rebind', storeId: state.storeId, profileName: facts.profileName, planDigest, consume: false,
    });
    const opId = randomId();
    const journal = {
      opId, kind: 'rebind', storeId: state.storeId, planDigest,
      from: { profileName: from.profileName, binding: from.binding, digest: from.digest },
      to: { state: toState, digest: toDigest },
      phase: 'prepared', createdAt: nowIso(),
    };
    atomicWriteJson(paths.journal, journal);
    crashAt('rebind-journal');
    updateBinding(idx, {
      storeId: state.storeId,
      from: { profileName: from.profileName, binding: from.binding },
      to: { profileName: facts.profileName, binding: toState.binding, identityRevision: toState.identityRevision },
      stateDigest: toDigest,
      updatedAt: nowIso(),
      capabilityConsumption: {
        digest: capabilityRecord.tokenDigest, op: 'rebind', planDigest,
        kind: capabilityRecord.kind, requestId: opId,
      },
    });
    journal.phase = 'index-updated';
    atomicWriteJson(paths.journal, journal);
    crashAt('rebind-index-updated');
    atomicWriteJson(paths.state, toState);
    journal.phase = 'state-written';
    atomicWriteJson(paths.journal, journal);
    crashAt('rebind-state-written');
    removeFile(paths.journal);
    return { ok: true, storeId: state.storeId, profileName: facts.profileName, binding: toState.binding, revision: toState.identityRevision, planDigest };
  } finally { idx.close(); }
}

export function identitySummary(ctx) {
  const profile = openProfile(ctx);
  return {
    ok: true, storeId: profile.storeId, profileName: profile.ctx.profileName, home: profile.ctx.home,
    binding: profile.state.binding, identityRevision: profile.state.identityRevision,
    digest: profile.digest, statePath: profile.paths.state,
  };
}

export function listActiveIdentities(home) {
  const idx = ensureIdentityIndex(home);
  try { return listIdentities(idx, 'active'); } finally { idx.close(); }
}
