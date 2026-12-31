/**
 * The root vocabulary: identities, the durable record shape, the status a
 * stored record is reported with, and the validation rules every write and
 * every startup re-read passes through.
 *
 * This module is the single home of "what makes a directory a legal additional
 * root" (requirement §15). Both the registry (which persists) and the command
 * and panel surfaces (which report) speak these types, so a rule can never be
 * enforced on one path and forgotten on another.
 *
 * Rules, applied in this order — the first failure names the reason:
 *
 * 1. `not-absolute` — a relative input (after `~` expansion) is a
 *    misconfiguration, not a path to guess at.
 * 2. `missing` — the directory does not exist.
 * 3. `not-a-directory` — it exists but is not a directory.
 * 4. `protected-path` — the canonical candidate equals, lies inside, or
 *    contains a protected DSH directory (the DSH home, the registry's
 *    physical storage medium, or the lease directory, supplied through
 *    {@link RootCandidateContext.protectedPaths}): those hold the store,
 *    the lease, profiles and user credentials, so no access level may
 *    register them. Applies to every mode; no remote exemption exists.
 * 5. `equals-primary` — the canonical candidate IS the session's workspace
 *    root, which is already granted by the upstream policy.
 * 6. `primary-overlap` — the candidate lies under the workspace root, or
 *    contains it. The union grants nothing new, and the displayed list would
 *    stop matching the enforced root set.
 * 7. `duplicate` — another registered root canonicalizes to the same path.
 * 8. `nested` — the candidate lies under a registered root, or contains one.
 *    Same reasoning as rule 6, applied to the additional roots.
 * 9. `unsupported-path` — on Windows, a network or device path (`\\server`,
 *    `\\?\…`, `\\.\…`): the ACL confinement cannot be shown to cover it, so it
 *    is rejected lexically before any filesystem touch.
 *
 * The stored side of the same rules lives in {@link classifyStoredRoots}, which
 * must never throw: a registration that stopped being usable is REPORTED, not
 * deleted, so the operator can see it and remove it deliberately. It runs in
 * two passes — every record's own structural trust and availability first,
 * then overlap between the RECORDED boundaries of all structurally sound
 * records — so the answer never depends on registry order, and a pair of
 * records whose grants collide (`membership-conflict`) keeps its trustworthy
 * negative boundary even while its membership is withheld.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/roots
 */

