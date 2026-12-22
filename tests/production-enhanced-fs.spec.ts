/**
 * Production filesystem wiring through the execution package's Enhanced
 * filesystem provider: denied roots, redirected admitted parents and symlink
 * escapes are rejected before any write or mutation, while authorized effects
 * keep the public FsError/outcome contract.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FsError } from '@deepseek-ai/dsh-fs'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MultiRootFileSystem } from '../src/fs.ts'
import { isMultiRootProvider } from '../src/providers.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { createFixtureWorkspace, symlinkUnsupportedReason, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
const cleanup: Array<() => Promise<void>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-enhanced-fs')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
  fixture.dispose()
})

async function mount(mode: SandboxMode) {
  const ctx = new Context()
  cleanup.push(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: fixture.workspace })
  await ctx.plugin(MultiRootScopeService)
  await mountCompat(ctx)
  await ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace })
  return ctx
}

async function denial(run: () => Promise<unknown>): Promise<FsError & { code?: string }> {
  const error = await run().then(() => undefined, (failure: unknown) => failure)
  expect(error).toBeInstanceOf(FsError)
  expect((error as FsError).code).toBe('FS_SANDBOX_DENIED')
  return error as FsError & { code?: string }
}

const hunks = [{ lineNumber: 1, oldLines: ['before'], newLines: ['after'], isEndOfFile: false }]

describe('production Enhanced filesystem fence', () => {
  it('rejects denied roots before any write or mutation', async () => {
    const writable = join(fixture.base, 'writable')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(writable)
    mkdirSync(readOnly)
    const ctx = await mount('workspace-write')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    const existing = join(readOnly, 'existing.txt')
    writeFileSync(existing, 'before\n')
    const primary = join(fixture.workspace, 'primary.txt')
    writeFileSync(primary, 'primary\n')

    const refused = [
      await denial(async () => await ctx.fs.writeText(await ctx.fs.resolve(join(readOnly, 'new.txt')), 'no')),
      await denial(async () => await ctx.fs.editText(await ctx.fs.resolve(existing), { oldString: 'before', newString: 'no', replaceAll: false })),
    ]
    if (typeof ctx.fs.writeBytes === 'function') {
      refused.push(await denial(async () => await ctx.fs.writeBytes(await ctx.fs.resolve(join(readOnly, 'new.bin')), new Uint8Array([1]))))
    }
    if (typeof ctx.fs.patchText === 'function') {
      refused.push(await denial(async () => await ctx.fs.patchText(await ctx.fs.resolve(existing), hunks)))
    }
    if (typeof ctx.fs.deleteFile === 'function') {
      refused.push(await denial(async () => await ctx.fs.deleteFile(await ctx.fs.resolve(existing))))
    }
    if (typeof ctx.fs.moveFile === 'function') {
      refused.push(
        await denial(async () => await ctx.fs.moveFile(await ctx.fs.resolve(primary), await ctx.fs.resolve(join(readOnly, 'moved.txt')), {})),
        await denial(async () => await ctx.fs.moveFile(await ctx.fs.resolve(existing), await ctx.fs.resolve(join(fixture.workspace, 'stolen.txt')), {})),
      )
    }
    for (const error of refused) {
      expect(error.message).toContain(`${canonicalPath(readOnly)} is a read-only additional root`)
    }
    expect(readFileSync(existing, 'utf8')).toBe('before\n')
    expect(readFileSync(primary, 'utf8')).toBe('primary\n')
    expect(existsSync(join(readOnly, 'new.txt'))).toBe(false)
    expect(existsSync(join(readOnly, 'new.bin'))).toBe(false)
    expect(existsSync(join(readOnly, 'moved.txt'))).toBe(false)
    expect(existsSync(join(fixture.workspace, 'stolen.txt'))).toBe(false)
  })

  it('rejects redirected admitted parents before any write or mutation', async (context) => {
    const reason = symlinkUnsupportedReason()
    if (reason !== undefined) {
      context.skip(reason)
      return
    }
    const writable = join(fixture.base, 'writable')
    const readOnly = join(fixture.base, 'read-only')
    const parent = join(writable, 'parent')
    mkdirSync(writable)
    mkdirSync(readOnly)
    mkdirSync(parent)
    const protectedFile = join(readOnly, 'file.txt')
    writeFileSync(protectedFile, 'before\n')
    writeFileSync(join(parent, 'file.txt'), 'before\n')
    const ctx = await mount('workspace-write')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    const stale = await ctx.fs.resolve(join(parent, 'file.txt'))
    const primary = join(fixture.workspace, 'primary.txt')
    writeFileSync(primary, 'primary\n')
    rmSync(parent, { recursive: true, force: true })
    symlinkSync(readOnly, parent, 'dir')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])

    const redirected = join(parent, 'file.txt')
    const refused = [
      await denial(() => ctx.fs.writeText(stale, 'no')),
      await denial(async () => await ctx.fs.writeText(await ctx.fs.resolve(redirected), 'no')),
      await denial(() => ctx.fs.editText(stale, { oldString: 'before', newString: 'no', replaceAll: false })),
    ]
    if (typeof ctx.fs.patchText === 'function') refused.push(await denial(() => ctx.fs.patchText(stale, hunks)))
    if (typeof ctx.fs.deleteFile === 'function') refused.push(await denial(() => ctx.fs.deleteFile(stale)))
    if (typeof ctx.fs.moveFile === 'function') {
      refused.push(
        await denial(async () => await ctx.fs.moveFile(stale, await ctx.fs.resolve(join(fixture.workspace, 'moved.txt')), {})),
        await denial(async () => await ctx.fs.moveFile(await ctx.fs.resolve(primary), stale, {})),
      )
    }
    for (const error of refused) expect(error.code).toBe('FS_SANDBOX_DENIED')
    expect(readFileSync(protectedFile, 'utf8')).toBe('before\n')
    expect(readFileSync(primary, 'utf8')).toBe('primary\n')
    expect(existsSync(join(readOnly, 'child.txt'))).toBe(false)
    expect(existsSync(join(fixture.workspace, 'moved.txt'))).toBe(false)
  })

  it('rejects symlink escapes before any write or mutation', async (context) => {
    const reason = symlinkUnsupportedReason()
    if (reason !== undefined) {
      context.skip(reason)
      return
    }
    const writable = join(fixture.base, 'writable')
    mkdirSync(writable)
    const ctx = await mount('workspace-write')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
    ])
    const escape = join(writable, 'escape')
    symlinkSync(fixture.outside, escape, 'dir')
    const victim = join(fixture.outside, 'victim.txt')
    writeFileSync(victim, 'before\n')
    const primary = join(fixture.workspace, 'primary.txt')
    writeFileSync(primary, 'primary\n')
    const escapedFile = join(escape, 'victim.txt')
    const linkFile = join(writable, 'link.txt')
    symlinkSync(victim, linkFile, 'file')

    const refused = [
      await denial(async () => await ctx.fs.writeText(await ctx.fs.resolve(join(escape, 'new.txt')), 'no')),
      await denial(async () => await ctx.fs.writeText(await ctx.fs.resolve(linkFile), 'no')),
      await denial(async () => await ctx.fs.editText(await ctx.fs.resolve(escapedFile), { oldString: 'before', newString: 'no', replaceAll: false })),
    ]
    if (typeof ctx.fs.writeBytes === 'function') {
      refused.push(await denial(async () => await ctx.fs.writeBytes(await ctx.fs.resolve(join(escape, 'new.bin')), new Uint8Array([1]))))
    }
    if (typeof ctx.fs.patchText === 'function') {
      refused.push(await denial(async () => await ctx.fs.patchText(await ctx.fs.resolve(escapedFile), hunks)))
    }
    if (typeof ctx.fs.deleteFile === 'function') {
      refused.push(await denial(async () => await ctx.fs.deleteFile(await ctx.fs.resolve(escapedFile))))
    }
    if (typeof ctx.fs.moveFile === 'function') {
      refused.push(
        await denial(async () => await ctx.fs.moveFile(await ctx.fs.resolve(primary), await ctx.fs.resolve(join(escape, 'moved.txt')), {})),
        await denial(async () => await ctx.fs.moveFile(await ctx.fs.resolve(escapedFile), await ctx.fs.resolve(join(writable, 'stolen.txt')), {})),
      )
    }
    for (const error of refused) expect(error.code).toBe('FS_SANDBOX_DENIED')
    expect(readFileSync(victim, 'utf8')).toBe('before\n')
    expect(readFileSync(primary, 'utf8')).toBe('primary\n')
    expect(existsSync(join(fixture.outside, 'new.txt'))).toBe(false)
    expect(existsSync(join(fixture.outside, 'new.bin'))).toBe(false)
    expect(existsSync(join(fixture.outside, 'moved.txt'))).toBe(false)
    expect(existsSync(join(writable, 'stolen.txt'))).toBe(false)
  })

  it('routes admitted mutations through the provider while preserving public outcomes and provider identity', async () => {
    const writable = join(fixture.base, 'writable')
    const readOnly = join(fixture.base, 'read-only')
    mkdirSync(writable)
    mkdirSync(readOnly)
    const ctx = await mount('workspace-write')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    expect(isMultiRootProvider(ctx.fs, 'fs')).toBe(true)
    expect(ctx.fs.sandboxMode).toBe('workspace-write')

    const target = join(writable, 'authorized.txt')
    const written = await ctx.fs.writeText(await ctx.fs.resolve(target), 'before\n')
    expect(written).toMatchObject({ operation: 'create', before: null, after: 'before\n' })
    expect(readFileSync(target, 'utf8')).toBe('before\n')

    const edited = await ctx.fs.editText(await ctx.fs.resolve(target), {
      oldString: 'before', newString: 'after', replaceAll: false,
    })
    expect(edited).toMatchObject({ before: 'before\n', after: 'after\n' })
    expect(readFileSync(target, 'utf8')).toBe('after\n')

    let currentTarget = target
    let expectedContent = 'after\n'
    if (typeof ctx.fs.patchText === 'function') {
      const patched = await ctx.fs.patchText(await ctx.fs.resolve(target), [
        { lineNumber: 1, oldLines: ['after'], newLines: ['patched'], isEndOfFile: false },
      ])
      expect(patched.after).toBe('patched\n')
      expect(readFileSync(target, 'utf8')).toBe('patched\n')
      expectedContent = 'patched\n'
    }

    if (typeof ctx.fs.writeBytes === 'function') {
      const bytes = join(writable, 'authorized.bin')
      const byteOutcome = await ctx.fs.writeBytes(await ctx.fs.resolve(bytes), new Uint8Array([1, 2, 3]))
      expect(byteOutcome.operation).toBe('create')
      expect(readFileSync(bytes)).toEqual(Buffer.from([1, 2, 3]))
    }

    if (typeof ctx.fs.moveFile === 'function') {
      const movedTarget = join(writable, 'moved.txt')
      const moved = await ctx.fs.moveFile(await ctx.fs.resolve(currentTarget), await ctx.fs.resolve(movedTarget), {})
      expect(moved.sourceDeleted).toBe(true)
      expect(moved.destination).toMatchObject({ operation: 'create', before: null, after: expectedContent })
      expect(existsSync(currentTarget)).toBe(false)
      expect(readFileSync(movedTarget, 'utf8')).toBe(expectedContent)
      currentTarget = movedTarget
    }

    if (typeof ctx.fs.deleteFile === 'function') {
      const removed = await ctx.fs.deleteFile(await ctx.fs.resolve(currentTarget))
      expect(removed.before).toBe(expectedContent)
      expect(existsSync(currentTarget)).toBe(false)
    }
  })
})
