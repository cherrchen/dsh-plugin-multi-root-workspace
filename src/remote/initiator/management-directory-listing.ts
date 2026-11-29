/** Bounded read-only SFTP directory browse shared by managed personal endpoints. */
import type { SftpClient } from '../sftp.ts'
import { directoryListingOf, type RemoteDirectoryListing } from '../personal/remote-paths.ts'
import { RemoteOperationError } from '../personal/operations.ts'

export async function browseManagementDirectories(
  client: Pick<SftpClient, 'init' | 'realpath' | 'readdir' | 'dispose'>,
  requested: string | undefined,
  signal: AbortSignal,
): Promise<RemoteDirectoryListing> {
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const close = (): void => { client.dispose() }
  try {
    lifetime.throwIfAborted()
    lifetime.addEventListener('abort', close, { once: true })
    await client.init()
    const resolved = await client.realpath(requested === undefined || requested.trim() === '' ? '.' : requested)
    const entries = await client.readdir(resolved)
    lifetime.throwIfAborted()
    return directoryListingOf(resolved, entries)
  } catch {
    throw new RemoteOperationError('remote-path-listing-failed', 'the SSH directory listing could not be completed')
  } finally {
    lifetime.removeEventListener('abort', close)
    close()
  }
}
