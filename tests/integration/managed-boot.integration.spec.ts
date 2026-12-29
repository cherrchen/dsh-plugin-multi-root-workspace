import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { bootMedia } from '../support/managed-boot-media.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { installProfile, openInstalledSupervisor } from '../../src/production/launcher.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { asHash, asId, asU64 } from '../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'

const cleanups: Array<() => void> = []
let base: string

beforeEach(() => {
  base = authorityFixtureDirectory('owner')
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const install = asHash('1'.repeat(64))
const coreDigest = asHash('2'.repeat(64))
const overlayDigest = asHash('3'.repeat(64))
async function installCli(artifact: ReturnType<typeof asHash>) {
  ensureWindowsUserOwner()
  const dir = join(base, 'primary')
  const endpointDirectory = join(base, 'ipc')
  const legacy = join(base, 'legacy')
  const root = join(base, 'store')
  for (const path of [dir, endpointDirectory, legacy]) mkdirSync(path, { mode: 0o700 })
  const ctx = new Context()
  ctx.provide('profileContext', { dir } as never)
  const options = {
    host: 'cli' as const, dir, root, legacyRoot: legacy, endpointDirectory, maxAdditionalRoots: 2,
    config: sha256Hex('config'), health: sha256Hex('health'),
    budget: { signal: AbortSignal.timeout(60_000), deadlineMonoMs: performance.now() + 60_000 },
    inspect: () => ({ install, coreDigest, overlayDigest, artifact, exclusion: sha256Hex('controlled') }),
    authorize: ({ operation }: { operation: ReturnType<typeof asId> }) => ({
      kind: 'fresh' as const, operation, verifyNoLegacy: () => true,
    }),
  }
  const { reservation: plan } = await installProfile(ctx, options)
  return { options, plan, root, legacy, endpointDirectory }
}

const mediaLabel = process.env.DSH_TEST_BOOT_MEDIA
describe(mediaLabel ? 'packed DSH boot ' + mediaLabel : 'private DSH boot', () => {
  it.each([
    'missing', 'swapped', 'foreign', 'start-failure', 'revoked', 'success',
    'port-absent', 'port-cancel', 'port-swap', 'port-lost', 'port-mismatch', 'port-error', 'port-approved', 'port-late', 'port-lookup-late', 'port-revision',
  ])('supervises %s', async variant => {
    const media = mediaLabel === undefined ? undefined : await bootMedia(mediaLabel, cleanups)
    const artifact = media ? asHash(media.sha256) : sha256Hex('cli')
    const installed = await installCli(artifact)
    const { plan, root } = installed
    const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
    const context = {
      id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
      packageName: media?.name ?? '@dsh-electron/dsh-plugin-multi-root-workspace', version: media?.version ?? 'fixture',
      os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
      node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
      adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
    }
    const { stableJson, defaultDefinitions, defaultRequirements } =
      await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
    const requirements = defaultRequirements().filter((r: { operation: string }) =>
      ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree'].includes(r.operation) ||
      (variant === 'success' && r.operation === 'bash'))
    const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
      requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
      requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
    const caps = definitions.map((def: { id: string }) => def.id) as string[]
    const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
      caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
    const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
      rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
    const overlay = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('overlay') }
    catalog.contexts.push(overlay)
    proof.contexts.push(overlay.id)
    for (const rule of catalog.rules) rule.contexts.push(overlay.id)
    const bytes: string = stableJson(catalog)
    const evidencePin = { packageName: context.packageName, version: context.version, dsh,
      provider: context.provider, runtime: context.runtime, adapter: context.adapter,
      catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
    const version = asU64('3')
    let confirmed = false
    const launch = {
      entry: fileURLToPath(new URL('../support/managed-boot-child.ts', import.meta.url)),
      args: [base, variant, ...(media ? [media.url, media.expected] : [])],
      execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
      confirm: async () => true,
      readVerifiedCatalog: () => bytes,
    }
    const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
      content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
    const cold = {
      desiredEnhancedVersion: () => version,
      confirmRestart: async () => confirmed,
      ...installed.options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
      inspect: () => ({ ...installed.options.inspect(), evidencePin, program,
        enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
          certification: sha256Hex(canonicalJson(overlay)) } }),
      readVerifiedCatalog: launch.readVerifiedCatalog,
    }

    const supervisor = media && variant.startsWith('port-')
      ? await media.open(cold, plan)
      : await openInstalledSupervisor(cold)
    try {
      const child = supervisor.start()
      if (variant.startsWith('port-')) {
        const committed = ['port-approved', 'port-lookup-late', 'port-revision'].includes(variant)
        const ready = await child.ready
        if (ready) expect(await child.stop()).toBe(true)
        expect(existsSync(join(base, 'reviewed'))).toBe(variant !== 'port-absent')
        expect(existsSync(join(base, 'queried'))).toBe(committed)
        expect(existsSync(join(base, 'checked'))).toBe(true)
        expect(ready).toBe(!['port-swap', 'port-lost', 'port-late', 'port-lookup-late'].includes(variant))
        expect(existsSync(join(base, 'released-native'))).toBe(true)
        const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
        try {
          for (const table of ['commits', 'member', 'receipt']) {
            expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(committed ? 1 : 0)
          }
        } finally { db.close() }
        return
      }
      if (variant !== 'success') {
        expect(await child.ready).toBe(false)
        expect(existsSync(join(base, 'started-native'))).toBe(false)
        expect(existsSync(join(base, 'released-native'))).toBe(variant !== 'missing')
        expect(existsSync(join(base, 'entered-native'))).toBe(variant === 'start-failure' || variant === 'revoked')
        return
      }
      expect(await child.ready).toBe(true)
      const until = Date.now() + 60_000
      await expect(supervisor.activateEnhanced(child.run, version, until)).rejects.toThrow('confirmation-required')
      confirmed = true
      const intent = await supervisor.request(child.run, version, until)
      expect(() => supervisor.start(intent)).toThrow('intent-not-claimable')
      expect(await child.stop()).toBe(true)
      const successor = supervisor.start(intent)
      const ready = await successor.ready
      expect(ready).toBe(true)
      expect(await successor.stop()).toBe(true)
      for (const mode of ['native', 'enhanced']) {
        expect(existsSync(join(base, 'started-' + mode))).toBe(true)
        if (process.platform === 'darwin' && dsh === '0.2.3-alpha.4') {
          expect(readFileSync(join(base, 'primary', 'bash-' + mode), 'utf8')).toBe(mode)
          expect(existsSync(join(base, 'denied-' + mode))).toBe(false)
          expect(existsSync(join(base, 'preserved-' + mode))).toBe(true)
          expect(existsSync(join(base, 'drained-' + mode))).toBe(true)
        }
        expect(existsSync(join(base, 'released-' + mode))).toBe(true)
      }
      const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
      try {
        const run = db.prepare('SELECT phase FROM host_run WHERE run=?')
        expect(run.get(child.run)?.phase).toBe('retired')
        expect(run.get(successor.run)?.phase).toBe('retired')
      } finally { db.close() }
    } finally {
      await supervisor.close()
      if (media) {
        expect(media.current()).toBe(true)
        const modes = variant === 'success' ? ['native', 'enhanced'] : ['native']
        for (const mode of modes) {
          expect(readFileSync(join(base, 'loaded-' + mode), 'utf8')).toBe(media.expected)
        }
      }
    }
  }, 60_000)
})
