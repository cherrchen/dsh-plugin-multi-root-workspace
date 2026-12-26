import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Admission, Receipt, StoreId } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { decodeAdmissionDomains } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { NODE_SOURCE_ARGS } from '../support/node-ts.ts'

/**
 * S6-2 real multi-process evidence: independent Owner and Follower processes over
 * native transport, SQLite, kernel lease and physical identity. The dedicated
 * platform jobs use strict peers. Local Darwin fixtures can run under Seatbelt.
 */
const nativeHost = it.runIf(process.platform === 'darwin' || process.env.DSH_NATIVE_AUTHORITY === '1')
const FIXTURE = fileURLToPath(new URL('../support/authority-host-child.ts', import.meta.url))

type HostConfig = {
  root: string
  endpointDirectory: string
  primaryRoot: string
  store: string
  profileId: string
  run: string
  anchor: string
  bindingEpoch: string
  platform: NodeJS.Platform
  allowRestricted: boolean
  budgetMs: number
}

type JsonResult = { id?: number; ok: boolean; value?: unknown; error?: { code?: string; message?: string } }
type ReadyResult = { ready: boolean; role?: string; generation?: string; error?: { code?: string; message?: string } }

class ChildHost {
  readonly child: ChildProcessWithoutNullStreams
  readonly ready: Promise<ReadyResult>
  readonly stderr: string[] = []
  private pending = new Map<number, { resolve: (value: JsonResult) => void }>()
  private nextId = 1
  private exited: Promise<number | null>

  constructor(configPath: string) {
    this.child = spawn(process.execPath, [...NODE_SOURCE_ARGS, FIXTURE, configPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DSH_KOFFI_PATH: process.env.DSH_KOFFI_PATH ?? '' },
    })
    this.child.stderr.on('data', chunk => { this.stderr.push(String(chunk)) })
    // A stale follower or rejected child may close stdin while a command is
    // being written; surface it as a denied command instead of an unhandled EPIPE.
    this.child.stdin.on('error', () => undefined)
    this.exited = new Promise(resolve => { this.child.once('exit', code => resolve(code)) })
    let resolveReady: (value: ReadyResult) => void = () => undefined
    this.ready = new Promise(resolve => { resolveReady = resolve })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      if (line.trim() === '') return
      let parsed: JsonResult & ReadyResult
      try { parsed = JSON.parse(line) as JsonResult & ReadyResult } catch { return }
      if (Object.hasOwn(parsed, 'ready')) { resolveReady(parsed); return }
      if (typeof parsed.id === 'number') {
        const waiter = this.pending.get(parsed.id)
        if (waiter !== undefined) {
          this.pending.delete(parsed.id)
          waiter.resolve(parsed)
        }
      }
    })
  }

  async send(command: string, args: Record<string, unknown> = {}): Promise<JsonResult> {
    if (this.child.exitCode !== null) return { ok: false, error: { code: 'process-exited', message: 'child already exited' } }
    const id = this.nextId++
    return new Promise<JsonResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('command timed out: ' + command + ' ' + JSON.stringify(args)))
      }, 20_000)
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) } })
      this.child.stdin.write(JSON.stringify({ id, command, args }) + '\n', error => {
        if (error === null || error === undefined) return
        const waiter = this.pending.get(id)
        if (waiter !== undefined) {
          this.pending.delete(id)
          waiter.resolve({ ok: false, error: { code: 'authority-disconnected', message: 'the child process is no longer accepting input' } })
        }
      })
    })
  }

  async exitNormally(): Promise<void> {
    expect(expectOk(await this.send('stop'))).toBe('stopped')
    this.child.stdin.end()
    expect(await this.exited).toBe(0)
  }

  async kill(): Promise<void> {
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
    await this.exited
  }

  async stop(): Promise<void> {
    if (this.child.exitCode === null) {
      await Promise.race([this.send('stop').catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1500))])
    }
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
    await Promise.race([this.exited, new Promise(resolve => setTimeout(resolve, 1500))])
    for (const waiter of this.pending.values()) waiter.resolve({ ok: false, error: { code: 'process-exited', message: 'child stopped' } })
    this.pending.clear()
  }
}

