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
  const scratchRoot = mkdtempSync(join(base, 'cli-cleanup-'))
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

it.each([
  ['ACC-HOST-019', 'overflow', false],
  ['ACC-HOST-025', 'timeout', false],
  ['ACC-HOST-019', 'timeout', true],
  ['ACC-HOST-025', 'overflow', true],
] as const)('retains %s %s and failed cleanup together (write=%s)', async (caseId, cause, write) => {
  const context = coldFixture(caseId)
  writeFileSync(context.runtime.dshCli, `
    import { writeFileSync } from 'node:fs'
    import { basename, dirname } from 'node:path'
    if (process.argv.includes('--dump-config')) {
      if (process.platform !== 'win32') {
        const tracking = process.env.DSH_PROCESS_TRACKING_FILE
        if (dirname(dirname(tracking)) !== ${JSON.stringify(context.scratchRoot)} ||
            !basename(dirname(tracking)).startsWith('dsh-process-')) throw new Error('not private')
        writeFileSync(tracking, '27', { flag: 'wx' })
      }
      if (${write}) writeFileSync('marker', 'unexpected')
      if (${cause === 'overflow'}) console.log('x'.repeat(512))
      setTimeout(() => process.exit(7), 6000)
    }
  `)
  const bounded = supervisor.runBounded
  vi.spyOn(supervisor, 'runBounded').mockImplementation(async (command, args, options) => {
    if (!args.includes('--dump-config')) return bounded(command, args, options)
    const dump = await bounded(command, args, { ...options, timeoutMs: 1500, maxBytes: 100 })
    // Windows Job has no POSIX tracking hook. Model a failed cleanup around its interruption.
    return process.platform === 'win32' ? { ...dump, error: 'Command cleanup failed after: ' + dump.error, cleanupVerified: false } : dump
  })

  const result = await runCase(context)
  const reason = cause === 'timeout' ? 'timeout' : 'output limit exceeded'
  expect(result.status).toBe('fail')
  expect(result.observation).toContain(reason)
  expect(result.observation).toContain('cleanup failed')
  expect(result.observation).not.toContain(context.scratchRoot)
  expect(result.cleanup).toEqual({ ok: false, processStopped: false, errors: [expect.stringContaining('cleanup failed')] })
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'dump-config-plugin-rows', result: 'not-run', actual: reason }))
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'cli-cold-config-effects', result: write ? 'fail' : 'not-run' }))
  expect('infrastructureFailure' in result && result.infrastructureFailure === true).toBe(!write)
})

it.each([
  ['foreign command', 'other interrupted by SIGTERM'],
  ['missing diagnostic', undefined],
] as const)('does not infer cleanup from close and overflow with %s', async (_variant, error) => {
  const context = coldFixture('ACC-HOST-019')
  writeFileSync(context.runtime.dshCli, '')
  const bounded = supervisor.runBounded
  vi.spyOn(supervisor, 'runBounded').mockImplementation(async (command, args, options) => {
    const dump = await bounded(command, args, options)
    return args.includes('--dump-config') ? { ...dump, code: 1, overflow: true, error, cleanupVerified: false } : dump
  })

  const result = await runCase(context)
  expect(result).toMatchObject({
    status: 'fail', infrastructureFailure: true,
    cleanup: { ok: false, processStopped: false, errors: [expect.stringContaining('unconfirmed')] },
  })
  expect(result.observation).toContain('output limit exceeded')
  expect(result.checks).toContainEqual(expect.objectContaining({ id: 'cli-cold-config-effects', result: 'not-run' }))
})
