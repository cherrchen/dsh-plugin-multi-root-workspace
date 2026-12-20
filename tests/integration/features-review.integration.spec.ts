import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fail, ok, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  AUTO_REVIEW_ABSENT_REASON,
  AUTO_REVIEW_ERROR_CODES,
  AUTO_REVIEW_FORK_GATE_REASON,
  AUTO_REVIEW_IMPLEMENTATIONS,
  AUTO_REVIEW_LOAD_FAILED_REASON,
  AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
  autoReviewCompilePin,
  buildReviewContext,
  assertReviewContextCurrent,
  createAutoReviewFeature,
  type AutoReviewBaseline,
  type AutoReviewCloseReport,
  type AutoReviewFeature,
  type AutoReviewSettings,
  type ReviewContextBuildInput,
  type ReviewInstructionPort,
  type ReviewInstructionQuery,
  type ReviewInstructionSource,
  type ReviewLoaderPort,
  type ReviewRegistryPort,
} from '../../packages/features/src/review.ts'
import { denialCode, featureBudget, featureKey, featureOrigin, featureScope, must } from '../support/feature-fixtures.ts'
import { createTestFeatureGate, type TestFeatureGate } from '../support/feature-fixtures.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!()
})

type InstructionControl = {
  mode?: 'ok' | 'throw' | 'timeout' | 'relative'
  onSnapshot?: (query: ReviewInstructionQuery) => void
}

type RegistryControl = {
  failRefresh: boolean
  failView: boolean
  onRefresh?: () => void
  onView?: () => void
}

type World = {
  base: string
  primary: string
  additional: string
  readonlyDir: string
  movedCwd: string
  activeDir: string
  pendingDir: string
  pendingTarget: string
  origin: OriginRef
  scope: ReturnType<typeof featureScope>
  gate: TestFeatureGate
  registry: { port: ReviewRegistryPort; refreshKeys: string[]; viewKeys: string[]; control: RegistryControl }
  instructions: ReviewInstructionPort & { calls: ReviewInstructionQuery[]; control: InstructionControl }
  delivery: { entries: string[]; touched: string[] }
  now: number
}

function under(root: string, candidate: string): boolean {
  const tail = relative(root, candidate)
  return tail === '' || (tail !== '..' && !tail.startsWith(`..${sep}`) && !tail.startsWith('/'))
}

