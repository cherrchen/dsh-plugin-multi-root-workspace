import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { NODE_TS_ARGS } from '../support/node-ts.ts'

/**
 * S6-2 real multi-process evidence: independent Owner and Follower processes over
 * a real Unix-socket transport, real SQLite store, real platform kernel lease
 * and real Darwin physical identity.
 *
 * The agent harness process is Seatbelt-restricted here, so the functional
 * process tests use the explicit allowRestricted session mode (the strict
 * positive peer path runs in unrestricted CI/terminal hosts); the restricted
 * refusal is covered by ipc-peer-auth.spec.ts. Windows/Linux real-platform paths
 * remain NOT_RUN for S6-2.
 */

const darwinOnly = it.skipIf(process.platform !== 'darwin')
const FIXTURE = fileURLToPath(new URL('../support/authority-host-child.ts', import.meta.url))
const LOADER = fileURLToPath(new URL('../support/source-loader.mjs', import.meta.url))

type HostConfig = {
  root: string
  endpointDirectory: string
  primaryRoot: string
  store: string
  profileId: string
  run: string
  anchor: string
  bindingEpoch: string
  platform: 'darwin'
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
    this.child = spawn(process.execPath, [...NODE_TS_ARGS, '--import', LOADER, FIXTURE, configPath], {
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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-process-')))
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
    platform: 'darwin',
    allowRestricted: true,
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

describe('S6-2 Authority multi-process', () => {
  darwinOnly('serves a follower process through the authenticated transport with one Authority', async () => {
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

  darwinOnly('takes over after the owner dies and fences the stale follower connection', async () => {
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

  darwinOnly('refuses a process whose Profile is not bound to the Store', async () => {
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
