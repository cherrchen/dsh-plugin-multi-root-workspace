// Run the upstream scheduler and managed dispatch over a synthetic Host
// and memory Authority. The bash endpoint records calls without spawning.
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { fail, ok, type Budget, type Invocation, type Task } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Opaque, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  mountManagedDispatch,
  type DispatchBinding,
  type DispatchExecution,
  type DispatchPort,
  type ManagedHost,
  type ManagedOpsGuard,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { brandEnhancedProvider, enhancedBrandMeta } from '../../packages/execution/src/internal/brand.ts'
import { installToolExecutor } from '../support/tool-executor.ts'
import {
  asHash,
  asId,
  createTestAuthority,
  directScope,
  testInvocation,
} from '../support/execution-fixtures.ts'

const toolsVersion: string = createRequire(import.meta.url)('@deepseek-ai/dsh-tools/package.json').version
const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const bashNeed = catalog.defaultRequirements().find((row: { operation: string }) => row.operation === 'bash')
if (!bashNeed) throw new Error('capability catalog lacks the bash operation row')

type Mode = 'native' | 'enhanced'

type CallOptions = {
  readonly deadlineExpired?: boolean
  readonly preAborted?: boolean
}

type BatchResult = {
  readonly results: readonly {
    readonly callId: string
    readonly result: {
      readonly isError?: boolean
      readonly error?: { message?: string; info?: { code?: string } }
    }
  }[]
}

/** No wall-clock bound: vitest's own testTimeout is the hang guard. */
const unboundedSignal = (): AbortSignal => new AbortController().signal

