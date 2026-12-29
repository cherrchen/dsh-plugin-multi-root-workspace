import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release, tmpdir, type } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as formal from '../../scripts/check-formal-certification.mjs'
import * as product from '../../scripts/check-stage6-product.mjs'
import { MAX_EVIDENCE_BYTES } from '../../scripts/lib/acceptance-evidence.mjs'
import { CATALOG_FILE, canonicalJson, stableJson } from '../../scripts/lib/capability-catalog.mjs'
import * as certification from '../../scripts/lib/certification.mjs'
import * as packed from '../../scripts/lib/packed-lifecycle.mjs'
import { CERTIFICATION_PROFILES_FILE, frozenAcceptanceFiles } from '../../scripts/lib/certification-profile.mjs'
import { manageCertifiedProfile, manageInstalledProfile } from '../../scripts/lib/managed-installation.mjs'
import { runInstallationConsole, type InstallationConsoleOptions } from '../../src/production/installation-console.ts'
import { disposeInstalledAuthority, installedAuthority, stageAuthorityLaunch } from '../../src/production/installed-authority.ts'

// Isolated fake prompt for the console and the terminal confirmations in this
// file. An unscripted question echoes back its own one-use code so positive
// paths stay exercisable; scripts can force a wrong answer or an abort.
const prompts = vi.hoisted(() => ({
  questions: [] as string[],
  answers: [] as string[],
  abort: false,
  onQuestion: undefined as undefined | (() => void),
}))
vi.mock('node:readline/promises', () => ({
  createInterface: () => {
    const listeners = new Map<string, () => void>()
    return {
      once: (event: string, fn: () => void) => { listeners.set(event, fn) },
      close: () => { listeners.get('close')?.() },
      question: async (text: string, options?: { signal?: AbortSignal }) => {
        prompts.questions.push(text)
        prompts.onQuestion?.()
        if (options?.signal?.aborted || prompts.abort) throw new Error('aborted')
        const answer = prompts.answers.shift()
        if (answer !== undefined) return answer
        return /请输入 ([0-9a-f]{8})/u.exec(text)?.[1] ?? ''
      },
    }
  },
}))

const ttyDescriptors = new Map<object, PropertyDescriptor | undefined>()
function fakeTty(value: boolean | undefined) {
  for (const stream of [process.stdin, process.stderr]) {
    if (!ttyDescriptors.has(stream)) ttyDescriptors.set(stream, Object.getOwnPropertyDescriptor(stream, 'isTTY'))
    Object.defineProperty(stream, 'isTTY', { value, configurable: true })
  }
}
function restoreTty() {
  for (const [stream, descriptor] of ttyDescriptors) {
    if (descriptor === undefined) delete (stream as { isTTY?: boolean }).isTTY
    else Object.defineProperty(stream, 'isTTY', descriptor)
  }
  ttyDescriptors.clear()
}

const repo = resolve(import.meta.dirname, '../..')
const denied = 'installation-continuity-unknown'
const missing = 'missing independent management approval and observations'
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const budget = () => ({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10_000 })
const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  prompts.questions.length = 0
  prompts.answers.length = 0
  prompts.abort = false
  prompts.onQuestion = undefined
  restoreTty()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function preflight() {
  const root = mkdtempSync(join(tmpdir(), 'managed-preflight-'))
  roots.push(root)
  vi.spyOn(certification, 'gitIdentity').mockReturnValue({
    testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40), dirty: false,
  })
  const pair = vi.spyOn(product, 'candidatePair')
  const check = vi.spyOn(formal, 'checkFormalCertification')
  const authorize = vi.fn()
  return { root, pair, check, authorize }
}

// Only simulate the candidate preflight. The real approval gate sees no sealed
// observations, installed package, launch program, writer exclusion or grant.
function selection(enhanced = false) {
  const scope = preflight()
  const { root, pair, authorize } = scope
  for (const path of [CERTIFICATION_PROFILES_FILE, ...frozenAcceptanceFiles(repo)]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    copyFileSync(join(repo, path), join(root, path))
  }
  const graph = join(root, '.engineering/metafile/host.json')
  mkdirSync(dirname(graph), { recursive: true })
  writeFileSync(graph, 'null')
  const name = '@dsh-electron/dsh-plugin-multi-root-workspace'
  const artifact = digest('archive')
  const coreDigest = digest('core')
  const packageDigest = digest('package')
  const version = '0.0.0-test'
  const manifest = {
    buildKey: digest('key'), inputDigest: digest('inputs'), libDigest: digest('lib'),
    provenance: { normalized: { coreDigest } }, artifacts: [{ name, version, tarballSha256: artifact, coreDigest, packageDigest }],
  }
  pair.mockResolvedValue({ manifest })
  const row = {
    id: 'unit', mode: 'native', host: 'cli', dsh: '0.2.2-rc.5', hostVersion: '0.2.2-rc.5',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch, node: process.versions.node,
    abi: process.versions.modules, source: 'verified', packageName: name, version, core: coreDigest, tarball: artifact,
    adapter: manifest.inputDigest, provider: packageDigest, runtime: certification.certificationFlagsDigest(manifest),
  }
  const other = { ...row, id: 'second', mode: 'enhanced' }
  const bytes = stableJson({ contexts: enhanced ? [row, other] : [row] })
  mkdirSync(dirname(join(root, CATALOG_FILE)), { recursive: true })
  writeFileSync(join(root, CATALOG_FILE), bytes)
  const evidencePin = {
    catalog: digest(bytes), certification: digest(canonicalJson(row)), packageName: name, version, dsh: row.dsh,
    adapter: row.adapter, provider: row.provider, runtime: row.runtime,
  }
  const deployment = {
    inspect: vi.fn(() => ({ host: row.host, coreDigest, artifact, evidencePin,
      ...(enhanced && { enhancedEvidencePin: { ...evidencePin, certification: digest(canonicalJson(other)) } }) })),
    readVerifiedCatalog: vi.fn(() => bytes), authorize,
  }
  return { ...scope, deployment, manifest }
}

