import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyS66Evidence } from '../../scripts/ci/verify-s66-evidence.mjs'

const SHA = 'a'.repeat(40)
const TREE = 'b'.repeat(40)
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 's66-evidence-'))
  roots.push(root)
  return root
}

function hash(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function fixture(options: { tamperTarball?: boolean; capabilitySupportedOnFailure?: boolean; certificationWithoutTargets?: boolean; divergentWindowsLib?: boolean } = {}): string {
  const root = scratch()
  for (const platform of ['darwin', 'linux', 'win32']) {
    const directory = join(root, `s66-evidence-${platform}`)
    mkdirSync(directory, { recursive: true })
    const scoped = Buffer.from(`scoped-${platform}`)
    const alias = Buffer.from(`alias-${platform}`)
    writeFileSync(join(directory, 'scoped.tgz'), options.tamperTarball && platform === 'linux' ? Buffer.from('tampered') : scoped)
    writeFileSync(join(directory, 'alias.tgz'), alias)
    writeFileSync(join(directory, 'dual-manifest.json'), JSON.stringify({
      schema: 1,
      build: { key: 'c'.repeat(64), inputDigest: 'd'.repeat(64), libDigest: options.divergentWindowsLib && platform === 'win32' ? '0'.repeat(64) : 'e'.repeat(64), platform, arch: 'x64', node: '24.22.3' },
      packages: [
        { name: '@dsh-electron/dsh-plugin-multi-root-workspace', tarball: 'scoped.tgz', sha256: hash(scoped), bytes: scoped.length },
        { name: 'dsh-plugin-multi-root-workspace', tarball: 'alias.tgz', sha256: hash(alias), bytes: alias.length },
      ],
      normalized: { memberCount: 416, normalizedDigest: 'f'.repeat(64) },
    }))
    writeFileSync(join(directory, 's66-meta.json'), JSON.stringify({ schema: 1, sha: SHA, tree: TREE, platform }))
    writeFileSync(join(directory, 'stage-exit.json'), JSON.stringify({
      gate: 'acceptance:stage-exit',
      mode: 'explicit-stage-exit',
      stage: 'S6-6',
      current: 'S6-6',
      status: 'PASS',
      certification: false,
      errors: [],
      due: { mappings: { total: 41, resolved: 41, pending: 0 } },
      sharedLogic: { executed: true, assertions: 3, passed: 3, failed: 0 },
      runtimeObligations: { executed: true, obligations: 3, passed: 3, failed: 0, tests: 4, passedTests: 4, failedTests: 0 },
      nativeRegistration: { required: { darwin: 1, linux: 1, win32: 1 } },
      acceptanceEvidence: { certification: false },
    }))
    writeFileSync(join(directory, 'certification-report.json'), JSON.stringify({
      schema: 1,
      testedCommit: SHA,
      testedTree: TREE,
      dirty: false,
      artifacts: [
        { name: '@dsh-electron/dsh-plugin-multi-root-workspace', tarballSha256: hash(scoped), bytes: scoped.length },
        { name: 'dsh-plugin-multi-root-workspace', tarballSha256: hash(alias), bytes: alias.length },
      ],
      artifactChecks: [{ id: 'parity', result: 'pass' }, { id: 'packed', result: 'pass' }],
      certification: options.certificationWithoutTargets === true,
      certified: 0,
      targets: 19,
      status: options.certificationWithoutTargets === true ? 'FAIL' : 'NOT_RUN',
    }))
    const capability = options.capabilitySupportedOnFailure === true
      ? { ok: false, gates: {}, counts: { SUPPORTED: 1 } }
      : { ok: false, gates: {}, counts: { SUPPORTED: 0, UNVERIFIED: 55 } }
    writeFileSync(join(directory, 'capability-check.json'), JSON.stringify(capability))
  }
  return root
}

describe('S6-6 same-commit evidence gate', () => {
  it('accepts three platforms only when commit, tree, stage exit, artifacts and reports agree', () => {
    const result = verifyS66Evidence(fixture(), { sha: SHA, tree: TREE })
    expect(result.ok).toBe(true)
    expect(result.platforms).toEqual(['darwin', 'linux', 'win32'])
    expect(result.errors).toEqual([])
  })

  it('rejects a tampered tarball, a missing platform and a cross-commit report', () => {
    const tampered = verifyS66Evidence(fixture({ tamperTarball: true }), { sha: SHA, tree: TREE })
    expect(tampered.ok).toBe(false)
    expect(tampered.errors.join('\n')).toMatch(/linux .*tarball sha256 mismatch/u)

    const root = fixture()
    rmSync(join(root, 's66-evidence-win32'), { recursive: true, force: true })
    const missing = verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(missing.ok).toBe(false)
    expect(missing.errors.join('\n')).toMatch(/missing platform artifact for win32/u)

    const cross = verifyS66Evidence(fixture(), { sha: 'f'.repeat(40), tree: TREE })
    expect(cross.ok).toBe(false)
    expect(cross.errors.join('\n')).toMatch(/meta sha mismatch/u)
  })

  it('rejects cross-platform build divergence', () => {
    const divergent = verifyS66Evidence(fixture({ divergentWindowsLib: true }), { sha: SHA, tree: TREE })
    expect(divergent.ok).toBe(false)
    expect(divergent.errors.join('\n')).toMatch(/cross-platform libDigest mismatch/u)
  })

  it('rejects false certification claims and SUPPORTED capabilities under failing gates', () => {
    const claimed = verifyS66Evidence(fixture({ certificationWithoutTargets: true }), { sha: SHA, tree: TREE })
    expect(claimed.ok).toBe(false)
    expect(claimed.errors.join('\n')).toMatch(/19\/19 exact targets/u)

    const supported = verifyS66Evidence(fixture({ capabilitySupportedOnFailure: true }), { sha: SHA, tree: TREE })
    expect(supported.ok).toBe(false)
    expect(supported.errors.join('\n')).toMatch(/cannot report SUPPORTED capabilities/u)
  })
})
