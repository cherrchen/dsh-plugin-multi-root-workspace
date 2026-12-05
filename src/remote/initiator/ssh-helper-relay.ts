/**
 * The fixed remote relay that carries one Helper stream endpoint over an SSH
 * child's stdio.
 *
 * Why a relay and not OpenSSH local forwarding: this plugin's managed
 * `ssh_config` projection deliberately disables every forwarding kind
 * (`ClearAllForwardings yes`) and multiplexing (`ControlMaster no`) — that is
 * the user-visible Link posture and it stays unchanged. A direct remote
 * command needs neither, so Helper process I/O can work under the exact Link
 * posture without widening any server-side forwarding permission.
 *
 * The remote side is a fixed Node one-liner, never a shell, never a path or
 * command from the model: the Helper's own per-stream TLS-PSK handshake runs
 * over these bytes, so the relay only transports ciphertext. The Helper root
 * and endpoint must be normalized absolute POSIX paths and the endpoint must
 * sit directly under the verified Helper root.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote/initiator/ssh-helper-relay
 */

const CONTROL_CHARACTER = /\p{Cc}/u

/** Quote one argument for the remote POSIX shell OpenSSH uses for a command line. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'" + String.fromCharCode(92) + "''")}'`
}

/** A normalized absolute POSIX path: no empty, `.` or `..` segment and no control characters. */
export function normalizedAbsolutePath(value: string): boolean {
  return value.startsWith('/') && !CONTROL_CHARACTER.test(value)
    && value.split('/').slice(1).every(part => part !== '' && part !== '.' && part !== '..')
}

/**
 * The remote Node relay: connect to the Helper's Unix stream socket and wire it
 * to this child's stdio with half-close propagation in both directions.
 */
export const SSH_HELPER_RELAY_SOURCE = [
  "const { createConnection } = require('node:net')",
  'const socket = createConnection({ path: process.argv[1], allowHalfOpen: true })',
  'const fail = () => { socket.destroy(); process.stdin.destroy(); process.exitCode = 1 }',
  "socket.on('error', fail); process.stdin.on('error', fail); process.stdout.on('error', fail)",
  "socket.once('end', () => process.stdout.end()); socket.once('close', () => process.stdin.destroy())",
  'process.stdin.pipe(socket); socket.pipe(process.stdout)',
].join('; ')

/**
 * The exact remote command that bridges one Helper stream endpoint to stdio.
 * @param input - verified Helper root, endpoint path and the absolute remote Node.
 * @returns the single-quoted remote command line for one SSH child.
 */
export function sshHelperRelayCommand(input: {
  readonly node: string
  readonly root: string
  readonly path: string
}): string {
  if (!normalizedAbsolutePath(input.node) || !normalizedAbsolutePath(input.root)
    || !normalizedAbsolutePath(input.path) || !input.path.startsWith(`${input.root}/`)) {
    throw new Error('SSH Helper returned an invalid stream path')
  }
  return [input.node, '--disable-sigusr1', '-e', SSH_HELPER_RELAY_SOURCE, '--', input.path].map(shellQuote).join(' ')
}
