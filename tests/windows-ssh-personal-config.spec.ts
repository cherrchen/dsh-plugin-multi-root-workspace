/**
 * Windows personal custody on real NTFS: the split personal stores live inside
 * an owner-protected directory, saves stage and publish by handle, revisioned
 * replacement exists only inside the checked private store, and a relaxed ACL
 * refuses rather than reusing a cached manifest. No mocks, no network.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openWindowsFileDirectory } from '../src/compat/windows-file-io.ts'
import { windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { loadPersonalManifest, savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { loadWindowsInitiatorSelection, saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winpersonal-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const INITIATOR = { kind: 'windows-openssh' as const }

const ENV = {
  environmentId: 'dev-box',
  platform: 'linux' as const,
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config' as const, alias: 'devbox' },
  hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  helper: null,
}

const CONFIG = (revision = 0): PersonalConfig => ({
  schemaVersion: 2, revision, environments: [ENV], bindings: [],
})

describe.skipIf(process.platform !== 'win32')('Windows personal config store', () => {
  it('keeps the split stores inside an owner-protected directory and revises them in place', async () => {
    const root = tmp()
    const path = join(root, 'private', 'remote-personal.json')
    const bindingsPath = `${path}.bindings.json`

    // First save creates the protected parent and publishes both stores.
    const saved = await savePersonalConfig(path, CONFIG(1), 0, undefined, INITIATOR)
    expect(saved.revision).toBe(1)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ schemaVersion: 2, revision: 1, environments: [ENV] })
    expect(JSON.parse(readFileSync(bindingsPath, 'utf8'))).toMatchObject({ schemaVersion: 1, revision: 1, bindings: [] })
    // The manifest binds the effective initiator; nothing persists it.
    expect(loadPersonalManifest(path, undefined, INITIATOR).digest).toBe(saved.digest)
    expect(loadPersonalManifest(path).digest).not.toBe(saved.digest)
    expect(readFileSync(path, 'utf8')).not.toContain('initiator')

    // Revision 2 replaces only the environment file through the checked swap.
    const updated: PersonalConfig = { schemaVersion: 2, revision: 2, environments: [{ ...ENV, displayName: 'Builder box' }], bindings: [] }
    await savePersonalConfig(path, updated, 1, undefined, INITIATOR)
    const envBytes = readFileSync(path)
    expect(JSON.parse(envBytes.toString('utf8'))).toMatchObject({ revision: 2, environments: [{ displayName: 'Builder box' }] })
    expect(JSON.parse(readFileSync(bindingsPath, 'utf8'))).toMatchObject({ revision: 1, bindings: [] })

    // A stale expected revision refuses and leaves both stores untouched.
    const bindBytes = readFileSync(bindingsPath)
    await expect(savePersonalConfig(path, CONFIG(3), 1, undefined, INITIATOR)).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(readFileSync(path)).toEqual(envBytes)
    expect(readFileSync(bindingsPath)).toEqual(bindBytes)

    // A bindings-only save replaces only the sidecar; the config itself sits
    // outside the bound primary it records.
    const boundRoot = join(root, 'bound-fixture')
    mkdirSync(boundRoot)
    const rebound: PersonalConfig = {
      schemaVersion: 2, revision: 3, environments: updated.environments,
      bindings: [{ primary: boundRoot, environmentId: 'dev-box', rootId: 'app', path: '/srv/build', actions: ['read'] }],
    }
    await savePersonalConfig(path, rebound, 2, undefined, INITIATOR)
    expect(JSON.parse(readFileSync(bindingsPath, 'utf8'))).toMatchObject({ revision: 3, bindings: [{ primary: boundRoot }] })
    expect(readFileSync(path)).toEqual(envBytes)

    // Widening the store ACL beyond the trusted boundary breaks the load:
    // an earlier projection is never reused past a refused re-read.
    const previous = loadPersonalManifest(path, undefined, INITIATOR)
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [path, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(() => loadPersonalManifest(path, previous, INITIATOR)).toThrowError(/personal store|protected local NTFS|private file security/)
    await expect(savePersonalConfig(path, updated, 3, undefined, INITIATOR)).rejects.toThrowError(/personal store|protected local NTFS|private file security/)
  })

  it('refuses an unprotected store directory, a junction parent and a bound-primary placement', async () => {
    const root = tmp()
    // An existing ordinary (inheriting-ACL) directory is never adopted.
    const ordinary = join(root, 'ordinary')
    mkdirSync(ordinary)
    await expect(savePersonalConfig(join(ordinary, 'remote-personal.json'), CONFIG(1), 0, undefined, INITIATOR))
      .rejects.toThrowError(/personal store|protected local NTFS/)
    expect(existsSync(join(ordinary, 'remote-personal.json'))).toBe(false)

    // A junction where the store directory should be is refused, never followed.
    const real = join(root, 'real')
    mkdirSync(real)
    const linked = join(root, 'linked')
    symlinkSync(real, linked, 'junction')
    await expect(savePersonalConfig(join(linked, 'remote-personal.json'), CONFIG(1), 0, undefined, INITIATOR))
      .rejects.toThrowError(/personal store|protected local NTFS|reparse point|junction/)

    // A trailing separator is a directory spelling, not a file — refused.
    await expect(savePersonalConfig(`${join(ordinary, 'remote-personal.json')}\\`, CONFIG(1), 0, undefined, INITIATOR))
      .rejects.toMatchObject({ code: 'manifest-untrusted' })

    // A store placed inside a bound local primary root refuses.
    const boundRoot = join(root, 'bound')
    mkdirSync(boundRoot)
    const inside = join(boundRoot, 'private', 'remote-personal.json')
    const bad = CONFIG(1)
    bad.bindings = [{ primary: boundRoot, environmentId: 'dev-box', rootId: 'app', path: '/srv/build', actions: ['read'] }]
    await expect(savePersonalConfig(inside, bad, 0, undefined, INITIATOR)).rejects.toThrowError(/must not lie inside/)
  })

  it('replaces only inside a checked private store; first creation never replaces', () => {
    const root = tmp()
    writeFileSync(join(root, 'target'), 'original')
    const directory = openWindowsFileDirectory(root)
    try {
      // An ordinary directory hands out stages that may not replace at all.
      const stage = directory.createStage('candidate')
      try {
        stage.write(Buffer.from('new'), 0)
        stage.flush()
        expect(() => stage.replacePrivate('target')).toThrowError()
        stage.renameNoReplace('fresh')
      } finally {
        stage.close()
      }
      expect(readFileSync(join(root, 'target')).toString()).toBe('original')
      expect(readFileSync(join(root, 'fresh')).toString()).toBe('new')

      directory.createPrivateDirectory('private')
      const privateDir = openWindowsFileDirectory(join(root, 'private'), { requirePrivate: true })
      try {
        // …a checked private store replaces an existing protected file…
        const first = privateDir.createStage('one')
        try {
          first.write(Buffer.from('v1'), 0)
          first.renameNoReplace('config')
        } finally {
          first.close()
        }
        const second = privateDir.createStage('two')
        try {
          second.write(Buffer.from('v2'), 0)
          second.flush()
          second.replacePrivate('config')
        } finally {
          second.close()
        }
        expect(readFileSync(join(root, 'private', 'config')).toString()).toBe('v2')
        // …but never an absent name — the target must exist and stay trusted.
        const third = privateDir.createStage('three')
        try {
          third.write(Buffer.from('v3'), 0)
          expect(() => third.replacePrivate('absent')).toThrowError()
          third.removeOnClose()
        } finally {
          third.close()
        }
        expect(existsSync(join(root, 'private', 'absent'))).toBe(false)
      } finally {
        privateDir.close()
      }
    } finally {
      directory.close()
    }
  })

  it('raw protected bytes enforce limits and replacement identity, and deletion stays scoped', () => {
    const root = tmp()
    const storePath = join(root, 'private', 'remote-personal.json')
    const rawPath = join(root, 'private', 'raw.bin')
    const otherPath = join(root, 'private', 'other.bin')
    const files = openWindowsPersonalFiles(storePath, true)
    try {
      const payload = Buffer.from([0, 0xff, 0xfe, 65, 0])
      files.writeBytes(rawPath, payload)
      expect(files.readOptionalBytes(rawPath)).toEqual(payload)
      expect(() => files.read(rawPath)).toThrowError(/valid UTF-8/)
      expect(() => files.readOptionalBytes(rawPath, 2)).toThrowError(/exceeds the read limit/)
      expect(files.readOptionalBytes(rawPath, payload.length)).toEqual(payload)

      const before = files.fileState(rawPath)
      expect(before?.size).toBe(BigInt(payload.length))
      const replacement = Buffer.from('replacement\x00bytes', 'utf8')
      expect(() => files.writeBytes(rawPath, replacement, false)).toThrowError(/already exists/)
      expect(files.readOptionalBytes(rawPath)).toEqual(payload)

      files.writeBytes(rawPath, replacement, true)
      expect(files.readOptionalBytes(rawPath)).toEqual(replacement)
      const after = files.fileState(rawPath)
      expect(after?.size).toBe(BigInt(replacement.length))
      expect(after?.fileIndex).not.toBe(before?.fileIndex)

      // Conditional replacement pins the exact object and metadata, not just bytes.
      const conditionalBase = files.fileState(rawPath)
      files.writeBytes(rawPath, replacement, true)
      expect(() => files.writeBytes(rawPath, Buffer.from('stale overwrite', 'utf8'), true, conditionalBase)).toThrowError(/changed during the write|reload and retry/)
      expect(files.readOptionalBytes(rawPath)).toEqual(replacement)
      const current = files.fileState(rawPath)
      files.writeBytes(rawPath, Buffer.from('conditional', 'utf8'), true, current)
      expect(files.readOptionalBytes(rawPath)).toEqual(Buffer.from('conditional', 'utf8'))
      files.writeBytes(otherPath, Buffer.from('other', 'utf8'))
      expect(() => files.writeBytes(otherPath, Buffer.from('not absent', 'utf8'), false, null)).toThrowError(/changed during the write|reload and retry/)
      expect(files.readOptionalBytes(otherPath)).toEqual(Buffer.from('other', 'utf8'))
      files.remove(rawPath)
      expect(files.readOptionalBytes(rawPath)).toBeUndefined()
      expect(files.readOptionalBytes(otherPath)).toEqual(Buffer.from('other', 'utf8'))
      expect(() => files.remove(rawPath)).not.toThrow()

      const outside = join(root, 'outside.bin')
      expect(() => files.writeBytes(outside, Buffer.from('x'))).toThrowError(/personal store|protected local NTFS/)
      expect(() => files.fileState(outside)).toThrowError(/personal store|protected local NTFS/)
      expect(() => files.remove(outside)).toThrowError(/personal store|protected local NTFS/)
    } finally {
      files.close()
    }
  })
})

describe.skipIf(process.platform !== 'win32')('Windows initiator selection preference', () => {
  it('persists the requested initiator beside the protected config without touching it', async () => {
    const root = tmp()
    const path = join(root, 'private', 'remote-personal.json')
    const bindingsPath = `${path}.bindings.json`
    const selPath = `${path}.initiator.json`
    await savePersonalConfig(path, CONFIG(1), 0, undefined, INITIATOR)
    const configBytes = readFileSync(path)
    const bindBytes = readFileSync(bindingsPath)

    // An absent sidecar inside the existing protected store is an explicit
    // unset — no fallback selection is ever served.
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ schemaVersion: 1, revision: 0, selection: null })

    // B rev1 survives a fresh open of separately obtained files.
    await expect(saveWindowsInitiatorSelection(path, 0, { kind: 'windows-openssh' }))
      .resolves.toMatchObject({ revision: 1, selection: { kind: 'windows-openssh' } })
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ revision: 1, selection: { kind: 'windows-openssh' } })

    // A named WSL distribution at rev2 is durable.
    await expect(saveWindowsInitiatorSelection(path, 1, { kind: 'wsl', distribution: 'Debian 开发' }))
      .resolves.toMatchObject({ revision: 2, selection: { kind: 'wsl', distribution: 'Debian 开发' } })
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ revision: 2, selection: { kind: 'wsl', distribution: 'Debian 开发' } })

    // A stale expected revision refuses and the stored bytes never move.
    const selBytes = readFileSync(selPath)
    await expect(saveWindowsInitiatorSelection(path, 1, { kind: 'windows-openssh' }))
      .rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(readFileSync(selPath)).toEqual(selBytes)
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ revision: 2, selection: { kind: 'wsl' } })

    // null at rev3 unsets the choice without deleting the record.
    await expect(saveWindowsInitiatorSelection(path, 2, null))
      .resolves.toMatchObject({ revision: 3, selection: null })
    expect(existsSync(selPath)).toBe(true)
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ revision: 3, selection: null })

    // The config and bindings stores never moved.
    expect(readFileSync(path)).toEqual(configBytes)
    expect(readFileSync(bindingsPath)).toEqual(bindBytes)
  })

  it('rejects malformed choices up front and serves nothing past a widened sidecar ACL', async () => {
    const root = tmp()
    const path = join(root, 'private', 'remote-personal.json')
    const selPath = `${path}.initiator.json`
    await savePersonalConfig(path, CONFIG(1), 0, undefined, INITIATOR)

    // A leading-dash distribution or a smuggled guest user field is refused
    // by the schema before any protected write.
    await expect(saveWindowsInitiatorSelection(path, 0, { kind: 'wsl', distribution: '-Debian' } as never))
      .rejects.toMatchObject({ code: 'invalid-manifest' })
    await expect(saveWindowsInitiatorSelection(path, 0, { kind: 'wsl', distribution: 'Debian', user: 'root' } as never))
      .rejects.toMatchObject({ code: 'invalid-manifest' })
    expect(loadWindowsInitiatorSelection(path)).toMatchObject({ revision: 0, selection: null })
    expect(existsSync(selPath)).toBe(false)

    // Widening the sidecar's ACL past the trusted boundary breaks its load —
    // no earlier preference is served — while the config itself still reads.
    await saveWindowsInitiatorSelection(path, 0, { kind: 'windows-openssh' })
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [selPath, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(() => loadWindowsInitiatorSelection(path)).toThrowError(/personal store|protected local NTFS|private file security/)
    expect(loadPersonalManifest(path, undefined, INITIATOR).digest).toBeTruthy()
  })
})
