/**
 * `multi-root-process-fence`: the B9 seam for the one cell `ctx.sandbox.confine`
 * never sees — `danger-full-access` with explicit `read-only` additional roots.
 *
 * Upstream, every confined consumer routes through `ctx.sandbox.confine`, which
 * this bundle's provider already widens (grants, the read-only fixed-write
 * graft, and the workspace-write deny edge). But the shell executor, the PTC
 * runtime and the PTY backend all short-circuit that mode: `policy.mode ===
 * 'danger-full-access'` returns the bare argv, so an explicit `read-only` root
 * would silently stay writable. This row closes the gap without touching any
 * upstream executor:
 *
 * - `ctx.subprocess.spawn` is wrapped to prepend a precomputed restricted
 *   profile whenever the AsyncLocalStorage below carries one. `spawn` is
 *   synchronous, so the profile — which never depends on the callee's argv —
 *   is built by the wrapping consumer, not here.
 * - `ctx.shell.execute` (bash and pwsh alike, and `start` where an older
 *   release still exposes it — `compat/process-entrypoints.ts` owns which
 *   entries a mounted executor actually carries) resolves the per-call policy
 *   exactly the way the executor itself does, and — under Full-access with
 *   deny roots — asks the sandbox provider for the restricted prefix and runs
 *   the call inside the store, so every subprocess the executor launches is
 *   confined.
 * - `ctx.ptcRuntime.run` does the same for `run_code`.
 * - `ctx.subprocess.spawnTerminal` keys on the `DSH_PTY_SESSION_ID` marker:
 *   every supported `dsh-terminal-bash` backend stamps it (alongside
 *   `DSH_SESSION_ID`) when it launches an agent's PTY, and no other caller —
 *   above all the panel's terminal controller — ever sets it. A spec without
 *   the marker is a USER terminal, passed through untouched in every mode:
 *   the sandbox protects agent behavior, and upstream never confines the
 *   user's own terminal. Because that marker is the ONLY discriminator, the
 *   `multi-root-compat` gate asserts it at boot (`compat/pty-marker.ts`):
 *   an installed backend whose emitted code no longer stamps it fails the
 *   plugin load rather than silently reclassifying agent PTYs as the user's.
 *   `ctx.terminals` itself is deliberately NOT wrapped:
 *   upstream mounts it inside `optional-persistent-terminals` with
 *   `isolate: { terminals: true }`, so the registry entry is unreachable from
 *   this row — the shared `spawnTerminal` seam plus the env discriminator
 *   covers both the un-isolated SDK mount and the isolated web mount.
 *
 * The same seam carries the unknown-authority downgrade: while the scope
 * reports `authority: 'unavailable'` — a contended, storage-failed or
 * config-invalid registry publishes an empty deny set that is NOT evidence —
 * `danger-full-access` executions run inside a primary-root-only
 * profile (with the deny set applied) instead of ambient.
 *
 * Windows uses the standalone ambient deny-token runner. Landlock cannot subtract a subtree, so that combination selects bubblewrap.
 * An unusable mount runner fails without starting an unconfined process.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/process-fence
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfinedArgv, SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type { SubprocessSpawnSpec, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import {
  effectiveAccess,
  type Hash,
  type Id,
  type StoreId,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  ok,
  type Admission,
  type Invocation,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  activeOperationFrame,
  createEnforcement,
  createExecutionScope,
  createProcessFence,
  type ExecutionEnforcement,
  type ExecutionScope,
  type ProcessCallContext,
  type ProcessFenceOptions,
  type ProcessSandboxAdapter,
  type PtcHost,
  type PtcRunSpec,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type {} from './compat.ts'
import type {} from './providers.ts'
import type { FilesystemScope } from './scope.ts'
import type {} from './scope.ts'
import { withRegistryAdmission } from './registry-operation.ts'
import { confineInstalled } from './compat/sandbox-confine.ts'
import { hasConfinedProfile } from './compat/process-profile.ts'
import { AGENT_PTY_MARKER } from './compat/pty-marker.ts'
import { aroundTool } from './compat/tool-context.ts'
import { opsCompatibilityToken } from './compat/ops-settings.ts'
import type { ToolCaller } from './compat/tool-context.ts'
import {
  assertOpsPosixCacheAdmission, classifyOpsTool,
  opsDispatchDenialMessage, rootOpsFeature, rootOpsGuardFacts, rootOpsGuardInput,
  withOpsSpawnPermit,
} from './compat/ops-tools.ts'
import {
  assertOpsProtectionOwner, claimOpsProtection, drainOpsProtection,
  enterOpsProtection, leaveOpsProtection, opsProtectionReady, revokeOpsProtection,
  type OpsProtectionState,
} from '@dsh-plugin-multi-root-workspace/features/ops'
import { wrapMethod } from './method-wrapper.ts'
import type { MultiRootSandboxProvider } from './sandbox.ts'
import { decorateProcessOutcome } from './compat/process-result.ts'
import { isAsyncProcessEntry, shellEntrypoints } from './compat/process-entrypoints.ts'
import type { ProcessEntrypoint } from './compat/process-entrypoints.ts'
import { FORGE_PROCESS_SERVICES, sessionOf } from './compat/forge-entrypoints.ts'

// `multiRootProviders` is the provider-conflict gate: the restricted profile is
// only meaningful when `ctx.sandbox` is THIS bundle's provider — a foreign one
// has no `restrictedArgvPrefix`, and wrapping a spawn on top of it would pass
// an explicit `read-only` root through unconfined.
export const inject = ['multiRootCompat', 'multiRootProviders', 'multiRootScope', 'sandbox', 'sandboxPolicy']

/**
 * The deny context a wrapping consumer hands to the synchronous `spawn` seam:
 * the restricted profile prefix, already ending at the `--` separator, plus the
 * non-consuming stderr tail reader of the confined spawn the consumer launched
 * — the settle-time evidence a live process handle cannot carry itself.
 */
