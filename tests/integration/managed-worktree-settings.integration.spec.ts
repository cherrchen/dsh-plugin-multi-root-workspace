/**
 * WSET managed-switch lifecycle through the REAL production load path: the
 * child forks under `openLaunchSupervisor`/`openInstalledSupervisor`, runs the
 * genuine `serveInheritedHost` → `openInheritedHost` → `openSupervised` chain
 * and mounts a real cordis Loader whose `multi-root-worktrees` row entry is
 * the live switch. No `ctx.provide('settings')` fixture and no test-side
 * `installWorktreeSettings` call fakes the wiring.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  authorityStorePaths, planProfileInstallation, provisionAuthorityStore,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { openLaunchSupervisor } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { primaryKey } from '../../src/roots.ts'
import { SIDECAR_DIRECTORY, sidecarPath } from '../../src/worktrees/sidecar.ts'
import { observeInstallationMedium } from '../../src/production/legacy-source.ts'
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

function must<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

const install = asHash('1'.repeat(64))
const coreDigest = asHash('2'.repeat(64))
const overlayDigest = asHash('3'.repeat(64))
const artifact = sha256Hex('cli')

async function provisionCli() {
  ensureWindowsUserOwner()
  const primary = join(base, 'primary')
  const endpointDirectory = join(base, 'ipc')
  const root = join(base, 'store')
  for (const path of [primary, endpointDirectory]) mkdirSync(path, { mode: 0o700 })
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60_000 }
  const plan = must(await planProfileInstallation(primary, budget))
  const legacy = join(base, 'legacy')
  const oldLock = join(legacy, 'multi_root_workspace.lock')
  const lease = await RegistryAuthorityLease.acquire(oldLock)
  try {
    const observed = observeInstallationMedium(legacy)
    must(await provisionAuthorityStore({ root, budget, ...plan, medium: observed.digest,
      verifyInstallation: () => observed.current() && lease.isCurrent() }))
  } finally { await lease.release() }
  return { plan, root, endpointDirectory, oldLock, legacy }
}

async function installCli() {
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

function linkedRepo() {
  const primary = join(base, 'primary')
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: primary })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: primary })
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked', join(base, 'linked')], { cwd: primary })
}

const worktreeMarkers = ['installed', 'default-off', 'enabled', 'disabled', 'rotated', 'duplicate']

describe('WSET managed worktree switch lifecycle', () => {
  it.each(['wset-drop-silent', 'wset-source-unbound', 'wset-source-root', 'wset-source-bundle', 'wset-native-after', 'wset-drop-settings', 'wset-drop-config-editor', 'wset-drop-multi-root-worktrees',
    'wset-native-before', 'wset-native', 'wset-native-seam', 'wset-native-foreign', 'wset-native-missing', 'wset-native-nocap'])(
    'serves the real managed Native switch contract (%s)', async variant => {
      const { plan, root, endpointDirectory } = await provisionCli()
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
      const requirements = defaultRequirements().filter((r: { operation: string }) =>
        (['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive'].includes(r.operation) ||
          (variant !== 'wset-native-nocap' && r.operation === 'worktree')))
      const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
        requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
        requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
      const caps = definitions.map((def: { id: string }) => def.id) as string[]
      const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
        caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
      const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
        rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
      const bytes: string = stableJson(catalog)
      const evidencePin = { packageName: context.packageName, version: context.version, dsh,
        provider: context.provider, runtime: context.runtime, adapter: context.adapter,
        catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
      const launch = {
        root: base, profile: plan.profile, host: 'cli' as const,
        entry: fileURLToPath(new URL('../support/managed-worktree-settings-child.ts', import.meta.url)),
        args: [base, variant],
        execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
        authorityAddress: { root, endpointDirectory, locator: plan.locator, config: sha256Hex('config'), health: sha256Hex('health') },
        inspect: () => ({ install, coreDigest, overlayDigest, artifact, evidencePin }),
        readVerifiedCatalog: () => bytes,
        confirm: async () => true,
      }
      if (variant === 'wset-native' || variant === 'wset-native-before' ||
        variant === 'wset-native-after' || variant.startsWith('wset-drop-')) linkedRepo()
      const supervisor = await openLaunchSupervisor(launch)
      try {
        const child = supervisor.start()
        const observe = () => {
          const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
          try {
            return db.prepare('SELECT phase, length(retirement_proof) AS proof FROM host_run WHERE run=?').get(child.run)
          } finally { db.close() }
        }
        const ready = await child.ready
        const diagnose = () => {
          const worldBuilt = existsSync(join(base, 'wset-world-native'))
          for (const name of ['wset-child-error-native', 'wset-stage-error-native', 'wset-ready-failure-native']) {
            const path = join(base, name)
            if (existsSync(path)) return readFileSync(path, 'utf8')
          }
          return worldBuilt ? 'openInheritedHost stage' : 'before world build'
        }
        expect(ready, 'child start failed: ' + diagnose().slice(0, 2400)).toBe(true)
        if (variant === 'wset-native') {
          for (const name of worktreeMarkers) expect(existsSync(join(base, `wset-${name}-native`)), name).toBe(true)
        } else if (variant === 'wset-native-after' || variant.startsWith('wset-drop-')) {
          expect(existsSync(join(base, 'wset-invalidated-native'))).toBe(true)
        } else if (variant === 'wset-native-before') {
          expect(existsSync(join(base, 'wset-conflict-off-native'))).toBe(true)
        } else if (variant.startsWith('wset-source-')) {
          expect(existsSync(join(base, 'wset-source-off-native'))).toBe(true)
        } else if (variant === 'wset-native-seam') {
          for (const name of ['seam-blocked', 'seam-off']) expect(existsSync(join(base, `wset-${name}-native`)), name).toBe(true)
        } else if (variant === 'wset-native-foreign') {
          expect(existsSync(join(base, 'wset-foreign-off-native'))).toBe(true)
        } else if (variant === 'wset-native-missing') {
          expect(existsSync(join(base, 'wset-missing-off-native'))).toBe(true)
        } else {
          expect(existsSync(join(base, 'wset-default-off-native'))).toBe(true)
          expect(existsSync(join(base, 'wset-nocap-denied-native'))).toBe(true)
        }
        expect(readFileSync(join(base, 'primary', 'dispatch.txt'), 'utf8')).toBe('isolated')
        expect(await child.stop(), 'managed child did not retire cleanly').toBe(true)
        expect(existsSync(join(base, 'wset-released-native'))).toBe(true)
        expect(observe()).toMatchObject({ phase: 'retired' })
        if (variant === 'wset-native') {
          const successor = supervisor.start()
          const ready = await successor.ready
          const failure = join(base, 'wset-ready-failure-successor')
          expect(ready, existsSync(failure) ? readFileSync(failure, 'utf8') : 'Native restart').toBe(true)
          for (const name of ['installed', 'persisted', 'disabled', 'rotated', 'duplicate']) {
            expect(existsSync(join(base, `wset-${name}-successor`)), name).toBe(true)
          }
          expect(await successor.stop()).toBe(true)
          expect(existsSync(join(base, 'wset-released-successor'))).toBe(true)
        }
      } finally { await supervisor.close() }
    }, 60_000)

  it('serves the same persisted lifecycle in a managed Enhanced successor', () => checkSuccessor('cli'), 120_000)

  it.each(['cli-only', 'shared'] as const)(
    'keeps a Web Native Follower read-only beside the CLI Enhanced Owner (%s)', checkSuccessor, 120_000)

  async function checkSuccessor(variant: 'cli' | 'cli-only' | 'shared') {
    const installed = await installCli()
    const { plan, root } = installed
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
    const requirements = defaultRequirements().filter((r: { operation: string }) =>
      ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree'].includes(r.operation))
    const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
      requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
      requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
    const caps = definitions.map((def: { id: string }) => def.id) as string[]
    const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
      caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
    const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
      rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
    const web = { ...context, id: randomUUID(), host: 'web', runtime: sha256Hex('web-flags') }
    if (variant === 'shared') {
      catalog.contexts.push(web)
      proof.contexts.push(web.id)
      for (const rule of catalog.rules) rule.contexts.push(web.id)
    }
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
      entry: fileURLToPath(new URL('../support/managed-worktree-settings-child.ts', import.meta.url)),
      args: [base, 'wset-enhanced'],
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
    linkedRepo()
    const file = sidecarPath(join(installed.legacy, SIDECAR_DIRECTORY), primaryKey(join(base, 'primary')))
    const reminders = () => JSON.parse(readFileSync(file, 'utf8'))
    const linked = realpathSync(join(base, 'linked'))
    const supervisor = await openInstalledSupervisor(cold)
    try {
      const child = supervisor.start()
      const nativeReady = await child.ready
      const failure = join(base, 'wset-ready-failure-native')
      expect(nativeReady, existsSync(failure) ? readFileSync(failure, 'utf8') : 'Native startup').toBe(true)
      expect(reminders()).toMatchObject({ revision: 1, ignored: [], worktreeRoots: [],
        snoozes: [{ mode: 'until', keys: ['worktree\0' + linked] }] })
      for (const name of worktreeMarkers) expect(existsSync(join(base, `wset-${name}-native`)), name).toBe(true)
      const until = Date.now() + 60_000
      await expect(supervisor.activateEnhanced(child.run, version, until)).rejects.toThrow('confirmation-required')
      confirmed = true
      const intent = await supervisor.request(child.run, version, until)
      expect(() => supervisor.start(intent)).toThrow('intent-not-claimable')
      expect(await child.stop()).toBe(true)
      const successor = supervisor.start(intent)
      const ready = await successor.ready
      const checkpoint = join(base, 'wset-ready-failure-enhanced')
      expect(ready, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'Enhanced startup').toBe(true)
      for (const name of ['installed', 'persisted', 'disabled', 'rotated', 'duplicate']) {
        expect(existsSync(join(base, `wset-${name}-enhanced`)), name).toBe(true)
      }
      expect(reminders()).toMatchObject({ revision: 2, ignored: [], snoozes: [], worktreeRoots: [] })
      let peer = supervisor
      if (variant !== 'cli') {
        const args = [...launch.args, 'web']
        const peerProgram = sha256Hex(canonicalJson({ entry: launch.entry, args, execArgv: launch.execArgv,
          content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
        const webPin = { packageName: web.packageName, version: web.version, dsh,
          provider: web.provider, runtime: web.runtime, adapter: web.adapter,
          catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(web)) }
        const peerOptions = { ...cold, host: 'web' as const, args,
          inspect: () => ({ ...installed.options.inspect(), program: peerProgram, evidencePin: webPin }) }
        if (variant === 'cli-only') {
          await expect(openInstalledSupervisor(peerOptions)).rejects.toThrow('capability-evidence-invalid')
          expect(await successor.stop()).toBe(true)
          return
        }
        peer = await openInstalledSupervisor(peerOptions)
      }
      try {
        const next = peer.start()
        const joined = await next.ready
        const diagnostic = join(base, 'wset-ready-failure-reopened')
        expect(joined, existsSync(diagnostic) ? readFileSync(diagnostic, 'utf8') : 'concurrent Native Follower').toBe(true)
        if (variant === 'cli') {
          expect(existsSync(join(base, 'wset-shared-ignore'))).toBe(true)
          const ignored = reminders()
          expect(ignored).toMatchObject({ revision: 3, ignored: [{ key: 'worktree\0' + linked, path: linked }], worktreeRoots: [] })
          // Reading back a document normalizes an empty snoozes list to absence.
          expect(ignored.snoozes).toBeUndefined()
        } else {
          expect(existsSync(join(base, 'read-only-offer'))).toBe(true)
          expect(reminders()).toMatchObject({ revision: 2, ignored: [], snoozes: [], worktreeRoots: [] })
          const live = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
          try {
            for (const run of [successor.run, next.run]) {
              expect(live.prepare('SELECT phase FROM host_run WHERE run=?').get(run)?.phase).toBe('admitted')
            }
          } finally { live.close() }
          mkdirSync(join(base, 'withdraw'))
          await expect.poll(() => {
            if (existsSync(join(base, 'loss-failed'))) return 'failed'
            return existsSync(join(base, 'loss-checked')) ? 'checked' : 'pending'
          }, { timeout: 5000 }).not.toBe('pending')
          expect(existsSync(join(base, 'loss-checked'))).toBe(true)
          expect(readFileSync(join(base, 'loss-code'), 'utf8')).toBe('worktree/not-enabled')
          expect(reminders().revision).toBe(2)
        }
        expect(await next.stop()).toBe(true)
        expect(await successor.stop()).toBe(true)
        for (const mode of ['native', 'enhanced']) expect(existsSync(join(base, 'wset-released-' + mode))).toBe(true)
        const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
        try {
          const run = db.prepare('SELECT phase FROM host_run WHERE run=?')
          expect(run.get(child.run)?.phase).toBe('retired')
          expect(run.get(successor.run)?.phase).toBe('retired')
          expect(run.get(next.run)?.phase).toBe('retired')
          for (const table of ['commits', 'member', 'receipt']) {
            expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(0)
          }
        } finally { db.close() }
      } finally {
        if (peer !== supervisor) await peer.close()
      }
    } finally { await supervisor.close() }
  }
})