import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import {
  classifyLegacyRoots,
  createWorkspaceKey,
  decodeStoredAccess,
  isPathUnder,
  isSamePath,
  protectedOverlap as domainProtectedOverlap,
  type ClassifiedRoot,
  type Id as DomainId,
  type Platform as DomainPlatform,
  type ProtectedBoundary as DomainProtectedBoundary,
  type RootObservation,
  type StoredRootRecord,
  type StoreId as DomainStoreId,
  type WorkspaceKey as DomainWorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'

// The predicate lives in the standalone runner's contract module: its whole
// static graph may import node builtins only. Re-exported so the established
// import sites (`roots.ts` readers, `windows-profile.ts`) keep working.
import { isWindowsNetworkOrDevicePath } from './windows-runner-contract.ts'
export { isWindowsNetworkOrDevicePath }

/**
 * Stable identity of one registered additional root. A generated uuid, never
 * the path: a path is re-canonicalized on every read and a display alias may
 * change, while a reference anchor must stay put. The brand is local to this
 * package — it is a compile-time distinction only and has no runtime form.
 */
export type AdditionalRootId = string & { readonly __multiRootAdditionalRootId: 'AdditionalRootId' }

/**
 * Brand one generated uuid as an {@link AdditionalRootId}.
 * @param value - the raw uuid.
 * @returns the branded id.
 */
export function additionalRootId(value: string): AdditionalRootId {
  return value as AdditionalRootId
}

/**
 * The write authority one registration carries (B9, ADR-0017).
 *
 * - `inherit` — the root follows the session mode: writable under
 *   `workspace-write` and unrestricted under `danger-full-access`, read-only
 *   under `read-only`. This is what legacy `recordedPath` records mean.
 * - `read-only` — the root stays a workspace member (instructions, LSP,
 *   workspace-file routing, and reads all still see it) but a write is refused
 *   under EVERY mode, including `danger-full-access`.
 * - `read-write` — the root is writable under EVERY mode, including a global
 *   `read-only` session; it does not widen anything beyond its own directory.
 */
export type RootAccess = 'inherit' | 'read-write' | 'read-only'

/**
 * Which protected DSH directory one boundary belongs to: the harness home
 * (`$DSH_HOME`), the registry's physical storage medium, or the directory the
 * store-wide lease occupies.
 */
export type ProtectedPathKind = 'dsh-home' | 'registry-medium' | 'registry-lease'

/**
 * One directory no additional root may equal, lie inside, or contain. `path`
 * is an absolute spelling — the configured one, the current canonical one, or
 * a canonical value pinned the first time the boundary resolved — and is
 * compared with {@link samePath}/{@link isCanonicallyUnder} exactly like
 * every other boundary in this module.
 */
export interface ProtectedPath {
  readonly kind: ProtectedPathKind
  readonly path: string
}

/** One registered additional root exactly as it is persisted. */
export interface RegisteredRoot {
  /** Stable registry identity. */
  readonly id: AdditionalRootId
  /** Canonical absolute directory (the `realpath` captured at registration). */
  readonly path: string
  /**
   * The write authority this registration carries. In memory every record has
   * exactly one value; on disk it is expressed by WHICH grant field is
   * present — `recordedPath` means `inherit`, `readOnlyRecordedPath` means
   * `read-only`, `readWriteRecordedPath` means `read-write` — never by a
   * separate `access` key (see `registry.ts` for the downgrade safety that
   * split buys).
   */
  readonly access: RootAccess
  /**
   * The canonical directory this INHERIT registration was GRANTED for: the
   * `realpath` observed when the operator registered it (or the last time the
   * operator restored it). Authorization is `canonicalPath(path) ===
   * recordedPath` — a root whose current resolution moved somewhere else is
   * reported as `redirected` and withheld, never silently granted elsewhere.
   */
  readonly recordedPath?: string
  /**
   * The canonical directory this READ-ONLY registration was granted for. It
   * plays exactly the role `recordedPath` plays for an inherit record, kept
   * under a separate key so the single persisted layout stays downgrade-safe.
   */
  readonly readOnlyRecordedPath?: string
  /**
   * The canonical directory this fixed READ-WRITE registration was granted
   * for. Same role as the other two grant fields, under its own key: an older
   * plugin strips the unknown field and classifies the record `invalid`
   * rather than granting it as a legacy `recordedPath` write.
   */
  readonly readWriteRecordedPath?: string
  /** Optional display alias; absent when the operator cleared it. */
  readonly alias?: string
  /** Untrusted stored metadata; consumers must validate both fields and uniqueness. */
  readonly aliasId?: unknown
  readonly skillsEnabled?: unknown
  /** ISO-8601 instant of registration. */
  readonly addedAt: string
}

/**
 * How one stored record currently stands.
 *
 * - `available` — the directory is there, resolves to the recorded canonical
 *   directory, and is granted.
 * - `missing` — the directory is not there right now; kept, withheld.
 * - `redirected` — the path no longer resolves to the directory it was
 *   registered for (it was replaced by a symlink, or a symlink in the chain
 *   changed); kept, withheld, and `recheck` restores it once the original
 *   directory is back.
 * - `invalid` — the record violates a rule and can only be removed. Whether the
 *   violation also voids the record's negative boundary is told apart by
 *   {@link RootStatus.invalidReason}.
 */
export type RootState = 'available' | 'missing' | 'redirected' | 'invalid'

/** One registered root as the surfaces report it. */
export interface RootStatus extends RegisteredRoot {
  /** Whether the root is granted right now, withheld, or unusable. */
  readonly state: RootState
  /** Why the root is not `available`; absent otherwise. */
  readonly detail?: string
  /**
   * Distinguishes WHY an `invalid` record is unusable. Internal only: it is
   * neither persisted nor sent over the panel wire — `state` and `detail`
   * carry everything a surface needs.
   *
   * `'membership-conflict'` means the record passed every structural rule —
   * including an intact, absolute recorded grant — but its recorded boundary
   * overlaps another record's. `'protected-path'` means that same intact
   * grant overlaps a protected DSH directory (the home, the storage medium,
   * or the lease directory) — typically a store written before the boundary
   * existed or on another layout. `'primary-overlap'` means the intact grant
   * equals or overlaps the CURRENT canonical primary root — e.g. a primary
   * spelling retargeted onto (or above) a read-only root — which withholds
   * membership but must never drop the deny. All three reasons mean the same
   * thing: the boundary is intact and trustworthy, so
   * {@link reservedRootBoundary} keeps it reserved and the registry
   * publishes the root as a withheld, deny-only entry — only the membership
   * is withheld. Every other `invalid` verdict left the grant unverifiable,
   * so it contributes nothing.
   */
  readonly invalidReason?: 'membership-conflict' | 'protected-path' | 'primary-overlap'
}

/** One status together with the 1-based ordinal the surfaces accept for it. */
export interface IndexedRootStatus {
  /** The 1-based position in the registration list. */
  readonly ordinal: number
  /** The record at that position. */
  readonly status: RootStatus
}

/** How a caller names one registered root, including a verified surface snapshot. */
export type RootRef =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'ordinal'; readonly ordinal: number }
  | {
    readonly kind: 'entry'
    readonly ordinal: number
    readonly id: string
    readonly path: string
    readonly addedAt: string
  }

/** Every way root handling can fail, as a stable code the surfaces localize. */
export type RootValidationCode =
  | 'not-absolute'
  | 'missing'
  | 'not-a-directory'
  | 'equals-primary'
  | 'primary-overlap'
  | 'duplicate'
  | 'nested'
  | 'invalid-alias'
  | 'invalid-alias-id'
  | 'not-found'
  | 'invalid-ref'
  | 'ambiguous-target'
  | 'storage-unavailable'
  | 'registry-contended'
  | 'root-limit-reached'
  | 'config-invalid'
  | 'reveal-unavailable'
  | 'session-not-found'
  /** Synthesized at the panel dispatch catch — the session existed but could not resolve a root during the request (writer-held, mid-resume, or a race resolved after the throw); no RootValidationError is constructed with it. */
  | 'session-not-live'
  | 'unsupported-path'
  | 'root-unavailable'
  | 'search-unavailable'
  | 'protected-path'
  | 'protected-boundary-unknown'
  | 'revive-target-changed'

/** A rejected root operation; `code` is the stable contract, `message` the fallback prose. */
export class RootValidationError extends Error {
  /**
   * @param code - stable failure code.
   * @param message - human-readable fallback text (English; the panel localizes by code).
   * @param detail - structured context, e.g. the conflicting root.
   */
  constructor(
    readonly code: RootValidationCode,
    message: string,
    readonly detail?: { readonly conflict?: string; readonly reference?: string },
  ) {
    super(message)
    this.name = 'RootValidationError'
  }
}

