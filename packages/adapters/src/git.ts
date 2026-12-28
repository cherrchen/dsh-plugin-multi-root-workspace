/**
 * Node Git metadata inventory for the S6-5 worktree features.
 *
 * Discovery reads only the checkout's own `.git` pointer, admin/common
 * config, HEAD and index header through bounded no-follow descriptors. It
 * never spawns Git and never reads objects, global config or outside indexes.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/git
 */

import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fail, ok, type Budget, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Access, Hash, Id } from '@dsh-plugin-multi-root-workspace/domain'
import {
  checkoutProof,
  inspectGitLayout as inspectGitLayoutInternal,
  listWorktreeAdminNames,
  resolveCheckout,
  resolveWorktreeAdminCandidate,
  validateGitPath,
  type GitInactiveReason,
  type GitLayoutInspection,
  type GitResolvedCheckout,
} from './internal/git-layout.ts'

export { checkoutProof, inspectGitLayoutInternal as inspectGitLayout }
export type { GitInactiveReason, GitLayoutInspection, GitResolvedCheckout }

/** Alias kept for feature-side diagnostics. */
export const inspectLayout = inspectGitLayoutInternal

/** One active worktree candidate discovered from Git metadata. */
export type GitWorktreeCandidate = Readonly<{
  id: Id
  proof: Hash
  kind: 'A' | 'B'
  path: string
  rootPath: string
  canonical: string
  canonicalPath: string
  /** Canonical common Git directory (both spellings). */
  common: string
  commonDir: string
  adminDir?: string
  adminId?: string
  adminGitdir?: string
  adminHead?: string
  commonHead?: string
  branch?: string
  ambiguousPath: boolean
  ambiguousLabel?: string
  access: Access
  label?: string
  reason?: string
}>

export type GitDiscoverInput =
  | string
  | Readonly<{ canonical?: string; anchor?: Readonly<{ canonical: string }>; path?: string }>
  | Readonly<{ primarySpelling: string }>

export type GitRecheckVerdict = 'same' | 'stale' | 'missing'

export type GitDiscoverOptions = Readonly<{ budget?: Budget }>

export type GitConfirmExpected =
  | string
  | Readonly<{ dev?: string; ino?: string; canonical?: string; proof?: string }>

export type GitWorktreeInventory = Readonly<{
  discover(primaryOrAnchored: GitDiscoverInput, budget?: Budget): Promise<Result<readonly GitWorktreeCandidate[]>>
  discoverWorktrees(primaryRoot: string, options?: GitDiscoverOptions): Promise<Result<readonly GitWorktreeCandidate[]>>
  recheck(primaryOrKey: unknown, idOrCandidate?: unknown, proofOrBudget?: unknown): Promise<Result<GitRecheckVerdict>>
  recheckWorktree(primaryRoot: string, candidate: unknown): Promise<Result<GitRecheckVerdict>>
  confirmMissing(path: string, expected?: GitConfirmExpected): Promise<Result<boolean>>
  inspectLayout(root: string): Promise<GitLayoutInspection>
}>

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { code?: unknown }
  return typeof candidate.code === 'string' ? candidate.code : undefined
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isBudget(value: unknown): value is Budget {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { signal?: unknown; deadlineMonoMs?: unknown }
  return typeof candidate.deadlineMonoMs === 'number'
    && typeof candidate.signal === 'object'
    && candidate.signal !== null
    && 'aborted' in candidate.signal
}

function budgetDenial(budget: Budget | undefined): Result<never> | undefined {
  if (budget === undefined) return undefined
  if (budget.signal.aborted) return fail('cancelled', 'the Git inventory operation was cancelled')
  if (performance.now() > budget.deadlineMonoMs) return fail('timeout', 'the Git inventory deadline elapsed')
  return undefined
}

function primaryRootOf(input: unknown): string | undefined {
  if (typeof input === 'string') return input
  if (typeof input !== 'object' || input === null) return undefined
  const record = input as Record<string, unknown>
  if (typeof record.primarySpelling === 'string') return record.primarySpelling
  if (typeof record.canonical === 'string') return record.canonical
  if (typeof record.path === 'string') return record.path
  const anchor = record.anchor
  if (typeof anchor === 'object' && anchor !== null) {
    const anchorCanonical = (anchor as Record<string, unknown>).canonical
    if (typeof anchorCanonical === 'string') return anchorCanonical
  }
  return undefined
}

