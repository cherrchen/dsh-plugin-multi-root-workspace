import { cpSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { RESOURCE_DEFAULTS, resolveResourcePolicy } from '../../scripts/lib/resource-policy.mjs'
import { resolveMeasurementScenario, resolveTaskCommand } from '../../scripts/lib/engineering-tasks.mjs'
import { runCommand } from '../../scripts/lib/spawn-child.mjs'
import { validateRegistry } from '../../scripts/check-engineering-registry.mjs'
import { canonicalDigest, compareWithBase, evaluateBudgets, readBoundedJson, summarizeSamples, validateBaseline, validateEvidence, validateRatchet } from '../../scripts/lib/resource-evidence.mjs'
import { sourceIdentity, toolchainIdentity } from '../../scripts/lib/source-identity.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const registry = read('scripts/engineering/task-registry.json')
const baseline = read('scripts/engineering/resource-baseline.json')
const ratchet = read('scripts/engineering/resource-ratchet.json')
const policy = read('scripts/engineering/resource-policy.json')
const scenarios = [...new Set(registry.tasks.map(task => task.measurement).filter(name => typeof name === 'string' && !['manual', 'self', 'interactive', 'benchmark', 'resources'].includes(name)))]
const taskIdsByScenario = new Map()
for (const task of registry.tasks) {
  if (!scenarios.includes(task.measurement)) continue
  const ids = taskIdsByScenario.get(task.measurement) ?? new Set()
  ids.add(task.id)
  taskIdsByScenario.set(task.measurement, ids)
}

function registryContext(overrides = {}) {
  return {
    registry, manifest: read('package.json'), policy,
    verifySource: '', ciRunner: '', agent: '', format: '',
    baseline, ratchet, scenarios,
    ...overrides,
  }
}

// CI version lanes use git archive. Give the evidence gate a real, stable
// checkout independent of both the archive and concurrent test writes.
const evidenceRoot = mkdtempSync(join(tmpdir(), 'resource-source-'))
afterAll(() => rmSync(evidenceRoot, { recursive: true, force: true }))
beforeAll(() => {
  for (const file of ['scripts/engineering', 'pnpm-lock.yaml', 'node_modules/typescript/package.json']) {
    cpSync(file, join(evidenceRoot, file), { recursive: true })
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: evidenceRoot, stdio: 'pipe' })
  git('init', '-q')
  git('add', 'scripts/engineering', 'pnpm-lock.yaml')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Initialize evidence fixture')
}, 30_000) // Match the suite's test budget for the cold Windows Git fixture only.

function evidenceFixture(overrides = {}) {
  const source = sourceIdentity(evidenceRoot)
  const toolchain = toolchainIdentity(evidenceRoot)
  const currentPolicy = resolveResourcePolicy()
  const sample = {
    version: 2,
    scenario: 'docs',
    taskId: 'docs:check',
    iteration: 0,
    run: 'fixture',
    at: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.versions.node, cpus: 8, totalMemoryBytes: 8 * 1024 ** 3 },
    identity: {
      commit: source.commit,
      tree: source.tree,
      sourceDigest: source.sourceDigest,
      stable: true,
      lockfileSha256: toolchain.lockfileSha256,
      node: process.versions.node,
      pnpm: null,
      compiler: toolchain.compiler,
    },
    policy: currentPolicy,
    state: 'current',
    measurementMethod: { treeRss: 'sampled', intervalMs: 250, posixDefaultIntervalMs: 250, windowsDefaultIntervalMs: 500, internalMetrics: 'node-exit-hook-when-available', sharedPagesMayBeDoubleCounted: true },
    measurement: { wallMs: 1000, exitCode: 0, peakTreeRssBytes: 100 * 1024 ** 2, peakProcessRssBytes: 50 * 1024 ** 2, peakAtMs: 500, samples: 4, cleanedProcesses: [], residualProcesses: 0, childProcessCount: 2, cpuMs: 10, internal: { available: false, reason: 'fixture' } },
    invocations: { builds: 0, packs: 0, buildChecks: 0, packChecks: 0, testGroups: 0, testExecutions: 0, coverageMerges: 0, stages: 0, reusedBuilds: 0, reusedPacks: 0 },
    artifacts: { buildKey: 'fixture-key', libDigest: 'a'.repeat(64), libBytes: 0, temporaryBytes: 0 },
    seconds: 1,
    ...overrides,
  }
  return { sample, source, toolchain, currentPolicy }
}

