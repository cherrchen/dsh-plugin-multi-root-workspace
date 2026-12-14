/** The around-dispatch seam is optional on older hosts; do not import their tool runtime. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

export interface ToolCaller {
  readonly agent?: Agent
  readonly callId: string
  readonly name: string
  readonly arguments?: unknown
  readonly signal?: AbortSignal
  readonly parent?: unknown
  readonly token?: object
  /** Execution target spelling from `0.3.0`, which renamed the seam from "environment" to "host". */
  readonly host?: unknown
  /** Execution target spelling through `0.2.3`; `0.3.0` removed it. */
  readonly environment?: unknown
}

/** The execution target one record carries under either supported spelling. */
function executionTargetOf(record: object): unknown {
  const candidate = record as { readonly host?: unknown; readonly environment?: unknown }
  return candidate.host ?? candidate.environment
}

/**
 * Whether one dispatch record resolved a non-local execution target, directly
 * or through the enclosing program execution it inherits from.
 * @param exec - the dispatch record.
 * @returns whether the record targets a machine other than this one.
 */
function hasNonLocalExecutionTarget(exec: object): boolean {
  if (executionTargetOf(exec) !== undefined) return true
  const parent = (exec as { readonly parent?: unknown }).parent
  return typeof parent === 'object' && parent !== null && executionTargetOf(parent) !== undefined
}

/**
 * Refuse a call the runtime resolved to a non-local execution host.
 * Upstream exec-host tools run their backend entirely outside this plugin's
 * `ctx.fs`/`ctx.sandbox`/subprocess fence, so the workspace guarantees cannot
 * be proven for them; the dispatch fails closed instead of being localized.
 *
 * The probe accepts BOTH field spellings on purpose. `0.3.0` renamed the
 * execution target from "environment" to "host" (`ToolDefinition.host`,
 * `ToolExecution.host`, `ToolCallParent.host`); a probe that only knew the
 * older spelling would find no target on the newer releases and silently stop
 * refusing them, turning a fail-closed boundary into a fail-open one.
 * The parameter stays `object` because releases before either field type
 * `exec` without it entirely.
 * @param exec - the dispatch view carrying the resolved target, if any.
 * @returns the refusal message, or undefined for a local or untargeted call.
 */
export function nativeToolEnvironmentRefusal(exec: object): string | undefined {
  return hasNonLocalExecutionTarget(exec)
    ? 'multi-root workspace: DSH tool execution hosts do not use the workspace fence; switch tool execution back to the local host'
    : undefined
}

export function aroundTool(ctx: Context, listener: (exec: ToolCaller, next: () => Promise<unknown>) => Promise<unknown>): void {
  // Stable subset of the public waterfall. Older releases have no event type
  // declaration, and no dispatch of it; registration there is inert.
  const on = ctx.on as unknown as (name: string, callback: typeof listener, options?: { global?: boolean }) => unknown
  on.call(ctx, 'tools/execute', listener, { global: true })
}
