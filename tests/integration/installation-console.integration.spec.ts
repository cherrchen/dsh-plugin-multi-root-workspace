/**
 * Real operator-console traversal on a real isolated medium: the console's
 * init verb delegates to the genuine private installProfile (real SQLite
 * reservation journal, real retired Authority startup), reports
 * activation-required, then a second context in the same test process
 * activates through the genuine cold openInstalledSupervisor with a real
 * supervised Native child process ready. Only the TTY is simulated; the
 * approval and capability catalog below are synthetic test fixtures, never
 * production trust.
 */
import { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type, release } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installProfile, openInstalledSupervisor } from '../../src/production/launcher.ts'
import { runInstallationConsole, type InstallationConsoleOptions } from '../../src/production/installation-console.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'

// Simulated TTY: a scripted prompt queue plus isTTY overrides. An unscripted
// question echoes its own one-use code so the console's activate prompt
// completes without a real operator terminal.
const prompts = vi.hoisted(() => ({
  questions: [] as string[],
  answers: [] as string[],
}))
vi.mock('node:readline/promises', () => ({
  createInterface: () => {
    const listeners = new Map<string, () => void>()
    return {
      once: (event: string, fn: () => void) => { listeners.set(event, fn) },
      close: () => { listeners.get('close')?.() },
      question: async (text: string, options?: { signal?: AbortSignal }) => {
        prompts.questions.push(text)
        if (options?.signal?.aborted) throw new Error('aborted')
        const answer = prompts.answers.shift()
        if (answer !== undefined) return answer
        return /请输入 ([0-9a-f]{8})/u.exec(text)?.[1] ?? ''
      },
    }
  },
}))

const ttyDescriptors = new Map<object, PropertyDescriptor | undefined>()
function fakeTty(value: boolean | undefined) {
  for (const stream of [process.stdin, process.stderr]) {
    if (!ttyDescriptors.has(stream)) ttyDescriptors.set(stream, Object.getOwnPropertyDescriptor(stream, 'isTTY'))
    Object.defineProperty(stream, 'isTTY', { value, configurable: true })
  }
}

let base = ''
const cleanups: Array<() => Promise<void> | void> = []

beforeEach(() => {
  base = authorityFixtureDirectory('owner')
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  prompts.questions.length = 0
  prompts.answers.length = 0
  for (const [stream, descriptor] of ttyDescriptors) {
    if (descriptor === undefined) delete (stream as { isTTY?: boolean }).isTTY
    else Object.defineProperty(stream, 'isTTY', descriptor)
  }
  ttyDescriptors.clear()
})

const install = sha256Hex('install')
const coreDigest = sha256Hex('core')
const overlayDigest = sha256Hex('overlay')

function installationContext(dir: string) {
  const ctx = new Context()
  ctx.provide('profileContext', { dir } as never)
  ctx.provide('multiRootCompat', {} as never)
  cleanups.push(async () => { await ctx.fiber.dispose().catch(() => undefined) })
  return ctx
}

