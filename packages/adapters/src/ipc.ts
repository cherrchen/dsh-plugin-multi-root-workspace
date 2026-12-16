/**
 * Native authenticated IPC transport adapter for the multi-root workspace
 * Authority (mrw-authority/2).
 *
 * {@link createNativeTransport} returns an {@link AuthorityTransport} that
 * listens on a Store-derived Unix socket inside a private endpoint directory and
 * attaches peers only after kernel peer attestation and a mutually authenticated
 * nonce transcript. Requests and replies are opaque to the transport; framing,
 * strict canonical JSON, sequence numbers, directional MACs, bounded pending
 * work and budget handling live here.
 *
 * The package is node-only and uses Node builtins plus the host-supplied Koffi
 * copy loaded lazily through the internal loader; it never statically imports
 * Koffi. Only Darwin and Linux POSIX hosts are implemented; Windows returns an
 * explicit `native-unavailable` denial.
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
