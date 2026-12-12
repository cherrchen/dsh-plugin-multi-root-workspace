// @ts-nocheck
/**
 * Host-issued UI capabilities (SP-27B/AU-09, SP-27C/FK-02).
 *
 * Authorization mutations require a capability minted by the host lifecycle
 * layer (stand-in: bin/host-bootstrap.mjs), not by the caller. This separates
 * "the UI/user asked for this" from "an agent/tool call asked for this" at the
 * API boundary, and binds each capability to store + profile + operation set +
 * optional plan digest. Under the D04 trusted same-UID host model this is a
 * process/capability boundary, not an OS-privilege boundary against arbitrary
 * same-UID malware; API.md states that limitation explicitly.
 */
import { join } from 'node:path';
import { CoreError, assert } from './errors.ts';
import {
  assertPrivateFile, atomicWriteJson, fileExists, lstatSafe, nowIso, randomToken, readJsonStrict, sha256Hex,
} from './util.ts';
import { capabilitiesDir } from './context.ts';

export const CAPABILITY_SCHEMA = 1;
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Operations that change authorization or host state. A capability for any of
 * them MUST carry a plan digest, and the validating call MUST present the same
 * digest. Round 4 shipped with `planDigest` optional; Stage 5C.2 closes that:
 * an unbound capability is never accepted for a mutation.
 */
export const PLAN_BOUND_OPS = Object.freeze([
  'grant-root', 'revoke-root', 'set-setting', 'migrate-legacy-v1', 'migrate-registry-v1',
  'rebind', 'fork-confirm', 'repair-lock', 'confirm-reinstall',
]);

const capabilityPath = (home, token) => join(capabilitiesDir(home), token + '.json');

export function issueCapability(home, { kind, storeId, profileName, ops, planDigest = null, ttlMs = 10 * 60 * 1000, oneShot = false, issuedBy = 'host' }) {
  assert(typeof kind === 'string' && kind !== '', 'invalid-argument', 'capability kind is required');
  assert(Array.isArray(ops) && ops.length > 0, 'invalid-argument', 'capability ops are required');
  for (const op of ops) {
    if (PLAN_BOUND_OPS.includes(op)) {
      assert(typeof planDigest === 'string' && /^[a-f0-9]{64}$/.test(planDigest), 'capability-invalid',
        'a capability for ' + op + ' must carry the exact 64-hex plan digest', { op, planDigest: planDigest ?? null });
    }
  }
  const token = randomToken(24);
  const record = {
    schema: CAPABILITY_SCHEMA,
    token,
    kind,
    storeId: storeId ?? null,
    profileName: profileName ?? null,
    ops: [...new Set(ops)],
    planDigest,
    oneShot: oneShot === true,
    used: false,
    issuedBy,
    issuedAt: nowIso(),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
  atomicWriteJson(capabilityPath(home, token), record, 0o600);
  return token;
}

export function inspectCapability(home, token) {
  if (typeof token !== 'string' || !TOKEN.test(token)) return null;
  const path = capabilityPath(home, token);
  if (!fileExists(path)) return null;
  try {
    if (lstatSafe(path)?.isSymbolicLink()) return null;
    assertPrivateFile(path, { mode: 0o600 });
  } catch { return null; }
  try { return readJsonStrict(path); } catch { return null; }
}

/**
 * Validate (and for one-shot capabilities consume) a capability for one
 * operation. Throws a stable refusal; never returns a boolean shortcut.
 */
export function requireCapability(home, token, { op, storeId, profileName, planDigest = null, consume: _consume = false }) {
  const record = inspectCapability(home, token);
  if (record === null) throw new CoreError('capability-required', 'a host-issued capability is required for this mutation');
  assert(record.schema === CAPABILITY_SCHEMA, 'capability-invalid', 'unsupported capability schema');
  assert(record.used !== true, 'capability-used', 'this capability was already consumed');
  assert(Date.parse(record.expiresAt) > Date.now(), 'capability-expired', 'this capability has expired', { expiresAt: record.expiresAt });
  assert(Array.isArray(record.ops) && record.ops.includes(op), 'capability-scope-mismatch',
    'the capability does not grant this operation', { granted: record.ops, requested: op });
  if (record.storeId !== null) assert(record.storeId === storeId, 'capability-scope-mismatch', 'the capability belongs to another store');
  if (record.profileName !== null) assert(record.profileName === profileName, 'capability-scope-mismatch', 'the capability belongs to another profile');
  if (PLAN_BOUND_OPS.includes(op)) {
    assert(typeof planDigest === 'string' && /^[a-f0-9]{64}$/.test(planDigest), 'capability-scope-mismatch',
      'this mutation requires an exact plan digest', { op });
    assert(typeof record.planDigest === 'string' && record.planDigest === planDigest, 'capability-scope-mismatch',
      'the capability is not bound to this plan', { op });
  } else if (record.planDigest !== null) {
    assert(planDigest !== null && record.planDigest === planDigest, 'capability-scope-mismatch',
      'the capability is not bound to this plan');
  }
  // FR-02: consumption is DB-atomic inside the business transaction. The
  // capability FILE stays host-owned token material; its `used` flag is not a
  // decision source (a tampered flag cannot re-authorize; the DB row cannot be
  // duplicated by another process).
  return {
    kind: record.kind, ops: record.ops, oneShot: record.oneShot === true,
    planDigest: record.planDigest ?? null, tokenDigest: capabilityDigest(token), record,
  };
}

/**
 * Consume a one-shot capability inside the caller's already-open SQLite
 * transaction. The unique primary key is the atomicity primitive: exactly one
 * process can insert the digest, and the insert commits/rolls back together
 * with the business mutation (FR-02).
 */
export function consumeCapabilityInTransaction(db, { tokenDigest, op, requestId = null, planDigest = null, kind = 'ui', tokenKind = null }) {
  if (typeof tokenDigest !== 'string' || tokenDigest === '') {
    throw new CoreError('capability-invalid', 'a consumed capability requires its token digest');
  }
  try {
    db.prepare('INSERT INTO capability_consumptions (digest, kind, op, plan_digest, token_kind, consumed_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(tokenDigest, kind, op, planDigest ?? null, tokenKind ?? kind, nowIso(), requestId ?? null);
  } catch (error) {
    if (/UNIQUE constraint failed/i.test(String(error && error.message))) {
      throw new CoreError('capability-used', 'this capability was already consumed', { op });
    }
    throw error;
  }
}

export const capabilityDigest = (token) => sha256Hex('capability:' + token);
