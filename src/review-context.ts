/** Read-only, current host context for the optional Auto Review companion. */
import { resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from './compat.ts'
import type {} from './providers.ts'
import type {} from './registry.ts'
import type { CurrentRootInstruction } from './instructions.ts'
import { nativeInstructionFingerprint } from './compat/review-session.ts'
import { requireAutoReviewRelease } from './compat/auto-review-contract.ts'
import { effectiveDirectory } from './compat/session-directory.ts'
import { DEFAULT_MAX_BYTES, touchedPathOfToolCall } from './instructions.ts'
import { pendingInstructionTargets, stableOpsJson } from './compat/instruction-activity.ts'
import { opsCompatibilityToken } from './compat/ops-settings.ts'
import { nativeToolEnvironmentRefusal } from './compat/tool-context.ts'
import { withRegistryRead } from './registry-operation.ts'
import {
  fail,
  ok,
  type Denial,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  assertReviewContextCurrent,
  buildReviewContext,
  type ReviewContextBuildInput,
  type ReviewContextSnapshot,
  type ReviewInstructionPort,
  type ReviewRegistryPort,
  type ReviewSessionRef,
} from '@dsh-plugin-multi-root-workspace/features/review'
import {
  createRootFeatureGate,
  deriveRootFeatureScope,
  resolveRootLiveSession,
  rootOriginOf,
  type FeatureGate,
  type FeatureScope,
  type RootLiveSession,
} from './production/root-gate.ts'
import { installedAuthority } from './production/installed-authority.ts'
import { managedReviewInput } from './production/managed-review.ts'
import type { RootStatus } from './roots.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { multiRootReviewContext: MultiRootReviewContext }
}

export interface ReviewExecution {
  readonly agent?: Agent
  readonly callId?: string
  readonly name: string
  readonly arguments: unknown
  readonly parent?: unknown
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function reviewWriteBoundary(authority: 'available' | 'unavailable', mode: string): string {
  if (authority === 'unavailable' && mode !== 'read-only') {
    return 'primary-root-only; no shared temp grants; explicit denies take precedence'
  }
  if (mode === 'danger-full-access') {
    return 'ambient host writes minus explicit deny boundaries; membership is not an access allowlist'
  }
  if (mode === 'workspace-write') {
    return 'primary root, effective writable additional roots and upstream host temp grants; explicit denies take precedence'
  }
  return 'only effective writable additional roots; explicit denies take precedence'
}

/** Map one package failure back to the root runtime's fixed failure behavior. */
function throwReviewFailure(error: Denial, signal: AbortSignal): never {
  if (signal.aborted) signal.throwIfAborted()
  switch (error.code) {
    case 'review-context/fingerprint-changed':
      throw new Error('review-context: snapshot changed; retry the tool call')
    case 'review-context/ops-generation-changed':
      throw new Error('review-context: OPS compatibility changed during the build; retry')
    case 'review-context/budget-exceeded':
      throw new Error('review-context: context budget exceeded')
    case 'review-context/missing-session':
      throw new Error('review-context: missing session')
    case 'review-context/missing-policy':
      throw new Error('review-context: missing policy')
    case 'review-context/effective-cwd-unavailable':
      throw new Error('review-context: missing effective cwd')
    case 'review-context/cancelled':
      signal.throwIfAborted()
      throw new Error('review-context: cancelled')
    case 'review-context/instruction-failed': {
      const prefix = 'review-context/instruction-failed: instruction probe threw ('
      if (error.message.startsWith(prefix) && error.message.endsWith(')')) {
        throw new Error(error.message.slice(prefix.length, -1))
      }
      throw new Error(error.message)
    }
    default:
      throw new Error(error.message)
  }
}

/** All authority remains in the existing Registry/scope and instruction index. */
export class MultiRootReviewContext extends Service {
  static inject = ['multiRootCompat', 'multiRootProviders', 'multiRootScope', 'multiRootRegistry', 'multiRootInstructions', 'sandboxPolicy', 'workingDirectory', 'fs']
  private readonly packageSnapshots = new WeakMap<ReviewContext, ReviewContextSnapshot>()
  constructor(ctx: Context) { super(ctx, 'multiRootReviewContext') }

  assertCompatible(): void { requireAutoReviewRelease(this.ctx.multiRootCompat.release) }

  private registryStatuses(originKey: string): readonly RootStatus[] {
    try {
      return this.ctx.multiRootRegistry.list(originKey)
    } catch {
      return []
    }
  }

