import { execFileSync, spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SUPPORTED_DSH_RELEASES } from '../src/compat/dsh-version.ts'
import { waitForMainCI } from '../scripts/verify-release-ci.mjs'
import { distTagFor, isPrerelease } from '../scripts/release-channel.mjs'
import { planMatrix, nodeForRelease, versionLanePolicy, coverageVersion, refactorLane, certificationProfile } from '../scripts/ci/plan.mjs'
import { artifactName, platformForImage, productionCases, verifyProductionCases, verifyResults } from '../scripts/ci/gate.mjs'
import { REQUIRED_COMMANDS, planPlatformLanes, recordRequiredChecks } from '../scripts/ci/platform-lanes.mjs'
import { atomicWriteJson } from '../scripts/lib/test-evidence.mjs'
import ubuntuOnly from '../scripts/ci/ubuntu-only.json' with { type: 'json' }

const read = (path: string): string => readFileSync(path, 'utf8')
const artifactSuffix = '-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}'

describe('CI workflow gates', () => {
  it('checks out an independent local lane with real history before repinning', () => {
    const runner = read('scripts/ci/run-group.mjs')
    const checkout = "await step('source', process.execPath, [fileURLToPath(new URL('./version-checkout.mjs', import.meta.url))])"
    expect(runner).toContain(checkout)
    expect(runner.indexOf(checkout)).toBeLessThan(runner.indexOf("await step('repoint'"))
    const root = mkdtempSync(join(tmpdir(), 'version lane-'))
    const source = join(root, 'source # 中文')
    const lane = join(root, 'lane')
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)))
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
    const run = (sha: string) => spawnSync(process.execPath, [join(process.cwd(), 'scripts/ci/version-checkout.mjs')], {
      cwd: lane, encoding: 'utf8',
      env: { ...process.env, GITHUB_WORKSPACE: source, GITHUB_SHA: sha,
        GIT_DIR: join(source, '.git'), GIT_WORK_TREE: source, GIT_INDEX_FILE: join(root, 'foreign-index') },
    })
    try {
      // The enclosing workflow may have checked out only one commit.
      mkdirSync(source)
      mkdirSync(lane)
      git(source, 'init', '-q', '--template=')
      git(source, 'config', 'user.name', 'CI fixture')
      git(source, 'config', 'user.email', 'fixture@example.invalid')
      const commit = (version: string) => {
        writeFileSync(join(source, 'package.json'), JSON.stringify({ version }) + '\n')
        git(source, 'add', 'package.json')
        git(source, 'commit', '--no-gpg-sign', '-qm', version)
        return git(source, 'rev-parse', 'HEAD')
      }
      const parent = commit('1.0.0')
      const sha = commit('1.0.1')
      git(source, 'remote', 'add', 'origin', 'https://example.invalid/unused')
      git(source, 'config', 'credential.helper', 'unused-fixture')
      const config = readFileSync(join(source, '.git/config'))
      const tree = git(source, 'rev-parse', 'HEAD^{tree}')
      const index = readFileSync(join(source, '.git/index'))
      expect(run('HEAD').stderr).toContain('Invalid local CI source')
      expect(run(parent).stderr).toContain('Unexpected CI commit')
      const extra = join(source, 'unexpected-file')
      writeFileSync(extra, 'dirty')
      expect(run(sha).stderr).toContain('Dirty initial CI checkout')
      rmSync(extra)
      expect(existsSync(join(lane, '.git'))).toBe(false)
      const result = run(sha)
      expect(result.status, result.stderr).toBe(0)
      expect(git(lane, 'rev-parse', 'HEAD', 'HEAD^{tree}', 'HEAD^').split(/\r?\n/u)).toEqual([sha, tree, parent])
      expect(git(lane, 'branch', '--show-current')).toBe('')
      expect(git(lane, 'status', '--porcelain')).toBe('')
      expect(git(lane, 'remote')).toBe('')
      expect(readFileSync(join(lane, '.git/config'), 'utf8')).not.toContain('unused-fixture')
      expect(existsSync(join(lane, '.git/objects/info/alternates'))).toBe(false)
      expect(existsSync(join(root, 'foreign-index'))).toBe(false)
      writeFileSync(join(lane, 'package.json'), '{}')
      expect(git(lane, 'status', '--porcelain')).toContain('package.json')
      expect(run(sha).stderr).toContain('empty lane')
      expect(readFileSync(join(source, '.git/index'))).toEqual(index)
      expect(git(source, 'status', '--porcelain')).toBe('')
      expect(readFileSync(join(source, '.git/config'))).toEqual(config)
      renameSync(lane, join(root, 'previous'))
      mkdirSync(lane)
      git(source, 'fetch', '-q', '--depth=1', '--no-tags', pathToFileURL(join(root, 'previous')).href, sha)
      expect(run(sha).stderr).toContain('incomplete history')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('chooses the PR destination and keeps main and unknown refs on full compatibility', () => {
    const branch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feat/refactor-distribution-certification' }
    expect(refactorLane(branch)).toBe(true)
    expect(coverageVersion(branch)).toBe('0.2.2-rc.5')
    expect(certificationProfile(branch)).toBe('dsh-0.2.2-rc.5')
    expect(certificationProfile({ ...branch, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' })).toBe('full')
    expect(refactorLane({ ...branch, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'main' })).toBe(false)
    expect(refactorLane({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop' })).toBe(true)
    for (const ref of ['refs/heads/main', 'refs/tags/develop', 'refs/heads/other', '']) {
      expect(refactorLane({ ...branch, GITHUB_REF: ref })).toBe(false)
    }
    const plan = planMatrix(true, true)
    expect(plan.map(entry => entry.os)).toEqual(['ubuntu-latest', 'ubuntu-22.04', 'macos-latest', 'windows-latest'])
    for (const entry of plan) expect(entry).toMatchObject({ versions: ['0.2.2-rc.5'], node: '24.9.0' })
  })

  it('uses windows-2025 only on develop and PRs targeting develop', () => {
    const branch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop' }
    const pr = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: 'develop', GITHUB_REF: 'refs/pull/17/merge' }
    for (const env of [branch, { ...branch, GITHUB_EVENT_NAME: 'push' }, pr]) {
      const matrix = planMatrix(true, refactorLane(env), env)
      expect(matrix.map(row => row.os)).toEqual(['ubuntu-latest', 'ubuntu-22.04', 'macos-latest', 'windows-2025'])
      expect(matrix.every(row => row.versions.length === 1 && row.versions[0] === '0.2.2-rc.5')).toBe(true)
      expect(planMatrix(false, refactorLane(env), env)).toEqual(matrix.slice(0, 3))
      expect(planPlatformLanes(env).map(lane => lane.os)).toEqual(['macos-latest', 'ubuntu-latest', 'windows-2025'])
    }
    for (const env of [
      { ...pr, GITHUB_REF: branch.GITHUB_REF, GITHUB_BASE_REF: 'main' },
      { ...branch, GITHUB_REF: 'refs/heads/main' }, { ...branch, GITHUB_REF: 'refs/tags/develop' },
      { ...branch, GITHUB_EVENT_NAME: 'unknown' }, { ...branch, GITHUB_REF: 'refs/heads/feat/refactor-ci' },
    ]) {
      expect(planMatrix(true, refactorLane(env), env)).toEqual(planMatrix(true, refactorLane(env)))
      expect(planPlatformLanes(env).find(lane => lane.platform === 'win32')?.os).toBe('windows-latest')
    }
    expect(platformForImage('windows-2025')).toBe('win32')
    expect(() => platformForImage('windows-2022')).toThrow('Unknown CI image')
  })

  it('requires the complete production composition suite on each refactor image', () => {
    expect(productionCases).toHaveLength(7)
    const cases = productionCases.map((name: string) => ({
      file: 'tests/integration/production-composition.integration.spec.ts', name, state: 'passed',
    }))
    verifyProductionCases('image', cases)
    expect(() => verifyProductionCases('image', cases.slice(1))).toThrow('production composition')
    expect(() => verifyProductionCases('image', cases.map(item => item.name.includes('OPS') ? { ...item, name: 'unrelated' } : item))).toThrow('production composition')
    cases[0]!.state = 'skipped'
    expect(() => verifyProductionCases('image', cases)).toThrow('production composition')
  })

  it.each([true, false])('schedules each exact release once per enabled image (Windows: %s)', windows => {
    const matrix = planMatrix(windows)
    const images = ['ubuntu-latest', 'ubuntu-22.04', 'macos-latest', ...(windows ? ['windows-latest'] : [])]
    const releasesByNode = Map.groupBy(SUPPORTED_DSH_RELEASES, nodeForRelease)
    const groupsPerImage = [...releasesByNode.values()].reduce((count, versions) => count + Math.ceil(versions.length / 4), 0)
    expect([...new Set(matrix.map(entry => entry.os))]).toEqual(images)
    for (const os of images) {
      const groups = matrix.filter(entry => entry.os === os)
      expect(groups.flatMap(entry => entry.versions).sort()).toEqual([...SUPPORTED_DSH_RELEASES].sort())
      expect(new Set(groups.map(artifactName)).size).toBe(groups.length)
      expect(groups.length).toBe(groupsPerImage)
      for (const group of groups) {
        expect(group.versions.length).toBeGreaterThan(0)
        expect(group.versions.length).toBeLessThanOrEqual(4)
        expect(new Set(group.versions.map(nodeForRelease))).toEqual(new Set([group.node]))
      }
    }
  })

  it('keeps the 22 and 24 Node lanes and expands the plan in the read-only workflow', () => {
    for (const version of ['0.1.5-rc.2', '0.2.0', '0.2.1-rc.5']) expect(nodeForRelease(version)).toBe('22.19.0')
    for (const version of ['0.2.2-rc.2', '0.2.2']) expect(nodeForRelease(version)).toBe('24.9.0')
    for (const version of ['0.2.3-alpha.2', '0.2.10', '1.0.0']) expect(nodeForRelease(version)).toBe('24.22.3')
    const ci = parse(read('.github/workflows/ci.yml'))
    expect(ci.on.workflow_dispatch).toBeNull()
    expect(ci.permissions).toEqual({ contents: 'read' })
    expect(ci.jobs.verify.strategy).toEqual({
      'fail-fast': false,
      matrix: '${{ fromJSON(needs.releases.outputs.matrix) }}',
    })
    expect(ci.jobs.verify.steps.find((step: { uses?: string }) => step.uses === 'actions/setup-node@v4').with['node-version'])
      .toBe('${{ matrix.node }}')
    expect(ci.jobs.releases.steps.find((step: { id?: string }) => step.id === 'contract').env.DSH_WINDOWS_CI)
      .toBe('${{ vars.DSH_WINDOWS_CI }}')
    const node26 = ci.jobs.node26
    expect(node26['runs-on']).toBe('ubuntu-latest')
    expect(node26['timeout-minutes']).toBe(60)
    expect(node26.env.NODE_OPTIONS).toBe('--no-experimental-webstorage')
    expect(node26.steps.find((step: { uses?: string }) => step.uses === 'actions/setup-node@v4').with['node-version'])
      .toBe('26.13.1')
    const node26Commands = node26.steps.flatMap((step: { run?: string }) => step.run ? [step.run] : [])
    expect(node26Commands).toEqual([
      'node scripts/ci/install-runtime.mjs', 'pnpm compat:check', 'pnpm imports:check', 'pnpm typecheck',
      'pnpm build', 'source scripts/ci/authority-volume.sh\npnpm test --reporter=default\n', 'pnpm smoke',
    ])
    const upgrade = read('.github/workflows/upgrade.yml')
    expect(upgrade).toContain('node-version: 24.22.3')
    expect(upgrade.indexOf('run: pnpm kernel:probe')).toBeLessThan(upgrade.indexOf('run: pnpm test'))
  })

  it('keeps the dedicated ext4 volume live for each Linux Authority test step', () => {
    const mount = 'source scripts/ci/authority-volume.sh'
    const script = read('scripts/ci/authority-volume.sh')
    for (const required of ['mkfs.ext4', 'loop,nodev,nosuid', 'udevadm settle', 'trap cleanup_authority_volume EXIT',
      'export DSH_CI_AUTHORITY_VOLUME=', 'export DSH_AUTHORITY_FIXTURE_ROOT=']) expect(script).toContain(required)
    expect(read('.github/workflows/ci.yml')).toContain(mount + '\n          node scripts/ci/run-group.mjs')
    const authority = read('.github/workflows/authority-runtime.yml')
    const steps = parse(authority).jobs.posix.steps
    for (const [suite, command] of [
      ['S6-4 lifecycle', 'node scripts/check-entry-migration.mjs'],
      ['S6-5 feature and remote', 'node scripts/ci/s65/regression.mjs'],
    ] as const) {
      const step = steps.find((item: { name?: string }) => item.name === `Regress the accepted ${suite} suite`)
      expect(step?.shell).toBe('bash')
      expect(step.run).toContain(`if [[ "$RUNNER_OS" == Linux ]]; then ${mount}; fi\n${command}`)
    }
    expect(authority).toContain('DSH_DUPLICATE_')
  })

  it('keeps native and mixed suites, and runs all install and journey smokes on every image', () => {
    expect(ubuntuOnly).toEqual(expect.arrayContaining(['tests/client-*.spec.{ts,tsx}', 'tests/workflows.spec.ts']))
    for (const prefix of ['authority-', 'registry', 'shared-', 'windows-', 'worktrees-git', 'working-directory',
      'parity-matrix', 'sandbox-multi-root', 'tool-access', 'upstream-additional-roots', 'skills-linux',
      'skills-windows', 'lsp-workspaces', 'profile-isolation', 'auto-review/']) {
      expect(ubuntuOnly.some(pattern => pattern.startsWith('tests/' + prefix))).toBe(false)
    }
    const runner = read('scripts/ci/run-group.mjs')
    expect(runner).toContain("['registry:probe', '--required']")
    expect(runner.indexOf("['kernel:probe']")).toBeLessThan(runner.indexOf("await step('vitest'"))
    expect(runner).toContain('{ ...env, GITHUB_ENV: probe }')
    for (const script of ['smoke:compose', 'smoke:behavior', 'smoke:journey', 'pack:check', 'smoke:packed', 'smoke:auto-review']) {
      expect(runner).toContain("['" + script + "'")
    }
  })

  it('derives the upgrade set from the package manifest', () => {
    const workflow = read('.github/workflows/upgrade.yml')
    expect(workflow).toContain('node scripts/upgrade-dsh.mjs')
    expect(workflow).not.toContain('@deepseek-ai/dsh-client-ui-renderer@')
    const script = read('scripts/upgrade-dsh.mjs')
    expect(script).toContain('manifest.devDependencies')
    expect(script).toContain("name.startsWith('@deepseek-ai/dsh-')")
  })

  it('checks exact installations before building and runs shared static and browser checks once', () => {
    const ci = parse(read('.github/workflows/ci.yml'))
    const steps = ci.jobs.releases.steps.filter((step: { name?: string }) => !step.name?.includes('ratchet') && !step.name?.includes('identity and signed-design') && !step.name?.includes('Record required'))
    const commands = steps.flatMap((step: { run?: string }) => step.run ? [step.run] : [])
    expect(commands).toEqual([
      'node scripts/ci/plan.mjs', 'pnpm ci:platform-lanes', 'pnpm install --frozen-lockfile', 'pnpm compat:check', 'pnpm lint',
      'pnpm docs:check', 'pnpm docs:format:test', 'pnpm agents:test', 'pnpm resources:check',
      ...REQUIRED_COMMANDS.map(command => `pnpm ${command}`),
      'pnpm resources:gate -- --static', expect.stringContaining('node scripts/build-artifacts.mjs --fresh --json'),
      'node scripts/ci/install-runtime.mjs --already-installed', 'pnpm exec playwright install --with-deps chromium',
      'pnpm test:panel-browser', 'pnpm test:remote-tree-browser',
    ])
    const ratchet = ci.jobs.releases.steps.find((step: { name?: string }) => step.name === 'Enforce deletion-only legacy ratchet against PR base')
    expect(ratchet.if).toBe("github.event_name == 'pull_request'")
    expect(ratchet.run).toContain('node scripts/check-docs-format.mjs --base-legacy')
    const policyRatchet = ci.jobs.releases.steps.find((step: { name?: string }) => step.name === 'Enforce AGENTS policy ratchet against PR base')
    expect(policyRatchet.if).toBe("github.event_name == 'pull_request'")
    expect(policyRatchet.run).toContain('node scripts/check-agents.mjs --base-baseline')
    const resourceRatchet = ci.jobs.releases.steps.find((step: { name?: string }) => step.name === 'Enforce resource ratchet against PR base')
    expect(resourceRatchet.if).toBe("github.event_name == 'pull_request'")
    expect(resourceRatchet.run).toContain('node scripts/check-resource-baseline.mjs --static --base "$BASE_SHA"')
    const runner = read('scripts/ci/run-group.mjs')
    expect(runner).toContain("version === pin ? '--frozen-lockfile' : '--no-frozen-lockfile'")
    expect(runner).toContain("['scripts/upgrade-dsh.mjs', version]")
    expect(runner.indexOf("['compat:check']")).toBeLessThan(runner.indexOf("['build']"))
    expect(runner).toContain("if (full && jointRelease) await step('auto-review-fork'")
    expect(runner).toContain("if (jointRelease) await step('smoke-auto-review'")
    expect(runner).toContain("const jointRelease = AUTO_REVIEW_CONTRACT_DATA.releases.includes(version)")
    expect(runner).not.toContain('DSH_MULTI_ROOT_COMPAT')
  })

  it('caps test workers by the authorized lane count, including nested multiplication', () => {
    expect(versionLanePolicy({ versionLaneConcurrency: 1, testMaxWorkers: 2 }, 4))
      .toEqual({ lanes: 1, testMaxWorkers: 2 })
    expect(versionLanePolicy({ versionLaneConcurrency: 4, testMaxWorkers: 8 }, 4))
      .toEqual({ lanes: 4, testMaxWorkers: 2 })
    expect(versionLanePolicy({ versionLaneConcurrency: 9, testMaxWorkers: 1 }, 4))
      .toEqual({ lanes: 4, testMaxWorkers: 1 })
    expect(read('scripts/ci/run-group.mjs')).toContain('versionLanePolicy(policy, versions.length).testMaxWorkers')
  })

  it('measures coverage only on the full image branch baseline', () => {
    const runner = read('scripts/ci/run-group.mjs')
    expect(runner).toContain('const coverage = full && version === coverageVersion()')
    expect(runner).toContain("coverage ? 'test:coverage' : 'test'")
    expect(runner).toContain("DSH_COVERAGE_DIR: join(output, 'coverage')")
    const ci = parse(read('.github/workflows/ci.yml'))
    const steps = ci.jobs.verify.steps as Array<{ uses?: string; with?: Record<string, string> }>
    // The report travels with the per-version artifact, so it never needs a
    // second install or test run in the workflow.
    expect(steps.find(step => step.uses === 'actions/upload-artifact@v4')?.with).toMatchObject({
      path: '${{ runner.temp }}/ci-results',
      'if-no-files-found': 'error',
    })
  })

  it('runs the upgrade lane weekly, not only on demand', () => {
    const upgrade = read('.github/workflows/upgrade.yml')
    expect(upgrade).toContain('schedule:')
    expect(upgrade).toMatch(/cron: '[^']+'/u)
    expect(upgrade).toContain('workflow_dispatch:')
  })

  it('relaxes the gate ONLY in the upgrade lane, and only to warn', () => {
    const upgrade = read('.github/workflows/upgrade.yml')
    expect(upgrade).toContain('DSH_MULTI_ROOT_COMPAT: warn')
    // The main lane must never relax it: that is what makes its green a claim
    // about a release the allowlist actually names.
    expect(read('.github/workflows/ci.yml')).not.toContain('DSH_MULTI_ROOT_COMPAT')
  })

  it('never promotes a release from the upgrade lane itself', () => {
    const upgrade = read('.github/workflows/upgrade.yml')
    // A job that edited the allowlist would recreate the over-promise this
    // whole contract removes (ADR-0009): green is evidence, not authorization.
    expect(upgrade).not.toContain('SUPPORTED_DSH_RELEASES =')
    expect(upgrade).not.toContain('git commit')
    expect(upgrade).not.toContain('git push')
    expect(upgrade).toContain('contents: read')
  })

  it('keeps compat:check out of the upgrade lane, where it must fail by design', () => {
    // The candidate is deliberately not on the allowlist, so the static gate
    // would refuse the tree the lane exists to exercise. Naming it in the
    // promotion instructions is fine; running it as a step is not.
    expect(read('.github/workflows/upgrade.yml')).not.toContain('run: pnpm compat:check')
  })

  it('serializes Windows versions and cleans up the broker before uploading even after failure', () => {
    const ci = parse(read('.github/workflows/ci.yml'))
    const steps = ci.jobs.verify.steps as Array<{ name?: string; if?: string; uses?: string }>
    const install = steps.findIndex(step => step.name === 'Install the B9 deny-token broker')
    const verify = steps.findIndex(step => step.name === 'Verify exact releases in isolated checkouts')
    const uninstall = steps.findIndex(step => step.name === 'Uninstall the B9 broker and revoke installation rights')
    const upload = steps.findIndex(step => step.uses === 'actions/upload-artifact@v4')
    expect(install).toBeGreaterThan(-1)
    expect(install).toBeLessThan(verify)
    expect(verify).toBeLessThan(uninstall)
    expect(uninstall).toBeLessThan(upload)
    expect(steps[uninstall]!.if).toBe("always() && runner.os == 'Windows'")
    expect(steps[upload]!.if).toBe('always()')
    const runner = read('scripts/ci/run-group.mjs')
    expect(runner).toContain('resolveResourcePolicy()')
    expect(runner).toContain('policyEnvironment(policy)')
    expect(runner).toContain('Math.min(versions.length, policy.versionLaneConcurrency)')
    expect(runner).toContain('versionLanePolicy(policy, versions.length).testMaxWorkers')
    expect(runner).not.toMatch(/const workers =|DSH_TEST_MAX_WORKERS: workers|DSH_HEAVY_CONCURRENCY: '1'/u)
    expect(runner).toContain('runCommand(command, args, options)')
    expect(runner).toContain('runLocalBin(command, args, options)')
    expect(runner).not.toContain('function run(command')
    expect(runner).toContain("['smoke:packed'], 15")
  })

  it('requires isolated POSIX CLI execution, matching cleanup and an independent verdict', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.s66
    const commands = steps.map((step: { run?: string }) => step.run ?? '').join('\n')
    expect(commands).toContain('sudo mktemp -d /var/lib/s66.')
    expect(commands).toContain('find "$scratch" -xdev -mindepth 1 -delete')
    expect(commands).toContain('trap cleanup_s66_scratch EXIT')
    expect(commands).toContain('sudo rmdir -- "$scratch"')
    expect(commands).not.toContain('export TMPDIR="$RUNNER_TEMP"')
    const continuation = `!cancelled() && (steps.cli-probe.outcome == 'success' || steps.cli-probe.outputs.continue == 'true')`
    const check = steps.find((step: { run?: string }) => step.run?.includes('native-cli-check.json') && step.run?.includes('verdict.covered === verdict.required'))
    expect(check.if).toBe(`${continuation} && github.event_name == 'workflow_dispatch' && (matrix.platform != 'win32' || (github.ref == 'refs/heads/develop' || github.ref_name == 'feat/refactor-distribution-certification')) && ((github.ref != 'refs/heads/develop' && github.ref_name != 'feat/refactor-distribution-certification') || (steps.prepare-native.outcome == 'success' && steps.collect-native.outcome == 'success'))`)
    expect(commands).toContain('--windows-guest')
    expect(commands).toContain('args=(--lane lanes --branch-plan)')
    const s66 = parse(read('.github/workflows/ci.yml')).jobs.s66
    expect(s66.strategy.matrix.include.map((entry: { platform: string }) => entry.platform)).toEqual(['darwin', 'linux', 'win32'])
    expect(JSON.stringify(s66.steps)).toContain('scripts/ci/run-native-certification.mjs')
    expect(JSON.stringify(s66.steps)).toContain('scripts/ci/provision-desktop.mjs')
    const observe = s66.steps.findIndex((step: { name?: string }) => step.name === 'Observe missing broker behavior before installation')
    const install = s66.steps.findIndex((step: { name?: string }) => step.name === 'Install the B9 deny-token broker')
    const collectStep = s66.steps.findIndex((step: { run?: string }) => step.run?.includes('run-native-certification.mjs'))
    expect(observe).toBeGreaterThan(-1)
    expect(install).toBeGreaterThan(observe)
    expect(collectStep).toBeGreaterThan(install)
    const dispatch = "github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/develop' || github.ref_name == 'feat/refactor-distribution-certification')"
    expect(s66.steps[observe].if).toBe(dispatch + " && runner.os == 'Windows'")
    expect(s66.steps[collectStep].if).toBe(`${continuation} && ${dispatch} && steps.prepare-native.outcome == 'success'`)
    expect(s66.steps.find((step: { name?: string }) => step.name === 'Prepare refactor native matrix environment').if).toBe(`${continuation} && ${dispatch}`)
    expect(certificationProfile({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop' })).toBe('dsh-0.2.2-rc.5')
    const collect = s66.steps[observe].run
    expect(collect).toContain('await observeMissingBroker')
    expect(collect).toContain('realpathSync.native')
    const matrixRun = s66.steps[collectStep].run
    expect(matrixRun).toContain('sudo mktemp -d /var/lib/s66.')
    expect(matrixRun).toContain('trap cleanup_s66_scratch EXIT')
    expect(matrixRun).toContain('--windows-guest')
    expect(check.run).toContain("'CT-cli-' + process.platform + '-rc5'")
    expect(check.run).toContain('verdict.covered === verdict.required')
  })

  it('keeps non-refactor dispatch CLI coverage while gating native preparation only on its lane', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.s66
    const nativeLane = "(github.ref == 'refs/heads/develop' || github.ref_name == 'feat/refactor-distribution-certification')"
    const prepare = steps.find((step: { id?: string }) => step.id === 'prepare-native')
    const collect = steps.find((step: { id?: string }) => step.id === 'collect-native')
    const coverage = steps.find((step: { run?: string }) => step.run?.includes('native-cli-check.json') && step.run?.includes('verdict.covered === verdict.required'))
    expect(prepare.if).toContain(`github.event_name == 'workflow_dispatch' && ${nativeLane}`)
    expect(collect.if).toContain(`github.event_name == 'workflow_dispatch' && ${nativeLane}`)
    expect(coverage.if).toContain(`(matrix.platform != 'win32' || ${nativeLane})`)
    expect(coverage.if).toContain("((github.ref != 'refs/heads/develop' && github.ref_name != 'feat/refactor-distribution-certification') || (steps.prepare-native.outcome == 'success' && steps.collect-native.outcome == 'success'))")
    expect(coverage.if).not.toContain('always()')
  })

  it('continues verified missing-observation probes only when prerequisites succeed and not cancelled', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.s66
    const continuation = `!cancelled() && (steps.cli-probe.outcome == 'success' || steps.cli-probe.outputs.continue == 'true')`
    const dispatch = "github.event_name == 'workflow_dispatch' && (github.ref == 'refs/heads/develop' || github.ref_name == 'feat/refactor-distribution-certification')"
    const probeIndex = steps.findIndex((step: { id?: string }) => step.id === 'cli-probe')
    expect(probeIndex).toBeGreaterThan(-1)
    const probe = steps[probeIndex]
    expect(probe.name).toBe('Exercise both packed names on an isolated rc.5 CLI')
    expect(probe).not.toHaveProperty('if')
    expect(probe.run).toContain('CLI_PROBE_MISSING_OBSERVATIONS')
    expect(probe.run).toContain("import { certificationProfile } from './scripts/ci/plan.mjs'")
    expect(probe.run).toContain('{ profile: certificationProfile(), activeProbe: true }')
    expect(probe.run).toContain("if (error?.code === CLI_PROBE_MISSING_OBSERVATIONS)")
    expect(probe.run).toContain("appendFileSync(process.env.GITHUB_OUTPUT, 'continue=true\\n')")
    expect(probe.run).toContain('throw error')
    for (const name of ['Run executable certification lanes honestly', 'Generate honest capability catalog',
      'Record capability six-gate report honestly', 'Record certification coverage honestly',
      'Record formal certification gate honestly', 'Run explicit S6-6 stage exit',
      'Copy sealed dual artifacts into evidence bundle']) {
      const index = steps.findIndex((step: { name?: string }) => step.name === name)
      expect(index).toBeGreaterThan(probeIndex)
      expect(steps[index].if).toBe(continuation)
      expect(steps[index].if).not.toContain('always()')
    }
    const prepare = steps.find((step: { id?: string }) => step.id === 'prepare-native')
    expect(prepare.name).toBe('Prepare refactor native matrix environment')
    expect(prepare.if).toBe(`${continuation} && ${dispatch}`)
    const collect = steps.find((step: { id?: string }) => step.id === 'collect-native')
    expect(collect.name).toBe('Collect native certification matrix')
    expect(collect.if).toBe(`${continuation} && ${dispatch} && steps.prepare-native.outcome == 'success'`)
    const coverage = steps.find((step: { run?: string }) => step.run?.includes('native-cli-check.json') && step.run?.includes('verdict.covered === verdict.required'))
    expect(coverage.if).toBe(`${continuation} && github.event_name == 'workflow_dispatch' && (matrix.platform != 'win32' || (github.ref == 'refs/heads/develop' || github.ref_name == 'feat/refactor-distribution-certification')) && ((github.ref != 'refs/heads/develop' && github.ref_name != 'feat/refactor-distribution-certification') || (steps.prepare-native.outcome == 'success' && steps.collect-native.outcome == 'success'))`)
    expect(coverage.if).toContain("github.ref != 'refs/heads/develop' && github.ref_name != 'feat/refactor-distribution-certification'")
    expect(steps.find((step: { name?: string }) => step.name === 'Preserve sealed records even when a later check fails').if).toBe('always()')
    const upload = steps.find((step: { uses?: string }) => step.uses === 'actions/upload-artifact@v4'
      && step.with?.name?.startsWith('s66-evidence-'))
    expect(upload.if).toBe('always()')
  })

  it('ends with an always-run gate requiring success of both jobs and every planned combination', () => {
    const gate = parse(read('.github/workflows/ci.yml')).jobs.gate
    expect(gate.needs).toEqual(['releases', 'verify', 'node26', 'platform', 'authority', 's66'])
    expect(gate.steps[0].env.AUTHORITY_RESULT).toBe('${{ needs.authority.result }}')
    expect(gate.steps[0].run).toBe('test "$AUTHORITY_RESULT" = success')
    expect(gate.if).toBe('always()')
    expect(gate.steps.at(-1).env).toEqual({
      DSH_WINDOWS_CI: '${{ vars.DSH_WINDOWS_CI }}',
      CI_MATRIX: '${{ needs.releases.outputs.matrix }}',
      PLAN_RESULT: '${{ needs.releases.result }}',
      VERIFY_RESULT: '${{ needs.verify.result }}',
      NODE26_RESULT: '${{ needs.node26.result }}',
      PLATFORM_RESULT: '${{ needs.platform.result }}',
      CI_FOUNDATION_EVIDENCE: 'foundation-evidence/foundation-checks.jsonl',
    })
    const plan = planMatrix(true)
    const sha = 'a'.repeat(40)
    const records = plan.flatMap(entry => entry.versions.map(version => ({
      artifact: artifactName(entry),
      record: { ...entry, version, sha, platform: platformForImage(entry.os), status: 'success' },
    })))
    const reports = plan.flatMap(entry => entry.versions.map(version => ({
      artifact: artifactName(entry), version,
      report: {
        schemaVersion: 1, complete: true,
        identity: {
          runId: `${sha}-${entry.os}-group-${entry.group}`, group: String(entry.group),
          scope: 'group', platform: platformForImage(entry.os), version,
        },
        cases: [{ file: 'tests/example.spec.ts', name: 'works', state: 'passed' }],
      },
    })))
    expect(verifyResults(plan, sha, records, reports)).toBe(SUPPORTED_DSH_RELEASES.length * 4)
    const [first, ...rest] = records
    expect(() => verifyResults(plan, sha, rest, reports.slice(1))).toThrow('Missing result')
    expect(() => verifyResults(plan, sha, [...records, first], reports)).toThrow('duplicate result')
    expect(() => verifyResults(plan, sha, records.map(result => ({
      ...result, record: { ...result.record, status: 'cancelled' },
    })), reports)).toThrow('Unsuccessful or mismatched result')
    expect(() => verifyResults(plan, 'b'.repeat(40), records, reports)).toThrow('Unsuccessful or mismatched result')
    expect(() => verifyResults(plan, sha, records)).toThrow('Missing report')
    expect(() => verifyResults(plan, sha, records, [...reports, reports[0]!])).toThrow('duplicate report')
    expect(() => verifyResults(plan, sha, records, reports.map((result, index) => index === 0 ? {
      ...result, report: { ...result.report, identity: { ...result.report.identity, version: '9.9.9' } },
    } : result))).toThrow('Mismatched report identity')
    expect(() => verifyResults(plan, sha, records, reports.map((result, index) => index === 0 ? {
      ...result, report: { ...result.report, complete: false },
    } : result))).toThrow('Invalid report')
    expect(() => verifyResults(plan, sha, records, reports.map((result, index) => index === 0 ? {
      ...result, report: { ...result.report, cases: [{ file: 'tests/example.spec.ts', name: 'fails', state: 'failed' }] },
    } : result))).toThrow('Failed or pending test case')
   })

  it('checks the actual develop branch plan against the current attempt before aggregation', () => {
    const sha = 'c'.repeat(40)
    const develop = {
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop',
      GITHUB_SHA: sha, GITHUB_RUN_ID: '987', GITHUB_RUN_ATTEMPT: '2',
    }
    const root = mkdtempSync(join(tmpdir(), 'develop-group-attempt-'))
    try {
      const base = {
        ...process.env, ...develop, GITHUB_OUTPUT: '', DSH_WINDOWS_CI: '1',
        PLAN_RESULT: 'success', VERIFY_RESULT: 'success', NODE26_RESULT: 'success', PLATFORM_RESULT: 'success',
        CI_FOUNDATION_EVIDENCE: join(root, 'foundation.jsonl'),
      }
      const matrix = execFileSync(process.execPath, ['scripts/ci/plan.mjs'], { env: base, encoding: 'utf8' }).trim()
      const plan = planMatrix(true, true, develop)
      expect(JSON.parse(matrix)).toEqual({ include: plan })
      const checks = Object.fromEntries(REQUIRED_COMMANDS.map(command => ['CHECK_' + command.replaceAll(':', '_').toUpperCase(), 'success']))
      recordRequiredChecks(base.CI_FOUNDATION_EVIDENCE, { ...base, ...checks })
      const dir = join(root, 'groups')
      const cases = productionCases.map((name: string) => ({
        file: 'tests/integration/production-composition.integration.spec.ts', name, state: 'passed',
      }))
      for (const row of plan) {
        const version = row.versions[0]!
        const lane = join(dir, artifactName(row), row.os, 'group-' + row.group, version)
        const platform = platformForImage(row.os)
        atomicWriteJson(join(lane, 'result.json'), {
          ...row, version, platform, sha, status: 'success', runner: row.os, ciRunId: '987', ciAttempt: 2,
        })
        atomicWriteJson(join(lane, 'vitest-cases.json'), {
          schemaVersion: 1, complete: true, cases,
          identity: { runId: `${sha}-${row.os}-group-${row.group}-987-2`, group: String(row.group), scope: 'group', platform, version },
        })
      }
      const verify = (attempt: string, contract = matrix) => execFileSync(process.execPath, ['scripts/ci/gate.mjs', dir, '--branch-plan'], {
        env: { ...base, GITHUB_RUN_ATTEMPT: attempt, CI_MATRIX: contract }, stdio: 'pipe',
      })
      expect(() => verify('3')).toThrow('Mismatched command evidence identity')
      expect(() => verify('2', matrix.replace('windows-2025', 'windows-latest'))).toThrow('branch contract')
      verify('2')
      const aggregate = JSON.parse(read(join(dir, '0.2.2-rc.5', 'vitest-cases.json')))
      expect(aggregate.identities).toHaveLength(4)
      expect(aggregate.cases).toHaveLength(4 * cases.length)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reads nested CI artifacts and writes the final per-version aggregate', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-gate-'))
    const foundationPath = join(tmpdir(), `ci-foundation-${process.pid}.json`)
    try {
      const plan = [{ os: 'ubuntu-latest', group: 1, node: '24.22.3', versions: ['1.0.0'] }]
      const sha = 'a'.repeat(40)
      const artifact = artifactName(plan[0]!)
      const lane = join(root, artifact, 'ubuntu-latest', 'group-1', '1.0.0')
      mkdirSync(lane, { recursive: true })
      const identity = {
        runId: `${sha}-ubuntu-latest-group-1`, group: '1', scope: 'group', platform: 'linux', version: '1.0.0',
      }
      atomicWriteJson(join(lane, 'result.json'), {
        os: 'ubuntu-latest', group: 1, node: '24.22.3', version: '1.0.0', sha, platform: 'linux', status: 'success',
      })
      atomicWriteJson(join(lane, 'vitest-cases.json'), {
        schemaVersion: 1, identity, complete: true,
        cases: [{ file: 'tests/example.spec.ts', name: 'works', state: 'passed' }],
      })
      const env = {
        ...process.env, GITHUB_EVENT_NAME: '', CI_MATRIX: JSON.stringify({ include: plan }), GITHUB_SHA: sha,
        PLAN_RESULT: 'success', VERIFY_RESULT: 'success', NODE26_RESULT: 'success', PLATFORM_RESULT: 'success',
        CI_FOUNDATION_EVIDENCE: foundationPath,
      }
      atomicWriteJson(foundationPath, {
        schemaVersion: 1, complete: true, sha, platform: process.platform,
        commands: Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, { status: 'success', sha, platform: process.platform }])),
      })
      execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })
      expect(JSON.parse(read(join(root, '1.0.0', 'vitest-cases.json')))).toMatchObject({
        schemaVersion: 1, complete: true, sha, version: '1.0.0', identities: [identity],
        cases: [{ file: 'tests/example.spec.ts', name: 'works', state: 'passed', os: 'ubuntu-latest', group: 1 }],
      })
      atomicWriteJson(foundationPath, {
        schemaVersion: 1, complete: true, sha: 'b'.repeat(40), platform: process.platform,
        commands: Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, { status: 'success', sha, platform: process.platform }])),
      })
      expect(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })).toThrow('Mismatched foundation evidence SHA')
      atomicWriteJson(foundationPath, {
        schemaVersion: 1, complete: true, sha, platform: process.platform,
        commands: Object.fromEntries(REQUIRED_COMMANDS.filter(command => command !== 'coverage:check').map(command => [command, { status: 'success' }])),
      })
      expect(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })).toThrow('Missing required command result')
      const duplicate = join(lane, 'copy')
      mkdirSync(duplicate, { recursive: true })
      atomicWriteJson(join(duplicate, 'result.json'), { version: '1.0.0', status: 'success' })
      expect(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })).toThrow()
      rmSync(duplicate, { recursive: true, force: true })
      atomicWriteJson(foundationPath, {
        schemaVersion: 1, complete: true, sha, platform: process.platform,
        commands: Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, { status: 'success', sha, platform: process.platform }])),
      })
      mkdirSync(join(root, `ci-group-${plan[0]!.os}-99`))
      expect(() => execFileSync(process.execPath, ['scripts/ci/gate.mjs', root], { env, stdio: 'pipe' })).toThrow('Unexpected CI artifacts')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(foundationPath, { force: true })
    }
  })

  it('fetches signed entry history and validates honest platform and evidence scaffolds', () => {
    const ci = parse(read('.github/workflows/ci.yml'))
    const checkout = ci.jobs.releases.steps.find((step: { uses?: string }) => step.uses === 'actions/checkout@v4')
    expect(checkout.with['fetch-depth']).toBe(0)
    expect(ci.jobs.releases.steps.some((step: { run?: string }) => step.run?.includes('git cat-file -e b8b6cc95108d5e6431540e040065c4886e457d2d^{commit}'))).toBe(true)
    expect(ci.jobs.platform.env).toMatchObject({ DSH_BASELINE_VERSION: '0.2.2-rc.5', DSH_PLATFORM_STATUS: 'NOT_RUN' })
    expect(ci.jobs.platform.strategy.matrix).toBe('${{ fromJSON(needs.releases.outputs.platform_matrix) }}')
    expect(ci.jobs.platform.steps.find((step: { run?: string }) => step.run === 'node scripts/ci/platform-lanes.mjs --verify-identity')).toBeTruthy()
    for (const job of [ci.jobs.platform, ci.jobs.gate]) {
      expect(job.steps.find((step: { uses?: string }) => step.uses === 'pnpm/action-setup@v4').with.version).toBe('11.25.0')
      expect(job.steps.find((step: { uses?: string }) => step.uses === 'actions/setup-node@v4').with['node-version']).toBe('24.22.3')
    }
    const artifactNames = ci.jobs.releases.steps.filter((step: { uses?: string }) => step.uses === 'actions/upload-artifact@v4').map((step: { with: { name: string } }) => step.with.name)
    expect(new Set(artifactNames).size).toBe(artifactNames.length)
    expect(artifactNames).toContain('ci-foundation-checks' + artifactSuffix)
    expect(ci.jobs.gate.steps.find((step: { uses?: string }) => step.uses === 'actions/download-artifact@v4').with.name).toBe('ci-foundation-checks' + artifactSuffix)
    expect(ci.jobs.platform.env).not.toHaveProperty('CI_PLATFORM_EVIDENCE')
    const harness = ci.jobs.platform.steps.find((step: { run?: string }) => step.run === 'pnpm harness:platform-safety')
    const upload = ci.jobs.platform.steps.find((step: { uses?: string }) => step.uses === 'actions/upload-artifact@v4')
    expect(harness.env.CI_PLATFORM_EVIDENCE).toBe('${{ runner.temp }}/platform-safety.jsonl')
    expect(upload.with.path).toBe(harness.env.CI_PLATFORM_EVIDENCE)
    expect(upload.with.name).toBe('ci-platform-${{ matrix.id }}' + artifactSuffix)
    expect(ci.jobs.gate.steps.at(-1).run).toContain('pnpm ci:platform-evidence ci-platform-evidence')
    expect(ci.jobs.gate.steps.find((step: { uses?: string; with?: { pattern?: string } }) => step.with?.pattern === 'ci-platform-*' + artifactSuffix)?.with['merge-multiple']).toBe(false)
  })

  it('requires an exact run suffix and separate directories for every CI artifact family', () => {
    const ci = parse(read('.github/workflows/ci.yml'))
    const authority = parse(read('.github/workflows/authority-runtime.yml'))
    const image = "${{ ((github.event_name == 'pull_request' && github.base_ref == 'develop') || (github.event_name != 'pull_request' && github.ref == 'refs/heads/develop')) && 'windows-2025' || 'windows-latest' }}"
    expect(ci.jobs.s66.strategy.matrix.include.find((row: { platform: string }) => row.platform === 'win32').os).toBe(image)
    expect(authority.jobs.windows['runs-on']).toBe(image)
    expect(ci.jobs.platform.env.CI_PLATFORM_RUNNER).toBe('${{ matrix.os }}')
    type Step = { uses?: string, with?: Record<string, unknown> }
    const steps = (jobs: Record<string, { steps?: Step[] }>, action: string) =>
      Object.values(jobs).flatMap(job => job.steps ?? []).filter(step => step.uses === action)
    const uploads = steps({ ...ci.jobs, ...authority.jobs }, 'actions/upload-artifact@v4')
    expect(uploads.map(step => step.with?.name).sort()).toEqual([
      'ci-foundation-checks', 's66-candidate', 'ci-group-${{ matrix.os }}-${{ matrix.group }}', 'ci-platform-${{ matrix.id }}',
      'stage6-product-${{ matrix.platform }}', 's66-evidence-${{ matrix.platform }}', 's66-coverage',
      'authority-runtime-${{ runner.os }}', 'authority-runtime-Windows',
    ].map(name => name + artifactSuffix).sort())
    for (const step of uploads) expect(step.with).not.toHaveProperty('overwrite')
    const downloads = steps(ci.jobs, 'actions/download-artifact@v4').map(step => step.with)
    expect(downloads).toEqual([
      { name: 's66-candidate' + artifactSuffix, path: '${{ runner.temp }}/pair' },
      { name: 'ci-foundation-checks' + artifactSuffix, path: 'foundation-evidence' },
      { pattern: 'ci-platform-*' + artifactSuffix, path: 'ci-platform-evidence', 'merge-multiple': false },
      { pattern: 'ci-group-*' + artifactSuffix, path: 'ci-results', 'merge-multiple': false },
      { pattern: 's66-evidence-*' + artifactSuffix, path: 's66-evidence', 'merge-multiple': false },
    ])
  })

  it('keeps a rejected aggregate from the current attempt without masking its failure', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.gate
    const verify = steps.find((step: { id?: string }) => step.id === 's66-aggregate')
    const upload = steps.find((step: { with?: { name?: string } }) => step.with?.name === 's66-coverage' + artifactSuffix)
    const download = steps.find((step: { with?: { pattern?: string } }) => step.with?.pattern === 's66-evidence-*' + artifactSuffix)
    expect(download.if).toBe("needs.s66.result == 'success' || needs.s66.result == 'failure'")
    expect(verify).not.toHaveProperty('continue-on-error')
    expect(verify.run).not.toContain('test "$S66_RESULT" = success')
    expect(verify.run).toContain('set -- --require-certified')
    expect(verify.run.indexOf('verify-s66-evidence.mjs s66-evidence --aggregate')).toBeLessThan(verify.run.indexOf('if [ "$S66_RESULT" != success ]; then'))
    expect(verify.run).toContain('if [ "$S66_RESULT" != success ]; then')
    expect(verify.run).toContain('echo "[ci:s66-evidence] s66 job result: $S66_RESULT" >&2')
    expect(verify.run).toContain('mktemp -d "$RUNNER_TEMP/')
    expect(verify.run).toContain('verify-s66-evidence.mjs s66-evidence --aggregate "$report" "$@" || status=$?')
    expect(verify.run).toContain('if [ -s "$report" ] && command node')
    expect(verify.run).toContain('await verifyAggregateUpload(process.argv[1], "s66-evidence")')
    expect(verify.run).toContain('echo "report=$report" >> "$GITHUB_OUTPUT"')
    expect(verify.run.trim().endsWith('exit "$status"')).toBe(true)
    expect(upload.if).toBe("always() && steps.s66-aggregate.outputs.report != ''")
    expect(upload.with.path).toBe('${{ steps.s66-aggregate.outputs.report }}')
    expect(upload.with['if-no-files-found']).toBe('error')
  })

  it('fails the gate explicitly on s66 failure while withholding an incomplete aggregate', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.gate
    const step = steps.find((item: { id?: string }) => item.id === 's66-aggregate')
    const dir = mkdtempSync(join(tmpdir(), 's66-gate-fail-'))
    try {
      const stub = [
        'function node() {',
        '  [ "$5" = "--require-certified" ] || return 47',
        '  [ -n "$DATA" ] && printf "%s\\n" "$DATA" > "$4"',
        '  return "$STATUS"',
        '}',
      ].join('\n')
      for (const [status, expected] of [['17', 17], ['0', 1]] as const) {
        const output = join(dir, 'output-' + status)
        const run = spawnSync('bash', ['-c', stub + '\n' + step.run], {
          encoding: 'utf8',
          env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: dir, S66_RESULT: 'failure',
            DATA: '', STATUS: status, DSH_CERT_MATRIX_PROFILE: 'dsh-0.2.2-rc.5' },
        })
        expect(run.status).toBe(expected)
        expect(run.stderr).toContain('[ci:s66-evidence] s66 job result: failure')
        expect(existsSync(output)).toBe(false)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('withholds incomplete aggregates in the actual shell and preserves failure status', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.gate
    const step = steps.find((item: { id?: string }) => item.id === 's66-aggregate')
    mkdirSync('.engineering', { recursive: true })
    const dir = mkdtempSync('.engineering/s66-shell-')
    try {
      const stub = [
        'function node() {',
        '  [ "$5" = "--require-certified" ] || return 47',
        '  if [ -n "$DATA" ]; then printf "%s\\n" "$DATA" > "$4"; fi',
        '  return "$STATUS"',
        '}',
      ].join('\n')
      const failures = ['{"formal":{"ok":false}}', '', '{', '{}', '{"formal":{"ok":false,"errors":["private"]}}']
      for (const [index, data] of [...failures, '{'].entries()) {
        const status = index === failures.length ? '0' : '17'
        const output = dir + '/output-' + index
        const run = spawnSync('bash', ['-c', stub + '\n' + step.run], {
          env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: dir, S66_RESULT: 'success',
            DATA: data, STATUS: status, DSH_CERT_MATRIX_PROFILE: 'dsh-0.2.2-rc.5' },
        })
        expect(run.status).toBe(status === '0' ? 1 : 17)
        expect(existsSync(output)).toBe(false)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('checks every directory before restoring logical names for the existing gate', () => {
    const { steps } = parse(read('.github/workflows/ci.yml')).jobs.gate
    const normalize = steps.find((step: { env?: { PLATFORM_MATRIX?: string } }) => step.env?.PLATFORM_MATRIX)
    expect(normalize.env).toEqual({
      PLATFORM_MATRIX: '${{ needs.releases.outputs.platform_matrix }}', CI_MATRIX: '${{ needs.releases.outputs.matrix }}',
    })
    expect(steps.indexOf(normalize)).toBeLessThan(steps.findIndex((step: { run?: string }) => step.run?.includes('verify-s66-evidence.mjs')))
    const source = /^node --input-type=module <<'NODE'\n([\s\S]+)\nNODE$/u.exec(normalize.run.trim())?.[1]
    expect(source).toBeTruthy()
      const root = mkdtempSync(join(tmpdir(), 'ci-attempt-'))
      try {
        const sha = 'b'.repeat(40)
        const suffix = '-' + sha + '-1234-2'
        const platform = planPlatformLanes({})
        const matrix = planMatrix(true, true)
        const env = {
          GITHUB_SHA: sha, GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '2',
          PLATFORM_MATRIX: JSON.stringify({ include: platform }), CI_MATRIX: JSON.stringify({ include: matrix }),
        }
        const run = () => execFileSync(process.execPath, ['--input-type=module'], { input: source, cwd: root, env, stdio: 'pipe' })
        const logical = [
          ...platform.map(lane => 'ci-platform-evidence/ci-platform-' + lane.id),
          ...matrix.map(row => 'ci-results/' + artifactName(row)),
          ...['darwin', 'linux', 'win32'].map(os => 's66-evidence/s66-evidence-' + os),
        ]
        for (const name of logical) mkdirSync(join(root, name + suffix), { recursive: true })
        const last = join(root, logical.at(-1)!)
        for (const stale of ['-' + sha + '-1234-1', '-' + sha + '-999-2', '-' + 'a'.repeat(40) + '-1234-2', '']) {
          renameSync(last + suffix, last + stale)
          expect(run).toThrow()
          expect(existsSync(join(root, logical[0]! + suffix))).toBe(true)
          renameSync(last + stale, last + suffix)
        }
        // A missing shard is diagnosed explicitly and leaves every original
        // downloaded directory unrenamed for later inspection.
        rmSync(last + suffix, { recursive: true, force: true })
        expect(run).toThrow(/missing platform artifact for win32/u)
        for (const name of logical.slice(0, -1)) expect(existsSync(join(root, name + suffix))).toBe(true)
        for (const name of logical) expect(existsSync(join(root, name))).toBe(false)
        mkdirSync(last + suffix, { recursive: true })
        const s66Root = join(root, 's66-evidence')
        renameSync(s66Root, s66Root + '-saved')
        expect(run).toThrow(/missing platform artifact for darwin, linux, win32/u)
        expect(existsSync(s66Root + '-saved')).toBe(true)
        expect(existsSync(join(root, logical[0]! + suffix))).toBe(true)
        renameSync(s66Root + '-saved', s66Root)
        run()
        for (const name of logical) expect(existsSync(join(root, name))).toBe(true)
      } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('drops stale push branches and keeps main', () => {
    const ci = parse(read('.github/workflows/ci.yml'))
    const push = ci.on?.push ?? ci.true?.push
    const branches = (push?.branches ?? []) as string[]
    expect(branches).toContain('main')
    expect(branches).not.toContain('feat/dsh-0.2.1-alpha.2-compat')
  })
})


describe('release workflow gating', () => {
  it('publishes the verified commit and verifies the pack through check-pack', () => {
    const release = parse(read('.github/workflows/release.yml'))
    expect(parse(read('.github/workflows/ci.yml')).on.workflow_call).toBeUndefined()
    expect(release.on.push.tags).toEqual(['v*'])
    expect(release.on.workflow_dispatch).toBeUndefined()
    expect(release.jobs.verify.permissions).toEqual({ actions: 'read', contents: 'read' })
    const resolveTag = release.jobs.verify.steps
      .find((step: { id?: string }) => step.id === 'tag') as { run: string }
    expect(resolveTag.run).toContain('git fetch --force --no-tags origin')
    expect(resolveTag.run).toContain('${GITHUB_REF}^{tag}')
    expect(release.jobs.verify.steps.some((step: { run?: string }) =>
      step.run?.includes('node scripts/verify-release-ci.mjs'))).toBe(true)
    expect(release.jobs.publish.steps[0].with.ref).toBe('${{ needs.verify.outputs.commit }}')
    expect(release.jobs.publish.permissions).toEqual({ contents: 'write', 'id-token': 'write' })
    expect(release.jobs.publish.needs).toBe('verify')
    const body = (release.jobs.publish.steps as Array<{ run?: string }>).map(step => step.run ?? '').join('\n')
    expect(body).toContain('node scripts/check-pack.mjs')
    expect(body).not.toContain('tar -tzf')
    // The shipped runner is required, not optional: it is what confines the
    // multi-root pwsh write on Windows.
    expect(read('scripts/check-pack.mjs')).toContain('package/lib/windows-runner.js')
  })

  it('publishes prereleases under their own dist-tag and marks them a GitHub prerelease', () => {
    expect(distTagFor('0.1.24-beta.1')).toBe('beta')
    expect(distTagFor('0.2.0-rc.2')).toBe('rc')
    expect(distTagFor('0.1.23')).toBe('latest')
    // A numeric prerelease identifier cannot be an npm dist-tag.
    expect(distTagFor('1.0.0-0.2')).toBe('next')
    expect(isPrerelease('0.1.24-beta.1')).toBe(true)
    expect(isPrerelease('0.1.24')).toBe(false)
    expect(() => distTagFor('not-a-version')).toThrow('Not a valid semver version')

    const release = parse(read('.github/workflows/release.yml'))
    const steps = release.jobs.publish.steps as Array<{
      id?: string, name?: string, run?: string, env?: Record<string, string>
    }>
    const channel = steps.find(step => step.id === 'publish')
    expect(channel?.run).toContain('node scripts/release-channel.mjs >> "$GITHUB_OUTPUT"')
    const publish = steps.find(step => step.name === 'Publish to npm')
    // Publishing without the derived tag would silently overwrite `latest`.
    expect(publish?.run).toContain('pnpm publish --no-git-checks --provenance --tag "$NPM_DIST_TAG"')
    expect(publish?.env?.NPM_DIST_TAG).toBe('${{ steps.publish.outputs.tag }}')
    const githubRelease = steps.find(step => step.name === 'Create the GitHub release')
    expect(githubRelease?.run).toContain('args+=(--prerelease --latest=false)')
    expect(githubRelease?.env?.RELEASE_PRERELEASE).toBe('${{ steps.publish.outputs.prerelease }}')
    // The channel is decided before anything is published or released.
    expect(steps.indexOf(channel!)).toBeGreaterThan(-1)
    expect(steps.indexOf(channel!)).toBeLessThan(steps.indexOf(publish!))
    expect(steps.indexOf(channel!)).toBeLessThan(steps.indexOf(githubRelease!))
  })

  it('restores the annotated tag object that checkout points at the commit', () => {

    const release = parse(read('.github/workflows/release.yml'))
    const resolve = release.jobs.verify.steps
      .find((step: { id?: string }) => step.id === 'tag') as { run: string }
    const dir = mkdtempSync(join(tmpdir(), 'dsh-release-tag-'))
    try {
      const origin = join(dir, 'origin.git')
      execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'pipe' })
      const work = join(dir, 'work')
      execFileSync('git', ['init', '-q', work], { stdio: 'pipe' })
      const git = (...args: string[]): string =>
        execFileSync('git', args, { cwd: work, stdio: 'pipe' }).toString().trim()
      git('config', 'user.email', 'ci@example.com')
      git('config', 'user.name', 'CI')
      git('config', 'commit.gpgsign', 'false')
      git('config', 'tag.gpgsign', 'false')
      git('remote', 'add', 'origin', origin)
      writeFileSync(join(work, 'file.txt'), 'release\n')
      git('add', '.')
      git('commit', '-q', '-m', 'release')
      const commit = git('rev-parse', 'HEAD')
      git('tag', '-a', 'v0.1.19', '-m', 'v0.1.19')
      git('push', '-q', 'origin', 'HEAD:refs/heads/main', 'refs/tags/v0.1.19')
      // actions/checkout re-points the tag ref at the commit it checked out.
      git('update-ref', 'refs/tags/v0.1.19', commit)
      expect(() => git('rev-parse', '--verify', 'refs/tags/v0.1.19^{tag}')).toThrow()
      const output = join(dir, 'github-output')
      writeFileSync(output, '')
      execFileSync('bash', ['-e', '-c', resolve.run], {
        cwd: work,
        env: {
          ...process.env,
          GITHUB_REF: 'refs/tags/v0.1.19',
          GITHUB_SHA: commit,
          GITHUB_OUTPUT: output,
        },
        stdio: 'pipe',
      })
      expect(readFileSync(output, 'utf8').trim()).toBe(`commit=${commit}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


describe('upgrade workflow input handling', () => {
  const workflow = parse(read('.github/workflows/upgrade.yml'))
  const steps = workflow.jobs.upgrade.steps as Array<{ name?: string; run?: string; env?: Record<string, string> }>
  it('keeps GitHub expressions out of every shell program', () => {
    for (const step of steps) expect(step.run ?? '').not.toContain('${{')
  })
  it('rejects shell syntax and multiline output injection before writing candidate output', () => {
    const resolve = steps.find(step => step.name === 'Resolve the candidate release')!
    expect(resolve.env?.REQUESTED_VERSION).toBe('${{ inputs.version }}')
    for (const input of ["'; echo INJECTED; version='", '$(echo INJECTED)', '0.1.6-alpha.1\nother=value']) {
      expect(() => execFileSync('bash', ['-e', '-c', resolve.run!], {
        env: { ...process.env, REQUESTED_VERSION: input, GITHUB_OUTPUT: '/dev/null', GITHUB_STEP_SUMMARY: '/dev/null' },
        stdio: 'pipe',
      })).toThrow()
    }
  })
})

describe('main push CI evidence for release', () => {
  const commit = 'a'.repeat(40)
  const path = '.github/workflows/ci.yml'
  const run = {
    id: 73, workflow_id: 42, path, event: 'push', head_branch: 'main', head_sha: commit,
    run_attempt: 2, status: 'completed', conclusion: 'success', html_url: 'https://github.com/o/r/actions/runs/73',
  }
  const gate = { id: 82, name: 'gate', run_id: 73, run_attempt: 2, head_sha: commit, status: 'completed', conclusion: 'success' }
  const runsPath = '/actions/workflows/42/runs?branch=main&event=push&head_sha=' + commit + '&page=1&per_page=100'
  const jobsPath = '/actions/runs/73/attempts/2/jobs?page=1&per_page=100'

  function fakeApi({
    listings = [[run]], details = [run], jobs = [gate],
  }: { listings?: Array<Array<typeof run>>; details?: Array<typeof run>; jobs?: Array<typeof gate> } = {}) {
    const calls: string[] = []
    const log: string[] = []
    let time = 0
    let listing = 0
    let detail = 0
    const result = waitForMainCI(commit, {
      now: () => time,
      timeoutMs: 4,
      pause: async () => { time++ },
      report: (message: string) => { log.push(message) },
      async get(url: string) {
        calls.push(url)
        if (url === '/actions/workflows/ci.yml') return { id: 42, path }
        if (url === runsPath) {
          const workflow_runs = listings[Math.min(listing++, listings.length - 1)]!
          return { workflow_runs, total_count: workflow_runs.length }
        }
        if (url === jobsPath) return { jobs, total_count: jobs.length }
        if (url === '/actions/runs/73') return details[Math.min(detail++, details.length - 1)]
        throw new Error('Unexpected request ' + url)
      },
    })
    return { result, calls, log }
  }

  it('accepts an already successful run and gate for the exact attempt immediately', async () => {
    const { result, calls, log } = fakeApi()
    await expect(result).resolves.toMatchObject({ runId: 73, attempt: 2 })
    expect(calls).toEqual(['/actions/workflows/ci.yml', runsPath, jobsPath, '/actions/runs/73'])
    expect(log.join('\n')).toContain('https://github.com/o/r/actions/runs/73/attempts/2')
  })

  it('waits when the tag arrives before main CI appears and completes', async () => {
    const running = { ...run, status: 'in_progress', conclusion: '' }
    const { result, calls } = fakeApi({ listings: [[], [running]], details: [running, run] })
    await expect(result).resolves.toMatchObject({ attempt: 2 })
    expect(calls.filter(url => url === runsPath)).toHaveLength(2)
    expect(calls.filter(url => url === jobsPath)).toHaveLength(1)
  })

  it('rejects other SHAs, PRs, dispatches, branches and workflows even if the API returns them', async () => {
    const { result, calls } = fakeApi({ listings: [[
      { ...run, head_sha: 'b'.repeat(40) }, { ...run, event: 'pull_request' },
      { ...run, event: 'workflow_dispatch' }, { ...run, head_branch: 'feature' },
      { ...run, workflow_id: 43 }, { ...run, path: '.github/workflows/other.yml' },
    ]] })
    await expect(result).rejects.toThrow('Timed out')
    expect(calls).not.toContain(jobsPath)
  })

  it.each(['failure', 'cancelled', 'skipped'])('blocks a CI run concluded %s', async conclusion => {
    const { result, calls } = fakeApi({ listings: [[{ ...run, conclusion }]] })
    await expect(result).rejects.toThrow('concluded ' + conclusion)
    expect(calls).not.toContain(jobsPath)
  })

  it.each([[], [{ ...gate, conclusion: 'failure' }], [{ ...gate, conclusion: 'cancelled' }],
    [{ ...gate, conclusion: 'skipped' }], [{ ...gate, run_attempt: 1 }], [gate, gate],
  ].map(jobs => ({ jobs })))('blocks missing, unsuccessful, stale or duplicate gates ($jobs)', async ({ jobs }) => {
    await expect(fakeApi({ jobs }).result).rejects.toThrow('no successful final gate')
  })

  it('does not authorize a previous success after a rerun has started', async () => {
    const { result } = fakeApi({ details: [{ ...run, run_attempt: 3, status: 'in_progress' }] })
    await expect(result).rejects.toThrow('Timed out')
  })

  it('fails closed on an API error', async () => {
    await expect(waitForMainCI(commit, {
      report() {},
      async get() { throw new Error('Actions API unavailable') },
    })).rejects.toThrow('Actions API unavailable')
  })
})
