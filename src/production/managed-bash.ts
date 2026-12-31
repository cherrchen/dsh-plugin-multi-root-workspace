/** Private, opt-in DSH foreground handoff. This adapter never registers a tool,
 * installs a Host provider, opens a second admission or owns a persistent job. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { Context, symbols } from '@deepseek-ai/cordis'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Budget, type Id, type Invocation, type ManagementView } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { DispatchExecution, ManagedEnhancedOptions, ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { activeOperationFrame, rememberProfile, type ConfinedArgvLike, type ProcessSpec } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { denyProfileArgs, ExecutionError, splitConfined, widenProfileArgs } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import Scope from '../scope.ts'
import { wrapMethod } from '../method-wrapper.ts'
import { readInstalledRoots, resolveRootLiveSession, rootOriginOf, type RootLiveSession } from './root-gate.ts'

type BatchInput = { calls: readonly { name: string; id: string }[] }
type BatchResult = { results: readonly { callId: string; result: { isError: boolean } }[] }
type Tools = { execute(input: BatchInput): Promise<BatchResult> }
type Range = { done: Promise<unknown>; terminate(): void; waitForExit(): Promise<boolean> }

const foregroundLimit = 30_000

/** Private Host lifetime. The tool waterfall may complete before DSH commits
 * the result. Conversely a command may finish before its range is empty. */
export function createBashDrain(): {
  readonly signal: AbortSignal
  stop(): Promise<void>
  batch(input: BatchInput, start: () => Promise<BatchResult>): Promise<BatchResult>
  spawn(start: () => Range): Range
} {
  const stopping = new AbortController()
  const pending = new Set<Promise<void>>()
  const ranges = new Set<Range>()
  let unknown = false
  let closing: Promise<void> | undefined

  function observe<T>(start: () => T, confirm: (value: T) => Promise<boolean>): T {
    if (stopping.signal.aborted) stale()
    const done = Promise.withResolvers<void>()
    pending.add(done.promise)
    function finish(known: boolean) {
      if (!known) unknown = true
      pending.delete(done.promise)
      done.resolve()
    }
    try {
      const value = start()
      void confirm(value).then(finish, () => finish(false))
      return value
    } catch (error) {
      finish(false)
      throw error
    }
  }

  async function drain() {
    stopping.abort()
    for (const range of ranges) {
      try { range.terminate() } catch { unknown = true }
    }
    if (pending.size) {
      // An unref'ed DSH finalizer must still get a chance to deliver. Never
      // report a clean retirement when a provider cannot confirm settlement.
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('retirement-incomplete')), foregroundLimit)
          }),
        ])
      } finally { clearTimeout(timer) }
    }
    if (unknown || ranges.size || pending.size) throw new Error('retirement-incomplete')
  }

  return {
    signal: stopping.signal,
    stop() {
      if (!closing) {
        const closed = Promise.withResolvers<void>()
        closing = closed.promise
        void drain().then(closed.resolve, closed.reject)
      }
      return closing
    },
    batch(input: BatchInput, start: () => Promise<BatchResult>) {
      const ids = input.calls.map(call => call.id)
      return observe(start, async result => {
        const { results } = await result
        return results.length === ids.length && ids.every((id, index) =>
          results[index]?.callId === id && typeof results[index]?.result.isError === 'boolean')
      })
    },
    spawn(start: () => Range) {
      return observe(start, async range => {
        ranges.add(range)
        const wait = range.waitForExit.bind(range)
        try {
          await range.done.catch(() => { unknown = true })
          return await wait() === true
        } finally { ranges.delete(range) }
      })
    },
  }
}

type Prepared = { live: RootLiveSession; invocation: Invocation; budget: Budget; command: string; capped: boolean; view?: ManagementView }
type Launch = Prepared & {
  current: () => boolean
  expected: readonly string[]
  profile: ConfinedArgvLike
  phase: 'tool' | 'shell' | 'spawn' | 'closed'
  env?: unknown
}
type Method = (spec: ProcessSpec) => unknown
type Shell = { execute: Method; resolve: Method }
type Subprocess = { spawn: Method; internals: object }
type Definition = { execute: Function }
const raw = <T extends object>(value: T): T => (Reflect.get(value, symbols.original) ?? value) as T
const unavailable = () => fail<never>('native-contract-unsupported', 'unverified foreground process')
function stale(): never { throw new Error('stale-authorization') }

