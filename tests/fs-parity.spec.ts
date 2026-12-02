/**
 * Differential parity suite: `MultiRootFileSystem` must behave EXACTLY like the
 * upstream `SandboxedFileSystem` when the scope carries no additional roots.
 *
 * This is the M1 safety net. Each backend runs the same operation table on its
 * OWN fixture tree (so no run can observe the other's writes), and the recorded
 * outcomes are compared after normalizing the fixture paths away: success,
 * denial code, denial text, and what actually landed on disk. Any divergence
 * with zero additional roots is a defect in this plugin, not a design choice.
 *
 * The suite also pins the multi-root extension itself: an additional root
 * becomes writable, an unrelated sibling stays denied, and `read-only` still
 * denies everything.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { FsError } from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsTarget } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { MultiRootFileSystem } from '../src/fs.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'
import { symlinkUnsupportedReason } from './support/temp-workspace.ts'
import type { FixtureWorkspace } from './support/temp-workspace.ts'
import { LocalOnlyFileSystem } from './support/local-fs-facade.ts'

const fixtures: FixtureWorkspace[] = []
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  fixtures.length = 0
})

afterEach(async () => {
  while (fibers.length > 0) await fibers.pop()?.dispose()
  for (const fixture of fixtures) {
    await rm(join(tmpdir(), `dsh-mr-parity-${basename(fixture.base)}.txt`), { force: true })
    fixture.dispose()
  }
  fixtures.length = 0
})

interface Backend {
  ctx: Context
  fs: FileSystem
  fixture: FixtureWorkspace
}

async function mount(plugin: unknown, fixture: FixtureWorkspace, mode: SandboxMode, roots: readonly string[]): Promise<Backend> {
  const multiRoot = plugin === MultiRootFileSystem || plugin === LocalOnlyFileSystem
  fixtures.push(fixture)
  const ctx = new Context()
  fibers.push(
    await ctx.plugin(SessionProjectionRegistry),
    await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: fixture.workspace }),
  )
  if (multiRoot) {
    fibers.push(await ctx.plugin(MultiRootScopeService))
    await mountCompat(ctx)
  }
  fibers.push(await ctx.plugin(plugin as never, { cwd: fixture.workspace }))
  if (multiRoot) {
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, roots.map((path, index) => ({ id: `root-${index}`, path, recordedPath: canonicalPath(path), access: 'inherit' })))
  }
  return { ctx, fs: ctx.fs, fixture }
}

/** Resolve a path through a backend the way the tool layer does. */
function target(backend: Backend, path: string): Promise<FsTarget> {
  return backend.fs.resolve(path)
}

/**
 * Run one mutation and describe its outcome in a comparable form: the error
 * code and message for a denial, otherwise `ok` plus the on-disk content.
 */
async function outcome(run: () => Promise<unknown>, path: string): Promise<string> {
  try {
    await run()
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(FsError)
    const failure = error as FsError & { code?: string }
    return `denied ${failure.code ?? 'NO_CODE'}: ${failure.message}`
  }
  return existsSync(path) ? `ok: ${await readFile(path, 'utf8')}` : 'ok: no file'
}

type Case = {
  name: string
  run: (backend: Backend) => Promise<string>
  /** Why this case cannot run here; it is then recorded as skipped for BOTH backends. */
  skip?: string
}

