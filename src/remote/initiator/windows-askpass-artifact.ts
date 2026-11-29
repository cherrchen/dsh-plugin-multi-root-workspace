/** Pinned package-owned Windows Askpass artifact. The executable is never
 * resolved through PATH and is loaded only when encrypted-key import is used. */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { CredentialError } from '../personal/credentials.ts'

const LIMIT = 64 * 1024
const SHA256 = '581492f3a40672767d545c3b688945f7945f52282cbb75019115d4e8cfb303d2'

const failed = (): CredentialError => new CredentialError('credential-import-failed', 'the private key or passphrase was rejected')

export function readWindowsAskpassArtifact(): Buffer {
  try {
    const require = createRequire(import.meta.url)
    const root = dirname(require.resolve('@dsh-electron/dsh-plugin-multi-root-workspace/package.json'))
    const path = join(root, 'runtime', 'windows-askpass', 'askpass.exe')
    if (basename(path) !== 'askpass.exe') throw failed()
    const handle = openSync(path, 'r')
    try {
      const size = fstatSync(handle).size
      if (size < 1 || size > LIMIT) throw failed()
      const bytes = Buffer.alloc(size)
      let offset = 0
      while (offset < bytes.length) {
        const count = readSync(handle, bytes, offset, bytes.length - offset, offset)
        if (count <= 0) throw failed()
        offset += count
      }
      if (createHash('sha256').update(bytes).digest('hex') !== SHA256) throw failed()
      return bytes
    } finally {
      closeSync(handle)
    }
  } catch (error) {
    if (error instanceof CredentialError) throw error
    throw failed()
  }
}