let base: string
let children: ChildHost[] = []

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(process.env.DSH_AUTHORITY_FIXTURE_ROOT ?? tmpdir(), 'mrw-process-')))
  children = []
  mkdirSync(join(base, 'endpoints'), { recursive: true, mode: 0o700 })
})

afterEach(async () => {
  for (const child of children.splice(0)) await child.stop().catch(() => undefined)
  rmSync(base, { recursive: true, force: true })
})

function directory(name: string): string {
  const path = join(base, name)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

function identity(primary: string) {
  return {
    store: 'store-e2e-' + sha256Hex(primary).slice(0, 16),
    profileId: '00000000-0000-4000-8000-0000000000a1',
    anchor: sha256Hex('anchor:' + primary),
    bindingEpoch: '1',
    primaryRoot: primary,
  }
}

function configFor(identityValue: ReturnType<typeof identity>, run = randomUUID()): HostConfig {
  return {
    root: join(base, 'authority'),
    endpointDirectory: join(base, 'endpoints'),
    primaryRoot: identityValue.primaryRoot,
    store: identityValue.store,
    profileId: identityValue.profileId,
    run,
    anchor: identityValue.anchor,
    bindingEpoch: identityValue.bindingEpoch,
    platform: process.platform,
    allowRestricted: process.env.DSH_NATIVE_AUTHORITY !== '1',
    budgetMs: 60_000,
  }
}

function spawnHost(config: HostConfig, label: string): ChildHost {
  const configPath = join(base, label + '.json')
  writeFileSync(configPath, JSON.stringify(config))
  const child = new ChildHost(configPath)
  children.push(child)
  return child
}

async function startReady(config: HostConfig, label: string): Promise<ChildHost> {
  const child = spawnHost(config, label)
  const ready = await child.ready
  if (!ready.ready) throw new Error('host failed to start: ' + JSON.stringify(ready.error) + ' stderr=' + child.stderr.join('').slice(-500))
  return child
}

function expectOk(result: JsonResult): unknown {
  expect(result.ok, JSON.stringify(result.error)).toBe(true)
  return result.value
}

async function bind(host: ChildHost): Promise<void> {
  expectOk(await host.send('register'))
  expectOk(await host.send('bindOrigin'))
}

type Row = { id: string; alias: string; access: string; state: string }
type ViewValue = { rows: Row[]; version: { gen: string; rev: string; registration: string } }

function rowsOf(result: JsonResult): Row[] {
  const value = expectOk(result) as ViewValue
  return value.rows
}

/** Independent, read-only test observer. Exclude paths, secrets and nonce values. */
function persisted(config: HostConfig) {
  const paths = authorityStorePaths(config.root, config.store as StoreId)
  const db = new DatabaseSync(paths.database, { readOnly: true })
  try {
    const index = new DatabaseSync(paths.identityDatabase, { readOnly: true })
    try {
      const meta = db.prepare('SELECT gen, rev FROM meta WHERE singleton = 1').get()!
      const water = index.prepare('SELECT gen, rev, lower(hex(receipt_digest)) AS digest FROM high_water WHERE store = ?')
        .get(config.store)
      const grants = db.prepare('SELECT m, access, incarnation FROM access_grant ORDER BY m').all()
      const runs = db.prepare('SELECT run, last_gen, phase, version, domains FROM host_run ORDER BY run').all().map(row => {
        const domains = decodeAdmissionDomains(row.domains)
        if (!domains.ok) throw new Error(domains.error.code)
        return {
          run: row.run, gen: row.last_gen, phase: row.phase, version: row.version,
          domains: domains.value.map(domain => ({ scope: domain.scope, version: domain.version })),
        }
      })
      const ledger = db.prepare(`SELECT c.gen, c.kind, c.request, c.rev, r.id, lower(hex(r.result_digest)) AS digest
        FROM commits c JOIN receipt r ON c.request=r.request AND c.rev=r.rev
        JOIN consumption x ON x.request=c.request ORDER BY c.rev`).all()
      for (const table of ['commits', 'receipt', 'consumption']) {
        expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(ledger.length)
      }
      expect(meta.rev).toBe(ledger.length)
      expect(water).toEqual({ gen: meta.gen, rev: meta.rev, digest: ledger.at(-1)?.digest })
      return { meta, water, grants, runs, ledger }
    } finally { index.close() }
  } finally { db.close() }
}

describe('S6-2 Authority multi-process', () => {
  nativeHost('serves a follower process through the authenticated transport with one Authority', async () => {
    const primary = directory('primary')
    const ident = identity(primary)
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const owner = await startReady(configFor(ident, randomUUID()), 'owner')
    const ownerReady = await owner.ready
    expect(ownerReady.role).toBe('owner')
    const follower = await startReady(configFor(ident, randomUUID()), 'follower')
    const followerReady = await follower.ready
    expect(followerReady.role).toBe('follower')
    expect(followerReady.generation).toBe(ownerReady.generation)
    await bind(owner)
    await bind(follower)

    expectOk(await owner.send('add', { path: rootA, access: 'read-write' }))
    const followerView = rowsOf(await follower.send('list'))
    expect(followerView).toHaveLength(1)
    expect(followerView[0]).toMatchObject({ access: 'read-write', state: 'available' })

    expectOk(await follower.send('add', { path: rootB, access: 'read-only' }))
    const ownerView = rowsOf(await owner.send('list'))
    expect(ownerView).toHaveLength(2)
    const followerAfter = rowsOf(await follower.send('list'))
    expect(followerAfter.map(row => row.id).sort()).toEqual(ownerView.map(row => row.id).sort())
    expect(followerAfter.every(row => row.state === 'available')).toBe(true)
  })

  nativeHost('orders a three-process revoke before fresh admission and recovers its receipt without replay', async () => {
    const ident = identity(directory('primary'))
    const config = configFor(ident)
    const owner = await startReady(config, 'owner')
    const writer = await startReady(configFor(ident), 'writer')
    const observerConfig = configFor(ident)
    const observer = await startReady(observerConfig, 'observer')
    const hosts = [owner, writer, observer]
    const generation = (await owner.ready).generation!
    const started = performance.now()
    let sequence = 0
    const record = (event: string, value: unknown) => {
      // Preserve the observation order even on failure. Only send selected
      // database columns, fixture identities, receipt digests and outcomes.
      const elapsedMs = Math.round(performance.now() - started)
      console.info('authority-recovery ' + JSON.stringify({ sequence: ++sequence, elapsedMs, event, value }))
    }
    const snapshot = (event: string) => {
      const state = persisted(config)
      record(event, state)
      return state
    }
    const roles = await Promise.all(hosts.map(host => host.ready))
    record('processes', roles.map((ready, i) => ({ pid: hosts[i]!.child.pid, role: ready.role, gen: ready.generation })))
    expect(roles.map(row => row.role)).toEqual(['owner', 'follower', 'follower'])
    expect(roles.every(row => row.generation === generation)).toBe(true)
    expect(new Set(hosts.map(host => host.child.pid)).size).toBe(3)
    const bindOrdered = async (host: ChildHost) => {
      const key = { store: ident.store, primarySpelling: ident.primaryRoot }
      const domains = [{ key, scope: sha256Hex(ident.primaryRoot), version: '0', use: 'grant',
        routes: [{ id: 'ordered', class: 'ordered' }] }]
      const registration = expectOk(await host.send('register', { domains }))
      expectOk(await host.send('bindOrigin'))
      return registration
    }
    const registrations = await Promise.all(hosts.map(bindOrdered))
    const receipts: Receipt[] = []
    for (const name of ['withdrawn', 'selected', 'unselected']) {
      receipts.push(expectOk(await owner.send('add', { path: directory(name), access: 'read-write' })) as Receipt)
    }
    const rows = rowsOf(await observer.send('list'))
    const member = (alias: string) => rows.find(row => row.alias === alias)!.id
    const withdrawn = member('withdrawn')
    const selected = member('selected')
    const unselected = member('unselected')
    const admit = (host: ChildHost, id: string) => host.send('admit', { targets: [{ member: id, components: [] }] })
    const refused = async (event: string, host: ChildHost, id: string, code: string) => {
      const result = await admit(host, id)
      record(event, { member: id, ok: result.ok, code: result.error?.code })
      expect(result).toMatchObject({ ok: false, error: { code } })
    }
    const stamp = (admission: Admission, run: string) => {
      const { gen, rev, registration } = admission.stamps.find(row => row.hostRun === run)!
      return { gen, rev, registration }
    }
    const checkRoster = (admission: Admission, state: ReturnType<typeof persisted>) => {
      // Stamps describe every non-retired domain on this key, even after takeover.
      const observed = admission.stamps.map(({ hostRun, gen, rev, registration }) => ({ hostRun, gen, rev, registration }))
      expect(observed).toEqual(state.runs.map(row => ({
        hostRun: row.run, gen: String(state.meta.gen), rev: String(state.meta.rev), registration: row.domains[0]!.version,
      })))
    }
    const receipt = (result: Receipt) => {
      const { request, id, rev, digest } = result
      return { request, id, rev, digest }
    }
    const granted = expectOk(await admit(observer, withdrawn)) as Admission
    const admitted = stamp(granted, observerConfig.run)
    record('admitted', { member: withdrawn, stamp: admitted })
    expect(granted.rights).toEqual([{ target: { member: withdrawn, components: [] }, access: 'write' }])
    expect(admitted).toEqual({ gen: generation, rev: receipts.at(-1)!.rev, registration: registrations[2] })
    const before = snapshot('before-revoke')
    checkRoster(granted, before)
    expect(before.runs).toHaveLength(3)
    expect(before.grants).toHaveLength(3)
    expect(before.grants.find(row => row.m === withdrawn)?.access).toBe('read-write')
    expect(before.ledger).toEqual(receipts.map(row => ({ ...row, gen: Number(generation), kind: 'add', rev: Number(row.rev) })))

    // No list, refresh, or notification handling between the two admissions.
    const revoked = expectOk(await writer.send('revoke', { member: withdrawn })) as Receipt
    record('revoke-receipt', receipt(revoked))
    await refused('observer-refused', observer, withdrawn, 'admission-denied')
    const committed = snapshot('after-revoke')
    expect(committed.grants).toEqual(before.grants.filter(row => row.m !== withdrawn))
    expect(committed.ledger).toEqual([...before.ledger, { ...revoked, gen: Number(generation), kind: 'revoke', rev: Number(revoked.rev) }])

    await owner.exitNormally()
    const drained = snapshot('after-normal-exit')
    expect(drained.ledger).toEqual(committed.ledger)
    expect(drained.grants).toEqual(committed.grants)
    expect(drained.water).toEqual(committed.water)
    // A peer closed before the queue drained can already be uncertain.
    // Only that disconnect, never recovery itself, advances its row CAS.
    expect(drained.runs).toEqual(committed.runs.map((row, i) => drained.runs[i]?.phase === 'uncertain'
      ? { ...row, phase: 'uncertain', version: Number(row.version) + 1 } : row))
    const successorConfig = configFor(ident)
    const successor = await startReady(successorConfig, 'successor')
    const next = (await successor.ready).generation!
    expect((await successor.ready).role).toBe('owner')
    expect(BigInt(next)).toBe(BigInt(generation) + 1n)
    record('successor', { pid: successor.child.pid, role: (await successor.ready).role, gen: next })
    const recovered = snapshot('after-takeover')
    expect(recovered.ledger).toEqual(committed.ledger)
    expect(recovered.grants).toEqual(committed.grants)
    expect(recovered.runs).toEqual(drained.runs.map(row => ({ ...row, gen: Number(next), phase: 'uncertain' })))
    expect(recovered.water).toEqual({ ...committed.water, gen: Number(next) })

    await refused('stale-observer', observer, selected, 'authority-changed')
    const current = await bindOrdered(successor)
    const queried = expectOk(await successor.send('receipt', { request: revoked.request }))
    expect(queried).toEqual(revoked)
    record('queried-receipt', receipt(queried as Receipt))
    await refused('revoked-before-restore', successor, withdrawn, 'admission-denied')
    await refused('pending-restore', successor, selected, 'restore-required')
    const checked = snapshot('after-lookup')
    expect(checked.ledger).toEqual(committed.ledger)
    expect(checked.grants).toEqual(committed.grants)
    expect(checked.water).toEqual(recovered.water)

    const selection = { kind: 'restore', members: [{ member: selected, access: 'read-write' }] }
    const restored = expectOk(await successor.send('restore', { selection })) as Receipt
    const allowed = expectOk(await admit(successor, selected)) as Admission
    const confirmed = stamp(allowed, successorConfig.run)
    expect(confirmed).toEqual({ gen: next, rev: restored.rev, registration: current })
    expect(allowed.rights).toEqual([{ target: { member: selected, components: [] }, access: 'write' }])
    record('restored', { member: selected, receipt: receipt(restored), stamp: confirmed })
    await refused('unselected', successor, unselected, 'restore-required')
    await refused('revoked-after-restore', successor, withdrawn, 'admission-denied')
    const final = snapshot('after-restore')
    checkRoster(allowed, final)
    expect(final.ledger).toEqual([...committed.ledger, { ...restored, gen: Number(next), kind: 'restore', rev: Number(restored.rev) }])
    expect(final.grants.map(row => row.m)).toEqual(committed.grants.map(row => row.m))
    expect(final.grants.find(row => row.m === unselected)).toEqual(committed.grants.find(row => row.m === unselected))
    expect(final.grants.find(row => row.m === selected)?.incarnation)
      .not.toBe(committed.grants.find(row => row.m === selected)?.incarnation)
  })

  nativeHost('takes over after the owner dies and fences the stale follower connection', async () => {
    const primary = directory('primary')
    const ident = identity(primary)
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const rootC = directory('root-c')
    const rootD = directory('root-d')
    const owner = await startReady(configFor(ident, randomUUID()), 'owner-a')
    const firstGeneration = (await owner.ready).generation ?? '0'
    const follower = await startReady(configFor(ident, randomUUID()), 'follower-b')
    await bind(owner)
    await bind(follower)
    expectOk(await owner.send('add', { path: rootA, access: 'read-write' }))
    expectOk(await follower.send('add', { path: rootB, access: 'read-write' }))
    expect(rowsOf(await owner.send('list'))).toHaveLength(2)

    await owner.kill()

    // A new process reclaims the released kernel lease and recovers the Store at gen+1.
    const successor = await startReady(configFor(ident, randomUUID()), 'owner-c')
    const successorReady = await successor.ready
    expect(successorReady.role).toBe('owner')
    expect(BigInt(successorReady.generation ?? '0')).toBe(BigInt(firstGeneration) + 1n)
    await bind(successor)
    const recovered = rowsOf(await successor.send('list'))
    expect(recovered).toHaveLength(2)
    expect(recovered.every(row => row.state === 'available')).toBe(true)

    // The stale follower must not continue with its cached authority: its next
    // write is refused and the recovered Store shows no extra member. A fresh
    // authenticated reconnect is a separate operation and must never silently
    // upgrade a cached write.
    const stale = await follower.send('add', { path: rootC, access: 'read-write' })
    expect(stale.ok, JSON.stringify(stale.error)).toBe(false)
    expect(['authority-changed', 'authority-disconnected', 'authority-unavailable', 'unknown-outcome']).toContain(stale.error?.code)
    expect(rowsOf(await successor.send('list'))).toHaveLength(2)

    // A fresh follower attaching to the new Owner continues to work.
    const fresh = await startReady(configFor(ident, randomUUID()), 'follower-d')
    expect((await fresh.ready).role).toBe('follower')
    await bind(fresh)
    expectOk(await fresh.send('add', { path: rootD, access: 'read-only' }))
    const finalRows = rowsOf(await successor.send('list'))
    expect(finalRows.map(row => row.alias)).toContain('root-d')
    expect(finalRows.every(row => row.state === 'available')).toBe(true)
  })

  nativeHost('refuses a process whose Profile is not bound to the Store', async () => {
    const primary = directory('primary')
    const ident = identity(primary)
    const owner = await startReady(configFor(ident, randomUUID()), 'owner')
    await bind(owner)
    const unbound = spawnHost({ ...configFor(ident, randomUUID()), profileId: randomUUID() }, 'unbound')
    const ready = await unbound.ready
    expect(ready.ready).toBe(false)
    expect(String(ready.error?.code) + ' ' + String(ready.error?.message)).toMatch(/profile-mismatch|store-mismatch|peer-rejected|binding-stale/)
  })
})
