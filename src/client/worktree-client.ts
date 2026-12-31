/**
 * The worktree prompt client: the Connection RPC calls the overlay uses.
 *
 * Kept beside the panel client rather than merged into it: the worktree
 * endpoints have their own strict schemas and their own long-poll lifetime,
 * and the panel client's typed surface must keep promising only roots calls.
 *
 * The second revision of the trigger model (ADR-0039 第二十次修订) gives this
 * client exactly three automatic roles, and no way to auto-open the Dialog:
 *
 * - `prompt(..., { fresh: true })` — the one read-only check a session
 *   activation performs;
 * - `seen(...)` — claim the candidates the notice listed;
 * - `snooze(...)` — record a reminder delay (the Dialog's permanent option
 *   uses `resolve(..., 'dismiss', { dontRemind: true })` instead).
 *
 * The Dialog's long poll starts only after the operator pressed "View".
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/client/worktree-client
 */

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import {
  PANEL_CHANNEL,
  parseErrorView,
  parseWorktreeCleanupView,
  worktreePromptAnswerSchema,
  worktreeResetAnswerSchema,
  worktreeResolveAnswerSchema,
  worktreeSeenAnswerSchema,
  worktreeWaitViewSchema,
  type WorktreeCleanupView,
  type WorktreePromptAnswerView,
  type WorktreePromptView,
  type WorktreePromptWaitView,
  type WorktreeResetAnswerView,
  type WorktreeResolveAnswerView,
  type WorktreeResolvedView,
  type WorktreeAccessEntry,
  type WorktreeSeenAnswerView,
  type WorktreeSkippedView,
  type WorktreeSnoozeChoice,
} from '../contract.ts'
import { changeNotice, PanelError, stoppedBatch } from './panel-client.ts'

type ChannelResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown }

/** The one automatic check's query knob; `false`/omitted is the Dialog list. */
export interface WorktreePromptQuery {
  /** Ask only for candidates not yet offered and not snoozed (no side effects). */
  readonly fresh?: boolean
}

/** The non-add outcomes a confirmation may carry. */
export interface WorktreeResolveOptions {
  /** `dismiss` only: persist the workspace-wide "do not suggest" decision. */
  readonly dontRemind?: boolean
  /** `snooze` only: the reminder delay the operator picked. */
  readonly snooze?: WorktreeSnoozeChoice
  /** `add` only: per-row grants; omitted ids keep `inherit`. */
  readonly accesses?: readonly WorktreeAccessEntry[]
}

/** The callable face the prompt overlay receives. */
export interface WorktreeClient {
  /** One read-only view: `fresh` for the automatic check, otherwise the full list. */
  prompt(sessionId: string, query?: WorktreePromptQuery, signal?: AbortSignal): Promise<WorktreePromptAnswerView>
  /** Claim the candidates the notice showed (Host memory; idempotent). Batched at the request cap. */
  seen(sessionId: string, promptIds: readonly string[], signal?: AbortSignal): Promise<WorktreeSeenAnswerView>
  /** Long-poll the Dialog's visible list. */
  wait(sessionId: string, seen: { seenViewRevision?: string }, signal?: AbortSignal): Promise<WorktreePromptWaitView>
  /** Confirm (`add`), ignore (`dismiss`) or delay (`snooze`) the selected ids. Batched at the request cap. */
  resolve(sessionId: string, promptIds: readonly string[], action: 'add' | 'dismiss' | 'snooze', options?: WorktreeResolveOptions, signal?: AbortSignal): Promise<WorktreeResolveAnswerView>
  /** Record a reminder delay; the host derives the discovery keys. Batched at the request cap. */
  snooze(sessionId: string, promptIds: readonly string[], choice: WorktreeSnoozeChoice, signal?: AbortSignal): Promise<WorktreeResolveAnswerView>
  /** Clear every prompt decision of the workspace (explicit operator action). */
  reset(sessionId: string, signal?: AbortSignal): Promise<WorktreeResetAnswerView>
  /** Clean up tracked B roots whose directories are confirmed missing. */
  cleanup(sessionId: string, rootIds: readonly string[], signal?: AbortSignal): Promise<WorktreeCleanupView>
}

/**
 * Build the prompt client over a Connection handle.
 * @param connection - the client Connection service.
 * @returns the client, with transport failures normalized to PanelError.
 */
export function createWorktreeClient(connection: ConnectionHandle): WorktreeClient {
  return {
    async wait(sessionId, seen, signal) {
      return parse(worktreeWaitViewSchema, await call(connection, 'worktreePromptWait', { sessionId, ...seen }, signal), 'the worktree wait answer')
    },
    async prompt(sessionId, query, signal) {
      return parse(worktreePromptAnswerSchema, await call(connection, 'worktreePrompt', {
        sessionId,
        ...(query?.fresh === true ? { fresh: true } : {}),
      }, signal), 'the worktree prompt answer')
    },
    async seen(sessionId, promptIds, signal) {
      let seen = 0
      for (const batch of promptBatches(promptIds)) {
        if (signal?.aborted) break
        const answer = parse(worktreeSeenAnswerSchema, await call(connection, 'worktreePromptSeen', {
          sessionId, promptIds: batch,
        }, signal), 'the worktree seen answer')
        seen += answer.seen
      }
      return { seen }
    },
    async resolve(sessionId, promptIds, action, options, signal) {
      return resolveBatched(connection, sessionId, promptIds, action, options, signal)
    },
    async snooze(sessionId, promptIds, choice, signal) {
      return resolveBatched(connection, sessionId, promptIds, 'snooze', { snooze: choice }, signal)
    },
    async reset(sessionId, signal) {
      return parse(worktreeResetAnswerSchema, await call(connection, 'worktreePromptReset', { sessionId }, signal), 'the worktree reset answer')
    },
    async cleanup(sessionId, rootIds, signal) {
      const parsed = parseWorktreeCleanupView(await call(connection, 'worktreeRootsCleanup', { sessionId, rootIds }, signal))
      if (!parsed.ok) throw new PanelError('panel/bad-response', parsed.message)
      return parsed.value
    },
  }
}

