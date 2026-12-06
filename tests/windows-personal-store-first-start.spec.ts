/**
 * Windows personal store first start on a normal DSH install.
 *
 * The shared `$DSH_HOME/storages` directory is created by upstream with an
 * ordinary inherited ACL. The plugin's Windows default personal store lives in
 * a plugin-owned protected subdirectory of it; a missing subdirectory is the
 * empty/unset state, the first write initializes it safely, and an existing
 * but untrusted directory is reported with a precise diagnostic. A trusted
 * legacy store at the previous default path is migrated exactly once.
 *
 * No mocks: real NTFS, real ACLs, real kernel leases.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openWindowsFileDirectory } from '../src/compat/windows-file-io.ts'
import { RegistryAuthorityLease } from '../src/registry-lease.ts'
import { windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { resolveWindowsInitiator } from '../src/remote/initiator/windows-selection.ts'
import { selectWindowsInitiator } from '../src/remote/initiator/settings.ts'
import { windowsInitiatorView } from '../src/remote/initiator/settings.ts'
import { loadPersonalConfig, loadPersonalManifest, savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { openWindowsPersonalFiles, openWindowsPersonalFilesIfPresent } from '../src/remote/personal/windows-config-file.ts'
import { loadWindowsInitiatorSelection, saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { prepareWindowsPersonalStore } from '../src/remote/personal/windows-store-migration.ts'
import { commitWindowsPersonalConfig } from '../src/remote/personal/windows-management-config.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-firststart-')); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const INITIATOR = { kind: 'windows-openssh' as const }
const logger = { warn: (): void => {} }

const ENV = {
  environmentId: 'dev-box',
  platform: 'linux' as const,
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config' as const, alias: 'devbox' },
  hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  helper: null,
}
const CONFIG = (revision = 0): PersonalConfig => ({ schemaVersion: 2, revision, environments: [ENV], bindings: [] })

interface Home {
  readonly home: string
  readonly storages: string
  readonly pluginDir: string
  readonly personalPath: string
  readonly legacyPath: string
  readonly legacyBindingsPath: string
  readonly legacySidecarPath: string
}

/** A brand-new DSH home: upstream created `storages` with an inherited ACL. */
function firstStartHome(): Home {
  const home = tmp()
  const storages = join(home, 'storages')
  mkdirSync(storages)
  const pluginDir = join(storages, 'multi_root_workspace.remote')
  const personalPath = join(pluginDir, 'personal.json')
  return {
    home, storages, pluginDir, personalPath,
    legacyPath: join(storages, 'multi_root_workspace.remote-personal.json'),
    legacyBindingsPath: join(storages, 'multi_root_workspace.remote-personal.json.bindings.json'),
    legacySidecarPath: join(storages, 'multi_root_workspace.remote-personal.json.initiator.json'),
  }
}

/** The "operator hardened `storages`" legacy case: the only practical way an
 * old-layout store can exist with a trusted parent. */
function trustedLegacyHome(): Home {
  const home = tmp()
  const storages = join(home, 'storages')
  const parent = openWindowsFileDirectory(home)
  try { parent.createPrivateDirectory('storages') } finally { parent.close() }
  const pluginDir = join(storages, 'multi_root_workspace.remote')
  return {
    home, storages, pluginDir,
    personalPath: join(pluginDir, 'personal.json'),
    legacyPath: join(storages, 'multi_root_workspace.remote-personal.json'),
    legacyBindingsPath: join(storages, 'multi_root_workspace.remote-personal.json.bindings.json'),
    legacySidecarPath: join(storages, 'multi_root_workspace.remote-personal.json.initiator.json'),
  }
}

const aclOf = (path: string): string => execFileSync(join(windowsSystem32(), 'icacls.exe'), [path], { encoding: 'utf8' })

const diagnosticOf = (fn: () => unknown): { code: string; diagnostic: string } => {
  try {
    fn()
  } catch (error) {
    const detail = error as { code?: unknown; diagnostic?: unknown }
    return { code: String(detail.code), diagnostic: String(detail.diagnostic) }
  }
  throw new Error('expected a refusal')
}

/** Diagnostics an existing ordinary/inherited test directory may produce. An
 * elevated CI runner creates test directories owned by Administrators, so the
 * protected-store proof can refuse them as an owner mismatch before it reaches
 * the DACL-inheritance refusal; both are the same documented fail-closed
 * outcome, and neither may be adopted or repaired. */
const UNTRUSTED_DIRECTORY_DIAGNOSTICS = ['store-parent-not-private', 'store-owner-mismatch', 'store-untrusted-ace'] as const

const expectUntrustedDirectoryRefusal = (fn: () => unknown): void => {
  const detail = diagnosticOf(fn)
  expect(detail.code).toBe('manifest-untrusted')
  expect(UNTRUSTED_DIRECTORY_DIAGNOSTICS).toContain(detail.diagnostic)
}

