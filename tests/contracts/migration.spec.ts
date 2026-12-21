/**
 * Shared-logic contracts of the legacy migration model: strict legacy JSON
 * decoding, remote-target encoding, source digests, four-dimension rollback
 * compatibility and high-water classification. These assertions use no
 * filesystem, database or process; real SQLite and temp-file behavior lives in
 * tests/integration/migration.spec.ts.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { Hash, Platform, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  LEGACY_REMOTE_ACTIONS,
  LEGACY_WITHHELD_BINDING_DIGEST,
  decodeLegacyLocalRegistry,
  decodeLegacyRemoteRegistry,
  decodeLegacyRemoteTarget,
  encodeLegacyRemoteTarget,
  legacySourceDigest,
  type LegacyJsonValue,
} from '../../packages/authority/src/legacy-json.ts'
import {
  EMPTY_RECEIPT_DIGEST,
  classifyHighWater,
  evaluateRollbackCompatibility,
  type HighWaterStoreObservation,
  type RollbackCandidate,
  type StoreCompatibilityVector,
} from '../../packages/authority/src/migration.ts'

const PLATFORM: Platform = 'linux'
const PRIMARY = '/work/primary'
const REAL = '/real/workspace'
const LINK = '/link/workspace'

function sha256(value: string | Uint8Array): Hash {
  return createHash('sha256').update(value).digest('hex') as Hash
}

function localDoc(workspaces: Record<string, unknown>): string {
  return JSON.stringify({
    unit: { name: 'multi_root_workspace', version: 1 },
    global: null,
    tables: { roots: workspaces },
  })
}

function remoteDoc(workspaces: Record<string, unknown>): string {
  return JSON.stringify({
    unit: { name: 'multi_root_workspace_remote', version: 1 },
    global: null,
    tables: { grants: workspaces },
  })
}

function root(over: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = { id: 'root-1', path: '/data/root', addedAt: '2026-01-01T00:00:00.000Z' }
  const declaresGrant = 'recordedPath' in over || 'readOnlyRecordedPath' in over || 'readWriteRecordedPath' in over
  return { ...base, ...(declaresGrant ? {} : { recordedPath: '/data/root' }), ...over }
}

function remoteGrant(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    environmentId: 'build-01',
    rootId: 'app',
    displayPath: '/work/app',
    verifiedTarget: { kind: 'path', value: '/work/app' },
    configVersion: 'cfg-1',
    bindingDigest: 'a'.repeat(64),
    addedAt: '2026-01-01T00:00:00.000Z',
    grantId: '11111111-1111-4111-8111-111111111111',
    ...over,
  }
}

describe('legacy local registry decoding', () => {
  it('decodes the three legacy grant fields into the single Stored enum with original spellings', () => {
    const raw = localDoc({
      [PRIMARY]: {
        roots: [
          root({ id: 'r-inherit', path: '/data/inherit', recordedPath: '/data/inherit', alias: 'Inherit', aliasId: 'inherit-root', skillsEnabled: true }),
          root({ id: 'r-read', path: '/data/read', recordedPath: undefined, readOnlyRecordedPath: '/data/read' }),
          root({ id: 'r-write', path: '/data/Write Root', recordedPath: undefined, readWriteRecordedPath: '/data/Write Root', alias: 'Write Root', aliasId: 'write-root', skillsEnabled: false }),
        ],
      },
    })
    const decoded = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.sourceDigest).toBe(sha256(raw))
    expect(decoded.value.storedKeys).toEqual([PRIMARY])
    const workspace = decoded.value.workspaces[0]!
    expect(workspace.primarySpelling).toBe(PRIMARY)
    expect(workspace.direct).toBe(true)
    expect(workspace.tombstone).toBe(false)
    expect(workspace.entries.map(entry => [entry.id, entry.path, entry.access, entry.recordedPath, entry.position])).toEqual([
      ['r-inherit', '/data/inherit', 'inherit', '/data/inherit', 0],
      ['r-read', '/data/read', 'read-only', '/data/read', 1],
      ['r-write', '/data/Write Root', 'read-write', '/data/Write Root', 2],
    ])
    expect(workspace.entries[0]).toMatchObject({ alias: 'Inherit', aliasId: 'inherit-root', skillsEnabled: true, metadataWarnings: [] })
    expect(workspace.entries[1]).toMatchObject({ aliasId: 'read', skillsEnabled: false, metadataWarnings: [] })
    expect(workspace.entries[2]).toMatchObject({ alias: 'Write Root', aliasId: 'write-root', skillsEnabled: false, metadataWarnings: [] })
  })

  it('isolates zero, multiple and malformed grant fields without partially importing them', () => {
    const raw = localDoc({
      [PRIMARY]: {
        roots: [
          root({ id: 'ok', path: '/data/ok', recordedPath: '/data/ok', addedAt: '2026-01-01T00:00:00.000Z' }),
          root({ id: 'none', path: '/data/none', recordedPath: undefined }),
          root({ id: 'multi', path: '/data/multi', recordedPath: '/data/multi', readOnlyRecordedPath: '/data/multi' }),
          root({ id: 'empty-field', path: '/data/empty', recordedPath: '' }),
          root({ id: 'number-field', path: '/data/number', recordedPath: 7 }),
          root({ id: 'relative', path: '/data/relative', recordedPath: 'relative/path' }),
          root({ id: 'dot-segment', path: '/data/../escape', recordedPath: '/data/../escape' }),
        ],
      },
    })
    const decoded = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.error.code).toBe('invalid-legacy-record')
    expect(decoded.isolated.map(entry => [entry.index, entry.code])).toEqual([
      [1, 'missing-grant'],
      [2, 'ambiguous-grant'],
      [3, 'invalid-grant'],
      [4, 'invalid-grant'],
      [5, 'not-absolute'],
      [6, 'not-absolute'],
    ])
    expect(decoded.isolated.every(entry => entry.kind === 'root' && entry.workspaceKey === PRIMARY)).toBe(true)
    expect(decoded.isolated[0]!.raw).toContain('"id":"none"')
    // Valid entries are visible for inspection only; the failure forbids import.
    expect(decoded.partial?.workspaces[0]?.entries.map(entry => entry.id)).toEqual(['ok'])
  })

  it('isolates a non-lossless spelling instead of silently rewriting it', () => {
    const raw = '{"unit":{"name":"multi_root_workspace","version":1},"global":null,"tables":{"roots":{"/work/primary":{"roots":[{"id":"r1","path":"/data/\\ud800","recordedPath":"/data/\\ud800","addedAt":"t"}]}}}}'
    const decoded = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.isolated.map(entry => entry.code)).toEqual(['non-lossless-spelling'])
    expect(decoded.partial?.workspaces[0]?.entries).toEqual([])
  })

  it('isolates every record of a duplicated id in one workspace but allows the id in another workspace', () => {
    const duplicated = localDoc({
      [PRIMARY]: {
        roots: [
          root({ id: 'dup', path: '/data/one', recordedPath: '/data/one' }),
          root({ id: 'dup', path: '/data/two', recordedPath: '/data/two' }),
          root({ id: 'clean', path: '/data/clean', recordedPath: '/data/clean' }),
        ],
      },
    })
    const failed = decodeLegacyLocalRegistry({ raw: duplicated, platform: PLATFORM })
    expect(failed.ok).toBe(false)
    if (failed.ok) return
    expect(failed.isolated.map(entry => [entry.index, entry.code])).toEqual([[0, 'duplicate-id'], [1, 'duplicate-id']])
    expect(failed.partial?.workspaces[0]?.entries.map(entry => entry.id)).toEqual(['clean'])

    const separate = localDoc({
      [PRIMARY]: { roots: [root({ id: 'shared', path: '/data/a', recordedPath: '/data/a' })] },
      '/work/other': { roots: [root({ id: 'shared', path: '/data/b', recordedPath: '/data/b' })] },
    })
    const ok = decodeLegacyLocalRegistry({ raw: separate, platform: PLATFORM })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.value.workspaces.map(workspace => [workspace.primarySpelling, workspace.entries[0]?.id])).toEqual([
      ['/work/other', 'shared'],
      [PRIMARY, 'shared'],
    ])
  })

  it('rejects malformed JSON, duplicate keys, unknown fields and a different legacy domain or version', () => {
    const malformed = decodeLegacyLocalRegistry({ raw: '{"unit":', platform: PLATFORM })
    expect(malformed.ok).toBe(false)
    if (malformed.ok) return
    expect(malformed.error.code).toBe('invalid-legacy-json')
    expect(malformed.sourceDigest).toBe(sha256('{"unit":'))
    expect(malformed.isolated).toEqual([])

    const duplicateKey = '{"unit":{"name":"multi_root_workspace","version":1},"global":null,"tables":{"roots":{"/work/primary":{"roots":[]},"/work/primary":{"roots":[]}}}}'
    const duplicated = decodeLegacyLocalRegistry({ raw: duplicateKey, platform: PLATFORM })
    expect(duplicated.ok).toBe(false)
    if (!duplicated.ok) expect(duplicated.error.code).toBe('invalid-legacy-json')

    const unknownRecord = decodeLegacyLocalRegistry({ raw: localDoc({ [PRIMARY]: { roots: [root({ access: 'read-write' })] } }), platform: PLATFORM })
    expect(unknownRecord.ok).toBe(false)
    if (!unknownRecord.ok) {
      expect(unknownRecord.isolated.map(entry => entry.code)).toEqual(['unknown-field'])
      expect(unknownRecord.isolated[0]!.raw).toContain('"access":"read-write"')
    }

    const wrongDomain = decodeLegacyLocalRegistry({
      raw: JSON.stringify({ unit: { name: 'multi_root_workspace_remote', version: 1 }, global: null, tables: { roots: {} } }),
      platform: PLATFORM,
    })
    expect(wrongDomain.ok).toBe(false)
    if (!wrongDomain.ok) expect(wrongDomain.error.code).toBe('legacy-domain-mismatch')

    const wrongVersion = decodeLegacyLocalRegistry({
      raw: JSON.stringify({ unit: { name: 'multi_root_workspace', version: 2 }, global: null, tables: { roots: {} } }),
      platform: PLATFORM,
    })
    expect(wrongVersion.ok).toBe(false)
    if (!wrongVersion.ok) expect(wrongVersion.error.code).toBe('legacy-domain-mismatch')
  })

  it('isolates malformed workspace entries, unclaimed legacy keys and non-canonical workspace keys', () => {
    const malformed = decodeLegacyLocalRegistry({
      raw: localDoc({
        [PRIMARY]: { roots: 'not-an-array' },
        '/work/extra': { roots: [], surprise: true },
        '/work/trailing/': { roots: [] },
      }),
      platform: PLATFORM,
    })
    expect(malformed.ok).toBe(false)
    if (malformed.ok) return
    expect(malformed.isolated.map(entry => [entry.workspaceKey, entry.code])).toEqual([
      ['/work/extra', 'invalid-workspace'],
      [PRIMARY, 'invalid-workspace'],
      ['/work/trailing/', 'not-absolute'],
    ])

    const unclaimed = decodeLegacyLocalRegistry({
      raw: localDoc({
        [REAL]: { roots: [root({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
        '/work/unclaimed': { roots: [] },
      }),
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(unclaimed.ok).toBe(false)
    if (unclaimed.ok) return
    expect(unclaimed.error.code).toBe('invalid-legacy-record')
    expect(unclaimed.isolated.map(entry => [entry.kind, entry.workspaceKey, entry.code])).toEqual([
      ['workspace', '/work/unclaimed', 'unclaimed-legacy-key'],
    ])
  })

  it('copies canonical-key records once to the claimed spelling and retains an empty tombstone for the old key', () => {
    const raw = localDoc({
      [REAL]: { roots: [root({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
    })
    const decoder = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoder.ok).toBe(true)
    if (!decoder.ok) return
    // Without an explicit claim the stored key is its own spelling (identity mapping).
    expect(decoder.value.workspaces.map(workspace => [workspace.primarySpelling, workspace.entries.length])).toEqual([[REAL, 1]])

    const claimed = decodeLegacyLocalRegistry({
      raw,
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.value.workspaces).toEqual([
      {
        primarySpelling: LINK,
        sourceKeys: [REAL],
        entries: [expect.objectContaining({ id: 'r1', path: '/data/one', access: 'inherit', recordedPath: '/data/one' })],
        tombstone: false,
        direct: false,
        present: true,
      },
      {
        primarySpelling: REAL,
        sourceKeys: [REAL],
        entries: [],
        tombstone: true,
        direct: true,
        present: true,
      },
    ])
  })

  it('never merges a canonical-key record set into a spelling that already holds records', () => {
    const raw = localDoc({
      [REAL]: { roots: [root({ id: 'r-real', path: '/data/real', recordedPath: '/data/real' })] },
      [LINK]: { roots: [root({ id: 'r-link', path: '/data/link', recordedPath: '/data/link' })] },
    })
    const decoded = decodeLegacyLocalRegistry({
      raw,
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.error.code).toBe('legacy-conflict')
    expect(decoded.isolated.map(entry => [entry.kind, entry.code])).toEqual([['claim', 'legacy-conflict']])
  })

  it('reports duplicate claims and a canonical source claimed under a different spelling', () => {
    const raw = localDoc({
      [REAL]: { roots: [root({ id: 'r1', path: '/data/one', recordedPath: '/data/one' })] },
    })
    const duplicate = decodeLegacyLocalRegistry({
      raw,
      platform: PLATFORM,
      claims: [
        { primarySpelling: LINK, legacyKey: REAL },
        { primarySpelling: LINK, legacyKey: REAL },
      ],
    })
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.isolated.map(entry => entry.code)).toContain('legacy-conflict')

    const chained = decodeLegacyLocalRegistry({
      raw,
      platform: PLATFORM,
      claims: [
        { primarySpelling: LINK, legacyKey: REAL },
        { primarySpelling: REAL, legacyKey: LINK },
      ],
    })
    expect(chained.ok).toBe(false)
    if (!chained.ok) expect(chained.error.code).toBe('legacy-conflict')
  })

  it('maps Windows drive paths and isolates network or device paths under win32 rules', () => {
    const raw = localDoc({
      'c:\\work\\primary': {
        roots: [
          root({ id: 'drive', path: 'C:\\data\\root', recordedPath: 'C:\\data\\root' }),
          root({ id: 'unc', path: '\\\\server\\share\\root', recordedPath: '\\\\server\\share\\root' }),
        ],
      },
    })
    const decoded = decodeLegacyLocalRegistry({ raw, platform: 'win32' })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.isolated.map(entry => [entry.index, entry.code])).toEqual([[1, 'unsupported-path']])
    expect(decoded.partial?.workspaces[0]?.entries[0]).toMatchObject({ id: 'drive', path: 'C:\\data\\root', access: 'inherit' })
  })

  it('resolves legacy Skills metadata without guessing malformed supplied values', () => {
    const raw = localDoc({
      [PRIMARY]: {
        roots: [
          root({ id: 'a', path: '/data/foo', recordedPath: '/data/foo', alias: 'Foo', aliasId: 'same-id', skillsEnabled: true }),
          root({ id: 'b', path: '/data/bar', recordedPath: '/data/bar', alias: 'Bar', aliasId: 'same-id', skillsEnabled: true }),
          root({ id: 'c', path: '/data/baz', recordedPath: '/data/baz', aliasId: 'Not Kebab', skillsEnabled: true }),
          root({ id: 'd', path: '/data/qux', recordedPath: '/data/qux', aliasId: 'valid-id' }),
          root({ id: 'e', path: '/data/foo', recordedPath: '/data/foo' }),
          root({ id: 'f', path: '/data/foo', readOnlyRecordedPath: '/data/foo' }),
          root({ id: 'g', path: '/data/foo', recordedPath: '/data/foo', skillsEnabled: 'yes' }),
        ],
      },
    })
    const decoded = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    const entries = decoded.value.workspaces[0]!.entries
    const byId = new Map(entries.map(entry => [entry.id, entry] as const))
    // Duplicate supplied aliasId: both records withhold the aliasId and Skills.
    expect(byId.get('a')!.aliasId).toBeUndefined()
    expect(byId.get('a')).toMatchObject({ skillsEnabled: false })
    expect(byId.get('a')!.metadataWarnings.map(warning => warning.code)).toEqual(['duplicate-alias-id'])
    expect(byId.get('b')!.aliasId).toBeUndefined()
    expect(byId.get('b')).toMatchObject({ skillsEnabled: false })
    expect(byId.get('b')!.metadataWarnings.map(warning => warning.code)).toEqual(['duplicate-alias-id'])
    // Malformed supplied aliasId is preserved raw and withheld, never regenerated.
    expect(byId.get('c')!.aliasId).toBeUndefined()
    expect(byId.get('c')).toMatchObject({ skillsEnabled: false })
    expect(byId.get('c')!.rawMetadata.aliasId).toBe('Not Kebab')
    expect(byId.get('c')!.metadataWarnings.map(warning => warning.code)).toEqual(['invalid-alias-id'])
    // Valid supplied aliasId keeps the legacy default (non-read-only Skills enabled).
    expect(byId.get('d')).toMatchObject({ aliasId: 'valid-id', skillsEnabled: true })
    // Missing aliasId is generated deterministically; collisions get the id suffix.
    const generated = ['e', 'g'].map(id => byId.get(id)!.aliasId)
    expect(generated[0]).toBe('foo')
    expect(generated[1]).toBe(`foo-${sha256('g').slice(0, 12)}`)
    // Read-only records default Skills off; malformed skillsEnabled is withheld and recorded.
    expect(byId.get('f')).toMatchObject({ skillsEnabled: false })
    expect(byId.get('g')).toMatchObject({ skillsEnabled: false })
    expect(byId.get('g')!.rawMetadata.skillsEnabled).toBe('yes')
    expect(byId.get('g')!.metadataWarnings.map(warning => warning.code)).toEqual(['invalid-skills-enabled'])
  })
})

describe('legacy remote registry decoding', () => {
  it('decodes registrations with a verified digest and maps the reserved zero digest to withheld', () => {
    const raw = remoteDoc({
      [PRIMARY]: {
        grants: [
          remoteGrant(),
          remoteGrant({
            rootId: 'withheld-root',
            verifiedTarget: { kind: 'object', value: 'obj-42' },
            bindingDigest: LEGACY_WITHHELD_BINDING_DIGEST,
            grantId: undefined,
          }),
        ],
      },
    })
    const decoded = decodeLegacyRemoteRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(true)
    if (!decoded.ok) return
    expect(decoded.sourceDigest).toBe(sha256(raw))
    const workspace = decoded.value.workspaces[0]!
    expect(workspace.primarySpelling).toBe(PRIMARY)
    expect(workspace.grants).toHaveLength(2)
    expect(workspace.grants[0]).toMatchObject({
      environmentId: 'build-01',
      rootId: 'app',
      displayPath: '/work/app',
      verifiedTarget: { kind: 'path', value: '/work/app' },
      configVersion: 'cfg-1',
      bindingDigest: 'a'.repeat(64),
      grantId: '11111111-1111-4111-8111-111111111111',
      state: 'registered',
      actions: LEGACY_REMOTE_ACTIONS,
      position: 0,
    })
    expect(workspace.grants[1]).toMatchObject({
      rootId: 'withheld-root',
      verifiedTarget: { kind: 'object', value: 'obj-42' },
      bindingDigest: LEGACY_WITHHELD_BINDING_DIGEST,
      grantId: null,
      state: 'withheld',
      position: 1,
    })
  })

  it('isolates invalid digests, grant ids, unknown fields and duplicate endpoints', () => {
    const raw = remoteDoc({
      [PRIMARY]: {
        grants: [
          remoteGrant({ bindingDigest: 'a'.repeat(63) }),
          remoteGrant({ rootId: 'upper', bindingDigest: 'A'.repeat(64) }),
          remoteGrant({ rootId: 'bad-grant-id', grantId: 'not-a-uuid' }),
          remoteGrant({ rootId: 'unknown-field', surprise: true }),
          remoteGrant({ rootId: 'duplicate' }),
          remoteGrant({ rootId: 'duplicate', grantedAt: undefined }),
        ],
      },
    })
    const decoded = decodeLegacyRemoteRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.error.code).toBe('invalid-legacy-record')
    expect(decoded.isolated.map(entry => [entry.index, entry.code])).toEqual([
      [0, 'invalid-digest'],
      [1, 'invalid-digest'],
      [2, 'invalid-grant-id'],
      [3, 'unknown-field'],
      [4, 'duplicate-remote-grant'],
      [5, 'duplicate-remote-grant'],
    ])
    expect(decoded.partial?.workspaces).toEqual([])
  })

  it('isolates a grantId reused by more than one registration', () => {
    const raw = remoteDoc({
      [PRIMARY]: { grants: [remoteGrant()] },
      '/work/other': { grants: [remoteGrant({ rootId: 'other-root' })] },
    })
    const decoded = decodeLegacyRemoteRegistry({ raw, platform: PLATFORM })
    expect(decoded.ok).toBe(false)
    if (decoded.ok) return
    expect(decoded.isolated.map(entry => [entry.workspaceKey, entry.index, entry.code])).toEqual([
      ['/work/other', 0, 'duplicate-remote-grant'],
      [PRIMARY, 0, 'duplicate-remote-grant'],
    ])
    expect(decoded.partial?.workspaces).toEqual([])
  })

  it('maps remote registrations through the same canonical-key claims and refuses ambiguous merges', () => {
    const raw = remoteDoc({
      [REAL]: { grants: [remoteGrant()] },
    })
    const claimed = decodeLegacyRemoteRegistry({
      raw,
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(claimed.ok).toBe(true)
    if (!claimed.ok) return
    expect(claimed.value.workspaces.map(workspace => [workspace.primarySpelling, workspace.sourceKeys, workspace.grants.length])).toEqual([
      [LINK, [REAL], 1],
    ])

    const ambiguous = remoteDoc({
      [REAL]: { grants: [remoteGrant()] },
      [LINK]: { grants: [remoteGrant({ rootId: 'link-root' })] },
    })
    const conflict = decodeLegacyRemoteRegistry({
      raw: ambiguous,
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('legacy-conflict')

    const unclaimed = decodeLegacyRemoteRegistry({
      raw: remoteDoc({ '/work/unclaimed': { grants: [remoteGrant()] } }),
      platform: PLATFORM,
      claims: [{ primarySpelling: LINK, legacyKey: REAL }],
    })
    expect(unclaimed.ok).toBe(false)
    if (!unclaimed.ok) expect(unclaimed.isolated.map(entry => entry.code)).toEqual(['unclaimed-legacy-key'])
  })

  it('encodes and decodes the versioned remote target strictly', () => {
    const encoded = encodeLegacyRemoteTarget({ kind: 'object', value: 'obj-42' })
    expect(encoded).toBe('{"kind":"object","v":1,"value":"obj-42"}')
    expect(decodeLegacyRemoteTarget(encoded)).toEqual({ kind: 'object', value: 'obj-42' })
    expect(decodeLegacyRemoteTarget('{"kind":"path","value":"/x"}')).toBeNull()
    expect(decodeLegacyRemoteTarget('{"kind":"path","v":2,"value":"/x"}')).toBeNull()
    expect(decodeLegacyRemoteTarget('{"kind":"path","v":1,"value":"/x","extra":1}')).toBeNull()
    expect(decodeLegacyRemoteTarget('{"kind":"path","v":1,"value":""}')).toBeNull()
    expect(decodeLegacyRemoteTarget('not json')).toBeNull()
  })

  it('binds the source digest to both raw documents when the remote registry is included', () => {
    const local = localDoc({ [PRIMARY]: { roots: [root()] } })
    const remote = remoteDoc({ [PRIMARY]: { grants: [remoteGrant()] } })
    const localDigest = sha256(local)
    const remoteDigest = sha256(remote)
    expect(legacySourceDigest({ local: localDigest })).toBe(localDigest)
    expect(legacySourceDigest({ local: localDigest, remote: null })).toBe(localDigest)
    const combined = legacySourceDigest({ local: localDigest, remote: remoteDigest })
    expect(combined).toBe(sha256(JSON.stringify({ local: localDigest, remote: remoteDigest, v: 1 })))
    expect(combined).not.toBe(localDigest)
  })
})

export type { LegacyJsonValue }

/* -------------------------------------------------------------------------- */
/* Four-dimension rollback compatibility                                      */
/* -------------------------------------------------------------------------- */