// A direct imported call in a default argument gets different V8 source
// ranges in SSR and jsdom. Keep the call local and resolve HOME on each use.
function systemHome(): string {
  return homedir()
}

/**
 * Expand the one shell shorthand an operator may reasonably type, and nothing
 * else: a leading `~` (alone or as `~/…`). Every other relative spelling is
 * left intact so validation can reject it as `not-absolute` instead of
 * silently resolving it against some unrelated process cwd.
 * @param raw - the raw operator input.
 * @param home - the home directory to expand against; defaults to `os.homedir()`.
 * @returns the expanded path (still unvalidated).
 */
export function expandRootInput(raw: string, home: string = systemHome()): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  return trimmed
}

function domainPlatform(platform: NodeJS.Platform = process.platform): DomainPlatform {
  return platform === 'win32' ? 'win32' : platform === 'darwin' ? 'darwin' : 'linux'
}

/**
 * The Registry/scope lookup key of one primary root: the Session origin
 * spelling, normalized lexically by `path.resolve` and case-folded on Windows —
 * never re-resolved. The spelling IS the identity: a symlinked workspace and
 * its realpath target are different sessions and different key spaces.
 *
 * The origin is `session.header.cwd` (`originDirectory` in
 * `compat/session-directory.ts`), never `policy.workspaceRoot`: since DSH
 * `0.2.3-alpha.1` upstream resolves that policy root through the
 * `workingDirectory` service, so it follows the Session's current directory and
 * is only the enforcement boundary. Re-resolving here would let a replaced
 * workspace directory silently re-key the record set onto another identity —
 * the exact failure the redirect rules exist to prevent. This is the ONLY
 * function allowed to turn a primary root into a Registry key; path geometry
 * keeps using {@link canonicalRoot}.
 */
export function primaryKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(path)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Whether two canonical paths name the same directory on this platform. */
export function samePath(left: string, right: string): boolean {
  return isSamePath(left, right, domainPlatform())
}

/**
 * Whether `candidate` is `root` itself or lies beneath it. Both sides must
 * already be canonical: symlinks are resolved by then, so the lexical test is
 * exact for the alias cases (8.3 names, casing) the fence handles separately.
 * @param candidate - canonical path to test.
 * @param root - canonical root to test against.
 * @returns whether the candidate is contained by the root.
 */
export function isCanonicallyUnder(candidate: string, root: string): boolean {
  return isPathUnder(candidate, root, domainPlatform())
}

/**
 * Canonicalize a directory path the way the enforcement layers do (`realpath`),
 * leaving an unreachable path untouched so the caller can report it as missing.
 * @param path - the path to canonicalize.
 * @returns the canonical path.
 */
export function canonicalRoot(path: string): string {
  return canonicalPath(path)
}

/** Caller-supplied facts one candidate is judged against. */
export interface RootCandidateContext {
  /** The session's workspace root; the candidate may not equal or overlap it. */
  readonly primaryRoot: string
  /**
   * The home directory a leading `~` expands against. Defaults to `os.homedir()`;
   * a caller that knows which home it means (a test, a probe) may say so instead
   * of depending on where the host's home directory happens to sit.
   */
  readonly home?: string
  /**
   * The platform the rules run for; defaults to `process.platform`. A caller
   * (a test, a probe) may exercise another platform's rules — notably the
   * Windows network/device-path refusal — on any host.
   */
  readonly platform?: NodeJS.Platform
  /**
   * The recorded boundaries already reserved: {@link reservedRootBoundary}
   * applied to every other status — available, missing, redirected, and
   * membership-conflict records alike. A withheld root grants nothing, but
   * its recorded boundary is the negative restriction a new writable root
   * must not swallow while the operator has not removed it. Only a
   * structurally invalid record contributes nothing, and the row being
   * revived exempts only itself.
   */
  readonly existing: readonly string[]
  /**
   * The protected DSH directories — the home, the registry's storage medium,
   * and the lease directory — that no candidate may equal, lie inside, or
   * contain, at any access level and under any mode. Derived from the trusted
   * host configuration by the registry; absent means "no protected set was
   * provided" and is never a substitute for the boundary being unprovable
   * (the caller refuses that case itself with `protected-boundary-unknown`).
   */
  readonly protectedPaths?: readonly ProtectedPath[]
}

/**
 * Judge one candidate root and return its canonical spelling.
 * @param raw - the raw operator input (a path, possibly `~`-prefixed).
 * @param context - the primary root and the currently granted roots.
 * @returns the canonical path the caller must store (and record as `recordedPath`).
 * @throws {RootValidationError} with the first rule that failed.
 */
