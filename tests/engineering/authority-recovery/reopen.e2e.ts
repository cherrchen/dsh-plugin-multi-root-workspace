import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import type { Receipt, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { setRootAliasCommand } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createStoreId, type StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { asId } from '../../support/application-memory.ts'
import { authorityFixtureDirectory, startAuthorityTestHost } from '../../support/authority-host.ts'
import { NODE_SOURCE_ARGS } from '../../support/node-ts.ts'

const fixture = fileURLToPath(new URL('../../support/authority-host-child.ts', import.meta.url))

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

// Serial commands to the stock child. No paths, plans or tokens in diagnostics.
function startOwner(config: string) {
  const child = spawn(process.execPath, [...NODE_SOURCE_ARGS, fixture, config], { stdio: ['pipe', 'pipe', 'ignore'] })
  let lines: AsyncIterator<string> | undefined
  const exit = new Promise<void>((resolve, reject) => {
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    child.once('close', () => failure ? reject(failure) : resolve())
  })
  child.stdin.on('error', () => child.kill())
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
  void exit.then(() => clearTimeout(timer), () => clearTimeout(timer))
  let id = 0
  async function next() {
    lines ??= createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const line = await lines.next()
    if (line.done) throw new Error('owner closed before response')
    return JSON.parse(line.value)
  }
  return {
    async ready() {
      expect(child.pid).toBeDefined()
      expect(child.pid).not.toBe(process.pid)
      const response = await next()
      if (!response.ready) throw new Error(response.error.code)
      expect(response.role).toBe('owner')
      return response.generation as string
    },
    async send(command: string, args = {}) {
      child.stdin.write(JSON.stringify({ id: ++id, command, args }) + '\n')
      const response = await next()
      expect(response.id).toBe(id)
      if (!response.ok) throw new Error(response.error.code)
      return response.value
    },
    async close(graceful: boolean) {
      if (graceful) {
        await this.send('stop')
        child.stdin.end()
      } else child.kill('SIGKILL')
      await exit
      if (graceful) expect(child.exitCode).toBe(0)
      else expect(child.signalCode).toBe('SIGKILL')
    },
    async cleanup() {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } finally { await exit }
    },
  }
}

function checkLedger(root: string, store: StoreId, generation: string, expected: Receipt[]) {
  const { database, identityDatabase } = authorityStorePaths(root, store)
  const index = new DatabaseSync(identityDatabase, { readOnly: true })
  try {
    expect(index.prepare('SELECT gen, rev, lower(hex(receipt_digest)) AS digest FROM high_water WHERE store=?').get(store))
      .toEqual({ gen: Number(generation), rev: expected.length, digest: expected.at(-1)!.digest })
  } finally { index.close() }
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    expect(db.prepare('SELECT gen, rev FROM meta WHERE singleton=1').get())
      .toEqual({ gen: Number(generation), rev: expected.length })
    for (const table of ['commits', 'consumption', 'receipt']) {
      expect(db.prepare('SELECT count(*) AS n, count(DISTINCT request) AS requests FROM ' + table).get())
        .toEqual({ n: expected.length, requests: expected.length })
    }
    expect(db.prepare(`SELECT c.request, c.rev, r.id, lower(hex(r.result_digest)) AS digest
      FROM commits c JOIN receipt r ON r.request=c.request AND r.rev=c.rev
      JOIN consumption x ON x.request=c.request ORDER BY c.rev`).all())
      .toEqual(expected.map(({ request, rev, id, digest }) => ({ request, rev: Number(rev), id, digest })))
  } finally { db.close() }
}

