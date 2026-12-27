import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release, tmpdir, type } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as formal from '../../scripts/check-formal-certification.mjs'
import * as product from '../../scripts/check-stage6-product.mjs'
import { MAX_EVIDENCE_BYTES } from '../../scripts/lib/acceptance-evidence.mjs'
import { CATALOG_FILE, canonicalJson, stableJson } from '../../scripts/lib/capability-catalog.mjs'
import * as certification from '../../scripts/lib/certification.mjs'
import * as packed from '../../scripts/lib/packed-lifecycle.mjs'
import { CERTIFICATION_PROFILES_FILE, frozenAcceptanceFiles } from '../../scripts/lib/certification-profile.mjs'
import { manageCertifiedProfile } from '../../scripts/lib/managed-installation.mjs'

const repo = resolve(import.meta.dirname, '../..')
const denied = 'installation-continuity-unknown'
const missing = 'missing independent management approval and observations'
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const budget = () => ({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10_000 })
const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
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
      'export function inspectHostProgram(entry) { return entry }',
      'export function verifyInstalledModes() {}',
      'export function openInstalledSupervisor(input) { return input }',
      'export function installProfile(_ctx, input) { return input }',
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
  const run = (kind = 'open') => manageCertifiedProfile(root, service, {
    kind, operation: 'unit', ctx: { get: () => ({ dir: snapshot.dir }) },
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
})