function staleSource() {
  return {
    inspectManagedEvidence: vi.fn(() => ({
      authority: 'unit-negative', authorizationSha256: digest('invalid'), indexSha256: digest('old bytes'),
    })),
    readManagedEvidence: vi.fn(() => Buffer.from('changed bytes')),
  }
}

describe('certified Profile management without independent observations', () => {
  it.each(['install', 'recover', 'open'])('stops %s before reading the pair without deployment approval', async kind => {
    const { root, pair, check, authorize } = preflight()
    const deployment = { inspect: vi.fn(() => undefined), readVerifiedCatalog: vi.fn(), authorize }
    await expect(manageCertifiedProfile(root, deployment, { kind }, budget())).rejects.toThrow(denied)
    expect(deployment.inspect).toHaveBeenCalledOnce()
    expect(pair).not.toHaveBeenCalled()
    expect(deployment.readVerifiedCatalog).not.toHaveBeenCalled()
    expect(check).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()
  })

  it('rejects a changed deployment catalog before certification or reservation approval', async () => {
    const { root, pair, check, deployment } = selection()
    deployment.readVerifiedCatalog.mockReturnValue(stableJson({ contexts: [] }))
    await expect(manageCertifiedProfile(root, deployment, { kind: 'recover' }, budget())).rejects.toThrow(denied)
    expect(pair).toHaveBeenCalledOnce()
    expect(deployment.readVerifiedCatalog).toHaveBeenCalledOnce()
    expect(check).not.toHaveBeenCalled()
    expect(deployment.authorize).not.toHaveBeenCalled()
  })

  it.each(['attach', 'replace', 'detach', 'change reader'])(
    'rejects a management source change during initial deployment inspection (%s)', async fault => {
      const { root, pair, check, deployment } = selection()
      const initial = staleSource()
      const other = staleSource()
      const service = { ...deployment, managedSource: fault === 'attach' ? undefined : initial }
      const approval = deployment.inspect.getMockImplementation()!()
      deployment.inspect.mockImplementationOnce(() => {
        if (fault === 'change reader') initial.readManagedEvidence = other.readManagedEvidence
        else service.managedSource = fault === 'detach' ? undefined : other
        return approval
      })
      await expect(manageCertifiedProfile(root, service, { kind: 'open' }, budget())).rejects.toThrow(denied)
      expect(other.inspectManagedEvidence).not.toHaveBeenCalled()
      expect(other.readManagedEvidence).not.toHaveBeenCalled()
      expect(pair).not.toHaveBeenCalled()
      expect(check).not.toHaveBeenCalled()
      expect(service.authorize).not.toHaveBeenCalled()
    },
  )

  it('does not use an action-supplied source to satisfy the external proof requirement', async () => {
    const { root, check, deployment, manifest } = selection()
    const managedSource = staleSource()
    await expect(manageCertifiedProfile(root, deployment, { kind: 'install', managedSource }, budget()))
      .rejects.toThrow(denied)
    expect(check).toHaveBeenCalledOnce()
    expect(check).toHaveBeenCalledWith(root, expect.objectContaining({
      profile: 'dsh-0.2.2-rc.5', manifestValue: manifest,
    }))
    const result = check.mock.results[0]?.value
    expect(result.ok).toBe(false)
    expect(result.capability.errors).toContain(missing)
    expect(result.capability.managedIndexSha256).toBeNull()
    expect(managedSource.inspectManagedEvidence).not.toHaveBeenCalled()
    expect(managedSource.readManagedEvidence).not.toHaveBeenCalled()
    expect(deployment.authorize).not.toHaveBeenCalled()
  })

  it('sends only the deployment source to the real formal gate and rejects an index mismatch', async () => {
    const { root, check, deployment } = selection()
    const source = staleSource()
    const action = { kind: 'install', managedSource: staleSource() }
    await expect(manageCertifiedProfile(root, { ...deployment, managedSource: source }, action, budget()))
      .rejects.toThrow(denied)
    expect(check).toHaveBeenCalledOnce()
    const result = check.mock.results[0]?.value
    expect(source.inspectManagedEvidence).toHaveBeenCalled()
    expect(source.readManagedEvidence).toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.capability.errors).toContain('managed capability proof: approved index mismatch')
    expect(result.capability.errors).toContain(missing)
    expect(result.capability.managedIndexSha256).toBeNull()
    expect(action.managedSource.inspectManagedEvidence).not.toHaveBeenCalled()
    expect(action.managedSource.readManagedEvidence).not.toHaveBeenCalled()
    expect(deployment.authorize).not.toHaveBeenCalled()
  })

  it('rejects an index changed after inspection at the direct formal gate', () => {
    const { root, manifest } = selection()
    const managedSource = staleSource()
    const result = formal.checkFormalCertification(root, {
      profile: 'dsh-0.2.2-rc.5', manifestValue: manifest, managedSource,
    })
    expect(managedSource.inspectManagedEvidence).toHaveBeenCalledOnce()
    expect(managedSource.readManagedEvidence).toHaveBeenCalledOnce()
    expect(result.ok).toBe(false)
    expect(result.capability.errors).toContain('managed capability proof: approved index mismatch')
    expect(result.capability.errors).toContain(missing)
    expect(result.capability.managedIndexSha256).toBeNull()
  })
})

