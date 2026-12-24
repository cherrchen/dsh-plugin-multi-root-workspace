import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canonicalPathWithin,
  isolatedStorePrivate,
} from '../../scripts/lib/certification-drivers/mandatory-capabilities.mjs'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'mrw-store-private-'))
  roots.push(root)
  return root
}

function directory(root: string, ...parts: string[]): string {
  const path = join(root, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

function linkDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

describe('canonicalPathWithin', () => {
  it.each([
    {
      name: 'drive-letter and path-component case',
      scratch: String.raw`c:\users\runneradmin\appdata\local\temp\dsh-scratch`,
      home: String.raw`C:\Users\RUNNERADMIN\AppData\Local\Temp\DSH-SCRATCH\HOME`,
    },
    {
      name: 'mixed separators',
      scratch: String.raw`C:\Users\runneradmin\AppData\Local\Temp\dsh-scratch`,
      home: 'C:/Users/runneradmin/AppData/Local/Temp/dsh-scratch/home',
    },
  ])('accepts equivalent Windows $name spellings', ({ scratch, home }) => {
    expect(canonicalPathWithin(home, scratch, 'win32')).toBe(true)
  })

  it('accepts a Windows 8.3 spelling after realpath expands it to the long name', () => {
    const shortScratch = String.raw`C:\Users\RUNNER~1\AppData\Local\Temp\dsh-scratch`
    const longHome = String.raw`C:\Users\runneradmin\AppData\Local\Temp\dsh-scratch\home`

    // On Windows, realpathSync.native(shortScratch) produces the long spelling.
    // The alias-directory case below exercises the same ordering with real fs
    // paths on every platform, without mocking the realpath boundary.
    const canonicalScratch = process.platform === 'win32'
      ? realpathSync.native(shortScratch)
      : String.raw`C:\Users\runneradmin\AppData\Local\Temp\dsh-scratch`
    expect(canonicalPathWithin(longHome, canonicalScratch, 'win32')).toBe(true)
  })

  it('accepts the Windows scratch root and drive root but rejects sibling prefixes and traversal', () => {
    const root = String.raw`C:\Users\runneradmin\AppData\Local\Temp\dsh-scratch`
    expect(canonicalPathWithin(root, root, 'win32')).toBe(true)
    expect(canonicalPathWithin(String.raw`C:\home`, 'c:\\', 'win32')).toBe(true)
    expect(canonicalPathWithin('C:\\', 'c:\\', 'win32')).toBe(true)
    expect(canonicalPathWithin(`${root}-backup\\home`, root, 'win32')).toBe(false)
    expect(canonicalPathWithin(`${root}\\..\\dsh-scratch-backup\\home`, root, 'win32')).toBe(false)
  })

  it('keeps POSIX comparisons case-sensitive and boundary-aware', () => {
    const root = '/tmp/dsh-scratch'
    expect(canonicalPathWithin(`${root}/home`, root, 'posix')).toBe(true)
    expect(canonicalPathWithin(`${root}/Home`, root, 'posix')).toBe(true)
    expect(canonicalPathWithin('/TMP/dsh-scratch/home', root, 'posix')).toBe(false)
    expect(canonicalPathWithin(`${root}-backup/home`, root, 'posix')).toBe(false)
    expect(canonicalPathWithin('/tmp/home', '/', 'posix')).toBe(true)
    expect(canonicalPathWithin('/', '/', 'posix')).toBe(true)
  })
})

describe('isolatedStorePrivate', () => {
  it('canonicalizes an outside-spelled home alias before comparing it to scratch', () => {
    const root = scratch()
    const scratchRoot = directory(root, 'scratch')
    const home = directory(scratchRoot, 'home')
    const alias = join(root, 'scratch-alias')
    linkDirectory(scratchRoot, alias)

    expect(canonicalPathWithin(
      realpathSync.native(join(alias, 'home')),
      realpathSync.native(scratchRoot),
    )).toBe(true)
    expect(isolatedStorePrivate(scratchRoot, join(alias, 'home'))).toBe(true)
    expect(home.startsWith(scratchRoot)).toBe(true)
  })

  it('rejects a home that is lexically inside scratch but resolves outside it', () => {
    const root = scratch()
    const scratchRoot = directory(root, 'scratch')
    const outside = directory(root, 'outside')
    const home = join(scratchRoot, 'home-alias')
    linkDirectory(outside, home)

    expect(isolatedStorePrivate(scratchRoot, home)).toBe(false)
  })

  it('fails for a missing home', () => {
    const scratchRoot = directory(scratch(), 'scratch')
    expect(isolatedStorePrivate(scratchRoot, join(scratchRoot, 'missing-home'))).toBe(false)
  })

  it('fails for a home outside scratch and a sibling-prefix home', () => {
    const root = scratch()
    const scratchRoot = directory(root, 'scratch')
    const outside = directory(root, 'outside')
    const sibling = directory(root, 'scratch-backup', 'home')

    expect(isolatedStorePrivate(scratchRoot, outside)).toBe(false)
    expect(isolatedStorePrivate(scratchRoot, sibling)).toBe(false)
  })

  it('fails when storage is a symlink escaping home', () => {
    const root = scratch()
    const scratchRoot = directory(root, 'scratch')
    const home = directory(scratchRoot, 'home')
    const outside = directory(root, 'outside')
    const storage = join(home, 'storages')
    linkDirectory(outside, storage)

    expect(isolatedStorePrivate(scratchRoot, home)).toBe(false)
  })

  it('fails when storage is a symlink to home itself', () => {
    const scratchRoot = directory(scratch(), 'scratch')
    const home = directory(scratchRoot, 'home')
    linkDirectory(home, join(home, 'storages'))

    expect(isolatedStorePrivate(scratchRoot, home)).toBe(false)
  })

  it('fails when home or storage is not a directory', () => {
    const scratchRoot = directory(scratch(), 'scratch')
    const homeFile = join(scratchRoot, 'home-file')
    writeFileSync(homeFile, 'not a directory\n')
    expect(isolatedStorePrivate(scratchRoot, homeFile)).toBe(false)

    const home = directory(scratchRoot, 'home')
    writeFileSync(join(home, 'storages'), 'not a directory\n')
    expect(isolatedStorePrivate(scratchRoot, home)).toBe(false)
  })

  it('accepts a valid isolated home when storage does not exist', () => {
    const scratchRoot = directory(scratch(), 'scratch')
    const home = directory(scratchRoot, 'home')
    expect(existsSync(join(home, 'storages'))).toBe(false)

    expect(isolatedStorePrivate(scratchRoot, home)).toBe(true)
  })

  it('accepts ordinary storage inside home without mocks', () => {
    const scratchRoot = directory(scratch(), 'scratch')
    const home = directory(scratchRoot, 'home')
    const storage = directory(home, 'storages')
    writeFileSync(join(storage, 'registry.json'), '{}\n')

    expect(realpathSync(storage)).toBe(join(realpathSync(home), 'storages'))
    expect(isolatedStorePrivate(scratchRoot, home)).toBe(true)
  })
})