function candidateId(kind: 'A' | 'B', canonical: string, commonDir: string): Id {
  const hex = createHash('sha256')
    .update(`git-worktree-candidate\u00001\u0000${kind}\u0000${commonDir}\u0000${canonical}`, 'utf8')
    .digest('hex')
  const uuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-')
  return uuid as Id
}

function proofHash(checkout: GitResolvedCheckout): Hash {
  return checkoutProof(checkout) as Hash
}

function branchOf(head: string | undefined): string | undefined {
  if (head === undefined) return undefined
  const prefix = 'ref: refs/heads/'
  return head.startsWith(prefix) ? head.slice(prefix.length) : undefined
}

function candidateFrom(
  kind: 'A' | 'B',
  checkout: GitResolvedCheckout,
  options: { readonly ambiguousPath: boolean; readonly label?: string },
): GitWorktreeCandidate {
  const commonDir = checkout.commonDir
  const canonical = checkout.canonical
  const adminDir = kind === 'A' ? commonDir : checkout.adminDir
  const branch = branchOf(checkout.head)
  return {
    id: candidateId(kind, canonical, commonDir),
    proof: proofHash(checkout),
    kind,
    path: canonical,
    rootPath: canonical,
    canonical,
    canonicalPath: canonical,
    common: commonDir,
    commonDir,
    ...(adminDir === undefined ? {} : { adminDir }),
    ...(checkout.adminId === undefined ? {} : { adminId: checkout.adminId }),
    ...(checkout.adminDir === undefined ? {} : { adminGitdir: checkout.adminDir }),
    ...(checkout.adminHead === undefined ? {} : { adminHead: checkout.adminHead }),
    ...(checkout.commonHead === undefined ? {} : { commonHead: checkout.commonHead }),
    ...(branch === undefined ? {} : { branch }),
    ambiguousPath: options.ambiguousPath,
    ...(options.ambiguousPath ? { ambiguousLabel: 'The main checkout path shown may be the parent directory of the Git store rather than the checkout itself; confirm exactly the path displayed.' } : {}),
    access: 'inherit',
    ...(options.label === undefined ? {} : { label: options.label }),
  }
}

async function safeResolve(root: string): Promise<GitResolvedCheckout | undefined> {
  try {
    validateGitPath(root)
    return await resolveCheckout(root)
  } catch {
    return undefined
  }
}

async function collectCandidates(primaryRoot: string): Promise<readonly GitWorktreeCandidate[]> {
  const primary = await safeResolve(primaryRoot)
  if (primary === undefined) return []
  const candidates: GitWorktreeCandidate[] = []

  if (primary.shape === 'linked' && basename(primary.commonDir) === '.git') {
    const mainRoot = dirname(primary.commonDir)
    if (mainRoot !== primary.canonical) {
      try {
        const dotGit = join(mainRoot, '.git')
        const dotGitInfo = await lstat(dotGit)
        if (!dotGitInfo.isSymbolicLink() && dotGitInfo.isDirectory()) {
          const main = await safeResolve(mainRoot)
          if (main !== undefined
            && main.shape === 'main'
            && main.canonical === mainRoot
            && main.commonDir === primary.commonDir) {
            candidates.push(candidateFrom('A', main, { ambiguousPath: true, label: 'main-checkout' }))
          }
        }
      } catch {
        // No A candidate when the main checkout cannot be proven.
      }
    }
  }

  let names: readonly string[] = []
  try {
    names = await listWorktreeAdminNames(primary.commonDir)
  } catch {
    names = []
  }
  const linkedCandidates: GitWorktreeCandidate[] = []
  for (const name of names) {
    const admin = await resolveWorktreeAdminCandidate(primary.commonDir, name)
    if (admin === undefined) continue
    if (admin.root === primary.canonical) continue
    const resolved = await safeResolve(admin.root)
    if (resolved === undefined) continue
    if (resolved.shape !== 'linked') continue
    if (resolved.commonDir !== primary.commonDir) continue
    if (resolved.adminDir !== admin.adminDir) continue
    if (resolved.adminId !== name) continue
    if (resolved.canonical !== admin.root) continue
    linkedCandidates.push(candidateFrom('B', resolved, { ambiguousPath: false }))
  }
  linkedCandidates.sort((left, right) => (left.canonical < right.canonical ? -1 : left.canonical > right.canonical ? 1 : 0))
  candidates.push(...linkedCandidates)
  return candidates
}

