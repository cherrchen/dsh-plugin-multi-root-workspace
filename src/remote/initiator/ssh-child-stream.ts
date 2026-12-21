/**
 * TLS-PSK authentication for one Helper stream carried by an SSH child's
 * stdio. The forwarded bytes are ciphertext for the Helper's own per-stream
 * PSK handshake; this module proves that peer before the caller may read or
 * write, and on loss it never exposes TLS internals or the key.
 *
 * One implementation serves both initiators: the Windows OpenSSH relay child
 * and the private WSL Bridge relay child are the same shape (a child whose
 * stdin/stdout carry one Helper stream endpoint).
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote/initiator/ssh-child-stream
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { Duplex } from 'node:stream'
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls'
import { clientPskPlan, UPSTREAM_PSK_CIPHER } from '../../compat/ssh-stream-ciphers.ts'

const handshakeMs = 10_000

/**
 * Authenticate one relay child carrying a single Helper stream endpoint.
 * @param child - the spawned relay `ssh` child bridging stdio to the remote socket.
 * @param capability - the per-stream 256-bit key as hexadecimal.
 * @param signal - cancels authentication and governs the resulting stream's life.
 * @param onLoss - reports an unexpected relay/TLS loss to the owning generation.
 * @returns the authenticated paused stream; the caller owns its readable flow.
 */
export async function openSshChildStream(child: ChildProcessWithoutNullStreams, capability: string, signal: AbortSignal, onLoss: () => void = () => {}): Promise<TLSSocket> {
  let duplex: Duplex | undefined
  let locallyClosing = false
  let lossReported = false
  const reportLoss = (): void => {
    if (lossReported || locallyClosing || signal.aborted) return
    lossReported = true
    try { onLoss() } catch { /* loss notification must not alter transport teardown */ }
  }
  // Attach before any early return so an async spawn ENOENT cannot escape uncaught.
  child.on('error', () => { reportLoss(); duplex?.destroy(new Error('SSH stream relay disconnected')) })
  child.once('exit', code => { if (code !== 0) reportLoss() })
  child.stderr.resume()
  try {
    signal.throwIfAborted()
    const plan = clientPskPlan()
    if (plan.kind === 'unsupported') throw new Error('SSH stream TLS-PSK is unsupported on this runtime')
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
      throw new Error('SSH stream authentication failed')
    }
    stream.on('error', () => { reportLoss() })
    const closable = stream as unknown as {
      end: (...args: unknown[]) => unknown
      destroy: (error?: Error) => unknown
    }
    const end = closable.end.bind(stream)
    closable.end = (...args: unknown[]) => { locallyClosing = true; return end(...args) }
    const destroy = closable.destroy.bind(stream)
    closable.destroy = (error?: Error) => {
      if (error === undefined) locallyClosing = true
      return destroy(error)
    }
    const abort = (): void => { destroy(new Error('SSH stream relay disconnected')) }
    signal.addEventListener('abort', abort, { once: true })
    stream.once('close', hadError => {
      signal.removeEventListener('abort', abort)
      // TLS completion only flushes ciphertext to the local pipe. SSH can
      // still be forwarding the last records when the peer half-closes first.
      if (!hadError && stream.readableEnded && stream.writableFinished && !signal.aborted) {
        if (child.exitCode !== null || child.signalCode !== null) return
        const timer = setTimeout(() => child.kill(), 5_000)
        timer.unref()
        child.once('close', () => clearTimeout(timer))
        return
      }
      duplex?.destroy()
      child.kill()
    })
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
        const failed = (): void => { cleanup(); reject(new Error('SSH stream authentication failed')) }
        const timer = setTimeout(failed, handshakeMs)
        timer.unref()
        stream.once('secureConnect', secured)
        stream.once('error', failed)
        stream.once('close', failed)
      })
    } catch (error) {
      if (!signal.aborted) reportLoss()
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