describe('operator console on a real isolated medium', () => {
  it('completes a real fresh install through the console and cold-starts Native from a new process context', async () => {
    ensureWindowsUserOwner()
    fakeTty(true) // simulated TTY; no real operator terminal is attached.
    const dir = join(base, 'primary')
    const endpointDirectory = join(base, 'ipc')
    const legacy = join(base, 'legacy')
    const root = join(base, 'store')
    const outside = join(base, 'additional')
    for (const path of [dir, endpointDirectory, legacy, outside]) mkdirSync(path, { mode: 0o700 })
    // Synthetic test-only approval; the real installer still runs every
    // verified check and the real SQLite reservation journal underneath it.
    const options = {
      host: 'cli' as const, dir, root, legacyRoot: legacy, endpointDirectory, maxAdditionalRoots: 2,
      config: sha256Hex('config'), health: sha256Hex('health'),
      budget: { signal: AbortSignal.timeout(60_000), deadlineMonoMs: performance.now() + 60_000 },
      inspect: () => ({ install, coreDigest, overlayDigest, artifact: sha256Hex('cli'), exclusion: sha256Hex('controlled') }),
      authorize: ({ operation }: { operation: string }) => ({
        kind: 'fresh' as const, operation: operation as never, verifyNoLegacy: () => true,
      }),
    }
    // init: the console delegates to the real private installer, which stages,
    // consumes and disposes the Authority inside its own finally.
    const installCtx = installationContext(dir)
    prompts.answers.push('init')
    const initConsole: InstallationConsoleOptions = {
      dir, legacyRoot: legacy, host: 'cli', install, signal: options.budget.signal,
      current: () => true,
      installProfile: () => installProfile(installCtx, options),
      openSupervisor: () => { throw new Error('not opened for init') },
    }
    const installed = await runInstallationConsole(installCtx, initConsole)
    expect(installed).toEqual({ verb: 'init', outcome: 'activation-required' })
    // The real installer's finally left exactly one consumed, retired startup.
    const startup = installedAuthority(installCtx)
    expect(startup).toBeDefined()
    expect(startup!.retired).toBe(true)
    expect(startup!.consumed).toBe(true)
    expect(startup!.host).toBeUndefined()
    expect(startup!.launch.installation?.kind).toBe('fresh')
    expect(startup!.launch.install).toBe(install)

    // Synthetic verified catalog fixture for the real cold-start check;
    // identical construction to the lifecycle suite's installed variant.
    const artifact = sha256Hex('cli')
    const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
    const context = {
      id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
      packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: 'fixture',
      os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
      node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
      adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
    }
    const { stableJson, defaultDefinitions, defaultRequirements } =
      await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
    const requirements = (defaultRequirements() as Array<{ operation: string; all: string[]; extra: { require: string[] }[] }>)
      .filter(row => ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive']
        .includes(row.operation))
    const definitions = (defaultDefinitions() as Array<{ id: string; kind: string }>)
      .filter(def => def.kind === 'mandatory' ||
        requirements.some(row => row.all.includes(def.id)) ||
        requirements.some(row => row.extra.some(item => item.require.includes(def.id))))
    const caps = definitions.map(def => def.id)
    const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
      caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
    const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
      rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
    const bytes = stableJson(catalog) as string
    const evidencePin = { packageName: context.packageName, version: context.version, dsh,
      provider: context.provider, runtime: context.runtime, adapter: context.adapter,
      catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
    const entry = fileURLToPath(new URL('../support/lifecycle-child.ts', import.meta.url))
    const args = [base, 'native-fixture', outside, 'installed']
    const execArgv = [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href]
    const program = sha256Hex(canonicalJson({ entry, args, execArgv,
      content: createHash('sha256').update(readFileSync(entry)).digest('hex'), executable: process.execPath }))
    const cold = {
      ...options, entry, args, execArgv, confirm: async () => true,
      inspect: () => ({ ...options.inspect(), evidencePin, program }),
      readVerifiedCatalog: () => bytes,
    }

    // activate: a second Context in the same test process sees no staged
    // Authority; the console's one-use code admits the real cold open and a
    // real spawned supervised Native child.
    const activateCtx = installationContext(dir)
    prompts.answers.push('activate')
    const activateConsole: InstallationConsoleOptions = {
      dir, legacyRoot: legacy, host: 'cli', install, signal: options.budget.signal,
      current: () => true,
      installProfile: () => { throw new Error('not installed twice') },
      openSupervisor: () => openInstalledSupervisor(cold as never),
    }
    const activated = await runInstallationConsole(activateCtx, activateConsole)
    try {
      expect(activated.verb).toBe('activate')
      expect(activated.outcome).toBe('started')
      expect(await activated.session?.ready).toBe(true)
      // Clean supervised exit is asserted, never swallowed.
      expect(await activated.session?.stop()).toBe(true)
    } finally {
      // close runs even when stop or an assertion above failed; its own
      // failure propagates instead of being swallowed.
      await activated.supervisor?.close()
    }
  }, 60_000)
})
