/**
 * Production-path proofs that the root instruction row consumes the accepted
 * package ContextFeature for live file activity (ACC-CTX-004) and OPS evidence
 * observation/warnings (ACC-OPS-006).
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { OPS_ACTIVITY_INCOMPLETE_CODE, type OpsActivityWarning } from '../packages/features/src/context.ts'
import { opsCompatibilityRelease } from '../src/compat/ops-settings.ts'
import { readInstalledVersion } from '../src/compat/dsh-version.ts'
import { MultiRootFileSystem } from '../src/fs.ts'
import * as Instructions from '../src/instructions.ts'
import { MultiRootOpsCompatibility } from '../src/ops-compatibility.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { installOpsSetting } from './support/ops-settings.ts'
import { mountProviderGate } from './support/providers.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { executeTool, installToolExecutor } from './support/tool-executor.ts'

const modernOps = opsCompatibilityRelease(readInstalledVersion('@deepseek-ai/dsh'))

const probe = vi.hoisted(() => ({
  features: 0,
  calls: [] as Array<{ readonly method: string; readonly args: readonly unknown[] }>,
  results: [] as Array<{ readonly method: string; readonly result: unknown }>,
}))

vi.mock('@dsh-plugin-multi-root-workspace/features/context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../packages/features/src/context.ts')>()
  return {
    ...actual,
    createContextFeature(options: Parameters<typeof actual.createContextFeature>[0]) {
      const feature = actual.createContextFeature(options)
      probe.features += 1
      const wrapped = { ...feature }
      wrapped.recordToolCall = (input) => {
        probe.calls.push({ method: 'recordToolCall', args: [input] })
        const result = feature.recordToolCall(input)
        probe.results.push({ method: 'recordToolCall', result })
        return result
      }
      wrapped.recordToolResult = (input) => {
        probe.calls.push({ method: 'recordToolResult', args: [input] })
        const result = feature.recordToolResult(input)
        probe.results.push({ method: 'recordToolResult', result })
        return result
      }
      wrapped.recordToolEvent = (input) => {
        probe.calls.push({ method: 'recordToolEvent', args: [input] })
        const result = feature.recordToolEvent(input)
        probe.results.push({ method: 'recordToolEvent', result })
        return result
      }
      wrapped.recordOpsActivity = (input, selector) => {
        probe.calls.push({ method: 'recordOpsActivity', args: [input, selector] })
        const result = feature.recordOpsActivity(input, selector)
        probe.results.push({ method: 'recordOpsActivity', result })
        return result
      }
      return wrapped
    },
  }
})

let fixture: FixtureWorkspace
let repoA: string
let repoB: string
let dshHome: string
let previousDshHome: string | undefined
let counter = 0
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-context-activity')
  repoA = join(fixture.base, 'repo-a')
  repoB = join(fixture.base, 'repo-b')
  dshHome = join(fixture.base, 'home')
  for (const directory of [repoA, repoB, dshHome]) mkdirSync(directory, { recursive: true })
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  probe.features = 0
  probe.calls.length = 0
  probe.results.length = 0
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (fibers.length > 0) await fibers.pop()?.dispose()
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  fixture.dispose()
})

interface World {
  readonly ctx: Context
  readonly session: InstanceType<typeof Sessions.Session>
  readonly agent: Agent
  readonly step: () => Promise<string | undefined>
  readonly emit: (session: object, event: unknown) => void
  readonly touch: (
    session: object,
    path: string,
    options?: { readonly tool?: string; readonly failed?: boolean; readonly legacyFailure?: boolean; readonly callId?: string },
  ) => void
  readonly snapshot: () => Promise<readonly Instructions.CurrentRootInstruction[]>
}

async function mountWorld(options: { readonly roots?: readonly string[]; readonly ops?: boolean } = {}): Promise<World> {
  const ctx = new Context()
  fibers.push(
    await ctx.plugin(SessionProjectionRegistry),
    await ctx.plugin(Sessions),
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace }),
    await ctx.plugin(MultiRootScopeService),
  )
  await mountCompat(ctx)
  if (options.ops === true) {
    installOpsSetting(ctx, true)
    fibers.push(await ctx.plugin(MultiRootOpsCompatibility, { enabled: true }))
  }
  fibers.push(await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace }))
  await mountProviderGate(ctx)
  if (options.ops === true) {
    fibers.push(await ctx.plugin(SystemPrompt, {}))
    fibers.push(await ctx.plugin(Tools, {}))
  }
  fibers.push(await ctx.plugin(Instructions, {}))
  if (options.ops === true) await installToolExecutor(ctx)
  ctx.multiRootScope.setAdditionalRoots(fixture.workspace,
    (options.roots ?? [repoB]).map((path, index) => ({
      id: `root-${index}`, path, recordedPath: canonicalPath(path), access: 'read-write',
    })))
  const sessionId = SessionId(`sess-production-context-${counter += 1}`)
  const session = createTestSession(ctx, sessionId, { meta: { cwd: fixture.workspace } }) as never
  const agent = { session, id: session.id, ctx, options: {}, inject() {} } as unknown as Agent
  const emit = ctx.emit.bind(ctx) as unknown as (name: string, session: object, event: unknown) => void
  const touch: World['touch'] = (target, path, touchOptions = {}) => {
    const callId = touchOptions.callId ?? `call-${counter += 1}`
    const name = touchOptions.tool ?? 'read'
    emit('session/event', target, {
      type: 'tool/call', seq: 0, time: 0,
      data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ file_path: path }) },
    })
    const failed = touchOptions.failed === true
    emit('session/event', target, {
      type: 'tool/result', seq: 0, time: 0,
      data: {
        turn: 1, step: 1,
        message: touchOptions.legacyFailure === true
          ? { source: { kind: 'tool', callId }, content: [{ type: 'tool-result', toolCallId: callId, content: [], isError: failed }] }
          : { source: { kind: 'tool', callId }, isError: failed, content: [] },
      },
    })
  }
  return {
    ctx,
    session: session as never,
    agent,
    emit,
    touch,
    step: async () => {
      const decision = await ctx.waterfall('agent/pre-step' as never,
        { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal } as never,
        async () => ({ kind: 'enter', messages: [] })) as { readonly messages?: readonly UserMessage[] }
      const message = (decision.messages ?? []).find(candidate =>
        candidate.source.kind === 'multi-root-workspace' || candidate.source.kind === 'plugin')
      if (message === undefined) return undefined
      return message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
    },
    snapshot: async () => await ctx.multiRootInstructions.snapshot(
      agent, [repoB], undefined, new AbortController().signal,
    ),
  }
}

function opsTool(ctx: Context, name: string, value: unknown, observe: readonly string[] = []): void {
  ctx.tools.register({
    name,
    description: `production activity fixture ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: {} }, render: () => name },
    execute: async (_args: unknown, exec: unknown) => {
      for (const path of observe) {
        const resolved = await ctx.fs.resolve(path)
        ctx.emit('fs/observed' as never, resolved, {}, exec)
      }
      return typeof value === 'function' ? (value as () => unknown)() : value
    },
  } as never)
}

describe('ACC-CTX-004 production activity through ContextFeature', () => {
  it('uses package recordToolCall/recordToolEvent to touch parent and ancestor chains only after successful read/write/edit', async () => {
    writeFileSync(join(repoB, 'AGENTS.md'), '# root rules')
    mkdirSync(join(repoB, 'src', 'deep'), { recursive: true })
    mkdirSync(join(repoB, 'other'), { recursive: true })
    mkdirSync(join(repoB, 'edited'), { recursive: true })
    writeFileSync(join(repoB, 'src', 'AGENTS.md'), '# src rules')
    writeFileSync(join(repoB, 'src', 'deep', 'AGENTS.md'), '# deep rules')
    writeFileSync(join(repoB, 'other', 'AGENTS.md'), '# other rules')
    writeFileSync(join(repoB, 'edited', 'AGENTS.md'), '# edited rules')
    const world = await mountWorld({ roots: [repoB] })
    expect(probe.features).toBeGreaterThan(0)
    expect(await world.step()).toContain('# root rules')

    // Failed (legacy content-block spelling) and non-whitelisted calls are
    // refused by the package feature and never make a directory relevant.
    world.touch(world.session, join(repoB, 'src', 'deep', 'file.ts'), { failed: true, legacyFailure: true, callId: 'failed' })
    expect(await world.step()).toBeUndefined()
    world.touch(world.session, join(repoB, 'src', 'deep', 'file.ts'), { tool: 'bash', callId: 'bash' })
    expect(await world.step()).toBeUndefined()
    expect(probe.calls.some(call => call.method === 'recordToolCall')).toBe(true)
    const failedResults = probe.results.filter(entry => entry.method === 'recordToolEvent')
    expect(failedResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ result: { ok: true, value: expect.objectContaining({ touched: false }) } }),
    ]))

    world.touch(world.session, join(repoB, 'src', 'deep', 'file.ts'), { callId: 'read-ok' })
    const readText = await world.step()
    expect(readText).toContain('# src rules')
    expect(readText).toContain('# deep rules')
    expect(probe.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: 'recordToolEvent',
        result: { ok: true, value: expect.objectContaining({ touched: true, path: join(repoB, 'src', 'deep', 'file.ts') }) },
      }),
    ]))

    world.touch(world.session, join(repoB, 'other', 'file.ts'), { tool: 'write', callId: 'write-ok' })
    expect(await world.step()).toContain('# other rules')
    world.touch(world.session, join(repoB, 'edited', 'file.ts'), { tool: 'edit', callId: 'edit-ok' })
    expect(await world.step()).toContain('# edited rules')
  })
})

describe.skipIf(!modernOps)('ACC-OPS-006 production OPS evidence through ContextFeature', () => {
  const REV = 'ab'.repeat(32)
  const fileReceipt = (path: string, extra: Record<string, unknown> = {}) => ({
    bytes: 1, changed: 0, complete: true, failed: 0,
    items: [{ line: 1, path, text: 'x' }], lineCount: 1, matched: 1,
    nextOffset: 2, omitted: 0, path, phase: 'verify', revision: REV,
    skipped: 0, status: 'completed', total: 1, truncated: false, ...extra,
  })
  const readFilesReceipt = (items: readonly unknown[], extra: Record<string, unknown> = {}) => ({
    changed: 0, complete: true, effectState: 'none', failed: 0, items,
    matched: items.length, nextIndex: items.length, pending: 0, phase: 'verify',
    status: 'completed', total: items.length, truncated: false, ...extra,
  })

  it('records complete OPS file activity through package recordOpsActivity and discovers the proven nested chain', async () => {
    mkdirSync(join(repoB, 'sub'), { recursive: true })
    writeFileSync(join(repoB, 'AGENTS.md'), '# root rules')
    writeFileSync(join(repoB, 'sub', 'AGENTS.md'), '# sub rules')
    const file = join(repoB, 'sub', 'a.txt')
    writeFileSync(file, 'secret-content')
    const world = await mountWorld({ roots: [repoB], ops: true })
    const receipt = readFilesReceipt([fileReceipt(file)])
    opsTool(world.ctx, 'ops_read_files', receipt, [file])
    await world.step()
    const result = await executeTool(world.ctx, {
      callId: 'ops-complete', name: 'ops_read_files', args: { files: [{ path: file }] },
      agent: world.agent, signal: new AbortController().signal,
    }) as { readonly value?: unknown }
    expect(result.value).toEqual(receipt)
    const recorded = probe.calls.filter(call => call.method === 'recordOpsActivity')
    expect(recorded.length).toBeGreaterThan(0)
    expect(recorded.at(-1)?.args[0]).toMatchObject({
      live: true, complete: true, paths: [canonicalPath(file)],
    })
    const outcome = probe.results.filter(entry => entry.method === 'recordOpsActivity').at(-1)?.result as
      | { readonly ok: true; readonly value: { readonly outcomes: readonly { readonly outcome: string; readonly paths?: readonly string[] }[] } }
      | undefined
    expect(outcome?.ok).toBe(true)
    expect(outcome?.value.outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ outcome: 'touched', paths: [canonicalPath(file)] }),
    ]))
    expect(await world.step()).toContain('# sub rules')
  })

  it('records a failed OPS call with effectState none as complete empty evidence', async () => {
    const world = await mountWorld({ roots: [repoB], ops: true })
    const result = { isError: true, value: { error: { effectState: 'none' } } }
    const exec = {
      token: {},
      callId: 'ops-live-error',
      name: 'ops_write_file',
      arguments: { path: join(repoB, 'a.txt') },
      agent: world.agent,
      signal: new AbortController().signal,
    }
    const waterfall = (world.ctx as unknown as {
      waterfall(name: string, exec: unknown, next: () => Promise<unknown>): Promise<unknown>
    }).waterfall.bind(world.ctx)
    await waterfall('tools/execute', exec, async () => result)
    const emit = world.ctx.emit.bind(world.ctx) as unknown as (name: string, ...args: unknown[]) => void
    emit('tools/result', exec, result)
    expect(probe.calls.some(call => call.method === 'recordOpsActivity')).toBe(true)
    expect(await world.step()).toBeUndefined()
  })

  it('turns incomplete live OPS evidence into package warnings without mutating the result or leaking content', async () => {
    mkdirSync(join(repoB, 'sub'), { recursive: true })
    writeFileSync(join(repoB, 'sub', 'AGENTS.md'), '# sub rules')
    const file = join(repoB, 'sub', 'a.txt')
    const secret = 'TOP-SECRET-PRODUCTION-ACTIVITY-CONTENT'
    writeFileSync(file, secret)
    const world = await mountWorld({ roots: [repoB], ops: true })
    const warn = vi.spyOn(world.ctx.logger, 'warn')
    const incompleteResult = { status: 'completed', content: secret, rawError: `raw-error-${secret}` }
    const originalSnapshot = JSON.stringify(incompleteResult)
    opsTool(world.ctx, 'ops_read_files', incompleteResult, [file])
    await world.step()
    const before = probe.calls.length
    const result = await executeTool(world.ctx, {
      callId: 'ops-incomplete', name: 'ops_read_files', args: { files: [{ path: file }] },
      agent: world.agent, signal: new AbortController().signal,
    }) as { readonly value?: unknown }
    expect(result.value).toEqual(incompleteResult)
    expect(JSON.stringify(incompleteResult)).toBe(originalSnapshot)
    expect(JSON.stringify(result.value)).toContain(secret)
    const recorded = probe.calls.slice(before).filter(call => call.method === 'recordOpsActivity')
    expect(recorded.length).toBeGreaterThan(0)
    expect(recorded.at(-1)?.args[0]).toMatchObject({ live: true, complete: false })
    const resultEntry = probe.results.at(-1)?.result as
      | { readonly ok: true; readonly value: { readonly warnings: readonly OpsActivityWarning[] } }
      | undefined
    expect(resultEntry?.ok).toBe(true)
    expect(resultEntry?.value.warnings[0]).toMatchObject({ code: OPS_ACTIVITY_INCOMPLETE_CODE })
    expect(JSON.stringify(resultEntry?.value.warnings)).not.toContain(secret)
    expect(JSON.stringify(resultEntry?.value.warnings)).not.toContain('raw-error')
    const warnings = warn.mock.calls.map(call => call.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' '))
    expect(warnings.some(message => message.includes(OPS_ACTIVITY_INCOMPLETE_CODE))).toBe(true)
    expect(warnings.every(message => !message.includes(secret) && !message.includes('raw-error'))).toBe(true)
    await expect(world.snapshot()).rejects.toThrow('incomplete OPS file activity')
    expect(await world.step()).toBeUndefined()
  })
})
