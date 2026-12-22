/**
 * Focused production wiring checks for the filesystem fence: write
 * authorization runs through the execution package, while the pinned FsError
 * codes/messages, Full-access fast path, and authority-unavailable clamp stay
 * unchanged.
 */

import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MultiRootFileSystem } from '../src/fs.ts'
import { MultiRootScopeService, type Config as ScopeConfig } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { createFixtureWorkspace, symlinkUnsupportedReason, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
const cleanup: Array<() => Promise<void>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-fs-execution')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
  fixture.dispose()
})

async function mount(mode: SandboxMode, scopeConfig: ScopeConfig = {}) {
  const ctx = new Context()
  cleanup.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: fixture.workspace })
  await ctx.plugin(MultiRootScopeService, scopeConfig)
  await mountCompat(ctx)
  await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
  return ctx
}

async function denial(run: () => Promise<unknown>): Promise<FsError & { code?: string }> {
  const error = await run().then(() => undefined, (failure: unknown) => failure)
  expect(error).toBeInstanceOf(FsError)
  return error as FsError & { code?: string }
}

describe('production filesystem write authorization', () => {
  it('maps package tool-cap denials back to the pinned root messages', async () => {
    const writable = join(fixture.base, 'writable')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(writable)
    mkdirSync(readOnly)
    const ctx = await mount('workspace-write', { toolAccess: { write: 'read-only' } })
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'inherit' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])

    const capped = await denial(async () => ctx.fs.writeText(await ctx.fs.resolve(join(writable, 'capped.txt')), 'x'))
    expect(capped.code).toBe('FS_SANDBOX_DENIED')
    expect(capped.message).toBe(`cannot write "${join(writable, 'capped.txt')}": ${canonicalPath(writable)} is an additional root this call may not write`)

    const readOnlyDenial = await denial(async () => ctx.fs.writeText(await ctx.fs.resolve(join(readOnly, 'ro.txt')), 'x'))
    expect(readOnlyDenial.code).toBe('FS_SANDBOX_DENIED')
    expect(readOnlyDenial.message).toBe(`cannot write "${join(readOnly, 'ro.txt')}": ${canonicalPath(readOnly)} is a read-only additional root`)

    // The primary root stays outside the cap.
    await ctx.fs.writeText(await ctx.fs.resolve(join(fixture.workspace, 'primary.txt')), 'ok')
    expect(readFileSync(join(fixture.workspace, 'primary.txt'), 'utf8')).toBe('ok')
  })

  it('keeps the unavailable-authority clamp to the primary root under both writable modes', async () => {
    const fixed = join(fixture.base, 'fixed')
    mkdirSync(fixed)
    const ctx = await mount('workspace-write')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'fixed', path: fixed, recordedPath: canonicalPath(fixed), access: 'read-write' },
    ])
    ctx.multiRootScope.setRegistryAuthority(false)
    const primaryTarget = join(fixture.workspace, 'clamped.txt')
    await ctx.fs.writeText(await ctx.fs.resolve(primaryTarget), 'ok')
    expect(readFileSync(primaryTarget, 'utf8')).toBe('ok')

    const extraTarget = join(fixed, 'denied.txt')
    for (const mode of ['workspace-write', 'danger-full-access'] as const) {
      const refused = await denial(async () => ctx.fs.writeText(
        await ctx.fs.resolve(extraTarget), 'x', undefined, undefined, { mode, workspaceRoot: fixture.workspace },
      ))
      expect(refused.code, mode).toBe('FS_SANDBOX_DENIED')
      expect(refused.message, mode).toBe(`cannot write "${extraTarget}": file access denied under workspace-write mode`)
    }
  })

  it('re-resolves a stale Full-access target once a deny boundary exists', async (context) => {
    const reason = symlinkUnsupportedReason()
    if (reason !== undefined) context.skip(reason)
    const safe = join(fixture.workspace, 'safe')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(safe)
    mkdirSync(readOnly)
    writeFileSync(join(safe, 'file.txt'), 'safe')
    writeFileSync(join(readOnly, 'file.txt'), 'protected')
    const ctx = await mount('danger-full-access')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    const link = join(fixture.base, 'link')
    symlinkSync(safe, link, 'dir')
    const stale = await ctx.fs.resolve(join(link, 'file.txt'))
    unlinkSync(link)
    symlinkSync(readOnly, link, 'dir')
    const refused = await denial(() => ctx.fs.writeText(stale, 'bad'))
    expect(refused.code).toBe('FS_SANDBOX_DENIED')
    expect(refused.message).toContain('is a read-only additional root')
    expect(readFileSync(join(readOnly, 'file.txt'), 'utf8')).toBe('protected')
    expect(readFileSync(join(safe, 'file.txt'), 'utf8')).toBe('safe')
  })
})
