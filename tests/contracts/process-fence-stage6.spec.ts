/**
 * CD-A09 at the execution adapter's public methods. The Authority, sandbox,
 * process handles and transport are fixtures. No Host or kernel evidence.
 */
import { describe, expect, it, vi } from 'vitest'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  activeOperationFrame, createProcessFence, installProcessFence,
  type ProcessFenceOptions, type ProcessSpec, type PtcRunSpec,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  asHash, createFixtureEnforcement, createTestAuthority, directScope, recordingSandbox, testInvocation, testOrigin,
} from '../support/execution-fixtures.ts'

function fixture() {
  const origin = testOrigin()
  const authority = createTestAuthority({ denyCode: 'authority-changed' })
  const { enforcement } = createFixtureEnforcement(authority, directScope({
    primary: '/primary', platform: 'linux', sessionMode: 'danger-full-access', deniedRoots: ['/protected'],
  }))
  const sandbox = recordingSandbox(['bwrap', '--ro-bind', '/protected', '/protected', '--'])
  const options: ProcessFenceOptions = {
    enforcement,
    sandbox,
    resolvePolicy: () => ({ mode: 'danger-full-access', workspaceRoot: '/primary' }),
    resolveInvocation: ({ kind, entry }) => ok(testInvocation({ origin, kind, tool: entry })),
  }
  return { origin, state: authority.state, options, sandbox }
}

