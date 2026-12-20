import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  OPS_ERROR_CODES,
  OPS_EVIDENCE_INCOMPLETE_CODE,
  createOpsCompatibilityFeature,
  type OpsFeature,
} from '@dsh-plugin-multi-root-workspace/features/ops'
import { authorizeWritePath, createNodeProcessHost, createProcessFence } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { FeatureScope } from '../../packages/features/src/internal/contracts.ts'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import {
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureScope,
  relativeTarget,
  type FeatureScopeOverrides,
  type TestFeatureGate,
} from '../support/feature-fixtures.ts'
import {
  createFixtureEnforcement,
  createTestAuthority,
  recordingSandbox,
  targetsForPaths,
  testBudget,
  testInvocation,
  testOrigin,
  testScope,
} from '../support/execution-fixtures.ts'

type Workspace = {
  base: string
  primary: string
  extra: string
  readOnly: string
  outside: string
}

let active: Workspace | null = null

function makeWorkspace(prefix: string): Workspace {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `mrw-features-ops-${prefix}-`)))
  const primary = join(base, 'primary')
  const extra = join(base, 'extra')
  const readOnly = join(base, 'read-only')
  const outside = join(base, 'outside')
  for (const directory of [primary, extra, readOnly, outside]) mkdirSync(directory)
  return { base, primary, extra, readOnly, outside }
}

beforeEach(() => {
  active = makeWorkspace('run')
})

afterEach(() => {
  if (active !== null) rmSync(active.base, { recursive: true, force: true })
  active = null
})

function opsScope(workspace: Workspace, overrides: FeatureScopeOverrides = {}): FeatureScope {
  return featureScope({
    primaryRoot: workspace.primary,
    effectiveCwd: workspace.primary,
    roots: [
      { id: 'rw', path: workspace.extra, access: 'read-write', effective: 'read-write' },
      { id: 'ro', path: workspace.readOnly, access: 'read-only', effective: 'read-only' },
    ],
    writableRoots: [workspace.primary, workspace.extra],
    deniedRoots: [workspace.readOnly],
    ...overrides,
  })
}

function enabledOps(scope: FeatureScope, enabled = true): { feature: OpsFeature; gate: TestFeatureGate } {
  const gate = createTestFeatureGate(scope)
  const feature = createOpsCompatibilityFeature({
    gate,
    release: '0.2.1',
    settingsAvailable: true,
    enabled,
  })
  return { feature, gate }
}

function guard(scope: FeatureScope, overrides: Record<string, unknown> = {}) {
  return {
    trustedDispatch: true,
    operation: 'ops_write_file',
    tool: 'ops_write_file',
    kind: 'exec',
    origin: scope.origin,
    scope,
    ...overrides,
  }
}