describe.skipIf(process.platform !== 'win32')('Windows personal store first start', () => {
  it('treats a missing plugin store as empty/unset without creating anything', async () => {
    const fixture = firstStartHome()

    expect(openWindowsPersonalFilesIfPresent(fixture.personalPath)).toBeUndefined()
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toEqual({ schemaVersion: 1, revision: 0, selection: null })
    expect(loadPersonalConfig(fixture.personalPath)).toEqual({ schemaVersion: 2, revision: 0, environments: [], bindings: [] })
    expect(loadPersonalManifest(fixture.personalPath).revision).toBe(0)
    await expect(resolveWindowsInitiator(fixture.personalPath)).resolves.toEqual({ state: 'unset' })
    expect(existsSync(fixture.pluginDir)).toBe(false)

    const view = windowsInitiatorView({
      remotePersonalPath: fixture.personalPath,
      remoteInitiator: undefined,
      remoteStatus: { state: 'disabled' },
      remoteWslRuntimeDistributions: [],
    })
    expect(view).toMatchObject({ revision: 0, selection: null })
    expect(view?.selectionError).toBeUndefined()
  })

  it('initializes the protected plugin directory on first write and leaves the shared storages ACL untouched', async () => {
    const fixture = firstStartHome()
    const storagesAcl = aclOf(fixture.storages)

    const saved = await saveWindowsInitiatorSelection(fixture.personalPath, 0, INITIATOR)
    expect(saved).toMatchObject({ schemaVersion: 1, revision: 1, selection: INITIATOR })
    expect(existsSync(fixture.pluginDir)).toBe(true)

    // The plugin directory proves the owner-only protected DACL.
    const directory = openWindowsFileDirectory(fixture.pluginDir, { requirePrivate: true })
    directory.close()
    // The upstream-owned shared directory was not modified by the plugin.
    expect(aclOf(fixture.storages)).toBe(storagesAcl)
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toMatchObject({ revision: 1, selection: INITIATOR })
  })

  it('persists a connection through the same first-start store', async () => {
    const fixture = firstStartHome()
    await savePersonalConfig(fixture.personalPath, CONFIG(1), 0)
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 1, environments: [ENV] })
    const directory = openWindowsFileDirectory(fixture.pluginDir, { requirePrivate: true })
    directory.close()
    expect(existsSync(fixture.legacyPath)).toBe(false)
  })

  it('refuses a legacy store under the ordinary shared storages with a precise diagnostic', async () => {
    const fixture = firstStartHome()
    writeFileSync(fixture.legacyPath, JSON.stringify({ schemaVersion: 2, revision: 0, environments: [], bindings: [] }) + '\n')
    expectUntrustedDirectoryRefusal(() => loadPersonalConfig(fixture.legacyPath))
    // The legacy file is never adopted or rewritten into the untrusted parent.
    await expect(saveWindowsInitiatorSelection(fixture.legacyPath, 0, INITIATOR)).rejects.toMatchObject({ code: 'manifest-untrusted' })
    expect(readFileSync(fixture.legacyPath, 'utf8')).toContain('schemaVersion')
    // Normal first-start initialization still works for the new default path.
    await saveWindowsInitiatorSelection(fixture.personalPath, 0, INITIATOR)
  })

  it('refuses an existing untrusted plugin directory instead of adopting or repairing it', async () => {
    const fixture = firstStartHome()
    mkdirSync(fixture.pluginDir)
    expectUntrustedDirectoryRefusal(() => loadPersonalConfig(fixture.personalPath))
    await expect(saveWindowsInitiatorSelection(fixture.personalPath, 0, INITIATOR)).rejects.toMatchObject({ code: 'manifest-untrusted' })
    expect(readdirSync(fixture.pluginDir)).toEqual([])
  })

  it('reports a widened protected store ACL instead of serving it', async () => {
    const fixture = firstStartHome()
    await saveWindowsInitiatorSelection(fixture.personalPath, 0, INITIATOR)
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [fixture.pluginDir, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expect(diagnosticOf(() => loadWindowsInitiatorSelection(fixture.personalPath))).toEqual({ code: 'manifest-untrusted', diagnostic: 'store-untrusted-ace' })
  })

  it('refuses a reparse-point plugin directory', async () => {
    const fixture = firstStartHome()
    const real = join(fixture.home, 'real-store')
    mkdirSync(real)
    symlinkSync(real, fixture.pluginDir, 'junction')
    expect(diagnosticOf(() => loadWindowsInitiatorSelection(fixture.personalPath))).toEqual({ code: 'manifest-untrusted', diagnostic: 'store-reparse-point' })
  })

  it('migrates a trusted legacy store exactly once and keeps the legacy bytes', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    await saveWindowsInitiatorSelection(fixture.legacyPath, 0, INITIATOR)
    const legacyConfigBytes = readFileSync(fixture.legacyPath)
    const legacyBindingsBytes = readFileSync(fixture.legacyBindingsPath)
    const legacySidecarBytes = readFileSync(fixture.legacySidecarPath)

    const first = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(first).toMatchObject({ state: 'ready', migrated: true })
    expect(readFileSync(fixture.personalPath)).toEqual(legacyConfigBytes)
    expect(readFileSync(join(fixture.pluginDir, 'personal.json.bindings.json'))).toEqual(legacyBindingsBytes)
    expect(readFileSync(join(fixture.pluginDir, 'personal.json.initiator.json'))).toEqual(legacySidecarBytes)
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2, environments: [ENV] })
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toMatchObject({ revision: 1, selection: INITIATOR })

    // The legacy files are never removed or rewritten.
    expect(readFileSync(fixture.legacyPath)).toEqual(legacyConfigBytes)
    expect(readFileSync(fixture.legacySidecarPath)).toEqual(legacySidecarBytes)

    const second = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(second).toMatchObject({ state: 'ready', migrated: false })
  })

  it('resumes an interrupted migration and never overwrites a committed new store', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    // Simulate a crash after the bindings sidecar was copied but before the
    // personal-config commit point: the target directory exists, the config
    // does not, and the sidecar already matches.
    const prepared = openWindowsPersonalFiles(fixture.personalPath, true)
    try { prepared.writeBytes(join(fixture.pluginDir, 'personal.json.bindings.json'), readFileSync(fixture.legacyBindingsPath), false) } finally { prepared.close() }
    const resumed = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(resumed).toMatchObject({ state: 'ready', migrated: true })
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2, environments: [ENV] })

    // A committed new state always wins over the legacy store.
    const committed = readFileSync(fixture.personalPath)
    const again = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(again).toMatchObject({ state: 'ready', migrated: false })
    expect(readFileSync(fixture.personalPath)).toEqual(committed)
  })

  it('keeps a newer initiator sidecar when an interrupted migration is resumed', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    await saveWindowsInitiatorSelection(fixture.legacyPath, 0, INITIATOR)
    // The target store exists (a crash wrote only the bindings sidecar) and a
    // newer initiator choice was already recorded there.
    const files = openWindowsPersonalFiles(fixture.personalPath, true)
    try {
      files.writeBytes(join(fixture.pluginDir, 'personal.json.bindings.json'), readFileSync(fixture.legacyBindingsPath), false)
      files.write(join(fixture.pluginDir, 'personal.json.initiator.json'), {
        schemaVersion: 1, revision: 1, selection: { kind: 'wsl', distribution: 'Debian' },
      })
    } finally { files.close() }
    const resumed = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(resumed).toMatchObject({ state: 'ready', migrated: true })
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2 })
    // The newer sidecar wins; the legacy preference is not re-applied.
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toMatchObject({
      revision: 1, selection: { kind: 'wsl', distribution: 'Debian' },
    })
  })

  it('reconciles a stale bindings sidecar from an interrupted migration', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    const legacyBindingsBytes = readFileSync(fixture.legacyBindingsPath)
    const targetBindings = join(fixture.pluginDir, 'personal.json.bindings.json')
    const files = openWindowsPersonalFiles(fixture.personalPath, true)
    try {
      // An earlier attempt copied a bindings sidecar at revision 0, then the
      // legacy store advanced to revision 2 before this retry.
      files.write(targetBindings, { schemaVersion: 1, revision: 0, bindings: [] })
    } finally { files.close() }
    const resumed = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(resumed).toMatchObject({ state: 'ready', migrated: true })
    expect(readFileSync(targetBindings)).toEqual(legacyBindingsBytes)
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2, environments: [ENV] })
  })

  it('refuses to commit the legacy config over a newer target bindings sidecar', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    const legacyBytes = readFileSync(fixture.legacyPath)
    const targetBindings = join(fixture.pluginDir, 'personal.json.bindings.json')
    const files = openWindowsPersonalFiles(fixture.personalPath, true)
    try {
      files.write(targetBindings, { schemaVersion: 1, revision: 5, bindings: [] })
    } finally { files.close() }
    const targetBytes = readFileSync(targetBindings)
    const result = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(result.state).toBe('refused')
    if (result.state !== 'refused') throw new Error('expected a migration refusal')
    expect(result.code).toBe('migration-failed')
    expect(result.diagnostic).toBe('store-file-untrusted')
    // Neither the commit point nor the newer target sidecar is overwritten.
    expect(existsSync(fixture.personalPath)).toBe(false)
    expect(readFileSync(targetBindings)).toEqual(targetBytes)
    expect(readFileSync(fixture.legacyPath)).toEqual(legacyBytes)
  })

  it('serializes concurrent initializations without losing or overwriting data', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    await saveWindowsInitiatorSelection(fixture.legacyPath, 0, INITIATOR)
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })))
    expect(results.every(result => result.state === 'ready')).toBe(true)
    expect(results.filter(result => result.state === 'ready' && result.migrated)).toHaveLength(1)
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2, environments: [ENV] })
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toMatchObject({ revision: 1, selection: INITIATOR })
  })

  it.each(['management.lock', 'lock'])('waits for the legacy %s before publishing a snapshot', async lock => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    const options = { personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger }
    const writer = await RegistryAuthorityLease.acquire(`${fixture.legacyPath}.${lock}`)
    try {
      await expect(prepareWindowsPersonalStore(options)).resolves.toMatchObject({
        state: 'refused', code: 'migration-failed', diagnostic: 'store-busy',
      })
      expect(existsSync(fixture.pluginDir)).toBe(false)
    } finally {
      await writer.release()
    }

    const updated = { ...ENV, endpoint: { ...ENV.endpoint, port: 2222 } }
    await savePersonalConfig(fixture.legacyPath, { ...CONFIG(3), environments: [updated] }, 2)
    await expect(prepareWindowsPersonalStore(options)).resolves.toEqual({ state: 'ready', migrated: true })
    expect(loadPersonalConfig(fixture.personalPath)).toEqual({ ...CONFIG(3), environments: [updated] })
  })

  it('refuses migration when the legacy store cannot be trusted and creates nothing', async () => {
    const fixture = firstStartHome()
    writeFileSync(fixture.legacyPath, JSON.stringify(CONFIG(2)) + '\n')
    const result = await prepareWindowsPersonalStore({ personalPath: fixture.personalPath, legacyPersonalPath: fixture.legacyPath, logger })
    expect(result.state).toBe('refused')
    if (result.state !== 'refused') throw new Error('expected a migration refusal')
    expect(result.code).toBe('migration-required')
    expect(UNTRUSTED_DIRECTORY_DIAGNOSTICS).toContain(result.diagnostic)
    expect(existsSync(fixture.pluginDir)).toBe(false)
    expect(readFileSync(fixture.legacyPath, 'utf8')).toContain('dev-box')
  })

  it('bootstraps the protected store from the first management-transaction write', async () => {
    const fixture = firstStartHome()
    const authority = {
      paths: { personalPath: fixture.personalPath, credentialRoot: join(fixture.storages, 'multi_root_workspace.ssh') },
      registry: { refreshRemotePersonal: async (): Promise<void> => {} },
      initiator: undefined,
      assertCurrent: (): void => {},
    }
    await commitWindowsPersonalConfig(authority as never, 0, current => ({
      next: { schemaVersion: 2, revision: current.revision, environments: [ENV], bindings: [] },
    }))
    expect(existsSync(fixture.pluginDir)).toBe(true)
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 1, environments: [ENV] })
    const directory = openWindowsFileDirectory(fixture.pluginDir, { requirePrivate: true })
    directory.close()
  })

  it('runs the migration before the Settings initiator CAS and shows the unset state', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    const source = {
      remotePersonalPath: fixture.personalPath,
      remoteLegacyPersonalPath: fixture.legacyPath,
      remoteInitiator: undefined,
      remoteStatus: { state: 'platform-deferred', code: 'windows-initiator-unset' } as const,
      remoteWslRuntimeDistributions: [],
      refreshRemotePersonal: async (): Promise<void> => {},
    }
    const view = await selectWindowsInitiator(source, { revision: 0, choice: INITIATOR })
    expect(view).toMatchObject({ revision: 1, selection: INITIATOR })
    expect(view.selectionError).toBeUndefined()
    // The legacy personal config was migrated before the selection CAS.
    expect(loadPersonalConfig(fixture.personalPath)).toMatchObject({ revision: 2, environments: [ENV] })
    expect(loadWindowsInitiatorSelection(fixture.personalPath)).toMatchObject({ revision: 1, selection: INITIATOR })
  })

  it('never initializes or migrates into an explicitly configured custom path', async () => {
    const fixture = trustedLegacyHome()
    await savePersonalConfig(fixture.legacyPath, CONFIG(2), 0)
    const custom = join(fixture.home, 'custom', 'personal.json')
    const result = await prepareWindowsPersonalStore({ personalPath: custom, legacyPersonalPath: fixture.legacyPath, logger })
    expect(result).toMatchObject({ state: 'ready', migrated: false })
    expect(existsSync(join(fixture.home, 'custom'))).toBe(false)
    expect(loadWindowsInitiatorSelection(custom)).toEqual({ schemaVersion: 1, revision: 0, selection: null })
  })
})

