/** Win32 NTFS file handles: pure lexical guards plus a real-filesystem native
 * suite — stage/write/flush/read/state, no-replace publish, delete-on-close,
 * reparse and multi-link refusals. The native block runs real kernel I/O on a
 * temp NTFS directory; no platform mocks, no network. */
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkWindowsFileName, normalizeWindowsFilePath, openWindowsFileDirectory } from '../src/compat/windows-file-io.ts'
import { windowsOpenSshCommands, windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winfile-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('Windows file lexical guards', () => {
  it('rejects empty, traversal, separators, control and trailing space/dot names and DOS devices', () => {
    for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a:b', 'a<b', 'x?', 'x*', 'x|', 'x>', 'x"',
      'trail ', 'trail.', 'COM1', 'com1.txt', 'CONIN$', 'lpt3', 'AUX', 'NUL ', 'a\0b', 'bad\x01name', 'del\x7fname', 'COM\u00b9', 'LPT\u00b3', 'x'.repeat(256)]) {
      expect(() => checkWindowsFileName(name), JSON.stringify(name)).toThrow('Invalid local Windows path')
    }
    expect(() => checkWindowsFileName('x'.repeat(255))).not.toThrow()
    for (const name of ['file.txt', 'a.b.c', 'COM0', 'COM10', 'normal', '.hidden']) {
      expect(() => checkWindowsFileName(name), JSON.stringify(name)).not.toThrow()
    }
  })

  it('normalizes only canonical drive-absolute spellings', () => {
    expect(normalizeWindowsFilePath('C:/a/b.txt')).toBe('C:\\a\\b.txt')
    expect(normalizeWindowsFilePath('C:\\a\\')).toBe('C:\\a')
    expect(normalizeWindowsFilePath('C:\\\\')).toBe('C:\\')
    expect(normalizeWindowsFilePath('D:\\')).toBe('D:\\')
    for (const path of ['\\\\server\\share\\x', 'C:relative', 'C:\\a\\..\\b', 'C:\\a:b', '\\\\?\\C:\\x', '', 'C:\\a\\\\b', 'C:\\a\\\\', 'relative']) {
      expect(() => normalizeWindowsFilePath(path), JSON.stringify(path)).toThrow('Invalid local Windows path')
    }
  })
})

