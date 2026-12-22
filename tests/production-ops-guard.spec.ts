/**
 * Focused production wiring: the root OPS guard/dispatch path delegates its
 * enablement, WW/RO deny-boundary decision, entered-call protection, close
 * refusal and risk disclosure to the shared package OpsFeature.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SandboxInternals } from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import {
  describeOpsRisk,
  OPS_RISK_DELAYED_CAPABILITIES,
} from '@dsh-plugin-multi-root-workspace/features/ops'
import { opsCompatibilityRelease } from '../src/compat/ops-settings.ts'
import { readInstalledVersion } from '../src/compat/dsh-version.ts'
import { MultiRootOpsCompatibility } from '../src/ops-compatibility.ts'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import * as ProcessFence from '../src/process-fence.ts'
import { getSharedOpsFeature } from '../src/production/ops-feature.ts'
import { mountCompat } from './support/compat.ts'
import { installOpsSetting } from './support/ops-settings.ts'
import { mountProviderGate } from './support/providers.ts'
import { executeTool, installToolExecutor } from './support/tool-executor.ts'
import { createTestSession, SessionStore as Sessions } from './support/session.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const modernOps = opsCompatibilityRelease(readInstalledVersion('@deepseek-ai/dsh'))

let fixture: FixtureWorkspace
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-ops-guard')
})

afterEach(async () => {
  while (fibers.length > 0) await fibers.pop()?.dispose()
  fixture.dispose()
})

interface World {
  readonly ctx: Context
  readonly bodies: string[]
  readonly agent: Agent
  readonly setOpsEnabled: (value: boolean) => void
}

const member = (path: string, access: 'inherit' | 'read-only' | 'read-write') => ({
  id: 'root-0', path, recordedPath: canonicalPath(path), access,
})

function opsTool(ctx: Context, bodies: string[], name: string, run?: () => Promise<void>): void {
  ctx.tools.register({
    name,
    description: `production ops tool ${name}`,
    parameters: { type: 'object', properties: { run_in_background: { type: 'boolean' } } },
    output: {
      schema: { type: 'object', properties: { status: { type: 'string' } } },
      render: () => name,
    },
    execute: async () => {
      bodies.push(name)
      await run?.()
      return { status: 'ok' }
    },
  } as never)
}

async function mountWorld(options: { mode?: SandboxPolicy['mode'] | 'danger-full-access'; enabled?: boolean } = {}): Promise<World> {
  const mode = options.mode ?? 'workspace-write'
  const enabled = options.enabled ?? true
  const bodies: string[] = []
  const ctx = new Context()
  fibers.push(
    await ctx.plugin(MultiRootScopeService, {}),
    await ctx.plugin(SessionProjectionRegistry),
    await ctx.plugin(Sessions),
    await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: fixture.workspace }),
  )
  await mountCompat(ctx)
  const setOpsEnabled = installOpsSetting(ctx, enabled)
  fibers.push(await ctx.plugin(MultiRootOpsCompatibility, { enabled }))
  fibers.push(await ctx.plugin(MultiRootSandboxProvider, {}))
  const provider = ctx.sandbox as MultiRootSandboxProvider
  provider.internals = { chain: ['seatbelt'] } as SandboxInternals
  await mountProviderGate(ctx)
  await ctx.plugin({
    name: 'production-ops-surfaces',
    apply(fiber: Context) {
      fiber.provide('subprocess', {
        spawn: (_spec: SubprocessSpawnSpec) => ({ pid: 1 }),
        spawnTerminal: async () => ({ pid: 2 }),
      } as never)
    },
  })
  fibers.push(await ctx.plugin(ProcessFence))
  fibers.push(await ctx.plugin(SystemPrompt, {}), await ctx.plugin(Tools, {}))
  await installToolExecutor(ctx)
  const agent = {
    id: 'production-ops-agent',
    session: createTestSession(ctx, SessionId('production-ops-session'), { meta: { cwd: fixture.workspace } }),
  } as unknown as Agent
  return { ctx, bodies, agent, setOpsEnabled }
}

function call(world: World, name: string, args: unknown = {}) {
  return executeTool(world.ctx, {
    callId: `call-${name}-${world.bodies.length}`,
    name,
    args,
    agent: world.agent,
    signal: new AbortController().signal,
  })
}

const isError = (result: unknown): boolean => (result as { isError?: boolean }).isError === true
const resultText = (result: unknown): string => JSON.stringify(result)

describe.skipIf(!modernOps)('production root OPS guard through the shared package OpsFeature', () => {
  it('denies a WW call with a deny boundary before the OPS body runs', async () => {
    const world = await mountWorld({ mode: 'workspace-write' })
    world.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside, 'read-only')])
    opsTool(world.ctx, world.bodies, 'ops_write_file')

    const result = await call(world, 'ops_write_file', { path: 'x.txt' })
    expect(isError(result)).toBe(true)
    expect(resultText(result)).toContain('is refused in workspace-write')
    expect(world.bodies).toEqual([])
    expect(getSharedOpsFeature(world.ctx).feature.activeCallCount()).toBe(0)
  })

  it('enters the package call, keeps it alive through disable, completes it, and rejects new calls after close', async () => {
    const world = await mountWorld({ mode: 'workspace-write', enabled: true })
    world.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside, 'read-write')])
    const feature = getSharedOpsFeature(world.ctx).feature
    let release!: () => void
    let entered!: () => void
    const enteredPromise = new Promise<void>(resolve => { entered = resolve })
    const bodyGate = new Promise<void>(resolve => { release = resolve })
    opsTool(world.ctx, world.bodies, 'ops_write_file', () => {
      entered()
      return bodyGate
    })
    opsTool(world.ctx, world.bodies, 'ops_read_files')

    const first = call(world, 'ops_write_file', { path: 'x.txt' })
    await enteredPromise
    expect(world.bodies).toEqual(['ops_write_file'])
    expect(feature.activeCallCount()).toBe(1)

    world.setOpsEnabled(false)
    expect(feature.isEnabled()).toBe(false)
    expect(feature.captureToken()).toBeUndefined()
    expect(feature.activeCallCount()).toBe(1)

    const second = await call(world, 'ops_read_files', { files: [] })
    expect(isError(second)).toBe(false)
    expect(world.bodies).toEqual(['ops_write_file', 'ops_read_files'])
    expect(feature.activeCallCount()).toBe(1)

    release()
    const settled = await first
    expect(isError(settled)).toBe(false)
    expect(feature.activeCallCount()).toBe(0)

    world.setOpsEnabled(true)
    expect(feature.isEnabled()).toBe(true)
    feature.close()
    expect(feature.status().closed).toBe(true)

    opsTool(world.ctx, world.bodies, 'ops_stat')
    const closed = await call(world, 'ops_stat')
    expect(isError(closed)).toBe(true)
    expect(resultText(closed)).toContain('closed')
    expect(world.bodies).toEqual(['ops_write_file', 'ops_read_files'])
  })

  it('delegates risk disclosure and off/on/off settings to the package feature', async () => {
    const world = await mountWorld({ mode: 'workspace-write', enabled: false })
    const feature = getSharedOpsFeature(world.ctx).feature
    const service = world.ctx.multiRootOpsCompatibility

    expect(service.enabled).toBe(false)
    expect(service.token).toBeUndefined()
    expect(feature.status().enabled).toBe(false)
    const risk = service.describeRisk()
    expect(risk).toEqual(describeOpsRisk())
    expect(risk.experimental).toBe(true)
    expect(risk.defaultEnabled).toBe(false)
    expect(risk.delayedCapabilities).toBe(OPS_RISK_DELAYED_CAPABILITIES)
    const independence = service.describeNativeIndependence()
    expect(independence).toMatchObject({
      replacesNativeFence: false,
      installsFence: false,
      disableAffectsNativeFences: false,
    })
    expect(independence.nativeFenceNote).toContain('fs/shell/PTC/PTY')
    expect(service.status().settingsField.published).toBe(true)

    world.setOpsEnabled(true)
    expect(service.enabled).toBe(true)
    expect(service.token).toBeInstanceOf(Object)
    expect(service.status().settingsField.published).toBe(true)
    expect(service.describeRisk()).toEqual(risk)

    world.setOpsEnabled(false)
    expect(service.enabled).toBe(false)
    expect(service.token).toBeUndefined()
    expect(service.status().settingsField.published).toBe(true)
    expect(service.describeNativeIndependence()).toEqual(independence)
  })

  it('leaves the default-off OPS adaptation absent while the native authorization conclusion is unchanged', async () => {
    const world = await mountWorld({ mode: 'workspace-write', enabled: false })
    world.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [member(fixture.outside, 'read-only')])
    opsTool(world.ctx, world.bodies, 'ops_write_file')
    const feature = getSharedOpsFeature(world.ctx).feature
    expect(feature.status().enabled).toBe(false)
    expect(world.ctx.multiRootOpsCompatibility.describeNativeIndependence().disableAffectsNativeFences).toBe(false)
    const policy = world.ctx.sandboxPolicy.resolve({ session: world.agent.session })
    expect(world.ctx.multiRootScope.resolve(policy).deniedRoots).toContain(canonicalPath(fixture.outside))

    const result = await call(world, 'ops_write_file', { path: 'x.txt' })
    expect(isError(result)).toBe(false)
    expect(world.bodies).toEqual(['ops_write_file'])
    expect(feature.activeCallCount()).toBe(0)
  })
})