export function validateRootCandidate(raw: string, context: RootCandidateContext): string {
  const expanded = expandRootInput(raw, context.home)
  if (expanded === '') {
    throw new RootValidationError('not-absolute', 'a root path is required')
  }
  if (!isAbsolute(expanded)) {
    throw new RootValidationError(
      'not-absolute',
      `"${expanded}" is not an absolute path; give an absolute directory or one starting with "~/"`,
      { reference: expanded },
    )
  }
  const platform = context.platform ?? process.platform
  if (platform === 'win32' && isWindowsNetworkOrDevicePath(expanded)) {
    throw unsupportedPath(expanded)
  }
  const canonical = canonicalRoot(expanded)
  // The canonical spelling is judged too: realpath turns a mapped network
  // drive letter into its \\server\share form.
  if (platform === 'win32' && isWindowsNetworkOrDevicePath(canonical)) {
    throw unsupportedPath(expanded)
  }
  assertDirectory(canonical, expanded)
  // The protected DSH directories are judged BEFORE the primary-root rules:
  // a candidate that could host the store, the lease, or user credentials is
  // refused at every access level and in every mode — it is never merely an
  // overlap with an already-granted tree.
  const protectedConflict = protectedOverlap(canonical, context.protectedPaths ?? [])
  if (protectedConflict !== undefined) {
    throw new RootValidationError(
      'protected-path',
      `"${canonical}" overlaps the protected DSH directory "${protectedConflict.path}" (${protectedConflict.kind}) and cannot be registered`,
      { conflict: protectedConflict.path, reference: canonical },
    )
  }
  const primaryRoot = canonicalRoot(context.primaryRoot)
  if (samePath(canonical, primaryRoot)) {
    throw new RootValidationError(
      'equals-primary',
      `"${canonical}" is this session's workspace root and is already writable`,
      { conflict: primaryRoot, reference: canonical },
    )
  }
  // The primary root takes part in the overlap rule exactly like an additional
  // root does: a child of the workspace root (or an ancestor of it) adds no
  // writable range and would make the listed roots disagree with the enforced
  // set. Checking it here — not only against `existing` — is what makes the
  // rule hold on an empty registration list.
  if (isCanonicallyUnder(canonical, primaryRoot) || isCanonicallyUnder(primaryRoot, canonical)) {
    throw new RootValidationError(
      'primary-overlap',
      `"${canonical}" overlaps this session's workspace root "${primaryRoot}"`,
      { conflict: primaryRoot, reference: canonical },
    )
  }
  for (const existing of context.existing) {
    if (samePath(canonical, existing)) {
      throw new RootValidationError('duplicate', `"${canonical}" is already registered`, {
        conflict: existing,
        reference: canonical,
      })
    }
  }
  for (const existing of context.existing) {
    if (isCanonicallyUnder(canonical, existing)) {
      throw new RootValidationError(
        'nested',
        `"${canonical}" is already covered by the registered root "${existing}"`,
        { conflict: existing, reference: canonical },
      )
    }
    if (isCanonicallyUnder(existing, canonical)) {
      throw new RootValidationError(
        'nested',
        `"${canonical}" contains the registered root "${existing}"; remove that root first`,
        { conflict: existing, reference: canonical },
      )
    }
  }
  return canonical
}

/** The `unsupported-path` refusal, shared by the input and canonical checks. */
function unsupportedPath(asTyped: string): RootValidationError {
  return new RootValidationError(
    'unsupported-path',
    `"${asTyped}" is a network or device path, which Windows ACL confinement cannot cover`,
    { reference: asTyped },
  )
}

/**
 * The first protected directory `candidate` overlaps — equals, lies inside,
 * or contains. Both sides must already be canonical (or absolute boundary
 * spellings): the comparison is the same lexical three-way test the other
 * boundary rules use, so a symlink alias can never route around it.
 * @param candidate - the canonical candidate or recorded grant to test.
 * @param protectedPaths - the protected DSH directories.
 * @returns the overlapping protected path, or `undefined`.
 */
export function protectedOverlap(candidate: string, protectedPaths: readonly ProtectedPath[]): ProtectedPath | undefined {
  const found = domainProtectedOverlap(
    candidate,
    protectedPaths as readonly DomainProtectedBoundary[],
    domainPlatform(),
  )
  return found === undefined ? undefined : protectedPaths.find(boundary => boundary.kind === found.kind && boundary.path === found.path)
}

/** Assert that a canonical path is an existing directory. */
function assertDirectory(canonical: string, asTyped: string): void {
  let stats
  try {
    stats = statSync(canonical)
  } catch {
    throw new RootValidationError('missing', `"${asTyped}" does not exist`, { reference: asTyped })
  }
  if (!stats.isDirectory()) {
    throw new RootValidationError('not-a-directory', `"${asTyped}" is not a directory`, { reference: asTyped })
  }
}

/**
 * Re-judge every stored record of one primary root — the startup and refresh
 * path, which must never throw: a registration that stopped being usable is
 * REPORTED, not deleted, so the operator can see it and remove it deliberately.
 *
 * Existence and reachability are the only rules a record may recover from on
 * its own, hence `missing` and `redirected` (kept, withheld) rather than
 * `invalid` (kept, unusable).
 * @param primaryRoot - the session workspace root the records belong to.
 * @param records - the stored records, in registry order.
 * @param platform - the platform the rules run for; defaults to `process.platform`.
 * @param protectedPaths - the protected DSH directories a stored grant may not
 *   overlap; a record that does is reported `invalid` with
 *   `invalidReason: 'protected-path'` — withheld, never deleted, never re-granted.
 * @returns one status per record, in the same order.
 */
export function classifyStoredRoots(
  primaryRoot: string,
  records: readonly RegisteredRoot[],
  platform: NodeJS.Platform = process.platform,
  protectedPaths: readonly ProtectedPath[] = [],
): RootStatus[] {
  const primary = canonicalRoot(primaryRoot)
  const targetPlatform = domainPlatform(platform)
  // The domain classifier decides structural trust, the recorded-grant
  // boundary rules, availability, and membership conflicts. The host only
  // supplies the current filesystem observations and translates the result
  // back into the surface vocabulary (state, detail, invalidReason).
  const observations = observationsFor(records, platform)
  const classified = classifyLegacyRoots({
    key: legacyClassificationKey(primary),
    observations,
    primaryRoot: primary,
    protectedPaths: protectedPaths as readonly DomainProtectedBoundary[],
    platform: targetPlatform,
    records: records.map(record => storedRecordOf(record)),
  })
  // The domain pass cannot see boundaries recovered by spelling compatibility.
  // Collect the reverse edges during that same observation, then withhold only
  // still-available peers, independent of registration order.
  const conflicts = new Map<number, string[]>()
  const statuses = classified.map((root, index) =>
    mapClassifiedRoot(root, records[index]!, classified, index, primary, targetPlatform, protectedPaths, records, conflicts))
  for (const [index, partners] of conflicts) {
    const status = statuses[index]!
    if (status.state === 'available') {
      statuses[index] = membershipConflict(records[index]!, classified[index]!.denyBoundary ?? status.path, partners)
    }
  }
  return statuses
}