describe.skipIf(process.platform !== 'win32')('native NTFS file I/O', () => {
  it('pins the directory, stages, reads, states and publishes without replacing', () => {
    const root = tmp()
    const directory = openWindowsFileDirectory(root)
    try {
      expect(directory.path).toBe(normalizeWindowsFilePath(root))
      // The parent pin holds: renaming the held directory is refused while open.
      expect(() => renameSync(root, `${root}-moved`)).toThrow()

      writeFileSync(join(root, 'taken'), 'original')
      const stage = directory.createStage('stage.tmp')
      try {
        stage.write(Buffer.from('hello'), 0)
        stage.flush()
        const back = Buffer.alloc(16)
        expect(stage.read(back, 0)).toBe(5)
        expect(back.subarray(0, 5).toString()).toBe('hello')
        expect(stage.read(back, 2)).toBe(3)
        expect(back.subarray(0, 3).toString()).toBe('llo')
        const first = stage.state()
        const second = stage.state()
        expect(second).toMatchObject({
          size: 5n, links: 1,
          volumeSerial: first.volumeSerial, fileIndex: first.fileIndex,
          lastWrite: first.lastWrite, change: first.change,
        })
        // No-replace publish refuses an existing target and leaves it intact.
        expect(() => stage.renameNoReplace('taken')).toThrow()
        expect(readFileSync(join(root, 'taken')).toString()).toBe('original')
        stage.assertAt('stage.tmp')
        expect(() => stage.assertAt('other.tmp')).toThrow()
        stage.renameNoReplace('published')
        // A published name can never be silently deleted or renamed afterwards.
        expect(() => stage.renameNoReplace('published-again')).toThrow()
        expect(() => stage.removeOnClose()).toThrow()
      } finally {
        stage.close()
      }
      stage.close()
      expect(readFileSync(join(root, 'published')).toString()).toBe('hello')
      expect(existsSync(join(root, 'stage.tmp'))).toBe(false)
    } finally {
      directory.close()
    }
  })

  it('cleans up only the staged file and refuses to clobber an existing name', () => {
    const root = tmp()
    writeFileSync(join(root, 'keep'), 'keep')
    writeFileSync(join(root, 'occupied'), 'held')
    const directory = openWindowsFileDirectory(root)
    try {
      // CREATE_NEW never deletes or replaces the existing staging name.
      expect(() => directory.createStage('occupied')).toThrow()
      expect(readFileSync(join(root, 'occupied')).toString()).toBe('held')
      const doomed = directory.createStage('doomed.tmp')
      try {
        doomed.write(Buffer.from('x'), 0)
        doomed.removeOnClose()
      } finally {
        doomed.close()
      }
      expect(existsSync(join(root, 'doomed.tmp'))).toBe(false)
      expect(readFileSync(join(root, 'keep')).toString()).toBe('keep')
    } finally {
      directory.close()
    }
  })

  it('refuses junction directories, reparse children and multi-link sources; shares ordinary reads', () => {
    const root = tmp()
    const real = join(root, 'real')
    mkdirSync(real)
    writeFileSync(join(real, 'inner.txt'), 'inner')
    const junction = join(root, 'junction')
    symlinkSync(real, junction, 'junction')
    writeFileSync(join(root, 'hardlinked'), 'x')
    linkSync(join(root, 'hardlinked'), join(root, 'alias'))
    writeFileSync(join(root, 'source.txt'), 'data')
    const directory = openWindowsFileDirectory(root)
    try {
      // A junction as the final path refuses without being followed…
      expect(() => openWindowsFileDirectory(junction)).toThrow()
      // …and so does a path that only crosses it as an ancestor.
      expect(() => openWindowsFileDirectory(join(junction, 'inner.txt'))).toThrow()
      // A reparse point child is refused as a source handle.
      expect(() => directory.openRead('junction')).toThrow()
      // A multi-linked source is refused.
      expect(() => directory.openRead('alias')).toThrow()
      const source = directory.openRead('source.txt')
      try {
        // FILE_SHARE_READ: ordinary readers coexist with the source handle.
        expect(readFileSync(join(root, 'source.txt')).toString()).toBe('data')
        const buffer = Buffer.alloc(8)
        expect(source.read(buffer, 0)).toBe(4)
        expect(buffer.subarray(0, 4).toString()).toBe('data')
        expect(source.read(buffer, 2)).toBe(2)
        expect(buffer.subarray(0, 2).toString()).toBe('ta')
        source.assertAt('source.txt')
        expect(source.state().links).toBe(1)
        // Stage-only verbs are refused on a source handle.
        expect(() => source.write(Buffer.from('x'), 0)).toThrow()
        expect(() => source.flush()).toThrow()
        expect(() => source.renameNoReplace('renamed')).toThrow()
        expect(() => source.removeOnClose()).toThrow()
      } finally {
        source.close()
      }
    } finally {
      directory.close()
    }
  })

  it('refuses to publish or mark a staging object displaced by an external rename', () => {
    const root = tmp()
    const directory = openWindowsFileDirectory(root)
    try {
      const stage = directory.createStage('pending')
      try {
        stage.write(Buffer.from('pending'), 0)
        stage.flush()
        // The stage shares delete access, so an external rename displaces it;
        // the moved object must never be published or marked under its old name.
        renameSync(join(root, 'pending'), join(root, 'displaced'))
        expect(() => stage.renameNoReplace('target')).toThrow()
        expect(() => stage.removeOnClose()).toThrow()
      } finally {
        stage.close()
      }
      expect(existsSync(join(root, 'target'))).toBe(false)
      expect(readFileSync(join(root, 'displaced')).toString()).toBe('pending')
    } finally {
      directory.close()
    }
  })

  it('creates owner-protected private stores and refuses relaxed ACLs', () => {
    const root = tmp()
    // An ordinary inheriting directory is not a private store.
    const ordinary = join(root, 'ordinary')
    mkdirSync(ordinary)
    expect(() => openWindowsFileDirectory(ordinary, { requirePrivate: true })).toThrow(/private file security/)

    const directory = openWindowsFileDirectory(root)
    try {
      directory.createPrivateDirectory('private')
      // The create is exclusive — an existing child is never adopted.
      expect(() => directory.createPrivateDirectory('private')).toThrow()
      const privateDir = openWindowsFileDirectory(join(root, 'private'), { requirePrivate: true })
      try {
        const stage = privateDir.createStage('candidate')
        try {
          stage.write(Buffer.from('private'), 0)
          stage.flush()
          stage.renameNoReplace('secret')
        } finally {
          stage.close()
        }
        const source = privateDir.openRead('secret')
        try {
          const buffer = Buffer.alloc(8)
          expect(source.read(buffer, 0)).toBe(7)
          expect(buffer.subarray(0, 7).toString()).toBe('private')
        } finally {
          source.close()
        }
        // The owner reads the protected file through the ordinary Win32 path…
        expect(readFileSync(join(root, 'private', 'secret')).toString()).toBe('private')
        // …but one external grant to Everyone ends the private boundary even
        // though the file is still perfectly readable by permission.
        execFileSync(join(windowsSystem32(), 'icacls.exe'), [join(root, 'private', 'secret'), '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
        expect(() => privateDir.openRead('secret')).toThrow(/private file security/)
      } finally {
        privateDir.close()
      }
    } finally {
      directory.close()
    }
  })

  it('publishes a protected private-key file the Windows OpenSSH tools still accept', (context) => {
    const root = tmp()
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) context.skip('Windows OpenSSH Client is not installed')
    const fixtureKey = join(root, 'fixture-key')
    execFileSync(keygen, ['-t', 'ed25519', '-N', '', '-f', fixtureKey], { stdio: 'ignore' })
    const keyBytes = readFileSync(fixtureKey)
    const directory = openWindowsFileDirectory(root)
    try {
      directory.createPrivateDirectory('keystore')
      const privateDir = openWindowsFileDirectory(join(root, 'keystore'), { requirePrivate: true })
      try {
        const stage = privateDir.createStage('key.tmp')
        try {
          stage.write(keyBytes, 0)
          stage.flush()
          stage.renameNoReplace('id_fixture')
        } finally {
          stage.close()
        }
        const destination = join(root, 'keystore', 'id_fixture')
        const derived = execFileSync(keygen, ['-y', '-f', destination], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 })
        const fields = (text: string): string[] => text.trim().split(/\s+/u).slice(0, 2)
        expect(fields(derived)).toEqual(fields(readFileSync(`${fixtureKey}.pub`, 'utf8')))
      } finally {
        privateDir.close()
      }
    } finally {
      directory.close()
    }
  })

  it('private deletion requires protection, honors shared readers, and is idempotent', () => {
    const root = tmp()
    const ordinary = openWindowsFileDirectory(root)
    try {
      expect(() => ordinary.removePrivate('absent')).toThrow()
      ordinary.createPrivateDirectory('private')
    } finally {
      ordinary.close()
    }

    const privateDir = openWindowsFileDirectory(join(root, 'private'), { requirePrivate: true })
    let source: ReturnType<typeof privateDir.openRead> | undefined
    try {
      const publish = (name: string, text: string): void => {
        const stage = privateDir.createStage(`${name}.stage`)
        try {
          stage.write(Buffer.from(text), 0)
          stage.flush()
          stage.renameNoReplace(name)
        } finally {
          stage.close()
        }
      }
      publish('secret', 'secret-bytes')
      publish('disposable', 'discard')
      const stateOf = (name: string): ReturnType<ReturnType<typeof privateDir.openRead>['state']> => {
        const file = privateDir.openRead(name)
        try {
          return file.state()
        } finally {
          file.close()
        }
      }
      const secretState = stateOf('secret')
      const disposableState = stateOf('disposable')

      expect(() => privateDir.removePrivate('disposable', secretState)).toThrow(/replaced/)
      expect(readFileSync(join(root, 'private', 'disposable')).toString()).toBe('discard')
      privateDir.removePrivate('disposable', disposableState)
      expect(existsSync(join(root, 'private', 'disposable'))).toBe(false)
      expect(readFileSync(join(root, 'private', 'secret')).toString()).toBe('secret-bytes')
      expect(() => privateDir.removePrivate('disposable')).not.toThrow()

      source = privateDir.openRead('secret')
      expect(() => privateDir.removePrivate('secret')).toThrow()
      expect(readFileSync(join(root, 'private', 'secret')).toString()).toBe('secret-bytes')

      const target = join(root, 'private', 'secret')
      const icacls = join(windowsSystem32(), 'icacls.exe')
      let relaxedWhileHeld = true
      try {
        execFileSync(icacls, [target, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
      } catch {
        relaxedWhileHeld = false
      }
      if (relaxedWhileHeld) {
        expect(() => source!.assertPrivate()).toThrow(/private file security/)
        source.close()
        source = undefined
      } else {
        source.close()
        source = undefined
        execFileSync(icacls, [target, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
        expect(() => privateDir.openRead('secret')).toThrow(/private file security/)
      }
      expect(() => privateDir.removePrivate('secret')).toThrow()
      expect(readFileSync(target).toString()).toBe('secret-bytes')
    } finally {
      source?.close()
      privateDir.close()
    }
  })

  it('refuses operations on closed handles, and refuses to close while children live', () => {
    const root = tmp()
    const directory = openWindowsFileDirectory(root)
    writeFileSync(join(root, 'a'), 'a')
    const source = directory.openRead('a')
    // The directory cannot be closed out from under a live file handle.
    expect(() => directory.close()).toThrow()
    source.close()
    expect(() => source.read(Buffer.alloc(1), 0)).toThrow()
    source.close()
    directory.close()
    expect(() => directory.openRead('a')).toThrow()
    directory.close()
  })
})
