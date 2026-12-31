import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { runCase } from '../../scripts/lib/certification-drivers/cli.mjs'
import * as supervisor from '../../scripts/lib/certification-execution.mjs'

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// Minimal installed package and matching one-member archive for the real driver.
function coldFixture(caseId: string) {
  const base = [process.env.DSH_TEST_SCRATCH_ROOT, tmpdir(), process.env.RUNNER_TEMP]
    .find(dir => dir && resolve(dir) !== homedir() && !resolve(dir).startsWith(homedir() + sep))
  if (!base) throw new Error('an isolated scratch directory is required')
  const scratchRoot = mkdtempSync(join(base, 'cli-receipt-'))
  roots.push(scratchRoot)
  vi.stubEnv('TMPDIR', scratchRoot)
  const home = join(scratchRoot, 'home')
  const profile = join(home, 'profiles', 'headless')
  const name = '@dsh-electron/dsh-plugin-multi-root-workspace'
  const directory = join(profile, 'node_modules', ...name.split('/'))
  const manifest = { name, version: '0.1.26' }
  const contents = JSON.stringify(manifest)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), contents)
  writeFileSync(join(profile, 'package.json'), JSON.stringify({
    dependencies: { [name]: manifest.version }, dsh: { profile: { bundles: [name] } },
  }))
  const tar = Buffer.alloc(2048)
  tar.write('package/package.json')
  tar.write(contents.length.toString(8).padStart(11, '0'), 124)
  tar.fill(32, 148, 156)
  tar.write(tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0', 148)
  tar.write(contents, 512)
  const archive = gzipSync(tar)
  const tarball = join(scratchRoot, 'plugin.tgz')
  writeFileSync(tarball, archive)
  const cli = join(scratchRoot, 'fixture.mjs')
  const version = caseId === 'ACC-HOST-019' ? '0.2.2-rc.5' : '0.2.3-alpha.4'
  return {
    scratchRoot, home, caseId, version, mode: 'native', backend: 'sqlite-wal',
    artifact: { ...manifest, tarball, bytes: archive.length, tarballSha256: createHash('sha256').update(archive).digest('hex') },
    target: { id: 'CT-cli-fixture', host: 'cli', platform: process.platform, dshVersion: 'dsh-' + version,
      artifact: 'dsh', modes: ['native'], backends: ['sqlite-wal'] },
    runtime: { dshCli: cli, dshVersion: version }, env: { PATH: process.env.PATH },
  }
}

// A real child gives the close event and valid dump rows; the bounded wrapper
// injects only the failure shape under test for --dump-config.
function mockedDump(context: ReturnType<typeof coldFixture>, childJs: string, shape: Record<string, unknown>) {
  writeFileSync(context.runtime.dshCli, childJs)
  const bounded = supervisor.runBounded
  vi.spyOn(supervisor, 'runBounded').mockImplementation(async (command, args, options) => {
    const dump = await bounded(command, args, options)
    return args.includes('--dump-config') ? { ...dump, ...shape } : dump
  })
}

const dumpRows = [
  '- { id: sandbox, name: "@deepseek-ai/dsh-sandbox-local" }',
  '- { id: fs-sandbox, name: "@deepseek-ai/dsh-fs-sandbox" }',
  '- id: multi-root-compat',
  "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/compat'",
  '- id: multi-root-client',
  "  name: '@dsh-electron/dsh-plugin-multi-root-workspace'",
  '- id: multi-root-auto-review',
  "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/auto-review'",
  '  disabled: true',
  '  required: true',
].join('\n')
const validDump = `
  if (process.argv.includes('--version')) console.log('0.2.2-rc.5')
  if (process.argv.includes('--dump-config')) console.log(${JSON.stringify(dumpRows)})
`

