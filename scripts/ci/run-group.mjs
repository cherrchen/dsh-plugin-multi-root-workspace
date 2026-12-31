import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { nodeForRelease, versionLanePolicy, coverageVersion } from './plan.mjs'
import { groupRunId, workflowAttempt } from './platform-lanes.mjs'
import { AUTO_REVIEW_CONTRACT_DATA } from '../lib/auto-review-development.mjs'
import { policyEnvironment, policySummary, resolveResourcePolicy } from '../lib/resource-policy.mjs'
import { runCommand, runLocalBin } from '../lib/spawn-child.mjs'
import { aggregateTestReports, atomicWriteJson, readTestReport, testEvidence } from '../lib/test-evidence.mjs'

const minute = 60_000
const { CI_GROUP, GITHUB_SHA: sha, GITHUB_WORKSPACE, GITHUB_STEP_SUMMARY, RUNNER_TEMP } = process.env
const { os, group, versions, node } = JSON.parse(CI_GROUP)
const attempt = workflowAttempt(process.env, sha)
if (process.versions.node !== node || versions.length < 1 || versions.length > 4
  || versions.some(version => !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/u.test(version) || nodeForRelease(version) !== node)) {
  throw new Error('Invalid CI group or Node version')
}

const windows = process.platform === 'win32'
const tempRoot = windows ? realpathSync.native(tmpdir()) : tmpdir()
const full = os === 'ubuntu-latest'
const policy = resolveResourcePolicy()
const resultRoot = join(RUNNER_TEMP, 'ci-results')
const workspace = realpathSync.native(GITHUB_WORKSPACE)
const parent = dirname(workspace)
for (let dir = parent; ; dir = dirname(dir)) {
  if (existsSync(join(dir, 'node_modules'))) throw new Error(`A parent node_modules would contaminate the test tree: ${dir}`)
  if (dirname(dir) === dir) break
}
for (const root of [tempRoot, '/tmp']) {
  const temp = existsSync(root) ? realpathSync.native(root) : root
  const suffix = relative(temp, parent)
  if (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)) {
    throw new Error(`CI fixture parents must be outside the automatic temporary write grant: ${temp}`)
  }
}
const pin = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf8')).devDependencies['@deepseek-ai/dsh']
const scratch = mkdtempSync(join(parent, 'mr-'))

