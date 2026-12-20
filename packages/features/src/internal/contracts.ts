/**
 * Shared, I/O-free contracts for the S6-5 private feature entries.
 *
 * The six feature modules (`files`, `context`, `worktrees`, `review`, `ops`,
 * `remote`) never import one another. They share only this typed vocabulary
 * and pure helpers: projections of the live Authority scope, the injected
 * execution gate, deterministic hashing/canonicalisation and bounded result
 * helpers. No helper here grants access or opens a second registry.
 */

import type {
  Access,
  EffectiveAccess,
  Hash,
  Id,
  Key,
  Mode,
  Platform,
  RootState,
  SessionMode,
  U64,
  WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import { isPathUnder, validateRelativeComponents } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Admission,
  Budget,
  Denial,
  Opaque,
  OriginRef,
  Relative,
  Result,
  Task,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'

export type { Access, EffectiveAccess, Hash, Id, Mode, Platform, RootState, SessionMode, U64, WorkspaceKey }

/** One available member of the current workspace projection. */
export type FeatureScopeRoot = Readonly<{
  id: Id
  path: string
  access: Access
  effective: EffectiveAccess
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
  incarnation?: Id
}>

/** One registered member in any state, including withheld/redirected rows. */
export type FeatureRegisteredRoot = Readonly<{
  id: Id
  path: string
  state: RootState
  access?: Access
  reason?: string
  denyBoundary?: string
  incarnation?: Id
}>

/**
 * Read-only projection consumed by feature workflows. It is derived from the
 * one Authority view + Domain projection; it is never an authorization token.
 * Every side-effectful workflow still passes through {@link FeatureGate}.
 */
export type FeatureScope = Readonly<{
  origin: OriginRef
  session: Id
  sessionEpoch: Id
  hostRun: Id
  key: WorkspaceKey
  primaryRoot: string
  effectiveCwd: string
  platform: Platform
  mode: Mode
  sessionMode: SessionMode
  authority: 'available' | 'unavailable'
  revision: U64
  incarnation: Id
  roots: readonly FeatureScopeRoot[]
  registered: readonly FeatureRegisteredRoot[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  protectedHome?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  opsGeneration?: string
}>

/** Shared budget checked without introducing an implicit clock source. */
export function checkBudget(budget: Budget, nowMonoMs: () => number): Result<true> {
  if (budget.signal.aborted) return fail('cancelled', 'the feature operation was cancelled')
  if (!(nowMonoMs() < budget.deadlineMonoMs)) return fail('timeout', 'the feature operation deadline elapsed')
  return ok(true)
}

/** One feature invocation request handed to the Host execution gate. */
export type FeatureAdmissionRequest = Readonly<{
  ssh?: Readonly<{ environment: Id; binding: Hash; deployment: Id }>
  origin: OriginRef
  operation: string
  kind?: string
  tool?: string
  targets?: readonly Relative[]
  argsHash?: Hash
  policyHash?: Hash
  limitsHash?: Hash
  approval?: Id
  callId?: Id
  parent?: Id
}>

/** Verified context available only inside the admitted callback. */
export type FeatureGateContext = Readonly<{
  origin: OriginRef
  admission: Admission
  scope: FeatureScope
}>

/**
 * Ordered admission boundary implemented by the composition root. It wraps
 * the ManagedHost execution frame (precheck, Authority admission, immutable
 * scope projection) and never turns a cached view into a grant.
 */
export interface FeatureGate {
  run<T>(
    request: FeatureAdmissionRequest,
    budget: Budget,
    body: (context: FeatureGateContext) => Promise<Result<T>>,
  ): Promise<Result<T>>
  /** Read the current projection for display/pre-check only. Never authorizes. */
  probe(origin: OriginRef): Promise<Result<FeatureScope>>
}

/** Model-visible user message produced by context or instruction features. */
export type FeatureMessage = Readonly<{
  role: 'user'
  form: 'instructions'
  plugin: string
  content: string
  source: { path: string }
}>

/** Deterministic SHA-256 over UTF-8 text. */
export function digestText(text: string): Hash {
  return sha256Hex(text)
}

/** Deterministic digest of canonical JSON. */
export function digestValue(value: unknown): Hash {
  return sha256Hex(canonicalJson(value))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

export function isHashText(value: unknown): value is Hash {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

export function sameOrigin(left: OriginRef, right: OriginRef): boolean {
  return left.session === right.session && left.epoch === right.epoch && left.hostRun === right.hostRun
}

/** Exact byte length of a UTF-8 string without platform-specific Buffer use. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

function rotateRight(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits))
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** Pure SHA-256 over raw bytes, lowercase hex. */
export function digestBytes(input: Uint8Array): Hash {
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(input)
  padded[input.length] = 0x80
  const bitLength = input.length * 8
  const high = Math.floor(bitLength / 0x100000000)
  const low = bitLength >>> 0
  const offset = paddedLength - 8
  padded[offset] = (high >>> 24) & 0xff
  padded[offset + 1] = (high >>> 16) & 0xff
  padded[offset + 2] = (high >>> 8) & 0xff
  padded[offset + 3] = high & 0xff
  padded[offset + 4] = (low >>> 24) & 0xff
  padded[offset + 5] = (low >>> 16) & 0xff
  padded[offset + 6] = (low >>> 8) & 0xff
  padded[offset + 7] = low & 0xff

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const words = new Uint32Array(64)
  for (let block = 0; block < paddedLength; block += 64) {
    for (let index = 0; index < 16; index += 1) {
      const position = block + index * 4
      words[index] = (
        (padded[position]! << 24)
        | (padded[position + 1]! << 16)
        | (padded[position + 2]! << 8)
        | padded[position + 3]!
      ) >>> 0
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15]!
      const w2 = words[index - 2]!
      const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3)
      const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10)
      words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[index]! + words[index]!) >>> 0
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map(word => (word >>> 0).toString(16).padStart(8, '0'))
    .join('') as Hash
}

/** Validate a relative component list and return a safe copy. */
export function safeRelativeComponents(input: unknown): Result<readonly string[]> {
  if (!Array.isArray(input) || input.some(component => typeof component !== 'string')) {
    return fail('invalid-ref', 'relative path components must be a string array')
  }
  const checked = validateRelativeComponents(input as string[])
  if (!checked.ok) return fail('invalid-ref', checked.error.message)
  return ok(checked.value)
}

/** Whether `candidate` is equal to or below `root` under the platform spelling. */
export function withinRoot(root: string, candidate: string, platform: Platform): boolean {
  return isPathUnder(candidate, root, platform)
}

/** Stable, bounded identifier factory; production callers inject crypto ids. */
export function defaultNewId(): Id {
  const source = globalThis as unknown as { crypto?: { randomUUID?: () => string } }
  if (source.crypto?.randomUUID !== undefined) return source.crypto.randomUUID() as Id
  throw new Error('feature runtime requires a random id source')
}

/** Default monotonic clock for budget checks (feature tests inject deterministic time). */
export function defaultNowMonoMs(): number {
  const source = globalThis as unknown as { performance?: { now?: () => number } }
  return source.performance?.now?.() ?? Date.now()
}

/** Default wall clock for user-visible timestamps and lease expiry. */
export function defaultNowMs(): number {
  return Date.now()
}

/**
 * Plain denial helper that never infers an escalation remedy. Feature layers
 * report the fixed contract and scope; the application denial builder can add
 * an Enhanced remedy only when a capability evaluation supplied one.
 */
export function featureDenial(code: string, message: string, extra: Omit<Partial<Denial>, 'code' | 'message'> = {}): Denial {
  return {
    code,
    message,
    ...(extra.contract === undefined ? {} : { contract: extra.contract }),
    ...(extra.missing === undefined ? {} : { missing: extra.missing }),
    ...(extra.scope === undefined ? {} : { scope: extra.scope }),
    ...(extra.remedy === undefined ? {} : { remedy: extra.remedy }),
    ...(extra.correlation === undefined ? {} : { correlation: extra.correlation }),
  }
}

/** Bound a promise with an abort signal without leaking a timer. */
export async function waitAbortable<T>(value: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<Result<T>> {
  if (signal.aborted) return fail('cancelled', 'the operation was cancelled')
  return await new Promise<Result<T>>(resolve => {
    let settled = false
    const finish = (result: Result<T>) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      resolve(result)
    }
    const abort = () => {
      onAbort?.()
      finish(fail('cancelled', 'the operation was cancelled'))
    }
    signal.addEventListener('abort', abort, { once: true })
    value.then(
      result => finish(ok(result)),
      () => finish(fail('operation-failed', 'the pending feature operation failed')),
    )
  })
}

/** Structural view of a timer scheduler so features stay deterministic in tests. */
export type FeatureScheduler = Readonly<{
  set(delayMs: number, callback: () => void): unknown
  clear(handle: unknown): void
}>

export const defaultScheduler: FeatureScheduler = {
  set(delayMs, callback) {
    const handle = setTimeout(callback, delayMs)
    return handle
  },
  clear(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/** Convert an AbortSignal into a cancellable scheduler; cancellation is idempotent. */
export function createCancellation(signal: AbortSignal): Readonly<{ cancelled: boolean; onCancel(callback: () => void): () => void }> {
  let cancelled = signal.aborted
  const listeners = new Set<() => void>()
  const trigger = () => {
    if (cancelled) return
    cancelled = true
    for (const listener of [...listeners]) listener()
    listeners.clear()
  }
  if (!cancelled) signal.addEventListener('abort', trigger, { once: true })
  return {
    get cancelled() { return cancelled || signal.aborted },
    onCancel(callback) {
      if (cancelled || signal.aborted) {
        callback()
        return () => undefined
      }
      listeners.add(callback)
      return () => { listeners.delete(callback) }
    },
  }
}

export type FeatureTask<T> = Task<T>
export type FeatureOpaque = Opaque
export type FeatureKey = Key
