import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxInternals } from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { type Session, SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { AGENT_PTY_MARKER } from '../src/compat/pty-marker.ts'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { mountProviderGate } from './support/providers.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import type { FixtureWorkspace } from './support/temp-workspace.ts'
import { detachedSession } from './support/session.ts'

const packageFence = vi.hoisted(() => ({ calls: [] as unknown[] }))

vi.mock('@dsh-plugin-multi-root-workspace/execution/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dsh-plugin-multi-root-workspace/execution/runtime')>()
  return {
    ...actual,
    createProcessFence: (options: Parameters<typeof actual.createProcessFence>[0]) => {
      packageFence.calls.push(options)
      return actual.createProcessFence(options)
    },
  }
})

const ProcessFence = await import('../src/process-fence.ts')

let fixture: FixtureWorkspace
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  packageFence.calls.length = 0
  fixture = createFixtureWorkspace('production-process-fence')
})

afterEach(async () => {
  while (fibers.length > 0) await fibers.pop()?.dispose()
  fixture.dispose()
})

const member = (path: string) => ({
  id: 'root-0', path, recordedPath: canonicalPath(path), access: 'read-only' as const,
})

const liveSession = (id: string): Session =>
  detachedSession(SessionId(id), undefined, {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 0,
    isSeeded: false,
    cwd: fixture.workspace,
  })

async function mountStack(
  mode: SandboxPolicy['mode'] | 'danger-full-access' = 'danger-full-access',
  ptcRuntime?: { run(spec: unknown): Promise<unknown>; release?(owner: unknown): Promise<unknown> },
) {
  const ctx = new Context()
  fibers.push(await ctx.plugin(SessionProjectionRegistry))
  fibers.push(await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: fixture.workspace }))
  fibers.push(await ctx.plugin(MultiRootScopeService, {}))
  await mountCompat(ctx)
  fibers.push(await ctx.plugin(MultiRootSandboxProvider, {}))
  ;(ctx.sandbox as MultiRootSandboxProvider).internals = { chain: ['seatbelt'] } satisfies SandboxInternals
  await mountProviderGate(ctx)
  const spawned: SubprocessTerminalSpawnSpec[] = []
  const session = liveSession('production-pty-session')
  await ctx.plugin({
    name: 'production-process-surfaces',
    apply(fiber: Context) {
      fiber.provide('subprocess', {
        spawn: () => ({ pid: 1 }),
        spawnTerminal: async (spec: SubprocessTerminalSpawnSpec) => {
          spawned.push(spec)
          return { pid: 2, id: `pty-${spawned.length}` }
        },
      } as never)
      fiber.provide('shell', {
        execute: async () => ctx.subprocess.spawn({ argv: ['bash', '-c', 'true'], cwd: fixture.workspace } as never),
      } as never)
      fiber.provide('sessions', { get: (id: string) => (id === session.id ? session : undefined) } as never)
      if (ptcRuntime !== undefined) fiber.provide('ptcRuntime', ptcRuntime as never)
    },
  })
  fibers.push(await ctx.plugin(ProcessFence))
  return { ctx, spawned, session }
}

describe('production process fence delegation', () => {
  it('creates the accepted package fence on the production path and carries the marker contract', async () => {
    const { ctx } = await mountStack()
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside)])
    await ctx.get('shell')!.execute({ sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: fixture.workspace } } as never)
    expect(packageFence.calls.length).toBeGreaterThan(0)
    for (const call of packageFence.calls) {
      expect(call).toMatchObject({ agentPtyMarker: AGENT_PTY_MARKER, requireAdmission: false })
    }
  })

  it('keeps user terminals untouched and confines agent terminals selected by the marker', async () => {
    const { ctx, spawned, session } = await mountStack()
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside)])

    const userSpec: SubprocessTerminalSpawnSpec = {
      argv: ['/bin/bash', '-l'],
      cwd: fixture.workspace,
      env: { DSH_SESSION_ID: session.id },
      rows: 24,
      cols: 80,
      terminalType: 'dumb',
      graceMs: 500,
    }
    await ctx.subprocess.spawnTerminal(userSpec)
    expect(spawned[0]).toBe(userSpec)

    const agentSpec: SubprocessTerminalSpawnSpec = {
      ...userSpec,
      env: { DSH_SESSION_ID: session.id, DSH_PTY_SESSION_ID: 'agent-pty-1' },
    }
    await ctx.subprocess.spawnTerminal(agentSpec)
    expect(spawned).toHaveLength(2)
    expect(spawned[1]!.argv.join(' ')).toContain('(deny file-write*')
    expect(spawned[1]!.argv.slice(-2)).toEqual(['/bin/bash', '-l'])
  })

  it('fails closed for an agent terminal whose session marker is stale while restrictions exist', async () => {
    const { ctx, spawned } = await mountStack()
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside)])
    await expect(ctx.subprocess.spawnTerminal({
      argv: ['/bin/bash', '-l'],
      cwd: fixture.workspace,
      env: { DSH_SESSION_ID: 'missing-session', DSH_PTY_SESSION_ID: 'stale-marker' },
      rows: 24,
      cols: 80,
      terminalType: 'dumb',
      graceMs: 500,
    })).rejects.toThrow('read-only roots')
    expect(spawned).toEqual([])
  })
  it('routes persistent PTC run and public release through the package owner binding', async () => {
    const runs: unknown[] = []
    const releases: unknown[] = []
    const ptcRuntime = {
      run: async (spec: unknown) => { runs.push(spec); return { ok: true } },
      release: async (owner: unknown) => { releases.push(owner) },
    }
    const { ctx } = await mountStack('danger-full-access', ptcRuntime)
    const externalOwner = { id: 'external-owner' }
    const opening = ctx.ptcRuntime.run({
      stateOwner: externalOwner,
      sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: fixture.workspace },
    } as never)
    const early = ctx.ptcRuntime.release(externalOwner as never)
    await opening
    await expect(early).rejects.toMatchObject({ code: 'ptc-rebind-required' })
    expect(releases).toEqual([])
    expect(runs).toHaveLength(1)
    const first = runs[0]
    if (typeof first !== 'object' || first === null || !('stateOwner' in first)) {
      throw new Error('persistent PTC run did not receive an internal state owner')
    }
    const internalOwner = first.stateOwner
    expect(internalOwner).toBeDefined()
    expect(internalOwner).not.toBe(externalOwner)
    await ctx.ptcRuntime.release(externalOwner as never)
    expect(releases).toEqual([internalOwner])
  })
  it('rejects persistent PTC creation under an approved one-shot escalation', async () => {
    const runs: unknown[] = []
    const ptcRuntime = { run: async (spec: unknown) => { runs.push(spec); return { ok: true } } }
    const { ctx } = await mountStack('workspace-write', ptcRuntime)
    await ctx.multiRootScope.withToolCap('run_code', async () => {
      ctx.multiRootScope.noteApproval(
        { callId: 'call-escalation', reason: 'escalate sandbox to danger-full-access: test' },
        'allowed-once',
        'workspace-write',
      )
      await expect(ctx.ptcRuntime.run({
        stateOwner: { id: 'escalated-owner' },
        sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: fixture.workspace },
      } as never)).rejects.toMatchObject({ code: 'ptc-rebind-required' })
    }, 'call-escalation')
    expect(runs).toEqual([])
  })
})