export function managedBash(ctx: Context, release: string, requireHost: NodeJS.Require,
  version: (name: string) => string | undefined) {
  const active = new AsyncLocalStorage<Launch>()
  const sandboxBase: ManagedEnhancedOptions['sandboxBase'] = (argv, policy, signal) => {
    const launch = active.getStore()
    if (launch?.phase !== 'shell' || !launch.current() || signal?.aborted ||
      !isDeepStrictEqual(argv, ['bash', '-c', launch.command]) || !isDeepStrictEqual(policy, launch.live.policy)) stale()
    return { ...launch.profile, argv: [...launch.profile.argv] }
  }
  function mount(host: ManagedHost) {
    const drain = createBashDrain()
    const batches = new AsyncLocalStorage<ReadonlySet<string>>()
    const prepared = new WeakMap<DispatchExecution, Prepared>()
    let bound = (_exec: DispatchExecution) => false
    const fence = host.createProcessFence({
      sandbox: { confine: stale, restrictedArgvPrefix: stale },
      resolvePolicy: stale, resolveInvocation: unavailable,
    })
    function bind() {
      if (release !== '0.2.3-alpha.4' || process.platform !== 'darwin') return
      const names = ['bash-sandbox', 'bash-local', 'subprocess-local', 'tool-bash', 'shell-env']
      if (!names.every(name => version('@deepseek-ai/dsh-' + name) === release)) return
      const callback = requireHost('@deepseek-ai/dsh-tool-bash').apply
      const shellPrototype = requireHost('@deepseek-ai/dsh-bash-sandbox').default.prototype
      const processPrototype = requireHost('@deepseek-ai/dsh-subprocess-local').default.prototype
      const envPrototype = requireHost('@deepseek-ai/dsh-shell-env').ShellEnvRegistry.prototype
      const overrides = { ...requireHost('@deepseek-ai/dsh-bash-local').ENV_OVERRIDES }
      const { execute, resolve } = shellPrototype
      const originalSpawn = processPrototype.spawn
      let spawn: Method = originalSpawn
      let runtime: Subprocess | undefined
      let scopeGuard: Context['fiber'] | undefined
      const { collect } = envPrototype
      const lookup = (context: Context, agent?: unknown) =>
        (context.tools as unknown as { get(name: string, agent?: unknown): Definition | undefined }).get('bash', agent)
      let candidate: Context['fiber'] | undefined
      let retired = false
      const tools = raw(ctx.tools as unknown as Tools)
      const executeBatch = requireHost('@deepseek-ai/dsh-tools').default.prototype.execute as Tools['execute']
      if (typeof executeBatch !== 'function' || tools.execute !== executeBatch) return
      const close = ctx.on('internal/status', fiber => {
        if (retired) return
        try {
          if (fiber.runtime?.callback === processPrototype.constructor && fiber.state === 2) {
            const service = raw(ctx.get('subprocess') as unknown as Subprocess)
            if (service.spawn === originalSpawn && !runtime) runtime = service
            else retired = true
            return
          }
          // Enhanced Scope wraps the exact LocalSubprocess method for OPS.
          // Observe that particular injection at both transitions and retain it.
          if (host.enhanced && fiber.parent.fiber.runtime?.callback === Scope && 'subprocess' in fiber.inject) {
            if (fiber.state === 1 && runtime?.spawn === originalSpawn && !scopeGuard) scopeGuard = fiber
            else if (fiber.state === 2 && scopeGuard === fiber && runtime && runtime.spawn !== originalSpawn) spawn = runtime.spawn
            else retired = true
            return
          }
          if (fiber.runtime?.callback !== callback) return
          if (!candidate && fiber.state === 1 && !lookup(ctx)) {
            candidate = fiber
            return
          }
          if (candidate !== fiber || fiber.state !== 2 ||
            (fiber.effectiveConfig as { enableRunInBackground?: boolean })?.enableRunInBackground !== false) {
            retired = true
            return
          }
          const tool = lookup(ctx)
          if (!tool || typeof tool.execute !== 'function' || tool !== lookup(fiber.ctx)) return
          const body = tool.execute
          const shell = raw(ctx.get('shell') as unknown as Shell)
          const subprocess = raw(ctx.get('subprocess') as unknown as Subprocess)
          const env = raw(ctx.get('shellEnv') as unknown as { collect: Function; list(): unknown[] })
          if (Object.getPrototypeOf(shell) !== shellPrototype || shell.execute !== execute ||
            Object.getPrototypeOf(subprocess) !== processPrototype || subprocess.spawn !== spawn || runtime !== subprocess ||
            (host.enhanced && scopeGuard?.state !== 2) ||
            Object.getPrototypeOf(env) !== envPrototype) return

          function guardedBatch(this: Tools, input: BatchInput) {
            if (!input.calls.some(call => call.name === 'bash')) return executeBatch.call(this, input)
            if (raw(this) !== tools || tools.execute !== guardedBatch || retired) stale()
            const calls = new Set(input.calls.filter(call => call.name === 'bash').map(call => call.id))
            return drain.batch(input, () => batches.run(calls, () => executeBatch.call(this, input)))
          }
          function guardedExecute(this: Shell, spec: ProcessSpec) {
            const launch = active.getStore()
            if (!launch || launch.phase !== 'tool' || raw(this) !== shell || !launch.current() ||
              spec.command !== launch.command || spec.workdir !== launch.live.primaryRoot ||
              spec.signal !== launch.budget.signal || spec.onExpiry !== 'kill' || spec.stdin !== undefined ||
              spec.env !== undefined || !isDeepStrictEqual(spec.sandboxPolicy, launch.live.policy) ||
              (spec.dshEnv as Record<string, unknown>)?.DSH_SESSION_ID !== launch.live.origin.session) stale()
            launch.phase = 'shell'
            launch.env = { ...overrides, ...spec.dshEnv as object }
            const remaining = Math.floor(launch.budget.deadlineMonoMs - performance.now())
            if (remaining <= 0 || !spec.timeoutMs || !Number.isFinite(spec.timeoutMs)) stale()
            return execute.call(this, { ...spec, timeoutMs: Math.min(spec.timeoutMs, remaining),
              signal: AbortSignal.any([launch.budget.signal, drain.signal]) })
          }
          function guardedSpawn(this: Subprocess, spec: ProcessSpec) {
            const launch = active.getStore()
            if (subprocess.spawn !== guardedSpawn || raw(this) !== subprocess) stale()
            if (!launch) return spawn.call(this, spec)
            if (launch.phase !== 'shell' || !launch.current() ||
              spec.cwd !== launch.live.primaryRoot || !spec.signal || spec.signal.aborted ||
              !isDeepStrictEqual(spec.env, launch.env) || !isDeepStrictEqual(spec.argv, launch.expected)) stale()
            launch.phase = 'spawn'
            if (!host.enhanced) rememberProfile(launch.profile.argv, false)
            return fence.spawnWithFence(next => drain.spawn(() => spawn.call(this, next) as Range), spec)
          }
          if (tools.execute !== executeBatch) return
          const restore = wrapMethod(shell, 'execute', () => guardedExecute)
          try {
            const reset = wrapMethod(subprocess, 'spawn', () => guardedSpawn)
            try {
              const release = wrapMethod(tools, 'execute', () => guardedBatch)
              host.ownDispatch(() => {
                retired = true
                try { release() } finally {
                  try { reset() } finally { restore() }
                }
              })
            } catch (error) { reset(); throw error }
          } catch (error) { restore(); throw error }
          bound = exec => {
            const definition = (exec as DispatchExecution & { definition?: unknown }).definition
            return !retired && !drain.signal.aborted && batches.getStore()?.has(exec.callId) === true &&
              raw(ctx.tools as unknown as Tools) === tools && tools.execute === guardedBatch && fiber.state === 2 && !!exec.agent && definition === tool && tool.execute === body &&
              lookup(ctx) === tool && lookup(ctx, exec.agent) === tool && lookup(fiber.ctx, exec.agent) === tool &&
              raw(ctx.get('shell') as object) === shell && raw(ctx.get('subprocess') as object) === subprocess &&
              raw(ctx.get('shellEnv') as object) === env && shell.execute === guardedExecute &&
              shellPrototype.execute === execute && shell.resolve === resolve && env.collect === collect &&
              env.list === envPrototype.list && !env.list().length &&
              subprocess.spawn === guardedSpawn && processPrototype.spawn === originalSpawn && !Reflect.ownKeys(subprocess.internals).length
          }
        } catch { retired = true }
      }, { global: true })
      host.ownDispatch(() => { retired = true; close() })
    }
    try { bind() } catch { /* An absent optional DSH service leaves Bash unavailable. */ }

    function inspect(exec: DispatchExecution) {
      const { signal } = exec as DispatchExecution & { signal?: AbortSignal }
      const session = (exec.agent as { session?: { id?: string } })?.session
      const args = exec.arguments as Record<string, unknown>
      if (exec.name !== 'bash' || !bound(exec) || !signal || signal.aborted || !session?.id ||
        !args || typeof args.command !== 'string' || !args.command || typeof args.description !== 'string' ||
        !Object.keys(args).every(key => key === 'command' || key === 'description')) return unavailable()
      const ref = rootOriginOf(ctx, session.id)
      if (!ref.ok) return ref
      const resolved = resolveRootLiveSession(ctx, ref.value)
      if (!resolved.ok) return resolved
      const live = resolved.value
      const limits = ctx.multiRootScope
      if (raw(session) !== raw(live.session) || live.primaryRoot !== live.effectiveCwd || live.primaryRoot !== live.sessionCwd ||
        live.policy.mode !== 'workspace-write' || live.primaryRoot !== live.policy.workspaceRoot ||
        live.policy.additionalWritableRoots?.length || limits.dshHomeConfig.kind === 'invalid') return unavailable()
      const invocation: Invocation = {
        call: exec.callId as Id, tool: 'bash', kind: 'process', origin: ref.value, targets: [],
        env: { kind: 'local', namespace: sha256Hex(canonicalJson([host.profile.store, live.sessionCwd])) },
        args: sha256Hex(canonicalJson(args)), policy: sha256Hex(canonicalJson(live.policy)),
        limits: sha256Hex(canonicalJson([exec.name, live.effectiveCwd, limits.dshHomeConfig])),
      }
      const capped = limits.toolAccessInvalid || limits.capsTool(exec.name)
      const prior = prepared.get(exec)
      if (prior && (prior.live.session !== live.session || prior.capped !== capped ||
        !isDeepStrictEqual({ ...prior.invocation, targets: [] }, invocation))) return unavailable()
      if (prior) return ok(prior)
      const input: Prepared = { live, invocation, capped, command: args.command, budget: { signal, deadlineMonoMs: performance.now() + foregroundLimit } }
      prepared.set(exec, input)
      return ok(input)
    }
    return {
      stop: drain.stop,
      bound: (exec: DispatchExecution) => bound(exec),
      async prepare(exec: DispatchExecution) {
        const input = inspect(exec)
        if (!input.ok) throw new Error(input.error.code)
        if (prepared.get(exec) !== input.value) stale()
        if (!host.enhanced) return
        const call = input.value
        const view = await readInstalledRoots(ctx, call.live.origin, call.budget, 'management')
        if (!view.ok) throw new Error(view.error.code)
        if (call.view || prepared.get(exec) !== call || !inspect(exec).ok) stale()
        // Management selects candidates only. The single ordered operation
        // below must independently return every right at this exact version.
        call.view = structuredClone(view.value)
        call.invocation.targets = call.capped ? [] : call.view.rows.flatMap(({ member, restoreRequired }) =>
          member.state === 'available' && member.access === 'read-write' && restoreRequired === false
            ? [{ member: member.id, components: [] }] : [])
      },
      resolve(exec: DispatchExecution) {
        const input = inspect(exec)
        if (!input.ok) return input
        const { budget, invocation } = input.value
        return ok({ invocation, budget, facts: { 'session.workspaceWrite': true, 'dispatch.known': true,
          'target.unrestricted': false, 'run.covered': false } })
      },
      async around(exec: DispatchExecution, body: () => Promise<unknown>, current: () => boolean) {
        const input = prepared.get(exec)
        const frame = activeOperationFrame()
        if (!input || !frame || frame.invocation.kind !== 'process' || frame.scope.authority !== 'available' ||
          frame.scope.primaryRoot !== input.live.primaryRoot || !current()) stale()
        const { scope, admission } = frame
        if (host.enhanced) {
          const targets = input.invocation.targets
          const view = input.view
          const stamps = admission.stamps.filter(stamp => stamp.hostRun === input.live.origin.hostRun)
          if (!view || stamps.length !== 1 || !isDeepStrictEqual(stamps[0], view.version) ||
            view.rows.length !== view.version.incarnations.length ||
            view.rows.some(({ member, path, incarnation }, index) => {
              const row = scope.roots.find(root => root.id === member.id)
              return incarnation !== view.version.incarnations[index] ||
                (row ? row.incarnation !== incarnation || row.path !== path : !scope.deniedRoots.includes(path))
            }) ||
            scope.mode !== 'enhanced' || scope.sessionMode !== 'workspace-write' || scope.protectedHome ||
            !isDeepStrictEqual(frame.invocation.targets, targets) ||
            !isDeepStrictEqual(admission.rights, targets.map(target => ({ target, access: 'write' }))) ||
            scope.roots.length !== targets.length || scope.writableRoots.length !== targets.length ||
            (input.capped && targets.length) || scope.roots.some((row, index) =>
              row.id !== targets[index]?.member || row.path !== scope.writableRoots[index] ||
              row.access !== 'read-write' || row.effective !== 'read-write')) stale()
        } else if (scope.roots.length || scope.writableRoots.length) stale()
        else if (scope.deniedRoots.length) {
          // A current, targetless Native call cannot prove the additional
          // boundaries. No command has reached the shell or kernel here.
          if (scope.mode !== 'native' || scope.sessionMode !== 'workspace-write' || scope.protectedHome ||
            frame.invocation.targets.length || admission.rights.length) stale()
          throw new ExecutionError('native-contract-unsupported', 'Native Bash requires an empty additional boundary set')
        }
        // Compare the actual launch to the release's default Seatbelt invocation.
        // No temporary service is published into either Host's provider graph.
        const isolated = new Context()
        try {
          await isolated.plugin(LocalSandboxProvider, {})
          if (!current()) stale()
          const profile = await isolated.sandbox.confine(['bash', '-c', input.command],
            { ...input.live.policy, mode: 'workspace-write' }, input.budget.signal)
          if (profile.enforcement !== 'full' || profile.argv[0] !== 'sandbox-exec' || profile.argv[1] !== '-p' || !current()) stale()
          // The branded provider transforms the unmodified baseline itself.
          // Independently compare its spawn to this same admission's scope.
          const command = ['bash', '-c', input.command]
          const shape = splitConfined(profile.argv, command)
          if (shape.dialect !== 'seatbelt') stale()
          const widened = widenProfileArgs(shape.dialect, shape.profileArgs, input.live.policy, scope.writableRoots)
          const expected = [...denyProfileArgs(shape.dialect, widened, scope.deniedRoots), '--', ...command]
          const launch: Launch = { ...input, current, profile: { ...profile }, expected, phase: 'tool' }
          try {
            const result = await active.run(launch, body)
            if (launch.phase !== 'spawn') stale()
            return result
          } finally { launch.phase = 'closed' }
        } finally {
          prepared.delete(exec)
          await isolated.fiber.dispose()
        }
      },
    }
  }
  return { mount, sandboxBase }
}
