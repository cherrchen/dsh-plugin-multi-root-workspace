/**
 * Production wiring proofs for the package OPS protection ledger and the
 * scope's package config validators: the scope owns one ledger instance from
 * features/ops, compat re-exports that same implementation plus only the root
 * spawn-permit wrapper, and malformed config still fails closed with the
 * existing log/reason projection.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import * as Ops from '@dsh-plugin-multi-root-workspace/features/ops'
import * as CompatOps from '../src/compat/ops-tools.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
const disposers: Array<() => Promise<void> | void> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-ops-ledger')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (disposers.length > 0) await disposers.pop()!()
  fixture.dispose()
})

describe('package OPS protection ledger', () => {
  it('re-exports the exact package ledger implementation from the compat seam', () => {
    expect(CompatOps.createOpsProtectionState).toBe(Ops.createOpsProtectionState)
    expect(CompatOps.claimOpsProtection).toBe(Ops.claimOpsProtection)
    expect(CompatOps.revokeOpsProtection).toBe(Ops.revokeOpsProtection)
    expect(CompatOps.opsProtectionReady).toBe(Ops.opsProtectionReady)
    expect(CompatOps.assertOpsProtectionReady).toBe(Ops.assertOpsProtectionReady)
    expect(CompatOps.assertOpsProtectionOwner).toBe(Ops.assertOpsProtectionOwner)
    expect(CompatOps.enterOpsProtection).toBe(Ops.enterOpsProtection)
    expect(CompatOps.leaveOpsProtection).toBe(Ops.leaveOpsProtection)
    expect(CompatOps.drainOpsProtection).toBe(Ops.drainOpsProtection)
  })

  it('uses the package ledger lifecycle on the scope state without a second source', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(MultiRootScopeService)
    disposers.push(async () => { await fiber.dispose() })
    const state = ctx.multiRootScope.opsProtection
    const other = Ops.createOpsProtectionState()

    expect(Ops.opsProtectionReady(state)).toBe(false)
    expect(() => Ops.assertOpsProtectionReady(state)).toThrow(/not installed/)
    expect(() => Ops.enterOpsProtection(state)).toThrow(/not installed/)

    const token = Ops.claimOpsProtection(state)
    expect(Ops.opsProtectionReady(state)).toBe(true)
    expect(Ops.opsProtectionReady(other)).toBe(false)
    expect(() => Ops.assertOpsProtectionOwner(state, {})).toThrow(/replaced/)
    Ops.assertOpsProtectionOwner(state, token)
    expect(Ops.enterOpsProtection(state)).toBe(token)

    let drained = false
    const drain = Ops.drainOpsProtection(state).then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    Ops.leaveOpsProtection(state)
    await drain
    expect(drained).toBe(true)

    Ops.revokeOpsProtection(state, {})
    expect(Ops.opsProtectionReady(state)).toBe(true)
    Ops.revokeOpsProtection(state, token)
    expect(Ops.opsProtectionReady(state)).toBe(false)
  })

  it('keeps only the root AsyncLocalStorage spawn permit wrapper in compat', async () => {
    const state = Ops.createOpsProtectionState()
    const token = Ops.claimOpsProtection(state)
    expect(CompatOps.opsSpawnPermitted(state)).toBe(false)
    expect(CompatOps.withOpsSpawnPermit(state, () => {
      expect(CompatOps.opsSpawnPermitted(state)).toBe(true)
      return 'launched'
    })).toBe('launched')
    expect(CompatOps.opsSpawnPermitted(state)).toBe(false)

    const { promise, resolve } = Promise.withResolvers<boolean>()
    CompatOps.withOpsSpawnPermit(state, () => {
      setTimeout(() => { resolve(CompatOps.opsSpawnPermitted(state)) }, 0)
    })
    expect(await promise).toBe(false)
    Ops.revokeOpsProtection(state, token)
  })
})

describe('scope package config validation', () => {
  it('fails closed and preserves logs on invalid toolAccess and dshHome', async () => {
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    const ctx = new Context()
    const errors: string[] = []
    vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(value => typeof value === 'string' ? value : JSON.stringify(value)).join(' '))
    })
    const fiber = await ctx.plugin(MultiRootScopeService, {
      toolAccess: { bash: 'read-write' } as never,
      dshHome: 'relative/home',
    })
    disposers.push(async () => { await fiber.dispose() })
    const scope = ctx.multiRootScope

    expect(scope.toolAccessInvalid).toBe(true)
    expect(scope.toolCaps()).toEqual([])
    expect(scope.dshHomeConfig).toEqual({ kind: 'invalid' })
    expect(scope.capsTool('bash')).toBe(true)
    expect(scope.capsTool('read')).toBe(true)

    const messages = errors.join('\n')
    expect(messages).toContain('multi-root-workspace: invalid toolAccess config ')
    expect(messages).toContain('got {"bash":"read-write"}); no additional root is writable')
    expect(messages).toContain('multi-root-workspace: invalid dshHome config ')
    expect(messages).toContain('got "relative/home"); the DSH-home deny boundary is disabled')

    scope.setAdditionalRoots(fixture.workspace, [{
      id: 'root-0', path: extra, recordedPath: canonicalPath(extra), access: 'read-write',
    }])
    const resolved = scope.resolve({ mode: 'danger-full-access', workspaceRoot: fixture.workspace })
    expect(resolved.writableRoots).toEqual([])
    expect(resolved.deniedRoots).toContain(canonicalPath(extra))
    expect(resolved.protectedHome).toBeUndefined()
  })

  it('projects valid toolAccess and dshHome through the package parsers', async () => {
    const home = join(fixture.base, 'dsh-home')
    const extra = join(fixture.base, 'extra')
    mkdirSync(home)
    mkdirSync(extra)
    const ctx = new Context()
    const fiber = await ctx.plugin(MultiRootScopeService, {
      toolAccess: { edit: 'read-only' },
      dshHome: home,
    })
    disposers.push(async () => { await fiber.dispose() })
    const scope = ctx.multiRootScope
    expect(scope.toolAccessInvalid).toBe(false)
    expect(scope.toolCaps()).toEqual(['edit'])
    expect(scope.capsTool('edit')).toBe(true)
    expect(scope.capsTool('read')).toBe(false)
    expect(scope.dshHomeConfig).toEqual({ kind: 'configured', path: home })

    scope.setAdditionalRoots(fixture.workspace, [{
      id: 'root-0', path: extra, recordedPath: canonicalPath(extra), access: 'read-only',
    }])
    const resolved = scope.resolve({ mode: 'danger-full-access', workspaceRoot: fixture.workspace })
    expect(resolved.deniedRoots).toEqual([canonicalPath(extra), canonicalPath(home)])
    expect(resolved.protectedHome).toBe(canonicalPath(home))
  })
})