// Exercise handoffs past certification with an inert module in a private scratch
// directory. Neither the simulated verdict nor these bytes can pass the real
// gate. The module returns only the supplied callbacks and starts no Host.
function simulatedHandoff() {
  const scope = selection(true)
  const { root, deployment, check } = scope
  const original = deployment.inspect.getMockImplementation()!()
  const directory = join(realpathSync.native(root), 'unit-package')
  const tarball = join(dirname(directory), 'unit-archive')
  mkdirSync(join(directory, 'lib'), { recursive: true })
  writeFileSync(tarball, 'archive')
  const { packageName: name, version } = original.evidencePin
  const members = [
    { path: 'package.json', text: JSON.stringify({ name, version, type: 'module' }) },
    { path: 'lib/authority-launcher.js', text: [
      'let programFlip = false',
      'export function setProgramFlip(value) { programFlip = value === true }',
      'export function inspectHostProgram(entry) { return programFlip ? "other" : entry }',
      'export function verifyInstalledModes() {}',
      'export function openInstalledSupervisor(input) { return input }',
      'export function installProfile(_ctx, input) { return input }',
      'export function runInstallationConsole(_ctx, input) { return { input } }',
    ].join('\n') },
  ]
  const files = members.map(({ path, text }) => {
    const file = join(directory, path)
    writeFileSync(file, text)
    const { size, mode } = statSync(file)
    return { path, size, mode: process.platform === 'win32' ? 0o644 : mode & 0o7777, sha256: digest(text) }
  })
  const archive = { sha256: original.artifact, files }
  const media = vi.spyOn(packed, 'inspectTarball').mockResolvedValue(archive)
  const snapshot = {
    ...original, directory, tarball, dir: 'unit-profile', program: digest('program'), entry: digest('program'),
    exclusion: digest('exclusion'), install: digest('install'), overlayDigest: digest('overlay'),
  }
  deployment.inspect.mockReturnValue(snapshot)
  const bytes = Buffer.from('invalid unit-only index')
  const pin = { authority: 'unit-only', authorizationSha256: digest('unit-only'), indexSha256: digest(bytes) }
  const source = { inspectManagedEvidence: vi.fn(() => pin), readManagedEvidence: vi.fn(() => bytes) }
  const service = { ...deployment, managedSource: source, desiredEnhancedVersion: vi.fn(() => '1') }
  const verdict = { ok: true, testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40),
    capability: { managedIndexSha256: pin.indexSha256 } }
  check.mockReturnValue(verdict)
  const run = (kind = 'open', action: Record<string, unknown> = {}) => manageCertifiedProfile(root, service, {
    kind, operation: 'unit', ctx: { get: () => ({ dir: snapshot.dir }) }, ...action,
  }, budget())
  return { ...scope, run, service, source, snapshot, pin, bytes, verdict, archive, media }
}