async function discoverInternal(
  primaryOrAnchored: unknown,
  budgetOrUndefined?: unknown,
): Promise<Result<readonly GitWorktreeCandidate[]>> {
  const primaryRoot = primaryRootOf(primaryOrAnchored)
  if (primaryRoot === undefined) {
    return fail('invalid-input', 'the Git inventory requires a primary checkout path')
  }
  const budget = isBudget(budgetOrUndefined) ? budgetOrUndefined : undefined
  const denied = budgetDenial(budget)
  if (denied !== undefined) return denied
  try {
    validateGitPath(primaryRoot)
  } catch {
    return fail('invalid-input', 'the Git checkout path must be absolute and contain no control characters')
  }
  const candidates = await collectCandidates(primaryRoot)
  const after = budgetDenial(budget)
  if (after !== undefined) return after
  return ok(candidates)
}

interface RecheckExpectation {
  readonly primaryRoot?: string
  readonly id?: string
  readonly proof?: string
  readonly path?: string
}

function parseExpectation(first: unknown, second: unknown, third: unknown): RecheckExpectation {
  let primaryRoot = primaryRootOf(first)
  let id: string | undefined
  let proof: string | undefined
  let candidatePath: string | undefined
  if (typeof second === 'object' && second !== null) {
    const record = second as Record<string, unknown>
    if (typeof record.proof === 'string') proof = record.proof
    if (typeof record.id === 'string') id = record.id
    for (const key of ['canonical', 'canonicalPath', 'path', 'rootPath']) {
      const value = record[key]
      if (typeof value === 'string' && value.length > 0) {
        candidatePath = value
        break
      }
    }
    if (typeof third === 'string' && proof === undefined) proof = third
  } else if (typeof second === 'string') {
    id = second
    if (typeof third === 'string') proof = third
  }
  if (second === undefined && typeof first === 'object' && first !== null) {
    const record = first as Record<string, unknown>
    if (primaryRoot === undefined && typeof record.canonical === 'string') primaryRoot = record.canonical
    if (candidatePath === undefined) {
      for (const key of ['canonical', 'canonicalPath', 'path', 'rootPath']) {
        const value = record[key]
        if (typeof value === 'string' && value.length > 0) {
          candidatePath = value
          break
        }
      }
    }
    if (proof === undefined && typeof record.proof === 'string') proof = record.proof
    if (id === undefined && typeof record.id === 'string') id = record.id
  }
  return {
    ...(primaryRoot === undefined ? {} : { primaryRoot }),
    ...(id === undefined ? {} : { id }),
    ...(proof === undefined ? {} : { proof }),
    ...(candidatePath === undefined ? {} : { path: candidatePath }),
  }
}

const identityKeys = [
  'kind',
  'common',
  'commonDir',
  'adminDir',
  'adminId',
  'adminGitdir',
  'adminHead',
  'commonHead',
  'branch',
  'ambiguousPath',
  'ambiguousLabel',
] as const

