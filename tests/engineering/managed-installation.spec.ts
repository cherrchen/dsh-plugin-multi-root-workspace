import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir, type } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as formal from '../../scripts/check-formal-certification.mjs'
import * as product from '../../scripts/check-stage6-product.mjs'
import { CATALOG_FILE, canonicalJson, stableJson } from '../../scripts/lib/capability-catalog.mjs'
import * as certification from '../../scripts/lib/certification.mjs'
import { CERTIFICATION_PROFILES_FILE, frozenAcceptanceFiles } from '../../scripts/lib/certification-profile.mjs'
import { manageCertifiedProfile } from '../../scripts/lib/managed-installation.mjs'

const repo = resolve(import.meta.dirname, '../..')
const denied = 'installation-continuity-unknown'
const missing = 'missing independent management approval and observations'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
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
function selection() {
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
  const version = '0.0.0-test'
  const manifest = {
    buildKey: digest('key'), inputDigest: digest('inputs'), libDigest: digest('lib'),
    provenance: { normalized: { coreDigest } }, artifacts: [{ name, version, tarballSha256: artifact, coreDigest }],
  }
  pair.mockResolvedValue({ manifest })
  const row = {
    id: 'unit', mode: 'native', host: 'cli', dsh: '0.2.2-rc.5', hostVersion: '0.2.2-rc.5',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch, node: process.versions.node,
    abi: process.versions.modules, source: 'verified', packageName: name, version, core: coreDigest, tarball: artifact,
    adapter: manifest.inputDigest, provider: manifest.inputDigest, runtime: certification.certificationFlagsDigest(manifest),
  }
  const bytes = stableJson({ contexts: [row] })
  mkdirSync(dirname(join(root, CATALOG_FILE)), { recursive: true })
  writeFileSync(join(root, CATALOG_FILE), bytes)
  const evidencePin = {
    catalog: digest(bytes), certification: digest(canonicalJson(row)), packageName: name, version, dsh: row.dsh,
    adapter: row.adapter, provider: row.provider, runtime: row.runtime,
  }
  const deployment = {
    inspect: vi.fn(() => ({ host: row.host, coreDigest, artifact, evidencePin })),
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
