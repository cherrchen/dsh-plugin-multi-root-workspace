/**
 * Handshake key schedule and transcript authentication for mrw-authority/2.
 *
 * The term key derives from the protected install key and binds the Store and
 * authority generation. Directional session keys derive from the term key and
 * both 32-byte nonces. Each side proves the canonical transcript with an
 * HMAC-SHA256 under an independent direction label and constant-time compare.
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Hash } from '@dsh-plugin-multi-root-workspace/domain'
import {
  IPC_PROTOCOL,
  IPC_SCHEMA,
  canonicalJson,
  directionLabel,
  type Direction,
  type WireIdentity,
  type WireProfile,
} from './protocol.ts'

/** Bytes of one handshake nonce. */
export const NONCE_BYTES = 32
/** Bytes of term, session and proof keys. */
export const KEY_BYTES = 32

/**
 * Generates one 32-byte handshake nonce as lowercase hexadecimal.
 *
 * @returns 64 lowercase hexadecimal characters
 */
export function createNonce(): string {
  return randomBytes(NONCE_BYTES).toString('hex')
}

/**
 * Derives the term key from the install key, Store id and generation.
 *
 * The HKDF salt is UTF-8(store) || 0x00 || UTF-8(gen) and the info string is
 * `mrw-authority/2 term`.
 *
 * @param installKey protected install key bytes
 * @param store Store locator string
 * @param gen canonical generation string
 * @returns 32-byte term key
 */
export function deriveTermKey(installKey: Buffer, store: string, gen: string, binding: string | null = null): Buffer {
  const salt = Buffer.concat([Buffer.from(store, 'utf8'), Buffer.from([0]), Buffer.from(gen, 'utf8')])
  const info = binding === null ? 'mrw-authority/2 term' : 'mrw-authority/2 term profile:' + binding
  return Buffer.from(hkdfSync('sha256', installKey, salt, Buffer.from(info, 'utf8'), KEY_BYTES))
}

/** Directional session keys derived for one handshake. */
export type SessionKeys = {
  readonly clientToServer: Buffer
  readonly serverToClient: Buffer
}

/**
 * Derives the two directional session keys from the term key and both nonces.
 *
 * The HKDF salt is the client nonce followed by the server nonce; the info
 * strings are the direction labels `client->server` and `server->client`.
 *
 * @param termKey term key from {@link deriveTermKey}
 * @param nonceClient client nonce hex
 * @param nonceServer server nonce hex
 * @returns directional session keys
 */
export function deriveSessionKeys(termKey: Buffer, nonceClient: string, nonceServer: string): SessionKeys {
  const salt = Buffer.concat([Buffer.from(nonceClient, 'hex'), Buffer.from(nonceServer, 'hex')])
  const clientToServer = Buffer.from(hkdfSync('sha256', termKey, salt, directionLabel('client'), KEY_BYTES))
  const serverToClient = Buffer.from(hkdfSync('sha256', termKey, salt, directionLabel('server'), KEY_BYTES))
  return { clientToServer, serverToClient }
}

/** Every value bound by the canonical handshake transcript. */
export type TranscriptInput = {
  readonly store: string
  readonly gen: string
  readonly nonceClient: string
  readonly nonceServer: string
  readonly profile: WireProfile
  readonly health: string
  readonly client: WireIdentity
  readonly server: WireIdentity
}

/**
 * Builds the canonical transcript bytes both sides authenticate.
 *
 * The transcript is canonical sorted-key JSON over protocol, schema, Store,
 * generation, both nonces, the full profile, health, both process instances
 * and each side's host run, artifact, activation and install identity.
 *
 * @param input handshake values
 * @returns canonical UTF-8 transcript bytes
 */
export function transcriptBytes(input: TranscriptInput): Buffer {
  const canonical = canonicalJson({
    protocol: IPC_PROTOCOL,
    schema: IPC_SCHEMA,
    store: input.store,
    gen: input.gen,
    nonceClient: input.nonceClient,
    nonceServer: input.nonceServer,
    profile: input.profile,
    health: input.health,
    client: input.client,
    server: input.server,
  })
  return Buffer.from(canonical, 'utf8')
}

/**
 * Computes one side's transcript proof under the term key.
 *
 * The MAC input is the direction label followed by the canonical transcript.
 *
 * @param termKey term key
 * @param role side that produces the proof
 * @param transcript canonical transcript bytes
 * @returns 64 lowercase hexadecimal characters
 */
export function handshakeProof(termKey: Buffer, role: Direction, transcript: Buffer): string {
  return createHmac('sha256', termKey).update(directionLabel(role)).update(transcript).digest('hex')
}

/**
 * Verifies the peer's transcript proof in constant time.
 *
 * @param termKey term key
 * @param role side expected to have produced the proof
 * @param transcript canonical transcript bytes
 * @param proofHex received proof hex
 * @returns true when the proof matches
 */
export function verifyHandshakeProof(termKey: Buffer, role: Direction, transcript: Buffer, proofHex: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(proofHex)) return false
  const expected = createHmac('sha256', termKey).update(directionLabel(role)).update(transcript).digest()
  return timingSafeEqual(expected, Buffer.from(proofHex, 'hex'))
}

/**
 * Derives the connection binding hash passed to `verifyAttach` and recorded on
 * the accepted channel peer.
 *
 * @param transcript canonical transcript bytes
 * @returns 64 lowercase hexadecimal characters
 */
export function transcriptBinding(transcript: Buffer): Hash {
  const digest = createHash('sha256').update('mrw-authority/2 binding\0').update(transcript).digest('hex')
  return digest as Hash
}