interface PreparedDeny {
  readonly argvPrefix: readonly string[]
  readonly ops?: boolean
  readonly opsState?: OpsProtectionState
  active?: boolean
  stderr?: (() => string | undefined) | undefined
}

const processDenyStore = new AsyncLocalStorage<PreparedDeny>()

/** Whether a value is a thenable, i.e. whether the installed `confine` is async. */
function isThenable(value: unknown): value is Promise<ConfinedArgv> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** `spec.sandboxPolicy`, the optional field every process spec may carry. */
interface PolicyCarryingSpec {
  readonly sandboxPolicy?: SandboxExecutionPolicy | undefined
  readonly signal?: AbortSignal | undefined
}

/** A service whose execute-style entries take a policy-carrying spec. */
interface PolicyEntrypoint {
  execute(spec: PolicyCarryingSpec, ...rest: unknown[]): unknown
  start(spec: PolicyCarryingSpec, ...rest: unknown[]): unknown
  run(spec: PolicyCarryingSpec, ...rest: unknown[]): unknown
}

/**
 * Structural root projection used only to build the accepted package fence's
 * immutable operation frame. The root Registry/Scope snapshot remains the
 * single authority; no grant is created here.
 */
function executionScopeOf(scope: FilesystemScope, policy: SandboxExecutionPolicy): ExecutionScope {
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const roots = scope.roots.map(root => ({
    id: root.id as unknown as Id,
    path: root.path,
    access: root.access,
    effective: effectiveAccess(root.access, 'native', policy.mode),
    ...(root.alias === undefined ? {} : { alias: root.alias }),
  }))
  return createExecutionScope({
    key: { store: 'multi-root-process-fence' as StoreId, primarySpelling: scope.primaryRoot },
    primaryRoot: scope.primaryRoot,
    roots,
    writableRoots: scope.writableRoots,
    deniedRoots: scope.deniedRoots,
    authority: scope.authority,
    mode: 'native',
    sessionMode: policy.mode,
    platform,
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
  })
}

/**
 * Package fence invocations are structurally required by the accepted
 * implementation; the root composition's admission proof remains the root
 * Registry operation, translated by the Enforcement port below.
 */
function fenceInvocation(entry: string, kind: string, sessionId?: string, approval?: Id): Invocation {
  const session = (sessionId !== undefined && sessionId.length > 0 ? sessionId : 'process-fence') as unknown as Id
  const zero = '0'.repeat(64) as unknown as Hash
  return {
    call: randomUUID() as unknown as Id,
    origin: { session, epoch: session, hostRun: 'process-fence' as unknown as Id },
    env: { kind: 'local', namespace: zero },
    tool: entry,
    kind,
    args: zero,
    policy: zero,
    limits: zero,
    targets: [],
    ...(approval === undefined ? {} : { approval }),
  }
}