/** A valid workspace key for one legacy classification; the key is never persisted. */
function legacyClassificationKey(primary: string): DomainWorkspaceKey {
  const store = 'multi-root-classification' as DomainStoreId
  const created = createWorkspaceKey(store, primary)
  if (created.ok) return created.value
  const fallback = createWorkspaceKey(store, '/')
  return fallback.ok ? fallback.value : { store, primarySpelling: '/' }
}

/** Project one registered record into the package's stored-record shape. */
function storedRecordOf(record: RegisteredRoot): StoredRootRecord {
  return {
    id: record.id as unknown as DomainId,
    path: record.path,
    ...(record.recordedPath === undefined ? {} : { recordedPath: record.recordedPath }),
    ...(record.readOnlyRecordedPath === undefined ? {} : { readOnlyRecordedPath: record.readOnlyRecordedPath }),
    ...(record.readWriteRecordedPath === undefined ? {} : { readWriteRecordedPath: record.readWriteRecordedPath }),
    ...(record.alias === undefined ? {} : { alias: record.alias }),
    ...(record.aliasId === undefined ? {} : { aliasId: record.aliasId }),
    ...(record.skillsEnabled === undefined ? {} : { skillsEnabled: record.skillsEnabled }),
    ...(record.addedAt === undefined ? {} : { addedAt: record.addedAt }),
  }
}

/**
 * Lazy filesystem observations keyed by record id. The package reads them
 * only after its structural, protected-path and primary-overlap checks, so
 * records rejected earlier never touch the filesystem (notably a Windows UNC
 * path, whose canonicalization would reach the network).
 */
function observationsFor(
  records: readonly RegisteredRoot[],
  platform: NodeJS.Platform,
): Readonly<Record<string, RootObservation>> {
  const observations = Object.create(null) as Record<string, RootObservation>
  const defined = new Set<string>()
  for (const record of records) {
    if (typeof record.id !== 'string' || record.id === '' || defined.has(record.id)) continue
    defined.add(record.id)
    let cached: RootObservation | undefined
    let observed = false
    Object.defineProperty(observations, record.id, {
      enumerable: true,
      configurable: true,
      get() {
        if (!observed) {
          observed = true
          cached = observeStoredRoot(record, platform)
        }
        return cached
      },
    })
  }
  return observations
}

/** Build the current physical observation for one stored record. */
function observeStoredRoot(record: RegisteredRoot, platform: NodeJS.Platform): RootObservation | undefined {
  const path = record.path
  if (typeof path !== 'string' || path === '' || path.includes('\0')) return undefined
  if (platform === 'win32' && isWindowsNetworkOrDevicePath(path)) return undefined
  if (!looksAbsolute(path, platform)) return undefined
  const decoded = decodeStoredAccess(storedRecordOf(record))
  if (!decoded.ok) return undefined
  const recorded = decoded.recordedPath
  if (platform === 'win32' && isWindowsNetworkOrDevicePath(recorded)) return undefined
  if (!looksAbsolute(recorded, platform)) return undefined
  const canonical = canonicalRoot(path)
  if (!isSamePath(canonical, recorded, domainPlatform(platform))) {
    return { canonical, status: 'changed', identity: 'changed' }
  }
  let isDirectory = false
  try {
    isDirectory = statSync(canonical).isDirectory()
  } catch {
    isDirectory = false
  }
  return isDirectory
    ? { canonical, status: 'present', identity: 'same', isDirectory: true }
    : { canonical, status: 'missing', identity: 'missing', isDirectory: false }
}

function looksAbsolute(path: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(path) || isAbsolute(path) : isAbsolute(path)
}

