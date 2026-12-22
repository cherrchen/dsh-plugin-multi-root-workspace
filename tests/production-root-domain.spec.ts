/**
 * Focused production wiring checks: stored-root classification delegates to
 * the package domain classifier, and the scope service's effective
 * writability, tool caps, and deny boundaries stay on the root contract.
 */

import { mkdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath, type SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import {
  additionalRootId,
  classifyStoredRoots,
  reservedRootBoundary,
  type RegisteredRoot,
  type RootAccess,
} from '../src/roots.ts'
import { MultiRootScopeService, type AdditionalWorkspaceRoot, type Config as ScopeConfig } from '../src/scope.ts'
import { createFixtureWorkspace, symlinkUnsupportedReason, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
let primary: string
const disposers: Array<() => Promise<void> | void> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-root-domain')
  primary = canonicalPath(fixture.workspace)
})

afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()!()
  fixture.dispose()
})

type GrantField = 'recordedPath' | 'readOnlyRecordedPath' | 'readWriteRecordedPath'

function storedRecord(
  path: string,
  id: string,
  grant: GrantField = 'recordedPath',
  recordedPath: string = path,
): RegisteredRoot {
  const access: RootAccess = grant === 'readOnlyRecordedPath'
    ? 'read-only'
    : grant === 'readWriteRecordedPath' ? 'read-write' : 'inherit'
  return {
    id: additionalRootId(id),
    path,
    access,
    [grant]: recordedPath,
    addedAt: '2026-09-12T00:00:00.000Z',
  }
}

function scopeRoot(path: string, id: string, access: RootAccess): AdditionalWorkspaceRoot {
  const canonical = canonicalPath(path)
  return { id, path: canonical, recordedPath: canonical, access }
}

function policy(workspaceRoot: string, mode: SandboxExecutionPolicy['mode'] = 'workspace-write'): SandboxExecutionPolicy {
  return { mode, workspaceRoot }
}

async function mountScope(
  roots: readonly AdditionalWorkspaceRoot[],
  config: ScopeConfig = {},
): Promise<MultiRootScopeService> {
  const ctx = new Context()
  const fiber = await ctx.plugin(MultiRootScopeService, config)
  disposers.push(async () => { await fiber.dispose() })
  ctx.multiRootScope.setAdditionalRoots(fixture.workspace, roots)
  return ctx.multiRootScope
}

describe('production stored-root classification', () => {
  it('follows the package observation through a canonical grant redirect', (context) => {
    const reason = symlinkUnsupportedReason()
    if (reason !== undefined) context.skip(reason)
    const target = join(fixture.base, 'target')
    const other = join(fixture.base, 'other')
    mkdirSync(target)
    mkdirSync(other)
    const link = join(fixture.base, 'link')
    symlinkSync(target, link, 'dir')
    const granted = canonicalPath(target)
    const record = storedRecord(link, 'alias', 'recordedPath', granted)

    const available = classifyStoredRoots(primary, [record])
    expect(available[0]?.state).toBe('available')
    expect(available[0]?.path).toBe(granted)

    unlinkSync(link)
    symlinkSync(other, link, 'dir')
    const redirected = classifyStoredRoots(primary, [record])
    expect(redirected[0]?.state).toBe('redirected')
    expect(redirected[0]?.path).toBe(link)
    expect(redirected[0]?.detail)
      .toBe(`the path now resolves to "${canonicalPath(other)}" instead of the registered "${granted}"`)
    expect(reservedRootBoundary(redirected[0]!)).toBe(granted)
  })

  it('keeps a multi-grant record structurally invalid and out of the conflict pass', () => {
    const healthy = join(fixture.base, 'healthy')
    const overlapping = join(healthy, 'inner')
    mkdirSync(overlapping, { recursive: true })
    const healthyCanonical = canonicalPath(healthy)
    const innerCanonical = canonicalPath(overlapping)
    const statuses = classifyStoredRoots(primary, [
      { ...storedRecord(innerCanonical, 'corrupt'), readOnlyRecordedPath: innerCanonical },
      storedRecord(healthyCanonical, 'healthy'),
    ])

    expect(statuses[0]?.state).toBe('invalid')
    expect(statuses[0]?.invalidReason).toBeUndefined()
    expect(statuses[0]?.detail).toBe('the record declares more than one grant (ambiguous access)')
    expect(reservedRootBoundary(statuses[0]!)).toBeUndefined()
    expect(statuses[1]?.state).toBe('available')
    expect(statuses[1]?.path).toBe(healthyCanonical)
    expect(reservedRootBoundary(statuses[1]!)).toBe(healthyCanonical)
  })

  it('withholds overlapping read-only and read-write grant fields as membership conflict', () => {
    const parent = join(fixture.base, 'parent')
    const child = join(parent, 'child')
    mkdirSync(child, { recursive: true })
    const parentCanonical = canonicalPath(parent)
    const childCanonical = canonicalPath(child)
    const statuses = classifyStoredRoots(primary, [
      storedRecord(parentCanonical, 'ro', 'readOnlyRecordedPath', parentCanonical),
      storedRecord(childCanonical, 'rw', 'readWriteRecordedPath', childCanonical),
    ])

    expect(statuses.map(status => status.state)).toEqual(['invalid', 'invalid'])
    expect(statuses.every(status => status.invalidReason === 'membership-conflict')).toBe(true)
    expect(statuses.every(status => status.detail?.includes('overlaps') === true)).toBe(true)
    expect(statuses.every(status => status.detail?.includes('remains in force') === true)).toBe(true)
    expect(reservedRootBoundary(statuses[0]!)).toBe(parentCanonical)
    expect(reservedRootBoundary(statuses[1]!)).toBe(childCanonical)
  })
})