describe('continuity across simulated management handoffs', () => {
  it('does not accept a replacement source while verifying the pair even with equal pins', async () => {
    const { manifest, pair, service, source, run, check, media } = simulatedHandoff()
    pair.mockImplementationOnce(async () => {
      service.managedSource = { ...source }
      return { manifest }
    })
    await expect(run()).rejects.toThrow(denied)
    expect(pair).toHaveBeenCalledOnce()
    expect(check).not.toHaveBeenCalled()
    expect(media).not.toHaveBeenCalled()
  })

  it.each(['missing report', 'wrong report', 'pin', 'source', 'proof bytes', 'deployment', 'catalog'])(
    'withholds media after a certification-time change to %s', async fault => {
      const { run, root, service, check, source, pin, snapshot, bytes, media, verdict } = simulatedHandoff()
      check.mockImplementationOnce(() => {
        if (fault === 'missing report') return { ...verdict, capability: {} }
        if (fault === 'wrong report') verdict.capability.managedIndexSha256 = digest('other')
        if (fault === 'pin') pin.authorizationSha256 = digest('other')
        if (fault === 'source') service.managedSource = { ...source }
        if (fault === 'proof bytes') bytes.fill(0)
        if (fault === 'deployment') snapshot.exclusion = digest('other')
        if (fault === 'catalog') writeFileSync(join(root, CATALOG_FILE), 'changed')
        return verdict
      })
      await expect(run('install')).rejects.toThrow(denied)
      expect(check).toHaveBeenCalledOnce()
      expect(media).not.toHaveBeenCalled()
      expect(service.authorize).not.toHaveBeenCalled()
    })

  it('rejects a replaced reader at the asynchronous media handoff before loading the launcher', async () => {
    const { run, archive, media, source } = simulatedHandoff()
    media.mockImplementationOnce(async () => {
      source.readManagedEvidence = vi.fn(source.readManagedEvidence.getMockImplementation()!)
      return archive
    })
    await expect(run()).rejects.toThrow(denied)
    expect(media).toHaveBeenCalledOnce()
  })

  it.each(['install', 'recover'])('never requests %s approval after the index changes', async kind => {
    const { run, service, bytes } = simulatedHandoff()
    const input = await run(kind)
    expect(input.inspect()).toBeDefined()
    bytes.fill(0)
    await expect(input.authorize({})).resolves.toBeUndefined()
    expect(service.authorize).not.toHaveBeenCalled()
    expect(input.inspect()).toBeUndefined()
  })

  it('does not expose the old catalog if the deployment reader replaces its source during a read', async () => {
    const { run, service, source } = simulatedHandoff()
    const input = await run()
    const catalog = input.readVerifiedCatalog()
    service.readVerifiedCatalog.mockImplementationOnce(() => {
      service.managedSource = { ...source }
      return catalog
    })
    expect(input.readVerifiedCatalog()).toBeUndefined()
    service.managedSource = source
    expect(input.inspect()).toBeUndefined()
  })

  it('withholds the desired version when its provider changes the approval before returning', async () => {
    const { run, service, pin } = simulatedHandoff()
    const input = await run()
    service.desiredEnhancedVersion.mockImplementationOnce(() => {
      pin.authority = 'changed'
      return '2'
    })
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(input.inspect()).toBeUndefined()
  })

  it.each(['source lost', 'bad bytes', 'oversize'])('rejects a management index with %s before using media', async fault => {
    const { run, service, source, media, verdict } = simulatedHandoff()
    if (fault === 'source lost') source.inspectManagedEvidence.mockImplementation(() => { throw new Error('offline') })
    if (fault === 'bad bytes') source.readManagedEvidence.mockReturnValue(Buffer.from('changed'))
    if (fault === 'oversize') {
      const tooLarge = Buffer.alloc(MAX_EVIDENCE_BYTES + 1)
      source.inspectManagedEvidence().indexSha256 = digest(tooLarge)
      verdict.capability.managedIndexSha256 = digest(tooLarge)
      source.readManagedEvidence.mockReturnValue(tooLarge)
    }
    await expect(run()).rejects.toThrow(denied)
    expect(media).not.toHaveBeenCalled()
    expect(service.authorize).not.toHaveBeenCalled()
  })

  it.each(['authorize', 'desiredEnhancedVersion'])('withholds media when the %s provider is swapped while verifying the pair', async port => {
    const { manifest, pair, service, run, check, media } = simulatedHandoff()
    const replacement = vi.fn()
    pair.mockImplementationOnce(async () => {
      ;(service as unknown as Record<string, unknown>)[port] = replacement
      return { manifest }
    })
    await expect(run('install')).rejects.toThrow(denied)
    expect(pair).toHaveBeenCalledOnce()
    expect(check).not.toHaveBeenCalled()
    expect(media).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
  })

  it('never invokes an approval provider swapped in during its own call, and stays closed', async () => {
    const { run, service } = simulatedHandoff()
    const input = await run('install')
    const plan = { operation: 'unit', profile: { id: 'p', store: 's' } }
    const original = service.authorize
    const replacement = vi.fn(() => ({ kind: 'fresh', operation: 'unit', verifyNoLegacy: () => true }))
    let receiver: unknown
    service.authorize.mockImplementationOnce(function (this: unknown) {
      receiver = this
      service.authorize = replacement
      return { kind: 'fresh', operation: 'unit', verifyNoLegacy: () => true }
    })
    await expect(input.authorize(plan)).resolves.toBeUndefined()
    expect(receiver).toBe(service)
    expect(replacement).not.toHaveBeenCalled()
    expect(input.inspect()).toBeUndefined()
    service.authorize = original
    await expect(input.authorize(plan)).resolves.toBeUndefined()
    expect(original).toHaveBeenCalledOnce()
    expect(input.inspect()).toBeUndefined()
  })

  it('keeps desired-version and inspect closed when the provider is swapped after the handoff, even if restored', async () => {
    const { run, service } = simulatedHandoff()
    const input = await run()
    expect(input.desiredEnhancedVersion()).toBe('1')
    const original = service.desiredEnhancedVersion
    const replacement = vi.fn(() => '2')
    service.desiredEnhancedVersion = replacement
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(replacement).not.toHaveBeenCalled()
    service.desiredEnhancedVersion = original
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(input.inspect()).toBeUndefined()
    await expect(input.confirm('uninstall', 'unit')).resolves.toBe(false)
  })

  it('stays closed when the desired-version provider replaces itself during its own call', async () => {
    const { run, service } = simulatedHandoff()
    const input = await run()
    const replacement = vi.fn(() => '2')
    service.desiredEnhancedVersion.mockImplementationOnce(() => {
      service.desiredEnhancedVersion = replacement
      return '2'
    })
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(replacement).not.toHaveBeenCalled()
    expect(input.inspect()).toBeUndefined()
  })

  it('pins the same provider identities on the direct installed-profile entry', async () => {
    const { service, snapshot } = simulatedHandoff()
    const direct = {
      inspect: vi.fn(() => snapshot),
      readVerifiedCatalog: service.readVerifiedCatalog,
      authorize: service.authorize,
      desiredEnhancedVersion: service.desiredEnhancedVersion,
    }
    const input = await manageInstalledProfile(direct, { kind: 'open' }, budget())
    expect(input.desiredEnhancedVersion()).toBe('1')
    const replacement = vi.fn(() => '2')
    direct.desiredEnhancedVersion = replacement
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(replacement).not.toHaveBeenCalled()
    direct.desiredEnhancedVersion = service.desiredEnhancedVersion
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    expect(input.inspect()).toBeUndefined()
  })

  it('keeps the direct open entry closed after the catalog reader is swapped, even when the same callback returns', async () => {
    const { service, snapshot } = simulatedHandoff()
    const direct = {
      inspect: vi.fn(() => snapshot),
      readVerifiedCatalog: service.readVerifiedCatalog,
      authorize: service.authorize,
      desiredEnhancedVersion: service.desiredEnhancedVersion,
    }
    const input = await manageInstalledProfile(direct, { kind: 'open' }, budget())
    const catalog = input.readVerifiedCatalog()
    expect(catalog).toBe(service.readVerifiedCatalog())
    const replacement = vi.fn(() => catalog)
    direct.readVerifiedCatalog = replacement
    expect(input.readVerifiedCatalog()).toBeUndefined()
    expect(replacement).not.toHaveBeenCalled()
    direct.readVerifiedCatalog = service.readVerifiedCatalog
    expect(input.readVerifiedCatalog()).toBeUndefined()
    expect(input.inspect()).toBeUndefined()
    expect(input.desiredEnhancedVersion()).toBeUndefined()
  })

  it('latches the direct open entry when the catalog reader returns different bytes', async () => {
    const { service, snapshot } = simulatedHandoff()
    const direct = {
      inspect: vi.fn(() => snapshot),
      readVerifiedCatalog: service.readVerifiedCatalog,
      authorize: service.authorize,
      desiredEnhancedVersion: service.desiredEnhancedVersion,
    }
    const input = await manageInstalledProfile(direct, { kind: 'open' }, budget())
    expect(input.readVerifiedCatalog()).toBe(service.readVerifiedCatalog())
    service.readVerifiedCatalog.mockReturnValueOnce('changed')
    expect(input.readVerifiedCatalog()).toBeUndefined()
    expect(input.readVerifiedCatalog()).toBeUndefined()
    expect(input.inspect()).toBeUndefined()
    expect(input.desiredEnhancedVersion()).toBeUndefined()
  })

  it('pins the approval provider on the direct installed-profile entry and keeps the original receiver', async () => {
    const { service, snapshot } = simulatedHandoff()
    const direct = {
      inspect: vi.fn(() => snapshot),
      readVerifiedCatalog: service.readVerifiedCatalog,
      authorize: service.authorize,
      desiredEnhancedVersion: service.desiredEnhancedVersion,
    }
    const input = await manageInstalledProfile(direct, {
      kind: 'install', operation: 'unit', ctx: { get: () => ({ dir: snapshot.dir }) },
    }, budget())
    const plan = { operation: 'unit', profile: { id: 'p', store: 's' } }
    const replacement = vi.fn(() => ({ kind: 'fresh', operation: 'unit', verifyNoLegacy: () => true }))
    let receiver: unknown
    service.authorize.mockImplementationOnce(function (this: unknown) {
      receiver = this
      direct.authorize = replacement
      return { kind: 'fresh', operation: 'unit', verifyNoLegacy: () => true }
    })
    await expect(input.authorize(plan)).resolves.toBeUndefined()
    expect(receiver).toBe(direct)
    expect(replacement).not.toHaveBeenCalled()
    direct.authorize = service.authorize
    await expect(input.authorize(plan)).resolves.toBeUndefined()
    expect(service.authorize).toHaveBeenCalledOnce()
    expect(input.inspect()).toBeUndefined()
  })

  it.each(['source', 'authority', 'approval', 'index', 'read error', 'catalog', 'local file', 'program'])(
    'keeps cold launch callbacks closed after a continuity failure (%s)', async fault => {
      const { run, root, service, source, snapshot, pin } = simulatedHandoff()
      const input = await run()
      expect(input.inspect()).toMatchObject({ install: snapshot.install })
      expect(input.readVerifiedCatalog()).toBe(service.readVerifiedCatalog())
      expect(input.desiredEnhancedVersion()).toBe('1')
      const originalPin = { ...pin }
      const program = snapshot.program
      const file = join(root, CATALOG_FILE)
      if (fault === 'source') service.managedSource = { ...source }
      if (fault === 'authority') pin.authority = 'other'
      if (fault === 'approval') pin.authorizationSha256 = digest('other')
      if (fault === 'index') pin.indexSha256 = digest('other')
      if (fault === 'read error') source.readManagedEvidence.mockImplementationOnce(() => { throw new Error('offline') })
      if (fault === 'catalog') service.readVerifiedCatalog.mockReturnValueOnce('other')
      if (fault === 'local file') {
        renameSync(file, file + '.old')
        writeFileSync(file, service.readVerifiedCatalog())
      }
      if (fault === 'program') {
        const read = source.readManagedEvidence.getMockImplementation()!
        source.readManagedEvidence.mockImplementationOnce(() => {
          snapshot.program = digest('other')
          return read()
        })
      }
      expect(input.readVerifiedCatalog()).toBeUndefined()
      service.managedSource = source
      Object.assign(pin, originalPin)
      snapshot.program = program
      expect(input.inspect()).toBeUndefined()
      expect(input.desiredEnhancedVersion()).toBeUndefined()
      expect(service.desiredEnhancedVersion).toHaveBeenCalledOnce()
      await expect(input.confirm('uninstall', 'unit')).resolves.toBe(false)
      await expect(input.confirmRestart({})).resolves.toBe(false)
    })

  it.each(['authorize', 'desiredEnhancedVersion'] as const)(
    'latches the certified adapter after a throwing %s call, even once the provider recovers', async port => {
      fakeTty(true)
      const { run, service } = simulatedHandoff()
      const input = await run(port === 'authorize' ? 'install' : 'open')
      const method = service[port]
      method.mockClear()
      let receiver: unknown
      method.mockImplementationOnce(function (this: unknown) { receiver = this; throw new Error('offline') })
      const plan = { operation: 'unit', profile: { id: 'p', store: 's' } }
      const invoke = () => port === 'authorize' ? input.authorize(plan) : input.desiredEnhancedVersion()
      if (port === 'authorize') await expect(invoke()).resolves.toBeUndefined()
      else expect(invoke()).toBeUndefined()
      expect(receiver).toBe(service)
      expect(method).toHaveBeenCalledOnce()
      // A recovered provider is never recalled: the latch is permanent.
      if (port === 'authorize') await expect(invoke()).resolves.toBeUndefined()
      else expect(invoke()).toBeUndefined()
      expect(method).toHaveBeenCalledOnce()
      expect(input.inspect()).toBeUndefined()
    })

  it.each(['authorize', 'desiredEnhancedVersion'] as const)(
    'latches the direct adapter after a throwing %s call, even once the provider recovers', async port => {
      fakeTty(true)
      const { service, snapshot } = simulatedHandoff()
      const direct = {
        inspect: vi.fn(() => snapshot),
        readVerifiedCatalog: service.readVerifiedCatalog,
        authorize: service.authorize,
        desiredEnhancedVersion: service.desiredEnhancedVersion,
      }
      const input = await manageInstalledProfile(direct, port === 'authorize'
        ? { kind: 'install', operation: 'unit', ctx: { get: () => ({ dir: snapshot.dir }) } }
        : { kind: 'open' }, budget())
      const method = direct[port]
      method.mockClear()
      let receiver: unknown
      method.mockImplementationOnce(function (this: unknown) { receiver = this; throw new Error('offline') })
      const plan = { operation: 'unit', profile: { id: 'p', store: 's' } }
      const invoke = () => port === 'authorize' ? input.authorize(plan) : input.desiredEnhancedVersion()
      if (port === 'authorize') await expect(invoke()).resolves.toBeUndefined()
      else expect(invoke()).toBeUndefined()
      expect(receiver).toBe(direct)
      expect(method).toHaveBeenCalledOnce()
      if (port === 'authorize') await expect(invoke()).resolves.toBeUndefined()
      else expect(invoke()).toBeUndefined()
      expect(method).toHaveBeenCalledOnce()
      expect(input.inspect()).toBeUndefined()
    })

  it('keeps the latch a reentrant failing catalog read sets during inspect', async () => {
    const { service, snapshot } = simulatedHandoff()
    const direct = {
      inspect: vi.fn(() => snapshot),
      readVerifiedCatalog: service.readVerifiedCatalog,
      authorize: service.authorize,
      desiredEnhancedVersion: service.desiredEnhancedVersion,
    }
    const input = await manageInstalledProfile(direct, { kind: 'open' }, budget())
    // The nested read fails inside the inspect callback; the result is
    // captured and asserted outside the swallowed callback path.
    let nested: unknown = 'not-run'
    direct.inspect.mockImplementationOnce(() => {
      service.readVerifiedCatalog.mockImplementationOnce(() => { throw new Error('offline') })
      nested = input.readVerifiedCatalog()
      return snapshot
    })
    expect(input.inspect()).toBeUndefined()
    expect(nested).toBeUndefined()
    // The latch set inside the nested read survives the outer re-check and
    // a restored provider is never recalled.
    expect(input.inspect()).toBeUndefined()
    expect(input.readVerifiedCatalog()).toBeUndefined()
  })

  it('latches reinspect on a transient program change and stays closed after it restores', async () => {
    const { run, snapshot } = simulatedHandoff()
    const input = await run()
    expect(input.inspect()).toMatchObject({ install: snapshot.install })
    const api = await import(pathToFileURL(join(snapshot.directory, 'lib/authority-launcher.js')).href) as
      { setProgramFlip(value: boolean): void }
    api.setProgramFlip(true)
    try {
      expect(input.inspect()).toBeUndefined()
    } finally { api.setProgramFlip(false) }
    expect(input.inspect()).toBeUndefined()
    expect(input.readVerifiedCatalog()).toBeUndefined()
    expect(input.desiredEnhancedVersion()).toBeUndefined()
    await expect(input.confirm('uninstall', 'unit')).resolves.toBe(false)
  })
})