/** Map one domain verdict back to the surface status, preserving pinned prose. */
function mapClassifiedRoot(
  classified: ClassifiedRoot,
  record: RegisteredRoot,
  all: readonly ClassifiedRoot[],
  index: number,
  primary: string,
  platform: DomainPlatform,
  protectedPaths: readonly ProtectedPath[],
  records: readonly RegisteredRoot[],
  conflicts: Map<number, string[]>,
): RootStatus {
  if (classified.state === 'invalid') {
    const spelling = spellingCompatibleStatus(classified, record, platform, primary, protectedPaths, records, index, conflicts)
    if (spelling !== undefined) return spelling
    return {
      ...record,
      state: 'invalid',
      detail: structuralInvalidDetail(record, classified.reason, classified.position, platform),
    }
  }
  if (classified.state === 'withheld') {
    if (classified.reason === 'protected-path') {
      const boundary = classified.denyBoundary ?? classified.recordedPath ?? singleGrantOf(record) ?? record.path
      const conflict = protectedConflictOf(boundary, protectedPaths, platform)
      return {
        ...record,
        state: 'invalid',
        invalidReason: 'protected-path',
        detail: conflict === undefined
          ? `the recorded grant "${boundary}" overlaps a protected DSH directory; `
            + 'it stays registered and withheld, and any recorded read-only restriction remains in force'
          : protectedGrantDetail(boundary, conflict),
      }
    }
    if (classified.reason === 'primary-overlap') {
      const boundary = classified.recordedPath ?? classified.denyBoundary ?? singleGrantOf(record) ?? record.path
      const detail = isSamePath(boundary, primary, platform)
        ? `"${boundary}" is this session's workspace root`
        : `"${boundary}" overlaps this session's workspace root`
      return {
        ...record,
        state: 'invalid',
        invalidReason: 'primary-overlap',
        detail: `${detail}; any recorded read-only restriction remains in force`,
      }
    }
    if (classified.reason === 'membership-conflict') {
      const boundary = classified.denyBoundary ?? classified.recordedPath ?? singleGrantOf(record) ?? record.path
      const partners: string[] = []
      for (let other = 0; other < all.length; other += 1) {
        if (other === index) continue
        const otherBoundary = all[other]!.denyBoundary
        if (otherBoundary === undefined || otherBoundary === '') continue
        if (isPathUnder(boundary, otherBoundary, platform) || isPathUnder(otherBoundary, boundary, platform)) {
          partners.push(otherBoundary)
        }
      }
      return membershipConflict(record, boundary, partners)
    }
    // Legacy records never reach this branch because the host always supplies
    // an observation for structurally sound paths; fail closed if one does.
    return {
      ...record,
      state: 'invalid',
      detail: 'the stored root could not be verified against the filesystem',
    }
  }
  if (classified.state === 'missing') {
    return {
      ...record,
      path: classified.canonical ?? record.path,
      state: 'missing',
      detail: 'the directory is not present right now',
    }
  }
  if (classified.state === 'redirected') {
    const canonical = classified.canonical ?? record.path
    const recorded = classified.recordedPath ?? singleGrantOf(record) ?? record.path
    return {
      ...record,
      state: 'redirected',
      detail: `the path now resolves to "${canonical}" instead of the registered "${recorded}"`,
    }
  }
  return { ...record, path: classified.canonical ?? record.path, state: 'available' }
}

/**
 * The package rejects non-canonical spellings (for example a POSIX `//host`
 * spelling, or a dot segment) as structural invalid-path. Historically such
 * an absolute stored record was still judged by its observation; preserve
 * that outcome while the package continues to decide every real structural
 * rule (relative paths, grant encoding, identity, Windows device paths).
 */
function spellingCompatibleStatus(
  classified: ClassifiedRoot,
  record: RegisteredRoot,
  platform: DomainPlatform,
  primary: string,
  protectedPaths: readonly ProtectedPath[],
  records: readonly RegisteredRoot[],
  index: number,
  conflicts: Map<number, string[]>,
): RootStatus | undefined {
  if (classified.reason !== 'not-absolute' && classified.reason !== 'invalid-path') return undefined
  if (typeof record.path !== 'string' || !isAbsolute(record.path)) return undefined
  const recorded = singleRawGrant(record)
  if (recorded === undefined || !isAbsolute(recorded)) return undefined
  if (platform === 'win32' && (isWindowsNetworkOrDevicePath(record.path) || isWindowsNetworkOrDevicePath(recorded))) {
    return undefined
  }
  const observation = observeStoredRoot(record, platform)
  if (observation === undefined) return undefined
  if (observation.status === 'changed') {
    return {
      ...record,
      state: 'redirected',
      detail: `the path now resolves to "${observation.canonical}" instead of the registered "${recorded}"`,
    }
  }
  // The package rejects non-canonical spellings (dot segments, extra
  // separators). Before preserving the historical observation-only outcome,
  // re-apply the protected-boundary, primary-root and membership-overlap rules
  // to the normalized grant: bypassing them would let `root/./sub` or
  // `root//sub` swallow the workspace or a protected DSH directory.
  const boundary = canonicalRoot(recorded)
  const protectedConflict = protectedConflictOf(boundary, protectedPaths, platform)
  if (protectedConflict !== undefined) {
    return {
      ...record,
      state: 'invalid',
      invalidReason: 'protected-path',
      detail: protectedGrantDetail(boundary, protectedConflict),
    }
  }
  if (
    isSamePath(boundary, primary, platform)
    || isPathUnder(boundary, primary, platform)
    || isPathUnder(primary, boundary, platform)
  ) {
    const detail = isSamePath(boundary, primary, platform)
      ? `"${boundary}" is this session's workspace root`
      : `"${boundary}" overlaps this session's workspace root`
    return {
      ...record,
      state: 'invalid',
      invalidReason: 'primary-overlap',
      detail: `${detail}; any recorded read-only restriction remains in force`,
    }
  }
  const partners: string[] = []
  for (let other = 0; other < records.length; other += 1) {
    if (other === index) continue
    const otherRecord = records[other]!
    const otherRaw = singleGrantOf(otherRecord) ?? singleRawGrant(otherRecord)
    if (otherRaw === undefined || !isAbsolute(otherRaw)) continue
    if (platform === 'win32' && isWindowsNetworkOrDevicePath(otherRaw)) continue
    const otherBoundary = canonicalRoot(otherRaw)
    if (isPathUnder(boundary, otherBoundary, platform) || isPathUnder(otherBoundary, boundary, platform)) {
      partners.push(otherBoundary)
      const reverse = conflicts.get(other)
      if (reverse) reverse.push(boundary)
      else conflicts.set(other, [boundary])
    }
  }
  if (partners.length > 0) return membershipConflict(record, boundary, partners)
  if (observation.status === 'missing' || observation.isDirectory === false) {
    return {
      ...record,
      path: observation.canonical,
      state: 'missing',
      detail: 'the directory is not present right now',
    }
  }
  return { ...record, path: observation.canonical, state: 'available' }
}

