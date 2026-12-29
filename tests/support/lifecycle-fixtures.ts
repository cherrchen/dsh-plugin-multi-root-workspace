/**
 * Test-only lifecycle fixtures: real Cordis/DSH providers and real Authority
 * host child processes. Never production evidence.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { Context, symbols } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { NODE_SOURCE_ARGS } from './node-ts.ts'
import { SessionStore as Sessions, createTestSession } from './session.ts'
import { startAuthorityTestHost, type AuthorityTestHost } from './authority-host.ts'
import type { Hash, Id, U64 } from '@dsh-plugin-multi-root-workspace/domain'

export type DshNativeWorld = {
  readonly ctx: Context
  readonly fs: unknown
  withdrawFs(): Promise<void>
  readonly sandbox: unknown
  readonly session: { readonly id: string; readonly header: { readonly cwd: string } }
  readonly subprocess?: { spawn(spec: unknown): unknown; spawnTerminal(spec: unknown): unknown }
  readonly ptcRuntime?: { run(spec: unknown): Promise<unknown> }
  dispose(): Promise<void>
}

/** Mount real DSH filesystem, sandbox, projection and session services. */
export async function mountDshNativeWorld(primary: string, options: { context?: Context; sessionId?: string; withSession?: boolean; withProcess?: boolean } = {}): Promise<DshNativeWorld> {
  const ctx = options.context ?? new Context()
  const fibers: Array<{ dispose(): Promise<void> | void }> = []
  try {
    fibers.push(await ctx.plugin(SessionProjectionRegistry))
    fibers.push(await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: primary }))
    const nativeFs = await ctx.plugin(SandboxedFileSystem, { cwd: primary })
    fibers.push(nativeFs)
    fibers.push(await ctx.plugin(LocalSandboxProvider, {}))
    if (options.withProcess === true) {
      const { default: LocalSubprocess } = await import('@deepseek-ai/dsh-subprocess-local')
      fibers.push(await ctx.plugin(LocalSubprocess))
      try {
        const { default: NodePtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime-node')
        fibers.push(await ctx.plugin(NodePtcRuntime, { executionMode: 'persistent-in-memory' }))
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code !== 'ERR_MODULE_NOT_FOUND' && !String((error as Error).message).includes('Cannot find package')) throw error
      }
    }
    let session: DshNativeWorld['session'] = { id: options.sessionId ?? 'session-1', header: { cwd: primary } }
    if (options.withSession !== false) {
      fibers.push(await ctx.plugin(Sessions))
      session = createTestSession(ctx, (options.sessionId ?? 'session-live') as never, {
        meta: { cwd: primary },
      }) as unknown as DshNativeWorld['session']
    }
    const fs = Reflect.get(ctx.fs as object, symbols.original) ?? ctx.fs
    const sandbox = Reflect.get(ctx.sandbox as object, symbols.original) ?? ctx.sandbox
    return {
      ctx,
      async withdrawFs() { await nativeFs.dispose() },
      fs,
      sandbox,
      session,
      ...(options.withProcess === true ? {
        subprocess: (ctx as unknown as { subprocess: { spawn(spec: unknown): unknown; spawnTerminal(spec: unknown): unknown } }).subprocess,
        ptcRuntime: (ctx as unknown as { ptcRuntime: { run(spec: unknown): Promise<unknown> } }).ptcRuntime,
      } : {}),
      async dispose() {
        while (fibers.length > 0) await fibers.pop()?.dispose()
      },
    }
  } catch (error) {
    while (fibers.length > 0) await fibers.pop()?.dispose()
    throw error
  }
}

export type ChildAuthorityConfig = {
  readonly root: string
  readonly endpointDirectory: string
  readonly primaryRoot: string
  readonly store?: string
  readonly profileId?: string
  readonly run?: string
  readonly anchor?: Hash
  readonly bindingEpoch?: U64
  readonly platform?: 'darwin' | 'linux' | 'win32'
  readonly allowRestricted?: boolean
  readonly budgetMs?: number
  readonly fakePhysicalPaths?: readonly string[]
  readonly sessionId?: Id
  readonly sessionEpoch?: Id
  readonly agent?: Id
  readonly policy?: Hash
  readonly cwd?: string
}

export type ChildJsonResult = { id?: number; ok: boolean; value?: unknown; error?: { code?: string; message?: string } }
type ReadyResult = { ready: boolean; role?: string; generation?: string; error?: { code?: string; message?: string } }

const AUTHORITY_CHILD = fileURLToPath(new URL('./authority-host-child.ts', import.meta.url))