describe('CD-A09 process continuations and new admissions', () => {
  it('rolls back all earlier layers when the last subprocess method cannot be installed', () => {
    const { options } = fixture()
    const execute = vi.fn()
    const spawn = vi.fn()
    const spawnTerminal = vi.fn()
    const host = { shell: { execute }, subprocess: { spawn, spawnTerminal } }
    Object.defineProperty(host.subprocess, 'spawnTerminal', { configurable: false, writable: false })
    expect(() => installProcessFence(host, options)).toThrow()
    expect(host.shell.execute).toBe(execute)
    expect(host.subprocess.spawn).toBe(spawn)
    expect(host.subprocess.spawnTerminal).toBe(spawnTerminal)
  })

  it('reports failed deletion on a sealed service but still restores the remaining methods', () => {
    const original = vi.fn()
    const execute = vi.fn()
    const shell = { execute }
    const subprocess = Object.create({ spawn: original })
    const installed = installProcessFence({ subprocess, shell }, fixture().options)
    Object.seal(subprocess)
    expect(installed.restore).toThrow(/restoration failed/)
    expect(shell.execute).toBe(execute)
    expect(() => subprocess.spawn({})).toThrow(/retired/)
  })

  it('passes a user terminal through surviving layers without reviving a retired reference', async () => {
    const handle = {}
    const spawnTerminal = vi.fn(async (_spec: ProcessSpec) => handle)
    const subprocess = { spawn: vi.fn(), spawnTerminal }
    const inner = installProcessFence({ subprocess }, fixture().options)
    const retired = subprocess.spawnTerminal
    const outer = installProcessFence({ subprocess }, fixture().options)
    inner.restore()
    try {
      expect(() => retired({})).toThrow(/retired/)
      const spec = { argv: ['user'] }
      expect(await subprocess.spawnTerminal(spec)).toBe(handle)
      expect(spawnTerminal).toHaveBeenCalledExactlyOnceWith(spec)
    } finally { outer.restore() }
    expect(subprocess.spawnTerminal).toBe(spawnTerminal)
  })

  it('does not restore over a replacement or revive a retired process fence', () => {
    const { options } = fixture()
    const original = vi.fn()
    const subprocess = { spawn: original }
    const fence = createProcessFence(options)
    const inner = fence.wrapSubprocess(subprocess)
    const stale = subprocess.spawn
    const outer = fence.wrapSubprocess(subprocess)
    inner()
    outer()
    expect(subprocess.spawn).toBe(original)
    expect(() => stale({})).toThrow(/retired/)
    const close = fence.wrapSubprocess(subprocess)
    const replacement = vi.fn()
    subprocess.spawn = replacement
    close()
    close()
    expect(subprocess.spawn).toBe(replacement)
    expect(original).not.toHaveBeenCalled()
  })

  it.each(['cancelled', 'session-stale'])('stops an Agent PTY before spawn after asynchronous confinement becomes %s', async code => {
    const { options, origin, sandbox } = fixture()
    const controller = new AbortController()
    let session = { id: origin.session }
    const env = { DSH_SESSION_ID: session.id, DSH_PTY_SESSION_ID: session.id }
    const launch = vi.fn(() => ({ id: 'unexpected' }))
    const fence = createProcessFence({
      ...options, resolveSession: () => session,
      sandbox: {
        ...sandbox,
        async restrictedArgvPrefix(...args) {
          if (code === 'cancelled') controller.abort()
          else session = { id: origin.session }
          return sandbox.restrictedArgvPrefix(...args)
        },
      },
    })
    await expect(fence.spawnTerminalWithFence(launch, { argv: ['agent'], env, signal: controller.signal }))
      .rejects.toMatchObject({ code })
    expect(launch).not.toHaveBeenCalled()
    expect(fence.pty.list()).toEqual([])
  })

  it('does not start a shell whose budget expired while waiting for the Full restriction', async () => {
    const { options, sandbox } = fixture()
    const launch = vi.fn()
    const shell = { async execute(_spec: ProcessSpec) { launch() } }
    let now = performance.now()
    const { restore } = installProcessFence({ shell }, {
      ...options, nowMonoMs: () => now,
      sandbox: { ...sandbox, async restrictedArgvPrefix(...args) {
        now += 60_000
        return sandbox.restrictedArgvPrefix(...args)
      } },
    })
    try {
      await expect(shell.execute({ argv: ['late'] })).rejects.toMatchObject({ code: 'timeout' })
      expect(launch).not.toHaveBeenCalled()
    } finally { restore() }
  })

  it('finishes the admitted launch across revocation but denies an independent call after the job settles', async () => {
    const { state, options, sandbox } = fixture()
    const preparing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const exit = Promise.withResolvers<void>()
    const job = { done: exit.promise, kill: vi.fn() }
    const launches: Array<{ call: string | undefined; argv: readonly string[] | undefined }> = []
    const subprocess = {
      spawn(spec: ProcessSpec) {
        launches.push({ call: activeOperationFrame()?.invocation.call, argv: spec.argv })
        return job
      },
    }
    const shell = {
      start: (spec: ProcessSpec) => subprocess.spawn(spec),
      async execute(spec: ProcessSpec) { return this.start(spec) },
    }
    const { restore } = installProcessFence({ shell, subprocess }, {
      ...options,
      sandbox: {
        ...sandbox,
        async restrictedArgvPrefix(...args) {
          preparing.resolve()
          await resume.promise
          return sandbox.restrictedArgvPrefix(...args)
        },
      },
    })
    try {
      const original = shell.execute({ argv: ['first'] })
      await preparing.promise
      expect(state.calls).toHaveLength(1)
      expect(launches).toEqual([])
      state.revoked = true
      resume.resolve()
      const handle = await original
      expect(handle).toBe(job)
      expect(launches).toEqual([{
        call: state.calls[0]!.call, argv: ['bwrap', '--ro-bind', '/protected', '/protected', '--', 'first'],
      }])
      const later = handle.done.then(() => shell.execute({ argv: ['next'] }))
      exit.resolve()
      await expect(later).rejects.toMatchObject({ code: 'authority-changed' })
      expect(state.calls).toHaveLength(2)
      expect(state.calls[1]!.call).not.toBe(state.calls[0]!.call)
      expect(() => shell.start({ argv: ['next'] })).toThrow(/live operation admission/)
      expect(launches).toHaveLength(1)
      expect(job.kill).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      exit.resolve()
      restore()
    }
  })

  it('keeps input on the live terminal but never transfers it to a replacement Session with the same ID', async () => {
    const { state, options, origin } = fixture()
    let session = { id: origin.session }
    const env = { DSH_SESSION_ID: session.id, DSH_PTY_SESSION_ID: session.id }
    const completed = Promise.withResolvers<void>()
    const terminal = { id: 'terminal', done: completed.promise }
    const launch = vi.fn(() => terminal)
    const send = vi.fn(() => 1)
    const close = vi.fn()
    const fence = createProcessFence({
      ...options, resolveSession: id => id === session.id ? session : undefined, ptyTransport: { send, close },
    })
    const open = () => fence.spawnTerminalWithFence(launch, { env, argv: ['agent'] })
    const input = () => fence.pty.send(terminal.id, 'ab', { sessionId: session.id })
    try {
      expect(await open()).toBe(terminal)
      state.revoked = true
      await expect(open()).rejects.toMatchObject({ code: 'authority-changed' })
      expect(launch).toHaveBeenCalledTimes(1)
      expect(await input()).toBe(1) // Preserve a short write without replaying input.
      expect(send).toHaveBeenCalledWith(terminal, 'ab', {})
      expect(fence.pty.get(terminal.id)?.admission.call).toBe(state.calls[0]!.call)
      session = { id: origin.session }
      await expect(input()).rejects.toMatchObject({ code: 'pty-gone' })
      expect(fence.pty.list()).toEqual([])
      expect(fence.pty.idFor(terminal)).toBeUndefined()
      expect(send).toHaveBeenCalledTimes(1)
      expect(close).not.toHaveBeenCalled()
      const user = { id: 'user' }
      expect(await fence.spawnTerminalWithFence(() => user, { env: { DSH_SESSION_ID: session.id } })).toBe(user)
      expect(fence.pty.idFor(user)).toBeUndefined()
      expect(state.calls).toHaveLength(2)
    } finally {
      completed.resolve()
      await completed.promise
    }
    expect(fence.pty.idFor(terminal)).toBeUndefined()
  })

  it('drops both directions before awaiting close and ignores a late exit for a reused terminal ID', async () => {
    const { options, origin } = fixture()
    const session = { id: origin.session }
    const env = { DSH_SESSION_ID: session.id, DSH_PTY_SESSION_ID: session.id }
    const closing = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const close = vi.fn(() => closing.promise)
    const fence = createProcessFence({
      ...options, resolveSession: () => session, ptyTransport: { send: vi.fn(), close },
    })
    const old = await fence.spawnTerminalWithFence(() => ({ id: 'same', done: done.promise }), { env })
    const closed = fence.pty.close('same')
    expect(fence.pty.idFor(old)).toBeUndefined()
    expect(fence.pty.list()).toEqual([])
    const next = await fence.spawnTerminalWithFence(() => ({ id: 'same' }), { env })
    done.resolve()
    closing.reject(new Error('close uncertain'))
    await expect(closed).rejects.toThrow('close uncertain')
    expect(close).toHaveBeenCalledTimes(1)
    expect(fence.pty.idFor(next)).toBe('same')
    fence.pty.markExited('same')
    expect(fence.pty.idFor(next)).toBeUndefined()
  })
})

