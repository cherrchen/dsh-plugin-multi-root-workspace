import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { addRootCommand } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createStoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { asId } from '../../support/application-memory.ts'
import { authorityFixtureDirectory, startAuthorityTestHost, type AuthorityTestHost } from '../../support/authority-host.ts'
import { NODE_SOURCE_ARGS } from '../../support/node-ts.ts'

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

// Never close a raw file descriptor in a process holding SQLite POSIX locks.
// Inspect the WAL index only at quiescent barriers. Its two native-endian
// headers must agree, and the last valid WAL frame must be a commit frame.
function media(database: string) {
  const observation = execFileSync(process.execPath, ['-e', `
    const { readFileSync } = require('node:fs')
    const { createHash } = require('node:crypto')
    const path = process.argv[1]
    const shm = readFileSync(path + '-shm')
    const wal = readFileSync(path + '-wal')
    const word = offset => shm['readUInt32' + require('node:os').endianness()](offset)
    const frame = word(16)
    const offset = 32 + (frame - 1) * (24 + wal.readUInt32BE(8))
    const hash = bytes => createHash('sha256').update(bytes).digest('hex')
    process.stdout.write(JSON.stringify({
      main: hash(readFileSync(path)), frame, backfill: word(96),
      consistent: word(0) === 3007000 && shm.subarray(0,48).equals(shm.subarray(48,96)),
      committed: wal.readUInt32BE(offset + 4) > 0 && wal.readUInt32BE(offset + 4) === word(20)
        && wal.subarray(16,24).equals(wal.subarray(offset + 8, offset + 16)),
      prefix: hash(wal.subarray(0, offset + 24 + wal.readUInt32BE(8))),
    }))
  `, database], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  const result = JSON.parse(observation)
  expect(result).toMatchObject({ consistent: true, committed: true })
  return result
}

function read<T>(path: string, query: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return query(db) } finally { db.close() }
}

function ledger(path: string, request: string) {
  return read(path, db => {
    expect(db.prepare('SELECT rev FROM meta').get()?.rev).toBe(1)
    for (const table of ['commits', 'receipt', 'consumption']) {
      expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(1)
    }
    const row = db.prepare(`SELECT c.request, r.id, CAST(c.rev AS TEXT) AS rev, lower(hex(r.result_digest)) AS digest
      FROM commits c JOIN receipt r ON r.request=c.request AND r.rev=c.rev
      JOIN consumption x ON x.request=c.request WHERE c.request=? AND c.kind='add'`).get(request)
    expect(row).toBeDefined()
    return row!
  })
}

