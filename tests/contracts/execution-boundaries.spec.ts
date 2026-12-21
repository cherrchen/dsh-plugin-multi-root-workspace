import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createEnhancedSandboxProvider, type SandboxPolicy } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  activeOperationFrame, authorizeWritePath, createEnforcement, createProcessFence, installProcessFence, isConfinedArgv, wrapMethod, type ProcessSpec,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  assertStableRoot, assertTrustedParentChain, freshTargetPath, isUnder, overlaps, profileContains, profileOverlaps,
} from '../../packages/execution/src/internal/path.ts'
import { classifyFsError } from '../../packages/execution/src/internal/errors.ts'
import { frameCount, framePermitsProfile, hasActiveFrame, rememberProfile } from '../../packages/execution/src/internal/frame.ts'
import {
  asId, createFixtureEnforcement, createTestAuthority, directScope, recordingSandbox, testBudget, testInvocation,
} from '../support/execution-fixtures.ts'

const full = { mode: 'danger-full-access', workspaceRoot: '/primary' } as const
const workspace = { mode: 'workspace-write', workspaceRoot: '/primary' } as const
const env = { DSH_SESSION_ID: 'session', DSH_PTY_SESSION_ID: 'session' }
const bwrap = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc']
const sandboxFor = (prefix: string[]) => createEnhancedSandboxProvider({
  base: argv => ({ argv: [...prefix, '--', ...argv] }),
})

function setup(policy: SandboxPolicy = full) {
  const authority = createTestAuthority()
  const scope = directScope({ primary: '/primary', deniedRoots: ['/protected'], platform: 'linux' })
  const fixture = createFixtureEnforcement(authority, scope)
  const session = { sessionId: 'session' }
  const options = {
    enforcement: fixture.enforcement, sandbox: recordingSandbox([...bwrap, '--']),
    resolveSession: () => session, resolvePolicy: () => policy,
    resolveInvocation: () => ok(testInvocation({ kind: 'exec' })),
  }
  return { ...fixture, options, authority, fence: createProcessFence(options) }
}

