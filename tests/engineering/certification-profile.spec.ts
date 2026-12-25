import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import { checkCertificationRegistry, readTargets } from '../../scripts/lib/certification.mjs'
import {
  CERTIFICATION_PROFILE_ENV,
  frozenAcceptanceDigest,
  readAllCertificationTargets,
  resolveCertificationProfile,
  scopeCertificationInputs,
} from '../../scripts/lib/certification-profile.mjs'
import { checkFormalCertification } from '../../scripts/check-formal-certification.mjs'
import { main as checkCertificationMain } from '../../scripts/check-certification.mjs'
import { certificationProfile } from '../../scripts/ci/plan.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function acceptanceFixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'cert-profile-'))
  roots.push(root)
  mkdirSync(join(root, 'scripts/acceptance'), { recursive: true })
  mkdirSync(join(root, 'src/compat'), { recursive: true })
  for (const file of ['model.json', 'certification.json', 'stage-6.json', 'certification-profiles.json']) {
    cpSync(join(REPO_ROOT, 'scripts/acceptance', file), join(root, 'scripts/acceptance', file))
  }
  cpSync(join(REPO_ROOT, 'scripts/acceptance/cases'), join(root, 'scripts/acceptance/cases'), { recursive: true })
  cpSync(join(REPO_ROOT, 'src/compat/dsh-version.ts'), join(root, 'src/compat/dsh-version.ts'))
  cpSync(join(REPO_ROOT, 'src/compat/auto-review-contract.ts'), join(root, 'src/compat/auto-review-contract.ts'))
  return root
}

const IDENTITY = { testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40), dirty: false }