function membershipConflict(record: RegisteredRoot, boundary: string, partners: readonly string[]): RootStatus {
  return {
    ...record,
    state: 'invalid',
    invalidReason: 'membership-conflict',
    detail: `the recorded grant "${boundary}" overlaps the recorded grant ${partners.map(other => `"${other}"`).join(', ')} — `
      + 'neither membership is granted until one registration is removed, '
      + 'and any recorded read-only restriction remains in force',
  }
}

/** The historical prose for a record the domain classifier rejected structurally. */
function structuralInvalidDetail(
  record: RegisteredRoot,
  reason: ClassifiedRoot['reason'],
  position: number,
  platform: DomainPlatform,
): string {
  if (typeof record.path !== 'string' || record.path === '') return 'the record has no path'
  switch (reason) {
    case 'duplicate-id':
      return `the id "${record.id}" is used by more than one record (entry ${position + 1})`
    case 'missing-grant':
      return 'the record does not say which directory it was granted for'
    case 'ambiguous-grant':
      return 'the record declares more than one grant (ambiguous access)'
    case 'not-absolute': {
      if (platform === 'win32' && (isWindowsNetworkOrDevicePath(record.path) || isWindowsNetworkOrDevicePath(singleRawGrant(record) ?? ''))) {
        return `"${record.path}" is a network or device path, which Windows ACL confinement cannot cover`
      }
      if (!looksAbsolute(record.path, process.platform)) return `"${record.path}" is not an absolute path`
      const recorded = singleRawGrant(record)
      return recorded === undefined
        ? `"${record.path}" is not an absolute path`
        : `the recorded grant "${recorded}" is not an absolute path`
    }
    case 'unsupported-path':
      return `"${record.path}" is a network or device path, which Windows ACL confinement cannot cover`
    case 'invalid-path':
      return `"${record.path}" is not an absolute path`
    case 'invalid-binding':
      return 'the record is not bound to this workspace'
    case undefined:
      return 'the record has no id'
    default:
      return `"${record.path}" is not a valid root record`
  }
}

/** The single raw grant string a record carries, ignoring access cross-checks. */
function singleRawGrant(record: RegisteredRoot): string | undefined {
  const grants = [record.recordedPath, record.readOnlyRecordedPath, record.readWriteRecordedPath]
    .filter((grant): grant is string => typeof grant === 'string' && grant !== '')
  return grants.length === 1 ? grants[0] : undefined
}

/** The caller's protected boundary object matching the domain's overlap verdict. */
function protectedConflictOf(
  candidate: string,
  protectedPaths: readonly ProtectedPath[],
  platform: DomainPlatform,
): ProtectedPath | undefined {
  const found = domainProtectedOverlap(
    candidate,
    protectedPaths as readonly DomainProtectedBoundary[],
    platform,
  )
  if (found === undefined) return undefined
  return protectedPaths.find(boundary => boundary.kind === found.kind && boundary.path === found.path) ?? found
}

/**
 * The single recorded grant a record or status carries — `undefined` unless
 * EXACTLY one grant field holds a non-empty string. Shared by the conflict
 * mapping and {@link reservedRootBoundary}; the stored decoder is the source
 * of the access level, so this never cross-checks the field against `access`.
 */
export function singleGrantOf(record: {
  readonly recordedPath?: string
  readonly readOnlyRecordedPath?: string
  readonly readWriteRecordedPath?: string
}): string | undefined {
  const decoded = decodeStoredAccess({
    id: '' as DomainId,
    path: '',
    ...(record.recordedPath === undefined ? {} : { recordedPath: record.recordedPath }),
    ...(record.readOnlyRecordedPath === undefined ? {} : { readOnlyRecordedPath: record.readOnlyRecordedPath }),
    ...(record.readWriteRecordedPath === undefined ? {} : { readWriteRecordedPath: record.readWriteRecordedPath }),
  })
  return decoded.ok ? decoded.recordedPath : undefined
}

/**
 * The canonical roots a status list grants, in registry order.
 * @param statuses - the statuses to project.
 * @returns the canonical paths of every `available` root.
 */
export function availableRoots(statuses: readonly RootStatus[]): string[] {
  return statuses.filter(status => status.state === 'available').map(status => status.path)
}

/** The detail text the protected-path verdict carries, shared by both marking paths. */
function protectedGrantDetail(grant: string, conflict: ProtectedPath): string {
  return `the recorded grant "${grant}" overlaps the protected DSH directory "${conflict.path}" (${conflict.kind}); `
    + 'it stays registered and withheld, and any recorded read-only restriction remains in force'
}

/**
 * Apply the protected-path verdict to an already-classified list: a status
 * whose recorded grant overlaps a protected directory becomes `invalid` with
 * `invalidReason: 'protected-path'` — the same verdict the pass-one stored
 * check produces, here applied by a consumer that classified elsewhere (a
 * shared-registry follower re-judging an owner snapshot against ITS OWN
 * protected set, which may differ from the owner's). Statuses already
 * `invalid` keep their own verdict — a structural failure is never healed
 * into a trustworthy boundary.
 * @param statuses - the classified statuses to re-mark.
 * @param protectedPaths - the caller's own protected DSH directories.
 * @returns a new list with the verdict applied.
 */
export function markProtectedPaths(statuses: readonly RootStatus[], protectedPaths: readonly ProtectedPath[]): RootStatus[] {
  if (protectedPaths.length === 0) return [...statuses]
  return statuses.map(status => {
    if (status.state === 'invalid') return status
    const grant = singleGrantOf(status)
    if (grant === undefined) return status
    const conflict = protectedOverlap(grant, protectedPaths)
    if (conflict === undefined) return status
    return {
      ...status,
      state: 'invalid',
      invalidReason: 'protected-path',
      detail: protectedGrantDetail(grant, conflict),
    }
  })
}

