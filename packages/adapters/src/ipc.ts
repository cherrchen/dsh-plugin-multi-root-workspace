/**
 * Native authenticated IPC transport adapter for the multi-root workspace
 * Authority (mrw-authority/2).
 *
 * {@link createNativeTransport} returns an {@link AuthorityTransport} that
 * listens on a Store-derived Unix socket (Darwin/Linux) or local named pipe
 * (Windows). Peers attach only after kernel attestation and a mutually
 * authenticated nonce transcript. Requests and replies are opaque to the transport; framing,
 * strict canonical JSON, sequence numbers, directional MACs, bounded pending
 * work and budget handling live here.
 *
 * The package is node-only and uses Node builtins plus the host-supplied Koffi
 * copy loaded lazily through the internal loader; it never statically imports
 * Koffi. Foreign platform requests fail with `native-unavailable`.
 */

/** Wire protocol version (2) and schema generation (1) accepted by this adapter. */
export { IPC_PROTOCOL, IPC_SCHEMA } from './ipc/protocol.ts'
/** Reports kernel peer attestation availability and host restriction honestly. */
export { nativeTransportAvailability } from './ipc/native.ts'
/** Availability diagnostic returned by {@link nativeTransportAvailability}. */
export type { TransportAvailability } from './ipc/native.ts'
/** Creates the native transport and derives the Store endpoint path. */
export { createNativeTransport, nativeTransportEndpoint } from './ipc/transport.ts'
/** Attach-time peer facts and the transport configuration type. */
export type { AttachPeer, NativeTransportConfig } from './ipc/transport.ts'
