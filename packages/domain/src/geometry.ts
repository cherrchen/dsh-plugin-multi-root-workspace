import { fail, ok } from './internal.ts'
import type { Access, DomainResult, Platform } from './identity.ts'
import type { ClassifiedRoot, ProtectedBoundary } from './model.ts'

const DEFAULT_PLATFORM: Platform = 'linux'

/** Whether Windows would treat the spelling as a UNC/network or device path. */
export function isWindowsNetworkOrDevicePath(path: string): boolean {
  if (typeof path !== 'string' || path.length < 2) return false
  const first = path.charAt(0)
  const second = path.charAt(1)
  return (first === '/' || first === '\\') && (second === '/' || second === '\\')
}

function hasPathControlChars(path: string): boolean {
  return path.includes('\0')
}

/**
 * Validates a canonical absolute spelling for the given platform without
 * rewriting it: POSIX requires a leading separator, Windows requires a drive
 * letter and rejects network/device paths, and both reject dot segments,
 * empty components and non-root trailing separators.
 */
export function validateCanonicalPath(path: string, platform: Platform = DEFAULT_PLATFORM): DomainResult<string> {
  if (typeof path !== 'string' || path.length === 0) {
    return fail('not-absolute', 'a canonical path must be a non-empty string', { reference: String(path) })
  }
  if (hasPathControlChars(path)) {
    return fail('not-absolute', 'a canonical path must not contain NUL', { reference: path })
  }
  if (platform === 'win32') {
    if (isWindowsNetworkOrDevicePath(path)) {
      return fail('unsupported-path', `"${path}" is a network or device path`, { reference: path })
    }
    if (!/^[A-Za-z]:[\\/]/.test(path)) {
      return fail('not-absolute', `"${path}" is not an absolute Windows path`, { reference: path })
    }
    if (/^[A-Za-z]:[\\/]$/.test(path)) return ok(path)
    const components = path.slice(3).split(/[\\/]/)
    for (const component of components) {
      if (component === '' || component === '.' || component === '..') {
        return fail('not-absolute', `"${path}" is not a canonical path`, { reference: path })
      }
    }
    return ok(path)
  }
  if (!path.startsWith('/')) {
    return fail('not-absolute', `"${path}" is not an absolute path`, { reference: path })
  }
  if (path === '/') return ok(path)
  if (path.endsWith('/')) {
    return fail('not-absolute', `"${path}" has a trailing separator`, { reference: path })
  }
  const components = path.slice(1).split('/')
  for (const component of components) {
    if (component === '' || component === '.' || component === '..') {
      return fail('not-absolute', `"${path}" is not a canonical path`, { reference: path })
    }
  }
  return ok(path)
}

/** Lexical absolute check used for host configuration and home boundaries. */
export function isAbsolutePath(path: string, platform: Platform = DEFAULT_PLATFORM): boolean {
  if (typeof path !== 'string' || path.length === 0 || hasPathControlChars(path)) return false
  if (platform === 'win32') {
    if (isWindowsNetworkOrDevicePath(path)) return false
    return /^[A-Za-z]:[\\/]/.test(path)
  }
  return path.startsWith('/')
}

/** Validates one relative path as a list of safe single-name components. */
export function validateRelativeComponents(components: readonly string[]): DomainResult<readonly string[]> {
  if (!Array.isArray(components)) {
    return fail('invalid-relative-components', 'relative components must be an array')
  }
  if (components.length === 0) {
    return fail('invalid-relative-components', 'relative components must not be empty')
  }
  const copy: string[] = []
  for (let index = 0; index < components.length; index += 1) {
    const component: unknown = components[index]
    if (
      typeof component !== 'string'
      || component.length === 0
      || component === '.'
      || component === '..'
      || component.includes('/')
      || component.includes('\\')
      || component.includes('\0')
    ) {
      return fail('invalid-relative-components', `invalid relative component at index ${index}`, {
        index: String(index),
      })
    }
    copy.push(component)
  }
  return ok(copy)
}