async function world(mode: Mode) {
  const ctx = new Context()
  const fibers = [
    await ctx.plugin(SessionProjectionRegistry),
    await ctx.plugin(SystemPrompt),
    await ctx.plugin(Tools),
  ]
  await installToolExecutor(ctx)

  // Mock endpoint: records every call the real waterfall delivers and runs
  // any per-call action the test armed. Never spawns anything.
  const endpointCalls: string[] = []
  const endpointActions = new Map<string, (exec: { callId: string }) => void>()
  ctx.tools.register({
    name: 'bash',
    description: 'fixture execution endpoint; records the call and returns a marker — never spawns',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    output: { schema: { type: 'object', properties: {} }, render: () => 'bash' },
    async execute(_args: unknown, exec: { callId: string }) {
      const callId = String(exec.callId)
      endpointCalls.push(callId)
      endpointActions.get(callId)?.(exec)
      return { marker: 'endpoint-ran' }
    },
  } as never)

  const hostRun = asId(`host-run-${mode}`)
  const origin = { session: asId(`queue-session-${mode}`), epoch: asId(`queue-epoch-${mode}`), hostRun }
  const authority = createTestAuthority()
  const enforcement = createEnforcement({
    authority: authority.authority,
    resolveScope: () => ok(directScope({ primary: '/primary', mode })),
  })

  const prepared = new WeakMap<DispatchExecution, { invocation: Invocation; facts: Record<string, boolean>; need: typeof bashNeed; budget: Budget }>()
  const options = new Map<string, CallOptions>()
  const resolveCalls: string[] = []
  const resolve: DispatchBinding['resolve'] = (exec: DispatchExecution) => {
    const callId = String(exec.callId)
    resolveCalls.push(callId)
    let call = prepared.get(exec)
    if (!call) {
      const requested = options.get(callId) ?? {}
      // Upstream supplies exec.signal; the declared port type does not carry it.
      const signal = requested.preAborted ? AbortSignal.abort()
        : ((exec as DispatchExecution & { signal?: AbortSignal }).signal ?? unboundedSignal())
      call = {
        invocation: testInvocation({ call: asId(callId), tool: 'bash', kind: 'process', origin }),
        facts: { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false },
        need: bashNeed,
        budget: {
          signal,
          deadlineMonoMs: requested.deadlineExpired ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
        },
      }
      prepared.set(exec, call)
    }
    return ok(call)
  }

  const providers = mode === 'enhanced' ? (() => {
    const meta = {
      boot: {},
      activation: asId(`activation-${mode}`),
      generation: '1' as U64,
      artifact: asHash(`artifact-${mode}`),
    }
    return {
      fs: brandEnhancedProvider({}, enhancedBrandMeta(meta, 'fs')),
      sandbox: brandEnhancedProvider({}, enhancedBrandMeta(meta, 'sandbox')),
    }
  })() : { fs: {}, sandbox: {} }

  let closeDispatch: (() => void) | undefined
  let valid: () => boolean = () => false
  const opsEnters: string[] = []
  const ops: ManagedOpsGuard = async (_input, _budget, enter) => { opsEnters.push('ops'); return await enter() }
  const host = {
    providers,
    binding: { hostRun, providers: { fs: {} } },
    ...(mode === 'enhanced' ? { enhanced: true } : {}),
    bindDispatch(check: () => boolean) { valid = check; return ok(() => { valid = () => false }) },
    ownDispatch(close: () => void) { closeDispatch = close },
    precheck: () => valid() ? ok({}) : fail('invalid-composition', 'lost services'),
    enforcement,
    runManaged<T>(invocation: Invocation, budget: Budget, body: (handle: Opaque) => Task<T>) {
      return enforcement.withOperation(invocation, budget, body)
    },
    opsDispatchGuard: () => ops,
  } as unknown as ManagedHost

  // `ctx.tools` is a per-access traceable proxy; capture one stable reference
  // for both the mount's destructure and every later `verify()` re-read.
  const live = { tools: ctx.tools, fs: providers.fs, sandbox: providers.sandbox }
  const port: DispatchBinding = {
    // The real cordis Context satisfies DispatchPort at runtime; its generic
    // `on` signature is wider than the port's `tools/execute` declaration.
    hostContext: ctx as unknown as DispatchPort,
    installation: () => ({ required: ['tools'], versions: { tools: toolsVersion }, allowlist: ['0.2.2-rc.5', '0.2.3-alpha.4'] }),
    native: { fs: Object, sandbox: Object },
    services: () => live,
    catalog: { schema: 1, contexts: [asId(`context-${mode}`)], rules: [], definitions: [], evidence: [] },
    context: asId(`context-${mode}`),
    resolve,
  }
  const mounted = mountManagedDispatch(host, port)
  if (!mounted.ok) throw new Error(`mountManagedDispatch failed: ${mounted.error.code}`)
  if (!closeDispatch) throw new Error('ownDispatch did not capture the dispatch close')

  let closed = false
  const close = () => {
    if (!closed) {
      closeDispatch!()
      closed = true
    }
  }
  const executeBatch = (
    calls: readonly { id: string; args?: unknown; options?: CallOptions }[],
    signal: AbortSignal,
    maxParallel?: number,
  ): Promise<BatchResult> => {
    for (const call of calls) if (call.options) options.set(call.id, call.options)
    return ctx.tools.execute({
      calls: calls.map(call => ({ type: 'tool-call', id: call.id, name: 'bash', arguments: JSON.stringify(call.args ?? {}) })),
      signal,
      ...(maxParallel === undefined ? {} : { maxParallelToolCalls: maxParallel }),
    } as never) as Promise<BatchResult>
  }

  return {
    authority, endpointCalls, endpointActions, resolveCalls, opsEnters, executeBatch,
    close,
    revoke: () => { valid = () => false },
    dispose: async () => {
      try { close() } finally {
        while (fibers.length) await fibers.pop()?.dispose()
      }
    },
  }
}

