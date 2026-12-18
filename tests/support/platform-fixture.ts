/**
 * Fixtures for the platform adapter suites: private temp roots under the real
 * temporary directory, parent-umask scoping, and child processes that exercise
 * the real Store lease through the production adapter.
 *
 * @module tests/support/platform-fixture
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Hash, Id, Profile, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import type { ProtectedStorePaths } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { NODE_SOURCE_ARGS } from './node-ts.ts'

/** Absolute path of the production platform entry loaded by child fixtures. */
export const PLATFORM_MODULE_PATH = fileURLToPath(new URL('../../packages/adapters/src/platform.ts', import.meta.url))

/** Whether this host is Darwin, where the real physical identity and ACL paths run. */
export const IS_DARWIN = process.platform === 'darwin'

/**
 * Resolve the real temporary directory with symlinked ancestors removed.
 * @returns the canonical temporary directory.
 */
export function canonicalTmpdir(): string {
  return realpathSync.native(process.env.DSH_AUTHORITY_FIXTURE_ROOT ?? tmpdir())
}

let fixtureSequence = 0

/** One private temp fixture under the canonical temporary directory. */
export interface PlatformFixture {
  /** Canonical fixture directory, 0700 and owned by this process. */
  readonly base: string
  /** Protected root path inside the fixture (usually not created yet). */
  readonly root: string
  /** StoreId used by the fixture's Profile and lease. */
  readonly store: StoreId
  /** Profile requesting that Store. */
  readonly profile: Profile
  /** Non-expiring budget for lease and physical identity calls. */
  readonly budget: Budget
  /** Protected paths derived for this fixture's root and Store. */
  paths(): ProtectedStorePaths
  /** Remove the whole fixture tree. */
  dispose(): void
}

/**
 * Allocate a canonical temp fixture with a Profile and budget.
 * @param label - short label embedded in the temp directory name.
 * @returns the fixture; dispose removes its tree.
 */
