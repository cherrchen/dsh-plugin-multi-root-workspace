/**
 * Strict validation for Authority-owned remote grant records.
 *
 * A grant is only usable after the feature layer has verified the endpoint and
 * minted the `binding-v1:` target. The Authority independently re-parses that
 * target and recomputes the record digest so a malformed or tampered row can
 * never authorize an SSH invocation or be committed as a fresh binding.
 */

import type { Hash, RemoteGrantRecord, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'

const BINDING_TARGET_PREFIX = 'binding-v1:'
const SHA256 = /^[0-9a-f]{64}$/u
const OPT_IN_KEYS = ['directoryListing', 'filePreview', 'fileSearch', 'fileDownload'] as const
const TARGET_KEYS = ['deployment', 'bindingId', 'bindingDigest', 'path', 'verifiedTarget', 'optIns', 'reason', 'connection'] as const

export type VerifiedRemoteBindingTarget = Readonly<{
  deployment: string
  bindingId: string
  bindingDigest: Hash
  path: string
  verifiedTarget: Readonly<{ kind: 'object' | 'path'; value: string }> | null
  optIns: Readonly<Record<string, 'stable-path'>>
  reason?: string | null
  connection: Hash
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && SHA256.test(value)
}

/** Compute the canonical digest stored next to one remote grant record. */
export function remoteGrantDigest(record: Omit<RemoteGrantRecord, 'digest'>): Hash {
  return sha256Hex(canonicalJson({
    key: record.key,
    environmentId: record.environmentId,
    rootId: record.rootId,
    incarnation: record.incarnation,
    state: record.state,
    actions: [...record.actions],
    target: record.target,
  }))
}

/** Parse one `binding-v1:` target into its verified, bounded fields. */
export function parseRemoteBindingTarget(target: string): Result<VerifiedRemoteBindingTarget> {
  if (!target.startsWith(BINDING_TARGET_PREFIX)) {
    return fail('admission-denied', 'the remote grant target lacks a verified binding')
  }
  if (target.length > 16_384) return fail('invalid-ref', 'the remote binding target is too large')
  let raw: unknown
  try {
    raw = JSON.parse(target.slice(BINDING_TARGET_PREFIX.length))
  } catch {
    return fail('invalid-ref', 'the remote binding target is not valid JSON')
  }
  if (!isRecord(raw)) return fail('invalid-ref', 'the remote binding target must be an object')
  for (const key of Object.keys(raw)) {
    if (!(TARGET_KEYS as readonly string[]).includes(key)) {
      return fail('invalid-ref', `the remote binding target has unknown field ${key}`)
    }
  }
  if (typeof raw.deployment !== 'string' || raw.deployment.length === 0 || raw.deployment.length > 256
    || raw.deployment.includes('\0')) {
    return fail('invalid-ref', 'the remote binding target deployment is invalid')
  }
  if (typeof raw.bindingId !== 'string' || raw.bindingId.length === 0 || raw.bindingId.length > 256
    || raw.bindingId.includes('\0')) {
    return fail('invalid-ref', 'the remote binding target bindingId is invalid')
  }
  if (!isHash(raw.bindingDigest)) return fail('invalid-ref', 'the remote binding target bindingDigest is invalid')
  if (typeof raw.path !== 'string' || raw.path.length === 0 || raw.path.length > 4096 || raw.path.includes('\0')) {
    return fail('invalid-ref', 'the remote binding target path is invalid')
  }
  let verifiedTarget: VerifiedRemoteBindingTarget['verifiedTarget'] = null
  if (raw.verifiedTarget !== null) {
    if (!isRecord(raw.verifiedTarget)) return fail('invalid-ref', 'the remote binding target verifiedTarget is invalid')
    const keys = Object.keys(raw.verifiedTarget)
    if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('value')) {
      return fail('invalid-ref', 'the remote binding target verifiedTarget has unknown fields')
    }
    if (raw.verifiedTarget.kind !== 'object' && raw.verifiedTarget.kind !== 'path') {
      return fail('invalid-ref', 'the remote binding target verifiedTarget kind is invalid')
    }
    if (typeof raw.verifiedTarget.value !== 'string' || raw.verifiedTarget.value.length === 0
      || raw.verifiedTarget.value.length > 4096 || raw.verifiedTarget.value.includes('\0')) {
      return fail('invalid-ref', 'the remote binding target verifiedTarget value is invalid')
    }
    verifiedTarget = { kind: raw.verifiedTarget.kind, value: raw.verifiedTarget.value }
  }
  if (!isRecord(raw.optIns)) return fail('invalid-ref', 'the remote binding target optIns is invalid')
  const optIns: Record<string, 'stable-path'> = {}
  for (const [key, value] of Object.entries(raw.optIns)) {
    if (!(OPT_IN_KEYS as readonly string[]).includes(key) || value !== 'stable-path') {
      return fail('invalid-ref', 'the remote binding target optIns are invalid')
    }
    optIns[key] = 'stable-path'
  }
  if (raw.reason !== undefined && raw.reason !== null && (typeof raw.reason !== 'string' || raw.reason.length > 256)) {
    return fail('invalid-ref', 'the remote binding target reason is invalid')
  }
  if (!isHash(raw.connection)) return fail('invalid-ref', 'the remote binding target connection digest is invalid')
  return ok({
    deployment: raw.deployment,
    bindingId: raw.bindingId,
    bindingDigest: raw.bindingDigest,
    path: raw.path,
    verifiedTarget,
    optIns,
    ...(raw.reason === undefined ? {} : { reason: raw.reason as string | null }),
    connection: raw.connection,
  })
}

/**
 * Verify that one record carries a complete binding proof and that its digest
 * covers every stored field. Legacy or tampered records fail closed.
 */
export function verifyRemoteGrantRecord(record: RemoteGrantRecord): Result<VerifiedRemoteBindingTarget> {
  const target = parseRemoteBindingTarget(record.target)
  if (!target.ok) return target
  if (remoteGrantDigest(record) !== record.digest) {
    return fail('invalid-ref', 'the remote grant digest does not match its fields')
  }
  return target
}
