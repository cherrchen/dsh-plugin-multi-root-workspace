// @ts-nocheck
/**
 * Kernel lease + attested-IPC facade for the Stage 5C.2 Core.
 *
 * This is the production adapter, not the Round 4 Lab fixture: the lease is the
 * package's own cross-platform RegistryAuthorityLease and the transport is the
 * package's kernel-attested local IPC (src/authority/native*.ts). The peer
 * policy has no implicit default: every listener/connector must state whether a
 * sandbox-restricted peer is acceptable.
 */
import { CoreError } from './errors.ts';
import { RegistryAuthorityLease, loadFlock } from '../../registry-lease.ts';
import { connectNative, listenNative, receive, send } from './ipc.ts';

/** The host addon's flock surface used by one-shot legacy/fork locks. */
export { loadFlock };
export { connectNative, listenNative, receive, send };

export class LeaseContendedError extends Error {
  constructor(lockPath) {
    super('the authority lease is held by another live process (' + lockPath + ')');
    this.name = 'LeaseContendedError';
    this.code = 'owner-active';
    this.lockPath = lockPath;
  }
}

/**
 * Owner-lifetime kernel lease over the package's RegistryAuthorityLease. The
 * wrapper exists only to give the Core its stable `owner-active` refusal code
 * and the identity/liveIdentity pair the transaction fence re-checks.
 */
export class AuthorityLease {
  constructor(held) {
    this.held = held;
    this.released = false;
  }

  static async acquire(lockPath) {
    try {
      return new AuthorityLease(await RegistryAuthorityLease.acquire(lockPath));
    } catch (error) {
      if (error?.code === 'registry-contended' || error?.name === 'RegistryLeaseContendedError') {
        throw new LeaseContendedError(lockPath);
      }
      throw error;
    }
  }

  identity() {
    return this.held.identity();
  }

  liveIdentity() {
    return this.held.liveIdentity();
  }

  async release() {
    if (this.released) return;
    this.released = true;
    await this.held.release();
  }
}

export const PEER_POLICY = Object.freeze({
  /** Full kernel attestation: same UID, live PID, and not a sandboxed peer. */
  strict: (expectedUid) => ({ expectedUid: expectedUid ?? process.getuid(), requireUnrestricted: true }),
  /**
   * Lab lane: kernel UID + live-PID attestation, sandbox flag not required.
   * This is required because DSH sandboxes Lab child processes (measured:
   * sandbox_check_by_audit_token != 0). The ONLY relaxation is the sandbox
   * flag; UID/PID attestation, challenge binding, profile/store/protocol and
   * capability checks remain strict. Recorded as a lane limitation in SP-27.md.
   */
  labChildren: (expectedUid) => ({ expectedUid: expectedUid ?? process.getuid(), requireUnrestricted: false }),
});

export function requirePolicy(policy) {
  if (policy === null || typeof policy !== 'object' || typeof policy.requireUnrestricted !== 'boolean') {
    throw new CoreError('invalid-argument', 'an explicit peer policy {expectedUid, requireUnrestricted} is required');
  }
  return policy;
}