it.runIf(process.platform === 'darwin' || process.env.DSH_NATIVE_AUTHORITY === '1').each(['store', 'identity'])(
  'recovers the original request after %s COMMIT before delivery, with unbackfilled WAL frames and no retry',
  async phase => {
    const base = authorityFixtureDirectory('owner')
    let stop: (() => Promise<void>) | undefined
    let host: AuthorityTestHost | undefined
    let pinned: DatabaseSync | undefined
    try {
      const make = (name: string) => {
        const path = join(base, name)
        mkdirSync(path, { mode: 0o700 })
        return path
      }
      const store = createStoreId('wal-' + randomUUID())
      if (!store.ok) throw new Error('invalid test store')
      const config = {
        root: join(base, 'store'), primaryRoot: make('primary'), endpointDirectory: make('ipc'),
        profileId: asId(randomUUID()), store: store.value, allowRestricted: process.env.DSH_NATIVE_AUTHORITY !== '1',
      }
      const { database, identityDatabase } = authorityStorePaths(config.root, config.store)
      const highWater = () => read(identityDatabase, db =>
        db.prepare('SELECT gen, rev, lower(hex(receipt_digest)) AS digest FROM high_water WHERE store=?').get(config.store))
      const request = asId(randomUUID())
      const path = join(base, 'owner.json')
      writeFileSync(path, JSON.stringify(config), { mode: 0o600 })
      const script = fileURLToPath(new URL('./wal-owner.ts', import.meta.url))
      const child = spawn(process.execPath, [...NODE_SOURCE_ARGS, script, path,
        phase === 'store' ? database : identityDatabase, phase, request], { stdio: ['pipe', 'pipe', 'ignore'] })
      const exit = new Promise<void>((resolve, reject) => {
        let failure: Error | undefined
        child.on('error', error => { failure = error })
        child.once('close', () => failure ? reject(failure) : resolve())
      })
      const timer = setTimeout(() => child.kill('SIGKILL'), 40_000)
      void exit.then(() => clearTimeout(timer), () => clearTimeout(timer))
      stop = async () => {
        clearTimeout(timer)
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        } finally { await exit }
      }
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      const ready = JSON.parse((await lines.next()).value)
      expect(ready).toMatchObject({ ready: true, role: 'owner' })
      host = await startAuthorityTestHost(config)
      expect(host.authorityHost.role).toBe('follower')
      expect(host.authorityHost.generation).toBe(ready.generation)
      value(await host.register())
      value(await host.bindOrigin())
      const candidate = host.references.candidates.bind(make('extra'))
      const plan = value(await host.propose(addRootCommand(candidate, 'read-write')))
      const approval = value(await host.approve(plan))
      pinned = new DatabaseSync(database, { readOnly: true })
      pinned.exec('BEGIN')
      const old = pinned.prepare('SELECT rev FROM meta')
      expect(old.get()?.rev).toBe(0)
      const before = media(database)
      const result = host.submit(plan, approval, request)
      const marker = await Promise.race([
        lines.next(),
        result.then(() => { throw new Error('submission settled before the commit barrier') }),
      ])
      expect(JSON.parse(marker.value)).toEqual({ paused: phase })
      const committed = media(database)
      expect(committed.main).toBe(before.main)
      expect(committed.frame).toBeGreaterThan(before.frame)
      expect(committed.backfill).toBeLessThanOrEqual(before.frame)
      expect(old.get()?.rev).toBe(0)
      const original = ledger(database, request)
      expect(original.digest).toBe(plan.digest)
      const anchor = highWater()?.rev
      expect(anchor).toBe(phase === 'store' ? 0 : 1)
      expect(child.kill('SIGKILL')).toBe(true)
      await exit
      expect(child.signalCode).toBe('SIGKILL')
      const outcome = await result
      expect(outcome).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } })
      expect(media(database)).toEqual(committed)
      await host.dispose()
      host = undefined
      pinned.close()
      pinned = undefined
      // No observer or Authority is holding the group open during takeover.
      expect(media(database)).toEqual(committed)
      host = await startAuthorityTestHost(config)
      expect(host.authorityHost.role).toBe('owner')
      const generation = Number(ready.generation) + 1
      expect(host.authorityHost.generation).toBe(String(generation))
      value(await host.register())
      value(await host.bindOrigin())
      for (let i = 0; i < 2; i++) expect(value(await host.receipt(request))).toEqual(original)
      expect(value(await host.list()).rows).toMatchObject([{ alias: 'extra', access: 'read-write', state: 'available' }])
      expect(ledger(database, request)).toEqual(original)
      expect(highWater()).toEqual({ gen: generation, rev: 1, digest: original.digest })
      console.info('wal-recovery ' + JSON.stringify({
        phase, previousFrame: before.frame, committedFrame: committed.frame,
        backfill: committed.backfill, anchor, outcome: outcome.ok ? 'unexpected' : outcome.error.code,
        generation, recoveredRev: original.rev,
      }))
    } finally {
      try {
        try { await stop?.() } finally { pinned?.close() }
      } finally {
        try { await host?.dispose() } finally {
          rmSync(base, { recursive: true, force: true, maxRetries: 3 })
          expect(lstatSync(base, { throwIfNoEntry: false })).toBeUndefined()
        }
      }
    }
  }, 60_000,
)
