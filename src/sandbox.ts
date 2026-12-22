/**
 * `MultiRootSandboxProvider`: the kernel-sandbox dialect provider mounted as
 * `ctx.sandbox`.
 *
 * Every confined execution in this composition funnels through `confine()` —
 * the bash executor wraps `['bash','-c',command]`, and the terminal backend
 * wraps its PTY spawn argv — so widening the grant here is what gives bash, PTY,
 * and the fs fence one and the same root set (requirement `13`). The bash
 * executor itself is therefore left upstream: it never computes roots.
 *
 * The dialect adaptation itself lives in the accepted package execution
 * Enhanced sandbox provider. This root class supplies only the live root
 * projection (the `MultiRootScopeService` snapshot), the upstream `confine`
 * base, the root Windows runner path, the root mint ledger stamp, and the
 * public host vocabulary (`SandboxUnavailableError`, sync/async shape).
 *
 * 1. with no additional roots, or under any mode other than `workspace-write`,
 *    the upstream result is returned ELEMENT FOR ELEMENT — same argv, same
 *    `enforcement`, same `denialSignatures`, same `runnerFailureRules`;
 * 2. `enforcement`, `denialSignatures`, and `runnerFailureRules` are NEVER
 *    recomputed here, even when the argv is widened — the bash executor derives
 *    its denial and enforcement reporting from them;
 * 3. only `argv` may differ, and a dialect whose shape cannot be extended fails
 *    loudly (`SandboxUnavailableError`) instead of silently confining to the
 *    primary root alone.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/sandbox
 */

