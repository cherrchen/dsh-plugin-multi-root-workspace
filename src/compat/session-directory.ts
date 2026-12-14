/** Session origin versus effective directory: identity always stays in the Session header. */
import type { Context } from '@deepseek-ai/cordis'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'

interface WorkingDirectory {
  get(session: Session): string
}

export function effectiveDirectory(ctx: Context, session: Session): string | undefined {
  const service = ctx.get('workingDirectory' as never) as WorkingDirectory | undefined
  if (service === undefined) return session.header.cwd
  if (typeof service.get !== 'function') throw new Error('multi-root workspace: unsupported workingDirectory service')
  return service.get(session)
}

/**
 * The immutable origin of one live Session: the directory its header records.
 *
 * Upstream `0.2.3` resolves `sandboxPolicy.workspaceRoot` through the
 * `workingDirectory` service, so that policy root is the Session's current
 * directory, not its identity. The Registry key, the authorization set and the
 * prompt's primary root stay on this origin (ADR-0012); the effective
 * directory is only the display and relative-path base.
 * @param ctx - host context; the header is read directly, so the lookup does
 *   not depend on a mounted `sessions` service.
 * @param session - the live Session.
 * @returns the origin spelling verbatim — never re-resolved — or the effective
 *   directory for a Session that never recorded one (no origin exists then).
 */
export function originDirectory(ctx: Context, session: Session): string | undefined {
  const cwd = session.header.cwd
  if (typeof cwd === 'string' && cwd !== '') return cwd
  return effectiveDirectory(ctx, session)
}

/**
 * The Session origin named by one resolved sandbox policy: the live Session's
 * header directory, never the policy's workspace root.
 *
 * A policy can be resolved without a Session (agentless or stored callers), and
 * a Session id can outlive its live Session; in both cases there is no origin
 * to distinguish from the policy root, which is then authoritative by itself.
 * @param ctx - host context carrying the Session store.
 * @param policy - the per-call policy to key by.
 * @returns the origin spelling verbatim, or `policy.workspaceRoot` when no
 *   live Session answers for it.
 */
export function policyOriginRoot(ctx: Context, policy: SandboxExecutionPolicy): string {
  const id = policy.sessionId
  if (id === undefined) return policy.workspaceRoot
  const session = ctx.get('sessions')?.get(id)
  if (session === undefined) return policy.workspaceRoot
  return originDirectory(ctx, session) ?? policy.workspaceRoot
}

/** One projection's registration position, as the newer snapshot reads report it. */
interface ProjectionStateMeta {
  readonly stateVersion?: unknown
}

/** The consistent read cut newer releases return; only the metadata is read here. */
interface ProjectionSnapshotLike {
  readonly meta?: Readonly<Record<string, ProjectionStateMeta | undefined>>
}

/**
 * The slice of the host projection registry this module reads.
 *
 * Three generations exist: releases through `0.2.3-alpha.4` expose
 * `checkpoint(session)` rows carrying the registering unit's `ver`; from
 * `0.3.0` that method (and its row type) is gone and the registering unit's
 * `stateVersion` is reported by the consistent snapshot reads
 * (`getProjections`, and the zero-I/O `getProjectionsFromCache`). The probe
 * stays structural: it asks each shape in turn and never compares a release
 * string.
 */
interface ProjectionRegistryLike {
  checkpoint?(session: Session): Readonly<Record<string, { readonly ver?: unknown } | undefined>>
  getProjections?(subject: Session, keys?: readonly string[]): ProjectionSnapshotLike
  getProjectionsFromCache?(header: SessionHeader, keys?: readonly string[]): ProjectionSnapshotLike | undefined
}

/**
 * Read the working-directory projection's `stateVersion` from whichever
 * public shape the installed Host provides.
 * @param registry - the host projection registry.
 * @param session - an attached Session the registry knows.
 * @returns the raw version, or `undefined` when no supported read exists.
 */
function registeredStateVersion(registry: ProjectionRegistryLike, session: Session): unknown {
  const reads: Array<() => unknown> = []
  if (typeof registry.getProjections === 'function') {
    reads.push(() => registry.getProjections?.(session, ['workingDirectory']).meta?.['workingDirectory']?.stateVersion)
  }
  if (typeof registry.getProjectionsFromCache === 'function') {
    reads.push(() => registry.getProjectionsFromCache?.(session.header, ['workingDirectory'])?.meta?.['workingDirectory']?.stateVersion)
  }
  if (typeof registry.checkpoint === 'function') {
    reads.push(() => registry.checkpoint?.(session)['workingDirectory']?.ver)
  }
  for (const read of reads) {
    try {
      const version = read()
      if (version !== undefined) return version
    } catch {
      // One read surface may fail for this Session or an unrelated projection;
      // the next generation is still worth asking before degrading.
    }
  }
  return undefined
}

/**
 * The `stateVersion` the installed Host registers its working-directory
 * projection at.
 *
 * The version is the structural marker of the event generation that unit folds:
 * releases through the `0.2.2` line register it at `1` and apply the deprecated
 * `working-directory/change`; `0.2.3` renamed the event and raised the version
 * to `3`. Reading it from the public projection surface keeps the probe
 * structural — no DSH release string is compared — and it answers the case the
 * chain comparison cannot: a Session that entered another directory and
 * returned, where both candidate chains end at the same directory.
 *
 * `0.3.0` moved Session state into `ctx.sessionData` and removed the registry's
 * `checkpoint()`; the same `stateVersion` is now reported by the snapshot
 * metadata, so the probe accepts both surfaces. A Host that provides neither
 * degrades to the chain comparison instead of failing.
 * @param ctx - host context carrying the projection registry.
 * @param session - an attached Session the registry can read.
 * @returns a recognized version, or `undefined` when the Host cannot provide one.
 */
export function workingDirectoryStateVersion(ctx: Context, session: Session): 1 | 3 | undefined {
  const registry = ctx.get('sessionProjections' as never) as ProjectionRegistryLike | undefined
  if (registry === undefined) return undefined
  try {
    const version = registeredStateVersion(registry, session)
    return version === 1 || version === 3 ? version : undefined
  } catch {
    // A read can fail for this Session or for an unrelated projection. The
    // caller can use the chain comparison and retry the probe later.
    return undefined
  }
}