describe('management console handoff', () => {
  it('reaches the verified console entry with trusted closures and stays closed after drift', async () => {
    const { run, service, snapshot } = simulatedHandoff()
    const { input } = await run('console')
    expect(input).toMatchObject({ dir: snapshot.dir, host: 'cli', install: snapshot.install })
    expect(input.signal).toBeInstanceOf(AbortSignal)
    expect(input.current()).toBe(true)
    // recover requires a pinned operation; fresh/legacy never accept one.
    expect(() => input.installProfile('recover')).toThrow(denied)
    expect(() => input.installProfile('fresh', 'op')).toThrow(denied)
    const inner = await input.installProfile('fresh')
    service.authorize = vi.fn()
    expect(input.current()).toBe(false)
    await expect(inner.authorize({ operation: 'o', profile: { id: 'p', store: 's' } })).resolves.toBeUndefined()
  })

  it('rejects a console action on a Profile context mismatch', async () => {
    const { root, service } = simulatedHandoff()
    await expect(manageCertifiedProfile(root, service, {
      kind: 'console', ctx: { get: () => ({ dir: 'other' }) },
    }, budget())).rejects.toThrow(denied)
  })

  it('enforces the fresh/legacy approval split before any operator approval', async () => {
    fakeTty(true)
    const { run, service, snapshot } = simulatedHandoff()
    // The console asks for a legacy approval only while the pinned installer
    // session is live; supply one for the whole handoff.
    const sessions = new Map<string, object>([['s1', { id: 's1' }]])
    const { input } = await run('console', {
      sessionId: 's1',
      ctx: { get: (key: string) => key === 'profileContext' ? { dir: snapshot.dir }
        : key === 'sessions' ? sessions : undefined },
    })
    const plan = { operation: 'o', profile: { id: 'p', store: 's' } }
    const fresh = await input.installProfile('fresh')
    service.authorize.mockReturnValueOnce({ kind: 'legacy', claim: { isolation: { sourceDigest: digest('s') }, claims: [] }, verify: () => true })
    await expect(fresh.authorize(plan)).resolves.toBeUndefined()
    service.authorize.mockReturnValueOnce({ kind: 'fresh', operation: 'o', verifyNoLegacy: () => true })
    const approval = await fresh.authorize(plan)
    expect(approval).toMatchObject({ kind: 'fresh', operation: 'o' })
    const legacy = await input.installProfile('legacy')
    service.authorize.mockReturnValueOnce({ kind: 'fresh', operation: 'o', verifyNoLegacy: () => true })
    await expect(legacy.authorize(plan)).resolves.toBeUndefined()
    service.authorize.mockReturnValueOnce({ kind: 'legacy', claim: { isolation: { sourceDigest: digest('s') }, claims: [] }, verify: () => true })
    await expect(legacy.authorize(plan)).resolves.toMatchObject({ kind: 'legacy' })
    expect(service.authorize).toHaveBeenCalledTimes(4)
    // Without the pinned live session a legacy approval never reaches the prompt.
    sessions.clear()
    const noSession = await input.installProfile('legacy')
    service.authorize.mockReturnValueOnce({ kind: 'legacy', claim: { isolation: { sourceDigest: digest('s') }, claims: [] }, verify: () => true })
    await expect(noSession.authorize(plan)).resolves.toBeUndefined()
    expect(service.authorize).toHaveBeenCalledTimes(5)
  })
})