import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, ConfinedSandboxMode, SandboxExecutionPolicy, SandboxMode, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import type { Config } from '@deepseek-ai/dsh-sandbox-local'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import {
  createWorkspaceKey,
  effectiveAccess,
  type Id as DomainId,
  type Platform as DomainPlatform,
  type ScopeRow as DomainScopeRow,
  type StoreId as DomainStoreId,
  type WorkspaceKey as DomainWorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  createEnhancedSandboxProvider,
  type EnhancedConfinementErrorContext,
  type EnhancedSandboxOptions,
  type EnhancedSandboxProvider,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { createExecutionScope, type ExecutionScope } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type {} from './compat.ts'
import { mapConfined, widenConfined } from './compat/sandbox-confine.ts'
import type { UpstreamConfined } from './compat/sandbox-confine.ts'
import { brandMultiRootProvider } from './providers.ts'
import type {} from './scope.ts'
import type { FilesystemScope, MintStamp } from './scope.ts'

export type { Config }

function sandboxPlatform(): DomainPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

/** A valid workspace key for the sandbox projection; the key is never persisted. */
function sandboxKey(primaryRoot: string): DomainWorkspaceKey {
  const store = 'multi-root-sandbox' as DomainStoreId
  const created = createWorkspaceKey(store, primaryRoot)
  if (created.ok) return created.value
  const fallback = createWorkspaceKey(store, '/')
  return fallback.ok ? fallback.value : { store, primarySpelling: '/' }
}

/** Project one live root scope into the execution package's frozen scope. */
function executionScopeOf(scope: FilesystemScope, policy: { readonly mode: SandboxMode }): ExecutionScope {
  const roots: DomainScopeRow[] = scope.roots.map(root => ({
    id: root.id as unknown as DomainId,
    path: root.path,
    access: root.access,
    effective: effectiveAccess(root.access, 'enhanced', policy.mode),
    ...(root.alias === undefined ? {} : { alias: root.alias }),
  }))
  return createExecutionScope({
    key: sandboxKey(scope.primaryRoot),
    primaryRoot: scope.primaryRoot,
    roots,
    writableRoots: scope.writableRoots,
    deniedRoots: scope.deniedRoots,
    authority: scope.authority,
    mode: 'enhanced',
    sessionMode: policy.mode,
    platform: sandboxPlatform(),
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
  })
}

/** The root plugin's standalone Windows runner, resolved beside this module. */
function rootWindowsRunnerPath(): string {
  return fileURLToPath(new URL('./windows-runner.js', import.meta.url))
}

/** Preserve the host's exact `SandboxUnavailableError` class and wording. */
function mapConfinementError(context: EnhancedConfinementErrorContext): Error {
  const mode = context.mode as ConfinedSandboxMode
  const detail = context.error instanceof Error ? context.error.message : String(context.error ?? '')
  const writable = (context.writableRoots ?? []).join(', ')
  const denied = (context.deniedRoots ?? []).join(', ')
  switch (context.kind) {
    case 'widen':
      return new SandboxUnavailableError(
        mode,
        `multi-root workspace: cannot apply the additional workspace roots (writable: [${writable}], `
        + `denied: [${denied}]) under the primary root ${context.primaryRoot ?? ''} — ${detail}`,
      )
    case 'restrict':
      return new SandboxUnavailableError(
        mode,
        `multi-root workspace: cannot confine an ambient execution away from the denied roots `
        + `[${denied}] — ${detail}`,
      )
    case 'clamp':
      return new SandboxUnavailableError(
        mode,
        'multi-root workspace: cannot limit an execution to the primary root '
        + `while the registry authority is unavailable — ${detail}`,
      )
    case 'probe':
      return new SandboxUnavailableError(mode, context.message)
  }
}

/**
 * Local process-sandbox provider over the multi-root scope. Registers as
 * `ctx.sandbox`; the runner chain, probing, denial dialects, and Windows ACL
 * grant mechanics stay the upstream implementation's.
 */
export class MultiRootSandboxProvider extends LocalSandboxProvider {
  // `multiRootCompat` is deliberately absent: widening is scope-driven, and on
  // a release the contract has not verified the gated registry can never
  // populate the scope, so this provider degenerates to the upstream one.
  // Injecting the gate here would instead leave `ctx.sandbox` unprovided — and
  // take `ctx.shell`, `permissionPresets` and every fs-dependent row down with it
  // — which is a far louder failure than the documented "plugin not installed"
  // degradation (see src/compat.ts).
  static inject = ['sandboxPolicy', 'multiRootScope']
  private readonly enhanced: EnhancedSandboxProvider

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    // The conflict gate (`multiRootProviders`) verifies this brand rather than
    // `instanceof`, so a duplicated install still identifies the provider.
    brandMultiRootProvider(this, 'sandbox')
    const base: EnhancedSandboxOptions['base'] = (argv, policy, signal) => {
      // Read the prototype method at call time so test/release spies installed
      // after construction still observe the upstream call, exactly as `super`.
      const upstream = LocalSandboxProvider.prototype.confine as unknown as (
        this: LocalSandboxProvider,
        argv: readonly string[],
        policy: SandboxPolicy,
        signal?: AbortSignal,
      ) => UpstreamConfined
      return upstream.call(this, argv, policy as unknown as SandboxPolicy, signal) as unknown as ReturnType<EnhancedSandboxOptions['base']>
    }
    this.enhanced = createEnhancedSandboxProvider({
      base,
      platform: sandboxPlatform(),
      windowsRunnerPath: rootWindowsRunnerPath(),
      resolveFallbackScope: policy => executionScopeOf(this.ctx.multiRootScope.resolve(policy as unknown as SandboxExecutionPolicy), policy),
      preserveBaseShape: true,
      probeEmptyRestricted: true,
      mapConfinementError,
    })
  }

  /** Map a package result to the installed upstream shape and record the root mint. */
  private rememberMinted(result: unknown, mint: MintStamp): UpstreamConfined {
    return mapConfined(result as unknown as UpstreamConfined, facts => {
      this.ctx.multiRootScope.rememberProfile(facts.argv, mint)
      return facts
    }) as UpstreamConfined
  }

  /**
   * Wrap `argv` so it executes confined under `policy` on this host, granting
   * the scope's additional roots inside the SAME dialect profile.
   * @param argv - the exact argv the caller is about to spawn.
   * @param policy - the file-effect policy this execution runs under.
   * @param signal - cancellation, forwarded to releases that accept it.
   * @returns the argv to spawn instead, plus the selected backend's facts.
   */
  override confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): UpstreamConfined {
    // Snapshot once at dispatch. A workspace-write call with unknown denies
    // must not inherit the shared temp grants either.
    const scope = this.ctx.multiRootScope.resolve(policy)
    // The mint's authorization basis is this dispatch instant; an asynchronous
    // probe that completes after a real publication must not re-stamp it. The
    // ledger only accepts primary-bounded forms: an unavailable scope mints
    // the clamp (workspace-write) or the read-only skeleton; anything else —
    // including an ambient upstream result — stays frame-bound or dies.
    const mint = this.ctx.multiRootScope.captureMint(scope.authority !== 'unavailable' ? 'ambient'
      : policy.mode === 'read-only' ? 'read-only' : policy.mode === 'workspace-write' ? 'clamped' : 'ambient')
    const remember = (facts: ConfinedArgv): ConfinedArgv => { this.ctx.multiRootScope.rememberProfile(facts.argv, mint); return facts }
    if (policy.mode === 'workspace-write' && scope.authority === 'unavailable') {
      const prefix = this.clampedExecution(policy, scope.deniedRoots, signal, scope.primaryRoot)
      return widenConfined(() => prefix, facts => remember({ ...facts, argv: [...facts.argv, ...argv] }), argv, policy, signal)
    }
    const result = this.enhanced.confine(argv, policy, signal)
    return mapConfined(result as unknown as UpstreamConfined, facts => remember(facts)) as UpstreamConfined
  }

  /**
   * The argv prefix that confines an ambient-writable execution to everything
   * EXCEPT `deniedRoots` — the `danger-full-access` + explicit `read-only` cell.
   * @param policy - the caller's policy.
   * @param deniedRoots - canonical roots this execution must not write.
   * @param signal - cancellation, forwarded to releases that accept it.
   * @param protectedHome - diagnostics label: which deny root is the protected `$DSH_HOME`.
   * @returns the argv prefix, ending at the `--` separator.
   */
  restrictedArgvPrefix(
    policy: SandboxExecutionPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    protectedHome?: string,
  ): readonly string[] | Promise<readonly string[]> {
    const result = this.restrictedExecution(policy, deniedRoots, signal, protectedHome)
    return mapConfined(result, confined => confined.argv)
  }

  /** Full-access restriction and the actual selected backend's diagnostics. */
  restrictedExecution(
    policy: SandboxExecutionPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    protectedHome?: string,
  ): UpstreamConfined {
    // Ambient-minus-denies is not a ledger form: without a live admission this
    // mint must not launch — `prepare` and OPS callers always hold a frame.
    const mint = this.ctx.multiRootScope.captureMint('ambient')
    const result = this.enhanced.restrictedExecution(policy, deniedRoots, signal, protectedHome)
    return this.rememberMinted(result, mint)
  }

  /**
   * Limit an execution with unknown registry authority to the primary root.
   * @param policy - the caller's execution policy.
   * @param deniedRoots - known negative boundaries, including protected home.
   * @param signal - cancellation forwarded to upstream.
   * @param clampRoot - the primary root already resolved for this operation.
   * @returns the confined prefix ending at `--`, without the caller's command.
   */
  clampedExecution(
    policy: SandboxExecutionPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    clampRoot = this.ctx.multiRootScope.resolve(policy).primaryRoot,
  ): UpstreamConfined {
    const mint = this.ctx.multiRootScope.captureMint('clamped')
    const result = this.enhanced.clampedExecution(policy, deniedRoots, signal, clampRoot)
    return this.rememberMinted(result, mint)
  }
}

export default MultiRootSandboxProvider
