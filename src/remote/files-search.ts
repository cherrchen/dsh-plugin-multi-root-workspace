/**
 * The bounded in-root workspace search (ADR-0054 P5): an upstream-parity
 * `rg --files` model — lowercase substring on the basename (or on the whole
 * root-relative path when the query contains `/`), directories emitted only
 * as inferred ancestors of eligible files, sorted shallow-first by depth
 * then lexicographic path, VCS metadata unconditionally excluded, and
 * literal-escaped exclusion paths whose subtree is never visited.
 *
 * Ignore sources mirror ripgrep: `.rgignore` > `.ignore` > `.gitignore` >
 * `.git/info/exclude`, deeper sources decided first within each tier and a
 * negation overriding less-precedent matches. `.gitignore` and
 * `.git/info/exclude` apply only inside an in-root Git marker (`readdir`
 * `.git` entry — a `.git` FILE counts as a worktree marker, but its
 * external gitdir is never resolved, and `info/exclude` is read only when
 * `.git` is a real directory); `.rgignore` and `.ignore` apply always when
 * `respectGitignore`. Remote global/user ignore configuration and
 * out-of-root ancestors are intentionally absent — ripgrep semantics that
 * require outside-root state cannot exist here.
 *
 * Completeness is strict: any traversal or ignore budget exhausted, any
 * listing drift or unreadable descendant sets `incomplete`; only the
 * result-count and encoded-size caps set `truncated`. The two flags are
 * never conflated, and filtered output is never reported complete.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote/files-search
 */
import ignore, { type Ignore } from 'ignore'

import {
  REMOTE_FILES_SEARCH_LIMITS,
  RemoteFilesError,
  validRemoteRelativePath,
  type RemoteFilesFailureCode,
  type RemoteFilesListing,
  type RemoteFilesSearchMatch,
  type RemoteFilesSearchRequest,
  type RemoteFilesSearchResult,
} from './files-contract.ts'

/** Metadata internals ripgrep never lists or traverses, at any depth. */
const VCS_NAMES = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'])

/** Rule tiers in precedence order; `.rgignore` wins over everything below it. */
const TIER_RGIGNORE = 0
const TIER_IGNORE = 1
const TIER_GITIGNORE = 2
const TIER_EXCLUDE = 3

/**
 * The descendant failures an unreadable subtree reports as `incomplete`
 * rather than rejecting the whole search. Root listings, authorization,
 * connection, cancellation and timeout failures always reject.
 */
const DESCENDANT_CODES = new Set<RemoteFilesFailureCode>([
  'permission-denied',
  'directory-not-found',
  'not-directory',
  'path-escapes-root',
  'invalid-listing',
  'file-not-found',
  'not-regular-file',
  'file-too-large',
  'file-changed',
  'invalid-content',
])

/** A missing `.git/info/exclude` (or its ancestor dirs) is normal, never drift. */
const MISSING_OK_CODES = new Set<RemoteFilesFailureCode>(['file-not-found', 'directory-not-found', 'not-directory'])

interface RuleSource {
  /** The directory the rules are relative to ('' is the root). */
  readonly base: string
  readonly tier: number
  /** Directory depth of `base`; deeper sources are decided first within a tier. */
  readonly depth: number
  readonly engine: Ignore
  /** The retained rule count — feeds the bounded ignore-work accounting. */
  readonly rules: number
}

interface DirectoryFrame {
  /** Root-relative path of the directory ('' is the root). */
  readonly rel: string
  /** Whether this directory sits inside an in-root Git marker. */
  readonly inRepo: boolean
  /** Rule sources collected from every ancestor of this directory. */
  readonly sources: readonly RuleSource[]
}

const IGNORE_FILENAMES: readonly [string, number][] = [
  ['.rgignore', TIER_RGIGNORE],
  ['.ignore', TIER_IGNORE],
  ['.gitignore', TIER_GITIGNORE],
]

function depthOf(rel: string): number {
  return rel === '' ? 0 : rel.split('/').length
}

function descendant(error: unknown): RemoteFilesFailureCode | undefined {
  if (error instanceof RemoteFilesError && DESCENDANT_CODES.has(error.code)) return error.code
  return undefined
}

/**
 * Search one remote root for paths matching `request` (ADR-0054 P5).
 *
 * `fs.list` must run the service's canonical probes around a bounded
 * `READDIR`; `fs.readIgnore` must run the verified ordinary-file read with
 * its `maxBytes` bound honored (the caller caps it at what remains of the
 * ignore byte budget). Both run on the caller's owned channel.
 */
