import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { DispatchBinding, ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { dispatchHandlers, toolRequirements } from '../../packages/distribution/src/internal/managed-dispatch.ts'
import { asId, testInvocation } from '../support/execution-fixtures.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const requirements = catalog.defaultRequirements()
const facts = { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false, 'run.covered': false }

it.each(['native', 'unbound', 'initial', 'duplicate', 'path', 'extra', 'swapped', 'generation', 'valid'])(
  'only submits a bound, prepared Enhanced Bash batch to admission (%s)', async variant => {
    const args = { command: 'true', description: 'Check foreground binding' }
    const invocation = testInvocation({ tool: 'bash', kind: 'process', targets: [], args: sha256Hex(canonicalJson(args)) })
    const target = { member: asId(randomUUID()), components: variant === 'path' ? ['leaf'] : [] }
    const body = vi.fn(async () => 'done')
    const exec = { name: 'bash', arguments: args, definition: { name: 'bash', execute: body }, token: Symbol('exec'),
      agent: { session: { id: invocation.origin.session } }, callId: invocation.call, rootCallId: invocation.call,
      signal: AbortSignal.timeout(10_000) }
    const budget = { signal: exec.signal, deadlineMonoMs: performance.now() + 10_000 }
    const host = {
      binding: { hostRun: invocation.origin.hostRun }, enhanced: variant === 'native' ? undefined : {},
      precheck: () => ok({}), opsDispatchGuard: () => undefined,
    }
    if (variant === 'initial') invocation.targets = [target]
    let source = invocation
    const port = {
      boundBash: () => variant !== 'unbound',
      resolve: () => ok({ invocation: source, facts, budget }),
      async prepare() {
        if (variant === 'generation') host.binding = { ...host.binding }
        if (variant === 'swapped') source = structuredClone(invocation)
        if (variant === 'extra') Object.assign(target, { path: 'leaf' })
        source.targets = variant === 'duplicate' ? [target, target] : [target]
      },
      around: body,
    }
    const run = vi.fn(async () => { throw new Error('admission reached') })
    const handlers = dispatchHandlers(host as unknown as ManagedHost, port as unknown as DispatchBinding,
      { requirements, release: '0.2.3-alpha.4', run, checkNeed: () => true })
    expect(toolRequirements(requirements, { ...invocation, targets: [target] }, facts, 'bash').ok).toBe(false)
    const denial = handlers.guard(exec)
    if (variant === 'initial' || variant === 'unbound') expect(denial).toBeTruthy()
    else expect(denial).toBeUndefined()
    await expect(handlers.execute(exec, body)).rejects.toThrow(variant === 'valid' ? 'admission reached'
      : variant === 'unbound' ? 'capability-condition-unavailable' : 'stale-authorization')
    expect(run).toHaveBeenCalledTimes(variant === 'valid' ? 1 : 0)
    expect(body).not.toHaveBeenCalled()
  },
)