export function apply(ctx: Context): void {
  const opsScope = ctx.get('multiRootScope')!
  const opsSandbox = ctx.sandbox as MultiRootSandboxProvider
  const runOpsDispatch = async (exec: ToolCaller, policy: SandboxExecutionPolicy, next: () => Promise<unknown>): Promise<unknown> => {
    const entryModeToken = opsCompatibilityToken(ctx)
    const scope = opsScope
    const opsState = scope.opsProtection
    const token = enterOpsProtection(opsState)
    try {
      const dispatch = async () => {
        const resolved = scope.resolve(policy)
        const access = rootOpsFeature(ctx)
        if (access === undefined || !access.status.enabled) {
          throw new Error('multi-root workspace: the OPS compatibility mode changed during dispatch; refusing the execution')
        }
        if (opsCompatibilityToken(ctx) !== entryModeToken) {
          throw new Error('multi-root workspace: the OPS compatibility mode changed during dispatch; refusing the execution')
        }
        const input = rootOpsGuardInput(ctx, resolved, policy, exec, opsProtectionReady(opsState))
        if (input === undefined) {
          throw new Error(`multi-root workspace: the OPS call ${JSON.stringify(exec.name)} cannot be confirmed against a trusted session`)
        }
        const entered = access.feature.enterCall(input)
        if (!entered.ok) {
          throw new Error(opsDispatchDenialMessage(
            { allowed: false, adapted: true, code: entered.error.code, message: entered.error.message },
            rootOpsGuardFacts(exec, policy),
          ))
        }
        const handle = entered.value
        try {
          const modeToken = opsCompatibilityToken(ctx)
          let facts: ConfinedArgv | undefined
          if (resolved.deniedRoots.length > 0) {
            if (process.platform === 'win32') {
              throw new Error('multi-root workspace: OPS worker preparation is not verified on this platform; refusing the call while write boundaries apply')
            }
            assertOpsPosixCacheAdmission(resolved.deniedRoots)
            facts = await opsSandbox
              .restrictedExecution(policy, resolved.deniedRoots, exec.signal, resolved.protectedHome)
            if (facts === undefined || facts.argv.length === 0) {
              throw new Error('multi-root workspace: the restricted runner could not be prepared; refusing the OPS execution')
            }
          }
          assertOpsProtectionOwner(opsState, token)
          if (opsCompatibilityToken(ctx) !== modeToken) {
            throw new Error('multi-root workspace: the OPS compatibility mode changed during dispatch; refusing the execution')
          }
          const store: PreparedDeny = { argvPrefix: facts?.argv ?? [], ops: true, opsState, active: true }
          try {
            return await processDenyStore.run(store, () =>
              facts === undefined
                ? next()
                : decorateProcessOutcome(next(), facts, policy, { stderr: () => store.stderr?.() }))
          } finally {
            store.active = false
          }
        } finally {
          access.feature.completeCall(handle)
        }
      }
      if (ctx.get('multiRootRegistry')?.shared) return await withRegistryAdmission(ctx, policy, 'process', dispatch)
      return await dispatch()
    } finally {
      leaveOpsProtection(opsState)
    }
  }

  aroundTool(ctx, async (exec, next) => {
    const kind = classifyOpsTool(exec.name)
    const access = kind === 'other' || kind === 'publish' ? undefined : rootOpsFeature(ctx)
    if (access === undefined || (!access.status.enabled && !access.status.closed)) {
      if (!ctx.get('multiRootRegistry')?.shared || exec.agent === undefined) return next()
      const policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
      return opsScope.withToolCap(exec.name, () => withRegistryAdmission(ctx, policy, 'process', next), exec.callId)
    }
    if (access.status.closed) {
      const decision = access.feature.guardBeforeBody({ trustedDispatch: true })
      throw new Error(opsDispatchDenialMessage(decision, {
        name: exec.name,
        mode: 'read-only',
        kind,
        background: false,
      }))
    }
    if (exec.agent === undefined) {
      throw new Error(`multi-root workspace: the OPS call ${JSON.stringify(exec.name)} cannot be confirmed against a trusted session`)
    }
    const policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })
    return opsScope.withToolCap(exec.name, () => runOpsDispatch(exec, policy, next), exec.callId)
  })
  // Resolve the policy the same way the upstream consumer does: the spec's own
  // resolved policy wins, the deployment/session resolution is the fallback.
  const policyOf = (spec: PolicyCarryingSpec | undefined): SandboxExecutionPolicy =>
    spec?.sandboxPolicy ?? ctx.sandboxPolicy.resolve()

  /**
   * The confined facts for one Full-access call, or `undefined` when the call
   * needs no confinement (not full-access, and nothing to deny while the
   * registry is the store's authority). An `unavailable` scope authority
   * clamps the call to a primary-root-only profile: the empty deny
   * set a contended or failed registry publishes is not evidence that nothing
   * is restricted. May throw synchronously — `SandboxUnavailableError` from a
   * dialect that cannot express the confinement, which must propagate to the
   * caller, never be swallowed.
   */
  const prepare = (policy: SandboxExecutionPolicy, signal?: AbortSignal): ConfinedArgv | Promise<ConfinedArgv> | undefined => {
    if (policy.mode !== 'danger-full-access') return undefined
    const scope = ctx.multiRootScope.resolve(policy)
    if (scope.authority === 'unavailable') {
      return (ctx.sandbox as MultiRootSandboxProvider).clampedExecution(policy, scope.deniedRoots, signal, scope.primaryRoot)
    }
    if (scope.deniedRoots.length === 0) return undefined
    return (ctx.sandbox as MultiRootSandboxProvider).restrictedExecution(policy, scope.deniedRoots, signal, scope.protectedHome)
  }

  /**
   * Run `body` under the restricted deny context when `prepared` is a prefix —
   * preserving the sync/async shape of the prepared value itself.
   */
  const runDenied = (prepared: ConfinedArgv | Promise<ConfinedArgv>, policy: SandboxExecutionPolicy, body: () => unknown): unknown => {
    const run = (facts: ConfinedArgv): unknown => {
      const store: PreparedDeny = { argvPrefix: facts.argv }
      return processDenyStore.run(store, () =>
        decorateProcessOutcome(body(), facts, policy, { stderr: () => store.stderr?.() }))
    }
    return isThenable(prepared) ? prepared.then(run) : run(prepared)
  }

  /** Metadata for the synthetic package invocation; never a second authority. */
  const callMeta = new WeakMap<Invocation, { readonly policy: SandboxExecutionPolicy; readonly kind: string }>()
  /** Facts for the package operation frame so settled results keep their sandbox stamp. */
  const factsByFrame = new WeakMap<object, ConfinedArgv>()
  const rememberFacts = (facts: ConfinedArgv): void => {
    const frame = activeOperationFrame()
    if (frame !== undefined) factsByFrame.set(frame, facts)
  }
  const prefixOf = (result: ConfinedArgv | Promise<ConfinedArgv>): readonly string[] | Promise<readonly string[]> =>
    isThenable(result)
      ? result.then(facts => { rememberFacts(facts); return facts.argv })
      : (rememberFacts(result), result.argv)

  const resolveFencePolicy = (input: { readonly spec?: unknown; readonly session?: unknown }): SandboxExecutionPolicy => {
    const spec = input.spec as PolicyCarryingSpec | undefined
    if (spec?.sandboxPolicy !== undefined) return spec.sandboxPolicy
    return input.session === undefined
      ? ctx.sandboxPolicy.resolve()
      : ctx.sandboxPolicy.resolve({ session: input.session as Session })
  }

  const resolvePtcInvocation = (input: { readonly spec: PtcRunSpec; readonly tool: string }): Result<Invocation> => {
    const policy = resolveFencePolicy({ spec: input.spec })
    const approval = typeof ctx.multiRootScope.oneShotEscalationActive === 'function' && ctx.multiRootScope.oneShotEscalationActive()
      ? 'root-one-shot-escalation' as Id
      : undefined
    const invocation = fenceInvocation(input.tool, 'ptc', policy.sessionId, approval)
    callMeta.set(invocation, { policy, kind: 'ptc' })
    return ok(invocation)
  }

  const resolveFenceInvocation = (input: ProcessCallContext): Result<Invocation> => {
    const policy = input.policy as unknown as SandboxExecutionPolicy
    const approval = typeof ctx.multiRootScope.oneShotEscalationActive === 'function' && ctx.multiRootScope.oneShotEscalationActive()
      ? 'root-one-shot-escalation' as Id
      : undefined
    const invocation = fenceInvocation(input.entry, input.kind, input.sessionId ?? policy.sessionId, approval)
    callMeta.set(invocation, { policy, kind: input.kind })
    return ok(invocation)
  }

  const sandboxAdapter: ProcessSandboxAdapter = {
    confine(argv, policy, signal) {
      const rootPolicy = policy as unknown as SandboxExecutionPolicy
      // Root behavior: non-shared entries leave workspace-write PTYs to the
      // upstream lane; the shared Registry refreshes confinement under its
      // fresh admission.
      if (ctx.get('multiRootRegistry')?.shared && rootPolicy.mode !== 'danger-full-access') {
        const result = confineInstalled(ctx.sandbox, argv, { ...rootPolicy, mode: rootPolicy.mode }, signal)
        return isThenable(result) ? result.then(confined => ({ ...confined })) : { ...result }
      }
      return { argv }
    },
    restrictedArgvPrefix(policy, deniedRoots, signal, protectedHome) {
      const result = (ctx.sandbox as MultiRootSandboxProvider)
        .restrictedExecution(policy as unknown as SandboxExecutionPolicy, deniedRoots, signal, protectedHome) as ConfinedArgv | Promise<ConfinedArgv>
      return prefixOf(result)
    },
    clampedArgvPrefix(policy, deniedRoots, clampRoot, signal) {
      const result = (ctx.sandbox as MultiRootSandboxProvider)
        .clampedExecution(policy as unknown as SandboxExecutionPolicy, deniedRoots, signal, clampRoot) as ConfinedArgv | Promise<ConfinedArgv>
      return prefixOf(result)
    },
  }

  const innerEnforcement = createEnforcement({
    authority: {
      async admit(invocation) {
        return ok<Admission>({
          call: invocation.call,
          stamps: [],
          snapshot: '0'.repeat(64) as unknown as Hash,
          rights: [],
          deny: [],
        })
      },
    },
    resolveScope: input => {
      const meta = callMeta.get(input.invocation)
      const policy = meta?.policy ?? ctx.sandboxPolicy.resolve()
      return ok(executionScopeOf(ctx.multiRootScope.resolve(policy), policy))
    },
  })

  // The package fence owns the operation frame and process/PTY/PTC wrappers;
  // the root Registry admission wraps that frame so the root scope, ledger and
  // OPS protection remain the one authorization source.
  const enforcement: ExecutionEnforcement = {
    ...innerEnforcement,
    async withOperation(invocation, budget, body) {
      const meta = callMeta.get(invocation)
      const policy = meta?.policy ?? ctx.sandboxPolicy.resolve()
      const run = () => innerEnforcement.withOperation(invocation, budget, body)
      if (ctx.get('multiRootRegistry')?.shared) {
        return await withRegistryAdmission(ctx, policy, meta?.kind === 'pty' ? 'pty' : 'process', run)
      }
      return await run()
    },
  }

  const fenceOptions = (): Omit<ProcessFenceOptions, 'enforcement'> => ({
    sandbox: sandboxAdapter,
    resolvePolicy: resolveFencePolicy as ProcessFenceOptions['resolvePolicy'],
    resolveInvocation: resolveFenceInvocation,
    resolvePtcInvocation,
    resolveSession: sessionId => ctx.get('sessions')?.get(sessionId as SessionId),
    // Root's marker contract is presence + live session ownership (the PTY id
    // is unique per terminal, not necessarily equal to the session id).
    verifyPtyMarker: () => true,
    agentPtyMarker: AGENT_PTY_MARKER,
    // Root admission is the Registry operation and the publication ledger; the
    // package fence still validates confinement prefixes and scope roots.
    requireAdmission: false,
  })
  const createFence = (ptcHost?: PtcHost) => createProcessFence({
    enforcement,
    ...fenceOptions(),
    ...(ptcHost === undefined ? {} : { ptcHost }),
  })

  // The synchronous seam every confined-capable spawn crosses. The store is
  // set ONLY around a consumer call that already paid for the restricted
  // profile, so other spawns stay untouched — a nesting consumer can only ever
  // narrow, matching the tool-cap rule.
  ctx.inject(['subprocess'], (scope: Context) => {
    const opsState = opsScope.opsProtection
    const subprocess = scope.get('subprocess') as typeof scope.subprocess
    if (subprocess === undefined) return
    const baseSpawnTerminal = typeof subprocess.spawnTerminal === 'function' ? subprocess.spawnTerminal : undefined
    const fence = createFence()
    scope.effect(() => {
      const restoreSpawn = wrapMethod(scope.get('subprocess') as typeof scope.subprocess, 'spawn', original => function (
        this: unknown,
        spec: SubprocessSpawnSpec,
      ) {
        const store = processDenyStore.getStore()
        if (store?.active === false) {
          throw new Error(store.ops === true
            ? 'multi-root workspace: the OPS execution domain has expired'
            : 'multi-root workspace: the process execution domain has expired')
        }
        if (store?.ops === true && store.opsState !== opsState) {
          throw new Error('multi-root workspace: the OPS execution domain has expired')
        }
        const admissionScope = store?.ops === true ? opsScope : scope.multiRootScope
        if (admissionScope.admissionRequired && admissionScope.hasAdmission() && !admissionScope.admissionPathsValid()) {
          throw new Error('multi-root workspace: an admitted root was redirected before process launch')
        }
        let argv = spec.argv
        if (store?.ops === true) {
          const prefix = store.argvPrefix
          if (hasConfinedProfile(spec.argv)) {
            const matches = spec.argv.length > prefix.length && prefix.every((segment, index) => spec.argv[index] === segment)
            if (!matches) {
              throw new Error("multi-root workspace: a confined spawn inside an OPS execution domain must carry this domain's own profile")
            }
          } else {
            argv = [...prefix, ...spec.argv]
          }
          if (opsScope.admissionRequired && (hasConfinedProfile(spec.argv) || prefix.length > 0)
            && !opsScope.permitsOperationProfile(argv)) {
            throw new Error('multi-root workspace: a confined spawn requires a profile from this live admission')
          }
        } else {
          argv = store === undefined ? spec.argv : [...store.argvPrefix, ...spec.argv]
          if (scope.multiRootScope.admissionRequired && (store !== undefined || hasConfinedProfile(argv))
            && !scope.multiRootScope.permitsProfile(argv)) {
            throw new Error('multi-root workspace: a confined spawn requires a profile from this live admission')
          }
        }
        const launch = () => original.call(this, argv === spec.argv ? spec : { ...spec, argv })
        // Only the prepared domain or a profile minted inside a live admission
        // earns the OPS protection window's launch permit; a ledger mint still
        // launches unadmitted — just unattributed, so the scope guard refuses
        // it while OPS roots are denied.
        const handle = store !== undefined || admissionScope.admissionRequired && admissionScope.permitsOperationProfile(argv)
          ? withOpsSpawnPermit(opsState, launch) : launch()
        if (store === undefined) return handle
        // `collected.stderr.readFrom(0)` is cursor-free — a live shell handle's
        // only settle-time window into the denial text the executor's own
        // `onProcessDone` would see. The last confined spawn wins; execute-style
        // entries launch exactly one.
        const stderr = object(handle) && object(handle.collected) && object(handle.collected.stderr)
          && typeof handle.collected.stderr.readFrom === 'function'
          ? handle.collected.stderr as { readFrom(fromByte: number): { text: string } }
          : undefined
        if (stderr !== undefined) store.stderr = () => {
          try { return stderr.readFrom(0).text } catch { return undefined }
        }
        return handle
      })
      // The inner wrapper sits inside the package fence and re-checks the
      // admitted roots after async profile preparation. The outer wrapper
      // preserves the exact legacy agent/user and non-shared workspace-write
      // decisions before the package fence is entered.
      let restoreInnerTerminal: () => void = () => undefined
      if (baseSpawnTerminal !== undefined) {
        restoreInnerTerminal = wrapMethod(subprocess, 'spawnTerminal', original => async function (
          this: unknown,
          spec: SubprocessTerminalSpawnSpec,
        ) {
          const ptySessionId = spec.env?.DSH_PTY_SESSION_ID
          if (ptySessionId !== undefined && ptySessionId !== ''
            && ctx.get('multiRootRegistry')?.shared
            && ctx.multiRootScope.hasAdmission()
            && !ctx.multiRootScope.admissionPathsValid()) {
            throw new Error('an admitted terminal root was redirected')
          }
          return await original.call(this, spec)
        })
      }
      const restorePackage = fence.wrapSubprocess(subprocess as unknown as Parameters<typeof fence.wrapSubprocess>[0])
      let restoreOuterTerminal: () => void = () => undefined
      if (baseSpawnTerminal !== undefined) {
        restoreOuterTerminal = wrapMethod(subprocess, 'spawnTerminal', original => async function (
          this: unknown,
          spec: SubprocessTerminalSpawnSpec,
        ) {
          const ptySessionId = spec.env?.DSH_PTY_SESSION_ID
          if (ptySessionId === undefined || ptySessionId === '') return await baseSpawnTerminal.call(this, spec)
          const sessionId = spec.env?.DSH_SESSION_ID
          const session = sessionId === undefined || sessionId === ''
            ? undefined
            : ctx.get('sessions')?.get(sessionId as SessionId)
          if (session === undefined) {
            if (!ctx.multiRootScope.hasActiveDenyRoots()) return await baseSpawnTerminal.call(this, spec)
            throw new Error(
              'multi-root workspace: agent terminal spawn carries a session marker that does not resolve '
              + `to a live session (${JSON.stringify(sessionId ?? ptySessionId)}), and explicit read-only roots are `
              + 'or may be registered — refusing to spawn an unconfined terminal',
            )
          }
          const policy = ctx.sandboxPolicy.resolve({ session })
          if (!ctx.get('multiRootRegistry')?.shared && policy.mode !== 'danger-full-access') {
            return await baseSpawnTerminal.call(this, spec)
          }
          return await original.call(this, spec)
        })
      }
      return async () => {
        await drainOpsProtection(opsState)
        restoreOuterTerminal()
        restorePackage()
        restoreInnerTerminal()
        restoreSpawn()
      }
    })

    const token = claimOpsProtection(opsState)
    scope.effect(() => async () => {
      revokeOpsProtection(opsState, token)
      await drainOpsProtection(opsState)
    })
  })

  /**
   * Root-specific result adaptation around the package shell wrapper: the
   * package fence owns admission, prefix preparation and spawn validation;
   * this preserves the root's captured-stderr sandbox stamp for Full-access
   * restricted executions (OPS keeps its own `aroundTool` decoration).
   */
  const decorateAsyncShell = (original: (...args: unknown[]) => unknown) => async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const spec = args[0] as PolicyCarryingSpec | undefined
    const policy = policyOf(spec)
    if (processDenyStore.getStore()?.ops === true) return await original.apply(this, args)
    const frame = activeOperationFrame()
    const facts = frame === undefined ? undefined : factsByFrame.get(frame)
    if (facts === undefined) return await original.apply(this, args)
    const store: PreparedDeny = { argvPrefix: [], active: true }
    try {
      const result = await processDenyStore.run(store, () => original.apply(this, args))
      return decorateProcessOutcome(result, facts, policy, { stderr: () => store.stderr?.() })
    } finally {
      store.active = false
    }
  }

  /**
   * Legacy synchronous shell entries keep their exact root behavior: a shared
   * Registry grants only the primary-root fallback, and Full-access profile
   * preparation stays synchronous around the call.
   */
  const wrapLegacySyncShell = (original: (...args: unknown[]) => unknown) => function (
    this: unknown,
    ...args: unknown[]
  ) {
    const spec = args[0] as PolicyCarryingSpec | undefined
    const policy = policyOf(spec)
    const run = () => {
      const prepared = prepare(policy, spec?.signal)
      if (prepared === undefined) return original.apply(this, args)
      return runDenied(prepared, policy, () => original.apply(this, args))
    }
    const registry = ctx.get('multiRootRegistry')
    if (registry?.shared) {
      if (!ctx.multiRootScope.hasAdmission()) return registry.withPrimaryOperation(policy, run)
    }
    return run()
  }

  // `run_code` — the package PTC fence owns admission and persistent-owner
  // lifecycle; the root wrapper keeps the Full-access restricted store around
  // the original runtime call so its worker launch stays confined too.
  const wrapPtcEntry = (original: (...args: unknown[]) => unknown) => function (
    this: unknown,
    ...args: unknown[]
  ) {
    const spec = args[0] as PolicyCarryingSpec | undefined
    const policy = policyOf(spec)
    const run = () => {
      const prepared = prepare(policy, spec?.signal)
      if (prepared === undefined) return original.apply(this, args)
      return runDenied(prepared, policy, () => original.apply(this, args))
    }
    return run()
  }

  // The bash / pwsh tool executors. Which execute-style entries the mounted
  // service actually carries is a per-release shape — `compat/process-entrypoints`
  // answers it structurally (a version string is never probed).
  ctx.inject(['shell'], (scope: Context) => {
    const shell = scope.get('shell') as PolicyEntrypoint | undefined
    if (shell === undefined) return
    const fence = createFence()
    scope.effect(() => {
      const restores: Array<() => void> = []
      for (const key of shellEntrypoints(shell)) {
        const record = shell as unknown as Record<ProcessEntrypoint, unknown>
        const original = record[key]
        if (typeof original !== 'function') continue
        const inner = isAsyncProcessEntry(original)
          ? decorateAsyncShell(original as (...args: unknown[]) => unknown)
          : wrapLegacySyncShell(original as (...args: unknown[]) => unknown)
        restores.push(wrapMethod(
          shell as unknown as Record<ProcessEntrypoint, (...args: unknown[]) => unknown>,
          key,
          () => inner,
        ))
        restores.push(fence.wrapShell(shell as unknown as Record<string, unknown>, key))
      }
      return () => { for (const restore of restores.reverse()) restore() }
    })
  })

  // `run_code` — the PTC runtime spawns its Node worker through the same
  // subprocess seam and carries the resolved policy on the spec. The package
  // PTC fence owns admission and persistent-owner binding over a plain
  // facade; the root bridge keeps the Cordis service call path and the
  // Full-access restricted store around the actual runtime invocation.
  ctx.inject(['ptcRuntime'], (scope: Context) => {
    const runtime = scope.get('ptcRuntime') as Record<string, unknown> | undefined
    if (runtime === undefined || typeof runtime.run !== 'function') return
    const baseRun = runtime.run as (this: unknown, ...args: unknown[]) => unknown
    const baseRelease = typeof runtime.release === 'function'
      ? runtime.release as (this: unknown, owner: unknown) => unknown
      : undefined
    interface PtcTarget {
      run(...args: unknown[]): unknown
      release?(owner: unknown): unknown
    }
    const target: PtcTarget = {
      run(...args: unknown[]) {
        return baseRun.apply(runtime, args)
      },
      ...(baseRelease === undefined ? {} : {
        release(owner: unknown) {
          return baseRelease.call(runtime, owner)
        },
      }),
    }
    const targetRelease = target.release
    const host: PtcHost = {
      runtime: target,
      async run(spec) {
        return await target.run(spec)
      },
      ...(targetRelease === undefined
        ? {}
        : { release: async (owner: object) => { await targetRelease.call(target, owner) } }),
      supportsPrivateOwnerIsolation: targetRelease !== undefined,
    }
    const fence = createFence(host)
    scope.effect(() => {
      const restores: Array<() => void> = []
      restores.push(wrapMethod(
        target as unknown as Record<string, (this: unknown, ...args: unknown[]) => unknown>,
        'run',
        original => wrapPtcEntry(original),
      ))
      restores.push(fence.wrapPtcRuntime(target as unknown as Record<string, unknown>, 'run'))
      restores.push(wrapMethod(
        runtime as Record<string, (this: unknown, ...args: unknown[]) => unknown>,
        'run',
        () => function (this: unknown, ...args: unknown[]) { return target.run(...args) },
      ))
      if (targetRelease !== undefined) {
        restores.push(wrapMethod(
          runtime as Record<string, (this: unknown, ...args: unknown[]) => unknown>,
          'release',
          () => function (this: unknown, owner: unknown) {
            return target.release === undefined ? targetRelease.call(target, owner) : target.release.call(target, owner)
          },
        ))
      }
      return () => { for (const restore of restores.reverse()) restore() }
    })
  })

  // Foreign services that compose `ctx.sandbox.confine` + `ctx.subprocess.spawn`
  // on their own code paths — the upstream experimental forge bundle's panel
  // and worktree service (`compat/forge-entrypoints.ts` owns the per-release
  // service/key inventory and the session probe). Their async public entries
  // get the same ordered admission the wrapped executors receive; entries
  // unreachable from here (background inspections, async generators, isolated
  // mounts) stay covered by the minted-profile ledger instead. `ctx.inject`
  // never fires for a service nobody mounted, so these hooks cost nothing
  // without the bundle. A key the mounted service exposes but cannot take a
  // wrapper — a getter-only property rather than a plain method — is skipped
  // with a warning rather than failing the whole hook.
  const admitCalls = (service: string, keys: readonly string[]): void => {
    ctx.inject([service], (scope: Context) => {
      const target = scope.get(service) as Record<string, unknown> | undefined
      if (target === undefined) return
      for (const key of keys) {
        try {
          if (!isAsyncProcessEntry(target[key])) {
            if (key in target) ctx.logger.warn(`multi-root workspace: foreign process entry ${service}.${key} exists but is not wrappable and stays outside the admission; any confined spawn it performs relies on the ledger`)
            continue
          }
          scope.effect(() => wrapMethod(
            target as Record<string, (this: unknown, first: unknown, ...rest: unknown[]) => unknown>,
            key,
            original => async function (this: unknown, first: unknown, ...rest: unknown[]) {
              const session = sessionOf(first)
              if (session === undefined) return original.call(this, first, ...rest)
              const policy = ctx.sandboxPolicy.resolve({ session })
              // An admission that cannot be acquired (registry unreachable or
              // disposed) must not fail a call that may not spawn at all: run
              // it unadmitted, where any confined mint falls back to the
              // clamped-ledger degrade. Errors thrown BY the call propagate.
              let ran = false
              try {
                return await withRegistryAdmission(ctx, policy, 'process', () => {
                  ran = true
                  return original.call(this, first, ...rest)
                })
              } catch (error: unknown) {
                if (ran) throw error
                ctx.logger.warn(`multi-root workspace: admission for ${service}.${key} is unavailable; running unadmitted: `
                  + `${error instanceof Error ? error.message : String(error)}`)
                return original.call(this, first, ...rest)
              }
            },
          ))
        } catch (error: unknown) {
          ctx.logger.warn(`multi-root workspace: foreign process entry ${service}.${key} is not wrappable: `
            + `${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
  }
  for (const { service, keys } of FORGE_PROCESS_SERVICES) admitCalls(service, keys)
}