  private async featureScopeFor(
    live: RootLiveSession,
    exec: ReviewExecution,
  ): Promise<Result<FeatureScope>> {
    const rootScope = await withRegistryRead(this.ctx, live.sessionCwd, 'instructions', async () =>
      this.ctx.multiRootScope.previewForTool(live.policy, exec.name))
    return deriveRootFeatureScope({
      ctx: this.ctx,
      origin: live.origin,
      live,
      scopeSnapshot: rootScope,
      statuses: this.registryStatuses(live.sessionCwd),
      revision: 0,
      tool: exec.name,
    })
  }

  private prepare(exec: ReviewExecution, signal: AbortSignal): ReviewContextBuildInput | Promise<ReviewContextBuildInput> {
    signal.throwIfAborted()
    // A non-local environment target runs outside every fence this context
    // describes; refuse before gathering local constraints for it.
    const refusal = nativeToolEnvironmentRefusal(exec)
    if (refusal !== undefined) throw new Error(refusal)
    const agent = exec.agent
    if (agent === undefined) throw new Error('review-context: missing session')
    const session = agent.session
    const originResult = rootOriginOf(this.ctx, String(session.id))
    if (!originResult.ok) throw new Error(originResult.error.message)
    const origin = originResult.value
    const liveResult = resolveRootLiveSession(this.ctx, origin)
    if (!liveResult.ok) throw new Error(liveResult.error.message)
    const live = liveResult.value
    if (live.session !== session) throw new Error('review-context: the caller belongs to a stale session')
    const effectiveCwd = effectiveDirectory(this.ctx, session)
    const modeToken = opsCompatibilityToken(this.ctx)
    const encodedOps = (token: object | undefined): string => {
      if (token === undefined) return ''
      const id = 'id' in token ? token.id : null
      return JSON.stringify([id ?? null, exec.name, stableOpsJson(exec.arguments)])
    }
    const startOpsToken = encodedOps(modeToken)
    const sessionRef: ReviewSessionRef = {
      header: typeof session.header.cwd === 'string' ? { cwd: session.header.cwd } : null,
    }
    const managed = installedAuthority(this.ctx)
    const rootGate = createRootFeatureGate(this.ctx)
    const gate: FeatureGate = {
      run: (request, budget, body) => rootGate.run(request, budget, body),
      probe: async (requestedOrigin) => {
        if (requestedOrigin.session !== origin.session
          || requestedOrigin.epoch !== origin.epoch
          || requestedOrigin.hostRun !== origin.hostRun) {
          return fail('session-stale', 'the review context origin does not match the live Session')
        }
        const current = resolveRootLiveSession(this.ctx, requestedOrigin)
        if (!current.ok) return current
        return await this.featureScopeFor(current.value, exec)
      },
    }
    let viewedScope: FeatureScope | undefined
    const featureScope = async (): Promise<Result<FeatureScope>> => {
      const current = resolveRootLiveSession(this.ctx, origin)
      if (!current.ok) return current
      return await this.featureScopeFor(current.value, exec)
    }
    const registry: ReviewRegistryPort = {
      refresh: async (originKey, budget) => {
        if (budget.signal.aborted) return fail('cancelled', 'the review context build was cancelled')
        try {
          await this.ctx.multiRootRegistry.refresh(originKey)
          return ok(undefined)
        } catch (error) {
          return fail('registry-unavailable', errorMessage(error))
        }
      },
      view: async (originKey, budget) => {
        if (budget.signal.aborted) return fail('cancelled', 'the review context build was cancelled')
        try {
          const scope = await featureScope()
          if (!scope.ok) return scope
          viewedScope = scope.value
          return ok(scope.value)
        } catch (error) {
          return fail('authority-unavailable', `the root registry view is unavailable: ${errorMessage(error)}`)
        }
      },
    }
    const instructionSource: ReviewInstructionPort = {
      snapshot: async (query) => {
        const rootScope = viewedScope
        const roots = rootScope !== undefined && rootScope.authority === 'available'
          ? rootScope.roots.map(root => root.path)
          : []
        const official = touchedPathOfToolCall(exec.name, JSON.stringify(exec.arguments))
        const candidates = modeToken === undefined ? [] : pendingInstructionTargets(exec.name, exec.arguments)
        const cwd = effectiveCwd ?? query.effectiveCwd
        if (cwd === undefined) throw new Error('review-context: missing effective cwd')
        const targets: string[] = []
        for (const path of official === undefined ? candidates : [official]) {
          targets.push(this.ctx.fs.processPath(await this.ctx.fs.resolve(resolve(cwd, path), { signal })))
        }
        const pending = exec.callId === undefined || modeToken === undefined ? undefined
          : { callId: exec.callId, name: exec.name, arguments: exec.arguments, parent: exec.parent }
        const result = await this.ctx.multiRootInstructions.snapshot(agent, roots, targets, signal, pending)
        return ok(result.map(item => ({
          root: item.root,
          path: item.path,
          relativeDirectory: item.relativeDirectory,
          digest: item.digest,
          text: item.text,
        })))
      },
    }
    const input: ReviewContextBuildInput = {
      origin,
      sessionId: origin.session,
      sessionEpoch: origin.epoch,
      agent,
      session: sessionRef,
      ...(effectiveCwd === undefined ? {} : { effectiveCwd }),
      mode: 'native' as ReviewContextBuildInput['mode'],
      sessionMode: live.policy.mode as ReviewContextBuildInput['sessionMode'],
      policy: { mode: live.policy.mode as ReviewContextBuildInput['sessionMode'] },
      environmentKind: 'local',
      opsToken: startOpsToken,
      readOpsToken: () => encodedOps(opsCompatibilityToken(this.ctx)),
      readOpsEpoch: () => this.ctx.get('multiRootOpsCompatibility')?.status().generation.toString(),
      registry,
      budget: { signal, deadlineMonoMs: Number.POSITIVE_INFINITY },
      maxBytes: DEFAULT_MAX_BYTES,
      gate,
      instructionSource,
      nativeInstructionFingerprint: nativeInstructionFingerprint(session),
      nativeInstructionProvenance: managed ? [] : this.ctx.multiRootInstructions.knownRoots(session),
    }
    return managed ? managedReviewInput(this.ctx, live, exec, input) : input
  }