export function createPlatformFixture(label: string): PlatformFixture {
  fixtureSequence += 1
  const base = realpathSync.native(mkdtempSync(join(canonicalTmpdir(), 'mrw-platform-' + label + '-')))
  const store = ('store-fixture-' + label + '-' + String(fixtureSequence)) as StoreId
  const profile: Profile = {
    id: 'profile-fixture-1' as Id,
    store,
    bindingEpoch: '1' as U64,
    anchor: 'a'.repeat(64) as Hash,
    run: 'run-fixture-1' as Id,
  }
  const root = join(base, 'protected')
  return {
    base,
    root,
    store,
    profile,
    budget: { signal: new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY },
    paths: () => {
      const digest = createHash('sha256').update(store, 'utf8').digest('hex')
      const directory = join(root, 'stores', 'store-' + digest)
      const identityDirectory = join(root, 'identity')
      return {
        directory,
        database: join(directory, 'registry.sqlite'),
        lease: join(directory, 'store.lease'),
        identityDirectory,
        identityDatabase: join(identityDirectory, 'identity.sqlite'),
        installKey: join(identityDirectory, 'install.key'),
      }
    },
    dispose: () => {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

/**
 * Run asynchronous work while the parent process has a specific umask, then restore it.
 * @param umask - umask to set for the duration of the call.
 * @param run - asynchronous body executed under that umask.
 * @returns the body result and the observed umask before and after the body.
 */
export async function withParentUmask<T>(umask: number, run: () => Promise<T>): Promise<{ result: T; before: number; during: number; after: number }> {
  const before = process.umask()
  process.umask(umask)
  try {
    const during = process.umask()
    const result = await run()
    const after = process.umask()
    return { result, before, during, after }
  } finally {
    process.umask(before)
  }
}

const LEASE_CHILD_SOURCE = [
  "import { pathToFileURL } from 'node:url'",
  'const config = JSON.parse(process.argv[2] ?? "{}")',
  'const { createPlatformLeaseProvider } = await import(pathToFileURL(config.modulePath).href)',
  'const provider = createPlatformLeaseProvider({',
  '  directory: config.directory,',
  '  store: config.store,',
  '  ...(config.ownerInstance === undefined ? {} : { ownerInstance: config.ownerInstance }),',
  '  ...(config.leaseNonce === undefined ? {} : { leaseNonce: config.leaseNonce }),',
  '})',
  'const profile = { id: "profile-child", store: config.store, bindingEpoch: "1", anchor: "0".repeat(64), run: "run-child" }',
  'const budget = { signal: new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY }',
  'const acquired = await provider.acquire(profile, budget)',
  'if (!acquired.ok) {',
  '  process.stdout.write(JSON.stringify({ status: "refused", code: acquired.error.code, message: acquired.error.message }) + "\\n")',
  '  process.exit(0)',
  '}',
  'const lease = acquired.value',
  'if (config.mode === "try") {',
  '  process.stdout.write(JSON.stringify({ status: "acquired", pid: process.pid, ownerInstance: lease.ownerInstance, leaseNonce: lease.leaseNonce }) + "\\n")',
  '  await lease.dispose()',
  '  process.exit(0)',
  '}',
  'process.stdout.write(JSON.stringify({ status: "ready", pid: process.pid, ownerInstance: lease.ownerInstance, leaseNonce: lease.leaseNonce, hold: lease.assertHeld().ok }) + "\\n")',
  'await new Promise<void>((resolve) => {',
  '  process.stdin.resume()',
  '  process.stdin.on("end", () => resolve())',
  '  process.stdin.on("error", () => resolve())',
  '})',
  'await lease.dispose()',
  'process.stdout.write(JSON.stringify({ status: "released", pid: process.pid }) + "\\n")',
].join('\n')

interface ChildConfig {
  readonly modulePath: string
  readonly directory: string
  readonly store: string
  readonly mode?: 'hold' | 'try'
  readonly ownerInstance?: string
  readonly leaseNonce?: string
}

/** A spawned child that talks to the production lease adapter. */
export interface LeaseChild {
  /** The underlying child process. */
  readonly child: ChildProcess
  /** First JSON status line emitted by the child. */
  readonly status: Promise<Record<string, unknown>>
  /** Resolves with the exit outcome once the child exits. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  /** Stderr text collected so far. */
  stderr(): string
  /** Wait for exit, returning code and signal. */
  wait(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  /** Close stdin so a holding child releases and exits; kill it if it does not exit promptly. */
  stop(): Promise<void>
}

function spawnLeaseChild(fixture: PlatformFixture, config: ChildConfig): LeaseChild {
  // The generated child lives outside the repository's `"type": "module"`
  // package scope; `.mts` makes top-level await ESM under Node 26's tsx loader.
  const scriptPath = join(fixture.base, 'lease-child.mts')
  writeFileSync(scriptPath, LEASE_CHILD_SOURCE, { mode: 0o600 })
  const child = spawn(process.execPath, [...NODE_SOURCE_ARGS, scriptPath, JSON.stringify(config)], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const errors: Buffer[] = []
  child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk))
  let buffer = ''
  const lines: string[] = []
  let resolveFirst: (value: Record<string, unknown>) => void
  let rejectFirst: (reason: Error) => void
  const status = new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
    resolveFirst = resolvePromise
    rejectFirst = rejectPromise
  })
  const stdoutWaiters: Array<() => void> = []
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (typeof parsed === 'object' && parsed !== null) {
          lines.push(line)
          if (lines.length === 1) resolveFirst(parsed as Record<string, unknown>)
        }
      } catch {
        /* non-JSON diagnostic output is ignored here; stderr carries failures */
      }
    }
    for (const waiter of stdoutWaiters.splice(0)) waiter()
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
    child.once('exit', (code, signal) => resolvePromise({ code, signal }))
  })
  child.once('exit', (code, signal) => {
    if (lines.length === 0) {
      rejectFirst(new Error('lease child exited before reporting status (code=' + String(code) + ', signal=' + String(signal) + '): ' + Buffer.concat(errors).toString('utf8').slice(0, 800)))
    }
  })
  child.once('error', (error) => {
    rejectFirst(error)
  })
  const timeout = setTimeout(() => {
    if (lines.length === 0) rejectFirst(new Error('lease child did not report status in time: ' + Buffer.concat(errors).toString('utf8').slice(0, 800)))
  }, 20_000)
  timeout.unref()
  void status.then(() => clearTimeout(timeout), () => clearTimeout(timeout))
  return {
    child,
    status,
    exited,
    stderr: () => Buffer.concat(errors).toString('utf8'),
    wait: () => exited,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.stdin?.end()
      const done = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>(resolvePromise => setTimeout(() => resolvePromise(false), 5_000)),
      ])
      if (!done) {
        child.kill('SIGKILL')
        await exited
      }
    },
  }
}

/**
 * Spawn a child that holds the Store lease until stdin closes or it is killed.
 * @param fixture - temp fixture whose base receives the generated child script.
 * @param options - optional fixed ownerInstance and leaseNonce.
 * @returns the child handle with its ready status and exit promises.
 */
export async function startLeaseHolder(fixture: PlatformFixture, options: { readonly ownerInstance?: string; readonly leaseNonce?: string } = {}): Promise<LeaseChild & { readonly state: Record<string, unknown> }> {
  const handle = spawnLeaseChild(fixture, {
    modulePath: PLATFORM_MODULE_PATH,
    directory: fixture.paths().directory,
    store: fixture.store,
    mode: 'hold',
    ...(options.ownerInstance === undefined ? {} : { ownerInstance: options.ownerInstance }),
    ...(options.leaseNonce === undefined ? {} : { leaseNonce: options.leaseNonce }),
  })
  const state = await handle.status
  return { ...handle, state }
}

/**
 * Run a one-shot child attempt to acquire the lease and report its outcome.
 * @param fixture - temp fixture whose base receives the generated child script.
 * @returns the child's JSON status (acquired or refused with code).
 */
export async function attemptLeaseInChild(fixture: PlatformFixture): Promise<Record<string, unknown>> {
  const handle = spawnLeaseChild(fixture, {
    modulePath: PLATFORM_MODULE_PATH,
    directory: fixture.paths().directory,
    store: fixture.store,
    mode: 'try',
  })
  const status = await handle.status
  await handle.wait()
  return status
}