function ptcFixture() {
  const { origin, options, state } = fixture()
  const run = vi.fn(async (_spec: PtcRunSpec) => 'completed')
  const release = vi.fn(async (_owner: object) => {})
  const lost = vi.fn((_owner: object) => {})
  const runtime = { run, release }
  let limits = asHash('original')
  const fence = createProcessFence({
    ...options,
    resolvePtcInvocation: ({ tool }) => ok(testInvocation({ origin, limits, kind: 'ptc', tool })),
    ptcHost: { runtime, run, release, stateLost: lost, supportsPrivateOwnerIsolation: true },
  })
  const restore = fence.wrapPtcRuntime(runtime, 'run')
  return { runtime, run, release, lost, state, ptc: fence.ptc, restore, tighten() { limits = asHash('capped') } }
}

describe('persistent PTC owner lifecycle', () => {
  it('retires a pending PTC launch without creating a binding', async () => {
    const { runtime, run, state, ptc, restore } = ptcFixture()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const authority = createTestAuthority()
    state.admitOverride = async (invocation, budget) => {
      entered.resolve()
      await resume.promise
      return authority.authority.admit(invocation, budget)
    }
    const pending = runtime.run({ stateOwner: {} })
    await entered.promise
    restore()
    resume.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'stale-authorization' })
    expect(run).not.toHaveBeenCalled()
    expect(ptc.list()).toEqual([])
  })

  it('drops the admission reservation when cancellation wins before PTC launch', async () => {
    const { runtime, run, state, ptc, restore } = ptcFixture()
    const owner = {}
    const controller = new AbortController()
    const authority = createTestAuthority()
    state.admitOverride = async (invocation, budget) => {
      const result = await authority.authority.admit(invocation, budget)
      controller.abort()
      return result
    }
    try {
      await expect(runtime.run({ stateOwner: owner, signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' })
      expect(run).not.toHaveBeenCalled()
      expect(ptc.binding(owner)).toBeUndefined()
      await runtime.run({ stateOwner: owner })
      expect(run).toHaveBeenCalledTimes(1)
      await runtime.release(owner)
    } finally { restore() }
  })

  it('waits for the original state-lost notification before allowing a new owner binding', async () => {
    const { runtime, release, lost, restore, ptc } = ptcFixture()
    const owner = {}
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    lost.mockImplementationOnce(async () => { entered.resolve(); await resume.promise })
    try {
      await runtime.run({ stateOwner: owner })
      await expect(runtime.release.call({}, owner)).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      const closing = runtime.release(owner)
      await entered.promise
      await expect(runtime.run({ stateOwner: owner })).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      await expect(runtime.release(owner)).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      expect(release).toHaveBeenCalledTimes(1)
      expect(lost).toHaveBeenCalledTimes(1)
      resume.resolve()
      await closing
      expect(ptc.list()).toEqual([])
    } finally {
      resume.resolve()
      restore()
    }
  })

  it('holds the original owner through admission and never releases it under a pending resubmission', async () => {
    const { runtime, run, state, ptc, restore, release, lost } = ptcFixture()
    const owner = {}
    const waiting = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    try {
      await runtime.run({ stateOwner: owner })
      const internal = run.mock.calls[0]![0].stateOwner
      const authority = createTestAuthority()
      state.admitOverride = async (invocation, budget) => {
        waiting.resolve()
        await resume.promise
        return authority.authority.admit(invocation, budget)
      }
      const input = { stateOwner: owner }
      const next = runtime.run(input)
      await waiting.promise
      input.stateOwner = {}
      await expect(runtime.release(owner)).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      expect(release).not.toHaveBeenCalled()
      expect(lost).not.toHaveBeenCalled()
      resume.resolve()
      await expect(next).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      expect(run).toHaveBeenCalledTimes(1)
      expect(ptc.list()).toHaveLength(1)
      await runtime.release(owner)
      expect(release.mock.calls[0]![0]).toBe(internal)
      expect(lost.mock.calls[0]![0]).toBe(owner)
    } finally {
      resume.resolve()
      restore()
    }
  })

  it('separates equal owner objects and requires fresh admission for per-call and retained programs', async () => {
    const { runtime, run, state, ptc, restore, tighten, release, lost } = ptcFixture()
    const a = { id: 'same' }
    const b = { id: 'same' }
    try {
      await runtime.run({ stateOwner: a })
      await runtime.run({ stateOwner: b })
      const first = run.mock.calls[0]![0].stateOwner
      const second = run.mock.calls[1]![0].stateOwner
      expect(first).toBeTypeOf('object')
      expect(second).toBeTypeOf('object')
      expect(first).not.toBe(a)
      expect(second).not.toBe(b)
      expect(second).not.toBe(first)
      tighten()
      await expect(runtime.run({ stateOwner: a })).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      expect(await runtime.run({})).toBe('completed')
      expect(run.mock.calls[2]![0].stateOwner).toBeUndefined()
      expect(ptc.list()).toHaveLength(2)
      state.revoked = true
      await expect(runtime.run({})).rejects.toMatchObject({ code: 'authority-changed' })
      await expect(runtime.run({ stateOwner: b })).rejects.toMatchObject({ code: 'authority-changed' })
      expect(run).toHaveBeenCalledTimes(3)
      expect(new Set(state.calls.map(call => call.call)).size).toBe(6)
      await runtime.release(b)
      expect(release.mock.calls[0]![0]).toBe(second)
      expect(lost.mock.calls[0]![0]).toBe(b)
      expect(ptc.binding(a)?.externalOwner).toBe(a)
      await runtime.release(a)
      expect(release.mock.calls[1]![0]).toBe(first)
      expect(lost.mock.calls[1]![0]).toBe(a)
      expect(ptc.list()).toEqual([])
      expect(state.calls).toHaveLength(6)
    } finally { restore() }
  })

  it('retains the private binding on failed cleanup and notifies the original owner only after successful release', async () => {
    const { runtime, run, release, lost, ptc, restore } = ptcFixture()
    const owner = {}
    const cleanup = Promise.withResolvers<void>()
    release.mockRejectedValueOnce(new Error('release failed')).mockReturnValueOnce(cleanup.promise)
    try {
      await runtime.run({ stateOwner: owner })
      const internal = run.mock.calls[0]![0].stateOwner
      await expect(runtime.release(owner)).rejects.toMatchObject({ code: 'ptc-release-failed' })
      expect(ptc.binding(owner)).toMatchObject({ uncertain: true, pending: 0 })
      await expect(runtime.run({ stateOwner: owner })).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      const pending = runtime.release(owner)
      await expect(runtime.run({ stateOwner: owner })).rejects.toMatchObject({ code: 'ptc-rebind-required' })
      expect(ptc.binding(owner)?.pending).toBe(1)
      expect(run).toHaveBeenCalledTimes(1)
      expect(lost).not.toHaveBeenCalled()
      cleanup.resolve()
      await pending
      expect(release).toHaveBeenCalledTimes(2)
      for (const [released] of release.mock.calls) expect(released).toBe(internal)
      expect(lost).toHaveBeenCalledTimes(1)
      expect(lost.mock.calls[0]![0]).toBe(owner)
      expect(ptc.binding(owner)).toBeUndefined()
      await runtime.run({ stateOwner: owner })
      expect(run.mock.calls[1]![0].stateOwner).not.toBe(internal)
      await runtime.release(owner)
      expect(lost).toHaveBeenCalledTimes(2)
    } finally {
      cleanup.resolve()
      restore()
    }
  })
})