const DDL_DIGEST = 'd'.repeat(64) as Hash
const APP_ID = 0x4d525731
const CURRENT_VECTOR: StoreCompatibilityVector = {
  storageSchema: { applicationId: APP_ID, userVersion: 1, ddlDigest: DDL_DIGEST },
  authorizationSemantics: '1' as U64,
  authorityProtocol: '2' as U64,
  activationContract: '1' as U64,
}

function exactCandidate(over: Partial<RollbackCandidate> = {}): RollbackCandidate {
  return {
    installation: 'rollback-candidate-0.9.0',
    storageSchema: {
      applicationId: APP_ID,
      nativeUserVersion: 1,
      readableUserVersions: [1],
      writableUserVersions: [1],
      acceptedDdlDigests: [DDL_DIGEST],
    },
    authorizationSemantics: {
      supported: ['1' as U64],
      knownCompatible: [],
      rejected: [],
      preservesThreeStateGrants: true,
      preservesNegativeGrants: true,
      preservesRevocations: true,
    },
    authorityProtocol: {
      supported: ['2' as U64],
      knownCompatible: [],
      rejected: [],
      enforcesGenerationFencing: true,
    },
    activationContract: {
      supported: ['1' as U64],
      knownCompatible: [],
      rejected: [],
      preservesExplicitMode: true,
    },
    ...over,
  }
}

