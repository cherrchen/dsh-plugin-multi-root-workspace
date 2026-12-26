/**
 * Real-SQLite integration tests for the Authority storage adapter: frozen
 * schema/open checks, strict codecs, commit/consumption/receipt semantics and
 * transaction invariants. No SQLite, filesystem or clock behaviour is mocked.
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  AdmissionDomain,
  Denial,
  HostRunRecord,
  PhysicalAnchor,
  RemoteAction,
  RemoteGrantRecord,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  ADMISSION_DOMAINS_CODEC_VERSION,
  PHYSICAL_ANCHOR_CODEC_VERSION,
  PLAN_CANONICAL_MAX_BYTES,
  REMOTE_ACTIONS_CODEC_VERSION,
  SQLITE_COMPAT_VECTOR,
  SQLITE_EMPTY_RECEIPT_DIGEST,
  SQLITE_IDENTITY_APPLICATION_ID,
  SQLITE_IDENTITY_SCHEMA_ROWS,
  SQLITE_IDENTITY_TABLES,
  SQLITE_PROTOCOL_VERSION,
  SQLITE_REGISTRY_APPLICATION_ID,
  SQLITE_REGISTRY_DDL_FINGERPRINT,
  SQLITE_REGISTRY_SCHEMA_ROWS,
  SQLITE_REGISTRY_TABLES,
  SQLITE_SCHEMA_VERSION,
  decodeAdmissionDomains,
  decodeDigest,
  decodeLosslessText,
  decodePhysicalAnchor,
  decodePlanCanonical,
  decodeRemoteActions,
  decodeSummary,
  decodeU64,
  encodeAdmissionDomains,
  encodeDigest,
  encodeLosslessText,
  encodePhysicalAnchor,
  encodePlanCanonical,
  encodeRemoteActions,
  encodeSummary,
  encodeU64,
  isSqliteU64,
  readSchemaRows,
  type SqliteRegistryStore,
} from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import {
  asHash,
  asId,
  asOpaque,
  asStoreId,
  asU64,
  createSqliteFixture,
  defaultStamp,
  makeGrant,
  makeIdentityBinding,
  makeKey,
  makeMembership,
  makePhysicalAnchor,
  makePlan,
  makePlanExecution,
  makeRootRecord,
  nextUuid,
  seedAggregate,
  type SqliteFixture,
} from '../support/sqlite-fixture.ts'

let previousUmask = 0
const fixtures: SqliteFixture[] = []

beforeAll(() => {
  previousUmask = process.umask(0o077)
})

afterAll(() => {
  process.umask(previousUmask)
})

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup()
})

function makeFixture(options: Parameters<typeof createSqliteFixture>[0] = {}): SqliteFixture {
  const fixture = createSqliteFixture(options)
  fixtures.push(fixture)
  return fixture
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`unexpected failure ${result.error.code}: ${result.error.message}`)
  return result.value
}

function expectFailure<T>(result: Result<T>, code: string): Denial {
  if (result.ok) throw new Error(`expected failure ${code}, but the call succeeded`)
  expect(result.error.code).toBe(code)
  return result.error
}

async function openRecovered(fixture: SqliteFixture): Promise<{
  store: SqliteRegistryStore
  lease: ReturnType<SqliteFixture['createLease']>
  gen: U64
}> {
  const store = unwrap(await fixture.open())
  const lease = fixture.createLease()
  const recovered = unwrap(await store.recover(lease, fixture.budget()))
  return { store, lease, gen: recovered.gen }
}

function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJson(value))
}

function hexOf(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function makeDomain(overrides: Partial<AdmissionDomain> = {}): AdmissionDomain {
  return {
    key: { store: asStoreId('store-fixture-1'), primarySpelling: '/workspace/primary' },
    scope: asHash(sha256Hex('domain-scope')),
    version: asU64('1'),
    use: 'grant',
    routes: [{ id: asId('route-1'), class: 'ordered' }],
    ...overrides,
  }
}

function readRawDatabase(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true })
}

function tableSqlMap(db: DatabaseSync): Map<string, string> {
  const rows = readSchemaRows(db)
  return new Map(rows.filter(row => row.type === 'table').map(row => [row.name, row.sql ?? '']))
}

function hostRunRecord(overrides: Partial<HostRunRecord> = {}): HostRunRecord {
  return {
    run: asId('00000000-0000-4000-8000-00000000f001'),
    processInstance: asHash(sha256Hex('process-instance')),
    install: asHash(sha256Hex('install')),
    bindingEpoch: asU64('1'),
    lastGen: asU64('1'),
    domains: [makeDomain()],
    version: asU64('1'),
    bindingDigest: null,
    phase: 'held',
    retirementProof: null,
    ...overrides,
  }
}

function remoteGrantRecord(overrides: Partial<RemoteGrantRecord> = {}): RemoteGrantRecord {
  return {
    key: makeKey(asStoreId('store-fixture-1')),
    environmentId: asId('env-1'),
    rootId: asId('root-1'),
    digest: asHash(sha256Hex('remote-digest')),
    incarnation: asId('remote-incarnation-1'),
    target: '/remote/target',
    actions: ['read', 'write'],
    state: 'registered',
    ...overrides,
  }
}

describe('SQLite schema, privacy and open checks', () => {
  it.skipIf(process.platform === 'win32')('creates private databases with frozen ids, DDL, compatibility vector and pragmas', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const execution = makePlanExecution(plan, {
      kind: 'add',
      apply: tx => {
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
      },
    })
    const proof = fixture.registerProof(execution)
    unwrap(store.commit(lease, gen, asId('request-1'), plan, proof))

    const diagnostics = unwrap(store.diagnostics())
    expect(diagnostics.applicationId).toBe(SQLITE_REGISTRY_APPLICATION_ID)
    expect(diagnostics.userVersion).toBe(SQLITE_SCHEMA_VERSION)
    expect(diagnostics.ddlFingerprint).toBe(SQLITE_REGISTRY_DDL_FINGERPRINT)
    expect(diagnostics.pragmas).toEqual({
      foreignKeys: true,
      trustedSchema: false,
      journalMode: 'wal',
      synchronous: 2,
      tempStore: 2,
    })
    expect(diagnostics.compat).toEqual({ semantics: '1', protocol: '2', activation: '1' })
    expect(SQLITE_COMPAT_VECTOR).toEqual({ semantics: 1, protocol: SQLITE_PROTOCOL_VERSION, activation: 1 })
    expect(SQLITE_PROTOCOL_VERSION).toBe(2)
    expect(SQLITE_REGISTRY_APPLICATION_ID).not.toBe(SQLITE_IDENTITY_APPLICATION_ID)

    expect(statSync(fixture.directory).mode & 0o777).toBe(0o700)
    expect(statSync(fixture.identityDirectory).mode & 0o777).toBe(0o700)
    expect(statSync(fixture.registryPath).mode & 0o777).toBe(0o600)
    expect(statSync(fixture.identityPath).mode & 0o777).toBe(0o600)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = fixture.registryPath + suffix
      expect(existsSync(sidecar)).toBe(true)
      expect(statSync(sidecar).mode & 0o777).toBe(0o600)
      expect(statSync(sidecar).nlink).toBe(1)
    }

    await store.dispose()
    const rawRegistry = readRawDatabase(fixture.registryPath)
    try {
      expect(rawRegistry.prepare('PRAGMA application_id').get()?.['application_id']).toBe(SQLITE_REGISTRY_APPLICATION_ID)
      expect(rawRegistry.prepare('PRAGMA user_version').get()?.['user_version']).toBe(SQLITE_SCHEMA_VERSION)
      expect(rawRegistry.prepare('PRAGMA journal_mode').get()?.['journal_mode']).toBe('wal')
      const tables = tableSqlMap(rawRegistry)
      expect([...tables.keys()].sort()).toEqual([...SQLITE_REGISTRY_TABLES].sort())
      for (const sql of tables.values()) expect(sql).toContain('STRICT')
      const rows = readSchemaRows(rawRegistry)
      expect(rows).toEqual(SQLITE_REGISTRY_SCHEMA_ROWS)
      expect(rows.some(row => row.type === 'index' && row.name === 'by_root')).toBe(true)
    } finally {
      rawRegistry.close()
    }
    const rawIdentity = readRawDatabase(fixture.identityPath)
    try {
      expect(rawIdentity.prepare('PRAGMA application_id').get()?.['application_id']).toBe(SQLITE_IDENTITY_APPLICATION_ID)
      expect(rawIdentity.prepare('PRAGMA user_version').get()?.['user_version']).toBe(SQLITE_SCHEMA_VERSION)
      const tables = tableSqlMap(rawIdentity)
      expect([...tables.keys()].sort()).toEqual([...SQLITE_IDENTITY_TABLES].sort())
      expect(tables.has('binding')).toBe(true)
      expect(tables.has('high_water')).toBe(true)
      for (const sql of tables.values()) expect(sql).toContain('STRICT')
      expect(readSchemaRows(rawIdentity)).toEqual(SQLITE_IDENTITY_SCHEMA_ROWS)
    } finally {
      rawIdentity.close()
    }
  })

  it.skipIf(process.platform === 'win32')('rejects unsafe file permissions, symlinks, hardlinks and orphan sidecars before opening', async () => {
    const chmodFixture = makeFixture()
    await unwrap(await chmodFixture.open()).dispose()
    chmodSync(chmodFixture.registryPath, 0o644)
    expectFailure(await chmodFixture.open(), 'store-file-unsafe')
    chmodSync(chmodFixture.registryPath, 0o600)

    const symlinkFixture = makeFixture()
    await unwrap(await symlinkFixture.open()).dispose()
    renameSync(symlinkFixture.registryPath, join(symlinkFixture.root, 'real.sqlite'))
    symlinkSync(join(symlinkFixture.root, 'real.sqlite'), symlinkFixture.registryPath)
    expectFailure(await symlinkFixture.open(), 'store-file-unsafe')

    const hardlinkFixture = makeFixture()
    await unwrap(await hardlinkFixture.open()).dispose()
    linkSync(hardlinkFixture.registryPath, join(hardlinkFixture.root, 'hardlink.sqlite'))
    expectFailure(await hardlinkFixture.open(), 'store-file-unsafe')

    const walFixture = makeFixture()
    await unwrap(await walFixture.open()).dispose()
    writeFileSync(walFixture.registryPath + '-wal', Buffer.from('unsafe'), { mode: 0o600 })
    chmodSync(walFixture.registryPath + '-wal', 0o644)
    expectFailure(await walFixture.open(), 'store-file-unsafe')

    const orphanFixture = makeFixture()
    writeFileSync(orphanFixture.registryPath + '-wal', Buffer.from('orphan'), { mode: 0o600 })
    expectFailure(await orphanFixture.open(), 'store-file-unsafe')

    const identityFixture = makeFixture()
    await unwrap(await identityFixture.open()).dispose()
    chmodSync(identityFixture.identityPath, 0o640)
    expectFailure(await identityFixture.open(), 'store-file-unsafe')
  })

  it.each(['registryPath', 'identityPath'] as const)('checks extra schema objects with a similar reserved prefix in %s', async path => {
    const fixture = makeFixture()
    await unwrap(await fixture.open()).dispose()
    const db = new DatabaseSync(fixture[path])
    try { db.exec('CREATE TABLE sqliteXaudit(x INTEGER) STRICT') } finally { db.close() }
    expectFailure(await fixture.open(), 'store-incompatible')
  })

  it('rejects wrong application ids, higher user versions, tampered DDL and mismatched store ids as incompatible', async () => {
    const appIdFixture = makeFixture()
    await unwrap(await appIdFixture.open()).dispose()
    const rawAppId = new DatabaseSync(appIdFixture.registryPath)
    rawAppId.exec('PRAGMA application_id = 7')
    rawAppId.close()
    expectFailure(await appIdFixture.open(), 'store-incompatible')

    const versionFixture = makeFixture()
    await unwrap(await versionFixture.open()).dispose()
    const rawVersion = new DatabaseSync(versionFixture.registryPath)
    rawVersion.exec('PRAGMA user_version = 2')
    rawVersion.close()
    expectFailure(await versionFixture.open(), 'store-incompatible')

    const ddlFixture = makeFixture()
    await unwrap(await ddlFixture.open()).dispose()
    const rawDdl = new DatabaseSync(ddlFixture.registryPath)
    rawDdl.exec('CREATE TABLE unexpected_extension(x INTEGER) STRICT')
    rawDdl.close()
    expectFailure(await ddlFixture.open(), 'store-incompatible')

    const identityFixture = makeFixture()
    await unwrap(await identityFixture.open()).dispose()
    const rawIdentity = new DatabaseSync(identityFixture.identityPath)
    rawIdentity.exec('PRAGMA user_version = 2')
    rawIdentity.close()
    expectFailure(await identityFixture.open(), 'store-incompatible')

    const metaStoreFixture = makeFixture()
    await unwrap(await metaStoreFixture.open()).dispose()
    const rawMeta = new DatabaseSync(metaStoreFixture.registryPath)
    rawMeta.exec("UPDATE meta SET s = 'store-other'")
    rawMeta.close()
    expectFailure(await metaStoreFixture.open(), 'store-mismatch')
  })

  it('rejects an unknown higher user_version before switching journal mode or creating WAL sidecars', async () => {
    const fixture = makeFixture()
    await unwrap(await fixture.open()).dispose()
    const raw = new DatabaseSync(fixture.registryPath)
    raw.exec('PRAGMA user_version = 2')
    const mode = raw.prepare('PRAGMA journal_mode = DELETE').get()
    raw.close()
    expect(Object.values(mode ?? {})).toContain('delete')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(false)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(false)
    const before = readFileSync(fixture.registryPath)
    const failure = expectFailure(await fixture.open(), 'store-incompatible')
    expect(failure.message).toContain('user_version')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(false)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(false)
    expect(readFileSync(fixture.registryPath).equals(before)).toBe(true)
    const check = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(check.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('delete')
    } finally {
      check.close()
    }
  })

  it('rejects incompatible compatibility vectors and foreign platforms', async () => {
    for (const [column, value] of [['semantics', 7], ['protocol', 1], ['activation', 9]] as const) {
      const fixture = makeFixture()
      await unwrap(await fixture.open()).dispose()
      const raw = new DatabaseSync(fixture.registryPath)
      raw.prepare(`UPDATE meta SET ${column} = ?`).run(value)
      raw.close()
      const failure = expectFailure(await fixture.open(), 'store-incompatible')
      expect(failure.message).toContain(column)
    }

    const foreign = process.platform === 'win32' ? 'linux' : 'win32'
    expectFailure(await makeFixture().open({ platform: foreign }), 'capability-missing')
  })

  it.skipIf(process.platform === 'win32')('refuses loose modes and symlinked database directories', async () => {
    const dirFixture = makeFixture()
    await unwrap(await dirFixture.open()).dispose()
    chmodSync(dirFixture.directory, 0o755)
    expectFailure(await dirFixture.open(), 'store-dir-unsafe')

    const symlinkDirFixture = makeFixture()
    const realDirectory = mkdtempSync(join(symlinkDirFixture.root, 'real-dir-'))
    const linkedDirectory = join(symlinkDirFixture.root, 'linked-dir')
    symlinkSync(realDirectory, linkedDirectory)
    expectFailure(await symlinkDirFixture.open({ directory: linkedDirectory }), 'store-dir-unsafe')
    chmodSync(symlinkDirFixture.root, 0o700)
  })

  it('fails closed when the identity index is missing or a bound registry database is missing', async () => {
    const missingIdentity = makeFixture()
    await unwrap(await missingIdentity.open()).dispose()
    unlinkSync(missingIdentity.identityPath)
    expectFailure(await missingIdentity.open(), 'identity-missing')

    const missingRegistry = makeFixture()
    const { store } = await openRecovered(missingRegistry)
    unwrap(store.identity.bind(makeIdentityBinding({ store: missingRegistry.storeId })))
    unwrap(store.identity.advanceHighWater({
      store: missingRegistry.storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: asHash(sha256Hex('receipt')),
    }))
    await store.dispose()
    unlinkSync(missingRegistry.registryPath)
    expectFailure(await missingRegistry.open(), 'store-missing')

    const highWaterOnly = makeFixture()
    const highWaterStore = unwrap(await highWaterOnly.open())
    unwrap(highWaterStore.identity.advanceHighWater({
      store: highWaterOnly.storeId,
      gen: asU64('0'),
      rev: asU64('1'),
      receiptDigest: asHash(sha256Hex('receipt')),
    }))
    await highWaterStore.dispose()
    unlinkSync(highWaterOnly.registryPath)
    expectFailure(await highWaterOnly.open(), 'store-missing')
  })

  it('reopens a manually quarantined store as quarantined and refuses recovery and writes', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const proof = fixture.registerProof(makePlanExecution(plan))
    unwrap(fixture.commit(store, lease, gen, { plan, proof, request: asId('request-q') }))
    expect(statSync(fixture.registryPath + '-wal').size).toBeGreaterThan(0)
    await store.quarantine('test quarantine')
    expect(store.quarantined).toBe(true)
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(true)
    expect(statSync(fixture.registryPath + '-wal').size).toBeGreaterThan(0)
    expectFailure(store.info(lease), 'store-quarantined')

    const reopened = unwrap(await fixture.open())
    const nextLease = fixture.createLease()
    expectFailure(await reopened.recover(nextLease, fixture.budget()), 'store-quarantined')
    expect(unwrap(reopened.info(nextLease)).phase).toBe('quarantine')
    expectFailure(reopened.read(makeKey(fixture.storeId), nextLease), 'store-quarantined')
    const replayProof = fixture.registerProof(makePlanExecution(plan))
    expectFailure(reopened.commit(nextLease, gen, asId('request-x'), plan, replayProof), 'store-quarantined')
    await reopened.dispose()
  })
})

describe('strict codecs', () => {
  it('round-trips physical anchors and rejects extra fields, unknown providers, short digests, bad enums and non-canonical bytes', () => {
    const anchor = makePhysicalAnchor({ canonical: '/workspace/extra' })
    const bytes = unwrap(encodePhysicalAnchor(anchor))
    expect(unwrap(decodePhysicalAnchor(bytes))).toEqual(anchor)
    const envelope = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
    expect(envelope['v']).toBe(PHYSICAL_ANCHOR_CODEC_VERSION)
    expect(Object.keys(envelope).sort()).toEqual([
      'canonical', 'format', 'method', 'object', 'platform', 'proofKind', 'reuse', 'v', 'version', 'volume',
    ])

    expectFailure(decodePhysicalAnchor(canonicalBytes({ ...envelope, extra: true })), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(canonicalBytes({ ...envelope, platform: 'solaris' })), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(canonicalBytes({ ...envelope, volume: 'ab'.repeat(16) })), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(canonicalBytes({ ...envelope, proofKind: '' })), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(canonicalBytes({ ...envelope, v: 2 })), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(new TextEncoder().encode(JSON.stringify(envelope, null, 2))), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(new Uint8Array([0xff, 0xfe, 0xfd])), 'store-corrupt')
    expectFailure(decodePhysicalAnchor('not a blob'), 'store-corrupt')

    expectFailure(encodePhysicalAnchor({ ...anchor, platform: 'solaris' as string as Platform }), 'store-invariant')
    expectFailure(encodePhysicalAnchor({ ...anchor, volume: 'ab'.repeat(16) as string as PhysicalAnchor['volume'] }), 'store-invariant')
    const missing: Partial<PhysicalAnchor> = { ...anchor }
    delete missing.reuse
    expectFailure(encodePhysicalAnchor(missing as PhysicalAnchor), 'store-invariant')
    expectFailure(encodePhysicalAnchor({ ...anchor, extra: 1 }), 'store-invariant')
  })

  it('round-trips remote actions and admission domains and rejects malformed variants', () => {
    const actionsBytes = unwrap(encodeRemoteActions(['read', 'exec']))
    expect(unwrap(decodeRemoteActions(actionsBytes))).toEqual(['read', 'exec'])
    expect(JSON.parse(new TextDecoder().decode(actionsBytes))).toEqual({
      v: REMOTE_ACTIONS_CODEC_VERSION,
      actions: ['read', 'exec'],
    })
    expectFailure(encodeRemoteActions([]), 'store-invariant')
    expectFailure(encodeRemoteActions(['read', 'read']), 'store-invariant')
    expectFailure(encodeRemoteActions(['delete' as string as RemoteAction]), 'store-invariant')
    expectFailure(decodeRemoteActions(canonicalBytes({ v: 2, actions: ['read'] })), 'store-corrupt')
    expectFailure(decodeRemoteActions(canonicalBytes({ v: 1, actions: [] })), 'store-corrupt')
    expectFailure(decodeRemoteActions(canonicalBytes({ v: 1, actions: ['read', 'read'] })), 'store-corrupt')
    expectFailure(decodeRemoteActions(canonicalBytes({ v: 1, actions: ['delete'] })), 'store-corrupt')
    expectFailure(decodeRemoteActions(canonicalBytes({ v: 1, actions: ['read'], extra: 1 })), 'store-corrupt')
    expectFailure(decodeRemoteActions(new TextEncoder().encode('{ "v": 1, "actions": ["read"] }')), 'store-corrupt')

    const domain = makeDomain()
    const domainsBytes = unwrap(encodeAdmissionDomains([domain]))
    expect(unwrap(decodeAdmissionDomains(domainsBytes))).toEqual([domain])
    expect(JSON.parse(new TextDecoder().decode(domainsBytes))).toEqual({
      v: ADMISSION_DOMAINS_CODEC_VERSION,
      domains: [domain],
    })
    const secondDomain = makeDomain({
      key: { store: asStoreId('store-fixture-1'), primarySpelling: '/workspace/other' },
      routes: [{ id: asId('route-2'), class: 'local' }],
    })
    expect(unwrap(decodeAdmissionDomains(unwrap(encodeAdmissionDomains([domain, secondDomain]))))).toHaveLength(2)
    expectFailure(encodeAdmissionDomains([domain, domain]), 'store-invariant')
    expectFailure(encodeAdmissionDomains([makeDomain({ routes: [{ id: asId('route-1'), class: 'ordered' }, { id: asId('route-1'), class: 'local' }] })]), 'store-invariant')
    expectFailure(encodeAdmissionDomains([makeDomain({ routes: [] })]), 'store-invariant')
    expectFailure(encodeAdmissionDomains([makeDomain({ use: 'read' as string as AdmissionDomain['use'] })]), 'store-invariant')
    expectFailure(encodeAdmissionDomains([makeDomain({ routes: [{ id: asId('route-1'), class: 'random' as string as 'ordered' }] })]), 'store-invariant')
    expectFailure(encodeAdmissionDomains([makeDomain({ version: '18446744073709551615' as string as U64 })]), 'store-invariant')
    expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 2, domains: [] })), 'store-corrupt')
    expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 1, domains: [{ ...domain, extra: true }] })), 'store-corrupt')
    expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 1, domains: [{ ...domain, version: '01' }] })), 'store-corrupt')
    expectFailure(decodeAdmissionDomains(new TextEncoder().encode(JSON.stringify({ v: 1, domains: [domain] }, null, 2))), 'store-corrupt')
  })

  it('rejects corrupt SQLite storage classes, invalid UTF-8 and incomplete envelopes', () => {
    for (const value of ['text', new Uint8Array(), Uint8Array.of(255), Uint8Array.of(0)]) {
      expectFailure(decodePlanCanonical(value), 'store-corrupt')
      expectFailure(decodeLosslessText(value), 'store-corrupt')
      expectFailure(decodeSummary(value), 'store-corrupt')
      expectFailure(decodePhysicalAnchor(value), 'store-corrupt')
    }
    expectFailure(decodeDigest('ab'.repeat(32)), 'store-corrupt')
    expectFailure(decodeU64('1'), 'store-corrupt')
    expectFailure(decodeSummary(canonicalBytes([''])), 'store-corrupt')
    expectFailure(decodePhysicalAnchor(canonicalBytes([])), 'store-corrupt')
    const anchor = makePhysicalAnchor({ canonical: '/workspace/extra' })
    for (const key of ['format', 'method', 'version', 'canonical']) {
      expectFailure(encodePhysicalAnchor({ ...anchor, [key]: '' }), 'store-invariant')
    }
  })

  it('rejects invalid nested admission keys and routes before publishing any domain', () => {
    const domain = makeDomain()
    const invalid = [
      { key: {} }, { key: { ...domain.key, store: '' } }, { key: { ...domain.key, primarySpelling: '' } },
      { scope: 'broken' }, { routes: [{}] }, { routes: [{ id: '', class: 'local' }] },
    ]
    for (const patch of invalid) {
      expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 1, domains: [{ ...domain, ...patch }] })), 'store-corrupt')
    }
    expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 1 })), 'store-corrupt')
    expectFailure(decodeAdmissionDomains(canonicalBytes({ v: 1, domains: Array(65).fill(domain) })), 'store-corrupt')
  })

  it('validates plan documents, receipt summaries, digests, lossless text and SQLite-range u64 values', () => {
    const planText = '{"a":1,"b":[true,null]}'
    expect(unwrap(decodePlanCanonical(unwrap(encodePlanCanonical(planText))))).toBe(planText)
    expectFailure(encodePlanCanonical('not json'), 'store-invariant')
    expectFailure(encodePlanCanonical('[]'), 'store-invariant')
    expectFailure(encodePlanCanonical('{"pad":"' + 'x'.repeat(PLAN_CANONICAL_MAX_BYTES) + '"}'), 'store-invariant')
    expectFailure(decodePlanCanonical(new TextEncoder().encode('[]')), 'store-corrupt')
    expectFailure(decodePlanCanonical(new TextEncoder().encode('{bad')), 'store-corrupt')

    const summary = unwrap(encodeSummary(['first', 'second']))
    expect(unwrap(decodeSummary(summary))).toEqual({ text: '["first","second"]', lines: ['first', 'second'] })
    expectFailure(encodeSummary([]), 'store-invariant')
    expectFailure(encodeSummary(['ok', '']), 'store-invariant')
    expectFailure(encodeSummary(Array.from({ length: 257 }, (_, index) => `line-${index}`)), 'store-invariant')
    expectFailure(decodeSummary(new TextEncoder().encode('["a", "b"]')), 'store-corrupt')
    expectFailure(decodeSummary(new TextEncoder().encode('{}')), 'store-corrupt')

    const digest = sha256Hex('payload')
    const digestBytes = unwrap(encodeDigest(digest))
    expect(digestBytes.byteLength).toBe(32)
    expect(unwrap(decodeDigest(digestBytes))).toBe(digest)
    expectFailure(decodeDigest(new Uint8Array(31)), 'store-corrupt')
    expectFailure(encodeDigest('AB'.repeat(32) as string as typeof digest), 'store-invariant')

    expect(unwrap(encodeU64(asU64('9223372036854775807')))).toBe(9223372036854775807n)
    expectFailure(encodeU64('9223372036854775808' as string as U64), 'store-invariant')
    expectFailure(encodeU64('01' as string as U64), 'store-invariant')
    expect(unwrap(decodeU64(0n))).toBe('0')
    expectFailure(decodeU64(-1n), 'store-corrupt')
    expectFailure(decodeU64(9223372036854775808n), 'store-corrupt')
    expect(isSqliteU64('9200000000000000000')).toBe(true)
    expect(isSqliteU64('18446744073709551615')).toBe(false)

    expect(unwrap(encodeLosslessText('/workspace/extra')).byteLength).toBeGreaterThan(0)
    expectFailure(encodeLosslessText('bad\uD800'), 'store-invariant')
    expectFailure(encodeLosslessText('bad\0text'), 'store-invariant')
    expectFailure(encodeLosslessText(''), 'store-invariant')
    expectFailure(decodeLosslessText(new Uint8Array([0xff, 0xfe])), 'store-corrupt')
    expect(SQLITE_EMPTY_RECEIPT_DIGEST).toBe(sha256Hex(''))
  })
})

describe('commit, consumption, receipts and fencing', () => {
  it('commits a plan atomically across commits, consumption, receipt and rev CAS', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const actor = asId('00000000-0000-4000-8000-0000000000a1')
    const request = asId('00000000-0000-4000-8000-0000000000b1')
    const nonce = asId('00000000-0000-4000-8000-0000000000c1')
    const capabilityDigest = asHash(sha256Hex('capability'))
    const planCanonical = canonicalJson({ v: 1, plan, payload: { request }, effects: { grants: [] } })
    let executions = 0
    const execution = makePlanExecution(plan, {
      actor,
      kind: 'add',
      planCanonical,
      consumption: { nonce, capabilityDigest },
      summary: ['granted extra'],
      apply: tx => {
        executions += 1
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
      },
    })
    const proof = fixture.registerProof(execution)
    const receipt = unwrap(store.commit(lease, gen, request, plan, proof))
    expect(receipt).toEqual({ request, id: execution.receiptId, rev: asU64('1'), digest: plan.digest })
    expect(executions).toBe(1)

    const meta = unwrap(store.info(lease))
    expect(meta.rev).toBe('1')
    expect(meta.gen).toBe('1')
    expect(meta.phase).toBe('live')
    const snapshot = unwrap(store.snapshot(lease))
    expect(snapshot.aggregates).toHaveLength(1)
    expect(snapshot.workspaces).toEqual([{ key, legacyChecked: true }])
    expect(snapshot.remoteGrants).toEqual([])
    expect(snapshot.hostRuns).toEqual([])
    expect(snapshot.aggregates[0]?.aggregate.grant.incarnation).toBeDefined()
    expect(snapshot.aggregates[0]?.aggregate.grant.grantEpoch).toBe('1')
    expect(snapshot.aggregates[0]?.aggregate.grant.availabilityEpoch).toBe('1')

    const record = unwrap(store.receiptRecord(lease, actor, request))
    expect(record).toEqual({
      request,
      id: execution.receiptId,
      rev: asU64('1'),
      digest: plan.digest,
      resultDigest: plan.digest,
      summary: canonicalJson(['granted extra']),
    })
    expect(JSON.parse(record?.summary ?? 'null')).toEqual(['granted extra'])
    expect(JSON.stringify(record)).not.toContain(nonce)

    const commitRecord = unwrap(store.commitRecord(lease, request))
    expect(commitRecord).toEqual({
      rev: asU64('1'),
      gen: asU64('1'),
      request,
      actor,
      planCanonical,
      kind: 'add',
      scopeDigest: execution.scopeDigest,
    })
    expect(unwrap(store.commitsForGen(lease))).toEqual([commitRecord])
    expect(unwrap(store.commitsForGen(lease, gen))).toEqual([commitRecord])
    expect(unwrap(store.commitsForGen(lease, asU64('0')))).toEqual([])

    await store.dispose()
    const raw = readRawDatabase(fixture.registryPath)
    try {
      const commits = raw.prepare('SELECT rev, gen, request, actor, plan, kind, scope_digest FROM commits').all()
      expect(commits).toHaveLength(1)
      const commitRow = commits[0]!
      expect(new TextDecoder().decode(commitRow['plan'] as Uint8Array)).toBe(planCanonical)
      expect(hexOf(commitRow['scope_digest'] as Uint8Array)).toBe(execution.scopeDigest)
      const consumption = raw.prepare('SELECT nonce, request, capability_digest FROM consumption').all()
      expect(consumption).toHaveLength(1)
      expect(new TextDecoder().decode(consumption[0]!['nonce'] as Uint8Array)).toBe(nonce)
      expect(hexOf(consumption[0]!['capability_digest'] as Uint8Array)).toBe(capabilityDigest)
      const receipts = raw.prepare('SELECT id, request, rev, result_digest, summary FROM receipt').all()
      expect(receipts).toHaveLength(1)
      expect(Object.keys(receipts[0]!).sort()).toEqual(['id', 'request', 'result_digest', 'rev', 'summary'])
      expect(hexOf(receipts[0]!['result_digest'] as Uint8Array)).toBe(plan.digest)
      expect(new TextDecoder().decode(receipts[0]!['summary'] as Uint8Array)).toBe(canonicalJson(['granted extra']))
      expect(raw.prepare('SELECT rev FROM meta WHERE singleton = 1').get()?.['rev']).toBe(1)
    } finally {
      raw.close()
    }
  })

  it('replays a committed request idempotently and rejects conflicting reuse or consumed nonces', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const actor = asId('00000000-0000-4000-8000-0000000000a1')
    const request = asId('00000000-0000-4000-8000-0000000000b2')
    const nonce = asId('00000000-0000-4000-8000-0000000000c2')
    const capabilityDigest = asHash(sha256Hex('capability-2'))
    const planCanonical = canonicalJson({ v: 1, plan, payload: { request }, effects: { grants: [] } })
    let executions = 0
    const execution = makePlanExecution(plan, {
      actor,
      kind: 'add',
      planCanonical,
      consumption: { nonce, capabilityDigest },
      apply: tx => {
        executions += 1
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
      },
    })
    const proof = fixture.registerProof(execution)
    const first = unwrap(store.commit(lease, gen, request, plan, proof))
    const replay = unwrap(store.commit(lease, gen, request, plan, proof))
    expect(replay).toEqual(first)
    expect(executions).toBe(1)
    expect(unwrap(store.commitsForGen(lease))).toHaveLength(1)
    expect(unwrap(store.info(lease)).rev).toBe('1')

    const conflictingExecution = makePlanExecution(plan, {
      actor,
      kind: 'add',
      planCanonical: canonicalJson({ v: 1, plan, payload: { request }, effects: { grants: ['other'] } }),
      consumption: { nonce: asId('00000000-0000-4000-8000-0000000000d2'), capabilityDigest },
    })
    const conflictingProof = fixture.registerProof(conflictingExecution)
    expectFailure(store.commit(lease, gen, request, plan, conflictingProof), 'request-conflict')

    const otherActorExecution = makePlanExecution(plan, {
      actor: asId('00000000-0000-4000-8000-0000000000a2'),
      kind: 'add',
      planCanonical,
      consumption: { nonce: asId('00000000-0000-4000-8000-0000000000d3'), capabilityDigest },
    })
    expectFailure(store.commit(lease, gen, request, plan, fixture.registerProof(otherActorExecution)), 'request-conflict')

    const differentKindExecution = makePlanExecution(plan, { actor, kind: 'access', planCanonical })
    expectFailure(store.commit(lease, gen, request, plan, fixture.registerProof(differentKindExecution)), 'request-conflict')

    const reuseExecution = makePlanExecution(plan, {
      actor,
      kind: 'add',
      planCanonical: canonicalJson({ v: 1, plan, payload: { request: 'other' } }),
      consumption: { nonce, capabilityDigest },
      apply: () => {
        executions += 1
      },
    })
    expectFailure(store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000b3'), plan, fixture.registerProof(reuseExecution)), 'capability-used')
    expect(executions).toBe(1)
    expect(unwrap(store.commitsForGen(lease))).toHaveLength(1)
    expect(unwrap(store.info(lease)).rev).toBe('1')
  })

  it('rejects stale generations, old lease terms, released leases and store mismatches without writing', async () => {
    const fixture = makeFixture()
    const store = unwrap(await fixture.open())
    const leaseA = fixture.createLease()
    expect(unwrap(await store.recover(leaseA, fixture.budget()))).toEqual({ gen: asU64('1'), rev: asU64('0') })
    const plan = makePlan({ version: defaultStamp() })
    const request = asId('00000000-0000-4000-8000-0000000000b4')
    const proof = fixture.registerProof(makePlanExecution(plan))
    expectFailure(store.commit(leaseA, asU64('0'), request, plan, proof), 'authority-changed')
    expectFailure(store.commit(leaseA, asU64('2'), request, plan, proof), 'authority-changed')
    const foreignTerm = fixture.createLease({
      ownerInstance: asId(nextUuid()),
      leaseNonce: asHash(sha256Hex('foreign-term-nonce')),
    })
    expectFailure(store.commit(foreignTerm, asU64('1'), request, plan, fixture.registerProof(makePlanExecution(plan))), 'authority-changed')
    const wrongStore = fixture.createLease({ store: asStoreId('store-other') })
    expectFailure(store.commit(wrongStore, asU64('1'), request, plan, proof), 'store-mismatch')
    expectFailure(await store.recover(wrongStore, fixture.budget()), 'store-mismatch')
    const releasedLease = fixture.createLease({ released: true })
    expectFailure(await store.recover(releasedLease, fixture.budget()), 'lease-lost')

    const leaseB = fixture.createLease()
    expect(unwrap(await store.recover(leaseB, fixture.budget()))).toEqual({ gen: asU64('2'), rev: asU64('0') })
    const capturedProof = fixture.registerProof(makePlanExecution(plan))
    expectFailure(store.commit(leaseA, asU64('2'), request, plan, capturedProof), 'authority-changed')
    expectFailure(store.commit(leaseA, asU64('1'), request, plan, capturedProof), 'authority-changed')
    expectFailure(store.read(makeKey(fixture.storeId), leaseA), 'authority-changed')
    expectFailure(store.snapshot(leaseA), 'authority-changed')
    expect(unwrap(store.info(leaseA)).gen).toBe('2')
    const committed = unwrap(store.commit(leaseB, asU64('2'), request, plan, capturedProof))
    expect(committed.rev).toBe('1')

    const fieldlessLease = fixture.createLease({ ownerInstance: null, leaseNonce: null })
    expect(unwrap(await store.recover(fieldlessLease, fixture.budget())).gen).toBe('3')
    const fieldlessPlan = makePlan({ version: defaultStamp({ gen: '3' }) })
    const fieldlessReceipt = unwrap(store.commit(fieldlessLease, asU64('3'), asId('00000000-0000-4000-8000-0000000000b5'), fieldlessPlan, fixture.registerProof(makePlanExecution(fieldlessPlan))))
    expect(fieldlessReceipt.rev).toBe('2')
    const otherFieldless = fixture.createLease({ ownerInstance: null, leaseNonce: null })
    expectFailure(store.commit(otherFieldless, asU64('3'), asId('00000000-0000-4000-8000-0000000000b6'), fieldlessPlan, fixture.registerProof(makePlanExecution(fieldlessPlan))), 'lease-invalid')

    const lostLease = fixture.createLease()
    expect(unwrap(await store.recover(lostLease, fixture.budget())).gen).toBe('4')
    lostLease.lose()
    expectFailure(store.commit(lostLease, asU64('4'), asId('00000000-0000-4000-8000-0000000000b7'), fieldlessPlan, fixture.registerProof(makePlanExecution(fieldlessPlan))), 'lease-lost')
    expectFailure(await store.recover(lostLease, fixture.budget()), 'lease-lost')
    await store.dispose()
  })

  it('rolls back business writes, consumption and receipt when execution fails or invariants break', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const nonce = asId('00000000-0000-4000-8000-0000000000c4')
    const capabilityDigest = asHash(sha256Hex('capability-4'))

    const deniedExecution = makePlanExecution(plan, {
      kind: 'add',
      consumption: { nonce, capabilityDigest },
      apply: tx => {
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
        return { ok: false, error: { code: 'protected-path', message: 'denied by authority' } }
      },
    })
    expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e1'), plan, fixture.registerProof(deniedExecution)),
      'protected-path',
    )
    expect(unwrap(store.snapshot(lease)).aggregates).toEqual([])
    expect(unwrap(store.info(lease)).rev).toBe('0')
    expect(unwrap(store.commitsForGen(lease))).toEqual([])

    const duplicateAliasExecution = makePlanExecution(plan, {
      kind: 'add',
      apply: tx => {
        seedAggregate(tx, key, { canonical: '/workspace/a-extra', alias: 'dup', position: 0 })
        seedAggregate(tx, key, { canonical: '/workspace/b-extra', alias: 'dup', position: 1 })
      },
    })
    const aliasFailure = expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e2'), plan, fixture.registerProof(duplicateAliasExecution)),
      'store-invariant',
    )
    expect(aliasFailure.message).toContain('alias')
    expect(unwrap(store.snapshot(lease)).aggregates).toEqual([])
    expect(unwrap(store.info(lease)).rev).toBe('0')

    const missingGrantExecution = makePlanExecution(plan, {
      kind: 'add',
      apply: tx => {
        const rootRecord = makeRootRecord({ canonical: '/workspace/extra' })
        tx.ensureWorkspace(key)
        tx.putRoot(rootRecord)
        tx.putMembership(makeMembership(key, nextUuid(), rootRecord.root.ref, { canonical: '/workspace/extra' }))
      },
    })
    expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e3'), plan, fixture.registerProof(missingGrantExecution)),
      'store-invariant',
    )
    expect(unwrap(store.snapshot(lease)).aggregates).toEqual([])

    const mismatchedGrantExecution = makePlanExecution(plan, {
      kind: 'add',
      apply: tx => {
        const rootRecord = makeRootRecord({ canonical: '/workspace/extra' })
        const memberId = nextUuid()
        tx.ensureWorkspace(key)
        tx.putRoot(rootRecord)
        tx.putMembership(makeMembership(key, memberId, rootRecord.root.ref, { canonical: '/workspace/extra' }))
        const grant = makeGrant(key, { memberId, rootRef: rootRecord.root.ref, root: rootRecord })
        const verified = grant.anchor.kind === 'verified' ? grant.anchor : undefined
        tx.putGrant({
          ...grant,
          canonical: '/workspace/other',
          anchor: {
            kind: 'verified',
            canonical: '/workspace/other',
            volume: verified?.volume ?? asHash(sha256Hex('volume')),
            object: verified?.object ?? asHash(sha256Hex('object')),
            reuse: verified?.reuse ?? asHash(sha256Hex('reuse')),
          },
        })
      },
    })
    const mismatchFailure = expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e4'), plan, fixture.registerProof(mismatchedGrantExecution)),
      'store-invariant',
    )
    expect(mismatchFailure.message).toContain('physical anchor')
    expect(unwrap(store.snapshot(lease)).aggregates).toEqual([])

    const throwingExecution = makePlanExecution(plan, {
      apply: () => {
        throw new Error('authority callback crashed')
      },
    })
    expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e5'), plan, fixture.registerProof(throwingExecution)),
      'store-failed',
    )
    expect(unwrap(store.info(lease)).rev).toBe('0')

    const retryExecution = makePlanExecution(plan, {
      kind: 'add',
      consumption: { nonce, capabilityDigest },
      apply: tx => {
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
      },
    })
    const retried = unwrap(store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e6'), plan, fixture.registerProof(retryExecution)))
    expect(retried.rev).toBe('1')
    expect(unwrap(store.snapshot(lease)).aggregates).toHaveLength(1)
    const consumed = makePlanExecution(plan, {
      kind: 'add',
      consumption: { nonce, capabilityDigest },
    })
    expectFailure(
      store.commit(lease, gen, asId('00000000-0000-4000-8000-0000000000e7'), plan, fixture.registerProof(consumed)),
      'capability-used',
    )
    expect(unwrap(store.info(lease)).rev).toBe('1')
  })

  it('validates resolved proofs, plan identity and effect summaries before writing', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const request = asId('00000000-0000-4000-8000-0000000000b8')
    expectFailure(store.commit(lease, gen, request, plan, asOpaque('unknown-proof')), 'capability-invalid')

    const otherPlan = makePlan({ version: defaultStamp({ gen }), summary: ['different'] })
    const execution = makePlanExecution(plan)
    expectFailure(
      store.commit(lease, gen, request, otherPlan, fixture.registerProof(execution)),
      'plan-mismatch',
    )
    expectFailure(
      store.commit(lease, gen, request, { ...plan, id: asId(nextUuid()) }, fixture.registerProof(makePlanExecution(plan))),
      'plan-mismatch',
    )
    expectFailure(
      store.commit(lease, gen, request, { ...plan, digest: asHash(sha256Hex('other')) }, fixture.registerProof(makePlanExecution(plan))),
      'plan-mismatch',
    )

    for (const planCanonical of ['not json', '[]', '{"pad":"' + 'x'.repeat(PLAN_CANONICAL_MAX_BYTES) + '"}']) {
      expectFailure(
        store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan, { planCanonical }))),
        'capability-invalid',
      )
    }
    expectFailure(
      store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan, { actor: asId('') }))),
      'capability-invalid',
    )
    expectFailure(
      store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan, {
        consumption: { nonce: asId(''), capabilityDigest: asHash(sha256Hex('cap')) },
      }))),
      'capability-invalid',
    )
    expectFailure(
      store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan, {
        consumption: { nonce: asId('nonce-1'), capabilityDigest: asHash('bad') },
      }))),
      'capability-invalid',
    )
    expectFailure(
      store.commit(lease, gen, request, { ...plan, digest: asHash('bad') }, fixture.registerProof(makePlanExecution(plan))),
      'capability-invalid',
    )
    expectFailure(store.commit(lease, gen, asId(''), plan, fixture.registerProof(makePlanExecution(plan))), 'capability-invalid')
    expectFailure(store.commit(lease, asId('01'), request, plan, fixture.registerProof(makePlanExecution(plan))), 'authority-changed')

    for (const summary of [[], ['ok', ''], ['ok', '']]) {
      expectFailure(
        store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan, { summary }))),
        'store-invariant',
      )
    }
    expect(unwrap(store.snapshot(lease)).aggregates).toEqual([])
    expect(unwrap(store.info(lease)).rev).toBe('0')
    expect(unwrap(store.commitsForGen(lease))).toEqual([])
  })

  it('reads receipts with actor binding and returns the original digest and summary', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const actor = asId('00000000-0000-4000-8000-0000000000a9')
    const otherActor = asId('00000000-0000-4000-8000-0000000000aa')
    const request = asId('00000000-0000-4000-8000-0000000000b9')
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const execution = makePlanExecution(plan, { actor, kind: 'access', summary: ['access updated'] })
    const receipt = unwrap(store.commit(lease, gen, request, plan, fixture.registerProof(execution)))
    expect(unwrap(store.receipt(lease, actor, request))).toEqual(receipt)
    expectFailure(store.receipt(lease, otherActor, request), 'request-conflict')
    expectFailure(store.receiptRecord(lease, otherActor, request), 'request-conflict')
    expect(unwrap(store.receipt(lease, actor, asId('unknown-request')))).toBeNull()
    expect(unwrap(store.receiptRecord(lease, actor, asId('unknown-request')))).toBeNull()
    expect(unwrap(store.receipt(lease, otherActor, asId('unknown-request')))).toBeNull()
    expect(unwrap(store.commitRecord(lease, asId('unknown-request')))).toBeNull()
    expectFailure(store.receipt(lease, actor, asId('')), 'capability-invalid')
    const record = unwrap(store.receiptRecord(lease, actor, request))
    expect(record?.digest).toBe(plan.digest)
    expect(record?.resultDigest).toBe(plan.digest)
    expect(JSON.parse(record?.summary ?? 'null')).toEqual(['access updated'])
    await store.dispose()
  })

  it('runs mutate and recordMigration without advancing rev and enforces phase and binding-epoch rules', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    const run = hostRunRecord()
    const seeded = unwrap(await store.mutate(lease, gen, tx => {
      seedAggregate(tx, key, { canonical: '/workspace/extra' })
      tx.putHostRun(run)
      tx.setBindingEpoch(asU64('1'))
      tx.setLegacyChecked(key, false)
      return { ok: true, value: tx.meta.rev }
    }, fixture.budget()))
    expect(seeded).toBe('0')
    const afterSeed = unwrap(store.snapshot(lease))
    expect(afterSeed.meta.rev).toBe('0')
    expect(afterSeed.meta.bindingEpoch).toBe('1')
    expect(afterSeed.workspaces).toEqual([{ key, legacyChecked: false }])
    expect(afterSeed.hostRuns).toEqual([run])

    expectFailure(await store.mutate(lease, gen, tx => {
      tx.setBindingEpoch(asU64('0'))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expect(unwrap(store.info(lease)).bindingEpoch).toBe('1')

    expectFailure(await store.mutate(lease, gen, tx => {
      tx.setPhase('quarantine')
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.setPhase('retired')
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expect(unwrap(store.info(lease)).phase).toBe('live')

    const pendingMigration = {
      op: asId('migration-op-1'),
      sourceDigest: asHash(sha256Hex('legacy-source')),
      sourceRev: null,
      stage: 'pending' as const,
      cursor: 'cursor-0',
      evidenceDigest: null,
    }
    const recordedPending = unwrap(await store.recordMigration(lease, gen, pendingMigration, fixture.budget()))
    expect(recordedPending).toEqual(pendingMigration)
    expect(unwrap(store.info(lease)).rev).toBe('0')
    const sealedMigration = { ...pendingMigration, stage: 'sealed' as const, cursor: null, evidenceDigest: asHash(sha256Hex('evidence')) }
    expect(unwrap(await store.recordMigration(lease, gen, sealedMigration, fixture.budget()))).toEqual(sealedMigration)
    const observed = unwrap(await store.mutate(lease, gen, tx => {
      const migration = tx.readMigration(sealedMigration.op)
      const host = tx.readHostRun(run.run)
      return { ok: true, value: { migration, host } }
    }, fixture.budget()))
    expect(observed.migration).toEqual(sealedMigration)
    expect(observed.host).toEqual(run)

    const retiredRun: HostRunRecord = {
      ...run,
      phase: 'retired',
      retirementProof: asHash(sha256Hex('retirement-proof')),
    }
    unwrap(await store.mutate(lease, gen, tx => {
      tx.putHostRun(retiredRun)
      tx.setPhase('retired')
      return { ok: true, value: undefined }
    }, fixture.budget()))
    expect(unwrap(store.info(lease)).phase).toBe('retired')
    expectFailure(await store.recover(fixture.createLease(), fixture.budget()), 'store-retired')
    expectFailure(store.read(key, lease), 'store-retired')
    expectFailure(store.snapshot(lease), 'store-retired')
    const retiredPlan = makePlan()
    expectFailure(store.commit(lease, gen, asId('request-retired'), retiredPlan, fixture.registerProof(makePlanExecution(retiredPlan))), 'store-retired')
    expectFailure(await store.mutate(lease, gen, tx => ({ ok: true, value: tx.meta.phase }), fixture.budget()), 'store-retired')
    expectFailure(await store.recordMigration(lease, gen, sealedMigration, fixture.budget()), 'store-retired')
    expect(unwrap(store.info(lease)).phase).toBe('retired')
    await store.dispose()
  })
})

describe('invariants, rows and fail-closed reads', () => {
  it.each([
    "root SET proof_kind=''", "root SET proof_kind='legacy'", 'root SET physical=NULL',
    "member SET alias=''", "member SET alias_id=''", "member SET added_at=''", 'member SET position=-1',
    "member SET spelling=x'ff'", 'member SET skills=2', "access_grant SET access='invalid'",
    "access_grant SET canonical=x'2f'", "host_run SET domains=x'ff'", "host_run SET phase='invalid'",
    'host_run SET version=0', "host_run SET phase='admitted'", "host_run SET phase='retired'",
    "remote_grant SET actions=x'ff'", "remote_grant SET state='invalid'", "remote_grant SET digest=x'00'",
    "remote_grant SET target=x'ff'", "remote_grant SET rid=''", "remote_grant SET env=''",
  ])('quarantines damaged authorization rows during recovery (%s)', async assignment => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    unwrap(await store.mutate(lease, gen, tx => {
      seedAggregate(tx, key, { canonical: '/workspace/extra' })
      tx.putHostRun(hostRunRecord())
      tx.putRemoteGrant(remoteGrantRecord({ key }))
      return { ok: true, value: null }
    }, fixture.budget()))
    const raw = new DatabaseSync(fixture.registryPath)
    try {
      raw.exec('PRAGMA ignore_check_constraints=ON; UPDATE ' + assignment)
    } finally { raw.close() }
    expectFailure(await store.recover(fixture.createLease(), fixture.budget()), 'store-corrupt')
    expect(store.quarantined).toBe(true)
    expectFailure(store.snapshot(lease), 'store-quarantined')
  })

  it('enforces host_run, remote_grant and membership invariants before commit', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)

    const invalidRuns: HostRunRecord[] = [
      hostRunRecord({ phase: 'admitted', bindingDigest: null }),
      hostRunRecord({ phase: 'held', retirementProof: asHash(sha256Hex('proof')) }),
      hostRunRecord({ phase: 'retired', retirementProof: null }),
      hostRunRecord({ version: asU64('0') }),
      hostRunRecord({ domains: [makeDomain({ key: { store: asStoreId('store-other'), primarySpelling: '/workspace/primary' } })] }),
    ]
    for (const record of invalidRuns) {
      expectFailure(await store.mutate(lease, gen, tx => {
        tx.putHostRun(record)
        return { ok: true, value: undefined }
      }, fixture.budget()), 'store-invariant')
    }
    expect(unwrap(store.snapshot(lease)).hostRuns).toEqual([])

    const admitted = hostRunRecord({ phase: 'admitted', bindingDigest: asHash(sha256Hex('binding')) })
    unwrap(await store.mutate(lease, gen, tx => {
      tx.putHostRun(admitted)
      return { ok: true, value: undefined }
    }, fixture.budget()))
    expect(unwrap(store.snapshot(lease)).hostRuns).toEqual([admitted])

    const remote = remoteGrantRecord({ key })
    const seeded = unwrap(await store.mutate(lease, gen, tx => {
      const seededRoot = seedAggregate(tx, key, { canonical: '/workspace/extra', alias: 'extra', aliasId: 'alias-extra' })
      tx.putRemoteGrant(remote)
      return { ok: true, value: seededRoot }
    }, fixture.budget()))
    expect(unwrap(store.snapshot(lease)).remoteGrants).toEqual([remote])

    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putRemoteGrant({ ...remoteGrantRecord({ key, environmentId: asId('env-2'), rootId: asId('root-2') }), incarnation: seeded.incarnation })
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putRemoteGrant(remoteGrantRecord({ key, environmentId: asId('env-3'), rootId: asId('root-3'), actions: [] }))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putRemoteGrant(remoteGrantRecord({ key, environmentId: asId('env-4'), rootId: asId('root-4'), actions: ['delete' as string as RemoteAction] }))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putRemoteGrant(remoteGrantRecord({ key, environmentId: asId('env-5'), rootId: asId('root-5'), state: 'gone' as string as RemoteGrantRecord['state'] }))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expect(unwrap(store.snapshot(lease)).remoteGrants).toEqual([remote])

    const secondMember = nextUuid()
    expectFailure(await store.mutate(lease, gen, tx => {
      const rootRecord = makeRootRecord({ canonical: '/workspace/other' })
      tx.putRoot(rootRecord)
      tx.putMembership(makeMembership(key, secondMember, rootRecord.root.ref, { canonical: '/workspace/other', alias: 'extra', position: 1 }))
      tx.putGrant(makeGrant(key, { memberId: secondMember, rootRef: rootRecord.root.ref, root: rootRecord }))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      const rootRecord = makeRootRecord({ canonical: '/workspace/third' })
      const thirdMember = nextUuid()
      tx.putRoot(rootRecord)
      tx.putMembership(makeMembership(key, thirdMember, rootRecord.root.ref, { canonical: '/workspace/third', aliasId: 'alias-extra', position: 1 }))
      tx.putGrant(makeGrant(key, { memberId: thirdMember, rootRef: rootRecord.root.ref, root: rootRecord }))
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expect(unwrap(store.snapshot(lease)).aggregates).toHaveLength(1)
  })

  it('shares a root reference across workspace keys with independent grants and incarnations', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const keyA = makeKey(fixture.storeId, '/workspace/a')
    const keyB = makeKey(fixture.storeId, '/workspace/b')
    const seeded = unwrap(await store.mutate(lease, gen, tx => {
      const root = seedAggregate(tx, keyA, { canonical: '/workspace/shared-extra' })
      tx.ensureWorkspace(keyB)
      const memberId = nextUuid()
      tx.putMembership(makeMembership(keyB, memberId, root.rootRef, { canonical: '/workspace/shared-extra' }))
      tx.putGrant(makeGrant(keyB, { memberId, rootRef: root.rootRef, root: root.rootRecord }))
      return { ok: true, value: { root, memberId } }
    }, fixture.budget()))
    const snapshot = unwrap(store.snapshot(lease))
    expect(snapshot.aggregates).toHaveLength(2)
    const grants = snapshot.aggregates.map(entry => entry.aggregate.grant)
    expect(grants[0]?.rootRef).toBe(seeded.root.rootRef)
    expect(grants[1]?.rootRef).toBe(seeded.root.rootRef)
    expect(grants[0]?.incarnation).not.toBe(grants[1]?.incarnation)
    expect(grants[0]?.key.primarySpelling).toBe('/workspace/a')
    expect(grants[1]?.key.primarySpelling).toBe('/workspace/b')
    unwrap(await store.mutate(lease, gen, tx => {
      tx.removeMember(keyA, seeded.root.memberId)
      return { ok: true, value: undefined }
    }, fixture.budget()))
    const afterRemoval = unwrap(store.snapshot(lease))
    expect(afterRemoval.aggregates).toHaveLength(1)
    expect(afterRemoval.aggregates[0]?.aggregate.key ?? afterRemoval.aggregates[0]?.aggregate.grant.key.primarySpelling).toBe('/workspace/b')
    expect(unwrap(store.snapshot(lease)).workspaces).toHaveLength(2)
  })

  it('exposes workspaces, tombstones and remote grants through snapshot and keeps read fail-closed', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const workspace = (name: string) => process.platform === 'win32' ? join(fixture.root, 'workspace', name) : '/workspace/' + name
    const keyA = makeKey(fixture.storeId, workspace('a'))
    const keyB = makeKey(fixture.storeId, workspace('b'))
    const keyC = makeKey(fixture.storeId, workspace('c'))
    const call = unwrap(await store.mutate(lease, gen, tx => {
      const first = seedAggregate(tx, keyA, { canonical: workspace('a-extra'), alias: 'a-extra', position: 0, access: 'read-write' })
      const second = seedAggregate(tx, keyA, { canonical: workspace('a-second'), alias: 'a-second', position: 1, access: 'read-only' })
      tx.ensureWorkspace(keyC)
      const legacy = seedAggregate(tx, keyB, { canonical: workspace('b-legacy'), legacy: true })
      tx.putRemoteGrant(remoteGrantRecord({ key: keyA }))
      return { ok: true, value: { first, second, legacy } }
    }, fixture.budget()))

    const snapshot = unwrap(store.snapshot(lease))
    expect(snapshot.workspaces.map(entry => entry.key.primarySpelling)).toEqual([workspace('a'), workspace('b'), workspace('c')])
    expect(snapshot.workspaces.every(entry => entry.legacyChecked)).toBe(true)
    expect(snapshot.aggregates).toHaveLength(3)
    expect(snapshot.remoteGrants).toEqual([remoteGrantRecord({ key: keyA })])
    expect(snapshot.aggregates.find(entry => entry.aggregate.key === undefined && entry.aggregate.membership.key.primarySpelling === workspace('b'))?.proofKind).toBe('legacy')
    expect(snapshot.aggregates.find(entry => entry.aggregate.membership.memberId === call.legacy.memberId)?.physical).toBeNull()

    const view = unwrap(store.read(keyA, lease))
    expect(view.key).toEqual(keyA)
    expect(view.version).toEqual({
      hostRun: '00000000-0000-0000-0000-000000000000',
      composition: '0'.repeat(64),
      compositionEpoch: '0',
      capabilityEpoch: '0',
      registration: '0',
      gen: '1',
      rev: '0',
      incarnations: [call.first.incarnation, call.second.incarnation].sort(),
    })
    expect(view.rows).toEqual([
      { id: call.first.memberId, alias: 'a-extra', access: 'read-write', state: 'withheld', reason: 'identity-unverified' },
      { id: call.second.memberId, alias: 'a-second', access: 'read-only', state: 'withheld', reason: 'identity-unverified' },
    ])

    const contextRun = asId('00000000-0000-4000-8000-0000000000ff')
    const contextual = unwrap(store.read(keyA, lease, {
      hostRun: contextRun,
      composition: asHash(sha256Hex('composition')),
      compositionEpoch: asU64('1'),
      capabilityEpoch: asU64('2'),
      registration: asU64('3'),
      incarnations: [call.second.incarnation],
    }))
    expect(contextual.version).toEqual({
      hostRun: contextRun,
      composition: asHash(sha256Hex('composition')),
      compositionEpoch: '1',
      capabilityEpoch: '2',
      registration: '3',
      gen: '1',
      rev: '0',
      incarnations: [call.second.incarnation],
    })
    expect(contextual.rows.map(row => row.state)).toEqual(['withheld', 'withheld'])

    const legacyView = unwrap(store.read(keyB, lease))
    expect(legacyView.rows).toEqual([
      { id: call.legacy.memberId, alias: 'b-legacy', access: 'inherit', state: 'withheld', reason: 'legacy-unconfirmed' },
    ])
    expect(unwrap(store.read(keyC, lease)).rows).toEqual([])
    expectFailure(store.read(makeKey(fixture.storeId, workspace('a')), fixture.createLease({ store: asStoreId('store-other') })), 'store-mismatch')
    expectFailure(store.read(makeKey(asStoreId('store-other'), workspace('a')), lease), 'store-mismatch')

    unwrap(await store.mutate(lease, gen, tx => {
      tx.removeMember(keyA, call.first.memberId)
      return { ok: true, value: undefined }
    }, fixture.budget()))
    const afterRemoval = unwrap(store.snapshot(lease))
    expect(afterRemoval.aggregates).toHaveLength(2)
    expect(afterRemoval.workspaces.map(entry => entry.key.primarySpelling)).toEqual([workspace('a'), workspace('b'), workspace('c')])
    expect(unwrap(store.read(keyA, lease)).rows).toHaveLength(1)

    const fresh = makeFixture()
    const unopened = unwrap(await fresh.open())
    const unopenedLease = fresh.createLease()
    expectFailure(unopened.read(keyA, unopenedLease), 'authority-changed')
    expectFailure(unopened.snapshot(unopenedLease), 'authority-changed')
    await unopened.dispose()
    await store.dispose()
  })

  it('records and reads migration and export rows inside transactions', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const request = asId('00000000-0000-4000-8000-0000000000ba')
    const plan = makePlan({ version: defaultStamp({ gen }) })
    unwrap(store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan))))
    const ops = unwrap(await store.mutate(lease, gen, tx => {
      const migration = {
        op: asId('migration-op-2'),
        sourceDigest: asHash(sha256Hex('legacy-source-2')),
        sourceRev: asU64('4'),
        stage: 'imported' as const,
        cursor: 'cursor-1',
        evidenceDigest: null,
      }
      tx.putMigration(migration)
      const decision = {
        op: asId('export-op-1'),
        dest: asStoreId('store-destination'),
        sourceRev: asU64('1'),
        request,
        selection: canonicalJson({ v: 1, members: ['m1'] }),
        payloadDigest: asHash(sha256Hex('payload')),
      }
      tx.putExportDecision(decision)
      return {
        ok: true,
        value: {
          migration: tx.readMigration(migration.op),
          decision: tx.readExportDecision(decision.op),
          missingMigration: tx.readMigration(asId('missing-op')),
          missingDecision: tx.readExportDecision(asId('missing-op')),
        },
      }
    }, fixture.budget()))
    expect(ops.migration).toEqual({
      op: asId('migration-op-2'),
      sourceDigest: asHash(sha256Hex('legacy-source-2')),
      sourceRev: asU64('4'),
      stage: 'imported',
      cursor: 'cursor-1',
      evidenceDigest: null,
    })
    expect(ops.decision).toEqual({
      op: asId('export-op-1'),
      dest: asStoreId('store-destination'),
      sourceRev: asU64('1'),
      request,
      selection: canonicalJson({ v: 1, members: ['m1'] }),
      payloadDigest: asHash(sha256Hex('payload')),
    })
    expect(ops.missingMigration).toBeNull()
    expect(ops.missingDecision).toBeNull()
    expect(unwrap(store.info(lease)).rev).toBe('1')

    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putExportDecision({
        op: asId('export-op-unknown'),
        dest: asStoreId('store-destination-2'),
        sourceRev: asU64('1'),
        request: asId('missing-request'),
        selection: 'selection',
        payloadDigest: asHash(sha256Hex('payload')),
      })
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putExportDecision({
        op: asId('export-op-2'),
        dest: asStoreId('store-destination'),
        sourceRev: asU64('1'),
        request,
        selection: 'selection',
        payloadDigest: asHash(sha256Hex('payload')),
      })
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    expectFailure(await store.mutate(lease, gen, tx => {
      tx.putMigration({
        op: asId('migration-op-3'),
        sourceDigest: asHash(sha256Hex('legacy-source-3')),
        sourceRev: null,
        stage: 'unknown' as string as 'pending',
        cursor: null,
        evidenceDigest: null,
      })
      return { ok: true, value: undefined }
    }, fixture.budget()), 'store-invariant')
    await store.dispose()
  })
})

it.runIf(process.platform === 'win32')('refuses unprotected Windows directories before creating SQLite files', async () => {
  const fixture = makeFixture({ unprotected: true })
  expectFailure(await fixture.open(), 'store-path-unsafe')
  expect(existsSync(fixture.registryPath)).toBe(false)
  expect(existsSync(fixture.identityPath)).toBe(false)
})
