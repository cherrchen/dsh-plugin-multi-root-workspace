/** Reconcile native instruction overlap by producer metadata, never by parsing prose. */

import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { digestValue, isNonEmptyText, isRecord } from './contracts.ts'
import { AUTO_REVIEW_ERROR_CODES } from './review-release.ts'
import type {
  ReviewContextSnapshot,
  ReviewInstructionConstraint,
  ReviewInstructionSource,
} from './review-context.ts'
import {
  normalizeReviewPath,
  resolveReviewPath,
  reviewIsAbsolute,
  reviewPathUnder,
  sameReviewPath,
  sha1Hex,
} from './review-paths.ts'

export type NativeInstructionChange = Readonly<{
  action: string
  path: string
  digest?: string | undefined
}>

export type NativeInstructionEntry = Readonly<{
  role: string
  source?: unknown
  content?: unknown
  kind?: unknown
  [key: string]: unknown
}>

export type ReviewInstructionPartition<T extends NativeInstructionEntry> = Readonly<{
  currentNative: readonly T[]
  historical: readonly (Omit<T, 'role'> & { role: 'fact' })[]
  demoted: readonly T[]
  fresh: readonly ReviewInstructionConstraint[]
}>

type ParsedSource = Readonly<{
  baseline: boolean
  baselineIdentity?: string | undefined
  changes: readonly NativeInstructionChange[]
}>

function invalidBaseline(detail: string): Error {
  return new Error(`${AUTO_REVIEW_ERROR_CODES.invalidNativeBaseline}: ${detail}`)
}

function parseSource(entry: NativeInstructionEntry): ParsedSource {
  const source = entry.source
  if (!isRecord(source)) throw invalidBaseline('native instruction source is missing')
  const baseline = source.baseline === true
  let baselineIdentity: string | undefined
  if (source.baselineIdentity !== undefined) {
    if (typeof source.baselineIdentity !== 'string' || source.baselineIdentity.length === 0) {
      throw invalidBaseline('native baseline identity must be a JSON string')
    }
    baselineIdentity = source.baselineIdentity
  }
  const rawChanges = source.changes
  if (rawChanges === undefined) return { baseline, ...(baselineIdentity === undefined ? {} : { baselineIdentity }), changes: [] }
  if (!Array.isArray(rawChanges)) throw invalidBaseline('native changes must be an array')
  const changes: NativeInstructionChange[] = []
  for (const raw of rawChanges) {
    if (!isRecord(raw)) throw invalidBaseline('native change entry is not an object')
    if (!isNonEmptyText(raw.action)) throw invalidBaseline('native change action is invalid')
    if (!isNonEmptyText(raw.path)) throw invalidBaseline('native change path is invalid')
    if (raw.digest !== undefined && typeof raw.digest !== 'string') {
      throw invalidBaseline('native change digest is invalid')
    }
    changes.push({
      action: raw.action,
      path: raw.path,
      ...(typeof raw.digest === 'string' ? { digest: raw.digest } : {}),
    })
  }
  return {
    baseline,
    ...(baselineIdentity === undefined ? {} : { baselineIdentity }),
    changes,
  }
}

function parseProjectRoot(identityText: string, platform: Platform): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(identityText)
  } catch {
    throw invalidBaseline('native baseline identity is not valid JSON')
  }
  if (!isRecord(parsed) || !isNonEmptyText(parsed.projectRoot)) {
    throw invalidBaseline('native baseline identity has no projectRoot')
  }
  if (!reviewIsAbsolute(parsed.projectRoot, platform)) {
    throw invalidBaseline('native baseline projectRoot must be absolute')
  }
  return normalizeReviewPath(parsed.projectRoot, platform)
}

function inferPlatform(path: string): Platform {
  return /^[A-Za-z]:[\\/]/u.test(path) ? 'win32' : 'linux'
}

function isExternalNativePath(path: string): boolean {
  return /^(?:~|\$|user-global[\\/]|agents-global[\\/])/u.test(path)
}

