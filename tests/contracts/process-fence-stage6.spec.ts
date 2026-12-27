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
