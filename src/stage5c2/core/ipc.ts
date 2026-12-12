// @ts-nocheck
/**
 * Framed, kernel-attested local IPC for the Stage 5C.2 Core.
 *
 * The transport itself is the package's own `src/authority/native*.ts`:
 * macOS LOCAL_PEERTOKEN + sandbox audit check, Linux SO_PEERCRED + live pidfd +
 * NoNewPrivs, Windows named-pipe token/SID/integrity attestation. This module
 * only adds the Core's NDJSON frame budget and exposes the attested peer facts
 * to the challenge-bound follower handshake.
 *
 * The peer policy has NO implicit default: every caller chooses whether a
 * sandbox-restricted peer is acceptable. Production callers use
 * `PEER_POLICY.strict`; the test harness may opt into `labChildren` explicitly.
 */
import type { Channel, Listener } from '../../authority/native.ts'
import { connectNative as connectNativeTransport, listenNative as listenNativeTransport } from '../../authority/native.ts'

export const MAX_FRAME = 1024 * 1024

export const PEER_POLICY = Object.freeze({
  /** Full kernel attestation: same UID, live PID, and not a sandboxed peer. */
  strict: (expectedUid: number) => ({ expectedUid: expectedUid ?? process.getuid(), requireUnrestricted: true }),
  /**
   * Explicitly relaxed sandbox dimension for the automated test harness only.
   * UID/PID attestation, challenge binding, profile/store/protocol and
   * capability checks remain strict. Never selected by product code.
   */
  labChildren: (expectedUid: number) => ({ expectedUid: expectedUid ?? process.getuid(), requireUnrestricted: false }),
})

export interface PeerPolicy {
  readonly expectedUid?: number
  readonly requireUnrestricted: boolean
}

export function requirePolicy(policy: unknown): PeerPolicy {
  if (policy === null || typeof policy !== 'object' || !('requireUnrestricted' in policy) || typeof policy.requireUnrestricted !== 'boolean') {
    throw new Error('an explicit peer policy {expectedUid, requireUnrestricted} is required')
  }
  return policy as PeerPolicy
}

function transportPolicy(policy: PeerPolicy) {
  return {
    ...(policy.expectedUid === undefined ? {} : { expectedUid: policy.expectedUid }),
    // Production names the relaxation positively; Core names the requirement.
    allowRestricted: policy.requireUnrestricted !== true,
  }
}

export async function connectNative(endpoint: string, policy: unknown): Promise<Channel> {
  const explicit = requirePolicy(policy)
  const channel = await connectNativeTransport(endpoint, transportPolicy(explicit))
  const peer = channel.peer
  const expected = explicit.expectedUid ?? process.getuid()
  if (peer?.uid !== undefined && peer.uid !== expected) {
    channel.destroy()
    const error = new Error('the authority endpoint belongs to a different user')
    error.code = 'ipc-refused'
    throw error
  }
  if (process.platform !== 'win32' && peer?.uid === undefined) {
    channel.destroy()
    const error = new Error('the authority endpoint did not attest a peer identity')
    error.code = 'ipc-refused'
    throw error
  }
  return channel
}

export async function listenNative(endpoint: string, accepted: (channel: Channel) => void, policy: unknown, rejected?: (error: unknown) => void): Promise<Listener> {
  const explicit = requirePolicy(policy)
  return await listenNativeTransport(endpoint, accepted, transportPolicy(explicit), rejected)
}

export function receive(channel: Channel, body: (value: unknown) => void) {
  let data = Buffer.alloc(0)
  channel.on('data', (chunk: Buffer) => {
    try {
      if (data.length + chunk.length > MAX_FRAME) throw new Error('IPC frame exceeds budget')
      data = Buffer.concat([data, chunk])
      for (;;) {
        const end = data.indexOf(10)
        if (end < 0) break
        const line = data.subarray(0, end)
        data = data.subarray(end + 1)
        body(JSON.parse(line.toString('utf8')))
      }
    } catch {
      channel.destroy()
    }
  })
}

export function send(channel: Channel, value: unknown) {
  const text = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(text) + (channel.writableLength ?? 0) > MAX_FRAME) {
    channel.destroy()
    return false
  }
  channel.write(text)
  return true
}
