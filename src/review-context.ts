/** Read-only, current host context for the optional Auto Review companion. */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from './compat.ts'
import type {} from './providers.ts'
import type {} from './registry.ts'
import type {} from './scope.ts'
import type { CurrentRootInstruction } from './instructions.ts'
import { nativeInstructionFingerprint } from './compat/review-session.ts'
import { requireAutoReviewRelease } from './compat/auto-review-contract.ts'
import { effectiveDirectory, originDirectory } from './compat/session-directory.ts'
import { DEFAULT_MAX_BYTES, touchedPathOfToolCall } from './instructions.ts'
import { pendingInstructionTargets, stableOpsJson } from './compat/instruction-activity.ts'
import { opsCompatibilityToken } from './compat/ops-settings.ts'
import { nativeToolEnvironmentRefusal } from './compat/tool-context.ts'
import { isCanonicallyUnder } from './roots.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { multiRootReviewContext: MultiRootReviewContext }
}

export interface ReviewExecution {
  readonly agent?: Agent
  readonly callId?: string
  readonly name: string
  readonly arguments: unknown
  readonly parent?: unknown
  /** Execution target spelling from `0.3.0`; see `nativeToolEnvironmentRefusal`. */
  readonly host?: unknown
  /** Execution target spelling through `0.2.3`; `0.3.0` removed it. */
  readonly environment?: unknown
}
export interface ReviewContext {
  readonly schemaVersion: 1
  readonly environment: {
    readonly sessionOrigin: string
    readonly effectiveCwd: string
    readonly sandboxMode: string
    readonly registryAuthority: 'available' | 'unavailable'
    readonly roots: readonly { readonly path: string; readonly access: string; readonly effectiveWritable: boolean }[]
    readonly writableRoots: readonly string[]
    readonly deniedRoots: readonly string[]
    readonly protectedHome?: string
    /** Full access permits unregistered paths subject to the existing deny fence. */
    readonly ambientWrites: boolean
    readonly readConfinement: false
    readonly primaryRootWritable: boolean
    readonly writeBoundary: string
  }
  /** Provenance from current scope and the existing delivery index; never a grant. */
  readonly instructionProvenanceRoots: readonly string[]
  readonly constraints: readonly CurrentRootInstruction[]
  readonly completeness: 'complete'
  readonly fingerprint: string
}

/** All authority remains in the existing Registry/scope and instruction index. */
export class MultiRootReviewContext extends Service {
  static inject = ['multiRootCompat', 'multiRootProviders', 'multiRootScope', 'multiRootRegistry', 'multiRootInstructions', 'sandboxPolicy', 'workingDirectory', 'fs']
  constructor(ctx: Context) { super(ctx, 'multiRootReviewContext') }

  assertCompatible(): void { requireAutoReviewRelease(this.ctx.multiRootCompat.release) }

  async build(exec: ReviewExecution, signal: AbortSignal): Promise<ReviewContext> {
    signal.throwIfAborted()
    // A non-local environment target runs outside every fence this context
    // describes; refuse before gathering local constraints for it.
    const refusal = nativeToolEnvironmentRefusal(exec)
    if (refusal !== undefined) throw new Error(refusal)
    const agent = exec.agent
    if (agent === undefined) throw new Error('review-context: missing session')
    const policy = this.ctx.sandboxPolicy.resolve({ session: agent.session })
    // Identity is the Session origin, never upstream's effective policy root: a
    // Host move of the working directory leaves the Registry key unchanged
    // (ADR-0012), so a moved Session must still build its review context.
    const origin = originDirectory(this.ctx, agent.session) ?? policy.workspaceRoot
    // The Registry key is the upstream spelling, verbatim (MRW-01).
    await this.ctx.multiRootRegistry.refresh(origin)
    signal.throwIfAborted()
    const cwd = effectiveDirectory(this.ctx, agent.session)
    if (cwd === undefined) throw new Error('review-context: missing effective cwd')
    const scope = this.ctx.multiRootScope.previewForTool(policy, exec.name)
    const environment: ReviewContext['environment'] = {
      sessionOrigin: scope.primaryRoot, effectiveCwd: cwd, sandboxMode: policy.mode,
      registryAuthority: scope.authority,
      roots: scope.roots.map(root => ({ path: root.path, access: root.access,
        effectiveWritable: scope.writableRoots.includes(root.path) && !scope.deniedRoots.some(deny => isCanonicallyUnder(root.path, deny)) })),
      writableRoots: scope.writableRoots, deniedRoots: scope.deniedRoots,
      ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
      ambientWrites: policy.mode === 'danger-full-access' && scope.authority === 'available',
      readConfinement: false,
      primaryRootWritable: policy.mode !== 'read-only' && !scope.deniedRoots.some(deny => isCanonicallyUnder(scope.primaryRoot, deny)),
      // The Auto preset pins danger-full-access, so the narrower modes are
      // unreachable through the companion today; they keep the contract honest
      // for a direct caller that builds a context under a different policy.
      writeBoundary: scope.authority === 'unavailable' && policy.mode !== 'read-only'
        ? 'primary-root-only; no shared temp grants; explicit denies take precedence'
        : policy.mode === 'danger-full-access'
          ? 'ambient host writes minus explicit deny boundaries; membership is not an access allowlist'
          : policy.mode === 'workspace-write'
            ? 'primary root, effective writable additional roots and upstream host temp grants; explicit denies take precedence'
            : 'only effective writable additional roots; explicit denies take precedence',
    }
    const official = touchedPathOfToolCall(exec.name, JSON.stringify(exec.arguments))
    const modeToken = opsCompatibilityToken(this.ctx)
    const candidates = modeToken === undefined ? [] : pendingInstructionTargets(exec.name, exec.arguments)
    const targets: string[] = []
    for (const path of official === undefined ? candidates : [official]) {
      targets.push(this.ctx.fs.processPath(await this.ctx.fs.resolve(resolve(cwd, path), {signal})))
    }
    const pending = exec.callId === undefined || modeToken === undefined ? undefined
      : { callId: exec.callId, name: exec.name, arguments: exec.arguments, parent: exec.parent }
    const constraints = await this.ctx.multiRootInstructions.snapshot(agent, scope.authority === 'available' ? scope.additionalRoots : [], targets, signal, pending)
    signal.throwIfAborted()
    if (opsCompatibilityToken(this.ctx) !== modeToken) throw new Error('review-context: OPS compatibility changed during the build; retry')
    const instructionProvenanceRoots = [...new Set([...scope.additionalRoots, ...this.ctx.multiRootInstructions.knownRoots(agent.session)])]
    const payload = { schemaVersion: 1 as const, environment, instructionProvenanceRoots, constraints, completeness: 'complete' as const }
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > DEFAULT_MAX_BYTES) throw new Error('review-context: context budget exceeded')
    return { ...payload, fingerprint: createHash('sha256').update(JSON.stringify(modeToken === undefined
      ? [payload, nativeInstructionFingerprint(agent.session)]
      : [payload, nativeInstructionFingerprint(agent.session), exec.name, stableOpsJson(exec.arguments), (modeToken as { id?: unknown }).id])).digest('hex') }
  }

  async assertCurrent(exec: ReviewExecution, snapshot: ReviewContext, signal: AbortSignal): Promise<void> {
    if ((await this.build(exec, signal)).fingerprint !== snapshot.fingerprint) {
      throw new Error('review-context: snapshot changed; retry the tool call')
    }
  }
}
export default MultiRootReviewContext