describe('four-dimension rollback compatibility', () => {
  it('allows an automatic rollback only when all four dimensions are exact', () => {
    const verdict = evaluateRollbackCompatibility({ current: CURRENT_VECTOR, candidate: exactCandidate() })
    expect(verdict.compatible).toBe(true)
    expect(verdict.code).toBe('rollback-compatible')
    expect(verdict.deniedBy).toEqual([])
    expect(verdict.exact).toEqual(['storageSchema', 'authorizationSemantics', 'authorityProtocol', 'activationContract'])
    expect(verdict.dimensions.storageSchema).toMatchObject({ status: 'exact', compatible: true })
  })

  it('allows an explicitly declared known-compatible rollback vector', () => {
    const candidate = exactCandidate({
      storageSchema: {
        applicationId: APP_ID,
        nativeUserVersion: 0,
        readableUserVersions: [0, 1],
        writableUserVersions: [0, 1],
        acceptedDdlDigests: [DDL_DIGEST],
      },
      authorizationSemantics: {
        supported: ['0' as U64],
        knownCompatible: [{ from: '1' as U64, to: '0' as U64, reason: 'semantics v1 is readable by the v0 implementation' }],
        rejected: [],
        preservesThreeStateGrants: true,
        preservesNegativeGrants: true,
        preservesRevocations: true,
      },
      authorityProtocol: {
        supported: ['1' as U64],
        knownCompatible: [{ from: '2' as U64, to: '1' as U64, reason: 'wire v2 downgrades to v1 with generation fencing' }],
        rejected: [],
        enforcesGenerationFencing: true,
      },
      activationContract: {
        supported: ['0' as U64],
        knownCompatible: [{ from: '1' as U64, to: '0' as U64, reason: 'native default is preserved from explicit mode' }],
        rejected: [],
        preservesExplicitMode: true,
      },
    })
    const verdict = evaluateRollbackCompatibility({ current: CURRENT_VECTOR, candidate })
    expect(verdict.compatible).toBe(true)
    expect(verdict.code).toBe('rollback-compatible')
    expect(verdict.exact).toEqual([])
    for (const dimension of Object.values(verdict.dimensions)) {
      expect(dimension).toMatchObject({ status: 'known-compatible', compatible: true })
    }
  })

  it('refuses an undeclared dimension as unknown instead of assuming compatibility', () => {
    const candidate = exactCandidate({
      authorityProtocol: {
        supported: ['1' as U64],
        knownCompatible: [],
        rejected: [],
        enforcesGenerationFencing: true,
      },
    })
    const verdict = evaluateRollbackCompatibility({ current: CURRENT_VECTOR, candidate })
    expect(verdict.compatible).toBe(false)
    expect(verdict.code).toBe('rollback-unknown')
    expect(verdict.deniedBy).toEqual(['authorityProtocol'])
    expect(verdict.dimensions.authorityProtocol).toMatchObject({ status: 'unknown', compatible: false })
  })

  it('refuses an unknown DDL fingerprint even when the schema version is accepted', () => {
    const candidate = exactCandidate({
      storageSchema: {
        applicationId: APP_ID,
        nativeUserVersion: 1,
        readableUserVersions: [1],
        writableUserVersions: [1],
        acceptedDdlDigests: ['e'.repeat(64) as Hash],
      },
    })
    const verdict = evaluateRollbackCompatibility({ current: CURRENT_VECTOR, candidate })
    expect(verdict.compatible).toBe(false)
    expect(verdict.code).toBe('rollback-unknown')
    expect(verdict.dimensions.storageSchema).toMatchObject({ status: 'unknown', compatible: false })
  })

  it('refuses an explicitly rejected vector and any loss of revocation, negative-grant, fencing or mode semantics', () => {
    const rejected = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({
        authorizationSemantics: {
          supported: [] as U64[],
          knownCompatible: [],
          rejected: [{ version: '1' as U64, reason: 'semantics v1 is not implemented by the candidate' }],
          preservesThreeStateGrants: true,
          preservesNegativeGrants: true,
          preservesRevocations: true,
        },
      }),
    })
    expect(rejected.compatible).toBe(false)
    expect(rejected.code).toBe('rollback-incompatible')
    expect(rejected.dimensions.authorizationSemantics).toMatchObject({ status: 'incompatible', compatible: false })

    const revocations = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({
        authorizationSemantics: { ...exactCandidate().authorizationSemantics, preservesRevocations: false },
      }),
    })
    expect(revocations.compatible).toBe(false)
    expect(revocations.dimensions.authorizationSemantics.status).toBe('incompatible')
    expect(revocations.dimensions.authorizationSemantics.reason).toContain('resurrect')

    const negatives = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({
        authorizationSemantics: { ...exactCandidate().authorizationSemantics, preservesNegativeGrants: false },
      }),
    })
    expect(negatives.compatible).toBe(false)
    expect(negatives.dimensions.authorizationSemantics.status).toBe('incompatible')

    const fencing = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({ authorityProtocol: { ...exactCandidate().authorityProtocol, enforcesGenerationFencing: false } }),
    })
    expect(fencing.compatible).toBe(false)
    expect(fencing.deniedBy).toEqual(['authorityProtocol'])
    expect(fencing.dimensions.authorityProtocol.reason).toContain('fencing')

    const mode = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({ activationContract: { ...exactCandidate().activationContract, preservesExplicitMode: false } }),
    })
    expect(mode.compatible).toBe(false)
    expect(mode.deniedBy).toEqual(['activationContract'])

    const wrongApp = evaluateRollbackCompatibility({
      current: CURRENT_VECTOR,
      candidate: exactCandidate({
        storageSchema: { ...exactCandidate().storageSchema, applicationId: APP_ID + 1 },
      }),
    })
    expect(wrongApp.compatible).toBe(false)
    expect(wrongApp.code).toBe('rollback-incompatible')
    expect(wrongApp.dimensions.storageSchema.status).toBe('incompatible')
  })
})