async function recheckInternal(
  primaryOrKey: unknown,
  idOrCandidate?: unknown,
  proofOrBudget?: unknown,
): Promise<Result<GitRecheckVerdict>> {
  const expectation = parseExpectation(primaryOrKey, idOrCandidate, proofOrBudget)
  const budget = isBudget(proofOrBudget) ? proofOrBudget : undefined
  const denied = budgetDenial(budget)
  if (denied !== undefined) return denied
  // Snapshot supplied identity metadata before the first await so a caller
  // mutating the candidate record cannot rewrite what is being re-proven.
  // Non-identity fields such as access, label and reason stay user data and
  // are never part of the rediscovery match.
  const identity: Array<readonly [(typeof identityKeys)[number], unknown]> = []
  if (typeof idOrCandidate === 'object' && idOrCandidate !== null) {
    const record = idOrCandidate as Record<string, unknown>
    for (const key of identityKeys) {
      if (Object.hasOwn(record, key)) identity.push([key, record[key]])
    }
  }
  const matchesIdentity = (candidate: GitWorktreeCandidate): boolean => identity.every(([key, value]) => candidate[key] === value)
  if (expectation.path !== undefined && typeof idOrCandidate === 'object' && idOrCandidate !== null) {
    const record = idOrCandidate as Record<string, unknown>
    if (['canonical', 'canonicalPath', 'path', 'rootPath'].some(key => Object.hasOwn(record, key) && record[key] !== expectation.path)) {
      return ok('stale')
    }
  }
  if (expectation.path !== undefined) {
    const missing = await confirmMissingPath(expectation.path, undefined)
    const cancelled = budgetDenial(budget)
    if (cancelled !== undefined) return cancelled
    if (!missing.ok) return missing
    if (missing.value) return ok('missing')
  }
  if (expectation.primaryRoot === undefined && expectation.path === undefined) {
    return fail('invalid-input', 'the Git recheck requires a primary root or candidate path')
  }

  // An explicit primary plus candidate re-proves association under the current
  // primary checkout; a same path or proof outside that primary is stale.
  if (expectation.path !== undefined && idOrCandidate !== undefined) {
    if (!expectation.primaryRoot || (!expectation.id && !expectation.proof)) {
      return fail('invalid-input', 'the Git recheck requires a primary checkout and candidate identity')
    }
    const current = await discoverInternal(expectation.primaryRoot, proofOrBudget)
    if (!current.ok) return current
    const same = current.value.some(candidate => candidate.canonical === expectation.path
      && (expectation.id === undefined || candidate.id === expectation.id)
      && (expectation.proof === undefined || candidate.proof === expectation.proof)
      && matchesIdentity(candidate))
    return ok(same ? 'same' : 'stale')
  }

  if (expectation.path !== undefined) {
    const fresh = await safeResolve(expectation.path)
    if (fresh !== undefined) {
      if (expectation.proof !== undefined) {
        return ok(proofHash(fresh) === expectation.proof ? 'same' : 'stale')
      }
      if (expectation.id !== undefined) {
        const kind = fresh.shape === 'main' ? 'A' : 'B'
        return ok(candidateId(kind, fresh.canonical, fresh.commonDir) === expectation.id ? 'same' : 'stale')
      }
      return ok('same')
    }
    // The candidate path exists (checked above) but its metadata is no longer
    // provable: stale, never missing.
    return ok('stale')
  }

  const primaryRoot = expectation.primaryRoot
  if (primaryRoot === undefined) {
    return fail('invalid-input', 'the Git recheck requires a primary root')
  }
  try {
    validateGitPath(primaryRoot)
  } catch {
    return fail('invalid-input', 'the Git checkout path must be absolute and contain no control characters')
  }
  let rootInfo
  try {
    rootInfo = await lstat(primaryRoot)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return ok('missing')
    if (code === 'EACCES' || code === 'EPERM') return fail('permission-denied', 'the primary checkout path is not accessible')
    return fail('io-error', 'the primary checkout path could not be inspected')
  }
  if (!rootInfo.isDirectory() && !rootInfo.isSymbolicLink()) return ok('missing')
  const primary = await safeResolve(primaryRoot)
  if (primary === undefined) {
    // The path exists but the metadata cannot be proven; a candidate in an
    // unsupported layout is stale, not silently missing.
    return ok('stale')
  }
  const candidates = await collectCandidates(primaryRoot)
  if (expectation.id !== undefined) {
    const matched = candidates.find(candidate => candidate.id === expectation.id)
    if (matched === undefined) return ok('missing')
    if (!matchesIdentity(matched)) return ok('stale')
    if (expectation.proof !== undefined) {
      return ok(matched.proof === expectation.proof ? 'same' : 'stale')
    }
    return ok('same')
  }
  if (expectation.proof !== undefined) {
    const matched = candidates.find(candidate => candidate.proof === expectation.proof && matchesIdentity(candidate))
    return ok(matched === undefined ? 'stale' : 'same')
  }
  return fail('invalid-input', 'the Git recheck requires a candidate id or proof')
}

type ConfirmExpectation = Readonly<{
  canonical?: string
  dev?: string
  ino?: string
  proof?: string
}>