describe('execution profiles and operation boundaries', () => {
  it('subtracts Full denies and clamps unavailable authority using a read-only probe', async () => {
    const probes: SandboxPolicy[] = []
    const sandbox = createEnhancedSandboxProvider({ base(argv, policy) {
      probes.push(policy)
      return { argv: [...bwrap, '--', ...argv] }
    } })
    expect(await sandbox.restrictedArgvPrefix(full, [])).toEqual(['--'])
    expect(probes).toHaveLength(0)
    expect(await sandbox.restrictedArgvPrefix(full, ['/locked'])).toContain('/locked')
    const clamped = await sandbox.clampedArgvPrefix(full, [], '/primary')
    expect(clamped.slice(-4)).toEqual(['--bind', '/primary', '/primary', '--'])
    expect(probes.map(p => p.mode)).toEqual(['read-only', 'read-only'])
    const landlock = sandboxFor(['landlock', '--ro', '/', '--rw', '/dev/null'])
    expect(await landlock.restrictedExecution(full, ['/locked'])).toMatchObject({
      enforcement: 'full', argv: expect.arrayContaining(['bwrap', '/locked']),
      denialSignatures: ['read-only file system'],
    })
    const windows = sandboxFor(['node', 'runner', '--workspace', 'C:\\ws', '--temp', 'C:\\tmp', '--mode', 'read-only'])
    expect(await windows.restrictedArgvPrefix(full, ['C:\\home'], undefined, 'C:\\home'))
      .toEqual(expect.arrayContaining(['--protected-home', 'C:\\home', '--deny-root', 'danger-full-access']))
  })

  it('refuses malformed confinement on both Full and clamped paths', async () => {
    const bad = sandboxFor(['unknown'])
    await expect(bad.clampedArgvPrefix(full, [])).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    await expect(bad.restrictedArgvPrefix(full, ['/locked'])).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    const { enforcement, scope, setScope } = setup()
    setScope({ ...scope(), authority: 'unavailable' })
    const result = await enforcement.withOperation(testInvocation(), testBudget(), async () => {
      const confined = await sandboxFor(bwrap).confine(['true'], workspace)
      expect(confined.argv).toContain('/primary')
      return ok(await bad.confine(['true'], workspace))
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'SANDBOX_UNAVAILABLE' } })
  })

  it('rejects profile reuse outside a frame and bounds retained profiles', async () => {
    const { enforcement, fence } = setup()
    const argv = [...bwrap, '--', 'true']
    expect(() => fence.spawnWithFence(() => null, { argv })).toThrow(/live operation/)
    const size = frameCount()
    const result = await enforcement.withOperation(testInvocation(), testBudget(), async () => {
      expect(hasActiveFrame()).toBe(true)
      expect(frameCount()).toBe(size + 1)
      expect(() => fence.spawnWithFence(() => null, { argv })).toThrow(/minted/)
      for (let i = 0; i < 128; i++) rememberProfile(argv, false)
      expect(() => rememberProfile(argv, false)).toThrow(/too many/)
      expect(fence.spawnWithFence(spec => spec.argv, { argv })).toEqual(argv)
      return ok(true)
    })
    expect(result).toEqual(ok(true))
    expect(framePermitsProfile(argv)).toBe(false)
    expect(frameCount()).toBe(size)
  })

  it('wraps and restores public entries, checking Full prefixes on synchronous spawns', async () => {
    const { options, setScope, scope } = setup()
    const subprocess = {
      spawn: (spec: ProcessSpec) => spec.argv,
      spawnTerminal: async (spec: ProcessSpec) => ({ terminalId: 't', argv: spec.argv }),
    }
    const shell = {
      start: () => 'started',
      async execute(spec: ProcessSpec) {
        expect(shell.start()).toBe('started')
        return subprocess.spawn(spec)
      },
    }
    const ptcRuntime = { async run() { return 1 } }
    const originals = [shell.execute, shell.start, subprocess.spawn, subprocess.spawnTerminal, ptcRuntime.run]
    const { restore, fence } = installProcessFence({ shell, subprocess, ptcRuntime }, options)
    try {
      expect(() => shell.start()).toThrow(/live operation/)
      expect(await shell.execute({ argv: ['ok'], budget: testBudget() })).toEqual([...bwrap, '--', 'ok'])
      await expect(shell.execute({ argv: ['bad', '--ro-bind'] })).rejects.toMatchObject({ code: 'stale-authorization' })
      expect(await shell.execute({ argv: [...bwrap, '--', 'ok'] })).toEqual([...bwrap, '--', 'ok'])
      setScope({ ...scope(), authority: 'unavailable' })
      expect((await subprocess.spawnTerminal({ env, argv: [...bwrap, '--', 'terminal'] })).argv)
        .toEqual([...bwrap, '--', 'terminal'])
      expect(options.sandbox.calls.clamped[0]?.clampRoot).toBe('/primary')
      expect(fence.pty.list()).toHaveLength(1)
      fence.pty.close('t')
      expect(fence.pty.list()).toHaveLength(0)
      await expect(ptcRuntime.run()).rejects.toMatchObject({ code: 'invalid-composition' })
      expect(fence.ptc.list()).toEqual([])
      expect(fence.ptc.binding({})).toBeUndefined()
      expect(await fence.ptc.release({})).toMatchObject({ ok: false, error: { code: 'ptc-owner-mismatch' } })
    } finally { restore() }
    expect([shell.execute, shell.start, subprocess.spawn, subprocess.spawnTerminal, ptcRuntime.run]).toEqual(originals)
  })

  it('preserves the first live terminal on ID collisions and refuses writes after close', async () => {
    const { fence } = setup(workspace)
    const spec = { env, argv: ['ok'], sandboxPolicy: workspace }
    const start = () => fence.spawnTerminalWithFence(() => ({ terminalId: 'same' }), spec)
    const first = await start()
    await expect(start()).rejects.toMatchObject({ code: 'pty-reused' })
    expect(fence.pty.idFor(first)).toBe('same')
    expect(fence.pty.list()).toHaveLength(1)
    await fence.pty.close('same')
    await fence.pty.close('same')
    fence.pty.markExited('unknown')
    await expect(fence.pty.send('same', 'data')).rejects.toMatchObject({ code: 'pty-gone' })
    expect(fence.pty.list()).toEqual([])
  })

  it('detaches a completed terminal without deleting a replacement that reused its ID', async () => {
    const { fence } = setup(workspace)
    const spec = { env, argv: ['tool'] }
    const first = Promise.withResolvers<void>()
    const next = Promise.withResolvers<void>()
    const launch = (done: Promise<void>) => fence.spawnTerminalWithFence(() => ({ terminalId: 'task', done }), spec)
    const old = await launch(first.promise)
    fence.pty.markExited('task')
    const current = await launch(next.promise)
    first.resolve()
    await first.promise
    expect(fence.pty.idFor(old)).toBeUndefined()
    expect(fence.pty.idFor(current)).toBe('task')
    expect(fence.pty.list()).toHaveLength(1)
    next.reject(new Error('lost terminal'))
    await expect(next.promise).rejects.toThrow('lost terminal')
    expect(fence.pty.idFor(current)).toBeUndefined()
    expect(fence.pty.list()).toHaveLength(0)
  })

  it('rejects stale terminal markers and failed invocation resolution before spawning', async () => {
    const { options } = setup(workspace)
    const fence = createProcessFence({ ...options, resolveInvocation: () => fail('session-stale', 'no origin') })
    let calls = 0
    const run = () => { calls++ }
    const shell = { async execute() { run() } }
    const restore = fence.wrapShell(shell, 'execute')
    try {
      await expect(shell.execute()).rejects.toMatchObject({ code: 'session-stale' })
      for (const marker of [env, { DSH_PTY_SESSION_ID: 'stale' }, { ...env, DSH_PTY_SESSION_ID: 'other' }]) {
        await expect(fence.spawnTerminalWithFence(run, { env: marker, argv: ['tool'] })).rejects.toMatchObject({ code: 'session-stale' })
      }
      expect(calls).toBe(0)
    } finally { restore() }
  })

  it('rolls back a partial PTC installation and forwards release for unbound owners', async () => {
    const { options } = setup()
    const released: object[] = []
    const runtime = {
      async run() {},
      async release(owner: object) { released.push(owner) },
    }
    const original = runtime.run
    const fence = createProcessFence({ ...options, ptcHost: { runtime, ...runtime, supportsPrivateOwnerIsolation: true } })
    const restore = fence.wrapPtcRuntime(runtime, 'run')
    const foreign = {}
    try {
      await runtime.release(foreign)
      expect(released).toEqual([foreign])
    } finally { restore() }
    Object.defineProperty(runtime, 'release', { configurable: false, writable: false })
    expect(() => fence.wrapPtcRuntime(runtime, 'run')).toThrow(TypeError)
    expect(runtime.run).toBe(original)
  })

  it('restores inherited shell methods and propagates process failures without replay', async () => {
    const { fence } = setup(workspace)
    class Shell {
      async execute(code?: string) { throw Object.assign(new Error('failed'), code ? { code } : {}) }
    }
    const shell = new Shell()
    const restore = fence.wrapShell(shell as unknown as Record<string, unknown>, 'execute')
    try {
      await expect(shell.execute()).rejects.toMatchObject({ code: 'process-failed' })
      await expect(shell.execute('ENOENT')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { restore() }
    expect(Object.hasOwn(shell, 'execute')).toBe(false)
    expect(() => wrapMethod({ run: null }, 'run', fn => fn)).toThrow(/missing function/)
    fence.wrapShell({}, 'absent')()
    fence.wrapPtcRuntime({}, 'absent')()
    const runtime = { async run(_spec: object) { return 'unexpected' } }
    const undo = fence.wrapPtcRuntime(runtime, 'run')
    try { await expect(runtime.run({ stateOwner: {} })).rejects.toMatchObject({ code: 'ptc-rebind-required' }) }
    finally { undo() }
    expect(isConfinedArgv(['sandbox-exec', '-p', '(version 1)'])).toBe(true)
    expect(isConfinedArgv(['node', 'program'])).toBe(false)
  })

  it('rejects invalid terminal shapes and contains transport failures', async () => {
    const { fence } = setup(workspace)
    const spec = { env, argv: ['ok'], sandboxPolicy: workspace }
    await expect(fence.spawnTerminalWithFence(() => null, { env, argv: ['--ro-bind'] }))
      .rejects.toMatchObject({ code: 'dialect-unrecognized' })
    await expect(fence.spawnTerminalWithFence(() => { throw new Error('closed') }, spec))
      .rejects.toMatchObject({ code: 'pty-spawn-failed' })
    await expect(fence.spawnTerminalWithFence(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }, spec))
      .rejects.toMatchObject({ code: 'ENOENT' })
    const handle = await fence.spawnTerminalWithFence(() => ({ pid: 12, write() { throw new Error('closed') } }), spec)
    expect(fence.pty.idFor(handle)).toBe('pid:12')
    await expect(fence.pty.send('pid:12', 'data', { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'cancelled' })
    await expect(fence.pty.send('pid:12', 'data')).rejects.toMatchObject({ code: 'pty-send-failed' })
    fence.pty.markExited('pid:12')
    expect(fence.pty.get('pid:12')).toBeUndefined()
    await fence.spawnTerminalWithFence(() => ({ ptyId: 'other' }), spec)
    await expect(fence.pty.send('other', 'data')).rejects.toMatchObject({ code: 'pty-gone' })
  })
})

describe('write boundary decisions', () => {
  it('separates primary, temporary and ambient access when session or authority changes', () => {
    const scope = { ...directScope({ primary: '/primary', platform: 'linux' }), tempRoots: ['/scratch'] }
    const write = (path: string, changes: Partial<typeof scope>) => authorizeWritePath({
      scope: { ...scope, ...changes }, canonicalTarget: path,
    })
    for (const path of ['/primary/file', '/scratch/file']) {
      expect(write(path, {}).ok).toBe(true)
      expect(write(path, { sessionMode: 'read-only' })).toMatchObject({ error: { code: 'read-only-session' } })
    }
    expect(write('/primary/file', { authority: 'unavailable' }).ok).toBe(true)
    expect(write('/scratch/file', { authority: 'unavailable' })).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(write('/outside', { sessionMode: 'danger-full-access' }).ok).toBe(true)
    expect(write('/outside', { authority: 'unavailable', sessionMode: 'danger-full-access' }))
      .toMatchObject({ error: { code: 'authority-unavailable' } })
  })

  it.each([
    ['ENOENT', 'FS_NOT_FOUND'], ['ENOTDIR', 'FS_NOT_FOUND'], ['EPERM', 'FS_PERMISSION_DENIED'],
    ['EACCES', 'FS_PERMISSION_DENIED'], ['EISDIR', 'FS_NOT_REGULAR_FILE'], ['EEXIST', 'FS_IO_ERROR'],
    ['EIO', 'FS_IO_ERROR'], ['ABORT_ERR', 'FS_ABORTED'],
  ])('classifies %s without losing the stable public error code', (code, expected) => {
    const error = classifyFsError('write', 'target', Object.assign(new Error('failure'), { code }))
    expect(error).toMatchObject({ code: expected })
    expect(classifyFsError('write', 'target', error)).toBe(error)
  })
})

describe('root identity and admission failures', () => {
  it('keeps Native Full, grant caps and stale member identity distinct', () => {
    const scope = directScope({
      primary: '/primary', platform: 'linux', roots: [{ id: 'other', path: '/other', access: 'read-write' }],
    })
    const canonicalTarget = '/other/output'
    expect(authorizeWritePath({ scope, canonicalTarget, member: asId('replaced') }))
      .toMatchObject({ error: { code: 'stale-authorization' } })
    expect(authorizeWritePath({ scope: { ...scope, writableRoots: [] }, canonicalTarget }))
      .toMatchObject({ error: { code: 'tool-access-capped' } })
    const readOnly = directScope({
      primary: '/primary', platform: 'linux', mode: 'native', sessionMode: 'danger-full-access',
      roots: [{ id: 'other', path: '/other', access: 'read-only' }], deniedRoots: [],
    })
    expect(authorizeWritePath({ scope: readOnly, canonicalTarget }))
      .toMatchObject({ error: { code: 'native-contract-unsupported' } })
    expect(authorizeWritePath({ scope: { ...readOnly, mode: 'enhanced' }, canonicalTarget }))
      .toMatchObject({ error: { code: 'read-only-root' } })
  })

  it('never opens a frame for a failed admission, foreign call or scope exception', async () => {
    const failed = createTestAuthority({ admitOverride() { throw new Error('disconnected') } })
    const foreign = createTestAuthority({
      admitOverride: (invocation, budget) => createTestAuthority().authority.admit({ ...invocation, call: asId('old') }, budget),
    })
    let executions = 0
    for (const [fixture, expected] of [
      [failed, 'authority-unavailable'], [foreign, 'stale-authorization'], [createTestAuthority(), 'stale-authorization'],
    ] as const) {
      const enforcement = createEnforcement({
        authority: fixture.authority,
        resolveScope() { throw new Error('scope changed') },
      })
      const result = await enforcement.withOperation(testInvocation(), testBudget(), async () => ok(++executions))
      expect(result).toMatchObject({ error: { code: expected } })
      expect(activeOperationFrame()).toBeUndefined()
    }
    expect(executions).toBe(0)
  })

  it('compares Windows component boundaries and rejects empty and NUL paths before lookup', async () => {
    expect(profileContains('C:/Root/child', 'c:\\root\\')).toBe(true)
    expect(profileOverlaps('C:/root2', 'C:/root')).toBe(false)
    expect(overlaps('/root/child', '/root', 'linux')).toBe(true)
    expect(isUnder('/root2', '/root', 'linux')).toBe(false)
    for (const path of [' ', 'a\0b']) await expect(freshTargetPath(path)).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('distinguishes missing, unusable and replaced root components', () => {
    const root = realpathSync.native(process.cwd())
    const file = join(root, 'package.json')
    expect(() => assertStableRoot(root)).not.toThrow()
    expect(() => assertStableRoot(file)).toThrow(/removed or redirected/)
    expect(() => assertStableRoot(join(root, 'no-such-execution-root'))).toThrow(/no longer available/)
    expect(() => assertTrustedParentChain(root, join(file, 'child'))).toThrow(/non-directory/)
  })
})
