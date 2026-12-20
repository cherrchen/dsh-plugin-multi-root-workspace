import { describe, expect, it } from 'vitest'
import type { Hash, Id, Key, RemoteGrantRecord } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  parseRemoteBindingTarget,
  remoteGrantDigest,
  verifyRemoteGrantRecord,
} from '../../packages/authority/src/remote-grant.ts'

const HASH = 'a'.repeat(64) as Hash
const OTHER = 'b'.repeat(64) as Hash
const KEY: Key = { store: 'store-1' as Key['store'], primarySpelling: '/workspace' }
const ENV = 'env-1' as Id
const ROOT = 'root-1' as Id
const INCARNATION = 'inc-1' as Id

function target(overrides: Record<string, unknown> = {}): string {
  return 'binding-v1:' + JSON.stringify({
    deployment: 'dep-1',
    bindingId: 'binding-1',
    bindingDigest: HASH,
    path: '/srv/root',
    verifiedTarget: { kind: 'object', value: '1:2' },
    optIns: { directoryListing: 'stable-path', filePreview: 'stable-path' },
    reason: null,
    connection: OTHER,
    ...overrides,
  })
}

function record(overrides: Partial<RemoteGrantRecord> = {}): RemoteGrantRecord {
  const base: Omit<RemoteGrantRecord, 'digest'> = {
    key: KEY,
    environmentId: ENV,
    rootId: ROOT,
    incarnation: INCARNATION,
    target: target(),
    actions: ['read', 'write'],
    state: 'registered',
  }
  const withTarget = { ...base, ...overrides }
  const digest = overrides.digest ?? remoteGrantDigest(withTarget)
  return { ...withTarget, digest }
}

describe('authority remote binding proof validation', () => {
  it('parses complete binding-v1 targets and accepts omitted reason or null verifiedTarget', () => {
    const parsed = parseRemoteBindingTarget(target())
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value).toMatchObject({
        deployment: 'dep-1',
        bindingId: 'binding-1',
        bindingDigest: HASH,
        path: '/srv/root',
        verifiedTarget: { kind: 'object', value: '1:2' },
        optIns: { directoryListing: 'stable-path', filePreview: 'stable-path' },
        connection: OTHER,
      })
    }
    const omittedReason = parseRemoteBindingTarget(target({
      verifiedTarget: null,
      optIns: {},
      reason: undefined,
    }))
    expect(omittedReason.ok).toBe(true)
    if (omittedReason.ok) expect(omittedReason.value.reason).toBeUndefined()
    const noReason = parseRemoteBindingTarget('binding-v1:' + JSON.stringify({
      deployment: 'dep-1',
      bindingId: 'binding-1',
      bindingDigest: HASH,
      path: '/srv/root',
      verifiedTarget: null,
      optIns: {},
      connection: OTHER,
    }))
    expect(noReason.ok).toBe(true)
  })

  it('rejects legacy, oversized, malformed and unknown-field targets', () => {
    expect(parseRemoteBindingTarget('/srv').ok).toBe(false)
    expect(parseRemoteBindingTarget('{"kind":"path","v":1,"value":"/srv"}').ok).toBe(false)
    expect(parseRemoteBindingTarget('binding-v1:' + 'x'.repeat(20_000)).ok).toBe(false)
    expect(parseRemoteBindingTarget('binding-v1:{').ok).toBe(false)
    expect(parseRemoteBindingTarget('binding-v1:[]').ok).toBe(false)
    expect(parseRemoteBindingTarget(target({ extra: true })).ok).toBe(false)
  })

  it('rejects each malformed target field without allowing partial proof', () => {
    const cases = [
      { deployment: '' },
      { deployment: 'x'.repeat(257) },
      { deployment: 'dep\0' },
      { bindingId: '' },
      { bindingId: 'id'.repeat(200) },
      { bindingId: 'bad\0' },
      { bindingDigest: 'not-a-hash' },
      { path: '' },
      { path: 'x'.repeat(4097) },
      { path: '/bad\0' },
      { verifiedTarget: { kind: 'path', value: '' } },
      { verifiedTarget: { kind: 'other', value: '/srv' } },
      { verifiedTarget: { kind: 'path', value: '/srv', extra: true } },
      { verifiedTarget: [] },
      { optIns: null },
      { optIns: ['stable-path'] },
      { optIns: { unknown: 'stable-path' } },
      { optIns: { directoryListing: 'other' } },
      { reason: 'r'.repeat(257) },
      { reason: 7 },
      { connection: 'not-a-hash' },
    ]
    for (const override of cases) {
      expect(parseRemoteBindingTarget(target(override)).ok, JSON.stringify(override)).toBe(false)
    }
  })

  it('verifies the record digest over every stored field including actions and state', () => {
    const valid = record()
    const verified = verifyRemoteGrantRecord(valid)
    expect(verified.ok).toBe(true)
    if (verified.ok) expect(verified.value.deployment).toBe('dep-1')

    expect(verifyRemoteGrantRecord({ ...valid, digest: OTHER }).ok).toBe(false)
    expect(verifyRemoteGrantRecord({ ...valid, actions: ['read'] }).ok).toBe(false)
    expect(verifyRemoteGrantRecord({ ...valid, state: 'revoked' }).ok).toBe(false)
    expect(verifyRemoteGrantRecord({ ...valid, incarnation: 'inc-2' as Id }).ok).toBe(false)
    expect(verifyRemoteGrantRecord({ ...valid, target: '/legacy-target' }).ok).toBe(false)
    expect(verifyRemoteGrantRecord(record({ target: target({ path: '/other' }), digest: valid.digest })).ok).toBe(false)
  })
})