/**
 * Separate native instruction frames into current additional-root constraints,
 * factual history (demoted), and fresh additional-root constraints. Inputs are
 * never mutated. Mixed frames whose additional-root files cannot be proven
 * current fail closed with fixed codes.
 */
export function partitionReviewInstructions<T extends NativeInstructionEntry>(
  native: readonly T[],
  context: ReviewContextSnapshot,
): ReviewInstructionPartition<T> {
  const platform: Platform = context.environment.platform ?? inferPlatform(context.environment.effectiveCwd)
  const relevantRoots = context.instructionProvenanceRoots ?? []
  const constraints = context.constraints ?? []
  if (relevantRoots.length === 0) {
    return {
      currentNative: [...native],
      historical: [],
      demoted: [],
      fresh: [...constraints],
    }
  }

  let baselineIndex = -1
  for (let index = 0; index < native.length; index += 1) {
    const entry = native[index]!
    if (isRecord(entry.source) && entry.source.baseline === true) baselineIndex = index
  }
  const currentNative: T[] = []
  const historical: Array<Omit<T, 'role'> & { role: 'fact' }> = []
  const demoted: T[] = []
  const represented = new Set<string>()
  let project: string | undefined

  for (let index = 0; index < native.length; index += 1) {
    const entry = native[index]!
    if (index < baselineIndex) {
      historical.push({ ...entry, role: 'fact' })
      demoted.push(entry)
      continue
    }
    const source = parseSource(entry)
    if (source.baseline) project = undefined
    if (source.baselineIdentity !== undefined) {
      project = parseProjectRoot(source.baselineIdentity, platform)
    }
    if (project === undefined && source.changes.length > 0) {
      throw new Error(
        `${AUTO_REVIEW_ERROR_CODES.nativeScopeIncomplete}: native instruction scope is incomplete; refresh the agent step`,
      )
    }
    const external: Array<Readonly<{ path: string; action: string; digest?: string | undefined }>> = []
    let other = false
    for (const change of source.changes) {
      if (isExternalNativePath(change.path)) {
        other = true
        continue
      }
      if (project === undefined) {
        other = true
        continue
      }
      const resolvedPath = resolveReviewPath(project, change.path, platform)
      const underOrigin = reviewPathUnder(context.environment.sessionOrigin, resolvedPath, platform)
      const underRelevant = relevantRoots.some(root => reviewPathUnder(root, resolvedPath, platform))
      if (underOrigin || !underRelevant) {
        other = true
        continue
      }
      external.push({ ...change, path: resolvedPath })
    }
    if (external.length === 0) {
      currentNative.push(entry)
      continue
    }
    if (!other) {
      // Current additional-root files replace these historical native deltas.
      historical.push({ ...entry, role: 'fact' })
      demoted.push(entry)
      continue
    }
    // A mixed global/primary/external frame has no public per-file content
    // interface. Preserve its other constraints only when every external file
    // represented by the frame is provably current as well.
    for (const file of external) {
      const current = constraints.find(item => sameReviewPath(item.path, file.path, platform))
      if (file.action === 'remove' || current === undefined || sha1Hex(current.text) !== file.digest) {
        throw new Error(
          `${AUTO_REVIEW_ERROR_CODES.mixedNativeStale}: mixed native instruction frame is stale; refresh its baseline`,
        )
      }
      represented.add(normalizeReviewPath(file.path, platform))
    }
    currentNative.push(entry)
  }

  const fresh = constraints.filter(item => !represented.has(normalizeReviewPath(item.path, platform)))
  return { currentNative, historical, demoted, fresh }
}

/** Convenience re-export parity marker used by callers that build port sources. */
export type ReviewInstructionSourceLike = Pick<ReviewInstructionSource, 'path' | 'text' | 'digest'>

export function reviewInstructionDigest(text: string): string {
  return digestValue({ text })
}
