import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Duplex } from 'node:stream'
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls'
import { clientPskPlan, UPSTREAM_PSK_CIPHER } from '../../compat/ssh-stream-ciphers.ts'

const handshakeMs = 10_000

/**
 * Authenticate one relay child carrying a single Helper stream endpoint.
 * TLS-PSK binds the forwarded bytes to the per-stream capability; on loss the
 * fixed error never carries TLS internals or the key.
 * @param child - the spawned relay `ssh` child bridging stdio to the remote socket.
 * @param capability - the per-stream 256-bit key as hexadecimal.
 * @param signal - cancels authentication and governs the resulting stream's life.
 * @returns the authenticated paused stream; the caller owns its readable flow.
 */
export async function openWindowsSshStream(child: ChildProcessWithoutNullStreams, capability: string, signal: AbortSignal): Promise<TLSSocket> {
  let duplex: Duplex | undefined
  // Attach before any early return so an async spawn ENOENT cannot escape uncaught.
  child.on('error', () => duplex?.destroy(new Error('Windows SSH stream relay disconnected')))
  child.stderr.resume()
  try {
    signal.throwIfAborted()
    const plan = clientPskPlan()
    if (plan.kind === 'unsupported') throw new Error('Windows SSH stream TLS-PSK is unsupported on this runtime')
    // A buffered ciphertext tail may still be in stdout when the child exits;
    // the bridge only tears down on a hard spawn error, never on child 'close'.
    duplex = Duplex.from({ readable: child.stdout, writable: child.stdin })
    duplex.on('error', () => {})
    const ciphers = plan.kind === 'native' ? UPSTREAM_PSK_CIPHER : plan.ciphers
    let stream: TLSSocket
    try {
      stream = connect({
        socket: duplex, allowHalfOpen: true, ciphers,
        minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', rejectUnauthorized: true,
        pskCallback: () => ({ identity: 'dsh-stream', psk: Buffer.from(capability, 'hex') }),
        checkServerIdentity: () => undefined,
      } as ConnectionOptions & { allowHalfOpen?: boolean })
    } catch {
      throw new Error('Windows SSH stream authentication failed')
    }
    stream.on('error', () => {})
    const abort = (): void => { stream.destroy(new Error('Windows SSH stream relay disconnected')) }
    signal.addEventListener('abort', abort, { once: true })
    stream.once('close', () => { signal.removeEventListener('abort', abort); duplex?.destroy(); child.kill() })
    signal.throwIfAborted()
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          stream.off('secureConnect', secured)
          stream.off('error', failed)
          stream.off('close', failed)
          clearTimeout(timer)
        }
        const secured = (): void => { cleanup(); stream.disableRenegotiation(); stream.pause(); resolve() }
        const failed = (): void => { cleanup(); reject(new Error('Windows SSH stream authentication failed')) }
        const timer = setTimeout(failed, handshakeMs)
        timer.unref()
        stream.once('secureConnect', secured)
        stream.once('error', failed)
        stream.once('close', failed)
      })
    } catch (error) {
      stream.destroy()
      throw error
    }
    return stream
  } catch (error) {
    duplex?.destroy()
    child.kill()
    throw error
  }
}
