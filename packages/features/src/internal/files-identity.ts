/**
 * Pure Files node identity and local open-address helpers.
 *
 * Identity never includes a display path, a remote spelling or a
 * `user@host:port/path` string. It is derived from the root reference, the
 * validated root-relative components and the authorization incarnation.
 */

import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { FeatureScope } from './contracts.ts'

export type RootRef =
  | 'primary'
  | Readonly<{ kind: 'additional'; rootId: string }>
  | Readonly<{ kind: 'remote'; environmentId: string; rootId: string }>

export type FileNodeIdentityInput = Readonly<{
  sessionId?: string
  session?: string
  paneId?: string
  pane?: string
  tabId?: string
  tab?: string
  root?: RootRef
  rootRef?: RootRef
  components?: readonly string[]
  relativePath?: string | readonly string[]
  path?: string | readonly string[]
  incarnation?: string
  rootIncarnation?: string
  scope?: FeatureScope
  /** Presentation only; deliberately ignored. */
  displayPath?: string
  remoteSpelling?: string
  userAtHostPortPath?: string
}>

export function normalizeRootRef(value: unknown): Result<RootRef> {
  if (value === 'primary') return ok('primary')
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('invalid-ref', 'root reference must be primary, additional or remote')
  }
  const record = value as Record<string, unknown>
  if (record.kind === 'additional') {
    if (typeof record.rootId !== 'string' || record.rootId.length === 0) {
      return fail('invalid-ref', 'an additional root reference needs a rootId')
    }
    return ok({ kind: 'additional', rootId: record.rootId })
  }
  if (record.kind === 'remote') {
    if (typeof record.environmentId !== 'string' || record.environmentId.length === 0
      || typeof record.rootId !== 'string' || record.rootId.length === 0) {
      return fail('invalid-ref', 'a remote root reference needs an environmentId and rootId')
    }
    return ok({ kind: 'remote', environmentId: record.environmentId, rootId: record.rootId })
  }
  return fail('invalid-ref', 'root reference kind must be primary, additional or remote')
}

export function rootRefKey(root: RootRef): string {
  if (root === 'primary') return 'primary'
  if (root.kind === 'additional') return `additional:${root.rootId}`
  return `remote:${root.environmentId}:${root.rootId}`
}

function rootIdOf(root: RootRef): string | undefined {
  return root === 'primary' ? undefined : root.rootId
}

/** Validated root-relative components; the empty list names the root itself. */
export function parseFileRelativeComponents(input: unknown): Result<readonly string[]> {
  if (input === undefined || input === null) return ok([])
  if (typeof input === 'string') {
    if (input === '') return ok([])
    if (input.startsWith('/') || input.startsWith('\\') || /^[A-Za-z]:[\\/]/u.test(input)) {
      return fail('invalid-ref', 'relative paths must not be absolute')
    }
    const parts = input.split('/')
    const checked: string[] = []
    for (const part of parts) {
      if (part.length === 0 || part === '.' || part === '..' || part.includes('\0') || part.includes('\\')) {
        return fail('invalid-ref', 'relative paths must not contain empty, dot or escape segments')
      }
      checked.push(part)
    }
    return ok(checked)
  }
  if (Array.isArray(input)) {
    const checked: string[] = []
    for (const part of input) {
      if (typeof part !== 'string' || part.length === 0 || part === '.' || part === '..'
        || part.includes('/') || part.includes('\\') || part.includes('\0')) {
        return fail('invalid-ref', 'relative path components must be safe non-empty segments')
      }
      checked.push(part)
    }
    return ok(checked)
  }
  return fail('invalid-ref', 'relative path must be a string or a string array')
}

function inferComponents(input: FileNodeIdentityInput): Result<readonly string[]> {
  if (input.components !== undefined) return parseFileRelativeComponents(input.components)
  if (input.relativePath !== undefined) return parseFileRelativeComponents(input.relativePath)
  if (input.path !== undefined) return parseFileRelativeComponents(input.path)
  return ok([])
}

