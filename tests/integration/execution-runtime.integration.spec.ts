import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNodeProcessHost,
  createProcessFence,
  createPtcFence,
  installProcessFence,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { SandboxPolicy } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createFixtureEnforcement,
  createTestAuthority,
  recordingSandbox,
  testBudget,
  testInvocation,
  testOrigin,
  testScope,
  type FixtureEnforcement,
  type TestAuthority,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

type Fixture = {
  base: string
  primary: string
  extra: string
  scope: ExecutionScope
  origin: ReturnType<typeof testOrigin>
  authority: TestAuthority
  fixture: FixtureEnforcement
}

let active: Fixture | null = null

function makeFixture(): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-exec-runtime-')))
  const primary = join(base, 'primary')
  const extra = join(base, 'extra')
  mkdirSync(primary)
  mkdirSync(extra)
  const origin = testOrigin()
  const scope = testScope({
    primary,
    roots: [{ id: 'extra', path: extra, access: 'read-write' }],
    mode: 'enhanced',
    sessionMode: 'workspace-write',
  })
  const authority = createTestAuthority()
  const fixture = createFixtureEnforcement(authority, scope)
  return { base, primary, extra, scope, origin, authority, fixture }
}

beforeEach(() => {
  active = makeFixture()
})

afterEach(() => {
  if (active !== null) rmSync(active.base, { recursive: true, force: true })
  active = null
})

function workspacePolicy(root: string): SandboxPolicy {
  return { mode: 'workspace-write', workspaceRoot: root }
}

function invocationFor(fixture: Fixture, tool: string, kind: string, targets: ReturnType<typeof testInvocation>['targets'] = []) {
  return ok(testInvocation({ origin: fixture.origin, tool, kind, targets }))
}