function evidenceContext(fixture, overrides = {}) {
  return {
    scenario: 'docs',
    taskIdsByScenario,
    expectedCommit: fixture.source.commit,
    currentSource: fixture.source,
    toolchain: fixture.toolchain,
    currentPolicy: fixture.currentPolicy,
    baseline,
    ...overrides,
  }
}

describe('engineering resource governance', () => {
  it('covers every package and verify entry and preserves low-resource defaults', () => {
    expect(registry.tasks.filter(task => task.id === 'resources:check')).toHaveLength(1)
    for (const command of Object.keys(read('package.json').scripts)) expect(registry.tasks.filter(task => task.command === command), command).toHaveLength(1)
    expect(RESOURCE_DEFAULTS).toMatchObject({ workspaceConcurrency: 1, heavyConcurrency: 1, browserConcurrency: 1, versionLaneConcurrency: 1 })
    expect(read('scripts/engineering/resource-policy.json').defaults).toMatchObject(RESOURCE_DEFAULTS)
    const result = execFileSync(process.execPath, ['scripts/check-engineering-registry.mjs', '--json'], { encoding: 'utf8' })
    expect(JSON.parse(result).errors).toEqual([])
    expect(resolveMeasurementScenario(registry, 'docs')).toMatchObject({ scenario: 'docs', task: { id: 'docs:check' } })
    expect(resolveMeasurementScenario(registry, 'build')).toMatchObject({ scenario: 'build-incremental' })
    expect(resolveMeasurementScenario(registry, 'verify')).toMatchObject({ scenario: 'verify', task: { id: 'verify:all' } })
  })

  it('keeps explicit measurement warnings and binds each reason to a task without accepting a run', () => {
    const records: { id: string; entry: string; scope: string; requires: string }[] = read('scripts/engineering/manual-measurements.json')
    const check = (manualMeasurements: unknown) => validateRegistry(registryContext({ manualMeasurements }))
    const report = JSON.parse(execFileSync(process.execPath, ['scripts/check-engineering-registry.mjs', '--json'], { encoding: 'utf8' }))
    expect(report.manualMeasurements).toEqual(records)
    expect(records.map(row => row.id)).toEqual(['baseline:multi-environment', 'helper:measure-skills', 'helper:release-channel', 'helper:release-notes'])
    for (const record of records) {
      expect(report.warnings).toContain(record.id + ': manual measurement [' + record.scope + '] ' + record.requires)
      expect(check(records.filter(row => row !== record))).toContain(record.id + ': missing manual measurement applicability')
      expect(check([...records, record])).toContain('unknown or duplicate manual measurement record: ' + record.id)
      for (const change of [{ scope: 'accepted' }, { requires: ' ' }, { entry: 'other' }, { status: 'PASS' }]) {
        expect(check(records.map(row => row === record ? { ...row, ...change } : row))).toContain(record.id + ': invalid manual measurement applicability')
      }
    }
    const enabled = structuredClone(registry)
    enabled.tasks.find(task => task.id === records[0].id).defaultAcceptance = true
    expect(validateRegistry(registryContext({ registry: enabled }))).toContain(records[0].id + ': invalid manual measurement applicability')
  })

  it('fails closed for unknown dependencies and unregistered package scripts', () => {
    const broken = structuredClone(registry)
    broken.tasks[0].dependsOn = ['not-registered']
    expect(validateRegistry(registryContext({ registry: broken }))).toContain('baseline:multi-environment: unknown dependency not-registered')
    expect(validateRegistry(registryContext({ manifest: { scripts: { 'new:task': 'node scripts/new.mjs' } } }))).toContain('package script new:task must have exactly one registry declaration (found 0)')
    expect(validateRegistry(registryContext({ ciRunner: 'const concurrent = full ? 2 : 1' }))).toContain('CI version-lane concurrency bypasses resource policy')
    const malformed = structuredClone(registry)
    malformed.tasks[0].platforms = []
    expect(validateRegistry(registryContext({ registry: malformed }))).toContain('baseline:multi-environment: incomplete governance declaration')
    expect(() => resolveTaskCommand({ id: 'unknown' }, process.cwd())).toThrow('no executable mapping')
  })

  it('governs package-local scripts and direct CI entries', () => {
    expect(validateRegistry(registryContext({ workspaceManifests: [{ name: 'fixture-package', scripts: { 'package:check': 'node check.mjs' } }] })))
      .toContain('workspace package script fixture-package/package:check must have exactly one registry declaration (found 0)')
    expect(validateRegistry(registryContext({ ciEntries: ['scripts/not-registered.mjs'] })))
      .toContain('direct CI engineering entry scripts/not-registered.mjs is not governed')
    expect(validateRegistry(registryContext({ ciEntries: ['scripts/check-docs.mjs'] }))).toEqual([])
    for (const command of ['pnpm --filter fixture build', 'pnpm -r build', 'pnpm --recursive build', 'pnpm -C packages/fixture build', 'pnpm --dir packages/fixture build']) {
      expect(validateRegistry(registryContext({ manifest: { scripts: { bypass: command } } })).join('\n')).toContain('pnpm workspace/filter/directory')
    }
    for (const id of ['workspace:check', 'workspace:build', 'coverage:check', 'acceptance:evidence', 'acceptance:migration', 'acceptance:matrix', 'acceptance:stage-exit', 'ci:platform-lanes', 'ci:foundation', 'ci:platform-evidence', 'harness:platform-safety', 'test:stage6-harness']) {
      expect(registry.tasks.filter(task => task.id === id), id).toHaveLength(1)
    }
    expect(resolveTaskCommand(registry.tasks.find(task => task.id === 'coverage:check'), process.cwd())).toEqual({ command: process.execPath, args: ['scripts/check-coverage-map.mjs'] })
    expect(resolveTaskCommand(registry.tasks.find(task => task.id === 'workspace:build'), process.cwd())).toEqual({ command: process.execPath, args: ['scripts/build-workspace.mjs'] })
  })

  it.each(['run: pnpm -F fixture build', 'run: pnpm --filter=fixture build', 'run: pnpm run -F fixture build'])('detects workflow alias bypass: %s', verifySource => {
    expect(validateRegistry(registryContext({ verifySource }))).toContain('pnpm workspace/filter/directory bypasses the task registry')
  })

  it('validates the accepted-budget authority and PR-base ratchet contract', () => {
    expect(validateBaseline(baseline)).toEqual([])
    expect(validateRatchet(ratchet, { baseline, scenarios })).toEqual([])
    expect(Object.hasOwn(baseline, 'acceptedBudgets')).toBe(false)
    const clean = compareWithBase({ baseline, ratchet, baseBaseline: baseline, baseRatchet: ratchet })
    expect(clean.errors).toEqual([])

    const accepted = structuredClone(ratchet)
    accepted.acceptedBudgets.docs = {
      ...baseline.candidateBudgets.docs,
      authority: { change: 'accept', from: null, approvedBy: 'maintainer', date: '2026-12-12', reason: 'reviewed measurements' },
    }
    expect(validateRatchet(accepted, { baseline, scenarios })).toEqual([])
    expect(compareWithBase({ baseline, ratchet: accepted, baseBaseline: baseline, baseRatchet: ratchet }).errors).toEqual([])

    const unauthorized = structuredClone(ratchet)
    unauthorized.acceptedBudgets.docs = structuredClone(baseline.candidateBudgets.docs)
    expect(validateRatchet(unauthorized, { baseline, scenarios }).join('\n')).toContain('authority must be an object')

    const loosened = structuredClone(accepted)
    loosened.acceptedBudgets.docs.peakTreeRssBytes += 1024
    loosened.acceptedBudgets.docs.authority = { change: 'tighten', from: { peakTreeRssBytes: accepted.acceptedBudgets.docs.peakTreeRssBytes, relativeThreshold: accepted.acceptedBudgets.docs.relativeThreshold, toleranceBytes: accepted.acceptedBudgets.docs.toleranceBytes }, approvedBy: 'maintainer', date: '2026-12-12', reason: 'mislabeled direction' }
    const mislabeled = compareWithBase({ baseline, ratchet: loosened, baseBaseline: baseline, baseRatchet: accepted })
    expect(mislabeled.errors.join('\n')).toContain('was loosened but authority.change is tighten')
    loosened.acceptedBudgets.docs.authority.change = 'loosen'
    expect(compareWithBase({ baseline, ratchet: loosened, baseBaseline: baseline, baseRatchet: accepted }).errors).toEqual([])

    const tamperedBaseline = structuredClone(baseline)
    tamperedBaseline.baselines[0].measurements.test.peakTreeRssBytes += 1
    const tamperedRatchet = structuredClone(ratchet)
    tamperedRatchet.historicalBaselinesSha256 = canonicalDigest(tamperedBaseline.baselines.filter(item => item.kind !== 'candidate'))
    expect(validateRatchet(tamperedRatchet, { baseline: tamperedBaseline, scenarios })).toEqual([])
    const tampered = compareWithBase({ baseline: tamperedBaseline, ratchet: tamperedRatchet, baseBaseline: baseline, baseRatchet: ratchet })
    expect(tampered.errors.join('\n')).toContain('baseline record historical-c258c026 was modified')

    const loosenedCandidate = structuredClone(baseline)
    loosenedCandidate.candidateBudgets.docs.peakTreeRssBytes += 1
    expect(compareWithBase({ baseline: loosenedCandidate, ratchet, baseBaseline: baseline, baseRatchet: ratchet }).errors.join('\n')).toContain('candidate budget docs was loosened')
  })

  it('rejects missing, invalid, failed, stale and identity-mismatched evidence', () => {
    const fixture = evidenceFixture()
    expect(validateEvidence(fixture.sample, evidenceContext(fixture)).errors).toEqual([])

    const cases = [
      ['missing peak', { measurement: { ...fixture.sample.measurement, peakTreeRssBytes: undefined } }],
      ['failed exit', { measurement: { ...fixture.sample.measurement, exitCode: 1 } }],
      ['platform', { host: { ...fixture.sample.host, platform: process.platform === 'win32' ? 'darwin' : 'win32' } }],
      ['commit', { identity: { ...fixture.sample.identity, commit: 'b'.repeat(40) } }],
      ['source digest', { identity: { ...fixture.sample.identity, sourceDigest: 'c'.repeat(64) } }],
      ['unstable source', { identity: { ...fixture.sample.identity, stable: false } }],
      ['lockfile', { identity: { ...fixture.sample.identity, lockfileSha256: 'd'.repeat(64) } }],
      ['compiler', { identity: { ...fixture.sample.identity, compiler: '0.0.0' } }],
      ['policy', { policy: { ...fixture.currentPolicy, testMaxWorkers: fixture.currentPolicy.testMaxWorkers === 4 ? 3 : 4 } }],
      ['expired', { at: new Date(Date.now() - 200 * 60 * 60 * 1000).toISOString() }],
      ['residual', { measurement: { ...fixture.sample.measurement, residualProcesses: 1 } }],
      ['missing invocations', { invocations: undefined }],
    ]
    for (const [name, overrides] of cases) {
      const report = { ...fixture.sample, ...overrides }
      expect(validateEvidence(report, evidenceContext(fixture)).errors, name).not.toEqual([])
    }
  })

  it('validates repeat reports against the max criterion', () => {
    const fixture = evidenceFixture()
    const samples = [
      fixture.sample,
      { ...fixture.sample, iteration: 1, at: new Date().toISOString(), measurement: { ...fixture.sample.measurement, peakTreeRssBytes: 110 * 1024 ** 2 } },
    ]
    const repeat = { version: 2, scenario: 'docs', taskId: 'docs:check', samples, statistics: summarizeSamples(samples) }
    expect(validateEvidence(repeat, evidenceContext(fixture)).errors).toEqual([])
    const tampered = structuredClone(repeat)
    tampered.statistics.peakTreeRssBytes.max = 1
    expect(validateEvidence(tampered, evidenceContext(fixture)).errors.join('\n')).toContain('statistics.peakTreeRssBytes.max does not match')
    const failed = structuredClone(repeat)
    failed.samples[1].measurement.exitCode = 1
    expect(validateEvidence(failed, evidenceContext(fixture)).errors.join('\n')).toContain('exitCode must be 0')
  })

  it('enforces verify build/pack counts and budget/exception authority', () => {
    const fixture = evidenceFixture()
    const verify = {
      ...fixture.sample,
      scenario: 'verify',
      taskId: 'verify:all',
      invocations: { builds: 2, packs: 2, buildChecks: 1, packChecks: 1, testGroups: 1, testExecutions: 4, coverageMerges: 0, stages: 13, reusedBuilds: 0, reusedPacks: 0 },
      artifacts: { ...fixture.sample.artifacts, tarballSha256: 'e'.repeat(64), tarballBytes: 1024 },
    }
    const verifyContext = evidenceContext(fixture, { scenario: 'verify' })
    const verifyErrors = validateEvidence(verify, verifyContext).errors.join('\n')
    expect(verifyErrors).toContain('builds exceed maxBuildsPerVerify')
    expect(verifyErrors).toContain('packs exceed maxPacksPerVerify')

    const candidateCeiling = baseline.candidateBudgets.docs.peakTreeRssBytes
    const overCandidate = evaluateBudgets({ scenario: 'docs', peakTreeRssBytes: candidateCeiling + 1, baseline, ratchet })
    expect(overCandidate.errors.join('\n')).toContain('candidate ceiling exceeded')

    const accepted = structuredClone(ratchet)
    accepted.acceptedBudgets.docs = {
      ...baseline.candidateBudgets.docs,
      authority: { change: 'accept', from: null, approvedBy: 'maintainer', date: '2026-12-12', reason: 'accepted budget' },
    }
    const overAccepted = evaluateBudgets({ scenario: 'docs', peakTreeRssBytes: accepted.acceptedBudgets.docs.peakTreeRssBytes + 1, baseline, ratchet: accepted })
    expect(overAccepted.errors.join('\n')).toContain('accepted ceiling exceeded')

    const exceptional = structuredClone(accepted)
    exceptional.exceptions.push({
      id: 'docs-one-off',
      scenario: 'docs',
      peakTreeRssBytes: accepted.acceptedBudgets.docs.peakTreeRssBytes + 2,
      expires: '2999-12-31',
      authority: { change: 'exception', from: null, approvedBy: 'maintainer', date: '2026-12-12', reason: 'one-off diagnosis' },
    })
    const covered = evaluateBudgets({ scenario: 'docs', peakTreeRssBytes: accepted.acceptedBudgets.docs.peakTreeRssBytes + 1, baseline, ratchet: exceptional })
    expect(covered.errors).toEqual([])
    expect(covered.warnings.join('\n')).toContain('authorized exception docs-one-off')
  })

  it('reads evidence with an exact bounded buffer and rejects oversize state', () => {
    const directory = mkdtempSync(join(tmpdir(), 'resource-evidence-read-'))
    try {
      const file = join(directory, 'evidence.json')
      writeFileSync(file, '{"ok":true}\n')
      expect(readBoundedJson(file, 12)).toEqual({ ok: true })
      expect(() => readBoundedJson(file, 11)).toThrow('exceeds 11 bytes')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('runs the evidence gate end to end and rejects a failed measurement', () => {
    const fixture = evidenceFixture()
    const directory = mkdtempSync(join(tmpdir(), 'resource-evidence-'))
    try {
      const file = join(directory, 'docs.json')
      writeFileSync(file, JSON.stringify(fixture.sample))
      const args = ['scripts/check-resource-baseline.mjs', '--root', evidenceRoot, '--scenario', 'docs', '--measurement', file, '--json']
      const result = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
      expect(result.mode).toBe('evidence')
      expect(result.errors).toEqual([])
      expect(result.samples).toBe(1)

      const failed = { ...fixture.sample, measurement: { ...fixture.sample.measurement, exitCode: 1 } }
      writeFileSync(file, JSON.stringify(failed))
      expect(() => execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).toThrow()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('resolves direct node commands and supports timeout and cancellation', async () => {
    expect(resolveTaskCommand(registry.tasks.find(task => task.id === 'typecheck'), process.cwd())).toEqual({ command: process.execPath, args: ['scripts/typecheck.mjs'] })
    await expect(runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 50, cleanup: true })).rejects.toThrow('timed out')
    const controller = new AbortController()
    const running = runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal, cleanup: true })
    controller.abort()
    await expect(running).rejects.toThrow('interrupted')
  })
})