describe('certification profile resolution', () => {
  it('resolves full (19/559) and dsh-0.2.2-rc.5 (11/215) with exact counts', () => {
    const full = resolveCertificationProfile(REPO_ROOT)
    expect(full).toMatchObject({
      id: 'full',
      source: 'file',
      expectedTargets: 19,
      expectedSlots: 559,
    })
    expect(full.targetIds).toHaveLength(19)
    expect(full.targetIds).toEqual(readAllCertificationTargets(REPO_ROOT).map(target => target.id))

    const rc5 = resolveCertificationProfile(REPO_ROOT, { profile: 'dsh-0.2.2-rc.5' })
    expect(rc5).toMatchObject({
      id: 'dsh-0.2.2-rc.5',
      source: 'file',
      dshBaseline: '0.2.2-rc.5',
      expectedTargets: 11,
      expectedSlots: 215,
    })
    expect(rc5.targetIds).toHaveLength(11)

    const builtFull = buildCertificationRequirements(REPO_ROOT)
    expect(builtFull.errors).toEqual([])
    expect(builtFull.targets).toHaveLength(19)
    expect(builtFull.requirements).toHaveLength(559)
    expect(builtFull.profile).toEqual({ id: 'full', expectedTargets: 19, expectedSlots: 559 })

    const builtRc5 = buildCertificationRequirements(REPO_ROOT, { profile: 'dsh-0.2.2-rc.5' })
    expect(builtRc5.errors).toEqual([])
    expect(builtRc5.targets).toHaveLength(11)
    expect(builtRc5.requirements).toHaveLength(215)
    expect(builtRc5.profile).toEqual({ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 })
    expect(builtRc5.targets.map(target => target.id)).toEqual(rc5.targetIds)
  })

  it('selects only the 8 rc5 non-TUI plus 3 TUI targets and keeps full selection unchanged', () => {
    const rc5Targets = readTargets(REPO_ROOT, { profile: 'dsh-0.2.2-rc.5' })
    expect(rc5Targets).toHaveLength(11)
    expect(rc5Targets.filter(target => target.host === 'tui').map(target => target.id)).toEqual([
      'CT-tui-darwin-0202',
      'CT-tui-linux-0202',
      'CT-tui-win32-0202',
    ])
    expect(rc5Targets.filter(target => target.host !== 'tui')).toHaveLength(8)
    expect(rc5Targets.some(target => target.id === 'CT-desktop-linux-rc5')).toBe(false)
    expect(rc5Targets.filter(target => target.host !== 'tui').every(target => target.dshVersion === 'dsh-0.2.2-rc.5')).toBe(true)
    expect(rc5Targets.some(target => target.dshVersion === 'dsh-0.2.3-alpha.4')).toBe(false)
    expect(rc5Targets.some(target => target.dshVersion === 'support-matrix')).toBe(false)

    const fullTargets = readTargets(REPO_ROOT)
    expect(fullTargets.map(target => target.id)).toEqual(readAllCertificationTargets(REPO_ROOT).map(target => target.id))
    expect(fullTargets).toHaveLength(19)
  })

  it('selects the profile from DSH_CERT_MATRIX_PROFILE when no explicit profile is given', () => {
    const viaOption = resolveCertificationProfile(REPO_ROOT, {
      env: { [CERTIFICATION_PROFILE_ENV]: 'dsh-0.2.2-rc.5' },
    })
    expect(viaOption.id).toBe('dsh-0.2.2-rc.5')
    expect(viaOption.expectedTargets).toBe(11)
    const built = buildCertificationRequirements(REPO_ROOT, {
      env: { [CERTIFICATION_PROFILE_ENV]: 'dsh-0.2.2-rc.5' },
    })
    expect(built.errors).toEqual([])
    expect(built.targets).toHaveLength(11)
    expect(built.requirements).toHaveLength(215)
  })

  it('rejects unknown and invalid profile selections', () => {
    expect(() => resolveCertificationProfile(REPO_ROOT, { profile: 'not-a-profile' }))
      .toThrow(/unknown certification profile/u)
    const built = buildCertificationRequirements(REPO_ROOT, { profile: 'not-a-profile' })
    expect(built.requirements).toEqual([])
    expect(built.errors.join('\n')).toMatch(/unknown certification profile/u)
  })

  it('rejects a tampered frozen digest or frozen input', () => {
    const digest = frozenAcceptanceDigest(REPO_ROOT)
    expect(digest.digest).toBe('790c5a687ffe8ae0d00a0926ff4c377eb3f6da53af0eeb72ed1fa06f6a95ec5b')
    expect(digest.files).toContain('scripts/acceptance/model.json')
    expect(digest.files).toContain('scripts/acceptance/certification.json')
    expect(digest.files).toContain('scripts/acceptance/stage-6.json')
    expect(digest.files).toContain('scripts/acceptance/cases/5f-a-gov.json')

    const digestRoot = acceptanceFixtureRoot()
    const profilesPath = join(digestRoot, 'scripts/acceptance/certification-profiles.json')
    const profiles = JSON.parse(readFileSync(profilesPath, 'utf8'))
    profiles.frozen.digest = '0'.repeat(64)
    writeFileSync(profilesPath, JSON.stringify(profiles))
    expect(() => resolveCertificationProfile(digestRoot)).toThrow(/frozen acceptance digest mismatch/u)

    const inputRoot = acceptanceFixtureRoot()
    const stageFile = join(inputRoot, 'scripts/acceptance/stage-6.json')
    writeFileSync(stageFile, `${readFileSync(stageFile, 'utf8')}\n`)
    expect(() => resolveCertificationProfile(inputRoot)).toThrow(/frozen acceptance digest mismatch/u)
  })

  it('supports synthetic full profiles without a profiles file but rejects non-full or env selections', () => {
    const root = acceptanceFixtureRoot()
    rmSync(join(root, 'scripts/acceptance/certification-profiles.json'))
    const synthetic = resolveCertificationProfile(root)
    expect(synthetic).toMatchObject({
      id: 'full',
      source: 'synthetic',
      expectedTargets: 19,
      expectedSlots: null,
    })
    expect(resolveCertificationProfile(root, { profile: 'full' }).source).toBe('synthetic')
    expect(() => resolveCertificationProfile(root, { profile: 'dsh-0.2.2-rc.5' }))
      .toThrow(/unknown certification profile/u)
    expect(() => resolveCertificationProfile(root, { env: { [CERTIFICATION_PROFILE_ENV]: 'full' } }))
      .toThrow(/certification profiles file is missing/u)

    const built = buildCertificationRequirements(root)
    expect(built.errors).toEqual([])
    expect(built.targets).toHaveLength(19)
    expect(built.requirements).toHaveLength(559)
    expect(built.profile).toEqual({ id: 'full', expectedTargets: 19, expectedSlots: 559 })

    const builtEnv = buildCertificationRequirements(root, {
      env: { [CERTIFICATION_PROFILE_ENV]: 'full' },
    })
    expect(builtEnv.requirements).toEqual([])
    expect(builtEnv.errors.join('\n')).toMatch(/certification profiles file is missing/u)
  })

  it('scopes matrix inputs without mutating the frozen JSON objects', () => {
    const profile = resolveCertificationProfile(REPO_ROOT, { profile: 'dsh-0.2.2-rc.5' })
    const certification = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/acceptance/certification.json'), 'utf8'))
    const stage = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/acceptance/stage-6.json'), 'utf8'))
    const cases = [
      ...JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/acceptance/cases/5f-d-host.json'), 'utf8')),
      {
        id: 'ACC-TEST-SCOPE',
        targets: ['CT-web-darwin-rc5', 'CT-web-darwin-alpha4'],
        applicability: {
          exclusions: [
            { target: 'CT-web-darwin-alpha4', versions: ['dsh-0.2.3-alpha.4'], code: 'frozen-target-no-ssh-backend', reason: 'fixture' },
            { target: 'CT-web-darwin-rc5', versions: ['dsh-0.2.2-rc.5'], code: 'frozen-target-no-ssh-backend', reason: 'fixture' },
          ],
        },
      },
    ]
    const before = structuredClone({ certification, stage, cases })
    const scoped = scopeCertificationInputs({ certification, stage, cases, profile })
    expect({ certification, stage, cases }).toEqual(before)
    expect(scoped.certification.targets).toHaveLength(11)
    expect(scoped.certification.targets.every((target: { id: string }) => profile.targetIds.includes(target.id))).toBe(true)
    expect(scoped.stage.frozenDenominators.certificationTargets).toBe(11)
    for (const item of scoped.cases) {
      if (Array.isArray(item.targets)) {
        expect(item.targets.every((id: string) => profile.targetIds.includes(id))).toBe(true)
      }
      if (Array.isArray(item.applicability?.exclusions)) {
        expect(item.applicability.exclusions.every((exclusion: { target: string }) => profile.targetIds.includes(exclusion.target))).toBe(true)
      }
    }
    const scopedCase = scoped.cases.find((item: { id: string }) => item.id === 'ACC-TEST-SCOPE')
    expect(scopedCase.targets).toEqual(['CT-web-darwin-rc5'])
    expect(scopedCase.applicability.exclusions.map((exclusion: { target: string }) => exclusion.target)).toEqual(['CT-web-darwin-rc5'])

    const full = resolveCertificationProfile(REPO_ROOT, { profile: 'full' })
    const fullScoped = scopeCertificationInputs({ certification, stage, cases, profile: full })
    expect(fullScoped.certification).toBe(certification)
    expect(fullScoped.stage).toBe(stage)
    expect(fullScoped.cases).toBe(cases)
  })
})