describe('S6-3 process, Agent PTY and PTC fences', () => {
  it('confined process spawn is wrapped once and reports denial as a structured failure', async () => {
    const fixture = active!
    const host = createNodeProcessHost({ policy: workspacePolicy(fixture.primary) })
    const sandbox = recordingSandbox()
    const fence = createProcessFence({
      enforcement: fixture.fixture.enforcement,
      sandbox,
      resolvePolicy: () => workspacePolicy(fixture.primary),
      resolveInvocation: context => invocationFor(fixture, context.entry, context.kind),
    })
    const restore = fence.wrapShell(host.shell, 'execute')
    const echo = await host.shell.execute({ argv: [process.execPath, '-e', "process.stdout.write('hello')"] })
    expect(echo.stdout).toBe('hello')
    expect(echo.exitCode).toBe(0)
    expect(fixture.authority.state.calls).toHaveLength(1)

    fixture.authority.state.revoked = true
    const marker = join(fixture.extra, 'should-not-exist.txt')
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`
    await expect(host.shell.execute({ argv: [process.execPath, '-e', script], timeoutMs: 5_000 }))
      .rejects.toMatchObject({ code: 'admission-denied' })
    expect(existsSync(marker)).toBe(false)
    expect(fixture.authority.state.calls).toHaveLength(2)

    fixture.authority.state.revoked = false
    restore()
    const afterRestore = await host.shell.execute({ argv: [process.execPath, '-e', "process.stdout.write('raw')"] })
    expect(afterRestore.stdout).toBe('raw')
    expect(fixture.authority.state.calls).toHaveLength(2)
  })

  it('agent PTY launch is admitted once and subsequent input stays bound to its session owner', async () => {
    const fixture = active!
    const sessions = new Map<string, unknown>([['s1', { id: 's1' }]])
    const transportCalls: unknown[] = []
    const opened: Array<{ spec: unknown; result: unknown }> = []
    const fence = createProcessFence({
      enforcement: fixture.fixture.enforcement,
      sandbox: recordingSandbox(),
      resolvePolicy: () => workspacePolicy(fixture.primary),
      resolveInvocation: context => invocationFor(fixture, context.entry, context.kind),
      resolveSession: id => sessions.get(id),
      ptyTransport: {
        send: (handle, data) => {
          transportCalls.push({ handle, data })
          return 'sent'
        },
        close: handle => { transportCalls.push({ closed: handle }) },
      },
    })
    const agentResult = await fence.spawnTerminalWithFence(
      spec => {
        const result = { id: 'pty-1', spec }
        opened.push({ spec, result })
        return result
      },
      {
        argv: ['/bin/sh'],
        env: { DSH_SESSION_ID: 's1', DSH_PTY_SESSION_ID: 's1' },
      },
    )
    expect(agentResult).toMatchObject({ id: 'pty-1' })
    expect(fixture.authority.state.calls).toHaveLength(1)
    expect(opened).toHaveLength(1)
    expect(fence.pty.get('pty-1')?.sessionId).toBe('s1')

    await expect(fence.pty.send('pty-1', 'input', { sessionId: 'other' }))
      .rejects.toMatchObject({ code: 'pty-owner-mismatch' })
    expect(await fence.pty.send('pty-1', 'input', { sessionId: 's1' })).toBe('sent')
    expect(transportCalls).toEqual([{ handle: opened[0]!.result, data: 'input' }])

    sessions.set('s1', { id: 's1' })
    await expect(fence.pty.send('pty-1', 'late', { sessionId: 's1' }))
      .rejects.toMatchObject({ code: 'pty-gone' })
    expect(fence.pty.list()).toEqual([])

    const beforeInvalid = fixture.authority.state.calls.length
    await expect(fence.spawnTerminalWithFence(
      spec => ({ id: 'pty-2', spec }),
      { argv: ['/bin/sh'], env: { DSH_SESSION_ID: 's1', DSH_PTY_SESSION_ID: 'wrong-marker' } },
    )).rejects.toMatchObject({ code: 'session-stale' })
    expect(fixture.authority.state.calls).toHaveLength(beforeInvalid)

    const userHandle = { id: 'user-terminal' }
    const userResult = await fence.spawnTerminalWithFence(
      () => userHandle,
      { argv: ['user-shell'], env: {} },
    )
    expect(userResult).toBe(userHandle)
    expect(fixture.authority.state.calls).toHaveLength(beforeInvalid)
  })

  it('persistent PTC reuses one isolated owner under the same launch bound and requires explicit release', async () => {
    const fixture = active!
    const observedInternal: unknown[] = []
    const observedExternal: unknown[] = []
    const released: unknown[] = []
    const lost: unknown[] = []
    let failNext = false
    let pendingGate: Promise<void> | null = null
    let pendingStarted: (() => void) | undefined
    const host = {
      runtime: {},
      supportsPrivateOwnerIsolation: true,
      async run(spec: { stateOwner?: object }, internalOwner: object | undefined) {
        observedExternal.push(spec.stateOwner)
        observedInternal.push(internalOwner)
        if (failNext) {
          failNext = false
          throw new Error('runtime crashed during launch')
        }
        if (pendingGate !== null) {
          pendingStarted?.()
          await pendingGate
        }
        return { internalOwner }
      },
      async release(internalOwner: object) { released.push(internalOwner) },
      stateLost(externalOwner: object) { lost.push(externalOwner) },
    }
    const ptc = createPtcFence({
      enforcement: fixture.fixture.enforcement,
      host,
      resolveInvocation: ({ tool }) => invocationFor(fixture, tool, 'ptc'),
      nowMonoMs: () => performance.now(),
    })
    const externalOwner = { name: 'ptc-owner' }
    const first = await ptc.run({ stateOwner: externalOwner, mode: { persistent: true } })
    expect(first.ok).toBe(true)
    const second = await ptc.run({ stateOwner: externalOwner, mode: { persistent: true } })
    expect(second.ok).toBe(true)
    expect(observedInternal).toHaveLength(2)
    expect(observedInternal[0]).toBe(observedInternal[1])
    expect(observedInternal[0]).not.toBe(externalOwner)
    expect(observedExternal[0]).toBe(observedInternal[0])
    expect(observedExternal[1]).toBe(observedInternal[0])
    expect(fixture.authority.state.calls).toHaveLength(2)
    expect(ptc.binding(externalOwner)?.pending).toBe(0)

    const releasedResult = await ptc.release(externalOwner)
    expect(releasedResult.ok).toBe(true)
    if (releasedResult.ok) expect(releasedResult.value).toEqual({ released: true, stateLost: true })
    expect(released).toEqual([observedInternal[0]])
    expect(lost).toEqual([externalOwner])
    expect(ptc.binding(externalOwner)).toBeUndefined()
    const again = await ptc.release(externalOwner)
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.error.code).toBe('ptc-owner-mismatch')

    const changedOwner = { name: 'changed-owner' }
    expect((await ptc.run({ stateOwner: changedOwner, mode: { persistent: true } })).ok).toBe(true)
    fixture.fixture.setScope(testScope({
      primary: fixture.primary,
      roots: [{ id: 'extra', path: fixture.extra, access: 'read-write' }],
      mode: 'enhanced',
      sessionMode: 'read-only',
    }))
    const changed = await ptc.run({ stateOwner: changedOwner, mode: { persistent: true } })
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.error.code).toBe('ptc-rebind-required')
    fixture.fixture.setScope(fixture.scope)
    expect((await ptc.release(changedOwner)).ok).toBe(true)

    const uncertainOwner = { name: 'uncertain-owner' }
    failNext = true
    const crashed = await ptc.run({ stateOwner: uncertainOwner, mode: { persistent: true } })
    expect(crashed.ok).toBe(false)
    const uncertainRetry = await ptc.run({ stateOwner: uncertainOwner, mode: { persistent: true } })
    expect(uncertainRetry.ok).toBe(false)
    if (!uncertainRetry.ok) expect(uncertainRetry.error.code).toBe('ptc-rebind-required')
    expect((await ptc.release(uncertainOwner)).ok).toBe(true)

    const pendingOwner = { name: 'pending-owner' }
    let releaseGate!: () => void
    pendingGate = new Promise<void>(resolve => { releaseGate = resolve })
    const started = new Promise<void>(resolve => { pendingStarted = resolve })
    const pendingRun = ptc.run({ stateOwner: pendingOwner, mode: { persistent: true } })
    await started
    const earlyRelease = await ptc.release(pendingOwner)
    expect(earlyRelease.ok).toBe(false)
    if (!earlyRelease.ok) expect(earlyRelease.error.code).toBe('ptc-rebind-required')
    releaseGate()
    pendingGate = null
    expect((await pendingRun).ok).toBe(true)
    expect((await ptc.release(pendingOwner)).ok).toBe(true)

    const isolated = createPtcFence({
      enforcement: fixture.fixture.enforcement,
      host: { ...host, supportsPrivateOwnerIsolation: false },
      resolveInvocation: ({ tool }) => invocationFor(fixture, tool, 'ptc'),
    })
    const unsupported = await isolated.run({ stateOwner: { name: 'no-isolation' }, mode: { persistent: true } })
    expect(unsupported.ok).toBe(false)
    if (!unsupported.ok) expect(unsupported.error.code).toBe('variant-unsupported')
  })

  it('binds the public PTC stateOwner to the launch epoch and serializes release', async () => {
    const fixture = active!
    let origin = fixture.origin
    const seen: object[] = []
    const releasing = Promise.withResolvers<void>()
    const runtime = {
      async run(spec: { stateOwner: object }) { seen.push(spec.stateOwner) },
      async release(owner: object) { seen.push(owner); await releasing.promise },
    }
    const fence = createProcessFence({
      enforcement: fixture.fixture.enforcement,
      sandbox: recordingSandbox(),
      resolvePolicy: () => workspacePolicy(fixture.primary),
      resolveInvocation: context => invocationFor(fixture, context.entry, context.kind),
      resolvePtcInvocation: () => ok(testInvocation({ origin, tool: 'run_code', kind: 'ptc' })),
      ptcHost: { runtime, supportsPrivateOwnerIsolation: true, run: async () => undefined, release: runtime.release },
    })
    const restore = fence.wrapPtcRuntime(runtime, 'run')
    const stateOwner = {}
    try {
      await runtime.run({ stateOwner })
      await runtime.run({ stateOwner })
      expect(seen[0]).not.toBe(stateOwner)
      expect(seen[1]).toBe(seen[0])
      origin = { ...origin, epoch: testOrigin().epoch }
      await expect(runtime.run({ stateOwner })).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      const release = runtime.release(stateOwner)
      expect((await fence.ptc.release(stateOwner)).ok).toBe(false)
      releasing.resolve()
      await release
      expect(seen).toHaveLength(3)
      expect(seen[2]).toBe(seen[0])
    } finally {
      releasing.resolve()
      restore()
    }
  })

  it('installs and restores public process entry points without bypassing admission', async () => {
    const fixture = active!
    const host = createNodeProcessHost({ policy: workspacePolicy(fixture.primary) })
    const { fence, restore } = installProcessFence(host, {
      enforcement: fixture.fixture.enforcement,
      sandbox: recordingSandbox(),
      resolvePolicy: () => workspacePolicy(fixture.primary),
      resolveInvocation: context => invocationFor(fixture, context.entry, context.kind),
    })
    const result = await host.shell.run({ argv: [process.execPath, '-e', "process.stderr.write('ok')"] })
    expect(result.stderr).toBe('ok')
    expect(fixture.authority.state.calls).toHaveLength(1)
    expect(typeof fence.spawnWithFence).toBe('function')
    restore()
    fixture.authority.state.revoked = true
    const after = await host.shell.run({ argv: [process.execPath, '-e', "process.stdout.write('unwrapped')"] })
    expect(after.stdout).toBe('unwrapped')
    expect(fixture.authority.state.calls).toHaveLength(1)
  })

  it('uses a budget deadline and never admits a cancelled or expired call', async () => {
    const fixture = active!
    const ptc = createPtcFence({
      enforcement: fixture.fixture.enforcement,
      host: { runtime: {}, async run() { return 'ok' } },
      resolveInvocation: ({ tool }) => invocationFor(fixture, tool, 'ptc'),
      nowMonoMs: () => performance.now(),
    })
    const controller = new AbortController()
    controller.abort()
    const cancelled = await ptc.run({ budget: { signal: controller.signal, deadlineMonoMs: performance.now() + 1000 } })
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.error.code).toBe('cancelled')
    const expired = await ptc.run({ budget: testBudget(-1) })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.error.code).toBe('timeout')
    expect(fixture.authority.state.calls).toHaveLength(0)
  })
})

describe('Node process host lifecycle', () => {
  it('passes input once, bounds later chunks and handles a shell command without explicit argv', async () => {
    const host = createNodeProcessHost({ maxOutputBytes: 8 })
    expect(host.sessions.get('missing')).toBeUndefined()
    const echo = await host.shell.run({ command: 'echo hello' })
    expect(echo.stdout.trim()).toBe('hello')
    const result = await host.shell.execute({
      argv: [process.execPath, '-e', 'process.stdin.on("data", x => process.stdout.write(x)).on("end", () => setTimeout(() => process.stdout.write("later"), 30))'],
      input: '123456789', timeoutMs: 5000,
    })
    expect(result).toMatchObject({ exitCode: 0, stdout: '12345678' })
  })

  it('preserves direct command arguments, bounds both output streams and reports missing commands', async () => {
    const session = {}
    const host = createNodeProcessHost({ maxOutputBytes: 4, sessions: new Map([['live', session]]) })
    expect(host.sessions.get('live')).toBe(session)
    expect(host.sandboxPolicy.resolve().workspaceRoot).toBe(process.cwd())
    const outcome = await host.shell.run({
      command: process.execPath,
      args: ['-e', 'process.stdout.write(process.argv[1]);process.stderr.write("error")', 'a b c'],
    })
    expect(outcome).toMatchObject({ exitCode: 0, stdout: 'a b ', stderr: 'erro' })
    expect(() => host.subprocess.spawn({})).toThrow(/argv or command/)
    const absent = host.subprocess.spawn({ argv: [join(process.cwd(), 'nonexistent-execution-test-command')] })
    expect((await absent.done).exitCode).toBeNull()
  })

  it('distinguishes deadline, cancellation and a pre-cancelled terminal', async () => {
    const host = createNodeProcessHost()
    const argv = [process.execPath, '-e', 'setTimeout(() => {}, 30000)']
    const early = host.subprocess.spawnTerminal({ argv, signal: AbortSignal.abort() })
    early.write!('discard')
    early.kill()
    expect(early.pid).toBeUndefined()
    expect(await early.done).toMatchObject({ cancelled: true, exitCode: null })
    const controller = new AbortController()
    const child = host.subprocess.spawn({ argv, signal: controller.signal })
    controller.abort()
    expect(await child.done).toMatchObject({ cancelled: true })
    const late = await host.shell.execute({ argv, timeoutMs: 80 })
    expect(late.timedOut).toBe(true)
    expect(late.cancelled).toBeUndefined()
  })

  it('delivers terminal input and collects stdout and stderr until exit', async () => {
    const host = createNodeProcessHost()
    const terminal = host.subprocess.spawnTerminal({
      argv: [process.execPath, '-e', 'process.stdin.once("data", data => { process.stdout.write(data); process.stderr.write("done"); process.stdin.destroy() })'],
      id: 'test', timeoutMs: 5000,
    })
    terminal.write!('value')
    expect(await terminal.done).toMatchObject({ exitCode: 0, stdout: 'value', stderr: 'done' })
    expect(terminal.output!()).toBe('valuedone')
    const streams = terminal.collected as Record<string, { readFrom(): { text: string } }>
    expect(streams.stdout!.readFrom().text).toBe('value')
    expect(streams.stderr!.readFrom().text).toBe('done')
  })
})
