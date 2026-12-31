import { Context } from '@deepseek-ai/cordis'
import { installProfile, openInstalledSupervisor } from '../../src/production/launcher.ts'
import { mountRegistryStack } from '../support/registry-stack.ts'
import { checkRootReplacement } from '../support/inherited-replacement.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { RegistryAuthorityLease } from '../../src/registry-lease.ts'
import { installerDirectory, observeInstallationMedium } from '../../src/production/legacy-source.ts'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { execFileSync, fork, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { renameSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { classifyInstallationContinuity, evaluateRollbackCompatibility } from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import { DatabaseSync } from 'node:sqlite'
import { authorityStorePaths, createManagedHost, planProfileInstallation, provisionAuthorityStore } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { fail } from '@dsh-plugin-multi-root-workspace/application/ports'
import { type, release } from 'node:os'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  openLaunchSupervisor, verifyInstalledModes, installedRunCurrent, readInstallationPlan,
  applyMigration,
  checkNativeEquivalence,
  checkRollbackCompatibility,
  createActivationCoordinator,
  createFileActivationStore,
  createMigrationState,
  dismissMigrationNotice,
  migrationLimitations,
  notifyMigrationLimit,
  type ActivationIntentInput,
  type StartupClaimRequest,
} from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { asHash, asId, asU64 } from '../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, NODE_SOURCE_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'
import { startLifecycleAuthority, type LifecycleAuthorityHost } from '../support/lifecycle-fixtures.ts'

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>()
  return { ...original, fork: vi.fn(original.fork) }
})

type Cleanup = () => void | Promise<void>

// Capture the directory and every resource in this test's closure. A timed-out
// hook can resume after a later test has already allocated its own fixture.
function activationFixture() {
  const base = authorityFixtureDirectory('owner')
  const cleanups: Cleanup[] = [() => rmSync(base, { recursive: true, force: true })]
  let draining: Promise<void> | undefined
  const dispose = () => draining ??= (async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })()
  onTestFinished(dispose)
  return { base, cleanups, dispose }
}

function activationPhases(variant: string) {
  if (variant === 'context-home-mode') return ['installed', 'request']
  return variant === 'context-activity-mode'
    ? ['review', 'dispatch', 'regrant', 'collisions']
    : ['review', 'catalog', 'request']
}

// Only a completed, expected checkpoint advances the deadline. No heartbeat,
// retries or child restarts. Keep the test's original start for the first phase.
async function timedReady(ready: Promise<boolean>, base: string, phases: string[], start: number) {
  let index = 0
  const check = () => {
    const now = performance.now()
    if (now - start >= 60_000) throw new Error('Activation timed out before ' + (phases[index] ?? 'Ready'))
    while (index < phases.length && existsSync(join(base, 'completed-' + phases[index]))) {
      process.stderr.write(`activation phase=${phases[index]} elapsedMs=${Math.round(now - start)}\n`)
      index++
      start = now
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  try {
    const expired = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        try { check() } catch (error) { reject(error) }
      }, 100)
    })
    const result = await Promise.race([ready, expired])
    check()
    if (result) expect(index).toBe(phases.length)
    return result
  } finally { clearInterval(timer) }
}

function must<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

const install = asHash('1'.repeat(64))
const coreDigest = asHash('2'.repeat(64))
const overlayDigest = asHash('3'.repeat(64))
const profileId = asId('00000000-0000-4000-8000-000000000c01')
const predecessorRun = asId('00000000-0000-4000-8000-000000000c02')

function intent(id: string, now: number, overrides: Partial<ActivationIntentInput> = {}): ActivationIntentInput {
  return {
    id: asId(id),
    profileId,
    bindingEpoch: asU64('1'),
    targetMode: 'enhanced',
    desiredVersion: asU64('2'),
    targetHost: 'web',
    predecessorRun,
    install,
    coreDigest,
    overlayDigest,
    schema: 1,
    expiresAtMs: now + 600_000,
    ...overrides,
  }
}

function request(id: string, now: number, overrides: Partial<StartupClaimRequest> = {}): StartupClaimRequest {
  return {
    intentId: asId(id),
    profileId,
    bindingEpoch: asU64('1'),
    targetMode: 'enhanced',
    desiredVersion: asU64('2'),
    targetHost: 'web',
    predecessorRun,
    install,
    coreDigest,
    overlayDigest,
    schema: 1,
    cleanExitObserved: true,
    installationContinuity: 'continuous',
    uniqueInstallation: true,
    nowMs: now,
    ...overrides,
  }
}

type ClaimChildOutput = { ok: boolean; value?: { claimId: string; generation: string; bootNonce: string; activation: string }; error?: { code: string } }

function writeClaimScript(base: string): string {
  const path = join(base, 'claim-child.mts')
  writeFileSync(path, [
    `import { createActivationCoordinator, createFileActivationStore } from '@dsh-plugin-multi-root-workspace/distribution/launcher'`,
    `const config = JSON.parse(process.argv[2] ?? '{}')`,
    `const coordinator = createActivationCoordinator({ store: createFileActivationStore(config.directory), now: () => config.now })`,
    `const result = coordinator.claim(config.request)`,
    `process.stdout.write(JSON.stringify(result) + '\\n')`,
    `if (config.hangAfterClaim === true && result.ok) { setInterval(() => {}, 1000); await new Promise(() => {}) }`,
  ].join('\n'))
  return path
}