function validateExpectedCanonical(value: unknown): Result<string> {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || hasControlCharacters(value) || !isAbsolute(value)) {
    return fail('invalid-input', 'the missing-path expectation canonical path must be absolute and contain no control characters')
  }
  return ok(value)
}

function parseConfirmExpectation(expected: unknown): Result<ConfirmExpectation | undefined> {
  if (expected === undefined) return ok(undefined)
  if (typeof expected === 'string') {
    const canonical = validateExpectedCanonical(expected)
    if (!canonical.ok) return canonical
    return ok({ canonical: canonical.value })
  }
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) {
    return fail('invalid-input', 'the missing-path expectation must be a canonical path or an identity object')
  }
  const record = expected as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 0) {
    return fail('invalid-input', 'the missing-path expectation must contain an identity field')
  }
  for (const key of keys) {
    if (key !== 'canonical' && key !== 'dev' && key !== 'ino' && key !== 'proof') {
      return fail('invalid-input', 'the missing-path expectation contains an unsupported field')
    }
  }
  const fields: { canonical?: string; dev?: string; ino?: string; proof?: string } = {}
  if (Object.prototype.hasOwnProperty.call(record, 'canonical')) {
    const canonical = validateExpectedCanonical(record.canonical)
    if (!canonical.ok) return canonical
    fields.canonical = canonical.value
  }
  if (Object.prototype.hasOwnProperty.call(record, 'dev')) {
    if (typeof record.dev !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(record.dev)) {
      return fail('invalid-input', 'the missing-path expectation dev must be a decimal device identifier')
    }
    fields.dev = record.dev
  }
  if (Object.prototype.hasOwnProperty.call(record, 'ino')) {
    if (typeof record.ino !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(record.ino)) {
      return fail('invalid-input', 'the missing-path expectation ino must be a decimal inode identifier')
    }
    fields.ino = record.ino
  }
  if (Object.prototype.hasOwnProperty.call(record, 'proof')) {
    if (typeof record.proof !== 'string' || !/^[0-9a-f]{64}$/u.test(record.proof)) {
      return fail('invalid-input', 'the missing-path expectation proof must be lowercase SHA-256 hex')
    }
    fields.proof = record.proof
  }
  return ok(fields)
}

async function confirmMissingPath(path: string, expected: GitConfirmExpected | undefined): Promise<Result<boolean>> {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || hasControlCharacters(path) || !isAbsolute(path)) {
    return fail('invalid-path', 'the path to confirm missing must be absolute and contain no control characters')
  }
  const expectation = parseConfirmExpectation(expected)
  if (!expectation.ok) return expectation
  if (expectation.value?.canonical !== undefined && resolve(expectation.value.canonical) !== resolve(path)) {
    return fail('invalid-input', 'the missing-path expectation canonical path does not match the requested path')
  }
  try {
    await lstat(path)
    return ok(false)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return ok(true)
    if (code === 'EACCES' || code === 'EPERM') {
      return fail('permission-denied', 'the path cannot be inspected to confirm it is missing')
    }
    if (code === 'ELOOP' || code === 'ENAMETOOLONG' || code === 'EINVAL') {
      return fail('invalid-path', 'the path cannot be inspected to confirm it is missing')
    }
    return fail('io-error', 'the path cannot be inspected to confirm it is missing')
  }
}

/**
 * Create the Node Git metadata inventory.
 */
export function createNodeGitInventory(): GitWorktreeInventory {
  return {
    discover: (primaryOrAnchored, budget) => discoverInternal(primaryOrAnchored, budget),
    discoverWorktrees: (primaryRoot, options) => discoverInternal(primaryRoot, options?.budget),
    recheck: (primaryOrKey, idOrCandidate, proofOrBudget) => recheckInternal(primaryOrKey, idOrCandidate, proofOrBudget),
    recheckWorktree: (primaryRoot, candidate) => recheckInternal(primaryRoot, candidate),
    confirmMissing: (path, expected) => confirmMissingPath(path, expected),
    inspectLayout: inspectGitLayoutInternal,
  }
}

/** Confirm that a path is absent without treating an inaccessible path as missing. */
export async function confirmMissing(path: string, expected?: GitConfirmExpected): Promise<Result<boolean>> {
  return await confirmMissingPath(path, expected)
}