it('distinguishes an observed exit from an unconfirmed Job when private paths embed the word timed out', async () => {
  const context = coldFixture('ACC-HOST-019')
  const leaked = join(context.scratchRoot, 'cli-aggregate-timed out-x')
  writeFileSync(context.runtime.dshCli, `
    if (process.argv.includes('--version')) console.log('0.2.2-rc.5')
    if (process.argv.includes('--dump-config')) { console.log(${JSON.stringify('- { id: sandbox, name: "@deepseek-ai/dsh-sandbox-local" }')}); process.exitCode = 7 }
  `)
  const bounded = supervisor.runBounded
  vi.spyOn(supervisor, 'runBounded').mockImplementation(async (command, args, options) => {
    const dump = await bounded(command, args, options)
    return args.includes('--dump-config')
      ? { ...dump, code: 1, error: `EPERM: operation not permitted, rmdir '${leaked}/dsh-process-y'` }
      : dump
  })
  const result = await runCase(context)
  expect(result.status).toBe('fail')
  // On Windows close belongs to the Job runner, not the CLI process.
  if (process.platform === 'win32') {
    expect(result.infrastructureFailure).toBe(true)
    expect(result.checks).toContainEqual(expect.objectContaining({
      id: 'dump-config-plugin-rows', result: 'not-run', actual: 'CLI configuration read unconfirmed',
    }))
  } else {
    expect(result).not.toHaveProperty('infrastructureFailure')
    expect(result.checks).toContainEqual(expect.objectContaining({ id: 'dump-config-plugin-rows', result: 'fail', actual: 'exit 7' }))
  }
  expect(result.cleanup).toEqual({ ok: false, processStopped: false, errors: ['CLI configuration cleanup failed'] })
  expect(JSON.stringify(result.cleanup.errors)).not.toContain(leaked)
  expect(String(result.observation)).not.toContain(leaked)
  expect(String(result.observation)).not.toContain('timed out')
})

it.each([
  ['SIGINT', 'CLI configuration read interrupted'],
  ['timeout', 'timeout'],
  ['overflow', 'output limit exceeded'],
] as const)('classifies the structured first interruption %s as %s', async (interrupted, expected) => {
  const context = coldFixture('ACC-HOST-019')
  const suffix = interrupted === 'timeout' ? 'timed out after 100 ms' : `interrupted by ${interrupted}`
  mockedDump(context, validDump, {
    code: 1,
    error: `${process.execPath} fixture --dump-config ${suffix}`,
    interrupted,
    timedOut: interrupted === 'timeout',
    overflow: interrupted === 'overflow',
    cleanupVerified: interrupted === 'SIGINT',
  })
  const result = await runCase(context)
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'dump-config-plugin-rows', result: 'not-run', actual: expected }))
  expect(result.cleanup.processStopped).toBe(interrupted === 'SIGINT')
  expect(result.cleanup.ok).toBe(interrupted === 'SIGINT')
})

it('keeps the first cause and reports a composite cleanup failure without paths', async () => {
  const context = coldFixture('ACC-HOST-019')
  const leaked = join(context.scratchRoot, 'private-children')
  mockedDump(context, validDump, {
    code: 1,
    error: `Command cleanup failed after: ${process.execPath} fixture --dump-config interrupted by SIGINT; EACCES '${leaked}'`,
    interrupted: 'SIGINT',
    cleanupVerified: false,
  })
  const result = await runCase(context)
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'dump-config-plugin-rows', result: 'not-run', actual: 'CLI configuration read interrupted' }))
  expect(result.cleanup).toEqual({ ok: false, processStopped: false, errors: ['CLI configuration cleanup failed'] })
  expect(String(result.observation)).toContain('cleanup failed')
  expect(JSON.stringify(result.cleanup.errors)).not.toContain(leaked)
  expect(String(result.observation)).not.toContain(leaked)
})

it('refuses a byte-exact standalone diagnostic when the receipt is missing', async () => {
  const context = coldFixture('ACC-HOST-019')
  const command = [process.execPath, context.runtime.dshCli, '--profile', 'headless', '--dump-config'].join(' ')
  mockedDump(context, validDump, {
    code: 1,
    error: `${command} interrupted by SIGTERM`,
    cleanupVerified: false,
  })
  const result = await runCase(context)
  expect(result.cleanup).toEqual({ ok: false, processStopped: false, errors: ['CLI configuration cleanup unconfirmed'] })
})

it('reads the first interruption out of a flattened aggregate', async () => {
  const context = coldFixture('ACC-HOST-019')
  mockedDump(context, validDump, {
    code: 1,
    error: `Command cleanup failed after: ${process.execPath} fixture --dump-config timed out after 500 ms`,
    interrupted: 'timeout',
    timedOut: true,
    cleanupVerified: false,
  })
  const result = await runCase(context)
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'dump-config-plugin-rows', result: 'not-run', actual: 'timeout' }))
  expect(result.cleanup).toEqual({ ok: false, processStopped: false, errors: ['CLI configuration cleanup failed'] })
})