function scopeRootIncarnation(scope: FeatureScope | undefined, root: RootRef): string | undefined {
  const rootId = rootIdOf(root)
  if (scope === undefined || rootId === undefined) return undefined
  const available = scope.roots.find(member => member.id === rootId)
  if (available?.incarnation !== undefined) return available.incarnation
  return scope.registered.find(member => member.id === rootId)?.incarnation
}

function rootIncarnationFor(input: FileNodeIdentityInput, root: RootRef): string {
  return input.rootIncarnation ?? scopeRootIncarnation(input.scope, root) ?? ''
}

function incarnationFor(input: FileNodeIdentityInput): Result<string> {
  const incarnation = input.incarnation ?? input.scope?.incarnation
  if (typeof incarnation !== 'string' || incarnation.length === 0) {
    return fail('invalid-ref', 'a Files node identity requires an authorization incarnation')
  }
  return ok(incarnation)
}

/**
 * Compute the session/pane/incarnation-keyed node key. Throws only when the
 * caller supplies an invalid identity (absolute or escaping path, missing
 * session or incarnation); production methods report a structured denial
 * before calling this helper.
 */
export function fileNodeIdentity(input: FileNodeIdentityInput): string {
  const sessionId = input.sessionId ?? input.session
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new RangeError('a Files node identity requires a sessionId')
  }
  const rootInput = input.root ?? input.rootRef
  const root = normalizeRootRef(rootInput)
  if (!root.ok) throw new RangeError(root.error.message)
  const components = inferComponents(input)
  if (!components.ok) throw new RangeError(components.error.message)
  const incarnation = incarnationFor(input)
  if (!incarnation.ok) throw new RangeError(incarnation.error.message)
  const rootIncarnation = rootIncarnationFor(input, root.value)
  const pane = input.paneId ?? input.pane ?? ''
  const tab = input.tabId ?? input.tab ?? ''
  return JSON.stringify([
    'files-node-v1',
    sessionId,
    pane,
    tab,
    rootRefKey(root.value),
    incarnation.value,
    rootIncarnation,
    components.value,
  ])
}

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

function encodeFilePath(path: string): string {
  return path.split('/').map(encodePathSegment).join('/')
}

function isAbsoluteLocalPath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)
}

type LocalOpenAddressInput = Readonly<{ sessionId: string; path?: string; absolutePath?: string }>

/**
 * Build the upstream `fileAddressFor(sessionId, undefined, absolutePath)`
 * spelling. The cwd argument is deliberately omitted: carrying it would
 * re-relativize an additional-root absolute path against the primary root.
 */
export function localOpenAddress(input: LocalOpenAddressInput): string
export function localOpenAddress(sessionId: string, path: string): string
export function localOpenAddress(sessionId: string, cwd: string | undefined, path: string): string
export function localOpenAddress(
  sessionOrInput: string | LocalOpenAddressInput,
  cwdOrPath?: string,
  maybePath?: string,
): string {
  let sessionId: string
  let path: string
  if (typeof sessionOrInput === 'object' && sessionOrInput !== null) {
    sessionId = sessionOrInput.sessionId
    path = sessionOrInput.path ?? sessionOrInput.absolutePath ?? ''
  } else {
    sessionId = sessionOrInput
    if (maybePath !== undefined) {
      // The cwd is intentionally ignored; the target must already be absolute.
      path = maybePath
    } else {
      path = cwdOrPath ?? ''
    }
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0')) {
    throw new RangeError('a local open address requires a nonempty sessionId')
  }
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || !isAbsoluteLocalPath(path)) {
    throw new RangeError('a local open address requires an absolute path')
  }
  const normalized = path.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  return `dsh-resource://file/session/${encodePathSegment(sessionId)}/${encodeFilePath(normalized)}`
}
