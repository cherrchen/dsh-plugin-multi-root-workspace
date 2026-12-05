/**
 * Windows OpenSSH relay stream authentication.
 *
 * The implementation is the platform-neutral {@link openSshChildStream}: the
 * relay child's stdio carries one Helper stream endpoint on every initiator.
 * This module keeps the Windows-specific entry point name used by the control
 * adapter and its tests.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote/initiator/windows-openssh-stream
 */
export { openSshChildStream as openWindowsSshStream } from './ssh-child-stream.ts'