/* -------------------------------------------------------------------------- */
/* High-water classification                                                  */
/* -------------------------------------------------------------------------- */

function storeObservation(over: Partial<HighWaterStoreObservation> = {}): HighWaterStoreObservation {
  return {
    present: true,
    store: 'store-1' as StoreId,
    gen: '2' as U64,
    rev: '5' as U64,
    receiptDigest: 'a'.repeat(64) as Hash,
    anchorMatches: true,
    continuityVerified: false,
    ...over,
  }
}

describe('high-water rollback classification', () => {
  it('matches an equal high-water mark and advances only the generation after a takeover', () => {
    const match = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '2' as U64, rev: '5' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(match).toMatchObject({ status: 'match', advance: false })

    const takeover = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '1' as U64, rev: '5' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(takeover).toMatchObject({
      status: 'match',
      advance: true,
      mark: { store: 'store-1', gen: '2', rev: '5', receiptDigest: 'a'.repeat(64) },
    })
  })

  it('initializes the empty mark for a fresh Store and catches up only a continuously verified chain', () => {
    const initialized = classifyHighWater({
      mark: null,
      store: storeObservation({ gen: '1' as U64, rev: '0' as U64, receiptDigest: EMPTY_RECEIPT_DIGEST }),
    })
    expect(initialized).toEqual({
      status: 'initialize',
      mark: { store: 'store-1', gen: '1', rev: '0', receiptDigest: EMPTY_RECEIPT_DIGEST },
    })

    const caughtUp = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '1' as U64, rev: '1' as U64, receiptDigest: 'b'.repeat(64) as Hash },
      store: storeObservation({
        gen: '2' as U64,
        rev: '3' as U64,
        receiptDigest: 'd'.repeat(64) as Hash,
        anchorMatches: true,
        continuityVerified: true,
      }),
    })
    expect(caughtUp).toEqual({
      status: 'catch-up',
      from: { store: 'store-1', gen: '1', rev: '1', receiptDigest: 'b'.repeat(64) },
      mark: { store: 'store-1', gen: '2', rev: '3', receiptDigest: 'd'.repeat(64) },
      verifiedRevisions: ['2', '3'],
    })
  })

  it('quarantines a high-water mark ahead of the Store, a same-revision digest conflict and a mismatched receipt', () => {
    const aheadRev = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '2' as U64, rev: '6' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(aheadRev).toMatchObject({ status: 'quarantine', code: 'high-water-ahead' })

    const aheadGen = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '3' as U64, rev: '5' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(aheadGen).toMatchObject({ status: 'quarantine', code: 'high-water-ahead' })

    const digestConflict = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '2' as U64, rev: '5' as U64, receiptDigest: 'b'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(digestConflict).toMatchObject({ status: 'quarantine', code: 'high-water-digest-conflict' })

    const anchorConflict = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '1' as U64, rev: '1' as U64, receiptDigest: 'b'.repeat(64) as Hash },
      store: storeObservation({
        gen: '2' as U64,
        rev: '3' as U64,
        receiptDigest: 'd'.repeat(64) as Hash,
        anchorMatches: false,
        continuityVerified: true,
      }),
    })
    expect(anchorConflict).toMatchObject({ status: 'quarantine', code: 'high-water-digest-conflict' })

    const unverifiedEmpty = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '0' as U64, rev: '0' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation({ gen: '1' as U64, rev: '0' as U64, receiptDigest: EMPTY_RECEIPT_DIGEST }),
    })
    expect(unverifiedEmpty).toMatchObject({ status: 'quarantine', code: 'high-water-digest-conflict' })
  })

  it('quarantines an unverified catch-up gap, a missing high-water row and a missing bound Store', () => {
    const gap = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '1' as U64, rev: '1' as U64, receiptDigest: 'b'.repeat(64) as Hash },
      store: storeObservation({
        gen: '2' as U64,
        rev: '3' as U64,
        receiptDigest: 'd'.repeat(64) as Hash,
        anchorMatches: true,
        continuityVerified: false,
      }),
    })
    expect(gap).toMatchObject({ status: 'quarantine', code: 'high-water-continuity-unverified' })

    const missingDigest = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '1' as U64, rev: '1' as U64, receiptDigest: 'b'.repeat(64) as Hash },
      store: storeObservation({ receiptDigest: null, continuityVerified: true }),
    })
    expect(missingDigest).toMatchObject({ status: 'quarantine', code: 'high-water-digest-unverified' })

    const missingMark = classifyHighWater({
      mark: null,
      store: storeObservation({ gen: '1' as U64, rev: '2' as U64 }),
    })
    expect(missingMark).toMatchObject({ status: 'quarantine', code: 'high-water-missing' })

    const missingStore = classifyHighWater({
      mark: { store: 'store-1' as StoreId, gen: '2' as U64, rev: '5' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation({ present: false }),
    })
    expect(missingStore).toMatchObject({ status: 'quarantine', code: 'high-water-store-missing' })

    const wrongStore = classifyHighWater({
      mark: { store: 'store-2' as StoreId, gen: '2' as U64, rev: '5' as U64, receiptDigest: 'a'.repeat(64) as Hash },
      store: storeObservation(),
    })
    expect(wrongStore).toMatchObject({ status: 'quarantine', code: 'high-water-store-mismatch' })
  })
})

