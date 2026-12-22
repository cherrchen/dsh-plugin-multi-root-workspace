/**
 * Production wiring proofs for the shared per-root-Context package
 * ContextFeature: row contexts, the root instruction row and the runtime
 * composition resolve one instance, share activity/evidence state, survive row
 * teardown, and dispose once with the root Context.
 */

import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createInstructionActivityFeature } from '../src/compat/instruction-activity.ts'
import { MultiRootFileSystem } from '../src/fs.ts'
import * as Instructions from '../src/instructions.ts'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import { getSharedContextFeature } from '../src/production/context-feature.ts'
import { getProductionRuntime } from '../src/production/runtime.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

interface World {
  readonly fixture: FixtureWorkspace
  readonly stack: RegistryStack
  readonly ctx: Context
  readonly session: Session
}

async function mountWorld(): Promise<World> {
  const fixture = createFixtureWorkspace('production-context-sharing')
  cleanup.push(() => fixture.dispose())
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {}, {
    beforeGate: async ctx => {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(Sessions)
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
      await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
      await ctx.plugin(MultiRootSandboxProvider, {})
    },
  })
  cleanup.push(() => stack.dispose())
  stack.ctx.provide('profileContext', {
    name: 'production-context-sharing-test',
    dir: join(fixture.base, 'profile'),
    home: fixture.base,
    installAnchor: join(fixture.base, 'install-anchor/package.json'),
  } as never)
  const session = createTestSession(stack.ctx, SessionId('production-context-sharing-session'), {
    meta: { cwd: fixture.workspace },
  })
  return { fixture, stack, ctx: stack.ctx, session }
}

describe('shared production ContextFeature', () => {
  it('shares one instance and activity state across row contexts, instructions and runtime composition', async () => {
    const world = await mountWorld()
    const runtime = must(await getProductionRuntime(world.ctx))
    const rowA = world.ctx.extend()
    const rowB = world.ctx.extend()
    const featureA = createInstructionActivityFeature(rowA)
    const featureB = createInstructionActivityFeature(rowB)

    expect(featureA).toBe(runtime.composition.context)
    expect(featureB).toBe(runtime.composition.context)
    expect(getSharedContextFeature(rowA).feature).toBe(featureA)
    expect(getSharedContextFeature(rowB).feature).toBe(featureA)

    const instructionsFiber = await world.ctx.plugin(Instructions, {})
    const recordToolCall = vi.spyOn(runtime.composition.context, 'recordToolCall')
    const emit = world.ctx.emit.bind(world.ctx) as unknown as (name: string, session: object, event: unknown) => void
    emit('session/event', world.session, {
      type: 'tool/call', seq: 0, time: 0,
      data: {
        turn: 1, step: 1, callId: 'shared-read', name: 'read',
        arguments: JSON.stringify({ file_path: join(world.fixture.workspace, 'file.ts') }),
      },
    })
    expect(recordToolCall).toHaveBeenCalledTimes(1)

    const sessionId = String(world.session.id)
    const recorded = featureA.recordOpsActivity(
      { id: 'shared-ops-activity', live: true, complete: false },
      { sessionId },
    )
    expect(recorded.ok).toBe(true)
    const status = runtime.composition.context.opsActivityStatus({ sessionId })
    expect(status.incomplete).toBe(true)
    expect(status.warnings.map(warning => warning.activityId)).toContain('shared-ops-activity')
    expect(featureB.opsActivityStatus({ sessionId })).toEqual(status)

    // Row teardown leaves the root-owned feature alive for other consumers.
    await instructionsFiber.dispose()
    expect(runtime.composition.context.opsActivityStatus({ sessionId })).toEqual(status)
    const afterTeardown = featureB.recordOpsActivity(
      { id: 'after-row-teardown', live: true, complete: false },
      { sessionId },
    )
    expect(afterTeardown.ok).toBe(true)

    // Reloading the instruction row over the same live Session keeps the
    // shared activity evidence state.
    await world.ctx.plugin(Instructions, {})
    emit('session/event', world.session, {
      type: 'tool/call', seq: 0, time: 0,
      data: {
        turn: 1, step: 1, callId: 'reloaded-read', name: 'read',
        arguments: JSON.stringify({ file_path: join(world.fixture.workspace, 'reloaded.ts') }),
      },
    })
    expect(recordToolCall).toHaveBeenCalledTimes(2)
    expect(runtime.composition.context.opsActivityStatus({ sessionId }).incomplete).toBe(true)
    expect(runtime.composition.context.opsActivityStatus({ sessionId }).warnings.map(warning => warning.activityId))
      .toEqual(expect.arrayContaining(['shared-ops-activity', 'after-row-teardown']))
  })

  it('disposes the shared ContextFeature once with the root Context', async () => {
    const ctx = new Context()
    const feature = createInstructionActivityFeature(ctx)
    const recorded = feature.recordOpsActivity(
      { id: 'root-owned-activity', live: true, complete: false },
      { sessionId: 'root-owned-session' },
    )
    expect(recorded.ok).toBe(true)
    await ctx.fiber.dispose()
    const afterDispose = feature.recordOpsActivity(
      { id: 'after-root-dispose', live: true, complete: false },
      { sessionId: 'root-owned-session' },
    )
    expect(afterDispose.ok).toBe(false)
    if (!afterDispose.ok) expect(afterDispose.error.code).toBe('cancelled')
  })
})