describe('isolated installation console', () => {
  const reservation = { profile: { id: 'p', store: 's' }, operation: 'o' }
  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'managed-console-'))
    roots.push(home)
    const sessions = new Map<string, object>([['s1', { id: 's1' }]])
    const disposers: ((old: object) => void)[] = []
    let live = true
    const ctx = {
      get: (key: string) => key === 'profileContext' ? { dir: home, home }
        : key === 'multiRootCompat' ? {}
        : key === 'sessions' ? sessions
        : undefined,
      on: (event: string, fn: (old: object) => void) => {
        if (event === 'session/disposed') disposers.push(fn)
        return () => { const i = disposers.indexOf(fn); if (i >= 0) disposers.splice(i, 1) }
      },
    }
    const installProfile = vi.fn(async () => ({ reservation: {} }))
    const openSupervisor = vi.fn()
    const options = {
      dir: home, legacyRoot: home, host: 'cli' as const, install: 'a'.repeat(64),
      signal: new AbortController().signal, sessionId: 's1',
      current: vi.fn(() => live), installProfile, openSupervisor,
    } as unknown as InstallationConsoleOptions
    return { ctx: ctx as never, sessions, options, installProfile, openSupervisor,
      fireDisposed: (old: object) => { for (const fn of [...disposers]) fn(old) },
      setLive: (value: boolean) => { live = value } }
  }

  // Reproduce installProfile's real side effect: the staged Authority is
  // consumed by activation and its finally disposes it, deliberately leaving
  // the retired startup in the WeakMap keyed by the root context.
  async function stageRetired(ctx: unknown, options: InstallationConsoleOptions, kind: 'fresh' | 'legacy') {
    stageAuthorityLaunch(ctx as never, {
      profile: { ...reservation.profile, run: 'r', bindingEpoch: 'e', anchor: 'a' },
      locator: 'l', root: options.dir, endpointDirectory: options.dir,
      budget: { signal: new AbortController().signal, deadlineMonoMs: Number.MAX_SAFE_INTEGER },
      artifact: digest('artifact'), install: options.install, health: digest('health'), activation: 'epoch',
      hostKind: options.host, config: digest('config'), connection: digest('connection'),
      installation: kind === 'fresh'
        ? { kind, operation: reservation.operation, verifyNoLegacy: () => true }
        : { kind, claim: { isolation: { sourceDigest: digest('s') }, claims: [], op: reservation.operation },
            verify: () => true },
    } as never)
    const startup = installedAuthority(ctx as never)
    if (startup) startup.consumed = true
    await disposeInstalledAuthority(ctx as never)
  }

  it('refuses without a real terminal, a matching Profile or live continuity before reading a verb', async () => {
    fakeTty(false)
    const { ctx, options, installProfile } = fixture()
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ outcome: 'unavailable' })
    fakeTty(true)
    const swapped = { ...options, dir: options.dir + '-other' }
    await expect(runInstallationConsole(ctx, swapped)).resolves.toEqual({ outcome: 'unavailable' })
    expect(prompts.questions).toHaveLength(0)
    expect(installProfile).not.toHaveBeenCalled()
  })

  it('cancels on a malformed verb and on prompt abort without invoking the installer', async () => {
    fakeTty(true)
    const { ctx, options, installProfile } = fixture()
    prompts.answers.push('bogus')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ outcome: 'cancelled' })
    prompts.abort = true
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ outcome: 'cancelled' })
    expect(installProfile).not.toHaveBeenCalled()
  })

  it('reports only the diagnostic status word', async () => {
    fakeTty(true)
    const { ctx, options, installProfile, openSupervisor } = fixture()
    prompts.answers.push('status')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({
      verb: 'status', outcome: 'completed', status: 'initialization-required' })
    expect(installProfile).not.toHaveBeenCalled()
    expect(openSupervisor).not.toHaveBeenCalled()
  })

  it('runs init through the verified installer and reports activation-required', async () => {
    fakeTty(true)
    const { ctx, options, installProfile } = fixture()
    installProfile.mockImplementation(async () => {
      await stageRetired(ctx, options, 'fresh')
      return { reservation }
    })
    prompts.answers.push('init')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'init', outcome: 'activation-required' })
    expect(installProfile).toHaveBeenCalledWith('fresh', undefined)
  })

  it('reports failed when the installer succeeds without the exact retired startup', async () => {
    fakeTty(true)
    const { ctx, options, installProfile } = fixture()
    installProfile.mockResolvedValue({ reservation } as never)
    prompts.answers.push('init')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'init', outcome: 'failed' })
    // A live or unretired startup is never a clean postcondition either.
    installProfile.mockImplementation(async () => {
      await stageRetired(ctx, options, 'fresh')
      const startup = installedAuthority(ctx)!
      startup.retired = false
      return { reservation }
    })
    prompts.answers.push('init')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'init', outcome: 'failed' })
  })

  it.each<[{ receipt?: { ok?: boolean; error?: { code?: string } } }, string]>([
    [{ receipt: { ok: true } }, 'activation-required'],
    [{ receipt: { ok: false } }, 'receipt-failed'],
    [{ receipt: { ok: false, error: { code: 'outcome-unknown' } } }, 'outcome-unknown'],
    [{}, 'outcome-unknown'],
  ])('reports the migration outcome %s as %s', async (value, outcome) => {
    fakeTty(true)
    const { ctx, options, installProfile } = fixture()
    installProfile.mockImplementation(async () => {
      await stageRetired(ctx, options, 'legacy')
      return { reservation, ...value }
    })
    prompts.answers.push('migrate')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'migrate', outcome })
    expect(installProfile).toHaveBeenCalledWith('legacy', undefined)
  })

  it('refuses migrate without the original live session and fails closed when it changes mid-install', async () => {
    fakeTty(true)
    const { ctx, options, sessions, installProfile } = fixture()
    ;(options as { sessionId?: string }).sessionId = undefined
    prompts.answers.push('migrate')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'migrate', outcome: 'refused' })
    expect(installProfile).not.toHaveBeenCalled()
    const live = { ...options, sessionId: 's1' }
    installProfile.mockImplementation(async () => {
      await stageRetired(ctx, live, 'legacy')
      sessions.set('s1', {})
      return { reservation, receipt: { ok: true } }
    })
    prompts.answers.push('migrate')
    await expect(runInstallationConsole(ctx, live)).resolves.toEqual({ verb: 'migrate', outcome: 'failed' })
  })

  it('refuses migrate after session/disposed even when the same object is rebound', async () => {
    fakeTty(true)
    const { ctx, options, sessions, installProfile, fireDisposed } = fixture()
    prompts.answers.push('migrate')
    prompts.onQuestion = () => { fireDisposed(sessions.get('s1')!) }
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'migrate', outcome: 'refused' })
    expect(installProfile).not.toHaveBeenCalled()
  })

  it('swallows installer failures into bounded feedback and never calls back after drift', async () => {
    fakeTty(true)
    const { ctx, options, installProfile, setLive } = fixture()
    installProfile.mockImplementation(async () => {
      setLive(false)
      throw new Error('internal detail')
    })
    prompts.answers.push('init')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'init', outcome: 'failed' })
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ outcome: 'unavailable' })
    expect(installProfile).toHaveBeenCalledTimes(1)
  })

  it('refuses recover without the pinned journal and never asks the terminal for an operation', async () => {
    fakeTty(true)
    const { ctx, options, installProfile } = fixture()
    prompts.answers.push('recover')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'recover', outcome: 'refused' })
    expect(prompts.questions).toHaveLength(1)
    expect(installProfile).not.toHaveBeenCalled()
  })

  function supervisorFixture(ready: boolean) {
    const session = { run: 'r', ready: Promise.resolve(ready), exited: Promise.resolve(false), stop: vi.fn() }
    const supervisor = { start: vi.fn(() => session), close: vi.fn(async () => undefined) }
    return { session, supervisor }
  }

  it('activates Native only after the one-use code and hands the live pair to the caller', async () => {
    fakeTty(true)
    const { ctx, options, openSupervisor } = fixture()
    const { session, supervisor } = supervisorFixture(true)
    openSupervisor.mockResolvedValue(supervisor)
    prompts.answers.push('activate')
    const result = await runInstallationConsole(ctx, options)
    expect(result).toMatchObject({ verb: 'activate', outcome: 'started' })
    expect(result.session).toBe(session)
    expect(result.supervisor).toBe(supervisor)
    expect(supervisor.start).toHaveBeenCalledWith()
    expect(supervisor.close).not.toHaveBeenCalled()
    expect(prompts.questions).toHaveLength(2)
    expect(prompts.questions[1]).toContain(options.install)
    expect(prompts.questions[1]).toContain('"host":"cli"')
    expect(prompts.questions[1]).toContain('"mode":"native"')
  })

  it('declines activation on a wrong code without opening the supervisor', async () => {
    fakeTty(true)
    const { ctx, options, openSupervisor } = fixture()
    prompts.answers.push('activate', 'wrong')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'activate', outcome: 'cancelled' })
    expect(openSupervisor).not.toHaveBeenCalled()
  })

  it('closes the supervisor on an unready or throwing start without touching unrelated runs', async () => {
    fakeTty(true)
    const { ctx, options, openSupervisor } = fixture()
    const failed = supervisorFixture(false)
    openSupervisor.mockResolvedValueOnce(failed.supervisor)
    prompts.answers.push('activate')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'activate', outcome: 'failed' })
    expect(failed.supervisor.close).toHaveBeenCalledOnce()
    const throwing = supervisorFixture(true)
    throwing.supervisor.start.mockImplementation(() => { throw new Error('no') })
    openSupervisor.mockResolvedValueOnce(throwing.supervisor)
    prompts.answers.push('activate')
    await expect(runInstallationConsole(ctx, options)).resolves.toEqual({ verb: 'activate', outcome: 'failed' })
    expect(throwing.supervisor.close).toHaveBeenCalledOnce()
  })

  it('returns cleanup-incomplete with the unclosed supervisor when close fails', async () => {
    fakeTty(true)
    const { ctx, options, openSupervisor } = fixture()
    const { supervisor } = supervisorFixture(false)
    supervisor.close.mockRejectedValue(new Error('stuck'))
    openSupervisor.mockResolvedValue(supervisor)
    prompts.answers.push('activate')
    const result = await runInstallationConsole(ctx, options)
    expect(result).toMatchObject({ verb: 'activate', outcome: 'cleanup-incomplete' })
    expect(result.supervisor).toBe(supervisor)
  })
})