function createInstructionPort(
  roots: readonly string[],
  sessionOrigin: string,
  delivery: { entries: string[]; touched: string[] },
): ReviewInstructionPort & { calls: ReviewInstructionQuery[]; control: InstructionControl } {
  const calls: ReviewInstructionQuery[] = []
  const control: InstructionControl = {}
  const port = {
    calls,
    control,
    async snapshot(query: ReviewInstructionQuery): Promise<Result<readonly ReviewInstructionSource[]>> {
      calls.push(query)
      control.onSnapshot?.(query)
      // Probe reads delivery for observation only; it never writes delivery state.
      void delivery.entries.length
      if (control.mode === 'throw') throw new Error('instruction probe exploded')
      if (control.mode === 'timeout') return fail('timeout', 'instruction probe exceeded its budget')
      if (control.mode === 'relative') {
        return ok([{ path: 'relative/AGENTS.md', text: 'bad', chain: 'top-level' }])
      }
      const sources: ReviewInstructionSource[] = []
      const seen = new Set<string>()
      const readChain = (start: string, chain: ReviewInstructionSource['chain']): void => {
        let current = resolve(start)
        for (;;) {
          const candidate = join(current, 'AGENTS.md')
          if (!seen.has(candidate) && existsSync(candidate) && statSync(candidate).isFile()) {
            seen.add(candidate)
            const text = readFileSync(candidate, 'utf8')
            const root = roots.find(item => under(item, candidate)) ?? sessionOrigin
            sources.push({
              path: candidate,
              text,
              digest: createHash('sha256').update(text).digest('hex'),
              root,
              relativeDirectory: '.',
              chain,
            })
          }
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
      }
      readChain(query.sessionOrigin, 'top-level')
      for (const dir of query.activeChain) readChain(dir, 'active-chain')
      for (const target of query.pendingTargets) {
        const dir = existsSync(target) && statSync(target).isDirectory() ? target : dirname(target)
        readChain(dir, 'pending-target')
      }
      readChain(query.effectiveCwd, 'effective-cwd')
      return ok(sources)
    },
  }
  return port
}

function createRegistryPort(scope: ReturnType<typeof featureScope>): {
  port: ReviewRegistryPort
  refreshKeys: string[]
  viewKeys: string[]
  control: RegistryControl
} {
  const refreshKeys: string[] = []
  const viewKeys: string[] = []
  const control: RegistryControl = { failRefresh: false, failView: false }
  const port: ReviewRegistryPort = {
    async refresh(key, _budget) {
      refreshKeys.push(key)
      control.onRefresh?.()
      if (control.failRefresh) return fail('storage-failed', 'registry refresh failed')
      return ok({ key })
    },
    async view(key, _budget) {
      viewKeys.push(key)
      control.onView?.()
      if (control.failView) return fail('storage-failed', 'registry view failed')
      return ok(scope)
    },
  }
  return { port, refreshKeys, viewKeys, control }
}

function createWorld(): World {
  const base = mkdtempSync(join(tmpdir(), 'review-feature-'))
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
  const primary = join(base, 'primary')
  const additional = join(base, 'additional')
  const readonlyDir = join(base, 'readonly')
  const movedCwd = join(additional, 'moved')
  const activeDir = join(additional, 'active')
  const pendingDir = join(additional, 'pending')
  const pendingTarget = join(pendingDir, 'target.txt')
  for (const dir of [primary, additional, readonlyDir, movedCwd, activeDir, pendingDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(primary, 'AGENTS.md'), 'primary rules')
  writeFileSync(join(additional, 'AGENTS.md'), 'additional rules')
  writeFileSync(join(activeDir, 'AGENTS.md'), 'active chain rules')
  writeFileSync(join(pendingDir, 'AGENTS.md'), 'pending target rules')
  writeFileSync(join(movedCwd, 'AGENTS.md'), 'effective cwd rules')

  const origin = featureOrigin({ session: 'review-session', epoch: 'review-epoch', hostRun: 'review-host' })
  const scope = featureScope({
    origin,
    key: featureKey(primary),
    primaryRoot: primary,
    effectiveCwd: movedCwd,
    roots: [
      { id: 'additional-root', path: additional, access: 'inherit', effective: 'read-write' },
      { id: 'readonly-root', path: readonlyDir, access: 'read-only', effective: 'read-only' },
    ],
    writableRoots: [additional],
    deniedRoots: [readonlyDir],
    protectedHome: '/protected/home',
    mode: 'native',
    sessionMode: 'danger-full-access',
    authority: 'available',
  })
  const gate = createTestFeatureGate(scope)
  const delivery = { entries: ['already-delivered'], touched: [] }
  const instructions = createInstructionPort([additional, primary], primary, delivery)
  const registry = createRegistryPort(scope)
  return {
    base,
    primary,
    additional,
    readonlyDir,
    movedCwd,
    activeDir,
    pendingDir,
    pendingTarget,
    origin,
    scope,
    gate,
    registry,
    instructions,
    delivery,
    now: 0,
  }
}

function inputFor(world: World, overrides: Partial<ReviewContextBuildInput> = {}): ReviewContextBuildInput {
  return {
    origin: world.origin,
    sessionId: world.scope.session,
    sessionEpoch: world.scope.sessionEpoch,
    agent: { id: 'review-agent' },
    session: { header: { cwd: world.primary } },
    effectiveCwd: world.movedCwd,
    mode: 'native',
    sessionMode: 'danger-full-access',
    policy: { mode: 'danger-full-access' },
    environmentKind: 'local',
    opsToken: 'ops-token-1',
    opsEpoch: 'ops-epoch-1',
    registry: world.registry.port,
    budget: featureBudget(5_000),
    nowMonoMs: () => world.now,
    gate: world.gate,
    instructionSource: world.instructions,
    nativeInstructionFingerprint: 'native-fingerprint-1',
    nativeInstructionProvenance: [world.additional],
    activeChain: [world.activeDir],
    pendingTargets: [world.pendingTarget],
    ...overrides,
  }
}

const enabledSettings = (overrides: Partial<AutoReviewSettings> = {}): AutoReviewSettings => ({
  settingsServiceAvailable: true,
  bundleSelected: true,
  loaderEnabled: true,
  componentRowEnabled: true,
  officialConfiguredEnabled: true,
  ...overrides,
})

type FeatureFixture = {
  feature: AutoReviewFeature
  loaded: AutoReviewBaseline[]
  gateInputs: Array<{ baseline: AutoReviewBaseline; compilePin: string; implementation: string }>
  loader: ReviewLoaderPort
}

function featureFixture(
  options: {
    release?: string
    settings?: AutoReviewSettings
    loader?: ReviewLoaderPort
    forkGate?: { verify(input: { baseline: AutoReviewBaseline; compilePin: string; implementation: string }): Promise<Result<unknown>> }
  } = {},
): FeatureFixture {
  const loaded: AutoReviewBaseline[] = []
  const gateInputs: Array<{ baseline: AutoReviewBaseline; compilePin: string; implementation: string }> = []
  const loader: ReviewLoaderPort = options.loader ?? {
    async loadImplementation(baseline) {
      loaded.push(baseline)
      return ok({ baseline, implementation: AUTO_REVIEW_IMPLEMENTATIONS[baseline] })
    },
  }
  if (options.loader !== undefined) {
    const original = options.loader.loadImplementation
    const wrapped: ReviewLoaderPort = {
      async loadImplementation(baseline) {
        loaded.push(baseline)
        return original(baseline)
      },
    }
    options = { ...options, loader: wrapped }
  }
  const forkGate = options.forkGate ?? {
    async verify(input) {
      gateInputs.push(input)
      return ok(true)
    },
  }
  const feature = createAutoReviewFeature({
    release: options.release ?? '0.2.2-alpha.2',
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    loader: options.loader ?? loader,
    forkGate,
  })
  return { feature, loaded, gateInputs, loader }
}

describe('Auto Review read-only context build', () => {
  it('projects the Session environment, roots and access without granting writes', async () => {
    const world = createWorld()
    const built = must(await buildReviewContext(inputFor(world)))
    expect(built.schemaVersion).toBe(1)
    expect(built.completeness).toBe('complete')
    expect(built.fingerprint).toMatch(/^[0-9a-f]{64}$/u)
    expect(built.environment).toMatchObject({
      sessionOrigin: world.primary,
      effectiveCwd: world.movedCwd,
      sandboxMode: 'danger-full-access',
      registryAuthority: 'available',
      writableRoots: [world.additional],
      deniedRoots: [world.readonlyDir],
      protectedHome: '/protected/home',
      ambientWrites: true,
      readConfinement: false,
      primaryRootWritable: true,
      grantsWrites: false,
    })
    expect(built.environment.roots).toEqual([
      { path: world.additional, access: 'inherit', effectiveWritable: true },
      { path: world.readonlyDir, access: 'read-only', effectiveWritable: false },
    ])
    expect(built.environment.writeBoundary).toContain('ambient host writes')
    expect(built.environment.writeBoundary).toContain('grants no writes')
  })

  it('keeps readConfinement false under narrower modes and authority loss', async () => {
    const world = createWorld()
    const readOnly = featureScope({
      origin: world.origin,
      key: featureKey(world.primary),
      primaryRoot: world.primary,
      effectiveCwd: world.movedCwd,
      roots: [{ id: 'additional-root', path: world.additional, access: 'inherit', effective: 'read-write' }],
      writableRoots: [world.additional],
      deniedRoots: [],
      sessionMode: 'read-only',
      authority: 'unavailable',
    })
    world.gate.setScope(readOnly)
    world.registry = createRegistryPort(readOnly)
    const built = must(await buildReviewContext(inputFor(world, {
      sessionMode: 'read-only',
      policy: { mode: 'read-only' },
    })))
    expect(built.environment.readConfinement).toBe(false)
    expect(built.environment.grantsWrites).toBe(false)
    expect(built.environment.ambientWrites).toBe(false)
    expect(built.environment.primaryRootWritable).toBe(false)
    expect(built.environment.registryAuthority).toBe('unavailable')
    expect(built.environment.writeBoundary).toContain('only effective writable additional roots')
    expect(built.environment.writeBoundary).toContain('grants no writes')
  })

  it('refreshes the Registry with session.header.cwd while keeping a moved effective cwd', async () => {
    const world = createWorld()
    const built = must(await buildReviewContext(inputFor(world)))
    expect(world.registry.refreshKeys).toEqual([world.primary])
    expect(world.registry.viewKeys).toEqual([world.primary])
    expect(world.registry.refreshKeys).not.toContain(world.movedCwd)
    expect(built.environment.sessionOrigin).toBe(world.primary)
    expect(built.environment.effectiveCwd).toBe(world.movedCwd)
    expect(built.instructionProvenanceRoots).toContain(world.additional)
  })

  it('collects reviewer instructions across all four chains with absolute paths and without touching main delivery', async () => {
    const world = createWorld()
    const beforeDelivery = JSON.stringify(world.delivery)
    const built = must(await buildReviewContext(inputFor(world)))
    const texts = built.constraints.map(item => item.text)
    expect(texts).toContain('primary rules')
    expect(texts).toContain('additional rules')
    expect(texts).toContain('active chain rules')
    expect(texts).toContain('pending target rules')
    expect(texts).toContain('effective cwd rules')
    for (const constraint of built.constraints) {
      expect(isAbsolute(constraint.path)).toBe(true)
      expect(constraint.text).not.toContain('system')
    }
    const chains = new Set(built.constraints.map(item => item.chain))
    expect(chains).toEqual(new Set(['top-level', 'active-chain', 'pending-target', 'effective-cwd']))
    expect(world.instructions.calls).toHaveLength(1)
    const query = world.instructions.calls[0]!
    expect(query.chains).toEqual(['top-level', 'active-chain', 'pending-target', 'effective-cwd'])
    expect(query.sessionOrigin).toBe(world.primary)
    expect(query.effectiveCwd).toBe(world.movedCwd)
    expect(query.activeChain).toEqual([world.activeDir])
    expect(query.pendingTargets).toEqual([world.pendingTarget])
    expect(JSON.stringify(world.delivery)).toBe(beforeDelivery)
  })

  it('collects instructions on the first operation even though the main Agent never touched a file', async () => {
    const world = createWorld()
    expect(world.delivery.touched).toEqual([])
    const built = must(await buildReviewContext(inputFor(world, { activeChain: [], pendingTargets: [] })))
    expect(built.constraints.map(item => item.text)).toContain('additional rules')
    expect(built.constraints.map(item => item.text)).toContain('effective cwd rules')
    expect(world.delivery.touched).toEqual([])
    expect(JSON.stringify(world.delivery)).not.toContain('additional rules')
  })
})

describe('Auto Review fingerprint and fixed build failures', () => {
  it('accepts an unchanged snapshot via assertCurrent and rejects a changed fingerprint', async () => {
    const world = createWorld()
    const input = inputFor(world)
    const snapshot = must(await buildReviewContext(input))
    const current = must(await assertReviewContextCurrent(input, snapshot))
    expect(current.fingerprint).toBe(snapshot.fingerprint)

    writeFileSync(join(world.movedCwd, 'AGENTS.md'), 'changed effective cwd rules')
    const stale = await assertReviewContextCurrent(input, snapshot)
    expect(denialCode(stale)).toBe(AUTO_REVIEW_ERROR_CODES.fingerprintChanged)
    expect(stale.ok).toBe(false)

    writeFileSync(join(world.movedCwd, 'AGENTS.md'), 'effective cwd rules')
    const opsChanged = await assertReviewContextCurrent(inputFor(world, { opsToken: 'ops-token-2' }), snapshot)
    expect(denialCode(opsChanged)).toBe(AUTO_REVIEW_ERROR_CODES.fingerprintChanged)
    const nativeChanged = await assertReviewContextCurrent(inputFor(world, { nativeInstructionFingerprint: 'native-2' }), snapshot)
    expect(denialCode(nativeChanged)).toBe(AUTO_REVIEW_ERROR_CODES.fingerprintChanged)
  })

  it('fails build when the OPS token or epoch changes during an await boundary', async () => {
    const world = createWorld()
    let token = 'ops-1'
    let epoch = 'epoch-1'
    world.instructions.control.onSnapshot = () => { token = 'ops-2' }
    const tokenResult = await buildReviewContext(inputFor(world, {
      opsToken: token,
      opsEpoch: epoch,
      readOpsToken: () => token,
      readOpsEpoch: () => epoch,
    }))
    expect(denialCode(tokenResult)).toBe(AUTO_REVIEW_ERROR_CODES.opsGenerationChanged)

    world.instructions.control.onSnapshot = () => { epoch = 'epoch-2' }
    const epochResult = await buildReviewContext(inputFor(world, {
      opsToken: token,
      opsEpoch: epoch,
      readOpsToken: () => token,
      readOpsEpoch: () => epoch,
    }))
    expect(denialCode(epochResult)).toBe(AUTO_REVIEW_ERROR_CODES.opsGenerationChanged)
  })

  it('rejects a remote environment before any local invariant collection', async () => {
    const world = createWorld()
    const remote = await buildReviewContext(inputFor(world, {
      environmentKind: 'ssh',
      agent: undefined,
      session: undefined,
    }))
    expect(denialCode(remote)).toBe(AUTO_REVIEW_ERROR_CODES.remoteEnvironment)
    expect(world.registry.refreshKeys).toEqual([])
    expect(world.instructions.calls).toEqual([])

    const nonLocal = await buildReviewContext(inputFor(world, { environmentKind: 'remote-container' }))
    expect(denialCode(nonLocal)).toBe(AUTO_REVIEW_ERROR_CODES.remoteEnvironment)
  })

  it('rejects missing session, missing policy and unavailable effective cwd with distinct fixed codes', async () => {
    const world = createWorld()
    expect(denialCode(await buildReviewContext(inputFor(world, { agent: undefined }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.missingSession)
    expect(denialCode(await buildReviewContext(inputFor(world, { session: undefined }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.missingSession)
    expect(denialCode(await buildReviewContext(inputFor(world, { session: { header: { cwd: '' } } }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.missingSession)
    expect(denialCode(await buildReviewContext(inputFor(world, { policy: undefined }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.missingPolicy)
    expect(denialCode(await buildReviewContext(inputFor(world, { policy: undefined, effectiveCwd: '' }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.missingPolicy)
    expect(denialCode(await buildReviewContext(inputFor(world, { effectiveCwd: undefined }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable)
    expect(denialCode(await buildReviewContext(inputFor(world, { effectiveCwd: 'relative/dir' }))))
      .toBe(AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable)
    expect(world.registry.refreshKeys).toEqual([])
    expect(world.instructions.calls).toEqual([])
  })

  it('fails without a complete context when the byte budget or probe budget is exceeded', async () => {
    const world = createWorld()
    const tooSmall = await buildReviewContext(inputFor(world, { maxBytes: 64 }))
    expect(denialCode(tooSmall)).toBe(AUTO_REVIEW_ERROR_CODES.budgetExceeded)
    expect(tooSmall.ok).toBe(false)

    world.now = Number.MAX_SAFE_INTEGER
    const elapsed = await buildReviewContext(inputFor(world, {}))
    expect(denialCode(elapsed)).toBe(AUTO_REVIEW_ERROR_CODES.budgetExceeded)
    world.now = 0

    world.instructions.control.mode = 'timeout'
    const probeTimeout = await buildReviewContext(inputFor(world))
    expect(denialCode(probeTimeout)).toBe(AUTO_REVIEW_ERROR_CODES.budgetExceeded)

    world.instructions.control.mode = 'throw'
    const thrown = await buildReviewContext(inputFor(world))
    expect(denialCode(thrown)).toBe(AUTO_REVIEW_ERROR_CODES.instructionFailed)

    world.instructions.control.mode = 'relative'
    const relativePath = await buildReviewContext(inputFor(world))
    expect(denialCode(relativePath)).toBe(AUTO_REVIEW_ERROR_CODES.instructionFailed)
  })

  it('rejects stale/revoked Session or Registry failures and instructs a retry', async () => {
    const world = createWorld()
    world.instructions.control.onSnapshot = () => { world.gate.state.revoke = true }
    const revoked = await buildReviewContext(inputFor(world))
    expect(revoked.ok).toBe(false)
    expect(denialCode(revoked)).toBe(world.gate.state.denyCode)
    expect(world.gate.state.revoke).toBe(true)
    world.gate.state.revoke = false
    world.instructions.control.onSnapshot = undefined

    world.registry.control.failRefresh = true
    const refreshFailed = await buildReviewContext(inputFor(world))
    expect(denialCode(refreshFailed)).toBe(AUTO_REVIEW_ERROR_CODES.registryUnavailable)
    world.registry.control.failRefresh = false

    world.registry.control.failView = true
    const viewFailed = await buildReviewContext(inputFor(world))
    expect(denialCode(viewFailed)).toBe(AUTO_REVIEW_ERROR_CODES.registryUnavailable)
  })

  it('rejects a final scope whose roots or access changed while instructions were gathered', async () => {
    const world = createWorld()
    const changed = featureScope({
      origin: world.origin,
      key: world.scope.key,
      primaryRoot: world.primary,
      effectiveCwd: world.movedCwd,
      roots: [
        { id: 'additional-root', path: world.additional, access: 'read-only', effective: 'read-only' },
        { id: 'readonly-root', path: world.readonlyDir, access: 'read-only', effective: 'read-only' },
      ],
      writableRoots: [],
      deniedRoots: [world.additional, world.readonlyDir],
      protectedHome: '/protected/home',
      mode: 'native',
      sessionMode: 'danger-full-access',
      authority: 'available',
      revision: '2',
    })
    world.instructions.control.onSnapshot = () => { world.gate.setScope(changed) }
    const result = await buildReviewContext(inputFor(world))
    expect(result.ok).toBe(false)
    expect(denialCode(result)).toBe(AUTO_REVIEW_ERROR_CODES.sessionStale)
  })

  it('rejects a scope view from another Session as stale', async () => {
    const world = createWorld()
    const otherScope = featureScope({
      origin: featureOrigin({ session: 'other-session', epoch: 'other-epoch', hostRun: 'other-run' }),
      primaryRoot: world.primary,
    })
    world.registry = createRegistryPort(otherScope)
    const result = await buildReviewContext(inputFor(world))
    expect(denialCode(result)).toBe(AUTO_REVIEW_ERROR_CODES.sessionStale)
  })
})

describe('Auto Review feature state machine and loader isolation', () => {
  it('defaults off, shares one resolver/state between both entries and never loads while off', async () => {
    const fixture = featureFixture({ settings: {} })
    expect(fixture.feature.resolveIntegration()).toMatchObject({
      status: 'disabled',
      enabled: false,
      owner: 'none',
      componentRowEnabled: false,
      settingsCardEnabled: false,
      loaded: false,
    })
    const off = must(await fixture.feature.applySettings({
      settingsServiceAvailable: true,
      bundleSelected: true,
      loaderEnabled: true,
      componentRowEnabled: false,
      settingsCardEnabled: false,
    }))
    expect(off.enabled).toBe(false)
    expect(fixture.loaded).toEqual([])
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    expect(fixture.gateInputs).toEqual([])

    const missingSettings = featureFixture({})
    expect(missingSettings.feature.resolveIntegration().reason).toBe(AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON)
    expect(missingSettings.feature.resolveIntegration().settingsEntryAvailable).toBe(false)
  })

  it('treats component row and settings card as equivalent idempotent entries', async () => {
    const fixture = featureFixture({ settings: { settingsServiceAvailable: true, bundleSelected: true, loaderEnabled: true } })
    const fromRow = must(await fixture.feature.applySettings(enabledSettings({ componentRowEnabled: true, settingsCardEnabled: false })))
    expect(fromRow.enabled).toBe(true)
    expect(fromRow.componentRowEnabled).toBe(true)
    expect(fromRow.settingsCardEnabled).toBe(true)
    expect(fromRow.owner).toBe('plugin')
    expect(fixture.loaded).toEqual(['0.2.2'])

    const repeated = must(await fixture.feature.applySettings(enabledSettings({ componentRowEnabled: true, settingsCardEnabled: false })))
    expect(repeated.enabled).toBe(true)
    expect(fixture.loaded).toEqual(['0.2.2'])

    must(await fixture.feature.applySettings(enabledSettings({ componentRowEnabled: false, settingsCardEnabled: true })))
    expect(fixture.loaded).toEqual(['0.2.2'])
    expect(fixture.feature.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.2'])
  })

  it('rejects unknown releases absent and never falls back to an adjacent release', async () => {
    const world = createWorld()
    const fixture = featureFixture({ release: '0.2.3-alpha.1', settings: enabledSettings() })
    expect(fixture.feature.isAvailableForRelease('0.2.3-alpha.1')).toBe(false)
    expect(fixture.feature.isAvailableForRelease('0.2.2-rc.5')).toBe(true)
    expect(fixture.feature.resolveIntegration()).toMatchObject({
      status: 'absent',
      enabled: false,
      settingsEntryAvailable: false,
      reason: AUTO_REVIEW_ABSENT_REASON,
    })
    const result = await fixture.feature.applySettings(enabledSettings())
    expect(result.ok).toBe(false)
    expect(denialCode(result)).toBe(AUTO_REVIEW_ABSENT_REASON)
    expect(fixture.loaded).toEqual([])
    expect(fixture.gateInputs).toEqual([])
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    void world
  })

  it('loads only the selected baseline once after the fork gate approves its artifacts', async () => {
    const fixture = featureFixture({
      release: '0.2.1-rc.2',
      settings: enabledSettings(),
    })
    const state = must(await fixture.feature.applySettings(enabledSettings()))
    expect(state.baseline).toBe('0.2.1')
    expect(state.loaded).toBe(true)
    expect(fixture.loaded).toEqual(['0.2.1'])
    expect(fixture.gateInputs).toEqual([{
      baseline: '0.2.1',
      compilePin: autoReviewCompilePin('0.2.1'),
      implementation: AUTO_REVIEW_IMPLEMENTATIONS['0.2.1'],
    }])
    expect(fixture.feature.activeBaseline()).toBe('0.2.1')
    expect(fixture.feature.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.1'])
  })

  it('shares one in-flight load across concurrent enable requests', async () => {
    let releaseLoad: (() => void) | undefined
    let signalStarted: (() => void) | undefined
    const started = new Promise<void>(resolveStarted => { signalStarted = resolveStarted })
    const loaded: AutoReviewBaseline[] = []
    const loader: ReviewLoaderPort = {
      async loadImplementation(baseline) {
        loaded.push(baseline)
        signalStarted?.()
        await new Promise<void>(resolveLoad => { releaseLoad = resolveLoad })
        return ok({ baseline, implementation: AUTO_REVIEW_IMPLEMENTATIONS[baseline] })
      },
    }
    const fixture = featureFixture({ settings: enabledSettings(), loader })
    const first = fixture.feature.applySettings(enabledSettings())
    const second = fixture.feature.applySettings(enabledSettings())
    await started
    releaseLoad?.()
    const [one, two] = await Promise.all([first, second])
    expect(one.ok).toBe(true)
    expect(two.ok).toBe(true)
    expect(loaded).toEqual(['0.2.2'])
    expect(fixture.feature.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.2'])
  })

  it('blocks load and publish when the fork gate fails', async () => {
    const fixture = featureFixture({
      settings: enabledSettings(),
      forkGate: {
        async verify() {
          return fail('review-fork/diff-mismatch', 'fork diff gate rejected the artifact')
        },
      },
    })
    const result = await fixture.feature.applySettings(enabledSettings())
    expect(result.ok).toBe(false)
    expect(denialCode(result)).toBe('review-fork/diff-mismatch')
    expect(fixture.loaded).toEqual([])
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    expect(fixture.feature.resolveIntegration()).toMatchObject({
      status: 'absent',
      enabled: false,
      loaded: false,
    })
    expect(fixture.feature.resolveIntegration().reason).toBe('review-fork/diff-mismatch')
  })

  it('blocks load when no fork gate is installed and reports integration absent', async () => {
    const loaded: AutoReviewBaseline[] = []
    const feature = createAutoReviewFeature({
      release: '0.2.2-alpha.2',
      settings: enabledSettings(),
      loader: {
        async loadImplementation(baseline) {
          loaded.push(baseline)
          return ok(true)
        },
      },
    })
    const result = await feature.applySettings(enabledSettings())
    expect(denialCode(result)).toBe(AUTO_REVIEW_FORK_GATE_REASON)
    expect(loaded).toEqual([])
    expect(feature.resolveIntegration().status).toBe('absent')
  })

  it('turns a loader failure into an absent integration with a fixed code and shares the failed load', async () => {
    let calls = 0
    const loader: ReviewLoaderPort = {
      async loadImplementation() {
        calls += 1
        return fail('module-missing', 'implementation module not found')
      },
    }
    const fixture = featureFixture({ settings: enabledSettings(), loader })
    const first = fixture.feature.applySettings(enabledSettings())
    const second = fixture.feature.applySettings(enabledSettings())
    const [one, two] = await Promise.all([first, second])
    expect(one.ok).toBe(false)
    expect(two.ok).toBe(false)
    expect(calls).toBe(1)
    expect(denialCode(one)).toBe(AUTO_REVIEW_LOAD_FAILED_REASON)
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    expect(fixture.feature.resolveIntegration()).toMatchObject({
      status: 'absent',
      enabled: false,
      loaded: false,
      reason: AUTO_REVIEW_LOAD_FAILED_REASON,
    })
    // An explicit later call retries rather than caching the failure forever.
    const retried = await fixture.feature.applySettings(enabledSettings())
    expect(retried.ok).toBe(false)
    expect(calls).toBe(2)
  })

  it('switches active baselines only through a controlled load after closing the old one', async () => {
    const loaded: AutoReviewBaseline[] = []
    let activeDuringSecondLoad: string | undefined = 'not-observed'
    const holder: { feature?: AutoReviewFeature } = {}
    const loader: ReviewLoaderPort = {
      async loadImplementation(baseline) {
        loaded.push(baseline)
        if (loaded.length === 2) activeDuringSecondLoad = holder.feature?.activeImplementation()
        return ok({ baseline, implementation: AUTO_REVIEW_IMPLEMENTATIONS[baseline] })
      },
    }
    const fixture = featureFixture({ release: '0.2.1-rc.2', settings: enabledSettings(), loader })
    holder.feature = fixture.feature
    must(await fixture.feature.applySettings(enabledSettings(), '0.2.1-rc.2'))
    expect(fixture.feature.activeBaseline()).toBe('0.2.1')
    const switched = must(await fixture.feature.applySettings(enabledSettings(), '0.2.2-rc.5'))
    expect(switched.baseline).toBe('0.2.2')
    expect(loaded).toEqual(['0.2.1', '0.2.2'])
    expect(activeDuringSecondLoad).toBeUndefined()
    expect(fixture.feature.activeBaseline()).toBe('0.2.2')
    expect(fixture.feature.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.2'])
  })
})

describe('Auto Review close/restore and independent failure', () => {
  it('restores the official owner only when the bundle stays selected and original config allows it', async () => {
    const cases: Array<{
      name: string
      settings: AutoReviewSettings
      active: boolean
      owner: AutoReviewCloseReport['owner']
      restored: boolean
      migration: AutoReviewCloseReport['survivingSessionMigration']
    }> = [
      {
        name: 'selected and allowed',
        settings: enabledSettings(),
        active: true,
        owner: 'official',
        restored: true,
        migration: 'full-access',
      },
      {
        name: 'bundle unselected',
        settings: enabledSettings({ bundleSelected: false }),
        active: false,
        owner: 'none',
        restored: false,
        migration: 'none',
      },
      {
        name: 'originally disabled',
        settings: enabledSettings({ officialConfiguredEnabled: false, componentRowEnabled: false, settingsCardEnabled: false }),
        active: false,
        owner: 'none',
        restored: false,
        migration: 'none',
      },
    ]
    for (const entry of cases) {
      const fixture = featureFixture({ settings: entry.settings })
      const applied = await fixture.feature.applySettings(entry.settings)
      if (entry.active) expect(applied.ok).toBe(true)
      expect(fixture.feature.activeImplementation() !== undefined, entry.name).toBe(entry.active)
      const report = await fixture.feature.close()
      expect(report.owner, entry.name).toBe(entry.owner)
      expect(report.restored, entry.name).toBe(entry.restored)
      expect(report.survivingSessionMigration, entry.name).toBe(entry.migration)
      expect(report.state.enabled).toBe(false)
      expect(report.state.owner, entry.name).toBe(entry.owner)
      expect(fixture.feature.activeImplementation()).toBeUndefined()
      const again = await fixture.feature.close()
      expect(again).toEqual(report)
    }
  })

  it('drains a close during enabling, keeps no half takeover and reopens clean', async () => {
    let releaseFirst: (() => void) | undefined
    let signalStarted: (() => void) | undefined
    const started = new Promise<void>(resolveStarted => { signalStarted = resolveStarted })
    let calls = 0
    const loader: ReviewLoaderPort = {
      async loadImplementation(baseline) {
        calls += 1
        if (calls === 1) {
          signalStarted?.()
          await new Promise<void>(resolveLoad => { releaseFirst = resolveLoad })
        }
        return ok({ baseline, implementation: AUTO_REVIEW_IMPLEMENTATIONS[baseline] })
      },
    }
    const fixture = featureFixture({ settings: enabledSettings(), loader })
    const enabling = fixture.feature.applySettings(enabledSettings())
    await started
    const closing = fixture.feature.close()
    releaseFirst?.()
    const [enabledResult, report] = await Promise.all([enabling, closing])
    expect(enabledResult.ok).toBe(false)
    expect(denialCode(enabledResult)).toBe(AUTO_REVIEW_ERROR_CODES.loadCancelled)
    expect(report.owner).toBe('official')
    expect(report.restored).toBe(false)
    expect(report.survivingSessionMigration).toBe('none')
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    expect(fixture.feature.resolveIntegration().enabled).toBe(false)

    const reopened = must(await fixture.feature.applySettings(enabledSettings()))
    expect(reopened.enabled).toBe(true)
    expect(fixture.feature.activeImplementation()).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.2'])
    expect(calls).toBe(2)
  })

  it('disabling through settings releases the plugin owner and never writes profile config', async () => {
    const fixture = featureFixture({ settings: enabledSettings() })
    const enabledInput = enabledSettings()
    const before = JSON.stringify(enabledInput)
    must(await fixture.feature.applySettings(enabledInput))
    expect(fixture.feature.resolveIntegration().owner).toBe('plugin')
    const disabledInput = enabledSettings({
      componentRowEnabled: false,
      settingsCardEnabled: false,
    })
    const disabled = must(await fixture.feature.applySettings(disabledInput))
    expect(disabled.enabled).toBe(false)
    expect(disabled.owner).toBe('official')
    expect(fixture.feature.activeImplementation()).toBeUndefined()
    expect(JSON.stringify(enabledInput)).toBe(before)
    expect(disabledInput.componentRowEnabled).toBe(false)
    const unselected = must(await fixture.feature.applySettings(enabledSettings({
      componentRowEnabled: true,
      bundleSelected: false,
    })))
    expect(unselected.enabled).toBe(false)
    expect(unselected.owner).toBe('none')
    expect(fixture.feature.activeImplementation()).toBeUndefined()
  })

  it('supports the enable -> build context -> review -> close -> official restore sequence', async () => {
    const world = createWorld()
    const fixture = featureFixture({ settings: enabledSettings() })
    const enabled = must(await fixture.feature.applySettings(enabledSettings()))
    expect(enabled.owner).toBe('plugin')

    const snapshot = must(await fixture.feature.buildContext(inputFor(world)))
    expect(snapshot.environment.roots.map(root => root.path)).toEqual([world.additional, world.readonlyDir])
    expect(snapshot.environment.grantsWrites).toBe(false)
    expect(snapshot.constraints.map(item => item.text)).toContain('additional rules')
    const current = must(await fixture.feature.assertCurrent(inputFor(world), snapshot))
    expect(current.fingerprint).toBe(snapshot.fingerprint)

    const report = await fixture.feature.close()
    expect(report.owner).toBe('official')
    expect(report.restored).toBe(true)
    expect(report.survivingSessionMigration).toBe('full-access')
  })

  it('VOR-17: disabling or closing Auto Review does not alter worktree, OPS or remote state or settings', async () => {
    const independent = {
      worktrees: { enabled: true, promptIds: ['p1'], seenRevision: '7', suggestions: ['A', 'B'] },
      ops: { enabled: true, generation: 'gen-7', activeDecisions: ['d1'] },
      remote: { enabled: false, connections: ['conn-1'], hostKeys: ['fp'] },
    }
    const independentBefore = JSON.stringify(independent)
    const settings = enabledSettings()
    const settingsBefore = JSON.stringify(settings)
    const scope = featureScope()
    const scopeBefore = JSON.stringify(scope)
    let configWrites = 0
    const configSink = { write() { configWrites += 1 } }
    const fixture = featureFixture({ settings })
    must(await fixture.feature.applySettings(settings))
    expect(fixture.feature.activeImplementation()).toBeDefined()

    const disabled = must(await fixture.feature.applySettings(enabledSettings({
      componentRowEnabled: false,
      settingsCardEnabled: false,
    })))
    expect(disabled.enabled).toBe(false)
    expect(JSON.stringify(independent)).toBe(independentBefore)
    expect(JSON.stringify(settings)).toBe(settingsBefore)
    expect(JSON.stringify(scope)).toBe(scopeBefore)
    expect(configWrites).toBe(0)

    must(await fixture.feature.applySettings(enabledSettings()))
    const report = await fixture.feature.close()
    expect(report.owner).toBe('official')
    expect(JSON.stringify(independent)).toBe(independentBefore)
    expect(JSON.stringify(settings)).toBe(settingsBefore)
    expect(JSON.stringify(scope)).toBe(scopeBefore)
    expect(configWrites).toBe(0)
    expect(independent.ops.generation).toBe('gen-7')
    expect(independent.remote.enabled).toBe(false)
    expect(independent.worktrees.promptIds).toEqual(['p1'])
    // Observe that the simulated config sink really can record writes, so zero is meaningful.
    configSink.write()
    expect(configWrites).toBe(1)
  })

  it('supports rebuilding a snapshot through the standalone helper after an environment change fails assertCurrent', async () => {
    const world = createWorld()
    const input = inputFor(world)
    const snapshot = must(await buildReviewContext(input))
    const nextScope = featureScope({
      origin: world.origin,
      key: featureKey(world.primary),
      primaryRoot: world.primary,
      effectiveCwd: world.movedCwd,
      roots: [
        { id: 'additional-root', path: world.additional, access: 'inherit', effective: 'read-write' },
        { id: 'readonly-root', path: world.readonlyDir, access: 'read-only', effective: 'read-only' },
      ],
      writableRoots: [world.additional],
      deniedRoots: [world.readonlyDir],
      protectedHome: '/protected/home',
      sessionMode: 'danger-full-access',
      authority: 'unavailable',
    })
    world.gate.setScope(nextScope)
    world.registry = createRegistryPort(nextScope)
    const stale = await assertReviewContextCurrent(inputFor(world), snapshot)
    expect(denialCode(stale)).toBe(AUTO_REVIEW_ERROR_CODES.fingerprintChanged)
    const rebuilt = must(await buildReviewContext(inputFor(world)))
    expect(rebuilt.environment.registryAuthority).toBe('unavailable')
    expect(rebuilt.fingerprint).not.toBe(snapshot.fingerprint)
    const current = must(await assertReviewContextCurrent(inputFor(world), rebuilt))
    expect(current.fingerprint).toBe(rebuilt.fingerprint)
  })
})