describe('S6-5E OPS compatibility with real filesystem effects', () => {
  it('refuses WW/RO calls with a deny boundary before the OPS body and writes nothing', async () => {
    const workspace = active!
    const scope = opsScope(workspace)
    const { feature, gate } = enabledOps(scope)
    const target = join(workspace.readOnly, 'ops-write.txt')
    const body = vi.fn(async () => {
      writeFileSync(target, 'ops-body-ran')
      return ok({ written: target })
    })

    const result = await feature.runGuarded(guard(scope, {
      targets: [relativeTarget('ro', ['ops-write.txt'])],
      argsHash: digestValue('ops-write'),
    }), featureBudget(), body)

    expect(denialCode(result)).toBe(OPS_ERROR_CODES.denyBoundary)
    expect(body).not.toHaveBeenCalled()
    expect(existsSync(target)).toBe(false)
    expect(gate.state.admissions).toHaveLength(1)
    expect(gate.state.admissions[0]?.operation).toBe('ops_write_file')
  })

  it('refuses Full-access boundaries without protection/capability proof while an admitted call writes normally', async () => {
    const workspace = active!
    const scope = opsScope(workspace, { sessionMode: 'danger-full-access' })
    const { feature } = enabledOps(scope)
    const target = join(workspace.primary, 'full-access-allowed.txt')

    const makeBody = () => vi.fn(async () => {
      writeFileSync(target, 'allowed-body')
      return ok({ path: target })
    })

    const noProtection = await feature.runGuarded(
      guard(scope, { protectionReady: false, capabilityProven: true }),
      featureBudget(),
      makeBody(),
    )
    expect(denialCode(noProtection)).toBe(OPS_ERROR_CODES.protectionUnavailable)
    expect(existsSync(target)).toBe(false)

    const unproven = await feature.runGuarded(
      guard(scope, { protectionReady: true, capabilityProven: false }),
      featureBudget(),
      makeBody(),
    )
    expect(denialCode(unproven)).toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(existsSync(target)).toBe(false)

    const background = await feature.runGuarded(
      guard(scope, {
        protectionReady: true,
        capabilityProven: true,
        backgroundBash: true,
        argv: ['ops-worker', '--background'],
        cwd: workspace.primary,
        stdin: 'stdin-handoff',
        launchLedger: { minted: true },
      }),
      featureBudget(),
      makeBody(),
    )
    expect(denialCode(background)).toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(existsSync(target)).toBe(false)

    const payload = ok({ path: target })
    const allowedBody = vi.fn(async () => {
      writeFileSync(target, 'allowed-body')
      return payload
    })
    const admitted = await feature.runGuarded(
      guard(scope, {
        protectionReady: true,
        capabilityProven: true,
        targets: [relativeTarget('root-1', ['full-access-allowed.txt'])],
      }),
      featureBudget(),
      allowedBody,
    )
    expect(admitted).toBe(payload)
    expect(allowedBody).toHaveBeenCalledTimes(1)
    expect(readFileSync(target, 'utf8')).toBe('allowed-body')
  })

  it('refuses forged mode and workspaceRoot overrides before the body', async () => {
    const workspace = active!
    const scope = opsScope(workspace)
    const { feature } = enabledOps(scope)
    const target = join(workspace.readOnly, 'bypass.txt')
    const body = vi.fn(async () => {
      writeFileSync(target, 'bypass')
      return ok('bypass')
    })

    const modeOverride = await feature.runGuarded(
      guard(scope, {
        requestedMode: 'danger-full-access',
        protectionReady: true,
        capabilityProven: true,
      }),
      featureBudget(),
      body,
    )
    expect(denialCode(modeOverride)).toBe(OPS_ERROR_CODES.invalidArguments)
    expect(body).not.toHaveBeenCalled()
    expect(existsSync(target)).toBe(false)

    const workspaceOverride = await feature.runGuarded(
      guard(scope, {
        workspaceRoot: workspace.readOnly,
        protectionReady: true,
        capabilityProven: true,
      }),
      featureBudget(),
      body,
    )
    expect(denialCode(workspaceOverride)).toBe(OPS_ERROR_CODES.invalidArguments)
    expect(body).not.toHaveBeenCalled()
    expect(existsSync(target)).toBe(false)
  })

  it('keeps the S6-3 native write fence unchanged across OPS off and on', async () => {
    const workspace = active!
    const executionScope = testScope({
      primary: workspace.primary,
      roots: [{ id: 'ro', path: workspace.readOnly, access: 'read-only' }],
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      tempRoots: [],
    })
    const origin = testOrigin()
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, executionScope)
    const scope = opsScope(workspace)
    const { feature } = enabledOps(scope, false)

    const nativeWrite = async (targetPath: string) => {
      const invocation = testInvocation({
        origin,
        tool: 'ops_write_file',
        kind: 'write',
        targets: targetsForPaths(executionScope, [targetPath]),
      })
      return await fixture.enforcement.withOperation(invocation, testBudget(), async handle => {
        const view = fixture.enforcement.assertActive(handle)
        const authorized = authorizeWritePath({
          scope: view.scope,
          canonicalTarget: targetPath,
          admission: view.admission,
        })
        if (!authorized.ok) return fail(authorized.error.code, authorized.error.message)
        writeFileSync(targetPath, 'native-payload')
        return ok({ written: targetPath })
      })
    }

    const deniedTarget = join(workspace.readOnly, 'native-denied.txt')
    const deniedOff = await nativeWrite(deniedTarget)
    expect(deniedOff.ok).toBe(false)
    if (!deniedOff.ok) expect(deniedOff.error.code).toBe('read-only-root')
    expect(existsSync(deniedTarget)).toBe(false)

    const opsOff = feature.guardBeforeBody(guard(scope))
    expect(opsOff.allowed).toBe(true)
    expect(opsOff.adapted).toBe(false)

    const primaryOffTarget = join(workspace.primary, 'native-off.txt')
    const allowedOff = await nativeWrite(primaryOffTarget)
    expect(allowedOff.ok).toBe(true)
    expect(readFileSync(primaryOffTarget, 'utf8')).toBe('native-payload')

    feature.setEnabled(true)
    const opsOn = feature.guardBeforeBody(guard(scope, {
      targets: [relativeTarget('ro', ['native-denied.txt'])],
    }))
    expect(opsOn.allowed).toBe(false)
    expect(opsOn.code).toBe(OPS_ERROR_CODES.denyBoundary)

    const deniedOn = await nativeWrite(deniedTarget)
    expect(deniedOn.ok).toBe(false)
    if (!deniedOn.ok) expect(deniedOn.error.code).toBe('read-only-root')
    expect(existsSync(deniedTarget)).toBe(false)

    const primaryOnTarget = join(workspace.primary, 'native-on.txt')
    const allowedOn = await nativeWrite(primaryOnTarget)
    expect(allowedOn.ok).toBe(true)
    expect(readFileSync(primaryOnTarget, 'utf8')).toBe('native-payload')

    feature.setEnabled(false)
    const deniedAfterOff = await nativeWrite(deniedTarget)
    expect(deniedAfterOff.ok).toBe(false)
    if (!deniedAfterOff.ok) expect(deniedAfterOff.error.code).toBe('read-only-root')
    expect(existsSync(deniedTarget)).toBe(false)
  })

  it('leaves the S6-4 process fence denial intact across OPS off, on and dispose', async () => {
    const workspace = active!
    const executionScope = testScope({
      primary: workspace.primary,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      tempRoots: [],
    })
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, executionScope)
    const policy = { mode: 'workspace-write' as const, workspaceRoot: workspace.primary }
    const host = createNodeProcessHost({ policy })
    const fence = createProcessFence({
      enforcement: fixture.enforcement,
      sandbox: recordingSandbox(),
      resolvePolicy: () => policy,
      resolveInvocation: context => ok(testInvocation({
        tool: context.entry,
        kind: 'process',
        targets: [],
      })),
    })
    const restore = fence.wrapShell(host.shell, 'execute')
    const scope = opsScope(workspace)
    const { feature } = enabledOps(scope, false)
    const marker = join(workspace.outside, 'process-marker.txt')
    const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`
    try {
      authority.state.revoked = true
      await expect(host.shell.execute({ argv: [process.execPath, '-e', script], timeoutMs: 5_000 }))
        .rejects.toMatchObject({ code: 'admission-denied' })
      expect(existsSync(marker)).toBe(false)

      feature.setEnabled(true)
      await expect(host.shell.execute({ argv: [process.execPath, '-e', script], timeoutMs: 5_000 }))
        .rejects.toMatchObject({ code: 'admission-denied' })
      expect(existsSync(marker)).toBe(false)

      authority.state.revoked = false
      const alive = await host.shell.execute({ argv: [process.execPath, '-e', "process.stdout.write('native-ok')"] })
      expect(alive.stdout).toBe('native-ok')

      feature.close()
      feature.dispose()
      const afterDispose = await host.shell.execute({ argv: [process.execPath, '-e', "process.stdout.write('native-still-ok')"] })
      expect(afterDispose.stdout).toBe('native-still-ok')
    } finally {
      restore()
    }
  })

  it('observes real file activity without mutating the result or leaking file content in warnings', () => {
    const workspace = active!
    const scope = opsScope(workspace, { deniedRoots: [] })
    const { feature } = enabledOps(scope)
    const filePath = join(workspace.primary, 'secret.txt')
    const secret = 'TOP-SECRET-REAL-FILE-CONTENT'
    writeFileSync(filePath, secret)
    expect(feature.guardBeforeBody(guard(scope)).allowed).toBe(true)
    const token = feature.captureToken()
    const original = { path: filePath, content: readFileSync(filePath, 'utf8') }

    const failed = feature.observeActivity({
      activityId: 'real-activity-failed',
      scope,
      token,
      trustedDispatch: true,
      fingerprint: createHash('sha256').update(secret).digest('hex'),
      computeSnapshot: () => { throw new Error(`raw-error-${secret}`) },
      liveEvidence: true,
      complete: true,
      result: original,
    })
    expect(failed.result).toBe(original)
    expect(failed.observation.incomplete).toBe(true)
    expect(failed.observation.complete).toBe(false)
    expect(failed.observation.eligible).toBe(false)
    expect(failed.observation.reason).toBe(OPS_EVIDENCE_INCOMPLETE_CODE)
    expect(failed.observation.warnings).toEqual([{
      code: OPS_EVIDENCE_INCOMPLETE_CODE,
      activityId: 'real-activity-failed',
      field: 'snapshot',
      message: 'OPS file activity evidence is incomplete',
    }])
    const warningText = JSON.stringify(failed.observation)
    expect(warningText).not.toContain(secret)
    expect(warningText).not.toContain('raw-error')
    expect(readFileSync(filePath, 'utf8')).toBe(secret)

    const valid = feature.observeActivity({
      activityId: 'real-activity-valid',
      scope,
      token,
      trustedDispatch: true,
      fingerprint: createHash('sha256').update(secret).digest('hex'),
      snapshotDigest: digestValue(original),
      liveEvidence: true,
      complete: true,
      result: original,
    })
    expect(valid.result).toBe(original)
    expect(valid.observation.eligible).toBe(true)
    expect(valid.observation.complete).toBe(true)

    const historical = feature.observeActivity({
      activityId: 'real-activity-historical',
      scope,
      token,
      liveEvidence: false,
      complete: true,
      persistHistorical: true,
      result: original,
    })
    expect(historical.result).toBe(original)
    expect(historical.observation.eligible).toBe(false)
    expect(historical.observation.reason).toBe(OPS_ERROR_CODES.missingLiveEvidence)
  })

  it('handles off/on/off over a real read-only root while preserving setting publication and native independence', async () => {
    const workspace = active!
    const scope = opsScope(workspace)
    const gate = createTestFeatureGate(scope)
    const feature = createOpsCompatibilityFeature({
      gate,
      release: '0.2.1',
      settingsAvailable: true,
      enabled: false,
    })
    expect(feature.status().enabled).toBe(false)
    const nativeNote = feature.describeNativeIndependence()

    const writeViaOps = (name: string) => {
      const target = join(workspace.readOnly, name)
      return {
        target,
        body: vi.fn(async () => {
          writeFileSync(target, name)
          return ok({ wrote: name })
        }),
      }
    }

    const offFirst = writeViaOps('off-first.txt')
    const offResult = await feature.runGuarded(guard(scope), featureBudget(), offFirst.body)
    expect(offResult.ok).toBe(true)
    expect(readFileSync(offFirst.target, 'utf8')).toBe('off-first.txt')

    feature.setEnabled(true)
    const tokenWhileOn = feature.captureToken()
    expect(tokenWhileOn).toBeDefined()
    const onAttempt = writeViaOps('on-denied.txt')
    const onResult = await feature.runGuarded(guard(scope), featureBudget(), onAttempt.body)
    expect(denialCode(onResult)).toBe(OPS_ERROR_CODES.denyBoundary)
    expect(onAttempt.body).not.toHaveBeenCalled()
    expect(existsSync(onAttempt.target)).toBe(false)

    feature.setEnabled(false)
    expect(denialCode(feature.checkReviewToken(tokenWhileOn))).toBe(OPS_ERROR_CODES.generationChanged)
    const offSecond = writeViaOps('off-second.txt')
    const offAgain = await feature.runGuarded(guard(scope), featureBudget(), offSecond.body)
    expect(offAgain.ok).toBe(true)
    expect(readFileSync(offSecond.target, 'utf8')).toBe('off-second.txt')

    const status = feature.status()
    expect(status.enabled).toBe(false)
    expect(status.settingsField.published).toBe(true)
    expect(status.settingsField.editable).toBe(true)
    expect(status.nativeFenceNote).toBe(nativeNote.nativeFenceNote)
    expect(feature.describeNativeIndependence()).toEqual(nativeNote)
  })
})