function mutationCases(mode: SandboxMode): Case[] {
  void mode
  return [
    {
      name: 'writes inside the primary root',
      run: async backend => {
        const path = join(backend.fixture.workspace, 'inside.txt')
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'writes into a nested directory of the primary root',
      run: async backend => {
        const path = join(backend.fixture.workspace, 'nested', 'deep.txt')
        await mkdir(join(backend.fixture.workspace, 'nested'), { recursive: true })
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'denies a sibling directory that shares a lexical prefix',
      run: async backend => {
        const path = join(backend.fixture.base, 'ws-child', 'x.txt')
        await mkdir(join(backend.fixture.base, 'ws-child'), { recursive: true })
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'denies an absolute path outside every root',
      run: async backend => {
        const path = join(backend.fixture.outside, 'outside.txt')
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'denies traversal out of the primary root',
      run: async backend => {
        const path = join(backend.fixture.workspace, '..', 'escaped.txt')
        const resolved = join(backend.fixture.base, 'escaped.txt')
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, resolved)
      },
    },
    {
      name: 'denies a write through a symlinked directory inside the root',
      skip: symlinkUnsupportedReason(),
      run: async backend => {
        await mkdir(join(backend.fixture.workspace, 'link'), { recursive: true })
        await symlink(backend.fixture.outside, join(backend.fixture.workspace, 'link', 'escape'), 'dir')
        const path = join(backend.fixture.workspace, 'link', 'escape', 'viasymlink.txt')
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'allows the platform temp area',
      run: async backend => {
        const path = join(tmpdir(), `dsh-mr-parity-${basename(backend.fixture.base)}.txt`)
        return await outcome(async () => {
          await backend.fs.writeText(await target(backend, path), 'payload')
        }, path)
      },
    },
    {
      name: 'edits a file inside the primary root',
      run: async backend => {
        const path = join(backend.fixture.workspace, 'edited.txt')
        await writeFile(path, 'before')
        return await outcome(async () => {
          await backend.fs.editText(await target(backend, path), { oldString: 'before', newString: 'after', replaceAll: false })
        }, path)
      },
    },
    {
      name: 'denies an edit outside every root',
      run: async backend => {
        const path = join(backend.fixture.outside, 'edited.txt')
        await writeFile(path, 'before')
        return await outcome(async () => {
          await backend.fs.editText(await target(backend, path), { oldString: 'before', newString: 'after', replaceAll: false })
        }, path)
      },
    },
    {
      name: 'resolves a relative path against the configured cwd',
      run: async backend => {
        const resolved = await backend.fs.resolve('relative.txt')
        return resolved.targetKey === join(backend.fixture.workspace, 'relative.txt')
          ? 'same-target'
          : `target: ${String(resolved.targetKey)}`
      },
    },
    {
      name: 'reads an outside file in every mode',
      run: async backend => {
        const path = join(backend.fixture.outside, 'readable.txt')
        await writeFile(path, 'visible')
        return await backend.fs.readText(await target(backend, path))
      },
    },
  ]
}

/** Record every case's outcome for one backend, with fixture paths normalized. */
async function record(backend: Backend, cases: readonly Case[]): Promise<Map<string, string>> {
  const recorded = new Map<string, string>()
  for (const entry of cases) {
    // A case this host cannot set up is skipped for both backends at once, so the
    // comparison keeps its meaning instead of comparing a failure with a pass.
    const raw = entry.skip === undefined ? await entry.run(backend) : `skipped: ${entry.skip}`
    recorded.set(entry.name, raw
      .replaceAll(backend.fixture.base, '<base>')
      .replaceAll(basename(backend.fixture.base), '<base>'))
  }
  return recorded
}

async function runParity(mode: SandboxMode, plugin: unknown = MultiRootFileSystem): Promise<void> {
  const upstream = await mount(SandboxedFileSystem, createFixtureWorkspace('fs-parity-up'), mode, [])
  const ours = await mount(plugin, createFixtureWorkspace('fs-parity-ours'), mode, [])
  expect(ours.fs.sandboxMode).toBe(upstream.fs.sandboxMode)

  const cases = mutationCases(mode)
  const upstreamOutcomes = await record(upstream, cases)
  const ourOutcomes = await record(ours, cases)
  for (const entry of cases) {
    expect(ourOutcomes.get(entry.name), entry.name).toBe(upstreamOutcomes.get(entry.name))
  }
}

describe('parity with the upstream single-root fence (empty additional roots)', () => {
  it('workspace-write', async () => {
    await runParity('workspace-write')
  })

  it('read-only', async () => {
    await runParity('read-only')
  })

  it('danger-full-access', async () => {
    await runParity('danger-full-access')
  })
})

describe('G1 local-only facade (test composition)', () => {
  it.each(['workspace-write', 'read-only', 'danger-full-access'] as const)('preserves empty-root upstream behavior under %s', async mode => {
    await runParity(mode, LocalOnlyFileSystem)
  })
})

describe('multi-root extension', () => {
  it('makes an additional root writable while unrelated trees stay denied', async (context) => {
    const noSymlinks = symlinkUnsupportedReason()
    if (noSymlinks !== undefined) context.skip(noSymlinks)
    const fixture = createFixtureWorkspace('fs-multi')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'workspace-write', [fixture.outside])

    const granted = join(fixture.outside, 'granted.txt')
    await ours.fs.writeText(await target(ours, granted), 'granted')
    expect(await readFile(granted, 'utf8')).toBe('granted')

    const unrelated = join(fixture.base, 'third')
    await mkdir(unrelated, { recursive: true })
    await expect(ours.fs.writeText(await target(ours, join(unrelated, 'denied.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    await mkdir(join(fixture.workspace, 'link'), { recursive: true })
    await symlink(unrelated, join(fixture.workspace, 'link', 'escape'), 'dir')
    await expect(ours.fs.writeText(await target(ours, join(fixture.workspace, 'link', 'escape', 'x.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('names every allowed root in the multi-root denial message', async () => {
    const fixture = createFixtureWorkspace('fs-denial')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'workspace-write', [fixture.outside])
    const unrelated = join(fixture.base, 'third')
    await mkdir(unrelated, { recursive: true })
    const failure = await ours.fs.writeText(await target(ours, join(unrelated, 'x.txt')), 'x')
      .then(() => undefined, (error: unknown) => error as Error)
    expect(failure?.message).toContain('allowed roots:')
    expect(failure?.message).toContain(fixture.workspace)
    expect(failure?.message).toContain(fixture.outside)
  })

  it('keeps read-only denying an additional root', async () => {
    const fixture = createFixtureWorkspace('fs-ro')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'read-only', [fixture.outside])
    await expect(ours.fs.writeText(await target(ours, join(fixture.outside, 'x.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('enforces the nine-cell matrix: registration access x session mode', async () => {
    // ADR-0017's contract, on the fs fence: `inherit` follows the session
    // mode, `read-only` refuses under every mode (Full-access included), and
    // `read-write` stays writable even in a globally read-only session.
    for (const mode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      const fixture = createFixtureWorkspace(`fs-matrix-${mode}`)
      fixtures.push(fixture)
      const ours = await mount(MultiRootFileSystem, fixture, mode, [])
      const dirs = {
        inherit: join(fixture.base, `inherit-${mode}`),
        'read-only': join(fixture.base, `readonly-${mode}`),
        'read-write': join(fixture.base, `fixed-${mode}`),
      }
      for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true })
      ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
        { id: 'i', path: dirs.inherit, recordedPath: canonicalPath(dirs.inherit), access: 'inherit' },
        { id: 'r', path: dirs['read-only'], recordedPath: canonicalPath(dirs['read-only']), access: 'read-only' },
        { id: 'w', path: dirs['read-write'], recordedPath: canonicalPath(dirs['read-write']), access: 'read-write' },
      ])
      const writable: Record<string, boolean> = {
        inherit: mode !== 'read-only',
        'read-only': false,
        'read-write': true,
      }
      for (const [access, dir] of Object.entries(dirs)) {
        const editPath = join(dir, 'edit-cell.txt')
        await writeFile(editPath, 'before')
        const write = ours.fs.writeText(await target(ours, join(dir, 'cell.txt')), 'x')
        if (writable[access]) {
          await write
        } else {
          await expect(write, `${access} root under ${mode}`).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
        }
        const edit = ours.fs.editText(await target(ours, editPath), { oldString: 'before', newString: 'after', replaceAll: false })
        if (writable[access]) {
          await edit
          expect(await readFile(editPath, 'utf8')).toBe('after')
        } else {
          await expect(edit, `edit ${access} root under ${mode}`).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
          expect(await readFile(editPath, 'utf8')).toBe('before')
        }
      }
      // The primary root and unregistered paths keep ordinary mode semantics.
      const primaryWrite = ours.fs.writeText(await target(ours, join(fixture.workspace, 'primary.txt')), 'x')
      if (mode === 'read-only') {
        await expect(primaryWrite).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      } else {
        await primaryWrite
      }
    }
  })

  it('denies a read-only member under danger-full-access and names it', async () => {
    const fixture = createFixtureWorkspace('fs-full-access-deny')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'danger-full-access', [])
    const readOnly = fixture.outside
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    const failure = await ours.fs.writeText(await target(ours, join(readOnly, 'x.txt')), 'x')
      .then(() => undefined, (error: unknown) => error as FsError & { code?: string })
    expect(failure?.code).toBe('FS_SANDBOX_DENIED')
    expect(failure?.message).toContain(`${readOnly} is a read-only additional root`)
    // Everything else stays unfenced: the primary root still writes freely.
    await ours.fs.writeText(await target(ours, join(fixture.workspace, 'ok.txt')), 'ok')
  })

  it('lets a fixed read-write member write under a read-only session, nothing else', async () => {
    const fixture = createFixtureWorkspace('fs-ro-fixed')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'read-only', [])
    const fixed = fixture.outside
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'w', path: fixed, recordedPath: canonicalPath(fixed), access: 'read-write' },
    ])
    await ours.fs.writeText(await target(ours, join(fixed, 'ok.txt')), 'ok')
    await ours.fs.editText(await target(ours, join(fixed, 'ok.txt')), { oldString: 'ok', newString: 'edited', replaceAll: false })
    // The primary root and every other path still obey the read-only session.
    await expect(ours.fs.writeText(await target(ours, join(fixture.workspace, 'nope.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    const unrelated = join(fixture.base, 'unrelated')
    await mkdir(unrelated, { recursive: true })
    await expect(ours.fs.writeText(await target(ours, join(unrelated, 'x.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('refuses writes into a read-only member and says why, while it stays readable', async () => {
    const fixture = createFixtureWorkspace('fs-readonly-member')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'workspace-write', [])
    const writable = join(fixture.base, 'writable')
    const readOnly = fixture.outside
    await mkdir(writable, { recursive: true })
    await mkdir(readOnly, { recursive: true })
    await writeFile(join(readOnly, 'existing.txt'), 'seed')
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])

    // The read-only member is a workspace member: reads go through, writes do not.
    expect(await ours.fs.readText(await target(ours, join(readOnly, 'existing.txt')))).toBe('seed')
    await ours.fs.writeText(await target(ours, join(writable, 'ok.txt')), 'ok')
    const failure = await ours.fs.writeText(await target(ours, join(readOnly, 'x.txt')), 'x')
      .then(() => undefined, (error: unknown) => error as FsError & { code?: string })
    expect(failure?.code).toBe('FS_SANDBOX_DENIED')
    expect(failure?.message).toContain(`${readOnly} is a read-only additional root`)
    await expect(ours.fs.editText(await target(ours, join(readOnly, 'existing.txt')), { oldString: 'seed', newString: 'edited', replaceAll: false }))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    // Downgrading the writable member leaves nothing writable beyond the primary.
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-only' },
      { id: 'ro', path: readOnly, recordedPath: canonicalPath(readOnly), access: 'read-only' },
    ])
    await expect(ours.fs.writeText(await target(ours, join(writable, 'after.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
  })

  it('does not recreate an additional root deleted before the next registry refresh', async () => {
    const fixture = createFixtureWorkspace('fs-missing-live')
    fixtures.push(fixture)
    const ours = await mount(MultiRootFileSystem, fixture, 'workspace-write', [fixture.outside])
    await rm(fixture.outside, { recursive: true, force: true })

    await expect(ours.fs.writeText(await target(ours, join(fixture.outside, 'recreated.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(existsSync(fixture.outside)).toBe(false)
  })

  it('retains a missing read-only boundary under Full-access until explicit removal', async () => {
    const fixture = createFixtureWorkspace('fs-missing-deny')
    const ours = await mount(MultiRootFileSystem, fixture, 'danger-full-access', [])
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'ro', path: fixture.outside, recordedPath: canonicalPath(fixture.outside), access: 'read-only' },
    ])
    await rm(fixture.outside, { recursive: true })
    await expect(ours.fs.writeText(await target(ours, join(fixture.outside, 'recreated.txt')), 'x'))
      .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(existsSync(fixture.outside)).toBe(false)
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [])
    await ours.fs.writeText(await target(ours, join(fixture.outside, 'removed.txt')), 'ok')
    expect(existsSync(join(fixture.outside, 'removed.txt'))).toBe(true)
  })
})

describe('configuration compatibility', () => {
  it('inherits the upstream config surface (cwd default and diff bound validation)', async () => {
    const fixture = createFixtureWorkspace('fs-config')
    const backend = await mount(MultiRootFileSystem, fixture, 'workspace-write', [])
    const configured = backend.fs as unknown as { config: { cwd: string; diffBasisMaxBytes: number } }
    expect(configured.config.cwd).toBe(fixture.workspace)
    expect(configured.config.diffBasisMaxBytes).toBeGreaterThan(0)

    const ctx = new Context()
    fibers.push(
      await ctx.plugin(SessionProjectionRegistry),
      await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: fixture.workspace }),
      await ctx.plugin(MultiRootScopeService),
    )
    await mountCompat(ctx)
    await expect(ctx.plugin(MultiRootFileSystem, { cwd: fixture.workspace, diffBasisMaxBytes: 0 })).rejects.toThrow()
  })
})

// Newer DSH backends add these methods; older supported releases have no
// patch API and must continue to load without a synthetic implementation.
describe.skipIf(typeof Reflect.get(SandboxedFileSystem.prototype, 'patchText') !== 'function')('patch mutation fences', () => {
  const hunks = [{ lineNumber: 1, oldLines: ['before'], newLines: ['after'], isEndOfFile: false }]
  type PatchFs = FileSystem & {
    patchText: (target: FsTarget, hunks: unknown[]) => Promise<unknown>
    deleteFile: (target: FsTarget) => Promise<unknown>
    moveFile: (source: FsTarget, destination: FsTarget, options: object) => Promise<unknown>
  }

  it('fences patch, delete and both endpoints of a move without partial writes', async () => {
    const fixture = createFixtureWorkspace('fs-patch')
    const ours = await mount(MultiRootFileSystem, fixture, 'workspace-write', [])
    const writable = join(fixture.base, 'writable')
    const outside = join(fixture.base, 'unregistered')
    await mkdir(writable)
    await mkdir(outside)
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: fixture.outside, recordedPath: canonicalPath(fixture.outside), access: 'read-only' },
    ])
    const fs = ours.fs as PatchFs
    const primary = join(fixture.workspace, 'primary.txt')
    const granted = join(writable, 'granted.txt')
    const denied = join(fixture.outside, 'denied.txt')
    const unknown = join(outside, 'unknown.txt')
    for (const path of [primary, granted, denied, unknown]) await writeFile(path, 'before\n')
    await fs.patchText(await fs.resolve(granted), hunks)
    expect(await readFile(granted, 'utf8')).toBe('after\n')
    for (const path of [denied, unknown]) {
      await expect(fs.patchText(await fs.resolve(path), hunks)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(fs.deleteFile(await fs.resolve(path))).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(fs.moveFile(await fs.resolve(primary), await fs.resolve(path), {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(fs.moveFile(await fs.resolve(path), await fs.resolve(primary), {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      expect(await readFile(path, 'utf8')).toBe('before\n')
      expect(await readFile(primary, 'utf8')).toBe('before\n')
    }
    const moved = join(writable, 'moved.txt')
    await fs.moveFile(await fs.resolve(primary), await fs.resolve(moved), {})
    expect(existsSync(primary)).toBe(false)
    expect(await readFile(moved, 'utf8')).toBe('before\n')
    await fs.deleteFile(await fs.resolve(moved))
    expect(existsSync(moved)).toBe(false)
  })

  it('re-resolves stale patch targets before touching a read-only root in Full-access mode', async context => {
    const reason = symlinkUnsupportedReason()
    if (reason !== undefined) context.skip(reason)
    const fixture = createFixtureWorkspace('fs-patch-redirect')
    const ours = await mount(MultiRootFileSystem, fixture, 'danger-full-access', [])
    ours.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'ro', path: fixture.outside, recordedPath: canonicalPath(fixture.outside), access: 'read-only' },
    ])
    const fs = ours.fs as PatchFs
    const safe = join(fixture.workspace, 'safe')
    const link = join(fixture.workspace, 'link')
    const primary = join(fixture.workspace, 'primary.txt')
    await mkdir(safe)
    await writeFile(join(safe, 'file.txt'), 'before\n')
    await writeFile(join(fixture.outside, 'file.txt'), 'before\n')
    await writeFile(primary, 'before\n')
    await symlink(safe, link, 'dir')
    const stale = await fs.resolve(join(link, 'file.txt'))
    await rm(link)
    await symlink(fixture.outside, link, 'dir')
    await expect(fs.patchText(stale, hunks)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.deleteFile(stale)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.moveFile(stale, await fs.resolve(primary), {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.moveFile(await fs.resolve(primary), stale, {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    expect(await readFile(join(fixture.outside, 'file.txt'), 'utf8')).toBe('before\n')
    expect(await readFile(primary, 'utf8')).toBe('before\n')
  })

  it.each(['workspace-write', 'read-only', 'danger-full-access'] as const)(
    'matches the upstream empty-root fence under %s', async mode => {
      const upstream = await mount(SandboxedFileSystem, createFixtureWorkspace('fs-patch-up'), mode, [])
      const ours = await mount(MultiRootFileSystem, createFixtureWorkspace('fs-patch-ours'), mode, [])
      for (const backend of [upstream, ours]) {
        await writeFile(join(backend.fixture.workspace, 'inside.txt'), 'before\n')
        await writeFile(join(backend.fixture.outside, 'outside.txt'), 'before\n')
      }
      for (const operation of ['patch', 'delete', 'move-in', 'move-out'] as const) {
        const run = async (backend: Backend): Promise<string> => {
          const fs = backend.fs as PatchFs
          const inside = join(backend.fixture.workspace, 'inside.txt')
          const outside = join(backend.fixture.outside, 'outside.txt')
          return outcome(async () => {
            if (operation === 'patch') await fs.patchText(await fs.resolve(outside), hunks)
            if (operation === 'delete') await fs.deleteFile(await fs.resolve(outside))
            if (operation === 'move-in') await fs.moveFile(await fs.resolve(outside), await fs.resolve(inside), {})
            if (operation === 'move-out') await fs.moveFile(await fs.resolve(inside), await fs.resolve(outside), {})
          }, outside)
        }
        // Use a fresh fixture per comparison: a successful operation mutates it.
        const up = await run(upstream)
        const down = await run(ours)
        expect(down.replaceAll(ours.fixture.base, '<fixture>')).toBe(up.replaceAll(upstream.fixture.base, '<fixture>'))
        for (const backend of [upstream, ours]) {
          await writeFile(join(backend.fixture.workspace, 'inside.txt'), 'before\n')
          await writeFile(join(backend.fixture.outside, 'outside.txt'), 'before\n')
        }
      }
    },
  )
})
// 0.2.3-alpha.3 adds a full-file byte write beside the text write. Bytes carry
// no diff basis, so only the produced file is compared; the fence is the same
// one every other mutation uses.
describe.skipIf(typeof Reflect.get(LocalFileSystem.prototype, 'writeBytes') !== 'function')('byte-write mutation fence', () => {
  type BytesFs = FileSystem & { writeBytes: (target: FsTarget, data: Uint8Array) => Promise<unknown> }
  const payload = (): Uint8Array => new Uint8Array(Buffer.from('byte-payload'))

  it.each(['workspace-write', 'read-only', 'danger-full-access'] as const)(
    'matches the upstream empty-root fence under %s', async mode => {
      const upstream = await mount(SandboxedFileSystem, createFixtureWorkspace('fs-bytes-up'), mode, [])
      const ours = await mount(MultiRootFileSystem, createFixtureWorkspace('fs-bytes-ours'), mode, [])
      for (const operation of ['inside', 'outside'] as const) {
        const run = async (backend: Backend): Promise<string> => {
          const path = join(operation === 'inside' ? backend.fixture.workspace : backend.fixture.outside, 'bytes.bin')
          const result = await outcome(async () => {
            await (backend.fs as BytesFs).writeBytes(await backend.fs.resolve(path), payload())
          }, path)
          return result
        }
        expect((await run(ours)).replaceAll(ours.fixture.base, '<fixture>'))
          .toBe((await run(upstream)).replaceAll(upstream.fixture.base, '<fixture>'))
      }
    },
  )

  it('writes an additional root and keeps a read-only root and an unregistered directory closed', async () => {
    const fixture = createFixtureWorkspace('fs-bytes-roots')
    const backend = await mount(MultiRootFileSystem, fixture, 'workspace-write', [])
    const writable = join(fixture.base, 'bytes-writable')
    const unregistered = join(fixture.base, 'bytes-unregistered')
    await mkdir(writable)
    await mkdir(unregistered)
    backend.ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'rw', path: writable, recordedPath: canonicalPath(writable), access: 'read-write' },
      { id: 'ro', path: fixture.outside, recordedPath: canonicalPath(fixture.outside), access: 'read-only' },
    ])
    const fs = backend.fs as BytesFs
    const granted = join(writable, 'granted.bin')
    const written = await fs.writeBytes(await fs.resolve(granted), payload()) as { readonly operation: string }
    expect(written.operation).toBe('create')
    expect(await readFile(granted, 'utf8')).toBe('byte-payload')
    for (const path of [join(fixture.outside, 'denied.bin'), join(unregistered, 'denied.bin')]) {
      await expect(fs.writeBytes(await fs.resolve(path), payload())).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      expect(existsSync(path)).toBe(false)
    }
  })
})