describe('scope effective writability, tool caps, and deny boundaries', () => {
  it('derives writable and denied roots from the root access contract in every mode', async () => {
    const inherit = join(fixture.base, 'inherit')
    const fixed = join(fixture.base, 'fixed')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(inherit)
    mkdirSync(fixed)
    mkdirSync(readOnly)
    const inheritCanonical = canonicalPath(inherit)
    const fixedCanonical = canonicalPath(fixed)
    const readOnlyCanonical = canonicalPath(readOnly)
    const scope = await mountScope([
      scopeRoot(inherit, 'inherit', 'inherit'),
      scopeRoot(fixed, 'fixed', 'read-write'),
      scopeRoot(readOnly, 'read-only', 'read-only'),
    ])

    const workspaceWrite = scope.resolve(policy(fixture.workspace))
    expect(workspaceWrite.writableRoots).toEqual([inheritCanonical, fixedCanonical])
    expect(workspaceWrite.deniedRoots).toEqual([readOnlyCanonical])

    const readOnlyMode = scope.resolve(policy(fixture.workspace, 'read-only'))
    expect(readOnlyMode.writableRoots).toEqual([fixedCanonical])
    expect(readOnlyMode.deniedRoots).toEqual([inheritCanonical, readOnlyCanonical])

    const fullAccess = scope.resolve(policy(fixture.workspace, 'danger-full-access'))
    expect(fullAccess.writableRoots).toEqual([inheritCanonical, fixedCanonical])
    expect(fullAccess.deniedRoots).toEqual([readOnlyCanonical])
  })

  it('applies per-tool caps inside and outside a dispatch without changing membership', async () => {
    const inherit = join(fixture.base, 'inherit')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(inherit)
    mkdirSync(readOnly)
    const inheritCanonical = canonicalPath(inherit)
    const readOnlyCanonical = canonicalPath(readOnly)
    const scope = await mountScope([
      scopeRoot(inherit, 'inherit', 'inherit'),
      scopeRoot(readOnly, 'read-only', 'read-only'),
    ], { toolAccess: { bash: 'read-only' } })

    // Outside any dispatch a configured cap fails closed for the unknown tool.
    const outside = scope.resolve(policy(fixture.workspace))
    expect(outside.additionalRoots).toEqual([inheritCanonical, readOnlyCanonical])
    expect(outside.writableRoots).toEqual([])
    expect(outside.deniedRoots).toEqual([inheritCanonical, readOnlyCanonical])

    const uncapped = scope.withToolCap('read', () => scope.resolve(policy(fixture.workspace)))
    expect(uncapped.additionalRoots).toEqual([inheritCanonical, readOnlyCanonical])
    expect(uncapped.writableRoots).toEqual([inheritCanonical])
    expect(uncapped.deniedRoots).toEqual([readOnlyCanonical])

    const capped = scope.withToolCap('bash', () => scope.resolve(policy(fixture.workspace)))
    expect(capped.writableRoots).toEqual([])
    expect(capped.deniedRoots).toEqual([inheritCanonical, readOnlyCanonical])
    expect(scope.capsTool('bash')).toBe(true)
    expect(scope.capsTool('read')).toBe(false)
  })

  it('keeps the protected-home boundary under Full-access while restrictions apply', async () => {
    const home = join(fixture.base, 'dsh-home')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(home)
    mkdirSync(readOnly)
    const readOnlyCanonical = canonicalPath(readOnly)
    const homeCanonical = canonicalPath(home)
    const scope = await mountScope([
      scopeRoot(readOnly, 'read-only', 'read-only'),
    ], { dshHome: home })

    const fullAccess = scope.resolve(policy(fixture.workspace, 'danger-full-access'))
    expect(fullAccess.deniedRoots).toEqual([readOnlyCanonical, homeCanonical])
    expect(fullAccess.protectedHome).toBe(homeCanonical)

    const confined = scope.resolve(policy(fixture.workspace))
    expect(confined.deniedRoots).toEqual([readOnlyCanonical])
    expect(confined.protectedHome).toBeUndefined()

    scope.setRegistryAuthority(false)
    const unavailable = scope.resolve(policy(fixture.workspace, 'danger-full-access'))
    expect(unavailable.additionalRoots).toEqual([])
    expect(unavailable.deniedRoots).toEqual([readOnlyCanonical, homeCanonical])
    expect(unavailable.protectedHome).toBe(homeCanonical)
  })
})