/**
 * The recorded boundary one status still RESERVES: the grant it was
 * registered for, which a new or revived registration may not overlap merely
 * because the root is currently unusable.
 *
 * `available`, `missing`, `redirected`, and the trustworthy-boundary
 * `invalid` verdicts (`membership-conflict`, `protected-path`, and
 * `primary-overlap`) all carry
 * an intact recorded grant; every other `invalid` verdict means the grant
 * could not be parsed at all, so it reserves — and denies — nothing. This is
 * not an independent authorization table: it derives the boundary from the
 * status list {@link classifyStoredRoots} produced, with the same
 * grant-extraction semantics, so its answer can never disagree with
 * classification.
 * @param status - one classified registration.
 * @returns the absolute recorded boundary, or `undefined` when there is none.
 */
export function reservedRootBoundary(status: RootStatus): string | undefined {
  if (status.state === 'invalid' && status.invalidReason === undefined) return undefined
  const boundary = singleGrantOf(status)
  return boundary !== undefined && isAbsolute(boundary) ? boundary : undefined
}

/**
 * Pair every status with the 1-based ordinal the surfaces accept for it. The
 * ordinal belongs to the POSITION, so it stays correct even for records whose
 * id is duplicated or missing — which is exactly the case where a positional
 * removal is the only unambiguous way to delete one of them.
 * @param statuses - the statuses to index.
 * @returns one entry per status, in the same order.
 */
export function indexedStatuses(statuses: readonly RootStatus[]): IndexedRootStatus[] {
  return statuses.map((status, index) => ({ ordinal: index + 1, status }))
}

/**
 * Resolve one operator-supplied reference against a status list.
 * @param statuses - the statuses to search, in registry order.
 * @param ref - the reference to resolve.
 * @returns the matched status.
 * @throws {RootValidationError} `not-found` when nothing matches, `invalid-ref`
 *   or `ambiguous-target` when the reference is not unique.
 */
export function resolveRootRef(statuses: readonly RootStatus[], ref: RootRef): RootStatus {
  return statuses[resolveRootIndex(statuses, ref)]!
}

/**
 * Resolve one reference to its exact position.
 *
 * Id/path references are accepted only when unique. A `path` spelling that
 * hits more than one record is refused as `ambiguous-target`; an `id` or
 * `entry` collision stays `invalid-ref`, and no match stays `not-found` —
 * all thrown before anything can persist. An `entry` reference also verifies
 * the row identity captured by the surface, so a concurrent reorder cannot
 * turn a click into an operation on a different record.
 */
export function resolveRootIndex(statuses: readonly RootStatus[], ref: RootRef): number {
  const reference = describeRef(ref)
  const matches = (predicate: (status: RootStatus) => boolean): number[] => {
    const result: number[] = []
    for (const [index, status] of statuses.entries()) if (predicate(status)) result.push(index)
    return result
  }
  const indices = ((): number[] => {
    switch (ref.kind) {
      case 'id':
        return matches(status => status.id === ref.id)
      case 'ordinal':
        return ref.ordinal >= 1 && ref.ordinal <= statuses.length ? [ref.ordinal - 1] : []
      case 'path': {
        const canonical = canonicalRoot(expandRootInput(ref.path))
        return matches(status => samePath(status.path, canonical))
      }
      case 'entry': {
        const sameEntry = (status: RootStatus): boolean => status.id === ref.id
          && samePath(status.path, ref.path)
          && status.addedAt === ref.addedAt
        const found = matches(sameEntry)
        if (found.length !== 1) return found
        const expected = ref.ordinal - 1
        return expected === found[0] ? [expected] : found
      }
    }
  })()
  if (indices.length === 0) {
    throw new RootValidationError('not-found', `no registered root matches ${reference}`, { reference })
  }
  if (indices.length > 1) {
    throw new RootValidationError(
      ref.kind === 'path' ? 'ambiguous-target' : 'invalid-ref',
      `${reference} matches more than one registered root; use its displayed number`,
      { reference },
    )
  }
  return indices[0]!
}

/** Capture a list row as a mutation-safe reference. */
export function entryRootRef(status: RootStatus, ordinal: number): RootRef {
  return { kind: 'entry', ordinal, id: status.id, path: status.path, addedAt: status.addedAt }
}

/**
 * Remove exactly ONE record — the one the reference names — from a status list.
 *
 * Removing by id is rejected when it is ambiguous (`invalid-ref`), and
 * removing by path spelling is rejected when it hits several records
 * (`ambiguous-target`). Exact entry or ordinal references address one record,
 * so a duplicate-id pair can be cleaned up one entry at a time without
 * turning one operation into several.
 * @param statuses - the statuses to remove from.
 * @param ref - which record to remove.
 * @returns a new list without that record, order preserved.
 * @throws {RootValidationError} `not-found` when the reference matches nothing.
 */
export function removeStatusAt(statuses: readonly RootStatus[], ref: RootRef): RootStatus[] {
  const index = resolveRootIndex(statuses, ref)
  return statuses.filter((_status, position) => position !== index)
}

/** Render one reference for messages. */
function describeRef(ref: RootRef): string {
  switch (ref.kind) {
    case 'id':
      return `id "${ref.id}"`
    case 'ordinal':
      return `#${ref.ordinal}`
    case 'path':
      return `"${ref.path}"`
    case 'entry':
      return `entry #${ref.ordinal} (${ref.path})`
  }
}