/** The per-request prompt-id cap owned by `worktreeRequestSchema`. */
const PROMPT_ID_BATCH = 64

/**
 * Split ids into request-sized batches, preserving order.
 *
 * An empty list stays one (empty) call so the host can answer it exactly as it
 * did before batching; the component never sends one.
 */
function promptBatches(promptIds: readonly string[]): readonly (readonly string[])[] {
  if (promptIds.length === 0) return [[]]
  const batches: string[][] = []
  for (let index = 0; index < promptIds.length; index += PROMPT_ID_BATCH) {
    batches.push(promptIds.slice(index, index + PROMPT_ID_BATCH))
  }
  return batches
}

// Keep only answers already received and decoded. Never reconstruct a
// request id for a successful batch, or count skipped rows as commits.
export class InterruptedResolve extends PanelError {
  constructor(
    failure: PanelError,
    action: 'add' | 'dismiss' | 'snooze',
    readonly viewRevision: string,
    readonly resolved: readonly WorktreeResolvedView[],
    readonly skipped: readonly WorktreeSkippedView[],
  ) {
    const notice = failure.change
    super(failure.code, failure.message, failure.ssh,
      action !== 'add' || !resolved.length ? notice : notice?.state === 'unknown' ? { ...notice, prior: true }
        : notice ?? stoppedBatch(failure.code))
  }
}

/**
 * Send one resolve operation in request-sized batches.
 *
 * The host applies every batch per row (a stale row is `skipped`), so merging
 * the answers matches one oversized batch that the request schema would have
 * refused. `viewRevision` and `prompts` come from the LAST batch: they describe
 * the state after every accepted row. A batch failure rejects the whole call;
 * earlier batches may already have been applied, exactly like a transport
 * failure halfway through any other multi-step operation.
 */
async function resolveBatched(
  connection: ConnectionHandle,
  sessionId: string,
  promptIds: readonly string[],
  action: 'add' | 'dismiss' | 'snooze',
  options: WorktreeResolveOptions | undefined,
  signal?: AbortSignal,
): Promise<WorktreeResolveAnswerView> {
  const resolved: WorktreeResolvedView[] = []
  const skipped: WorktreeSkippedView[] = []
  let viewRevision = ''
  let prompts: readonly WorktreePromptView[] = []
  try {
    for (const batch of promptBatches(promptIds)) {
      if (signal?.aborted) throw new PanelError('cancelled', 'the worktree request was cancelled')
      const batchIds = new Set(batch)
      const accesses = options?.accesses?.filter(entry => batchIds.has(entry.id)) ?? []
      const answer = parse(worktreeResolveAnswerSchema, await call(connection, 'worktreePromptResolve', {
        sessionId,
        promptIds: batch,
        action,
        ...(options?.dontRemind === undefined ? {} : { dontRemind: options.dontRemind }),
        ...(options?.snooze === undefined ? {} : { snooze: options.snooze }),
        ...(accesses.length === 0 ? {} : { accesses }),
      }, signal), 'the worktree resolve answer')
      viewRevision = answer.viewRevision
      prompts = answer.prompts
      resolved.push(...answer.resolved)
      skipped.push(...answer.skipped)
    }
  } catch (error) {
    if ((resolved.length || skipped.length) && error instanceof PanelError) {
      throw new InterruptedResolve(error, action, viewRevision, resolved, skipped)
    }
    throw error
  }
  return { viewRevision, prompts, resolved, skipped }
}

async function call(connection: ConnectionHandle, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
  let result: ChannelResult
  try {
    result = await connection.rpc.call(PANEL_CHANNEL, endpoint, payload, signal) as ChannelResult
  } catch (error: unknown) {
    throw new PanelError('unavailable', error instanceof Error ? error.message : String(error))
  }
  if (!result.ok) {
    const failure = parseErrorView(result.error)
    const mutation = endpoint === 'worktreeRootsCleanup' ? endpoint
      : endpoint === 'worktreePromptResolve' && payload && typeof payload === 'object' &&
        'action' in payload && payload.action === 'add' ? 'worktreeAdd' : undefined
    throw failure === undefined
      ? new PanelError('unavailable', 'the host answered with an unreadable failure')
      : new PanelError(failure.code, failure.message, undefined,
        mutation && changeNotice(mutation, failure.code, result.error))
  }
  return result.value
}

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new PanelError('panel/bad-response', label + ' does not match the contract')
  return parsed.data
}
