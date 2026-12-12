// @ts-nocheck
/**
 * Round 4 shared Core error taxonomy (SP-27).
 *
 * Every refusal is an explicit CoreError with a stable machine code so the
 * downstream consumers (SP-26 lifecycle, SP-28 TUI) never branch on message
 * text. Codes are documented in ../API.md and are part of the shared contract.
 */

export class CoreError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.detail = detail;
  }
}

export function fail(code, message, detail) {
  throw new CoreError(code, message, detail);
}

export function assert(condition, code, message, detail) {
  if (!condition) throw new CoreError(code, message, detail);
}

const BUSY_CODES = new Set(['index-busy', 'authority-busy', 'sqlite-busy']);

export function isBusy(error) {
  return error && (BUSY_CODES.has(error.code) || /busy|locked/i.test(String(error.message ?? '')));
}

/** Map any thrown value to a stable JSON-serializable refusal record. */
export function toRefusal(error) {
  if (error instanceof CoreError) {
    return { ok: false, code: error.code, message: error.message, detail: error.detail ?? {} };
  }
  const code = error && error.code ? String(error.code) : 'core-error';
  return { ok: false, code, message: String((error && error.message) || error) };
}

export const ErrorCodes = Object.freeze({
  // host context / identity
  hostContextMissing: 'host-context-missing',
  homeNotTrusted: 'home-not-trusted',
  contextMissing: 'context-missing',
  contextInvalid: 'context-invalid',
  contextUntrusted: 'context-untrusted',
  contextBindingMismatch: 'context-binding-mismatch',
  identityMissing: 'identity-missing',
  identityChanged: 'identity-changed',
  identityPathChanged: 'identity-path-changed',
  identityIncomplete: 'identity-incomplete',
  identityCorrupt: 'identity-corrupt',
  identityRecoveryRequired: 'identity-recovery-required',
  profileNameMismatch: 'profile-name-mismatch',
  identityRecoveryConflict: 'identity-recovery-conflict',
  identityStoresAuthorization: 'identity-stores-authorization',
  alreadyInitialized: 'already-initialized',
  initInProgress: 'init-in-progress',
  indexMissing: 'index-missing',
  indexCorrupt: 'index-corrupt',
  indexIncomplete: 'index-incomplete',
  indexReplaced: 'index-replaced',
  indexMismatch: 'index-mismatch',
  indexUnknownStore: 'index-unknown-store',
  duplicateBinding: 'duplicate-binding',
  duplicateStoreId: 'duplicate-store-id',
  rebindUnconfirmed: 'rebind-unconfirmed',
  rebindConfirmationInvalid: 'rebind-confirmation-invalid',
  copyIsNotRename: 'copy-is-not-rename',
  caseOnlyRenameUnconfirmed: 'case-only-rename-unconfirmed',
  symlinkProfile: 'symlink-profile',
  // authority
  authorityMissing: 'authority-missing',
  authorityBusy: 'authority-busy',
  authorityChanged: 'authority-changed',
  authorityStopping: 'authority-stopping',
  authorityUnavailable: 'authority-unavailable',
  ownerActive: 'owner-active',
  ownerStaleLivePid: 'owner-stale-live-pid',
  lockReplaced: 'lock-replaced',
  lockMissing: 'lock-missing',
  walMissing: 'wal-missing',
  dbReplaced: 'db-replaced',
  dbSchemaUnsupported: 'db-schema-unsupported',
  protocolMismatch: 'protocol-mismatch',
  invalidHandle: 'invalid-handle',
  handleDisposed: 'handle-disposed',
  capabilityRequired: 'capability-required',
  capabilityInvalid: 'capability-invalid',
  capabilityScopeMismatch: 'capability-scope-mismatch',
  capabilityExpired: 'capability-expired',
  capabilityUsed: 'capability-used',
  reservedFieldRefused: 'reserved-field-refused',
  migrationPending: 'migration-pending',
  notGranted: 'not-granted',
  redirected: 'redirected',
  invalidArgument: 'invalid-argument',
  // IPC / follower
  ipcRefused: 'ipc-refused',
  ipcProtocolViolation: 'ipc-protocol-violation',
  ipcHandshakeFailed: 'ipc-handshake-failed',
  crossProfileRefused: 'cross-profile-refused',
  crossStoreRefused: 'cross-store-refused',
  followerCannotAcquire: 'follower-cannot-acquire',
  unknownOp: 'unknown-op',
  // fork / migration
  snapshotMissing: 'snapshot-missing',
  snapshotInvalid: 'snapshot-invalid',
  targetNotEmpty: 'target-not-empty',
  forkUnconfirmed: 'fork-unconfirmed',
  forkPlanMissing: 'fork-plan-missing',
  forkCancelled: 'fork-cancelled',
  forkTargetContainsStore: 'fork-target-contains-store',
  forkRecoveryConflict: 'fork-recovery-conflict',
  snapshotStoreMismatch: 'snapshot-store-mismatch',
  legacySourceMissing: 'legacy-source-missing',
  legacySourceInvalid: 'legacy-source-invalid',
  legacySourceChanged: 'legacy-source-changed',
  legacyFrozen: 'legacy-frozen',
  legacyConflict: 'legacy-conflict',
  repairUnconfirmed: 'repair-unconfirmed',
  repairRefused: 'repair-refused',
});