function runClaimChild(cleanups: Cleanup[], script: string, config: unknown) {
  const child = spawn(process.execPath, [...NODE_SOURCE_ARGS, script, JSON.stringify(config)], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  cleanups.push(() => { try { child.kill('SIGKILL') } catch { /* already exited */ } })
  const parsed = Promise.withResolvers<ClaimChildOutput>()
  let stdout = ''
  let stderr = ''
  let settled = false
  child.stdout?.on('data', chunk => {
    stdout += String(chunk)
    if (settled) return
    const newline = stdout.indexOf('\n')
    if (newline === -1) return
    settled = true
    try { parsed.resolve(JSON.parse(stdout.slice(0, newline)) as ClaimChildOutput) } catch (error) { parsed.reject(error) }
  })
  child.stderr?.on('data', chunk => { stderr += String(chunk) })
  child.once('error', error => { if (!settled) { settled = true; parsed.reject(error) } })
  child.once('close', code => {
    if (settled) return
    settled = true
    parsed.reject(new Error(`claim child exited ${String(code)}: ${stderr.slice(-400)}`))
  })
  const output = parsed.promise
  return { child, output }
}

describe('S6-4 real activation and migration', () => {
  it('rejects late or missing activation checkpoints even on a successful Ready', async () => {
    const { base } = activationFixture()
    const phases = activationPhases('context-joint-mode')
    writeFileSync(join(base, 'completed-request'), '')
    await expect(timedReady(Promise.resolve(true), base, phases, performance.now())).rejects.toThrow()
    writeFileSync(join(base, 'completed-review'), '')
    await expect(timedReady(Promise.resolve(true), base, phases, performance.now() - 60_000))
      .rejects.toThrow('Activation timed out before review')
  })

  it('rejects a near-name root in the runtime body even when snapshot metadata is correct', async () => {
    const { matchesRuntimeTopology } = await import('../support/inherited-request.ts')
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    const root = 'C:\\work\\additional'
    const render = (path: string) => 'Current DSH workspace roots: ' + JSON.stringify([path])
    const text = render(root)
    const original = createUserMessage({
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'multi-root:scope', text }] },
      content: [{ type: 'text', text }],
    })
    const changed = { ...original, content: [{ type: 'text' as const, text: render(root + '-other') }] }
    expect(matchesRuntimeTopology([original], original.content, root)).toBe(true)
    expect(matchesRuntimeTopology([changed], original.content, root)).toBe(false)
    expect(matchesRuntimeTopology([changed], changed.content, root)).toBe(false)
    const unrelated = createUserMessage({ source: { kind: 'user' }, content: original.content })
    expect(matchesRuntimeTopology([unrelated, changed], original.content, root)).toBe(false)
  })

  it('detects a different object at the same unlocked root path', async () => {
    const { base } = activationFixture()
    const root = join(base, 'additional')
    mkdirSync(root, { mode: 0o700 })
    writeFileSync(join(root, 'original'), 'before')
    await checkRootReplacement(root)
    expect(readFileSync(join(root, 'original'), 'utf8')).toBe('before')
  })

  it('isolates a late child drain from the next activation fixture', async () => {
    const first = activationFixture()
    const resume = Promise.withResolvers<void>()
    first.cleanups.push(() => resume.promise)
    const late = first.dispose()
    const next = activationFixture()
    const retireNext = vi.fn()
    next.cleanups.push(retireNext)
    const marker = join(next.base, 'next-owner')
    try {
      writeFileSync(marker, 'intact')
      expect(existsSync(first.base)).toBe(true)
    } finally { resume.resolve() }
    await late
    expect(existsSync(first.base)).toBe(false)
    expect(readFileSync(marker, 'utf8')).toBe('intact')
    expect(retireNext).not.toHaveBeenCalled()
    await Promise.all([next.dispose(), next.dispose()])
    expect(retireNext).toHaveBeenCalledTimes(1)
    expect(existsSync(next.base)).toBe(false)
  })

  async function provisionCli(base: string) {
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

  async function installCli(base: string, interrupt = false) {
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
      inspect: () => ({ install, coreDigest, overlayDigest, artifact: sha256Hex('cli'), exclusion: sha256Hex('controlled') }),
      authorize: ({ operation }: { operation: ReturnType<typeof asId> }) => ({
        kind: 'fresh' as const, operation, verifyNoLegacy: () => true,
      }),
    }
    try {
      await expect(installProfile(ctx, { ...options, inspect: () => undefined })).rejects.toThrow('installation-continuity-unknown')
      expect(existsSync(root)).toBe(false)
      expect(readdirSync(legacy)).toEqual([])
      let recover: ReturnType<typeof asId> | undefined
      if (interrupt) {
        const cancelled = new AbortController()
        await expect(installProfile(ctx, { ...options, budget: { ...options.budget, signal: cancelled.signal },
          async authorize(plan) {
            await Promise.resolve()
            cancelled.abort()
            return options.authorize(plan)
          },
        })).rejects.toThrow('cancelled')
        expect(existsSync(root)).toBe(false)
        expect(readdirSync(legacy)).toEqual([])
        const interrupted = new Context()
        interrupted.provide('profileContext', { dir } as never)
        const directory = installerDirectory(legacy)
        const journal = authorityStorePaths(directory, 'profile-reservation-v1' as Parameters<typeof authorityStorePaths>[1])
        try {
          await expect(installProfile(interrupted, {
            ...options,
            authorize(plan) {
              recover = plan.operation
              return { ...options.authorize(plan), verifyNoLegacy() {
                if (!existsSync(journal.database)) return true
                const probe = new DatabaseSync(journal.database, { readOnly: true })
                try { return !probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='reservation'").get() }
                finally { probe.close() }
              } }
            },
          })).rejects.toThrow()
          expect(recover).toBeDefined()
          expect(existsSync(join(directory, '.installation-v1'))).toBe(true)
          expect(existsSync(root)).toBe(false)
          await expect(installProfile(ctx, { ...options, recover: asId(randomUUID()) })).rejects.toThrow('installation-continuity-unknown')
          expect(existsSync(root)).toBe(false)
        } finally { await interrupted.fiber.dispose() }
      }
      const { reservation: plan } = await installProfile(ctx, { ...options, ...(recover && { recover }) })
      expect(existsSync(join(installerDirectory(legacy), '.installation-v1'))).toBe(false)
      if (interrupt) expect(plan.operation).toBe(recover)
      const ordinary = await mountRegistryStack(legacy)
      try {
        expect(ordinary.registry.available).toBe(false)
        expect(ordinary.registry.unavailable).toContain('managed installation')
        expect(existsSync(ordinary.storeFile)).toBe(false)
      } finally { await ordinary.dispose() }
      return { plan, root, legacy, endpointDirectory, options }
    } finally { await ctx.fiber.dispose() }
  }

  it('resumes a durable reservation before target creation without authorizing a later rebuild', async () => {
    const { options, plan, root } = await installCli(activationFixture().base, true)
    const ctx = new Context()
    ctx.provide('profileContext', { dir: options.dir } as never)
    try {
      rmSync(root, { recursive: true })
      await expect(installProfile(ctx, { ...options, recover: plan.operation })).rejects.toThrow('identity-missing')
      expect(existsSync(root)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  }, 60_000)

  it('refuses a new reservation, wrong recovery and lost media after the installer exits', async () => {
    const { options, plan, root } = await installCli(activationFixture().base)
    const ctx = new Context()
    ctx.provide('profileContext', { dir: options.dir } as never)
    try {
      await expect(installProfile(ctx, { ...options, recover: plan.operation, maxAdditionalRoots: 3 })).rejects.toThrow('installation-continuity-unknown')
      await expect(installProfile(ctx, options)).rejects.toThrow('installation-continuity-unknown')
      await expect(installProfile(ctx, { ...options, recover: asId(randomUUID()) })).rejects.toThrow('installation-continuity-unknown')
      await expect(installProfile(ctx, { ...options, recover: plan.operation,
        inspect: () => ({ ...options.inspect(), artifact: sha256Hex('other') }),
      })).rejects.toThrow('installation-continuity-unknown')
      rmSync(root, { recursive: true })
      await expect(installProfile(ctx, { ...options, recover: plan.operation })).rejects.toThrow('identity-missing')
      expect(existsSync(root)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['installed', 'pid-ignored', 'pid-rejected', 'handoff-send', 'handoff-kill', 'handoff-throw', 'opening-stop', 'opening-loss', 'activation-write-loss', 'peer-release-loss', 'journal-loss', 'activation-loss', 'cold-restore', 'reinstall-restore', 'switch-mode', 'continuity-mode', 'files-mode', 'skills-mode', 'context-mode', 'loss-mode', 'mixed-mode', 'shared-owner-crash', 'shared-owner-first', 'shared-owner-handoff', 'shared-owner-withdrawn',
    'shared-owner-timeout', 'shared-owner-foreign', 'shared-owner-replaced', 'shared-owner-expired', 'shared-owner', 'no-staging', 'no-residue', 'no-exclusive', 'no-delete', 'no-patch', 'native-fixture', 'native-files', 'native-files-revocation', 'native-skills', 'native-context', 'native-context-home', 'native-worktree', 'index-fault', 'no-guard', 'changed', 'assembled-change', 'ready-change', 'cleanup-error', 'retire-refused', 'retire-lost', 'retire-version', 'retire-disconnect'])('binds the inspected catalog to the inherited Host (%s)', exerciseActivation, 60_000)

  for (const variant of ['context-home-mode', 'context-joint-mode', 'context-activity-mode']) {
    // Continuous journeys use one live Host across all timed phases.
    const phases = activationPhases(variant)
    const staged = process.platform === 'win32' || (process.platform === 'darwin' && variant !== 'context-home-mode')
    it(`binds the inspected catalog to the inherited Host (${variant})`,
      () => exerciseActivation(variant), staged ? (phases.length + 1) * 60_000 : 60_000)
  }

  async function exerciseActivation(variant: string) {
    const { base, cleanups } = activationFixture()
    const timingStart = performance.now()
    const markWorktree = (step: string) => {
      if (variant === 'native-worktree') {
        try {
          writeSync(2, 'native-worktree ' + JSON.stringify({ step, parentMs: Math.round(performance.now() - timingStart) }) + '\n')
        } catch { /* A closed diagnostic stream must not change the journey result. */ }
      }
    }
    markWorktree('setup')
    const activity = variant === 'context-activity-mode'
    const joint = variant === 'context-joint-mode' || activity
    const phased = joint || variant === 'context-home-mode'
    const installed = ['installed', 'pid-ignored', 'pid-rejected', 'handoff-send', 'handoff-kill', 'handoff-throw', 'opening-stop', 'opening-loss', 'activation-write-loss', 'peer-release-loss', 'journal-loss', 'activation-loss', 'cold-restore', 'reinstall-restore', 'switch-mode', 'continuity-mode', 'files-mode', 'skills-mode', 'context-mode', 'context-home-mode', 'context-joint-mode', 'context-activity-mode', 'loss-mode', 'mixed-mode', 'shared-owner-crash', 'shared-owner-first', 'shared-owner-handoff', 'shared-owner-withdrawn',
      'shared-owner-timeout', 'shared-owner-foreign', 'shared-owner-replaced', 'shared-owner-expired', 'shared-owner'].includes(variant) ? await installCli(base) : undefined
    const { plan, root, endpointDirectory, legacy } = installed ?? await provisionCli(base)
    // The Windows scratch disk can lack a USN journal. Keep both directories
    // on the same verified fixture volume selected by authorityFixtureDirectory.
    const dedicated = process.platform === 'darwin' ||
      (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true') ||
      (process.platform === 'linux' && !!process.env.DSH_CI_AUTHORITY_VOLUME &&
        process.env.DSH_CI_AUTHORITY_VOLUME === process.env.DSH_AUTHORITY_FIXTURE_ROOT)
    const fixture = dedicated ? { outside: join(base, 'additional'), dispose() {} }
      : createFixtureWorkspace('supervised-native')
    if (dedicated) mkdirSync(fixture.outside, { mode: 0o700 })
    cleanups.push(fixture.dispose)
    if (process.platform === 'win32' && (variant.startsWith('context-') || variant.startsWith('native-context'))) {
      await checkRootReplacement(fixture.outside)
    }
    const artifact = sha256Hex('cli')
    const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
    const context = {
      id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
      packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: 'fixture',
      os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
      node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
      adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
    }
    const { stableJson, defaultDefinitions, defaultRequirements } = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
    const requirements = defaultRequirements().filter((r: { operation: string }) =>
      (['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive'].includes(r.operation) ||
        (['native-fixture', 'native-files', 'native-files-revocation', 'continuity-mode', 'files-mode'].includes(variant) && ['files', 'search'].includes(r.operation)) ||
        (['native-skills', 'skills-mode'].includes(variant) && r.operation === 'skills') ||
        (['native-context', 'native-context-home', 'context-mode', 'context-home-mode'].includes(variant) && ['instructions', 'lsp', 'review'].includes(r.operation)) ||
        (joint && ['instructions', 'lsp', 'review', 'files', 'skills', 'ops'].includes(r.operation)) ||
        (variant === 'native-worktree' && r.operation === 'worktree') ||
        (variant === 'peer-release-loss' && r.operation === 'files')) &&
      r.operation !== (variant === 'no-delete' ? 'delete' : variant === 'no-patch' ? 'apply_patch' : variant.replace('no-', 'write.')))
    const requirement = requirements.find((r: { operation: string }) => r.operation === 'write')
    const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
      requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
      requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
    const caps = definitions.map((def: { id: string }) => def.id) as string[]
    const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
      caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
    const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements,
      definitions,
      rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })),
    }
    const web = { ...context, id: randomUUID(), host: 'web', runtime: sha256Hex('web-flags') }
    if (variant.startsWith('shared-owner')) {
      catalog.contexts.push(web)
      proof.contexts.push(web.id)
      for (const rule of catalog.rules) rule.contexts.push(web.id)
    }
    const overlay = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('overlay') }
    const switching = variant.endsWith('-mode')
    const hasOverlay = switching || variant === 'shared-owner-first'
    if (hasOverlay) {
      catalog.contexts.push(overlay)
      proof.contexts.push(overlay.id)
      for (const rule of catalog.rules) rule.contexts.push(overlay.id)
    }
    let bytes: string = stableJson(catalog)
    let evidencePin = { packageName: context.packageName, version: context.version, dsh,
      provider: context.provider, runtime: context.runtime, adapter: context.adapter, catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
    if (variant === 'installed') {
      const enhanced = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('enhanced') }
      const verify = (row: typeof enhanced, swap = false) => {
        const paired = stableJson({ ...catalog, contexts: [context, row],
          evidence: [{ ...proof, contexts: [context.id, row.id] }],
          rules: catalog.rules.map(rule => ({ ...rule, contexts: [context.id, row.id] })) })
        const primary = { ...evidencePin, catalog: sha256Hex(paired) }
        const overlay = { ...primary, provider: row.provider, packageName: row.packageName,
          certification: sha256Hex(canonicalJson(row)) }
        verifyInstalledModes(swap ? overlay : primary, swap ? primary : overlay, paired, { host: 'cli', artifact, coreDigest })
      }
      verify(enhanced)
      const verifyTui = (hostVersion: string, backend: string) => {
        const row = { ...context, host: 'tui', hostVersion, dsh: backend }
        const encoded = stableJson({ ...catalog, contexts: [row] })
        verifyInstalledModes({ ...evidencePin, catalog: sha256Hex(encoded), certification: sha256Hex(canonicalJson(row)) },
          undefined, encoded, { host: 'tui', artifact, coreDigest })
      }
      verifyTui('0.20.2', dsh)
      expect(() => verifyTui(dsh, dsh)).toThrow('capability-evidence-invalid')
      expect(() => verifyTui('0.20.2', '0.20.2')).toThrow('capability-evidence-invalid')
      expect(() => verify(enhanced, true)).toThrow('capability-evidence-invalid')
      for (const diff of [{ mode: 'native' }, { mode: 'other' }, { host: 'desktop' }, { packageName: 'other' }]) {
        expect(() => verify({ ...enhanced, ...diff })).toThrow('capability-evidence-invalid')
      }
    }
    const changeAt = variant === 'changed' ? 2 : variant === 'assembled-change' ? 3 : variant === 'ready-change' ? 4 : 0
    let changeOnApproval = false
    let inspected = 0
    const launch = {
      root: base, profile: plan.profile, host: 'cli' as const,
      entry: fileURLToPath(new URL('../support/lifecycle-child.ts', import.meta.url)),
      args: [base, variant === 'no-guard' ? variant : 'native-fixture', fixture.outside, variant === 'reinstall-restore' ? 'cold-restore' : variant],
      // Keep Node's require(ESM) cache shared with the real DSH imports. The
      // full tsx CJS hook produces different constructors for the same service.
      execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
      authorityAddress: { root, endpointDirectory, locator: plan.locator, config: sha256Hex('config'), health: sha256Hex('health') },
      inspect: () => ({ install: changeOnApproval && ++inspected >= changeAt ? sha256Hex('changed') : install, coreDigest, overlayDigest, artifact, evidencePin }),
      readVerifiedCatalog: () => bytes,
      confirm: async () => variant.startsWith('retire-') || variant === 'activation-loss' || variant === 'shared-owner-first' || variant === 'reinstall-restore',
    }
    const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
      content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
    const version = asU64('3')
    let confirmed = false
    let successorChecks = 0
    let revokeAtOpening = false
    const cold = installed && {
      ...(hasOverlay && {
        desiredEnhancedVersion: () => revokeAtOpening && ++successorChecks === 4 ? undefined : version,
        confirmRestart: async () => confirmed,
      }),
      ...installed.options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
      inspect: () => ({ ...installed.options.inspect(), evidencePin, program,
        ...(hasOverlay && { enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
          certification: sha256Hex(canonicalJson(overlay)) } }) }), readVerifiedCatalog: launch.readVerifiedCatalog,
    }
    if (cold) {
      const replacement = join(base, 'unverified.mjs')
      writeFileSync(replacement, 'throw new Error()')
      for (const change of [{ entry: replacement }, { args: [...launch.args, 'other'] }, { execArgv: [] },
        { inspect: () => ({ ...cold.inspect(), program: sha256Hex('changed') }) }]) {
        await expect(openInstalledSupervisor({ ...cold, ...change })).rejects.toThrow('installation-continuity-unknown')
      }
    }
    const supervisor = cold ? await openInstalledSupervisor(cold) : await openLaunchSupervisor(launch)
    try {
      const valid = bytes
      const pin = evidencePin
      bytes += ' '
      expect(() => supervisor.start()).toThrow('capability-evidence-invalid')
      for (const change of [{ host: 'web' }, { osBuild: 'other' }, { node: '0' }, { abi: '0' }, { arch: 'unknown' },
        { provider: sha256Hex('different') }, { runtime: sha256Hex('different') }, { adapter: sha256Hex('different') },
        { version: 'another' }, { packageName: 'another' }, { dsh: 'other', hostVersion: 'other' }, { core: sha256Hex('different') }, { tarball: sha256Hex('unknown') }, { source: 'SOURCE_MAPPING_UNVERIFIED' }]) {
        const wrong = { ...context, ...change }
        bytes = stableJson({ ...catalog, contexts: [wrong] })
        evidencePin = { ...pin, catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(wrong)) }
        expect(() => supervisor.start()).toThrow('capability-evidence-invalid')
      }
      for (const operation of ['apply_patch', 'delete']) {
        bytes = stableJson({ ...catalog, requirements: [...requirements.filter((r: { operation: string }) => r.operation !== operation),
          { ...requirement, operation, extra: [] }] })
        evidencePin = { ...pin, catalog: sha256Hex(bytes) }
        expect(() => supervisor.start()).toThrow('capability-evidence-invalid')
      }
      for (const invalid of [{ ...catalog, requirements: [{ ...requirement }, { ...requirement, operation: 'write.staging' }] },
        { ...catalog, requirements: [] }, { ...catalog, requirements: [requirement, requirement] },
        { ...catalog, evidence: [] }, { ...catalog, evidence: [{ ...proof, scope: 'portable' }] },
        { ...catalog, enabled: caps }, { ...catalog, rules: catalog.rules.slice(1) }]) {
        bytes = stableJson(invalid)
        evidencePin = { ...pin, catalog: sha256Hex(bytes) }
        expect(() => supervisor.start()).toThrow('capability-evidence-invalid')
      }
      bytes = valid
      evidencePin = pin
      changeOnApproval = changeAt !== 0
      const activationPath = authorityStorePaths(join(installerDirectory(legacy), 'activation-v1'), plan.profile.store).database
      if (cold && (variant === 'activation-write-loss' || variant === 'peer-release-loss')) {
        const db = new DatabaseSync(activationPath)
        const target = variant === 'activation-write-loss' ? 'active' : 'serving'
        try {
          db.exec(`CREATE TRIGGER refuse_activation BEFORE UPDATE OF phase ON runs WHEN NEW.phase='${target}'
            BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`)
        } finally { db.close() }
      }
      if (cold && variant.startsWith('pid-')) {
        const db = new DatabaseSync(activationPath)
        const action = variant === 'pid-ignored' ? 'IGNORE' : "ABORT, 'pid unavailable'"
        try {
          db.exec(`CREATE TRIGGER refuse_pid BEFORE UPDATE OF pid ON runs BEGIN SELECT RAISE(${action}); END`)
        } finally { db.close() }
      }
      let interrupted = 0
      let expired = false
      const replacement = JSON.stringify([randomUUID(), plan.profile.store])
      if (['shared-owner-timeout', 'shared-owner-replaced', 'shared-owner-expired'].includes(variant)) {
        // Keep both real processes and the kernel-attested transport. Drop
        // only a private drain request or change management state while
        // waiting for the real post-exit Owner acknowledgement.
        const original = await vi.importActual<typeof import('node:child_process')>('node:child_process')
        vi.mocked(fork).mockImplementationOnce((entry, args, options) => {
          const actual = original.fork(entry, args, options)
          const send = actual.send
          actual.send = function (...params: unknown[]) {
            const { command } = params[0] as { command?: { phase: string; run: string; pid: number } }
            if (command?.phase === 'drain' && variant === 'shared-owner-timeout') {
              interrupted++
              const callback = params.at(-1)
              if (typeof callback === 'function') queueMicrotask(() => callback(null))
              return true
            }
            const result = Reflect.apply(send, actual, params)
            if (command?.phase === 'exited') {
              if (variant === 'shared-owner-expired') {
                expired = true
                interrupted++
              } else if (variant === 'shared-owner-replaced') {
                const activation = new DatabaseSync(activationPath)
                try {
                  const changed = activation.prepare("UPDATE runs SET owner=? WHERE run=? AND pid=? AND phase='serving'")
                    .run(replacement, command.run, command.pid)
                  interrupted += Number(changed.changes)
                } finally { activation.close() }
              }
            }
            return result
          }
          return actual
        })
      }
      if (variant === 'native-worktree') {
        markWorktree('git-setup')
        const primary = join(base, 'primary')
        execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: primary })
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: primary })
        execFileSync('git', ['worktree', 'add', '-q', '-b', 'linked', join(base, 'linked')], { cwd: primary })
      }
      markWorktree('launch')
      const handoff = variant.startsWith('handoff-')
      const child = await (async () => {
        if (!handoff) return supervisor.start()
        const original = await vi.importActual<typeof import('node:child_process')>('node:child_process')
        const send = vi.fn()
        const kill = vi.fn()
        vi.mocked(fork).mockImplementationOnce((entry, args, options) => {
          const process = original.fork(entry, args, options)
          const terminate = process.kill.bind(process)
          process.send = send.mockImplementation((...params: unknown[]) => {
            const callback = params.at(-1)
            if (typeof callback !== 'function') throw new Error('missing IPC callback')
            queueMicrotask(() => callback(new Error('launch delivery failed')))
            return false
          })
          process.kill = kill.mockImplementation(() => {
            if (variant === 'handoff-kill') return false
            if (variant === 'handoff-throw') throw new Error('kill failed')
            return terminate()
          })
          return process
        })
        const failed = supervisor.start()
        expect(await failed.ready).toBe(false)
        expect(send).toHaveBeenCalledTimes(1)
        expect(kill).toHaveBeenCalledTimes(1)
        return failed
      })()
      markWorktree('started')
      if (cold && variant === 'shared-owner-first') {
        const concurrent = await openInstalledSupervisor(cold)
        try { expect(() => concurrent.start()).toThrow('activation-in-progress') }
        finally { await concurrent.close() }
      }
      const observe = () => {
        const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
        try {
          return {
            run: db.prepare('SELECT phase, length(retirement_proof) AS proof FROM host_run WHERE run=?').get(child.run),
            counts: db.prepare('SELECT rev, (SELECT count(*) FROM access_grant) AS grants, (SELECT count(*) FROM receipt) AS receipts FROM meta').get(),
          }
        } finally { db.close() }
      }
      if (cold && (variant.startsWith('pid-') || handoff)) {
        expect(await child.ready).toBe(false)
        expect(await child.exited).toBe(false)
        const db = new DatabaseSync(activationPath, { readOnly: true })
        try {
          expect(db.prepare('SELECT phase, pid FROM runs WHERE run=?').get(child.run)).toEqual({ phase: 'uncertain', pid: handoff ? expect.any(Number) : null })
        } finally { db.close() }
        expect(observe().run).toBeUndefined()
        expect(observe().counts).toEqual({ rev: 0, grants: 0, receipts: 0 })
        expect(existsSync(join(base, 'primary', 'dispatch.txt'))).toBe(false)
        return
      }
      if (cold && variant.startsWith('opening-')) {
        const stop = variant === 'opening-stop'
        await expect.poll(() => existsSync(join(base, 'opening')), { timeout: 20_000 }).toBe(true)
        if (stop) expect(await child.stop()).toBe(true)
        expect(await child.ready).toBe(false)
        expect(await child.exited).toBe(stop)
        expect(readFileSync(join(base, 'opening-fenced'), 'utf8')).toBe('yes')
        expect(existsSync(join(base, 'primary', 'dispatch.txt'))).toBe(false)
        expect(observe().counts).toEqual({ rev: 0, grants: 0, receipts: 0 })
        return
      }
      if (cold && (variant === 'activation-write-loss' || variant === 'peer-release-loss')) {
        const approved = variant === 'peer-release-loss'
        expect(await child.ready).toBe(approved)
        if (approved) {
          expect(readFileSync(join(base, 'search-refused'), 'utf8')).toBe('yes')
          expect(() => supervisor.start()).toThrow('activation-in-progress')
          expect(await child.stop()).toBe(true)
        }
        expect(await child.exited).toBe(approved)
        expect(existsSync(join(base, 'primary', 'dispatch.txt'))).toBe(approved)
        expect(existsSync(join(fixture.outside, 'once.txt'))).toBe(approved)
        expect(observe().counts).toEqual({ rev: approved ? 3 : 0, grants: 0, receipts: approved ? 3 : 0 })
        return
      }
      if (['no-staging', 'no-residue', 'no-exclusive', 'no-delete', 'no-patch'].includes(variant)) {
        expect(await child.ready).toBe(true)
        expect(await child.stop()).toBe(true)
        if (variant === 'no-delete' || variant === 'no-patch') {
          expect(readFileSync(join(base, 'primary', 'retain.txt'), 'utf8')).toBe('preserved')
        }
        expect(existsSync(join(base, 'primary', 'dispatch.txt'))).toBe(false)
        expect(observe().counts).toEqual({ rev: 0, grants: 0, receipts: 0 })
        return
      }
      if (cold && switching) {
        expect(await child.ready).toBe(true)
        const continuity = variant === 'continuity-mode'
        const record = (name: string) => JSON.parse(readFileSync(join(base, name), 'utf8'))
        if (continuity) {
          expect(observe().counts).toEqual({ rev: 1, grants: 1, receipts: 1 })
          const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
          try {
            expect(db.prepare('SELECT m, incarnation, access FROM access_grant').all()).toEqual([
              { m: record('native-member').id, incarnation: record('native-member').incarnation, access: 'read-write' },
            ])
          } finally { db.close() }
        }
        const until = Date.now() + 60_000
        await expect(supervisor.request(child.run, asU64('2'), until)).rejects.toThrow('desired-version-changed')
        await expect(supervisor.activateEnhanced(child.run, version, until)).rejects.toThrow('confirmation-required')
        confirmed = true
        const intent = await supervisor.request(child.run, version, until)
        expect(() => supervisor.start(intent)).toThrow('intent-not-claimable')
        expect(await child.stop()).toBe(true)
        const successor = supervisor.start(intent)
        // Vitest can start cleanup while the timed-out body still awaits Ready.
        // Wait for the child before closing its supervisor and removing its files.
        // The successful journey independently requires a clean stop below.
        if (phased) cleanups.push(async () => {
          await successor.stop()
          await supervisor.close()
        })
        expect(successor.run).not.toBe(child.run)
        expect(() => supervisor.start(intent)).toThrow('intent-not-claimable')
        // The synchronous claim is complete. The parent still checks the
        // prepared, assembled, ready and opening phases before dispatch.
        revokeAtOpening = variant === 'loss-mode'
        const ready = phased
          ? await timedReady(successor.ready, base, activationPhases(variant), timingStart)
          : await successor.ready
        const path = join(fixture.outside, 'enhanced.txt')
        if (variant === 'mixed-mode' || variant === 'loss-mode') {
          if (variant === 'loss-mode') expect(successorChecks).toBe(4)
          expect(ready).toBe(false)
          expect(await successor.exited).toBe(false)
          expect(existsSync(path)).toBe(false)
          expect(observe().counts).toEqual({ rev: 0, grants: 0, receipts: 0 })
          if (variant === 'loss-mode') {
            const recovery = supervisor.start()
            expect(await recovery.ready).toBe(true)
            const closing = supervisor.close()
            expect(supervisor.close()).toBe(closing)
            expect(() => supervisor.start()).toThrow('supervisor-closing')
            await closing
            expect(await recovery.exited).toBe(true)
            const history = new DatabaseSync(authorityStorePaths(join(installerDirectory(legacy), 'activation-v1'),
              plan.profile.store).database, { readOnly: true })
            try {
              const state = history.prepare('SELECT phase FROM runs WHERE run=?')
              expect(state.get(successor.run)?.phase).toBe('uncertain')
              expect(state.get(recovery.run)?.phase).toBe('clean')
              expect(history.prepare('SELECT count(*) AS n FROM removal').get()?.n).toBe(0)
            } finally { history.close() }
          }
          return
        }
        const checkpoint = join(base, 'enhanced-phase')
        expect(ready, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'Enhanced startup').toBe(true)
        expect(readFileSync(path, 'utf8')).toBe('enhanced')
        const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
        try {
          const run = db.prepare('SELECT phase,last_gen FROM host_run WHERE run=?')
          const before = run.get(child.run)
          expect(before?.phase).toBe('retired')
          const after = run.get(successor.run)
          expect(after?.phase).not.toBe('retired')
          expect(BigInt(after!.last_gen as string)).toBeGreaterThan(BigInt(before!.last_gen as string))
          expect(await successor.stop()).toBe(true)
          expect(run.get(successor.run)?.phase).toBe('retired')
        } finally { db.close() }
        if (continuity) {
          const first = record('native-member')
          const next = record('enhanced-member')
          expect(first.run).toBe(child.run)
          expect(next).toEqual({ ...first, run: successor.run, gen: expect.any(String) })
          expect(BigInt(next.gen)).toBeGreaterThan(BigInt(first.gen))
          expect(observe().counts).toEqual({ rev: 3, grants: 0, receipts: 3 })
          const restart = supervisor.start()
          expect(await restart.ready).toBe(true)
          expect(observe().counts).toEqual({ rev: 3, grants: 0, receipts: 3 })
          const fresh = await supervisor.request(restart.run, version, Date.now() + 60_000)
          expect(fresh.id).not.toBe(intent.id)
          expect(await restart.stop()).toBe(true)
          expect(record('restart-member').mode).toBe('native')
          expect(record('restart-member').run).toBe(restart.run)
          expect(BigInt(record('restart-member').gen)).toBeGreaterThan(BigInt(next.gen))
          expect(observe().counts).toEqual({ rev: 3, grants: 0, receipts: 3 })
          expect(readFileSync(path, 'utf8')).toBe('enhanced')
          const enhancedRestart = supervisor.start(fresh)
          expect(new Set([child.run, successor.run, restart.run, enhancedRestart.run]).size).toBe(4)
          expect(await enhancedRestart.ready, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'Enhanced restart').toBe(true)
          const last = record('enhanced-restart-member')
          expect(last).toMatchObject({ mode: 'enhanced', run: enhancedRestart.run })
          expect(BigInt(last.gen)).toBeGreaterThan(BigInt(record('restart-member').gen))
          expect(await enhancedRestart.stop()).toBe(true)
          expect(observe().counts).toEqual({ rev: 3, grants: 0, receipts: 3 })
          expect(readFileSync(path, 'utf8')).toBe('enhanced')
          expect(readFileSync(join(fixture.outside, 'native.txt'), 'utf8')).toBe('native')
          expect(readFileSync(join(fixture.outside, 'projection.txt'), 'utf8')).toBe('verified')
          for (const mode of ['native', 'enhanced']) {
            expect(existsSync(join(fixture.outside, mode + '-restart.txt'))).toBe(false)
          }
          return
        }
        // Review regrant adds two removals, two additions and explicit Skills enablement.
        const committed = activity ? 2 + 5 : joint ? 16 + 5 : variant === 'skills-mode' ? 4 : 2
        expect(observe().counts).toEqual({ rev: committed, grants: 0, receipts: committed })
        return
      }
      if (cold && (variant === 'cold-restore' || variant === 'reinstall-restore')) {
        expect(await child.ready).toBe(true)
        expect(observe().counts).toEqual({ rev: 2, grants: 2, receipts: 2 })
        if (variant === 'reinstall-restore') {
          const planId = asId(randomUUID())
          const receipt = await supervisor.uninstall(planId)
          expect(await child.exited).toBe(true)
          expect(supervisor.removal()).toMatchObject({ phase: 'uninstalled', plan: planId, receipt })
          expect(() => supervisor.start()).toThrow('installation-inert')
          const restore = asId(randomUUID())
          await supervisor.reinstall(restore)
          expect(supervisor.removal()).toMatchObject({ phase: 'confirmed', restorePlan: restore, receipt })
          expect(observe()).toEqual({ run: { phase: 'retired', proof: 32 }, counts: { rev: 2, grants: 2, receipts: 2 } })
        } else expect(await child.stop()).toBe(true)
        renameSync(join(base, 'delegate-restored'), join(base, 'first-retired'))
        const next = supervisor.start()
        expect(next.run).not.toBe(child.run)
        expect(await next.ready).toBe(true)
        if (variant === 'reinstall-restore') {
          const journal = installerDirectory(legacy)
          const digest = sha256Hex(canonicalJson(readInstallationPlan(journal)))
          expect(installedRunCurrent(journal, { ...plan.profile, run: next.run }, 'cli', digest)).toBe(true)
        }
        expect(await next.stop()).toBe(true)
        expect(observe().counts).toEqual({ rev: 3, grants: 2, receipts: 3 })
        expect(readFileSync(join(fixture.outside, 'first', 'test.txt'), 'utf8')).toBe('restored')
        expect(existsSync(join(fixture.outside, 'second', 'test.txt'))).toBe(false)
        return
      }
      if (cold && variant.startsWith('shared-owner')) {
        expect(await child.ready).toBe(true)
        expect(observe().counts).toEqual({ rev: 1, grants: 1, receipts: 1 })
        const peerMode = variant === 'shared-owner-crash' ? 'shared-follower-loss'
          : variant === 'shared-owner-handoff' ? 'shared-follower-delayed'
            : variant === 'shared-owner-withdrawn' ? 'shared-follower-failed' : 'shared-follower'
        const args = [...launch.args.slice(0, -1), peerMode]
        const peerProgram = sha256Hex(canonicalJson({ entry: launch.entry, args, execArgv: launch.execArgv,
          content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
        const webPin = { ...evidencePin, runtime: web.runtime, certification: sha256Hex(canonicalJson(web)) }
        const peerOptions = { ...cold, host: 'web' as const, args, confirm: async () => true,
          inspect: () => {
            if (expired) throw new Error('installation-continuity-unknown')
            return { ...installed!.options.inspect(), program: peerProgram, evidencePin: webPin }
          } }
        await expect(openInstalledSupervisor({ ...peerOptions, inspect: () => ({ ...cold.inspect(), program: peerProgram }) }))
          .rejects.toThrow('capability-evidence-invalid')
        if (variant === 'shared-owner-foreign') {
          const entry = fileURLToPath(new URL('../support/authority-exit-parent.ts', import.meta.url))
          const manager = fork(entry, [], { execArgv: launch.execArgv, timeout: 40_000 })
          const closed = once(manager, 'close')
          const observations: Array<{ run: string; ready: boolean; clean: boolean }> = []
          manager.on('message', message => { observations.push(message as typeof observations[number]) })
          const { host, dir, root: storeRoot, legacyRoot, endpointDirectory, maxAdditionalRoots, config, health } = peerOptions
          manager.send({ host, dir, root: storeRoot, legacyRoot, endpointDirectory, maxAdditionalRoots, config, health,
            entry: launch.entry, args, execArgv: launch.execArgv, observed: peerOptions.inspect(), catalog: bytes })
          expect(await closed).toEqual([0, null])
          expect(observations).toHaveLength(1)
          const [remote] = observations
          expect(remote).toMatchObject({ ready: true, clean: false })
          expect(remote!.run).not.toBe(child.run)
          const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
          const activation = new DatabaseSync(activationPath, { readOnly: true })
          try {
            const row = db.prepare('SELECT phase, retirement_proof FROM host_run WHERE run=?')
            await expect.poll(() => row.get(remote!.run), { timeout: 8000 })
              .toMatchObject({ phase: 'uncertain', retirement_proof: null })
            expect(activation.prepare('SELECT phase FROM runs WHERE run=?').get(remote!.run)?.phase).toBe('uncertain')
            expect(await child.stop()).toBe(true)
            expect(row.get(child.run)?.phase).toBe('retired')
            expect(row.get(remote!.run)).toMatchObject({ phase: 'uncertain', retirement_proof: null })
            expect(observe().counts).toEqual({ rev: 2, grants: 0, receipts: 2 })
          } finally { activation.close(); db.close() }
          return
        }
        const peer = await openInstalledSupervisor(peerOptions)
        try {
          const second = peer.start()
          expect(await second.ready).toBe(true)
          expect(second.run).not.toBe(child.run)
          if (variant === 'shared-owner-crash') {
            const check = async (name: string) => {
              const marker = join(base, name)
              await expect.poll(() => existsSync(marker) && readFileSync(marker, 'utf8'), { timeout: 10_000 }).toBe('fenced')
            }
            const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
            try {
              const run = db.prepare('SELECT phase, last_gen, retirement_proof FROM host_run WHERE run=?')
              const gen = run.get(second.run)!.last_gen
              expect(run.get(child.run)?.last_gen).toBe(gen)
              writeFileSync(join(base, 'terminate-owner'), '')
              expect(await child.exited).toBe(false)
              await check('loss-fenced')
              const successor = peer.start()
              expect([child.run, second.run]).not.toContain(successor.run)
              expect(await successor.ready).toBe(true)
              expect(BigInt(run.get(successor.run)!.last_gen as string)).toBeGreaterThan(BigInt(gen as string))
              writeFileSync(join(base, 'check-old'), '')
              await check('rechecked-old')
              expect(await second.stop()).toBe(false)
              expect(await successor.stop()).toBe(true)
              expect(run.get(successor.run)?.phase).toBe('retired')
              for (const old of [child.run, second.run]) {
                expect(run.get(old)).toMatchObject({ phase: 'uncertain', retirement_proof: null })
              }
              expect(readFileSync(join(fixture.outside, 'shared.txt'), 'utf8')).toBe('peer')
              expect(observe().counts).toEqual({ rev: 1, grants: 1, receipts: 1 })
              expect(peer.removal()).toBeUndefined()
              // A lost installer reply is recoverable even after the first
              // Owner has served requests. It must not reset the checkpoint.
              const ctx = new Context()
              ctx.provide('profileContext', { dir: installed!.options.dir } as never)
              const index = new DatabaseSync(authorityStorePaths(root, plan.profile.store).identityDatabase, { readOnly: true })
              try {
                const mark = index.prepare('SELECT gen, rev, hex(receipt_digest) AS digest FROM high_water WHERE store=?')
                const before = mark.get(plan.profile.store)!
                const receipt = db.prepare('SELECT * FROM receipt')
                const original = receipt.all()
                const recovered = await installProfile(ctx, { ...installed!.options, recover: plan.operation,
                  budget: { signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 } })
                expect(recovered.reservation).toEqual(plan)
                expect(mark.get(plan.profile.store)).toEqual({ ...before, gen: Number(before.gen) + 1, rev: 1 })
                expect(receipt.all()).toEqual(original)
                expect(observe().counts).toEqual({ rev: 1, grants: 1, receipts: 1 })
              } finally { index.close(); await ctx.fiber.dispose() }
            } finally { db.close() }
            return
          }
          const recheck = join(base, 'owner-rechecked')
          expect(readFileSync(join(base, 'removed-by-follower'), 'utf8')).toBe('yes')
          expect(existsSync(recheck)).toBe(false)
          // Removal happens in the follower's start() callback. Its parent
          // still has to publish the startup receipt, and ready alone also
          // allows an active run after a failed publication. Verify both
          // serving rows before triggering the Owner's single list and write.
          const published = new DatabaseSync(activationPath, { readOnly: true })
          try {
            const runs = published.prepare("SELECT run FROM runs WHERE run IN (?,?) AND phase='serving'")
            expect(runs.all(child.run, second.run)).toHaveLength(2)
          } finally { published.close() }
          writeFileSync(join(base, 'peer-published'), '', { flag: 'wx' })
          await expect.poll(() => existsSync(recheck) && readFileSync(recheck, 'utf8').length > 0, { timeout: 10_000 }).toBe(true)
          expect(readFileSync(recheck, 'utf8')).toBe('revoked')
          expect(observe().counts).toEqual({ rev: 2, grants: 0, receipts: 2 })
          expect(readFileSync(join(fixture.outside, 'shared.txt'), 'utf8')).toBe('peer')
          const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
          try {
            const roster = db.prepare('SELECT run, phase, last_gen FROM host_run WHERE run IN (?,?)')
            const rows = roster.all(child.run, second.run)
            expect(rows).toHaveLength(2)
            expect(rows.every(row => row.last_gen === rows[0]!.last_gen && row.phase !== 'retired')).toBe(true)
            const changed = await openInstalledSupervisor({ ...cold, args, inspect: () => ({ ...cold.inspect(), program: peerProgram }) })
            try { expect(() => changed.start()).toThrow('installation-continuity-unknown') }
            finally { await changed.close() }
            const removal = asId(randomUUID())
            if (['shared-owner-timeout', 'shared-owner-replaced', 'shared-owner-expired'].includes(variant)) {
              expect(await second.stop()).toBe(false)
              expect(interrupted).toBe(1)
              const activation = new DatabaseSync(activationPath, { readOnly: true })
              try {
                const row = activation.prepare('SELECT phase, owner FROM runs WHERE run=?').get(second.run)
                if (variant === 'shared-owner-replaced') {
                  expect(row).toEqual({ phase: 'serving', owner: replacement })
                } else {
                  expect(row?.phase).toBe('uncertain')
                }
              } finally { activation.close() }
              const state = db.prepare('SELECT phase, length(retirement_proof) AS proof FROM host_run WHERE run=?')
              // A technical retirement can finish before the management
              // receipt loses continuity. Neither can stand in for the other.
              const expected = variant === 'shared-owner-timeout' ? { phase: 'uncertain', proof: null }
                : { phase: 'retired', proof: 32 }
              await expect.poll(() => state.get(second.run), { timeout: 8000 }).toEqual(expected)
              expect(await child.stop()).toBe(true)
              expect(state.get(second.run)).toEqual(expected)
              expect(observe().counts).toEqual({ rev: 2, grants: 0, receipts: 2 })
              return
            }
            if (variant === 'shared-owner-handoff' || variant === 'shared-owner-withdrawn') {
              const state = db.prepare('SELECT phase, version, domains, retirement_proof FROM host_run WHERE run=?')
              const before = (run: string) => {
                const row = state.get(run)!
                return { ...row, domains: createHash('sha256').update(row.domains as Uint8Array).digest('hex') }
              }
              const owner = before(child.run)
              const prior = before(second.run)
              let done = false
              const stopping = second.stop().then(result => { done = true; return result })
              try {
                await expect.poll(() => existsSync(join(base, 'exit-prepared')) && before(second.run)?.phase,
                  { timeout: 8000 }).toBe('uncertain')
                expect(done).toBe(false)
                expect(before(second.run)).toMatchObject({ version: Number(prior.version) + 2,
                  domains: prior.domains, retirement_proof: null })
                expect(before(child.run)).toEqual(owner)
                expect(await child.stop()).toBe(false)
              } finally {
                writeFileSync(join(base, 'release-exit'), '')
              }
              const complete = variant === 'shared-owner-handoff'
              expect(await stopping).toBe(complete)
              const after = before(second.run)
              if (complete) {
                expect(after).toMatchObject({ version: Number(prior.version) + 3, phase: 'retired' })
                expect(after.retirement_proof).toHaveLength(32)
              } else {
                expect(after).toMatchObject({ version: Number(prior.version) + 2,
                  phase: 'uncertain', domains: prior.domains, retirement_proof: null })
              }
              expect(before(child.run)).toEqual(owner)
              expect(await child.stop()).toBe(true)
              expect(before(child.run)?.phase).toBe('retired')
              expect(before(second.run)).toEqual(after)
              expect(observe().counts).toEqual({ rev: 2, grants: 0, receipts: 2 })
              return
            }
            if (variant === 'shared-owner-first') {
              confirmed = true
              await expect(supervisor.activateEnhanced(child.run, version, Date.now() + 60_000)).rejects.toThrow('retirement-incomplete')
              expect(await child.stop()).toBe(false)
              await expect(supervisor.close()).rejects.toThrow('retirement-incomplete')
              expect(supervisor.removal()).toBeUndefined()
              expect(roster.all(child.run, second.run).every(row => row.phase !== 'retired')).toBe(true)
              await expect(supervisor.uninstall(removal)).rejects.toThrow('retirement-incomplete')
              await expect(supervisor.close()).rejects.toThrow('retirement-incomplete')
              await expect(supervisor.resumeUninstall(removal)).rejects.toThrow('retirement-incomplete')
              expect(peer.removal()).toMatchObject({ plan: removal, phase: 'closing', receipt: null })
              writeFileSync(join(base, 'check-closing'), '')
              await expect.poll(() => existsSync(join(base, 'closing-fenced')), { timeout: 5000 }).toBe(true)
              expect(await second.stop()).toBe(true)
              expect(roster.get(second.run, second.run)?.phase).toBe('retired')
              expect(roster.get(child.run, child.run)?.phase).not.toBe('retired')
              const receipt = await supervisor.resumeUninstall(removal)
              expect(await child.exited).toBe(true)
              expect(roster.all(child.run, second.run).every(row => row.phase === 'retired')).toBe(true)
              expect(JSON.parse(receipt)).toMatchObject({ plan: removal, reconciled: { count: 2 } })
              expect(peer.removal()).toMatchObject({ phase: 'uninstalled', receipt })
              await expect(supervisor.resumeUninstall(removal)).rejects.toThrow('retirement-incomplete')
              return
            }
            await expect(peer.uninstall(removal)).rejects.toThrow('retirement-incomplete')
            expect(await second.exited).toBe(true)
            expect(supervisor.removal()).toMatchObject({ plan: removal, phase: 'closing', receipt: null })
            expect(() => supervisor.start()).toThrow('installation-inert')
            await expect(peer.resumeUninstall(removal)).rejects.toThrow('retirement-incomplete')
            writeFileSync(join(base, 'check-closing'), '')
            await expect.poll(() => existsSync(join(base, 'closing-fenced')), { timeout: 5000 }).toBe(true)
            expect(await child.stop()).toBe(true)
            expect(roster.all(child.run, second.run).every(row => row.phase === 'retired')).toBe(true)
            await peer.close()
            const resumed = await openInstalledSupervisor(peerOptions)
            try {
              await expect(resumed.resumeUninstall(asId(randomUUID()))).rejects.toThrow('retirement-incomplete')
              await expect(supervisor.resumeUninstall(removal)).rejects.toThrow('retirement-incomplete')
              const parallel = await openInstalledSupervisor(peerOptions)
              try {
                const attempts = await Promise.allSettled([resumed.resumeUninstall(removal), parallel.resumeUninstall(removal)])
                expect(attempts.filter(item => item.status === 'rejected')).toHaveLength(1)
                const receipt = attempts.find(item => item.status === 'fulfilled')!.value
                const digest = sha256Hex([child.run, second.run].map(run => JSON.stringify(run) + '\n').join(''))
                expect(JSON.parse(receipt)).toMatchObject({ plan: removal, reconciled: { count: 2, digest } })
                await expect(resumed.resumeUninstall(removal)).rejects.toThrow('retirement-incomplete')
                expect(supervisor.removal()).toMatchObject({ phase: 'uninstalled', receipt })
              } finally { await parallel.close() }
              expect(observe().counts).toEqual({ rev: 2, grants: 0, receipts: 2 })
            } finally { await resumed.close() }
          } finally { db.close() }
        } finally { await peer.close() }
        return
      }
      if (cold && variant === 'activation-loss') {
        expect(await child.ready).toBe(true)
        const journal = installerDirectory(legacy)
        const digest = sha256Hex(canonicalJson(readInstallationPlan(journal)))
        const current = () => installedRunCurrent(journal, { ...plan.profile, run: child.run }, 'cli', digest)
        expect(current()).toBe(true)
        const path = authorityStorePaths(join(journal, 'activation-v1'), plan.profile.store).database
        const writer = new Worker(`
          const { parentPort, workerData } = require('node:worker_threads')
          const db = new (require('node:sqlite').DatabaseSync)(workerData)
          db.exec('BEGIN EXCLUSIVE')
          parentPort.once('message', () => setTimeout(() => {
            db.exec('ROLLBACK')
            db.close()
            parentPort.postMessage('released')
          }, 20))
          parentPort.postMessage('locked')
        `, { workerData: path, eval: true, execArgv: [] })
        try {
          expect(await once(writer, 'message')).toEqual(['locked'])
          expect(current()).toBe(false)
          const released = once(writer, 'message')
          writer.postMessage('release')
          const duringCommit = current()
          expect(await released).toEqual(['released'])
          expect(duringCommit).toBe(true)
        } finally { await writer.terminate() }
        const id = asId(randomUUID())
        expect(JSON.parse(await supervisor.uninstall(id))).toMatchObject({ plan: id, runs: [child.run] })
        expect(await child.exited).toBe(true)
        expect(current()).toBe(false)
        const directory = join(installerDirectory(legacy), 'activation-v1')
        expect(() => supervisor.start()).toThrow('installation-inert')
        await supervisor.close()
        renameSync(directory, directory + '.moved')
        await expect(openInstalledSupervisor(cold)).rejects.toThrow('installation-continuity-unknown')
        expect(existsSync(directory)).toBe(false)
        renameSync(directory + '.moved', directory)
        const reopened = await openInstalledSupervisor(cold)
        try {
          expect(reopened.removal()).toMatchObject({ phase: 'uninstalled', plan: id })
          expect(() => reopened.start()).toThrow('installation-inert')
        } finally { await reopened.close() }
        return
      }
      if (variant === 'journal-loss') {
        expect(await child.ready).toBe(true)
        const journal = authorityStorePaths(installerDirectory(legacy), 'profile-reservation-v1' as typeof plan.profile.store)
        renameSync(journal.database, journal.database + '.moved')
        writeFileSync(join(base, 'check-journal'), '')
        await expect.poll(() => existsSync(join(base, 'fenced')), { timeout: 5000 }).toBe(true)
        expect(await child.stop()).toBe(false)
        expect(observe()).toMatchObject({ run: { proof: null }, counts: { rev: 0, grants: 0, receipts: 0 } })
        expect(existsSync(journal.database)).toBe(false)
        return
      }
      if (variant.startsWith('retire-')) {
        expect(await child.ready).toBe(true)
        const planId = asId(randomUUID())
        await expect(supervisor.uninstall(planId)).rejects.toThrow('retirement-incomplete')
        expect(await child.exited).toBe(false)
        await expect(supervisor.resumeUninstall(planId)).rejects.toThrow('retirement-incomplete')
        expect(supervisor.removal()).toMatchObject({ phase: 'closing', plan: planId, receipt: null })
        expect(() => supervisor.start()).toThrow('installation-inert')
        const activation = new DatabaseSync(authorityStorePaths(join(base, 'activation-v1'), plan.profile.store).database, { readOnly: true })
        try {
          expect(activation.prepare('SELECT phase FROM runs WHERE run=?').get(child.run)).toMatchObject({ phase: 'uncertain' })
        } finally { activation.close() }
        expect(readFileSync(join(base, 'delegate-restored'), 'utf8')).toBe('yes')
        expect(observe()).toMatchObject({
          run: variant === 'retire-refused' || variant === 'retire-disconnect' ? { proof: null } : { phase: 'retired', proof: 32 },
          counts: { rev: 0, grants: 0, receipts: 0 },
        })
        return
      }
      if (variant === 'cleanup-error') {
        expect(await child.ready).toBe(true)
        expect(await child.stop()).toBe(false)
        expect(readFileSync(join(base, 'delegate-restored'), 'utf8')).toBe('yes')
        expect(observe()).toMatchObject({ run: { proof: null }, counts: { rev: 0, grants: 0, receipts: 0 } })
        return
      }
      if (changeOnApproval) {
        expect(await child.ready).toBe(false)
        expect(await child.exited).toBe(false)
        expect(inspected).toBe(changeAt)
        expect(observe().counts).toEqual({ rev: 0, grants: 0, receipts: 0 })
        expect(readFileSync(join(base, 'delegate-restored'), 'utf8')).toBe('yes')
        expect(existsSync(join(base, 'primary', 'dispatch.txt'))).toBe(false)
        expect(existsSync(join(fixture.outside, 'once.txt'))).toBe(false)
        expect(existsSync(join(legacy, 'multi_root_workspace.json'))).toBe(false)
        return
      }
      if (variant === 'index-fault') {
        const ready = await child.ready
        const checkpoint = join(base, 'native-phase')
        expect(ready, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'before Native setup').toBe(true)
        expect(existsSync(join(fixture.outside, 'once.txt'))).toBe(false)
        expect(await child.stop()).toBe(true)
        expect(observe()).toMatchObject({ run: { phase: 'retired', proof: 32 }, counts: { rev: 1, grants: 1, receipts: 1 } })
        const index = new DatabaseSync(authorityStorePaths(root, plan.profile.store).identityDatabase)
        try {
          index.exec('DROP TRIGGER fail_anchor')
          expect(index.prepare('SELECT rev FROM high_water').get()?.rev).toBe(0)
        } finally { index.close() }
        const next = supervisor.start()
        expect(next.run).not.toBe(child.run)
        expect(await next.ready).toBe(true)
        expect(await next.stop()).toBe(true)
        expect(observe().counts).toEqual({ rev: 1, grants: 1, receipts: 1 })
        expect(existsSync(join(fixture.outside, 'once.txt'))).toBe(false)
      } else if (variant === 'native-fixture' || variant === 'native-files' || variant === 'native-files-revocation' || variant === 'native-skills' || variant === 'native-context' || variant === 'native-context-home' || variant === 'native-worktree' || installed) {
        const ready = await child.ready
        markWorktree('ready-result')
        if (!ready) await child.exited
        if (variant === 'native-fixture') {
          // Rebuild a fixed record. Never forward child text, paths, IDs or error details.
          let row: Record<string, unknown> = {}
          try {
            const value = JSON.parse(readFileSync(join(base, 'native-refresh'), 'utf8'))
            if (value && typeof value === 'object') row = value
          } catch { /* A failed child may have stopped before the access check. */ }
          const steps = ['access', 'list', 'write']
          const codes = ['ok', 'storage-unavailable', 'authority-unavailable', 'outcome-unknown', 'cancelled', 'timeout', 'other']
          const times = [...steps.flatMap(key => [key + 'StartMs', key + 'EndMs']), 'contentMs']
          const flags = [...steps.flatMap(key => [key + 'AbortedBefore', key + 'AbortedAfter']),
            'singleSubmit', 'receipt', 'receiptMatches', 'committed', 'correlated', 'readBack', 'denied', 'unchanged']
          const report = {
            step: [...steps, 'content', 'complete'].find(step => step === row.step) ?? null,
            code: codes.find(code => code === row.code) ?? null,
            injections: ['none', 'once', 'multiple'].find(n => n === row.injections) ?? null,
            ...Object.fromEntries(times.map(key => [key, Number.isSafeInteger(row[key]) ? row[key] : null])),
            ...Object.fromEntries(flags.map(key => [key, typeof row[key] === 'boolean' ? row[key] : null])),
          }
          console.info('native-refresh ' + JSON.stringify(report))
          if (ready) {
            expect(report.step).toBe('complete')
            expect(Object.values(report)).not.toContain(null)
          }
        }
        if (!ready) {
          const checkpoint = join(base, 'native-phase')
          const phase = existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'before-services'
          const known = ['before-services', 'load-services', 'attach-authority', 'check-providers', 'primary-write', 'primary-read',
            'management-contract', 'independent-denial', 'add-member', 'submission-before-commit', 'submission-after-commit',
            'extra-write', 'target-drift', 'literal-edit', 'edit setup', 'unsupported edit', 'ambiguous edit', 'stale edit',
            'replace-all', 'patch-add', 'patch-multi-preflight', 'patch-multi', 'patch-multi-partial', 'patch-move', 'patch-update',
            'patch-conflict', 'patch-stale-delete', 'patch-delete', 'independent-after-edit', 'committed-refresh-failure',
            'remove-member', 'verify-revocation', 'worktree-add',
            'context-start', 'context-pin-moved', 'context-pin-stale', 'context-pin-sharing', 'context-stale-object', 'context-epoch', 'context-abort', 'context-request', 'context-loop', 'context-log', 'context-host', 'context-probe', 'context-missing', 'context-copy', 'context-cancel',
            'context-review', 'context-content', 'context-duplicate',
            'context-home', 'context-touch', 'context-route', 'context-withdraw', 'context-reapply', 'context-delivery', 'context-revoked']
          throw new Error('Native fixture stopped during ' + (known.includes(phase) ? phase : 'unknown'))
        }
        expect(readFileSync(join(base, 'primary', 'dispatch.txt'), 'utf8')).toBe('isolated')
        expect(readFileSync(join(fixture.outside, 'once.txt'), 'utf8')).toBe('one-shot')
        markWorktree('stop')
        expect(await child.stop(), 'Native child did not retire cleanly').toBe(true)
        expect(observe()).toMatchObject({ run: { phase: 'retired', proof: 32 },
          counts: { rev: variant === 'native-worktree' ? 9 : variant === 'native-skills' ? 5 : 3, grants: 0,
            receipts: variant === 'native-worktree' ? 9 : variant === 'native-skills' ? 5 : 3 } })
      } else {
        expect(await child.ready).toBe(false)
        expect(await child.exited).toBe(false)
        expect(readFileSync(join(base, child.run + '.evidence'), 'utf8')).toBe(pin.certification)
      }
      expect(existsSync(join(legacy, 'multi_root_workspace.json'))).toBe(false)
      bytes = stableJson({ ...catalog, rules: [...catalog.rules].reverse() })
      evidencePin = { ...pin, catalog: sha256Hex(bytes) }
      expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
      markWorktree('verified')
    } finally { await supervisor.close() }
  }

  it('passes the installed Profile only through child IPC and selects SQLite before the Registry opens JSON', async () => {
    const { base } = activationFixture()
    const { plan, root, endpointDirectory, oldLock } = await provisionCli(base)
    const supervisor = await openLaunchSupervisor({
      root: base, profile: plan.profile, host: 'cli',
      entry: fileURLToPath(new URL('../support/lifecycle-child.ts', import.meta.url)),
      args: [base], execArgv: NODE_SOURCE_ARGS,
      authorityAddress: { root, endpointDirectory, locator: plan.locator, config: sha256Hex('config'), health: sha256Hex('health') },
      inspect: () => ({ install, coreDigest, overlayDigest, artifact: sha256Hex('cli') }),
      confirm: async () => false,
    })
    try {
      for (const generation of [1, 2]) {
        const child = supervisor.start()
        expect(await child.ready).toBe(true)
        expect(readFileSync(join(base, child.run + '.cli'), 'utf8')).toBe('owner:' + generation)
        await expect(RegistryAuthorityLease.acquire(oldLock)).rejects.toMatchObject({ code: 'registry-contended' })
        expect(await child.stop()).toBe(true)
        await (await RegistryAuthorityLease.acquire(oldLock)).release()
        expect(existsSync(oldLock)).toBe(process.platform !== 'win32')
        expect(existsSync(join(base, 'legacy', 'multi_root_workspace.json'))).toBe(false)
      }
    } finally { await supervisor.close() }
  }, 60_000)

  async function removalFixture() {
    const { base } = activationFixture()
    const { plan: { profile } } = await provisionCli(base)
    const version = asU64('3')
    const confirm = vi.fn<Parameters<typeof openLaunchSupervisor>[0]['confirm']>(async () => true)
    const supervisor = await openLaunchSupervisor({
      root: base, profile, host: 'cli',
      entry: fileURLToPath(new URL('../support/lifecycle-child.ts', import.meta.url)),
      args: [base], execArgv: NODE_SOURCE_ARGS,
      inspect: () => ({ install, coreDigest, overlayDigest, artifact: sha256Hex('cli') }),
      desiredEnhancedVersion: () => version,
      confirmRestart: async () => true,
      confirm,
    })
    const db = new DatabaseSync(authorityStorePaths(join(base, 'activation-v1'), profile.store).database)
    const close = async () => { try { db.close() } finally { await supervisor.close() } }
    return { supervisor, db, close, confirm, version, profile }
  }

  it.each(['consumption', 'stale-consumption', 'closing', 'intent'])('refuses to stop the CLI before durable removal (%s)', async fault => {
    const { supervisor, db, close, confirm, version, profile } = await removalFixture()
    try {
      const child = supervisor.start()
      expect(await child.ready).toBe(true)
      const pending = await supervisor.request(child.run, version, Date.now() + 60_000)
      const plan = asId(randomUUID())
      const stale = fault === 'stale-consumption'
      if (stale) expect(db.prepare('INSERT INTO consumed VALUES(?)').run(plan).changes).toBe(1)
      const write = fault === 'consumption' || stale ? 'INSERT ON consumed'
        : fault === 'closing' ? 'INSERT ON removal' : 'UPDATE OF state ON intents'
      db.exec(`CREATE TRIGGER omit_write BEFORE ${write} BEGIN SELECT RAISE(IGNORE); END`)
      await expect(supervisor.uninstall(plan)).rejects.toThrow('retirement-incomplete')
      expect(supervisor.removal()).toBeUndefined()
      expect(db.prepare('SELECT plan FROM consumed WHERE plan=?').get(plan)).toEqual(stale ? { plan } : undefined)
      expect(db.prepare('SELECT phase FROM runs WHERE run=?').get(child.run)).toEqual({ phase: 'active' })
      expect(db.prepare('SELECT state FROM intents WHERE id=?').get(pending.id)).toEqual({ state: 'pending' })
      db.exec('DROP TRIGGER omit_write')
      const retry = stale ? asId(randomUUID()) : plan
      const receipt = await supervisor.uninstall(retry)
      expect(JSON.parse(receipt)).toMatchObject({ plan: retry, runs: [child.run] })
      expect(confirm.mock.calls).toHaveLength(2)
      for (const [index, call] of confirm.mock.calls.entries()) {
        expect(call.slice(0, 2)).toEqual(['uninstall', index === 0 ? plan : retry])
        expect(call[2]).toEqual({ profile: profile.id, store: profile.store,
          bindingEpoch: profile.bindingEpoch, host: 'cli', phase: 'uninstall' })
        expect(Object.isFrozen(call[2])).toBe(true)
      }
      expect(await child.exited).toBe(true)
      expect(db.prepare('SELECT state FROM intents WHERE id=?').get(pending.id)).toEqual({ state: 'cancelled' })
    } finally { await close() }
  })

  it('rechecks the committed removal receipt before reporting CLI retirement', async () => {
    const { supervisor, db, close, confirm, profile } = await removalFixture()
    try {
      const child = supervisor.start()
      expect(await child.ready).toBe(true)
      const plan = asId(randomUUID())
      db.exec(`CREATE TRIGGER lose_receipt AFTER UPDATE OF receipt ON removal WHEN NEW.receipt IS NOT NULL
        BEGIN UPDATE removal SET receipt=NULL WHERE owner=NEW.owner; END`)
      await expect(supervisor.uninstall(plan)).rejects.toThrow('retirement-incomplete')
      expect(await child.exited).toBe(true)
      expect(supervisor.removal()).toMatchObject({ phase: 'closing', receipt: null, plan })
      db.exec('DROP TRIGGER lose_receipt')
      confirm.mockResolvedValueOnce(false)
      await expect(supervisor.resumeUninstall(plan)).rejects.toThrow('confirmation-required')
      expect(() => supervisor.start()).toThrow('installation-inert')
      const receipt = await supervisor.resumeUninstall(plan)
      expect(JSON.parse(receipt)).toMatchObject({ plan, reconciled: { count: 1, digest: sha256Hex(JSON.stringify(child.run) + '\n') } })
      expect(supervisor.removal()).toMatchObject({ phase: 'uninstalled', plan, receipt })
      const restore = asId(randomUUID())
      await supervisor.reinstall(restore)
      expect(supervisor.removal()).toMatchObject({ phase: 'confirmed', restorePlan: restore, receipt })
      const base = { profile: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, host: 'cli' }
      expect(confirm.mock.calls.map(call => call.slice(0, 2))).toEqual([
        ['uninstall', plan], ['uninstall', plan], ['uninstall', plan], ['reinstall', restore]])
      expect(confirm.mock.calls.map(call => call[2])).toEqual([
        { ...base, phase: 'uninstall' },
        { ...base, phase: 'resume-uninstall' },
        { ...base, phase: 'resume-uninstall' },
        { ...base, phase: 'reinstall', priorPlan: plan, priorReceiptSha256: sha256Hex(receipt) },
      ])
      expect(confirm.mock.calls.every(call => Object.isFrozen(call[2]))).toBe(true)
    } finally { await close() }
  })

  it('rejects an unconsumed removal before asking to resume the old plan', async () => {
    const { supervisor, db, close, confirm, profile } = await removalFixture()
    try {
      const child = supervisor.start()
      expect(await child.ready).toBe(true)
      const plan = asId(randomUUID())
      db.exec('CREATE TRIGGER omit_receipt BEFORE UPDATE OF receipt ON removal BEGIN SELECT RAISE(IGNORE); END')
      await expect(supervisor.uninstall(plan)).rejects.toThrow('retirement-incomplete')
      expect(await child.exited).toBe(true)
      expect(supervisor.removal()).toMatchObject({ phase: 'closing', receipt: null, plan })
      db.exec('DROP TRIGGER omit_receipt')
      expect(db.prepare('DELETE FROM consumed WHERE plan=?').run(plan).changes).toBe(1)
      await expect(supervisor.resumeUninstall(plan)).rejects.toThrow('retirement-incomplete')
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm).toHaveBeenCalledWith('uninstall', plan, { profile: profile.id, store: profile.store,
        bindingEpoch: profile.bindingEpoch, host: 'cli', phase: 'uninstall' })
      expect(Object.isFrozen(confirm.mock.calls[0]?.[2])).toBe(true)
      expect(supervisor.removal()).toMatchObject({ phase: 'closing', receipt: null, plan })
      expect(() => supervisor.start()).toThrow('installation-inert')
    } finally { await close() }
  })

  it.each(['wrong-batch', 'receipt', 'consumption', 'uncertain', 'late-uncertain', 'restore-write', 'restore-loss'])('keeps the CLI inert across a lost reinstall proof (%s)', async fault => {
    const { supervisor, db, close, confirm, profile } = await removalFixture()
    try {
      const child = supervisor.start()
      expect(await child.ready).toBe(true)
      const plan = asId(randomUUID())
      const receipt = await supervisor.uninstall(plan)
      expect(await child.exited).toBe(true)
      const restore = asId(randomUUID())
      if (fault === 'wrong-batch') {
        const wrong = JSON.stringify({ ...JSON.parse(receipt), runs: [randomUUID()] })
        expect(db.prepare('UPDATE removal SET receipt=? WHERE plan=?').run(wrong, plan).changes).toBe(1)
        await expect(supervisor.reinstall(restore)).rejects.toThrow('retirement-incomplete')
        expect(confirm).toHaveBeenCalledTimes(1)
        expect(supervisor.removal()).toMatchObject({ phase: 'uninstalled', plan, receipt: wrong, restorePlan: null })
        expect(db.prepare('SELECT plan FROM consumed WHERE plan=?').get(restore)).toBeUndefined()
        expect(() => supervisor.start()).toThrow('installation-inert')
        return
      }
      if (fault === 'restore-loss') {
        await supervisor.reinstall(restore)
        expect(db.prepare('DELETE FROM consumed WHERE plan=?').run(restore).changes).toBe(1)
        expect(() => supervisor.start()).toThrow('installation-inert')
        expect(db.prepare('SELECT run, phase FROM runs').all()).toEqual([{ run: child.run, phase: 'clean' }])
        return
      }
      const answer = Promise.withResolvers<boolean>()
      confirm.mockImplementationOnce(() => answer.promise)
      const attempt = supervisor.reinstall(restore)
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(confirm.mock.calls[1]).toEqual(['reinstall', restore, {
        profile: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, host: 'cli',
        phase: 'reinstall', priorPlan: plan, priorReceiptSha256: sha256Hex(receipt),
      }])
      expect(Object.isFrozen(confirm.mock.calls[1]?.[2])).toBe(true)
      if (fault === 'receipt') {
        expect(db.prepare('UPDATE removal SET receipt=NULL WHERE plan=?').run(plan).changes).toBe(1)
      } else if (fault === 'consumption') {
        expect(db.prepare('DELETE FROM consumed WHERE plan=?').run(plan).changes).toBe(1)
      } else if (fault === 'uncertain') {
        expect(db.prepare("UPDATE runs SET phase='uncertain' WHERE run=?").run(child.run).changes).toBe(1)
      } else if (fault === 'late-uncertain') {
        db.exec(`CREATE TRIGGER lose_exit AFTER UPDATE OF restorePlan ON removal WHEN NEW.phase='confirmed'
          BEGIN UPDATE runs SET phase='uncertain' WHERE owner=NEW.owner; END`)
      } else {
        db.exec('CREATE TRIGGER omit_restore BEFORE INSERT ON consumed BEGIN SELECT RAISE(IGNORE); END')
      }
      answer.resolve(true)
      await expect(attempt).rejects.toThrow('retirement-incomplete')
      expect(db.prepare('SELECT phase FROM runs WHERE run=?').get(child.run)).toEqual({ phase: fault === 'uncertain' ? 'uncertain' : 'clean' })
      expect(supervisor.removal()).toMatchObject({ phase: 'uninstalled', plan, receipt: fault === 'receipt' ? null : receipt, restorePlan: null })
      expect(db.prepare('SELECT plan FROM consumed WHERE plan=?').get(restore)).toBeUndefined()
      expect(() => supervisor.start()).toThrow('installation-inert')
    } finally { await close() }
  })

  it('supervises CLI cold launch, observes exit and persists uninstall before one-shot reinstall', async () => {
    const { host, base } = await realAuthority()
    mkdirSync(join(base, 'ipc'), { mode: 0o700 })
    let allow = false
    let installed = true
    let restart = false
    let desired = asU64('3')
    let overlay = overlayDigest
    const confirmations: { action: string; plan: string; scope: unknown }[] = []
    const options = {
      root: base, profile: host.profile, host: 'cli' as const,
      entry: fileURLToPath(new URL('../support/lifecycle-child.ts', import.meta.url)),
      args: [base], execArgv: NODE_SOURCE_ARGS,
      inspect: () => installed ? { install, coreDigest, overlayDigest: overlay, artifact: sha256Hex('cli') } : undefined,
      confirm: async (action: string, plan: string, scope: unknown) => {
        confirmations.push({ action, plan, scope })
        return allow
      },
      desiredEnhancedVersion: () => desired,
      confirmRestart: async (plan: { host: string; version: string }) => {
        expect(plan).toMatchObject({ host: 'cli', version: desired, mode: 'enhanced', overlayDigest: overlay })
        return restart
      },
    }
    let supervisor = await openLaunchSupervisor(options)
    try {
      const first = supervisor.start()
      expect(await first.ready).toBe(true)
      expect(readFileSync(join(base, first.run + '.cli'), 'utf8')).toContain('/add-dirs')
      const version = asU64('3')
      const expiry = Date.now() + 60_000
      await expect(supervisor.request(first.run, version, 0)).rejects.toThrow('invalid-intent')
      await expect(supervisor.activateEnhanced(first.run, version, expiry)).rejects.toThrow('confirmation-required')
      restart = true
      const stale = supervisor.request(first.run, version, expiry)
      desired = asU64('4')
      await expect(stale).rejects.toThrow('desired-version-changed')
      desired = version
      const cancelled = await supervisor.request(first.run, version, expiry)
      expect(supervisor.cancel(cancelled.id)).toBe(true)
      expect(supervisor.cancel(cancelled.id)).toBe(false)
      const pending = await supervisor.request(first.run, version, expiry)
      expect(() => supervisor.start(pending)).toThrow('intent-not-claimable')
      expect(() => supervisor.start()).toThrow('pending-activation')
      expect(await first.stop()).toBe(true)
      overlay = sha256Hex('other-overlay')
      expect(() => supervisor.start(pending)).toThrow('installation-continuity-unknown')
      expect(() => supervisor.start()).toThrow('installation-continuity-unknown')
      overlay = overlayDigest
      expect(() => supervisor.start()).toThrow('pending-activation')
      expect(() => supervisor.start(cancelled)).toThrow('intent-not-claimable')
      expect(() => supervisor.start({ ...pending, version: asU64('4') })).toThrow('desired-version-changed')
      const second = supervisor.start(pending)
      expect(await second.ready).toBe(true)
      expect(second.run).not.toBe(first.run)
      expect(() => supervisor.start(pending)).toThrow('intent-not-claimable')
      const plan = asId(randomUUID())
      await expect(supervisor.uninstall(plan)).rejects.toThrow('confirmation-required')
      allow = true
      const receipt = await supervisor.uninstall(plan)
      expect(JSON.parse(receipt).runs).toEqual([second.run])
      expect(confirmations.at(-1)).toMatchObject({ action: 'uninstall', plan, scope: {
        profile: host.profile.id, store: host.profile.store, bindingEpoch: host.profile.bindingEpoch,
        host: 'cli', phase: 'uninstall' } })
      expect(Object.isFrozen(confirmations.at(-1)?.scope)).toBe(true)
      await supervisor.close()
      supervisor = await openLaunchSupervisor(options)
      expect(supervisor.removal()?.receipt).toBe(receipt)
      expect(() => supervisor.start()).toThrow('installation-inert')
      installed = false
      await expect(supervisor.reinstall(asId(randomUUID()))).rejects.toThrow('installation-continuity-unknown')
      installed = true
      await expect(supervisor.reinstall(plan)).rejects.toThrow()
      const restorePlan = asId(randomUUID())
      await supervisor.reinstall(restorePlan)
      expect(confirmations.at(-1)).toMatchObject({ action: 'reinstall', plan: restorePlan, scope: {
        profile: host.profile.id, store: host.profile.store, bindingEpoch: host.profile.bindingEpoch,
        host: 'cli', phase: 'reinstall', priorPlan: plan, priorReceiptSha256: sha256Hex(receipt) } })
      expect(Object.isFrozen(confirmations.at(-1)?.scope)).toBe(true)
      await expect(supervisor.reinstall(restorePlan)).rejects.toThrow('retirement-incomplete')
      const third = supervisor.start()
      expect(await third.ready).toBe(true)
      const activation = supervisor.activateEnhanced(third.run, version, Date.now() + 60_000)
      await expect(supervisor.request(third.run, version, Date.now() + 60_000)).rejects.toThrow('invalid-intent')
      const fourth = await activation
      expect(fourth.run).not.toBe(third.run)
      expect(await third.exited).toBe(true)
      writeFileSync(join(base, 'fail-cleanup'), '')
      await expect(supervisor.uninstall(asId(randomUUID()))).rejects.toThrow('retirement-incomplete')
      expect(supervisor.removal()?.phase).toBe('closing')
      expect(supervisor.removal()?.receipt).toBeNull()
      expect(() => supervisor.start()).toThrow('installation-inert')
    } finally {
      await supervisor.close()
    }
  }, 60_000)

  it('rejects local claim objects outside the inherited launch channel', async () => {
    const now = 1000
    const { base, cleanups } = activationFixture()
    const directory = join(base, 'boot')
    const coordinator = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const id = randomUUID()
    must(coordinator.registerIntent(intent(id, now)))
    const claim = must(coordinator.claim(request(id, now)))
    const reference = must(coordinator.bootReference(claim))
    const primaryRoot = join(base, 'boot-primary')
    mkdirSync(primaryRoot)
    const auth = await startLifecycleAuthority({
      root: join(base, 'authority'), endpointDirectory: join(base, 'endpoints'),
      primaryRoot, profileId, run: claim.run, fakePhysicalPaths: [primaryRoot],
      store: 'store-la-' + randomUUID().slice(0, 8),
    })
    cleanups.push(() => auth.dispose())
    must(await auth.bindOrigin())
    must(await auth.register())
    const options = {
      ...reference, install, coreDigest, artifact: sha256Hex('artifact'),
      profile: auth.profile, hostKind: 'web' as const, mode: 'enhanced' as const,
      authority: auth.facade, budget: auth.budget,
      enhanced: {
        sandboxBase: (argv: readonly string[]) => ({ argv }),
        resolveInvocation: () => fail<never>('invalid-ref', 'no tool dispatched'),
      },
    }
    expect(createManagedHost({ ...options, boot: {} }).ok).toBe(false)
    expect(createManagedHost({ ...options, coreDigest: overlayDigest }).ok).toBe(false)
    expect(createManagedHost({ ...options, hostKind: 'desktop' }).ok).toBe(false)
    expect(createManagedHost(options).ok).toBe(false)
    must(coordinator.failStartup(claim, 'startup interrupted'))
    expect(coordinator.bootReference(claim).ok).toBe(false)
  })

  it('keeps an abandoned transition closed across cancellation, expiration and claim', () => {
    const { base } = activationFixture()
    const directory = join(base, 'locked')
    const store = createFileActivationStore(directory)
    const coordinator = createActivationCoordinator({ store, now: () => 1000 })
    const id = randomUUID()
    const record = must(coordinator.registerIntent(intent(id, 1000)))
    expect(store.writeIntent(record, 'create')).toMatchObject({ error: { code: 'claim-consumed' } })
    mkdirSync(join(directory, 'transition-' + id + '.lock'))
    writeFileSync(join(directory, 'intent-partial.tmp'), '{')
    expect(store.listIntents()).toEqual([record])
    for (const result of [coordinator.cancelIntent(record.id), coordinator.expireIntents(record.expiresAtMs),
      coordinator.claim(request(id, record.expiresAtMs)), coordinator.claim(request(id, 1000))]) {
      expect(result).toMatchObject({ error: { code: 'claim-consumed' } })
    }
    expect(store.readIntent(record.id)).toEqual(record)
    expect(store.hasClaim(record.id)).toBe(false)
    rmSync(directory, { recursive: true })
    expect(store.listIntents()).toEqual([])
    expect(store.writeIntent(record, 'replace')).toMatchObject({ error: { code: 'activation-store-failed' } })
    expect(store.writeIntent({ ...record, state: 'cancelled' }, 'replace')).toMatchObject({ error: { code: 'activation-store-failed' } })
  })

  it('reconciles a durable claim after the corresponding intent write fails', () => {
    const { base } = activationFixture()
    const directory = join(base, 'interrupted')
    const store = createFileActivationStore(directory)
    const coordinator = createActivationCoordinator({
      now: () => 1000,
      store: { ...store, writeIntent(record, mode) {
        if (record.state === 'claimed') return fail('activation-store-failed', 'interrupted')
        return store.writeIntent(record, mode)
      } },
    })
    const id = randomUUID()
    const record = must(coordinator.registerIntent(intent(id, 1000)))
    expect(coordinator.claim(request(id, 1000))).toMatchObject({ error: { code: 'activation-store-failed' } })
    expect(store.readIntent(record.id)?.state).toBe('pending')
    const reopened = createActivationCoordinator({ store: createFileActivationStore(directory) })
    const status = must(reopened.status(record.id))
    expect(status.intents[0]).toMatchObject({ state: 'claimed', claimedBy: status.claim!.claimId, generation: status.claim!.generation })
    expect(reopened.cancelIntent(record.id)).toMatchObject({ error: { code: 'claim-consumed' } })
    expect(reopened.claim(request(id, 1000))).toMatchObject({ error: { code: 'claim-consumed' } })
  })

  it('never replays a reserved claim after generation exhaustion or a failed startup', () => {
    const { base } = activationFixture()
    const directory = join(base, 'exhausted')
    const store = createFileActivationStore(directory)
    const coordinator = createActivationCoordinator({ store, now: () => 1000 })
    const id = randomUUID()
    const record = must(coordinator.registerIntent(intent(id, 1000)))
    const claim = must(coordinator.claim(request(id, 1000)))
    expect(store.writeIntent(record, 'replace')).toMatchObject({ error: { code: 'claim-consumed' } })
    expect(coordinator.failStartup({ ...claim, claimId: asId(randomUUID()) }, 'wrong')).toMatchObject({ error: { code: 'claim-consumed' } })
    expect(coordinator.failStartup({ ...claim, intentId: asId(randomUUID()) }, 'missing')).toMatchObject({ error: { code: 'intent-missing' } })
    must(coordinator.failStartup(claim, 'failed'))
    const next = randomUUID()
    must(coordinator.registerIntent(intent(next, 1000)))
    writeFileSync(join(directory, 'generation-99999999999999999999.mark'), '')
    expect(coordinator.claim(request(next, 1000))).toMatchObject({ error: { code: 'activation-store-failed' } })
    expect(coordinator.claim(request(next, 1000))).toMatchObject({ error: { code: 'claim-consumed' } })
  })

  it('serializes cancellation and expiry against a launch that already read pending', () => {
    const { base } = activationFixture()
    for (const state of ['cancelled', 'expired'] as const) {
      const directory = join(base, state)
      const now = 1000
      const id = randomUUID()
      const store = createFileActivationStore(directory)
      const other = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
      const registered = must(other.registerIntent(intent(id, now)))
      const launch = createActivationCoordinator({
        now: () => now,
        store: {
          ...store,
          createClaim(intentId, make) {
            if (state === 'cancelled') must(other.cancelIntent(intentId))
            else must(other.expireIntents(registered.expiresAtMs))
            return store.createClaim(intentId, make)
          },
        },
      })
      expect(launch.claim(request(id, now))).toMatchObject({ ok: false, error: { code: 'intent-' + state } })
      expect(store.hasClaim(registered.id)).toBe(false)
      expect(store.readIntent(registered.id)?.state).toBe(state)
    }
  })

  it('allows only one concurrent cold start to consume a matching pending intent', async () => {
    const { base, cleanups } = activationFixture()
    const directory = join(base, 'activation')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const now = Date.parse('2026-12-19T00:00:00.000Z')
    const coordinator = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const intentId = '00000000-0000-4000-8000-000000000c11'
    must(coordinator.registerIntent(intent(intentId, now)))
    const script = writeClaimScript(base)
    const children = Array.from({ length: 5 }, () => runClaimChild(cleanups, script, {
      directory,
      now,
      request: request(intentId, now),
    }))
    const closed = children.map(({ child }) => new Promise<number | null>(resolve => child.once('close', resolve)))
    const results = await Promise.all(children.map(child => child.output))
    expect(await Promise.all(closed)).toEqual([0, 0, 0, 0, 0])
    const winners = results.filter(result => result.ok)
    const losers = results.filter(result => !result.ok)
    expect(winners, JSON.stringify(losers)).toHaveLength(1)
    expect(existsSync(join(directory, `transition-${intentId}.lock`))).toBe(true)
    expect(losers).toHaveLength(4)
    for (const loser of losers) expect(loser.error?.code).toBe('claim-consumed')
    const winner = winners[0]!
    expect(winner.value?.generation).toBe(asU64('1'))

    const reopened = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const status = must(reopened.status(asId(intentId)))
    expect(status.intents[0]?.state).toBe('claimed')
    expect(status.claim?.claimId).toBe(winner.value?.claimId)
    expect(must(reopened.status(asId(intentId))).claim?.boot).toBe(status.claim?.boot)
    expect(reopened.bootReference(status.claim!).ok).toBe(false)
    const localId = randomUUID()
    must(reopened.registerIntent(intent(localId, now)))
    const local = must(reopened.claim(request(localId, now)))
    const bootA = must(reopened.bootReference(local))
    const bootB = must(reopened.bootReference(local))
    expect(bootA.boot).toBe(bootB.boot)
    expect(bootA.activation).toBe(bootB.activation)
    expect(bootA.generation).toBe(local.generation)
    must(reopened.failStartup(local, 'assembly failed'))
    expect(reopened.bootReference(local).ok).toBe(false)
    const replay = reopened.claim(request(intentId, now))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('claim-consumed')
    expect(existsSync(join(directory, `claim-${intentId}.json`))).toBe(true)
    const files = readdirSync(directory)
    expect(files.filter(name => /success|grant|ready|marker/u.test(name))).toEqual([])
  }, 30_000)

  it('rejects stale or interrupted claims without replay or success markers', async () => {
    const { base, cleanups } = activationFixture()
    const directory = join(base, 'activation-crash')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const now = Date.parse('2026-12-19T00:00:00.000Z')
    const coordinator = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const intentId = '00000000-0000-4000-8000-000000000c21'
    must(coordinator.registerIntent(intent(intentId, now)))
    const stale = coordinator.claim(request(intentId, now, { targetHost: 'tui' }))
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('intent-mismatch')
    expect(must(coordinator.status(asId(intentId))).intents[0]?.state).toBe('pending')

    const script = writeClaimScript(base)
    const child = runClaimChild(cleanups, script, { directory, now, request: request(intentId, now), hangAfterClaim: true })
    const claimed = await child.output
    expect(claimed.ok).toBe(true)
    expect(claimed.value?.claimId).toBeDefined()
    child.child.kill('SIGKILL')
    await new Promise<void>(resolve => { child.child.once('exit', () => resolve()); if (child.child.exitCode !== null) resolve() })

    const afterCrash = createActivationCoordinator({ store: createFileActivationStore(directory), now: () => now })
    const status = must(afterCrash.status(asId(intentId)))
    expect(status.intents[0]?.state).toBe('claimed')
    expect(status.intents[0]?.state).not.toBe('pending')
    const replay = afterCrash.claim(request(intentId, now))
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('claim-consumed')
    const failed = afterCrash.failStartup(status.claim!, 'assembly interrupted')
    expect(failed.ok).toBe(true)
    if (failed.ok) {
      expect(failed.value.state).toBe('failed')
      expect(failed.value.state).not.toBe('pending')
    }
    const afterFailure = must(afterCrash.status(asId(intentId)))
    expect(afterFailure.intents[0]?.state).toBe('failed')
    expect(failed.ok && 'proof' in failed.value).toBe(false)
    const files = readdirSync(directory)
    expect(files.filter(name => /success|grant|ready|marker/u.test(name))).toEqual([])
    expect(files.some(name => name.startsWith('claim-'))).toBe(true)
    expect(files.some(name => name.startsWith('failure-'))).toBe(true)

    const freshId = '00000000-0000-4000-8000-000000000c22'
    must(afterCrash.registerIntent(intent(freshId, now)))
    const freshClaim = afterCrash.claim(request(freshId, now))
    expect(freshClaim.ok).toBe(true)
    if (freshClaim.ok) expect(BigInt(freshClaim.value.generation)).toBeGreaterThan(1n)
    expect(readFileSync(join(directory, `intent-${intentId}.json`), 'utf8')).toContain('"state":"failed"')
  }, 30_000)

  async function realAuthority(): Promise<{ host: LifecycleAuthorityHost; primary: string; extra: string; base: string }> {
    const { base, cleanups } = activationFixture()
    const primary = join(base, 'primary')
    const extra = join(base, 'extra')
    mkdirSync(primary, { recursive: true, mode: 0o700 })
    mkdirSync(extra, { recursive: true, mode: 0o700 })
    mkdirSync(join(base, 'endpoints'), { recursive: true, mode: 0o700 })
    const store = 'store-la-' + randomUUID().slice(0, 8)
    const host = await startLifecycleAuthority({
      root: join(base, 'authority'),
      endpointDirectory: join(base, 'endpoints'),
      primaryRoot: primary,
      platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
      store: store as never,
      fakePhysicalPaths: [primary, extra],
    })
    cleanups.push(() => host.dispose())
    must(await host.bindOrigin())
    must(await host.register())
    const added = await host.addRoot(extra, 'read-write')
    expect(added.ok).toBe(true)
    return { host, primary, extra, base }
  }

  it('defaults to Native without preference and preserves existing choices through rollback', async () => {
    const { host, base } = await realAuthority()
    const before = must(await host.list())
    const dbRoot = join(base, 'authority', 'stores')
    const directory = readdirSync(dbRoot)[0]!
    const dbBefore = readFileSync(join(dbRoot, directory, 'registry.sqlite'))

    const initial = createMigrationState()
    expect(initial.desiredMode).toBe('native')
    expect(initial.desiredExplicit).toBe(false)
    const freshInstall = applyMigration({ state: initial, limitations: [], nativeEquivalent: true })
    expect(freshInstall.desiredMode).toBe('native')

    const explicit = createMigrationState({
      desiredMode: 'enhanced',
      desiredVersion: asU64('4'),
      desiredExplicit: true,
    })
    const migrated = applyMigration({
      state: explicit,
      existingPreference: { mode: 'enhanced', version: asU64('4'), explicit: true },
      limitations: ['old-preference-retained'],
      nativeEquivalent: true,
    })
    expect(migrated.desiredMode).toBe('enhanced')
    expect(migrated.desiredExplicit).toBe(true)
    expect(evaluateRollbackCompatibility({
      storage: 'compatible', authSemantics: 'compatible', protocol: 'compatible', activation: 'unknown',
    }).ok).toBe(false)
    expect(migrated.desiredVersion).toBe(asU64('4'))

    expect(checkRollbackCompatibility({
      storage: 'compatible',
      authSemantics: 'compatible',
      protocol: 'compatible',
      activation: 'compatible',
    })).toEqual({ ok: true, value: { coldStartRequired: true } })
    const blocked = checkRollbackCompatibility({
      storage: 'compatible',
      authSemantics: 'compatible',
      protocol: 'compatible',
      activation: 'unknown',
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.error.code).toBe('rollback-incompatible')

    const after = must(await host.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.version.gen).toBe(before.version.gen)
    expect(readFileSync(join(dbRoot, directory, 'registry.sqlite')).equals(dbBefore)).toBe(true)
    expect(checkNativeEquivalence({ mode: 'native', roots: 1 }, { mode: 'native', roots: 1 }).ok).toBe(true)
    expect(checkNativeEquivalence({ mode: 'native' }, { mode: 'enhanced' }).ok).toBe(false)
  }, 30_000)

  it('reports migration limits once and keeps them queryable after dismissal', async () => {
    const { host, base } = await realAuthority()
    const before = must(await host.list())
    const stateFile = join(base, 'migration-state.json')
    const initial = createMigrationState()
    const migrated = applyMigration({
      state: initial,
      limitations: ['legacy-settings-imported', 'remote-actions-deferred'],
      nativeEquivalent: true,
    })
    writeFileSync(stateFile, JSON.stringify(migrated))
    const reloaded = JSON.parse(readFileSync(stateFile, 'utf8')) as typeof migrated
    expect(reloaded.notices).toEqual(['legacy-settings-imported', 'remote-actions-deferred'])
    const dismissed = dismissMigrationNotice(reloaded)
    writeFileSync(stateFile, JSON.stringify(dismissed))
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).dismissed).toBe(true)
    expect(migrationLimitations(dismissed).map(limit => limit.id)).toEqual(['legacy-settings-imported', 'remote-actions-deferred'])
    expect(migrationLimitations(dismissed).every(limit => limit.active)).toBe(true)

    expect(classifyInstallationContinuity({
      expectedInstall: install, observedInstall: null, uniqueInstallation: false, uninstalledMarker: false,
    })).toBe('unknown')
    const secondNotice = notifyMigrationLimit(dismissed, 'legacy-settings-imported')
    expect(secondNotice.notified).toBe(false)
    expect(secondNotice.diagnostic).toBe('notice-already-sent')
    expect(secondNotice.state.notices).toEqual(dismissed.notices)
    expect(secondNotice.state.diagnosticFailures).toContain('notice-already-sent:legacy-settings-imported')
    const firstNotice = notifyMigrationLimit(createMigrationState(), 'new-limit')
    expect(firstNotice.notified).toBe(true)
    expect(firstNotice.state.notices).toEqual(['new-limit'])

    const after = must(await host.list())
    expect(after.version.rev).toBe(before.version.rev)
    expect(after.rows.map(row => row.id)).toEqual(before.rows.map(row => row.id))
    expect(sha256Hex(JSON.stringify(dismissed.limitations))).toHaveLength(64)
  }, 30_000)
})
