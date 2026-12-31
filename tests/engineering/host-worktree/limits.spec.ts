import { mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createNodeLocalFilesPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { installedFileLimit } from '../../../src/production/managed-directory.ts'

// Supply directory entries only. The actual Node port decides both limits.
const entries = vi.hoisted(() => vi.fn())
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), readdir: entries,
}))

it('matches the installed listing, text and window limits to Node port denials', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'files-limits-')))
  try {
    const port = createNodeLocalFilesPort({ followSymlinks: false })
    const directory = { path: root, rootPath: root, requestedPath: root, relative: [] as string[] }
    const rows = Array.from({ length: 5001 }, (_, i) => ({
      name: String(i), isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true,
    }))
    entries.mockResolvedValueOnce(rows.slice(1)).mockResolvedValueOnce(rows)
    expect((await port.list(directory)).ok).toBe(true)
    const listing = await port.list(directory)
    expect(listing.ok).toBe(false)
    if (!listing.ok) {
      expect(installedFileLimit('list', listing.error)).toBe(5000)
      expect(installedFileLimit('text', listing.error)).toBeUndefined()
      expect(installedFileLimit('window', listing.error)).toBeUndefined()
    }

    const path = join(root, 'text')
    writeFileSync(path, 'ab')
    const file = { path, rootPath: root, requestedPath: path, relative: ['text'] }
    const ceiling = 64 * 1024 * 1024
    truncateSync(path, ceiling + 1)
    const text = await port.read(file)
    expect(text.ok).toBe(false)
    if (!text.ok) {
      expect(installedFileLimit('text', text.error)).toBe(ceiling)
      expect(installedFileLimit('list', text.error)).toBeUndefined()
      expect(installedFileLimit('window', text.error)).toBeUndefined()
    }
    truncateSync(path, 2)
    expect((await port.readBytes({ ...file, offset: ceiling - 1, length: 1 })).ok).toBe(true)
    const window = await port.readBytes({ ...file, offset: ceiling, length: 1 })
    expect(window.ok).toBe(false)
    if (!window.ok) {
      expect(installedFileLimit('window', window.error)).toBe(ceiling)
      expect(installedFileLimit('list', window.error)).toBeUndefined()
      expect(installedFileLimit('text', window.error)).toBeUndefined()
    }
    expect(installedFileLimit('text', {
      code: 'file-too-large', message: 'the file grew beyond the byte ceiling',
    })).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
