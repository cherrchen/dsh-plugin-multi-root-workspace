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
    expect(() => loadPersonalManifest(path, previous, INITIATOR)).toThrowError(/protected local NTFS|private file security/)
    await expect(savePersonalConfig(path, updated, 3, undefined, INITIATOR)).rejects.toThrowError(/protected local NTFS|private file security/)
  })

  it('refuses an unprotected store directory, a junction parent and a bound-primary placement', async () => {
    const root = tmp()
    // An existing ordinary (inheriting-ACL) directory is never adopted.
    const ordinary = join(root, 'ordinary')
    mkdirSync(ordinary)
    await expect(savePersonalConfig(join(ordinary, 'remote-personal.json'), CONFIG(1), 0, undefined, INITIATOR))
      .rejects.toThrowError(/protected local NTFS/)
    expect(existsSync(join(ordinary, 'remote-personal.json'))).toBe(false)

    // A junction where the store directory should be is refused, never followed.
    const real = join(root, 'real')
    mkdirSync(real)
    const linked = join(root, 'linked')
    symlinkSync(real, linked, 'junction')
    await expect(savePersonalConfig(join(linked, 'remote-personal.json'), CONFIG(1), 0, undefined, INITIATOR))
      .rejects.toThrowError(/protected local NTFS/)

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
})