describe('certification gates honor profiles', () => {
  it('reports profile metadata from checkCertificationRegistry for full and rc5 roots', () => {
    const root = acceptanceFixtureRoot()
    const rc5 = checkCertificationRegistry(root, {
      profile: 'dsh-0.2.2-rc.5',
      identity: IDENTITY,
      manifest: { artifacts: [] },
    })
    expect(rc5.targets).toBe(11)
    expect(rc5.requirements).toBe(215)
    expect(rc5.profile).toEqual({ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 })

    const full = checkCertificationRegistry(root, {
      identity: IDENTITY,
      manifest: { artifacts: [] },
    })
    expect(full.targets).toBe(19)
    expect(full.requirements).toBe(559)
    expect(full.profile).toEqual({ id: 'full', expectedTargets: 19, expectedSlots: 559 })
  })

  it('passes the selected profile through check-certification and check-formal-certification', () => {
    const root = acceptanceFixtureRoot()
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['add', '-A'], { cwd: root })
    execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-q', '-m', 'fixture'], { cwd: root })
    const output: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { output.push(values.map(String).join(' ')) })
    const code = checkCertificationMain(['--profile', 'dsh-0.2.2-rc.5', '--json'], root)
    expect(code).toBe(0)
    const report = JSON.parse(output.join('\n'))
    expect(report.profile).toEqual({ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 })
    expect(report.targets).toBe(11)
    vi.restoreAllMocks()

    const formal = checkFormalCertification(REPO_ROOT, {
      profile: 'dsh-0.2.2-rc.5',
      identity: IDENTITY,
      manifestValue: { schema: 1, artifacts: [] },
    })
    expect(formal.ok).toBe(false)
    expect(formal.certification.targets).toBe(11)
    expect(formal.errors.join('\n')).toMatch(/\/11/u)
  })

  it('maps refactor lanes to dsh-0.2.2-rc.5 and main lanes to full', () => {
    expect(certificationProfile({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' })).toBe('full')
    expect(certificationProfile({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/develop' })).toBe('dsh-0.2.2-rc.5')
    expect(certificationProfile({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop' })).toBe('dsh-0.2.2-rc.5')
    expect(certificationProfile({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' })).toBe('full')
  })
})