async function verify(version) {
  // Every joint Auto Review release runs the source-only fork gate on the full
  // image and the composed smoke on every image. The lane's development packages
  // were materialized by upgrade-dsh for its own baseline.
  const jointRelease = AUTO_REVIEW_CONTRACT_DATA.releases.includes(version)
  const output = join(resultRoot, os, `group-${group}`, version)
  mkdirSync(output, { recursive: true })
  const cwd = join(scratch, version)
  const temp = mkdtempSync(join(tempRoot, 'mr-'))
  const prefix = `${os}/${version}`
  const started = Date.now()
  const record = { os, group, node, version, sha, platform: process.platform, status: 'failure', dialects: [],
    ...(attempt && { ...attempt, runner: os }) }
  const evidence = testEvidence({
    root: join(output, 'evidence'),
    group: String(group), scope: 'group', runId: groupRunId(sha, os, group, attempt), version,
  })
  let stage = 'source'
  try {
    mkdirSync(cwd)
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
      ...policyEnvironment(policy),
      DSH_HOME: join(temp, 'dsh'),
      DSH_SMOKE_HOME: join(temp, 'smoke'),
      DSH_TEST_FIXTURE_PARENT: join(cwd, '.dsh-smoke'),
      DSH_CI_NATIVE_TESTS: full ? '0' : '1',
      DSH_CI_VITEST_REPORT: join(output, 'vitest-cases.json'),
      DSH_TEST_EVIDENCE_ID: JSON.stringify({
        runId: evidence.runId, group: evidence.group, scope: evidence.scope,
        platform: evidence.platform, version: evidence.version,
      }),
    }
    delete env.DSH_PROBE_VERIFIED_DIALECTS
    delete env.GITHUB_ENV
    if (windows) {
      // A hosted runner may give Node an 8.3 temp path. Native SSH fixtures
      // require the lexical path to match the final NTFS handle path.
      for (const name of Object.keys(env)) {
        if (/^(tmp|temp)$/iu.test(name)) delete env[name]
      }
      env.TMP = tempRoot
      env.TEMP = tempRoot
    }
    const step = async (name, command, args, limit = 42, stepEnv = env) => {
      stage = name
      console.log(`[${prefix}] ${stage}`)
      const timeout = Math.min(started + 42 * minute - Date.now(), limit * minute)
      if (timeout <= 0) throw new Error('Version exceeded its 42-minute limit')
      const log = join(output, name + '.log')
      const options = {
        cwd, env: stepEnv, timeoutMs: timeout, stdio: ['ignore', 'pipe', 'pipe'],
        onSpawn: child => {
          for (const stream of [child.stdout, child.stderr]) {
            createInterface({ input: stream }).on('line', line => {
              appendFileSync(log, line + '\n')
              console.log(`[${prefix}] ${line}`)
            })
          }
        },
      }
      const result = command === 'pnpm'
        ? await runLocalBin(command, args, options)
        : await runCommand(command, args, options)
      if (result.code !== 0) throw new Error(`${command} exited ${result.code}`)
    }
    await step('source', process.execPath, [fileURLToPath(new URL('./version-checkout.mjs', import.meta.url))])
    if (version !== pin) {
      await step('repoint', process.execPath, ['scripts/upgrade-dsh.mjs', version])
      // pnpm also rechecks the ages before every script in this disposable tree.
      appendFileSync(join(cwd, 'pnpm-workspace.yaml'), '\nminimumReleaseAge: 0\n')
    }
    await step('install', 'pnpm', ['install', version === pin ? '--frozen-lockfile' : '--no-frozen-lockfile'])
    await step('runtime-version', process.execPath, ['-e',
      "require('node:assert/strict').equal(require('@deepseek-ai/dsh/package.json').version, process.argv[1])", version])
    await step('compat', 'pnpm', ['compat:check'])
    if (full) await step('typecheck', 'pnpm', ['typecheck'])
    if (full && jointRelease) await step('auto-review-fork', 'pnpm', ['auto-review:fork'])
    await step('build', 'pnpm', ['build'])
    const executionTarget = version === pin || version === '0.2.2-rc.5'
    if (windows && executionTarget) await step('execution-build', 'pnpm', ['workspace:build'])
    // The license inventory describes the published tarball, which is built
    // from the development pin. Other supported releases bundle different DSH
    // package versions and are not release inputs.
    if (version === pin) await step('licenses', 'pnpm', ['licenses:check'])
    await step('registry-probe', 'pnpm', ['registry:probe', '--required'])
    const probe = join(temp, 'kernel.env')
    await step('kernel-probe', 'pnpm', ['kernel:probe'], 5, { ...env, GITHUB_ENV: probe })
    if (existsSync(probe)) {
      const match = /^DSH_PROBE_VERIFIED_DIALECTS=([a-z,-]+)\r?\n$/u.exec(readFileSync(probe, 'utf8'))
      if (!match) throw new Error('Invalid kernel probe result')
      env.DSH_PROBE_VERIFIED_DIALECTS = match[1]
      record.dialects = match[1].split(',')
    }
    const coverage = full && version === coverageVersion()
    // Version lanes multiply inside the test runner as well as across CI
    // groups. Divide the unit cap so the process tree stays within policy.
    const testEnv = { ...env, DSH_TEST_MAX_WORKERS: String(versionLanePolicy(policy, versions.length).testMaxWorkers) }
    // Reuse compiled modules across fresh test processes only within this checkout.
    if (windows && !coverage) testEnv.NODE_COMPILE_CACHE = join(temp, 'test-compile-cache')
    if (coverage) {
      if (!process.env.DSH_CI_AUTHORITY_VOLUME) throw new Error('coverage requires the isolated ext4 Authority volume')
      testEnv.DSH_EXT4_ACCEPTANCE = '1'
      testEnv.DSH_AUTHORITY_FIXTURE_ROOT = process.env.DSH_CI_AUTHORITY_VOLUME
    }
    await step('vitest', 'pnpm', [
      coverage ? 'test:coverage' : 'test',
      '--reporter=default',
      '--reporter=./scripts/ci/vitest-reporter.mjs',
    ], 42, coverage ? { ...testEnv, DSH_COVERAGE_DIR: join(output, 'coverage') } : testEnv)
    if (!existsSync(env.DSH_CI_VITEST_REPORT)) throw new Error('Vitest did not write the case report')
    const report = readTestReport(env.DSH_CI_VITEST_REPORT, policy)
    const expectedIdentity = {
      runId: evidence.runId, group: evidence.group, scope: evidence.scope,
      platform: evidence.platform, version: evidence.version,
    }
    if (JSON.stringify(report.identity) !== JSON.stringify(expectedIdentity)) throw new Error('Vitest report identity mismatch')
    aggregateTestReports([report])
    if (report.complete !== true) throw new Error('Vitest report is incomplete')
    if (report.cases.some(item => item.state === 'failed' || item.state === 'pending')) throw new Error('Vitest reported failed or pending cases')
    if (executionTarget && (process.platform !== 'linux' || os === 'ubuntu-22.04' || record.dialects.includes('bwrap'))) {
      const registry = JSON.parse(readFileSync(join(cwd, 'scripts/acceptance/stage-6.json'), 'utf8'))
      const observations = registry.stagePlan.stages['S6-3'].nativeObservations
        .filter(item => item.platforms.includes(process.platform))
      for (const observation of observations) {
        const matches = report.cases.filter(item =>
          item.file.replaceAll('\\', '/') === observation.testFile && item.name.endsWith(observation.title))
        if (matches.length !== 1 || matches[0].state !== 'passed') {
          throw new Error('Missing or unsuccessful native execution observation: ' + observation.title)
        }
        console.log(`[${prefix}] execution observation passed: ${observation.title}`)
      }
    }
    await step('smoke-compose', 'pnpm', ['smoke:compose'])
    await step('smoke-behavior', 'pnpm', ['smoke:behavior'])
    await step('smoke-journey', 'pnpm', ['smoke:journey'])
    await step('pack', 'pnpm', ['pack:check'])
    await step('smoke-packed', 'pnpm', ['smoke:packed'], 15)
    if (jointRelease) await step('smoke-auto-review', 'pnpm', ['smoke:auto-review'])
    record.status = 'success'
  } catch (error) {
    record.failure = `${stage}: ${error.message}`
    console.error(`[${prefix}] ${record.failure}`)
  }
  for (const path of [temp, cwd]) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
    } catch (error) {
      record.status = 'failure'
      record.failure = [record.failure, `cleanup: ${error.message}`].filter(Boolean).join('\n')
      console.error(`[${prefix}] cleanup: ${error.message}`)
    }
  }
  record.seconds = Math.round((Date.now() - started) / 1000)
  atomicWriteJson(join(output, 'result.json'), record)
  return record
}

try {
  console.log(`[ci] ${policySummary(policy)}`)
  const results = []
  const concurrent = Math.min(versions.length, policy.versionLaneConcurrency)
  for (let start = 0; start < versions.length; start += concurrent) {
    const batch = await Promise.allSettled(versions.slice(start, start + concurrent).map(verify))
    for (const result of batch) {
      if (result.status === 'fulfilled') results.push(result.value)
      else {
        console.error(result.reason)
        process.exitCode = 1
      }
    }
  }
  const summary = [
    '| Image | DSH | Result | Verified dialects | Seconds |',
    '| --- | --- | --- | --- | ---: |',
    ...results.map(result => `| ${os} | ${result.version} | ${result.status} | ${result.dialects.join(', ') || 'none'} | ${result.seconds} |`),
  ].join('\n')
  console.log(summary)
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, summary + '\n')
  if (results.some(result => result.status !== 'success')) process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 })
}