describe('legacy migration source integrity', () => {
  it.each([
    '', '[]', '{"x":0}extra', '[0 1]', '{"a":0 "b":1}', '{x:1}', '{"__proto__":1}',
    '{"x" 1}', '-', '1e500', '9007199254740992', '"unterminated', '"\\q"', '"\\u00X0"',
    '"\t"', '{"unit":true,"\\u0075nit":false}', '['.repeat(256) + ']'.repeat(256),
  ])('rejects ambiguous or malformed bytes at row %# before decoding any grant', (source) => {
    const raw = Buffer.from(source)
    expect(decodeLegacyLocalRegistry({ raw, platform: PLATFORM })).toMatchObject({
      ok: false, sourceDigest: sha256(raw), partial: null, error: { code: 'invalid-legacy-json' },
    })
  })

  it('retains the raw digest across UTF-8 decoding and rejects malformed bytes in either domain', () => {
    const malformed = Uint8Array.of(0x22, 0xc0, 0xaf, 0x22)
    for (const decode of [decodeLegacyLocalRegistry, decodeLegacyRemoteRegistry]) {
      expect(decode({ raw: malformed, platform: PLATFORM })).toMatchObject({
        ok: false, sourceDigest: sha256(malformed), partial: null, error: { code: 'invalid-legacy-json' },
      })
    }
    const raw = Buffer.from(' \t\n' + localDoc({ [PRIMARY]: { roots: [root()] } }).replace('/work', '\\/work') + '\r')
    expect(decodeLegacyLocalRegistry({ raw, platform: PLATFORM })).toMatchObject({
      ok: true, sourceDigest: sha256(raw), value: { workspaces: [{ primarySpelling: PRIMARY }] },
    })
  })

  it('rejects changed domain descriptors and foreign tables before processing records', () => {
    const unit = { name: 'multi_root_workspace_remote', version: 1 }
    for (const doc of [{}, { unit: {} }, { unit: { ...unit, extra: true } }, { unit, tables: { roots: {} } }]) {
      expect(decodeLegacyRemoteRegistry({ raw: JSON.stringify(doc), platform: PLATFORM }))
        .toMatchObject({ ok: false, partial: null, error: { code: 'legacy-domain-mismatch' } })
    }
    for (const doc of [{ unit, global: {} }, { unit }, { unit, unknown: null }, { unit, tables: { grants: [] } }]) {
      expect(decodeLegacyRemoteRegistry({ raw: JSON.stringify(doc), platform: PLATFORM }))
        .toMatchObject({ ok: false, partial: null, error: { code: 'invalid-legacy-json' } })
    }
  })

  it('preserves the original positions of invalid local records and claims', () => {
    const raw = localDoc({ [PRIMARY]: { roots: [null, root({ id: '' }), root({ id: 'p', path: '' }), root({ id: 'a', addedAt: '' })] }, [REAL]: null })
    const result = decodeLegacyLocalRegistry({ raw, platform: PLATFORM, claims: [
      { primarySpelling: '', legacyKey: REAL }, { primarySpelling: LINK, legacyKey: '' },
    ] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.isolated.filter(row => row.kind === 'claim').map(row => row.index)).toEqual([0, 1])
    expect(result.isolated.filter(row => row.kind === 'root').map(row => [row.index, row.code])).toEqual([
      [0, 'invalid-legacy-record'], [1, 'invalid-id'], [2, 'invalid-path'], [3, 'invalid-added-at'],
    ])
  })

  it.each([
    { environmentId: '' }, { rootId: null }, { displayPath: 1 }, { configVersion: 'a'.repeat(129) },
    { addedAt: '' }, { verifiedTarget: null }, { verifiedTarget: { kind: 'path', value: '/a', extra: true } },
    { verifiedTarget: { kind: 'unknown', value: '/a' } }, { verifiedTarget: { kind: 'object', value: '' } },
  ])('isolates malformed remote proof %# with its exact source record', (over) => {
    const grant = remoteGrant(over)
    const raw = remoteDoc({ [PRIMARY]: { grants: [grant] } })
    const decoded = decodeLegacyRemoteRegistry({ raw, platform: PLATFORM })
    expect(decoded).toMatchObject({ ok: false, isolated: [{ index: 0, workspaceKey: PRIMARY }] })
    if (!decoded.ok) expect(JSON.parse(decoded.isolated[0]!.raw!)).toEqual(grant)
  })

  it('isolates each malformed remote workspace without inheriting a neighbouring grant', () => {
    const raw = remoteDoc({ relative: {}, '/a': null, '/b': {}, '/c': { grants: null }, '/d': { grants: [false] } })
    const result = decodeLegacyRemoteRegistry({ raw, platform: PLATFORM })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.isolated.map(row => row.workspaceKey).sort()).toEqual(['/a', '/b', '/c', '/d', 'relative'])
  })
})