export async function searchRemoteWorkspace(
  request: RemoteFilesSearchRequest,
  fs: {
    list(relative: string): Promise<RemoteFilesListing>
    readIgnore(relative: string, maxBytes: number): Promise<Uint8Array>
  },
  signal: AbortSignal,
): Promise<RemoteFilesSearchResult> {
  const limits = REMOTE_FILES_SEARCH_LIMITS
  const needle = request.query.toLowerCase()
  const byPath = request.query.includes('/')
  const matches = new Map<string, RemoteFilesSearchMatch>()
  const admit = (path: string, type: RemoteFilesSearchMatch['type']): void => {
    if ((byPath ? path : path.slice(path.lastIndexOf('/') + 1)).toLowerCase().includes(needle)) {
      matches.set(path, { path, type })
    }
  }
  // Literal exclusions: a bare name matches the basename at any depth, a
  // path containing '/' matches the exact root-relative path — and the
  // subtree below it is never visited (glob escaping is literal on input).
  const exclusions = new Set(request.excludedPaths)
  const excluded = (name: string, path: string): boolean => exclusions.has(name) || exclusions.has(path)

  let incomplete = false
  let exhausted = false
  let checked = 0
  let directories = 0
  let ignoreAttempts = 0
  let ignoreBytesUsed = 0
  let ignoreWork = 0
  // Once the match-work budget is spent no more rules run — CPU stays
  // bounded against hostile rule files, and the result is `incomplete`.
  let ignoreSpent = false

  const decoder = new TextDecoder('utf-8', { fatal: true })

  /**
   * Read one ignore source through the shared budget. Attempts count BEFORE
   * I/O; the actual read is capped at `min(ignoreFileBytes, remaining total)`
   * so a late file never pulls its whole 32 KiB budget. Returns the rule
   * engine or `undefined`; any failure sets `incomplete` unless `missingOk`
   * (only `.git/info/exclude` may be absent silently).
   */
  const readRules = async (relative: string, missingOk: boolean): Promise<{ engine: Ignore; rules: number } | undefined> => {
    if (ignoreAttempts >= limits.ignoreFiles || exhausted) { incomplete = true; return undefined }
    const maxBytes = Math.min(limits.ignoreFileBytes, limits.ignoreBytes - ignoreBytesUsed)
    if (maxBytes <= 0) { incomplete = true; return undefined }
    ignoreAttempts++
    let bytes: Uint8Array
    try {
      bytes = await fs.readIgnore(relative, maxBytes)
    } catch (error) {
      if (missingOk && error instanceof RemoteFilesError && MISSING_OK_CODES.has(error.code)) return undefined
      const code = descendant(error)
      if (code === undefined) throw error
      incomplete = true
      return undefined
    }
    ignoreBytesUsed += bytes.byteLength
    let text: string
    try {
      text = decoder.decode(bytes)
    } catch {
      // Undecodable UTF-8 must not make filtered output look complete.
      incomplete = true
      return undefined
    }
    // Bound the RegExp input BEFORE it reaches the ignore engine: over-long
    // or wildcard-dense rules are dropped rather than compiled, and every
    // dropped rule marks the result `incomplete` — filtered output is never
    // reported complete. Wildcard counting is deliberately conservative:
    // `*+`, `?` and `[` each count one group, escaped or not.
    const kept: string[] = []
    for (const line of text.split(/\r?\n/u)) {
      if (line === '' || line.startsWith('#')) continue
      if (Buffer.byteLength(line, 'utf8') > limits.ignorePatternBytes
        || (line.match(/\*+|\?|\[/gu)?.length ?? 0) > limits.ignorePatternWildcards) {
        incomplete = true
        continue
      }
      kept.push(line)
    }
    try {
      return { engine: ignore({ ignorecase: false }).add(kept.join('\n')), rules: kept.length }
    } catch {
      // A pattern the ignore engine rejects must not look complete either.
      incomplete = true
      return undefined
    }
  }

  /**
   * Whether `path` (root-relative, known to sit under the sources' bases)
   * is ignored by the applicable rule stack. Sources are decided
   * highest-precedence first: `.rgignore`, then `.ignore`, then
   * `.gitignore` (only inside a Git marker), then `.git/info/exclude`;
   * deeper sources first within each tier. A negation decision is final —
   * it overrides any less-precedent match — and an ignored directory is
   * never descended, since a negation cannot resurrect its descendant.
   */
  const isIgnored = (path: string, directory: boolean, sources: readonly RuleSource[], inRepo: boolean): boolean => {
    for (const source of sources) {
      if (source.tier === TIER_GITIGNORE && !inRepo) continue
      const rel = source.base === '' ? path
        : path.startsWith(`${source.base}/`) ? path.slice(source.base.length + 1)
        : undefined
      if (rel === undefined || rel === '') continue
      // The work account is spent BEFORE the engine runs — once over, the
      // budget stays spent and no further rules ever execute.
      if (ignoreSpent) return false
      ignoreWork += source.rules * (1 + rel.length)
      if (ignoreWork > limits.ignoreWork) {
        // Over the total threshold the traversal stops outright: admitting
        // the entry unfiltered would keep producing results the rules never
        // judged, so the breach ends the walk like the entry budget does.
        ignoreSpent = true
        incomplete = true
        exhausted = true
        return false
      }
      let verdict: ReturnType<Ignore['test']>
      try {
        verdict = source.engine.test(rel + (directory ? '/' : ''))
      } catch {
        incomplete = true
        continue
      }
      if (verdict.ignored) return true
      if (verdict.unignored) return false
    }
    return false
  }

  const pending: DirectoryFrame[] = [{ rel: '', inRepo: false, sources: [] }]
  while (pending.length !== 0 && !exhausted) {
    const frame = pending.pop() as DirectoryFrame
    signal.throwIfAborted()
    directories++
    if (directories > limits.directories) { incomplete = true; break }
    let listing: RemoteFilesListing
    try {
      listing = await fs.list(frame.rel)
    } catch (error) {
      const code = descendant(error)
      if (code === undefined || frame.rel === '') throw error
      incomplete = true
      continue
    }
    if (listing.truncated) incomplete = true
    const entries = [...listing.entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    // The Git marker participates in repo detection before the hidden/VCS
    // filters: ripgrep honors `.gitignore` anywhere below a `.git` entry —
    // a `.git` file included — but never resolves an external gitdir, and
    // only an ordinary file or real directory marks a repo: a symlinked or
    // special `.git` cannot smuggle gitignore scope in.
    const gitMarker = entries.find(entry => entry.name === '.git'
      && (entry.type === 'file' || entry.type === 'directory'))
    const inRepo = frame.inRepo || gitMarker !== undefined

    // Rule reads are part of the traversal, not of the hidden filter:
    // ignore files contribute their rules even while dot-entries are
    // skipped as results. Only `respectGitignore` acquires them.
    const ownSources: RuleSource[] = []
    if (request.respectGitignore && !exhausted) {
      for (const [name, tier] of IGNORE_FILENAMES) {
        if (exhausted) break
        if (!entries.some(entry => entry.name === name && entry.type === 'file')) continue
        const rules = await readRules(frame.rel === '' ? name : `${frame.rel}/${name}`, false)
        if (rules !== undefined) ownSources.push({ base: frame.rel, tier, depth: depthOf(frame.rel), engine: rules.engine, rules: rules.rules })
      }
      // `.git/info/exclude` is scoped to the repo rooted HERE and read only
      // when `.git` is a real directory — a `.git` file worktree marker has
      // no inside to read, and a missing info/exclude is normal.
      if (!exhausted && gitMarker?.type === 'directory') {
        const rules = await readRules(`${frame.rel === '' ? '' : `${frame.rel}/`}.git/info/exclude`, true)
        if (rules !== undefined) ownSources.push({ base: frame.rel, tier: TIER_EXCLUDE, depth: depthOf(frame.rel), engine: rules.engine, rules: rules.rules })
      }
    }
    const sources = [...frame.sources, ...ownSources].sort((a, b) => a.tier - b.tier || b.depth - a.depth)

    const descend: DirectoryFrame[] = []
    for (const entry of entries) {
      checked++
      if (checked > limits.entries) { incomplete = true; exhausted = true; break }
      const path = frame.rel === '' ? entry.name : `${frame.rel}/${entry.name}`
      // Generated paths are validated before they are stored or listed —
      // names already passed `validRemoteName` on the wire, so a violation
      // here can only be path-length drift.
      if (!validRemoteRelativePath(path)) { incomplete = true; continue }
      if (!request.includeHidden && entry.name.startsWith('.')) continue
      if (VCS_NAMES.has(entry.name)) continue
      if (excluded(entry.name, path)) continue
      if (entry.type === 'symlink' || entry.type === 'other') continue
      const directory = entry.type === 'directory'
      if (request.respectGitignore && isIgnored(path, directory, sources, inRepo)) continue
      if (exhausted) break
      if (!directory) {
        admit(path, 'file')
        let end = path.lastIndexOf('/')
        while (end !== -1) {
          admit(path.slice(0, end), 'directory')
          end = path.lastIndexOf('/', end - 1)
        }
        continue
      }
      if (depthOf(path) > limits.depth) { incomplete = true; continue }
      descend.push({ rel: path, inRepo, sources })
    }
    // Pop order is traversal order: push reversed so the sorted order wins.
    for (let i = descend.length - 1; i >= 0; i--) pending.push(descend[i] as DirectoryFrame)
  }

  const sorted = [...matches.values()].sort(
    (a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  )
  let truncated = false
  if (sorted.length > limits.matches) { sorted.length = limits.matches; truncated = true }
  const result: RemoteFilesSearchResult = { matches: sorted, incomplete, truncated }
  // The encoded-answer cap is a result limit like the count cap: drop the
  // deepest last matches until the strict schema's 512 KiB bound holds.
  while (result.matches.length !== 0
    && new TextEncoder().encode(JSON.stringify(result)).byteLength > limits.responseBytes) {
    result.matches.pop()
    result.truncated = true
  }
  return result
}