function comparablePath(path: string, platform: Platform): string {
  if (platform === 'win32') {
    let end = path.length
    while (end > 3 && (path.charAt(end - 1) === '/' || path.charAt(end - 1) === '\\')) end -= 1
    return path.slice(0, end).toLowerCase().replace(/\//g, '\\')
  }
  let end = path.length
  while (end > 1 && path.charAt(end - 1) === '/') end -= 1
  return path.slice(0, end)
}

/**
 * Lexical directory geometry: `contains` means left is an ancestor of right,
 * `inside` means left lies under right. WIN32 comparisons are case-insensitive
 * and separator-normalized; POSIX comparisons are exact.
 */
export function pathRelation(
  left: string,
  right: string,
  platform: Platform = DEFAULT_PLATFORM,
): 'same' | 'contains' | 'inside' | 'disjoint' {
  const target = comparablePath(left, platform)
  const base = comparablePath(right, platform)
  if (target === base) return 'same'
  if (target.length === 0 || base.length === 0) return 'disjoint'
  const separator = platform === 'win32' ? '\\' : '/'
  const targetPrefix = target.endsWith(separator) ? target : target + separator
  const basePrefix = base.endsWith(separator) ? base : base + separator
  if (target.startsWith(basePrefix)) return 'inside'
  if (base.startsWith(targetPrefix)) return 'contains'
  return 'disjoint'
}

/** Exact same directory under the platform's comparison rules. */
export function isSamePath(left: string, right: string, platform: Platform = DEFAULT_PLATFORM): boolean {
  return pathRelation(left, right, platform) === 'same'
}

/** Whether candidate is root itself or lies beneath it. */
export function isPathUnder(candidate: string, root: string, platform: Platform = DEFAULT_PLATFORM): boolean {
  const relation = pathRelation(candidate, root, platform)
  return relation === 'same' || relation === 'inside'
}

/** First protected boundary the candidate equals, lies inside, or contains. */
export function protectedOverlap(
  candidate: string,
  protectedPaths: readonly ProtectedBoundary[],
  platform: Platform = DEFAULT_PLATFORM,
): ProtectedBoundary | undefined {
  for (const boundary of protectedPaths) {
    if (pathRelation(candidate, boundary.path, platform) !== 'disjoint') return boundary
  }
  return undefined
}

export type RootGeometryInput = Readonly<{
  candidate: Readonly<{ canonical: string; exists: boolean; isDirectory: boolean }>
  primaryRoot: string
  existingBoundaries?: readonly string[]
  protectedPaths?: readonly ProtectedBoundary[]
  platform?: Platform
}>

export type ValidatedRootGeometry = Readonly<{ canonical: string; recordedPath: string }>

/**
 * Validates one candidate directory in the order the registry has always
 * enforced: syntax -> existence -> directory type -> primary syntax ->
 * protected overlap -> primary equality/overlap -> duplicates -> nesting.
 */
export function validateRootGeometry(input: RootGeometryInput): DomainResult<ValidatedRootGeometry> {
  const platform = input.platform ?? DEFAULT_PLATFORM
  const candidate = input.candidate
  const canonicalCheck = validateCanonicalPath(candidate.canonical, platform)
  if (!canonicalCheck.ok) return canonicalCheck
  const canonical = canonicalCheck.value
  if (!candidate.exists) {
    return fail('missing', `"${canonical}" does not exist`, { reference: canonical })
  }
  if (!candidate.isDirectory) {
    return fail('not-a-directory', `"${canonical}" is not a directory`, { reference: canonical })
  }
  const primaryCheck = validateCanonicalPath(input.primaryRoot, platform)
  if (!primaryCheck.ok) {
    return fail('invalid-record', `the primary root "${input.primaryRoot}" is not a canonical path`, {
      reference: input.primaryRoot,
    })
  }
  const protectedConflict = protectedOverlap(canonical, input.protectedPaths ?? [], platform)
  if (protectedConflict !== undefined) {
    return fail(
      'protected-path',
      `"${canonical}" overlaps the protected directory "${protectedConflict.path}" (${protectedConflict.kind})`,
      { conflict: protectedConflict.path, reference: canonical },
    )
  }
  const primaryRoot = input.primaryRoot
  if (isSamePath(canonical, primaryRoot, platform)) {
    return fail('equals-primary', `"${canonical}" is this session's workspace root`, {
      conflict: primaryRoot,
      reference: canonical,
    })
  }
  const primaryRelation = pathRelation(canonical, primaryRoot, platform)
  if (primaryRelation === 'contains' || primaryRelation === 'inside') {
    return fail('primary-overlap', `"${canonical}" overlaps this session's workspace root "${primaryRoot}"`, {
      conflict: primaryRoot,
      reference: canonical,
    })
  }
  const existing = input.existingBoundaries ?? []
  for (const boundary of existing) {
    if (isSamePath(canonical, boundary, platform)) {
      return fail('duplicate', `"${canonical}" is already registered`, {
        conflict: boundary,
        reference: canonical,
      })
    }
  }
  for (const boundary of existing) {
    const relation = pathRelation(canonical, boundary, platform)
    if (relation === 'contains' || relation === 'inside') {
      return fail('nested', `"${canonical}" overlaps the registered root "${boundary}"`, {
        conflict: boundary,
        reference: canonical,
      })
    }
  }
  return ok({ canonical, recordedPath: canonical })
}

/** Validates a stored access change against the classified state. */
export function validateAccessChange(
  current: ClassifiedRoot,
  nextAccess: Access,
): DomainResult<{ readonly access: Access }> {
  if (nextAccess !== 'inherit' && nextAccess !== 'read-only' && nextAccess !== 'read-write') {
    return fail('invalid-access', `"${String(nextAccess)}" is not a valid access level`)
  }
  if (current.access === nextAccess) return ok({ access: nextAccess })
  if (nextAccess === 'read-only') return ok({ access: nextAccess })
  if (current.state !== 'available') {
    return fail('root-unavailable', 'the root must be available to widen or change its access', {
      state: current.state,
    })
  }
  return ok({ access: nextAccess })
}

/** Validates that a revive returns to the record's original trusted target. */
export function validateRevive(
  current: ClassifiedRoot,
  candidateCanonical: string,
  platform: Platform = DEFAULT_PLATFORM,
): DomainResult<{ readonly recordedPath: string }> {
  const denyBoundary = current.denyBoundary
  const recordedPath = current.recordedPath
  if (
    typeof denyBoundary !== 'string'
    || denyBoundary.length === 0
    || typeof recordedPath !== 'string'
    || recordedPath.length === 0
  ) {
    return fail('revive-target-changed', 'the record has no trustworthy recorded boundary to revive')
  }
  if (!isSamePath(candidateCanonical, recordedPath, platform) || !isSamePath(candidateCanonical, denyBoundary, platform)) {
    return fail('revive-target-changed', 'the revive candidate no longer matches the original grant target', {
      reference: candidateCanonical,
    })
  }
  return ok({ recordedPath })
}

/** Enforces the per-workspace additional-root limit; revive is exempt. */
export function validateRootLimit(input: {
  readonly count: number
  readonly limit: number
  readonly revive: boolean
}): DomainResult<true> {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 64) {
    return fail('config-invalid', 'the additional root limit must be an integer between 1 and 64', {
      limit: String(input.limit),
    })
  }
  if (!input.revive && input.count >= input.limit) {
    return fail('root-limit-reached', 'the additional root limit has been reached', {
      count: String(input.count),
      limit: String(input.limit),
    })
  }
  return ok(true)
}