// The test process is the real Follower. Only its Authority facade is reopened,
// so an old in-memory registration cannot be hidden by a test process restart.
it.runIf(process.platform === 'darwin' || process.env.DSH_NATIVE_AUTHORITY === '1').each(['stop', 'kill'])(
  'recovers a Follower after Owner %s without replaying the pending operation',
  async ending => {
    const base = authorityFixtureDirectory('owner')
    let owner: ReturnType<typeof startOwner> | undefined
    let follower: Awaited<ReturnType<typeof startAuthorityTestHost>> | undefined
    try {
      const make = (name: string) => {
        const path = join(base, name)
        mkdirSync(path, { mode: 0o700 })
        return path
      }
      const store = createStoreId('reopen-' + randomUUID())
      if (!store.ok) throw new Error('invalid test store')
      const config = {
        root: join(base, 'store'), primaryRoot: make('primary'), endpointDirectory: make('ipc'),
        profileId: asId(randomUUID()), store: store.value, allowRestricted: process.env.DSH_NATIVE_AUTHORITY !== '1',
      }
      const ledger = (generation: string, receipts: Receipt[]) =>
        checkLedger(config.root, config.store, generation, receipts)
      const path = join(base, 'owner.json')
      writeFileSync(path, JSON.stringify(config), { mode: 0o600 })
      owner = startOwner(path)
      async function bind(generation: string) {
        follower = await startAuthorityTestHost(config)
        expect(follower.authorityHost.role).toBe('follower')
        expect(follower.authorityHost.generation).toBe(generation)
        value(await follower.register())
        value(await follower.bindOrigin())
        return follower
      }
      const generation = await owner.ready()
      await owner.send('register')
      await owner.send('bindOrigin')
      const old = await bind(generation)
      const committed = value(await old.addRoot(make('extra'), 'read-write'))
      const member = value(await old.list()).rows[0]!.id
      value(await old.admit(old.invocation([{ member, components: [] }])))
      const request = asId(randomUUID())
      const plan = value(await old.propose(setRootAliasCommand(member, 'pending')))
      const token = value(await old.approve(plan))
      expect(await owner.send('receipt', { request: committed.request })).toEqual(committed)
      ledger(generation, [committed])
      await owner.close(ending === 'stop')
      owner = startOwner(path)
      const next = await owner.ready()
      expect(BigInt(next)).toBe(BigInt(generation) + 1n)
      await owner.send('register')
      await owner.send('bindOrigin')
      const stale = await old.submit(plan, token, request)
      expect(stale).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
      expect(await old.admit(old.invocation([{ member, components: [] }]))).toMatchObject({
        ok: false, error: { code: 'authority-changed' },
      })
      ledger(next, [committed])
      await old.dispose()
      follower = undefined
      const fresh = await bind(next)
      expect(fresh.profile.run).not.toBe(old.profile.run)
      expect(value(await fresh.list()).rows.map(row => row.id)).toEqual([member])
      for (let i = 0; i < 2; i++) expect(value(await fresh.receipt(committed.request))).toEqual(committed)
      expect(value(await fresh.receipt(request))).toBeNull()
      expect(await fresh.admit(fresh.invocation([{ member, components: [] }]))).toMatchObject({
        ok: false, error: { code: 'restore-required' },
      })
      const conflict = value(await fresh.propose(setRootAliasCommand(member, 'conflict')))
      const approval = value(await fresh.approve(conflict))
      expect(await fresh.submit(conflict, approval, committed.request)).toMatchObject({ ok: false, error: { code: 'request-conflict' } })
      ledger(next, [committed])
      const second = value(await fresh.restore({ kind: 'restore', members: [{ member, access: 'read-write' }] }))
      value(await fresh.admit(fresh.invocation([{ member, components: [] }])))
      expect(await owner.send('receipt', { request: second.request })).toEqual(second)
      expect((await owner.send('list')).rows[0].alias).toBe('extra')
      ledger(next, [committed, second])
      await fresh.dispose()
      follower = undefined
      await owner.close(true)
      ledger(next, [committed, second])

      // No live Host remains. Reopen both sides and resolve both generations by request.
      owner = startOwner(path)
      const reopened = await owner.ready()
      expect(BigInt(reopened)).toBe(BigInt(next) + 1n)
      await owner.send('register')
      await owner.send('bindOrigin')
      const reader = await bind(reopened)
      expect(value(await reader.receipt(committed.request))).toEqual(committed)
      expect(value(await reader.receipt(second.request))).toEqual(second)
      expect(value(await reader.receipt(request))).toBeNull()
      expect(value(await reader.list()).rows).toMatchObject([{ id: member, alias: 'extra', access: 'read-write' }])
      expect(await reader.admit(reader.invocation([{ member, components: [] }]))).toMatchObject({
        ok: false, error: { code: 'restore-required' },
      })
      ledger(reopened, [committed, second])
      await reader.dispose()
      follower = undefined
      await owner.close(true)
    } finally {
      try {
        await follower?.dispose()
      } finally {
        try { await owner?.cleanup() } finally {
          rmSync(base, { recursive: true, force: true, maxRetries: 3 })
          expect(lstatSync(base, { throwIfNoEntry: false })).toBeUndefined()
        }
      }
    }
  }, 60_000,
)