describe('legacy JSON escapes and metadata isolation', () => {
  it('keeps malformed display metadata separate from the recorded grant', () => {
    for (const alias of ['"\b\f\n\r\t', 123, 'a\x7fb']) {
      const raw = localDoc({ [PRIMARY]: { roots: [root({ alias })] } })
      const result = decodeLegacyLocalRegistry({ raw, platform: PLATFORM })
      expect(result.ok).toBe(true)
      if (!result.ok) continue
      const entry = result.value.workspaces[0]!.entries[0]!
      expect(entry.recordedPath).toBe('/data/root')
      expect(entry.alias).toBeUndefined()
      expect(entry.metadataWarnings).toContainEqual(expect.objectContaining({ code: 'invalid-alias' }))
    }
  })

  it('rejects partial escapes, trailing tokens and unescaped control bytes', () => {
    for (const raw of ['{"a":"\\z"}', '{"a":"\\uXX00"}', '{"a":"\n"}', '{"a":"', '[1,]', '[]{}', '!', '{"a":1 "b":2}']) {
      for (const decode of [decodeLegacyLocalRegistry, decodeLegacyRemoteRegistry]) {
        expect(decode({ raw, platform: PLATFORM })).toMatchObject({ ok: false, error: { code: 'invalid-legacy-json' } })
      }
    }
    for (const encoded of ['', '{"kind":"unknown","value":"/dir"}', '{"value":"/dir"}']) {
      expect(decodeLegacyRemoteTarget(encoded)).toBeNull()
    }
  })
})
