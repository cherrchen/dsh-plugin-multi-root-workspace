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
  readonly environment?: unknown
}

/**
 * Refuse a call the runtime resolved to a non-local execution environment.
 * Upstream environment tools run their backend entirely outside this plugin's
 * `ctx.fs`/`ctx.sandbox`/subprocess fence, so the workspace guarantees cannot
 * be proven for them; the dispatch fails closed instead of being localized.
 * The parameter stays `object` because releases before the environment API
 * type `exec` without the field entirely.
 * @param exec - the dispatch view carrying the resolved target, if any.
 * @returns the refusal message, or undefined for a local or untargeted call.
 */
export function nativeToolEnvironmentRefusal(exec: object): string | undefined {
  return 'environment' in exec && exec.environment !== undefined ? 'multi-root workspace: DSH tool environments do not use the workspace fence; switch tool execution back to the local host' : undefined
}

export function aroundTool(ctx: Context, listener: (exec: ToolCaller, next: () => Promise<unknown>) => Promise<unknown>): void {
  // Stable subset of the public waterfall. Older releases have no event type
  // declaration, and no dispatch of it; registration there is inert.
  const on = ctx.on as unknown as (name: string, callback: typeof listener, options?: { global?: boolean }) => unknown
  on.call(ctx, 'tools/execute', listener, { global: true })
}