/** A real Authority host process with a line protocol over stdin/stdout. */
export class ChildAuthorityHost {
  readonly child: ChildProcessWithoutNullStreams
  readonly ready: Promise<ReadyResult>
  readonly stderr: string[] = []
  private pending = new Map<number, { resolve: (value: ChildJsonResult) => void }>()
  private nextId = 1
  private exited: Promise<number | null>

  constructor(configPath: string) {
    this.child = spawn(process.execPath, [...NODE_SOURCE_ARGS, AUTHORITY_CHILD, configPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    this.child.stderr.on('data', chunk => { this.stderr.push(String(chunk)) })
    this.child.stdin.on('error', () => undefined)
    const exited = Promise.withResolvers<number | null>()
    this.exited = exited.promise
    this.child.once('exit', code => exited.resolve(code))
    const ready = Promise.withResolvers<ReadyResult>()
    this.ready = ready.promise
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => {
      if (line.trim() === '') return
      let parsed: ChildJsonResult & ReadyResult
      try { parsed = JSON.parse(line) as ChildJsonResult & ReadyResult } catch { return }
      if (Object.hasOwn(parsed, 'ready')) { ready.resolve(parsed); return }
      if (typeof parsed.id === 'number') {
        const waiter = this.pending.get(parsed.id)
        if (waiter !== undefined) {
          this.pending.delete(parsed.id)
          waiter.resolve(parsed)
        }
      }
    })
  }

  async send(command: string, args: Record<string, unknown> = {}): Promise<ChildJsonResult> {
    if (this.child.exitCode !== null) return { ok: false, error: { code: 'process-exited', message: 'child already exited' } }
    const id = this.nextId++
    const { promise, resolve, reject } = Promise.withResolvers<ChildJsonResult>()
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reject(new Error('child command timed out: ' + command))
    }, 15_000)
    this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value) } })
    this.child.stdin.write(JSON.stringify({ id, command, args }) + '\n', error => {
      if (error === null || error === undefined) return
      const waiter = this.pending.get(id)
      if (waiter !== undefined) {
        this.pending.delete(id)
        waiter.resolve({ ok: false, error: { code: 'authority-disconnected', message: 'child stopped' } })
      }
    })
    return await promise
  }

  async kill(): Promise<void> {
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
    await this.exited
    for (const waiter of this.pending.values()) waiter.resolve({ ok: false, error: { code: 'process-exited', message: 'child killed' } })
    this.pending.clear()
  }

  async stop(): Promise<void> {
    if (this.child.exitCode === null) {
      await Promise.race([this.send('stop').catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1_500))])
    }
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
    await Promise.race([this.exited, new Promise(resolve => setTimeout(resolve, 1_500))])
    for (const waiter of this.pending.values()) waiter.resolve({ ok: false, error: { code: 'process-exited', message: 'child stopped' } })
    this.pending.clear()
  }
}

export function spawnChildAuthority(base: string, label: string, config: ChildAuthorityConfig): ChildAuthorityHost {
  const configPath = join(base, `authority-${label}.json`)
  writeFileSync(configPath, JSON.stringify({
    ...config,
    platform: config.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'),
    allowRestricted: config.allowRestricted ?? true,
    budgetMs: config.budgetMs ?? 60_000,
  }))
  return new ChildAuthorityHost(configPath)
}

export type LifecycleAuthorityOptions = {
  readonly root: string
  readonly endpointDirectory: string
  readonly primaryRoot: string
  readonly platform?: 'darwin' | 'linux' | 'win32'
  readonly store?: string
  readonly profileId?: string
  readonly run?: string
  readonly anchor?: Hash
  readonly bindingEpoch?: U64
  readonly fakePhysicalPaths?: readonly string[]
  readonly allowRestricted?: boolean
}

export type LifecycleAuthorityHost = AuthorityTestHost

/** Start one real Authority host for lifecycle tests without platform identity flakiness. */
export async function startLifecycleAuthority(options: LifecycleAuthorityOptions): Promise<LifecycleAuthorityHost> {
  return await startAuthorityTestHost({
    root: options.root,
    endpointDirectory: options.endpointDirectory,
    primaryRoot: options.primaryRoot,
    platform: options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'),
    ...(options.store === undefined ? {} : { store: options.store as never }),
    ...(options.profileId === undefined ? {} : { profileId: options.profileId as never }),
    ...(options.run === undefined ? {} : { run: options.run as never }),
    ...(options.anchor === undefined ? {} : { anchor: options.anchor }),
    ...(options.bindingEpoch === undefined ? {} : { bindingEpoch: options.bindingEpoch }),
    allowRestricted: options.allowRestricted ?? true,
    ...(options.fakePhysicalPaths === undefined ? {} : { fakePhysicalPaths: options.fakePhysicalPaths }),
  })
}