for (const mode of ['native', 'enhanced'] as const) {
  describe(`managed command dispatch through the real tools queue (${mode})`, () => {
    it('queues both calls in order with exactly one admission and one endpoint hit each', async () => {
      const w = await world(mode)
      try {
        const batch = await w.executeBatch([{ id: 'call-q1' }, { id: 'call-q2' }], unboundedSignal(), 1)
        expect(batch.results.map(row => row.callId)).toEqual(['call-q1', 'call-q2'])
        expect(batch.results.every(row => row.result.isError !== true)).toBe(true)
        // The boundary invariant: the mock endpoint log mirrors the real
        // admission log exactly — every endpoint hit was admitted once.
        expect(w.endpointCalls).toEqual(w.authority.state.calls.map(invocation => invocation.call))
        expect(w.endpointCalls).toEqual(['call-q1', 'call-q2'])
        expect(w.authority.state.calls.every(invocation => invocation.tool === 'bash' && invocation.kind === 'process')).toBe(true)
        expect(w.opsEnters).toEqual(['ops', 'ops'])
        expect(w.resolveCalls.filter(id => id === 'call-q1').length).toBeGreaterThanOrEqual(2)
        expect(w.resolveCalls.filter(id => id === 'call-q2').length).toBeGreaterThanOrEqual(2)
      } finally { await w.dispose() }
    })

    it('skips the queued call when the batch signal aborts mid-run', async () => {
      const w = await world(mode)
      const controller = new AbortController()
      w.endpointActions.set('call-c1', () => { controller.abort() })
      try {
        const batch = await w.executeBatch([{ id: 'call-c1' }, { id: 'call-c2' }], controller.signal, 1)
        expect(batch.results).toHaveLength(2)
        expect(batch.results.every(row => row.result.isError === true)).toBe(true)
        expect(batch.results.map(row => [row.callId, row.result.error?.info?.code])).toEqual([
          ['call-c1', 'ABORTED'], ['call-c2', 'ABORTED_BEFORE_DISPATCH'],
        ])
        // The queued second call never reached the guard, admission or endpoint.
        expect(w.endpointCalls).toEqual(['call-c1'])
        expect(w.authority.state.calls.map(invocation => invocation.call)).toEqual(['call-c1'])
        expect(w.resolveCalls).not.toContain('call-c2')
      } finally { await w.dispose() }
    })

    it('refuses an expired budget before admission and never reaches the endpoint', async () => {
      const w = await world(mode)
      try {
        const batch = await w.executeBatch(
          [{ id: 'call-t1', options: { deadlineExpired: true } }], unboundedSignal(),
        )
        expect(batch.results).toHaveLength(1)
        expect(batch.results[0]!.result.isError).toBe(true)
        expect(batch.results[0]!.result.error?.message).toBe('timeout')
        expect(w.endpointCalls).toEqual([])
        expect(w.authority.state.calls).toHaveLength(0)
      } finally { await w.dispose() }
    })

    it('refuses a pre-aborted budget before admission with the cancelled code', async () => {
      const w = await world(mode)
      try {
        const batch = await w.executeBatch(
          [{ id: 'call-t2', options: { preAborted: true } }], unboundedSignal(),
        )
        expect(batch.results[0]!.result.isError).toBe(true)
        expect(batch.results[0]!.result.error?.message).toBe('cancelled')
        expect(w.endpointCalls).toEqual([])
        expect(w.authority.state.calls).toHaveLength(0)
      } finally { await w.dispose() }
    })

    it('admits a replayed call ID as a fresh dispatch object — dedup is per exec identity', async () => {
      const w = await world(mode)
      try {
        const first = await w.executeBatch([{ id: 'call-d1' }], unboundedSignal())
        const second = await w.executeBatch([{ id: 'call-d1' }], unboundedSignal())
        expect(first.results[0]!.result.isError).not.toBe(true)
        expect(second.results[0]!.result.isError).not.toBe(true)
        // A new exec object with the same call ID is a new admission, matching
        // the contract: the seen-set dedups dispatch identity, not call IDs.
        expect(w.endpointCalls).toEqual(['call-d1', 'call-d1'])
        expect(w.authority.state.calls.map(invocation => invocation.call)).toEqual(['call-d1', 'call-d1'])
      } finally { await w.dispose() }
    })

    it('withdraws every managed hook on close: later calls bypass admission entirely', async () => {
      const w = await world(mode)
      try {
        const first = await w.executeBatch([{ id: 'call-x1' }], unboundedSignal())
        expect(first.results[0]!.result.isError).not.toBe(true)
        expect(w.authority.state.calls).toHaveLength(1)
        w.close()
        const resolvesBefore = w.resolveCalls.length
        const second = await w.executeBatch([{ id: 'call-x2' }], unboundedSignal())
        // Guard and waterfall effects are gone: upstream dispatches straight to
        // the endpoint with no prepare, no admission, no ops guard.
        expect(second.results[0]!.result.isError).not.toBe(true)
        expect(w.endpointCalls).toEqual(['call-x1', 'call-x2'])
        expect(w.authority.state.calls).toHaveLength(1)
        expect(w.resolveCalls).toHaveLength(resolvesBefore)
        expect(w.opsEnters).toHaveLength(1)
      } finally { await w.dispose() }
    })

    it('denies at the real guard once the host binding is lost', async () => {
      const w = await world(mode)
      try {
        w.revoke()
        const batch = await w.executeBatch([{ id: 'call-r1' }], unboundedSignal())
        expect(batch.results[0]!.result.isError).toBe(true)
        expect(batch.results[0]!.result.error?.message).toBe('invalid-composition')
        expect(w.endpointCalls).toEqual([])
        expect(w.authority.state.calls).toHaveLength(0)
      } finally { await w.dispose() }
    })
  })
}
