import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  canonicalPath,
  createEnhancedSandboxProvider,
  type SandboxPolicy,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createFixtureEnforcement,
  createTestAuthority,
  testBudget,
  testInvocation,
  testOrigin,
  testScope,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function makeBase(prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  temporary.push(base)
  const primary = join(base, 'primary')
  const extra = join(base, 'extra')
  const readOnly = join(base, 'read-only')
  const temp = join(base, 'temp')
  for (const directory of [primary, extra, readOnly, temp]) mkdirSync(directory)
  return { base, primary, extra, readOnly, temp }
}

function makeScope(primary: string, extra: string, readOnly: string): ExecutionScope {
  return testScope({
    primary,
    roots: [
      { id: 'extra', path: extra, access: 'read-write' },
      { id: 'read-only', path: readOnly, access: 'read-only' },
    ],
    mode: 'enhanced',
    sessionMode: 'workspace-write',
    tempRoots: [],
  })
}

function writeProbeScript(positive: string, negative: string, observed: string): string {
  return [
    `const fs = require('node:fs')`,
    `fs.writeFileSync(${JSON.stringify(positive)}, 'allowed')`,
    `let result = 'WROTE'`,
    `try { fs.writeFileSync(${JSON.stringify(negative)}, 'denied') } catch { result = 'DENIED' }`,
    `fs.writeFileSync(${JSON.stringify(observed)}, result)`,
  ].join('; ')
}

function escapeSeatbelt(path: string): string {
  return path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

async function runConfinedWrite(providerPlatform: 'darwin' | 'linux', baseArgs: (argv: readonly string[], policy: SandboxPolicy) => readonly string[]) {
  const paths = makeBase('mrw-exec-platform-')
  const scope = makeScope(paths.primary, paths.extra, paths.readOnly)
  const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: paths.primary }
  const origin = testOrigin()
  const authority = createTestAuthority()
  const fixture = createFixtureEnforcement(authority, scope)
  const provider = createEnhancedSandboxProvider({
    platform: providerPlatform,
    requireAdmission: true,
    base: (argv, selected) => ({ argv: baseArgs(argv, selected) }),
  })
  const positive = join(paths.extra, 'positive.txt')
  const negative = join(paths.readOnly, 'negative.txt')
  const observed = join(paths.extra, 'observed.txt')
  const script = writeProbeScript(positive, negative, observed)
  const argv = ['/bin/sh', '-c', `'${process.execPath}' -e ${JSON.stringify(script)}`]
  const confined = await fixture.enforcement.withOperation(
    testInvocation({ origin, tool: 'bash', kind: 'exec', targets: [] }),
    testBudget(),
    async () => {
      const result = await provider.confine(argv, policy, new AbortController().signal)
      return ok(result.argv)
    },
  )
  expect(confined.ok).toBe(true)
  if (!confined.ok) return
  const [command, ...args] = confined.value
  const run = spawnSync(command!, args, { encoding: 'utf8', timeout: 15_000 })
  expect(run.status, run.stderr || run.stdout).toBe(0)
  expect(readFileSync(positive, 'utf8')).toBe('allowed')
  expect(existsSync(negative)).toBe(false)
  expect(readFileSync(observed, 'utf8')).toBe('DENIED')
}

// The macOS sandbox is exercised only where the OS actually provides it.
const darwinSeatbelt = process.platform === 'darwin'
  && existsSync('/usr/bin/sandbox-exec')
  && spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'], { encoding: 'utf8' }).status === 0

const linuxBwrap = process.platform === 'linux'
  && ((process.env.DSH_PROBE_VERIFIED_DIALECTS ?? '').split(',').includes('bwrap')
    || spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--', 'bash', '-c', 'true'], { encoding: 'utf8' }).status === 0)

describe.runIf(darwinSeatbelt)('Darwin native execution boundaries', () => {
  it('applies Seatbelt write widening to the additional root and denies read-only boundaries', async () => {
    await runConfinedWrite('darwin', (argv, policy) => {
      const primary = canonicalPath(policy.workspaceRoot)
      const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null")) (allow file-write* (subpath "${escapeSeatbelt(primary)}"))`
      return ['/usr/bin/sandbox-exec', '-p', profile, '--', ...argv]
    })
  })
})

describe.runIf(linuxBwrap)('Linux native execution boundaries', () => {
  it('applies bwrap writable mounts to the additional root and denies read-only boundaries', async () => {
    await runConfinedWrite('linux', (argv, policy) => {
      const primary = canonicalPath(policy.workspaceRoot)
      return ['bwrap', '--ro-bind', '/', '/', '--bind', primary, primary, '--dev', '/dev', '--proc', '/proc', '--die-with-parent', '--', ...argv]
    })
  })
})

describe.runIf(process.platform === 'win32')('Windows native execution boundaries', () => {
  it('runs a workspace-write Windows ACL process that writes granted roots and denies other roots', async () => {
    const { runWindowsRunner } = await import('../../packages/execution/src/windows-runner.ts')
    const paths = makeBase('mrw-exec-win-')
    const upstreamRunner = join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-sandbox-local', 'lib', 'index.js')
    expect(existsSync(upstreamRunner)).toBe(true)
    const positive = join(paths.extra, 'positive.txt')
    const negative = join(paths.readOnly, 'negative.txt')
    const observed = join(paths.extra, 'observed.txt')
    const script = writeProbeScript(positive, negative, observed)
    const saved = { TMP: process.env.TMP, TEMP: process.env.TEMP }
    try {
      const exitCode = await runWindowsRunner([
        '--upstream-runner', upstreamRunner,
        '--workspace', paths.primary,
        '--temp', paths.temp,
        '--mode', 'workspace-write',
        '--additional-root', paths.extra,
        '--', process.execPath, '-e', script,
      ])
      expect(exitCode).toBe(0)
      expect(readFileSync(positive, 'utf8')).toBe('allowed')
      expect(existsSync(negative)).toBe(false)
      expect(readFileSync(observed, 'utf8')).toBe('DENIED')
    } finally {
      if (saved.TMP === undefined) delete process.env.TMP
      else process.env.TMP = saved.TMP
      if (saved.TEMP === undefined) delete process.env.TEMP
      else process.env.TEMP = saved.TEMP
    }
  })

  it('refuses ambient deny Full profiles before spawning an unconfined child', async () => {
    const { runWindowsRunner } = await import('../../packages/execution/src/windows-runner.ts')
    const paths = makeBase('mrw-exec-win-full-')
    const upstreamRunner = join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-sandbox-local', 'lib', 'index.js')
    const marker = join(paths.readOnly, 'marker.txt')
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`
    await expect(runWindowsRunner([
      '--upstream-runner', upstreamRunner,
      '--workspace', paths.primary,
      '--temp', paths.temp,
      '--mode', 'danger-full-access',
      '--deny-root', paths.readOnly,
      '--', process.execPath, '-e', script,
    ])).rejects.toThrow(/Windows ambient deny-token runner is not available/u)
    expect(existsSync(marker)).toBe(false)
  })
})

