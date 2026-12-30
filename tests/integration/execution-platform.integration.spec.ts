import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, symbols } from '@deepseek-ai/cordis'
import { createProcessFence } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  canonicalPath,
  windowsRunnerPath,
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

function platformSandbox(paths: ReturnType<typeof makeBase>) {
  return createEnhancedSandboxProvider({
    platform: darwinSeatbelt ? 'darwin' : 'linux',
    requireAdmission: true,
    base: argv => ({
      denialSignatures: ['operation not permitted', 'read-only file system'],
      runnerFailureRules: [],
      argv: darwinSeatbelt
        ? ['/usr/bin/sandbox-exec', '-p', `(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null")) (allow file-write* (subpath "${escapeSeatbelt(paths.primary)}"))`, '--', ...argv]
        : ['bwrap', '--ro-bind', '/', '/', '--bind', paths.primary, paths.primary, '--dev', '/dev', '--proc', '/proc', '--die-with-parent', '--', ...argv],
    }),
  })
}

it.runIf(darwinSeatbelt || linuxBwrap)(
  'runs admitted bash inside the live fence and rejects cancellation and revocation before spawn',
  async () => {
    const paths = makeBase('mrw-exec-bash-')
    const scope = makeScope(paths.primary, paths.extra, paths.readOnly)
    const policy = { mode: 'workspace-write' as const, workspaceRoot: paths.primary }
    const authority = createTestAuthority()
    const { enforcement } = createFixtureEnforcement(authority, scope)
    const sandbox = platformSandbox(paths)
    const fence = createProcessFence({
      enforcement, sandbox, resolvePolicy: () => policy,
      resolveInvocation: () => ok(testInvocation({ tool: 'bash', kind: 'exec' })),
    })
    let spawns = 0
    const shell = {
      async run(spec: { argv: string[]; signal?: AbortSignal }) {
        const profile = await sandbox.confine(spec.argv, policy, spec.signal)
        return fence.spawnWithFence(next => {
          spawns++
          const [command, ...args] = next.argv!
          const run = spawnSync(command!, args, { encoding: 'utf8', timeout: 10_000 })
          expect(run.status, run.stderr).toBe(0)
          return run.stdout
        }, { argv: profile.argv })
      },
    }
    const restore = fence.wrapShell(shell, 'run')
    const allowed = join(paths.extra, 'allowed')
    const denied = join(paths.readOnly, 'denied')
    const marker = join(paths.extra, 'late')
    const late = ['/bin/bash', '-c', 'echo late > "$1"', 'bash', marker]
    try {
      const output = await shell.run({
        argv: ['/bin/bash', '-c', 'echo yes > "$1" && ! (echo no > "$2") && echo BASH_OK', 'bash', allowed, denied],
      })
      expect(output).toContain('BASH_OK')
      expect(readFileSync(allowed, 'utf8').trim()).toBe('yes')
      expect(existsSync(denied)).toBe(false)
      await expect(shell.run({ argv: late, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' })
      authority.state.revoked = true
      await expect(shell.run({ argv: late })).rejects.toMatchObject({ code: 'admission-denied' })
      expect(spawns).toBe(1)
      expect(existsSync(marker)).toBe(false)
    } finally {
      restore()
    }
  },
)

const subprocessVersion = readInstalledVersion('@deepseek-ai/dsh-subprocess-local')
it.runIf((darwinSeatbelt || linuxBwrap) && (subprocessVersion === '0.2.2-rc.5' || subprocessVersion === '0.2.3-alpha.4'))(
  'confines a live DSH agent PTY, accepts owned input and detaches on exit',
  async () => {
    const { default: LocalSubprocess } = await import('@deepseek-ai/dsh-subprocess-local')
    const ctx = new Context()
    const fiber = await ctx.plugin(LocalSubprocess)
    const paths = makeBase('mrw-exec-pty-')
    const session = { id: 's1' }
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, makeScope(paths.primary, paths.extra, paths.readOnly))
    const sandbox = platformSandbox(paths)
    const fence = createProcessFence({
      enforcement: fixture.enforcement,
      sandbox,
      resolveSession: id => id === session.id ? session : undefined,
      resolvePolicy: () => ({ mode: 'workspace-write', workspaceRoot: paths.primary }),
      resolveInvocation: () => ok(testInvocation({ tool: 'terminal_open', kind: 'pty' })),
    })
    const positive = join(paths.extra, 'positive.txt')
    const negative = join(paths.readOnly, 'negative.txt')
    const spec = {
      argv: ['/bin/sh', '-c', 'read word && echo "$word" > "$1" && ! (echo forbidden > "$2") && echo PTY_OK', 'sh', positive, negative],
      cwd: paths.primary, rows: 24, cols: 80, terminalType: 'xterm', graceMs: 500,
      env: { DSH_SESSION_ID: session.id, DSH_PTY_SESSION_ID: session.id },
    }
    type Handle = Awaited<ReturnType<typeof ctx.subprocess.spawnTerminal>>
    let handle: Handle | undefined
    try {
      handle = await fence.spawnTerminalWithFence(
        next => ctx.subprocess.spawnTerminal({ ...spec, argv: next.argv! }), spec,
      ) as Handle
      let transcript = ''
      handle.output.on('data', chunk => { transcript += String(chunk) })
      const id = fence.pty.idFor(handle)!
      expect(id).toBeTruthy()
      authority.state.revoked = true
      await expect(fence.spawnTerminalWithFence(() => { throw new Error('unexpected launch') }, spec))
        .rejects.toMatchObject({ code: 'admission-denied' })
      await fence.pty.send(id, 'allowed\n', { sessionId: session.id })
      const timer = setTimeout(() => { void handle?.terminate() }, 5000)
      try {
        await handle.done
        for await (const _chunk of handle.output) { /* drain the terminal */ }
      } finally {
        clearTimeout(timer)
      }
      expect(transcript).toContain('PTY_OK')
      expect(readFileSync(positive, 'utf8').trim()).toBe('allowed')
      expect(existsSync(negative)).toBe(false)
      expect(fence.pty.get(id)).toBeUndefined()
      expect(fence.pty.idFor(handle)).toBeUndefined()
      expect(authority.state.calls).toHaveLength(2)
    } finally {
      await handle?.terminate()
      await fiber.dispose()
    }
  }, 15_000,
)

const ptcVersion = readInstalledVersion('@deepseek-ai/dsh-ptc-runtime-node')
it.runIf((darwinSeatbelt || linuxBwrap) && (ptcVersion === '0.2.2-rc.5' || ptcVersion === '0.2.3-alpha.4'))(
  'reuses a confined DSH PTC worker, denies a revoked call and releases retained state',
  async () => {
    const { default: LocalSubprocess } = await import('@deepseek-ai/dsh-subprocess-local')
    const { default: NodePtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime-node')
    const { default: SandboxPolicyService } = await import('@deepseek-ai/dsh-sandbox-policy')
    const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
    const { SandboxedFileSystem } = await import('@deepseek-ai/dsh-fs-sandbox')
    const ctx = new Context()
    const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []
    const paths = makeBase('mrw-exec-ptc-')
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, makeScope(paths.primary, paths.extra, paths.readOnly))
    const sandbox = platformSandbox(paths)
    const policy = { mode: 'workspace-write' as const, workspaceRoot: paths.primary }
    const origin = testOrigin()
    const removeSandbox = ctx.provide('sandbox', sandbox)
    try {
      fibers.push(await ctx.plugin(SessionProjectionRegistry))
      fibers.push(await ctx.plugin(SandboxPolicyService, policy))
      fibers.push(await ctx.plugin(SandboxedFileSystem, { cwd: paths.primary }))
      fibers.push(await ctx.plugin(LocalSubprocess))
      fibers.push(await ctx.plugin(NodePtcRuntime, { executionMode: 'persistent-in-memory' }))
      const runtime = Reflect.get(ctx.ptcRuntime, symbols.original) as typeof ctx.ptcRuntime
      const fence = createProcessFence({
        enforcement: fixture.enforcement, sandbox,
        resolvePolicy: () => policy,
        resolveInvocation: () => ok(testInvocation({ origin, tool: 'run_code', kind: 'ptc' })),
        ptcHost: { runtime, supportsPrivateOwnerIsolation: true, release: runtime.release.bind(runtime), run: async () => { throw new Error('expected public wrapper') } },
      })
      const restore = fence.wrapPtcRuntime(runtime as unknown as Record<string, unknown>, 'run')
      const stateOwner = {}
      const run = async (program: string) => await runtime.run(runtime.resolve({
        program, stateOwner, cwd: paths.primary, bindings: [], sandboxPolicy: policy, timeoutMs: 6000,
      }))
      try {
        expect(await run('const retained = 41; retained')).toMatchObject({ value: 41 })
        expect(await run('retained + 1')).toMatchObject({ value: 42 })
        const cancelled = runtime.resolve({ program: 'retained', stateOwner, cwd: paths.primary, bindings: [], sandboxPolicy: policy, signal: AbortSignal.abort() })
        await expect(runtime.run(cancelled)).rejects.toMatchObject({ code: 'cancelled' })
        authority.state.revoked = true
        await expect(run('retained')).rejects.toMatchObject({ code: 'admission-denied' })
        authority.state.revoked = false
        await runtime.release(stateOwner)
        expect(await run('typeof retained')).toMatchObject({ value: 'undefined' })
        expect(authority.state.calls).toHaveLength(4)
        await runtime.release(stateOwner)
        for (const [program, value] of [['const pendingValue = 17; pendingValue', 17], ['pendingValue + 1', 18]] as const) {
          const [execution, release] = await Promise.allSettled([run(program), runtime.release(stateOwner)])
          expect(release).toMatchObject({ status: 'rejected', reason: { code: 'ptc-rebind-required' } })
          expect(execution).toMatchObject({ status: 'fulfilled', value: { value } })
        }
      } finally {
        try { await runtime.release(stateOwner) } finally { restore() }
      }
    } finally {
      while (fibers.length > 0) await fibers.pop()?.dispose()
      await removeSandbox()
    }
  }, 25_000,
)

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

  it.runIf(subprocessVersion === '0.2.2-rc.5' || subprocessVersion === '0.2.3-alpha.4')(
    'confines Windows Full writes and drains the Job after failure, cancellation and timeout',
    async () => {
      const tree = createFixtureWorkspace('exec-full')
      temporary.push(tree.base)
      const denied = realpathSync(tree.outside)
      const primary = realpathSync(tree.workspace)
      const ambient = join(tree.base, 'ambient')
      const home = join(tree.base, 'protected')
      for (const dir of [ambient, home, join(denied, 'nested')]) mkdirSync(dir)
      const upstream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner'))
      const policy = { mode: 'danger-full-access' as const, workspaceRoot: primary }
      const authority = createTestAuthority()
      const { enforcement } = createFixtureEnforcement(authority, testScope({
        primary, mode: 'enhanced', sessionMode: policy.mode, protectedHome: home,
        roots: [{ id: 'read-only', path: denied, access: 'read-only' }],
      }))
      const sandbox = createEnhancedSandboxProvider({
        base: argv => ({ argv: [
          process.execPath, upstream, '--workspace', primary, '--temp', tmpdir(),
          '--mode', 'read-only', '--', ...argv,
        ] }),
      })
      const fence = createProcessFence({
        enforcement, sandbox, resolvePolicy: () => policy,
        resolveInvocation: () => ok(testInvocation({ tool: 'pwsh', kind: 'exec' })),
      })
      const shell = {
        async run({ argv }: { argv: string[] }) {
          return await Promise.resolve(fence.spawnWithFence(spec => {
            const [command, ...args] = spec.argv!
            expect(args[0]).toBe(windowsRunnerPath())
            expect(args).toContain(denied)
            expect(args).toContain(home)
            return spawn(command!, args, { cwd: primary, stdio: ['ignore', 'pipe', 'pipe'] })
          }, { argv })) as ChildProcess
        },
      }
      const restore = fence.wrapShell(shell, 'run')
      try {
        for (const reason of ['failure', 'cancel', 'timeout'] as const) {
          const ready = join(ambient, reason + '.json')
          const forbidden = [join(denied, 'nested', reason), join(home, reason)]
          const descendant = [
            "const fs = require('node:fs')",
            `const results = ${JSON.stringify(forbidden)}.map(path => { try { fs.writeFileSync(path, 'bad'); return 'wrote' } catch (err) { return err.code } })`,
            `const ready = ${JSON.stringify(ready)}`,
            "fs.writeFileSync(ready + '.part', JSON.stringify({ pid: process.pid, results }))",
            "fs.renameSync(ready + '.part', ready)",
            'setTimeout(() => process.exit(99), 60000)',
          ].join('; ')
          const script = [
            "const fs = require('node:fs')",
            `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio: 'ignore'}).unref()`,
            `const ready = ${JSON.stringify(ready)}`,
            `if (${reason === 'failure'}) setInterval(() => { if (fs.existsSync(ready)) process.exit(23) }, 50)`,
            'setTimeout(() => process.exit(98), 60000)',
          ].join('; ')
          const runner = await shell.run({ argv: [process.execPath, '-e', script] })
          let diagnostics = ''
          runner.stderr!.on('data', chunk => { diagnostics += String(chunk) })
          runner.stdout!.resume()
          const closed = new Promise<number | null>((resolve, reject) => {
            runner.once('error', reject)
            runner.once('close', resolve)
          })
          const watchdog = setTimeout(() => runner.kill(), 40_000)
          try {
            await vi.waitFor(() => {
              if (!existsSync(ready)) throw new Error(diagnostics || 'waiting for confined descendant')
            }, { timeout: 30_000, interval: 100 })
            const { pid, results } = JSON.parse(readFileSync(ready, 'utf8'))
            expect(results).toEqual([expect.stringMatching(/^E(ACCES|PERM)$/u), expect.stringMatching(/^E(ACCES|PERM)$/u)])
            expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
            if (reason === 'cancel') expect(runner.kill()).toBe(true)
            if (reason === 'timeout') {
              await new Promise(resolve => setTimeout(resolve, 250))
              expect(runner.kill('SIGKILL')).toBe(true)
            }
            const code = await closed
            if (reason === 'failure') expect(code, diagnostics).toBe(23)
            await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 })
            for (const path of forbidden) expect(existsSync(path)).toBe(false)
          } finally {
            clearTimeout(watchdog)
            if (runner.exitCode === null && runner.signalCode === null) runner.kill()
            await closed
          }
        }
        expect(authority.state.calls).toHaveLength(3)
      } finally {
        restore()
      }
    }, 150_000,
  )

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
      '--additional-root', paths.extra,
      '--', process.execPath, '-e', script,
    ])).rejects.toThrow(/Windows ambient restriction requires deny roots only/u)
    expect(existsSync(marker)).toBe(false)
  })
})