  private rootContext(snapshot: ReviewContextSnapshot): ReviewContext {
    const environment: ReviewContext['environment'] = {
      sessionOrigin: snapshot.environment.sessionOrigin,
      effectiveCwd: snapshot.environment.effectiveCwd,
      sandboxMode: snapshot.environment.sandboxMode,
      registryAuthority: snapshot.environment.registryAuthority,
      roots: snapshot.environment.roots.map(root => ({
        path: root.path,
        access: root.access,
        effectiveWritable: root.effectiveWritable,
      })),
      writableRoots: [...snapshot.environment.writableRoots],
      deniedRoots: [...snapshot.environment.deniedRoots],
      ...(snapshot.environment.protectedHome === undefined ? {} : { protectedHome: snapshot.environment.protectedHome }),
      ambientWrites: snapshot.environment.ambientWrites,
      readConfinement: false,
      primaryRootWritable: snapshot.environment.primaryRootWritable,
      writeBoundary: reviewWriteBoundary(snapshot.environment.registryAuthority, snapshot.environment.sandboxMode),
    }
    const constraints: readonly CurrentRootInstruction[] = snapshot.constraints.map(constraint => ({
      root: constraint.root,
      path: constraint.path,
      relativeDirectory: constraint.relativeDirectory,
      digest: constraint.digest,
      text: constraint.text,
    }))
    const payload = {
      schemaVersion: 1 as const,
      environment,
      instructionProvenanceRoots: [...snapshot.instructionProvenanceRoots],
      constraints,
      completeness: 'complete' as const,
    }
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > DEFAULT_MAX_BYTES) {
      throw new Error('review-context: context budget exceeded')
    }
    return { ...payload, fingerprint: snapshot.fingerprint }
  }

  async build(exec: ReviewExecution, signal: AbortSignal): Promise<ReviewContext> {
    const prepared = this.prepare(exec, signal)
    const input = prepared instanceof Promise ? await prepared : prepared
    const built = await buildReviewContext(input)
    if (!built.ok) throwReviewFailure(built.error, signal)
    const context = this.rootContext(built.value)
    this.packageSnapshots.set(context, built.value)
    return context
  }

  async assertCurrent(exec: ReviewExecution, snapshot: ReviewContext, signal: AbortSignal): Promise<void> {
    const prepared = this.prepare(exec, signal)
    const input = prepared instanceof Promise ? await prepared : prepared
    if (installedAuthority(this.ctx) && !this.packageSnapshots.has(snapshot)) {
      throw new Error('review-context: the snapshot belongs to a different reviewer lifetime')
    }
    const stored = this.packageSnapshots.get(snapshot)
      ?? ({ fingerprint: snapshot.fingerprint } as ReviewContextSnapshot)
    const result = await assertReviewContextCurrent(input, stored)
    if (!result.ok) throwReviewFailure(result.error, signal)
  }
}
export default MultiRootReviewContext
