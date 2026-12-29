import { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type, release } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as platform from '@dsh-plugin-multi-root-workspace/adapters/platform'
import type { Anchored } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installProfile, openInstalledSupervisor } from '../../src/production/launcher.ts'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'

const install = sha256Hex('install')
const coreDigest = sha256Hex('core')
const overlayDigest = sha256Hex('overlay')

async function fixture() {
  ensureWindowsUserOwner()
  const base = authorityFixtureDirectory('owner')
  const ctx = new Context()
  onTestFinished(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    rmSync(base, { recursive: true, force: true })
  })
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
  ctx.provide('profileContext', { dir } as never)
  await installProfile(ctx, options)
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

  return { cold, dir, original: join(base, 'original') }
}

it('distinguishes a prevented rename from a lost Profile binding', async () => {
  const { cold, dir, original } = await fixture()
  const before = statSync(dir, { bigint: true })
  let replace = false
  const supervisor = await openInstalledSupervisor({
    ...cold,
    readVerifiedCatalog() {
      if (replace) {
        replace = false
        renameSync(dir, original)
        mkdirSync(dir, { mode: 0o700 })
      }
      return cold.readVerifiedCatalog()
    },
  })
  const windows = process.platform === 'win32'
  try {
    replace = true
    if (windows) {
      expect(() => supervisor.start()).toThrow(expect.objectContaining({
        syscall: 'rename', path: dir, dest: original, code: expect.stringMatching(/^(?:EBUSY|EPERM|EACCES)$/u),
      }))
      expect(existsSync(original)).toBe(false)
      expect(statSync(dir, { bigint: true })).toMatchObject({ dev: before.dev, ino: before.ino })
      const child = supervisor.start()
      expect(await child.ready).toBe(true)
      expect(await child.stop()).toBe(true)
    } else {
      expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
      rmSync(dir, { recursive: true })
      renameSync(original, dir)
      expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
    }
    expect(replace).toBe(false)
  } finally { await supervisor.close() }

  if (windows) {
    // The denied move did not invalidate the installed binding. Reopen before
    // any real rename, without running the one-shot installed child twice.
    const unchanged = await openInstalledSupervisor(cold)
    await unchanged.close()
  }
  renameSync(dir, original)
  mkdirSync(dir, { mode: 0o700 })
  await expect(openInstalledSupervisor(cold)).rejects.toThrow('installation-continuity-unknown')
  rmSync(dir, { recursive: true })
  renameSync(original, dir)
  expect(statSync(dir, { bigint: true })).toMatchObject({ dev: before.dev, ino: before.ino })
  if (windows) {
    // The original NTFS object is back, but the rename changed its USN.
    await expect(openInstalledSupervisor(cold)).rejects.toThrow('installation-continuity-unknown')
    return
  }
  const recovered = await openInstalledSupervisor(cold)
  try {
    const child = recovered.start()
    expect(await child.ready).toBe(true)
    expect(await child.stop()).toBe(true)
  } finally { await recovered.close() }
}, 60_000)

it('rechecks a throwing second catalog read and drains the existing child without a clean receipt', async () => {
  const { cold, dir, original } = await fixture()
  const legacy = join(cold.legacyRoot, 'multi_root_workspace.json')
  let reads = 0
  let armed = false
  const supervisor = await openInstalledSupervisor({
    ...cold,
    readVerifiedCatalog() {
      if (armed && ++reads === 2) {
        if (process.platform === 'win32') writeFileSync(legacy, '{}', { flag: 'wx' })
        else {
          renameSync(dir, original)
          mkdirSync(dir, { mode: 0o700 })
        }
        throw new Error('catalog-interrupted')
      }
      return cold.readVerifiedCatalog()
    },
  })
  try {
    const child = supervisor.start()
    expect(await child.ready).toBe(true)
    armed = true
    expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
    expect(reads).toBe(2)
    if (process.platform === 'win32') rmSync(legacy)
    else {
      rmSync(dir, { recursive: true })
      renameSync(original, dir)
    }
    expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
    expect(reads).toBe(2)
    const draining = supervisor.close()
    expect(supervisor.close()).toBe(draining)
    await expect(draining).rejects.toThrow('retirement-incomplete')
    expect(await child.exited).toBe(false)
    const retry = supervisor.close()
    expect(retry).not.toBe(draining)
    expect(supervisor.close()).toBe(retry)
    await retry
    expect(() => supervisor.start()).toThrow('supervisor-closing')
  } finally { await supervisor.close() }
}, 60_000)

// Simulate a close error after the real platform has consumed its descriptor.
// Frozen platform handles retain their identity for physical comparisons.
function failRelease() {
  const create = platform.createPhysicalIdentity
  const failure = new Error('release-failed')
  const release = vi.fn(() => { throw failure })
  let armed = false
  vi.spyOn(platform, 'createPhysicalIdentity').mockImplementation(options => {
    const adapter = create(options)
    const originals = new WeakMap<Anchored, Anchored>()
    return {
      ...adapter,
      async pin(candidate, budget) {
        const result = await adapter.pin(candidate, budget)
        if (!result.ok) return result
        const held = result.value
        const wrapped = { ...held, async dispose() {
          await held.dispose()
          if (armed) release()
        } }
        originals.set(wrapped, held)
        return { ok: true, value: wrapped }
      },
      compare: (held, digest) => adapter.compare(originals.get(held) ?? held, digest),
    }
  })
  return { failure, release, arm() { armed = true } }
}

it('retains an unknown release result without retrying the descriptor', async () => {
  const { cold } = await fixture()
  const fault = failRelease()
  const supervisor = await openInstalledSupervisor(cold)
  fault.arm()
  const closed = supervisor.close()
  expect(supervisor.close()).toBe(closed)
  await expect(closed).rejects.toMatchObject({ message: 'retirement-incomplete', cause: fault.failure })
  expect(supervisor.close()).toBe(closed)
  await expect(supervisor.close()).rejects.toThrow('retirement-incomplete')
  expect(fault.release).toHaveBeenCalledTimes(1)
  expect(() => supervisor.start()).toThrow('supervisor-closing')
}, 60_000)

it('retains the opening cause and the failed release together', async () => {
  const { cold } = await fixture()
  const fault = failRelease()
  const first = new Error('inspection-interrupted')
  await expect(openInstalledSupervisor({
    ...cold,
    inspect() {
      fault.arm()
      throw first
    },
  })).rejects.toMatchObject({ message: 'retirement-incomplete', cause: first, errors: [first, fault.failure] })
  expect(fault.release).toHaveBeenCalledTimes(1)
}, 60_000)
