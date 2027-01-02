import { createFileEffectEngine } from '../../packages/execution/src/internal/file-effects.ts'
import { applyHunks } from 'execution-patch-reference'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Hash, Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createEnhancedFileSystem,
  type EnhancedFileSystem,
  type FileEffectHooks,
  type FileIntent,
  type FileMutationRequest,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createFixtureEnforcement,
  createTestAuthority,
  targetsForPaths,
  testInvocation,
  testOrigin,
  testScope,
  type FixtureEnforcement,
  type TestAuthority,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

type Fixture = {
  base: string
  primary: string
  extra: string
  extra2: string
  readOnly: string
  home: string
  outside: string
  scope: ExecutionScope
  authority: TestAuthority
  fixture: FixtureEnforcement
  origin: ReturnType<typeof testOrigin>
  provider: EnhancedFileSystem
}

let active: Fixture | null = null

function absentIntent(): FileIntent {
  return { unit: 'absent', anchor: 'a'.repeat(64) as Hash, guard: { kind: 'createIfAbsent' } }
}

function makeFixture(options: { maxBasisBytes?: number; hooks?: FileEffectHooks; protectedHome?: boolean; authorityUnavailable?: boolean } = {}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-exec-fs-')))
  const primary = join(base, 'primary')
  const extra = join(base, 'extra')
  const extra2 = join(base, 'extra2')
  const readOnly = join(base, 'read-only')
  const home = join(base, 'home')
  const outside = join(base, 'outside')
  for (const directory of [primary, extra, extra2, readOnly, home, outside]) mkdirSync(directory)
  const origin = testOrigin()
  const scope = testScope({
    primary,
    roots: [
      { id: 'extra', path: extra, access: 'read-write' },
      { id: 'extra2', path: extra2, access: 'read-write' },
      { id: 'read-only', path: readOnly, access: 'read-only' },
    ],
    mode: 'enhanced',
    sessionMode: 'workspace-write',
    authority: options.authorityUnavailable === true ? 'unavailable' : 'available',
    ...(options.protectedHome === true ? { protectedHome: home } : {}),
    tempRoots: [],
  })
  const authority = createTestAuthority()
  const fixture = createFixtureEnforcement(authority, scope)
  const provider = createEnhancedFileSystem({
    applyHunks,
    ...(options.maxBasisBytes === undefined ? {} : { maxBasisBytes: options.maxBasisBytes }),
    enforcement: fixture.enforcement,
    resolveInvocation: (request: FileMutationRequest) => {
      const readOnlyTool = ['read', 'list', 'stat', 'metadata'].includes(request.tool)
      const targets = targetsForPaths(scope, request.paths.map(path => path.displayPath))
      return ok(testInvocation({
        origin,
        tool: request.tool,
        kind: readOnlyTool ? 'read' : 'write',
        targets,
      }))
    },
    platform,
    ...(options.hooks === undefined ? {} : { hooks: { platform, ...options.hooks } }),
    nowMonoMs: () => performance.now(),
  })
  return { base, primary, extra, extra2, readOnly, home, outside, scope, authority, fixture, origin, provider }
}

beforeEach(() => {
  active = makeFixture()
})

afterEach(() => {
  if (active !== null) rmSync(active.base, { recursive: true, force: true })
  active = null
})

describe('S6-3 Enhanced filesystem real effects', () => {
  it('keeps the original file when a guard changes at the mutation boundary', async () => {
    const source = join(active!.primary, 'original')
    const destination = join(active!.primary, 'moved')
    const other = join(active!.primary, 'other')
    writeFileSync(source, 'original')
    let changed = false
    const engine = createFileEffectEngine({
      guard: async path => ({ canonical: changed ? other : path }),
      hooks: {
        inspectBeforeMutation() { changed = true },
        beforePublish() { changed = true },
      },
    })
    await expect(engine.patchText(source, [])).rejects.toMatchObject({ code: 'native-contract-unsupported' })
    await expect(engine.patchText(active!.primary)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    await expect(engine.deleteFile(source)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    changed = false
    await expect(engine.writeText(destination, 'new')).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(readFileSync(source, 'utf8')).toBe('original')
    expect(existsSync(destination)).toBe(false)
    expect(existsSync(other)).toBe(false)
  })

  it.each(['guard', 'destination'])('preserves the source when the %s is lost after publishing a move', async fault => {
    const source = join(active!.primary, 'original')
    const destination = join(active!.primary, 'moved')
    writeFileSync(source, 'original')
    const engine = createFileEffectEngine({
      guard: async path => {
        if (path === source && existsSync(destination)) throw new Error('source unavailable')
        return { canonical: path }
      },
      hooks: { async removeStagingDir(path) {
        rmSync(path, { recursive: true })
        if (fault === 'destination') rmSync(destination)
      } },
    })
    const outcome = await engine.moveFile(source, destination)
    expect(outcome).toMatchObject({
      status: fault === 'guard' ? 'source-kept' : 'unknown', sourceDeleted: false,
      sourceFailure: { code: 'FS_IO_ERROR' },
    })
    expect(readFileSync(source, 'utf8')).toBe('original')
    expect(existsSync(destination)).toBe(fault === 'guard')
  })

  it('creates missing parents with private staging, exclusive publish and synced content', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'nested', 'deep', 'file.txt')
    const result = await fixture.provider.writeText({ displayPath: target, content: 'fresh content', intent: absentIntent() })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    expect(result.value.operation).toBe('create')
    expect(result.value.before).toBeNull()
    expect(result.value.residue).toEqual([])
    expect(readFileSync(target, 'utf8')).toBe('fresh content')
    expect(readdirSync(join(fixture.extra, 'nested', 'deep')).filter(name => name.endsWith('.mrw-stage'))).toEqual([])
  })

  it('rejects createIfAbsent conflicts without overwriting and preserves FS_NOT_OBSERVED', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'existing.txt')
    writeFileSync(target, 'original')
    const result = await fixture.provider.writeText({ displayPath: target, content: 'replacement', intent: absentIntent() })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('FS_NOT_OBSERVED')
    expect(readFileSync(target, 'utf8')).toBe('original')
  })

  it('preserves CRLF edits and rejects ambiguous or missing text without changing the file', async () => {
    const { provider, extra } = active!
    const displayPath = join(extra, 'lines.txt')
    const original = 'x\r\nx\r\n'
    writeFileSync(displayPath, original)
    const expectedVersion = (await provider.observeVersion(displayPath))!.version
    for (const oldString of ['', 'missing', 'x']) {
      const result = await provider.editText({ displayPath, edit: { oldString, newString: 'y' }, expectedVersion })
      expect(result).toMatchObject({ error: { code: oldString === 'x' ? 'FS_AMBIGUOUS_EDIT' : 'FS_EDIT_NOT_FOUND' } })
      expect(readFileSync(displayPath, 'utf8')).toBe(original)
    }
    expect((await provider.editText({
      displayPath, edit: { oldString: 'x', newString: 'y', replaceAll: true }, expectedVersion,
    })).ok).toBe(true)
    expect(readFileSync(displayPath, 'utf8')).toBe('y\r\ny\r\n')
  })

  it.each(['file', 'directory', 'missing', 'non-directory'])('stops publication on staging replacement (%s)', async kind => {
    let foreign = ''
    const fixture = makeFixture({ hooks: {
      inspectTemp({ stagingDir, tempPath }) {
        const original = join(fixture.extra, 'original')
        if (kind === 'file') renameSync(tempPath, original)
        else {
          // Windows blocks moving a directory containing an open file. Move
          // the same file out and back without closing the engine's handle.
          const parked = join(fixture.extra, 'parked')
          renameSync(tempPath, parked)
          renameSync(stagingDir, original)
          renameSync(parked, join(original, basename(tempPath)))
        }
        if (kind === 'missing') return
        if (kind === 'directory') mkdirSync(stagingDir)
        foreign = kind === 'non-directory' ? stagingDir : tempPath
        writeFileSync(foreign, 'foreign')
      },
    } })
    try {
      const displayPath = join(fixture.extra, 'target')
      expect(await fixture.provider.writeText({ displayPath, content: 'data', intent: absentIntent() }))
        .toMatchObject({ error: { code: 'FS_STALE_VERSION' } })
      expect(existsSync(displayPath)).toBe(false)
      if (foreign) expect(readFileSync(foreign, 'utf8')).toBe('foreign')
    } finally { rmSync(fixture.base, { recursive: true, force: true }) }
  })

  it('reports cleanup residue after a successful publication without replay', async () => {
    const fixture = makeFixture({ hooks: { removeStagingDir: async () => { throw new Error('cleanup failed') } } })
    try {
      const displayPath = join(fixture.extra, 'published')
      const result = await fixture.provider.writeText({ displayPath, content: 'data', intent: absentIntent() })
      expect(result).toMatchObject({ ok: true, value: { residue: [expect.any(String)] } })
      expect(readFileSync(displayPath, 'utf8')).toBe('data')
    } finally { rmSync(fixture.base, { recursive: true, force: true }) }
  })

  it('enforces expected version edits and patches without retrying stale content', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'edit.txt')
    writeFileSync(target, 'line one\nline two\n')
    const observed = await fixture.provider.observeVersion(target)
    expect(observed?.type).toBe('file')
    const edited = await fixture.provider.editText({
      displayPath: target,
      edit: { oldString: 'line two', newString: 'line 2' },
      expectedVersion: observed!.version,
    })
    expect(edited.ok).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('line one\nline 2\n')
    const stale = await fixture.provider.editText({
      displayPath: target,
      edit: { oldString: 'line one', newString: 'LINE ONE' },
      expectedVersion: observed!.version,
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('FS_STALE_VERSION')
    expect(readFileSync(target, 'utf8')).toBe('line one\nline 2\n')

    const fresh = (await fixture.provider.observeVersion(target))!
    const patched = await fixture.provider.patchText({
      displayPath: target,
      hunks: [{ lineNumber: 1, oldLines: ['line 2'], newLines: ['line two'], isEndOfFile: true }],
      expectedVersion: fresh.version,
    })
    expect(patched.ok).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('line one\nline two\n')
    const stalePatch = await fixture.provider.patchText({
      displayPath: target,
      hunks: [{ lineNumber: 1, oldLines: ['line two'], newLines: ['other'], isEndOfFile: true }],
      expectedVersion: fresh.version,
    })
    expect(stalePatch.ok).toBe(false)
    if (!stalePatch.ok) expect(stalePatch.error.code).toBe('FS_STALE_VERSION')
  })

  it('honors patch anchors and EOF on moves and preserves the source basis', async () => {
    const { provider, extra } = active!
    const source = join(extra, 'original.txt')
    const destination = join(extra, 'updated.txt')
    const original = 'same\ncontext\nsame\n'
    writeFileSync(source, original)
    const hunk = { lineNumber: 1, context: 'context', oldLines: ['same'], newLines: ['last'], isEndOfFile: true }
    const mismatch = await provider.patchText({ displayPath: source, hunks: [{ ...hunk, context: 'missing' }] })
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'FS_PATCH_MISMATCH' } })
    expect(readFileSync(source, 'utf8')).toBe(original)
    const moved = await provider.moveFile({ source, destination, options: { hunks: [hunk] } })
    expect(moved).toMatchObject({ ok: true, value: { sourceBefore: original, sourceDeleted: true } })
    expect(readFileSync(destination, 'utf8')).toBe('same\ncontext\nlast\n')
  })

  it('honors the caller signal until move publication', async () => {
    const controller = new AbortController()
    const fixture = makeFixture({ hooks: { beforePublish: () => controller.abort() } })
    try {
      const source = join(fixture.extra, 'source.txt')
      const destination = join(fixture.extra, 'destination.txt')
      writeFileSync(source, 'keep')
      const result = await fixture.provider.moveFile({ source, destination }, { signal: controller.signal })
      expect(result.ok).toBe(false)
      expect(readFileSync(source, 'utf8')).toBe('keep')
      expect(readdirSync(fixture.extra)).toEqual(['source.txt'])
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('bounds diff presentation without rejecting a larger move or binary overwrite', async () => {
    const fixture = makeFixture({ maxBasisBytes: 4 })
    try {
      const source = join(fixture.extra, 'source.txt')
      const destination = join(fixture.extra, 'destination.txt')
      writeFileSync(source, '12345')
      const moved = await fixture.provider.moveFile({ source, destination })
      expect(moved).toMatchObject({ ok: true, value: { sourceBefore: null, sourceDeleted: true } })
      expect(readFileSync(destination, 'utf8')).toBe('12345')
      for (const before of ['1234', 'a\0b', 'ab']) {
        writeFileSync(destination, before)
        const write = await fixture.provider.writeText({ displayPath: destination, content: 'x' })
        expect(write).toMatchObject({ ok: true, value: { before: before === 'ab' ? 'ab' : null } })
      }
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('publishes a move destination and revalidates the source before deletion', async () => {
    const fixture = active!
    const source = join(fixture.extra, 'source.txt')
    const destination = join(fixture.extra, 'destination.txt')
    writeFileSync(source, 'move payload')
    const moved = await fixture.provider.moveFile({ source, destination })
    expect(moved.ok).toBe(true)
    if (moved.ok) {
      expect(moved.value.status).toBe('complete')
      expect(moved.value.sourceDeleted).toBe(true)
    }
    expect(existsSync(source)).toBe(false)
    expect(readFileSync(destination, 'utf8')).toBe('move payload')

    writeFileSync(source, 'next')
    const conflict = await fixture.provider.moveFile({
      source,
      destination,
      options: { expectedDestination: absentIntent() },
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('FS_NOT_OBSERVED')
    expect(readFileSync(source, 'utf8')).toBe('next')
    expect(readFileSync(destination, 'utf8')).toBe('move payload')
  })

  it('requires a current version for replacement even when the target disappeared', async () => {
    const { extra, provider } = active!
    const displayPath = join(extra, 'replacement')
    expect(await provider.observeVersion(displayPath)).toBeNull()
    const intent: FileIntent = { unit: 'path', anchor: displayPath, guard: { kind: 'replaceIfVersion', versionDigest: 'old' as never } }
    const write = () => provider.writeText({ displayPath, content: 'other', intent })
    expect(await write()).toMatchObject({ error: { code: 'FS_STALE_VERSION' } })
    writeFileSync(displayPath, 'current')
    expect(await write()).toMatchObject({ error: { code: 'FS_STALE_VERSION' } })
    expect(readFileSync(displayPath, 'utf8')).toBe('current')
    expect(await provider.writeText({ displayPath: extra, content: 'invalid' })).toMatchObject({ error: { code: 'FS_NOT_REGULAR_FILE' } })
  })

  it.each(['EEXIST', 'EACCES', 'directory'])('rejects exclusive publication conflicts (%s)', async code => {
    const fixture = makeFixture({ hooks: {
      async linkFile(_from, to) {
        if (code === 'directory') mkdirSync(to)
        throw Object.assign(new Error('publication conflict'), { code })
      },
    } })
    try {
      const displayPath = join(fixture.extra, 'publication')
      const result = await fixture.provider.writeText({ displayPath, content: 'new', intent: absentIntent() })
      const expected = code === 'EEXIST' ? 'FS_NOT_OBSERVED' : code === 'directory' ? 'FS_NOT_REGULAR_FILE' : 'FS_PERMISSION_DENIED'
      expect(result).toMatchObject({ error: { code: expected } })
      expect(existsSync(displayPath)).toBe(code === 'directory')
    } finally { rmSync(fixture.base, { recursive: true, force: true }) }
  })

  it.each(['denied', 'unchanged'])('does not replay an unsuccessful move deletion (%s)', async fault => {
    let calls = 0
    const fixture = makeFixture({ hooks: { async removeFile() {
      calls++
      if (fault === 'denied') throw Object.assign(new Error('denied'), { code: 'EACCES' })
    } } })
    try {
      const source = join(fixture.extra, 'original')
      const destination = join(fixture.extra, 'copy')
      writeFileSync(source, 'original')
      const result = await fixture.provider.moveFile({ source, destination })
      expect(result).toMatchObject({ ok: true, value: { status: fault === 'denied' ? 'source-kept' : 'unknown', sourceDeleted: false } })
      expect(calls).toBe(1)
      expect(readFileSync(destination, 'utf8')).toBe('original')
      expect(readFileSync(source, 'utf8')).toBe('original')
      if (fault === 'denied') expect(await fixture.provider.deleteFile({ displayPath: source }))
        .toMatchObject({ error: { code: 'FS_PERMISSION_DENIED' } })
    } finally { rmSync(fixture.base, { recursive: true, force: true }) }
  })

  it('classifies errors at the delete boundary and preserves the source on cancellation', async () => {
    let code: string | undefined
    const fixture = makeFixture({ hooks: { inspectBeforeMutation() {
      throw Object.assign(new Error('stopped before deletion'), { code })
    } } })
    try {
      const displayPath = join(fixture.extra, 'retain.txt')
      writeFileSync(displayPath, 'original')
      const remove = fixture.provider.deleteFile
      for (const [cause, expected] of [
        ['ABORT_ERR', 'FS_ABORTED'], ['ENOTDIR', 'FS_NOT_FOUND'], ['EISDIR', 'FS_NOT_REGULAR_FILE'],
        ['ENOTEMPTY', 'FS_IO_ERROR'], ['EIO', 'FS_IO_ERROR'], [undefined, 'FS_IO_ERROR'],
      ] as const) {
        code = cause
        const budget = { signal: new AbortController().signal, deadlineMonoMs: Date.now() + 30000 }
        expect(await remove({ displayPath }, { budget })).toMatchObject({ error: { code: expected } })
      }
      expect((await remove({ displayPath }, { signal: AbortSignal.abort() })).ok).toBe(false)
      expect(readFileSync(displayPath, 'utf8')).toBe('original')
    } finally { rmSync(fixture.base, { recursive: true, force: true }) }
  })

  it('reports a kept source or unknown deletion result without replaying', async () => {
    const fixture = makeFixture({
      hooks: {
        inspectBeforeMutation(path) {
          if (path.endsWith('source.txt') && existsSync(path)) {
            writeFileSync(path, 'changed externally')
          }
        },
      },
    })
    try {
      const source = join(fixture.extra, 'source.txt')
      const destination = join(fixture.extra, 'destination.txt')
      writeFileSync(source, 'original payload')
      const kept = await fixture.provider.moveFile({ source, destination })
      expect(kept.ok).toBe(true)
      if (kept.ok) {
        expect(kept.value.status).toBe('source-kept')
        expect(kept.value.sourceDeleted).toBe(false)
        expect(kept.value.sourceFailure?.code).toBe('FS_STALE_VERSION')
      }
      expect(readFileSync(source, 'utf8')).toBe('changed externally')
      expect(readFileSync(destination, 'utf8')).toBe('original payload')
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }

    let removes = 0
    const unknownFixture = makeFixture({
      hooks: {
        async removeFile() {
          removes += 1
          throw Object.assign(new Error('deletion outcome unknown'), { code: 'UNKNOWN' })
        },
      },
    })
    try {
      const source = join(unknownFixture.extra, 'unknown-source.txt')
      const destination = join(unknownFixture.extra, 'unknown-destination.txt')
      writeFileSync(source, 'unknown payload')
      const outcome = await unknownFixture.provider.moveFile({ source, destination })
      expect(outcome.ok).toBe(true)
      if (outcome.ok) {
        expect(outcome.value.status).toBe('unknown')
        expect(outcome.value.sourceDeleted).toBe(false)
      }
      expect(removes).toBe(1)
      expect(readFileSync(destination, 'utf8')).toBe('unknown payload')
    } finally {
      rmSync(unknownFixture.base, { recursive: true, force: true })
    }
  })

  it('cleans only owned staging residue and preserves extra entries', async () => {
    let stagingDirSeen: string | undefined
    const fixture = makeFixture({
      hooks: {
        inspectTemp({ stagingDir }) {
          stagingDirSeen = stagingDir
          writeFileSync(join(stagingDir, 'foreign-entry.txt'), 'foreign')
        },
      },
    })
    try {
      const target = join(fixture.extra, 'residue.txt')
      const result = await fixture.provider.writeText({ displayPath: target, content: 'published', intent: absentIntent() })
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.value.residue).toEqual([stagingDirSeen])
      expect(readFileSync(target, 'utf8')).toBe('published')
      expect(existsSync(stagingDirSeen!)).toBe(true)
      expect(readFileSync(join(stagingDirSeen!, 'foreign-entry.txt'), 'utf8')).toBe('foreign')
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('rejects denied roots, redirected parents and symlink escapes before writes', async () => {
    const fixture = makeFixture({ protectedHome: true })
    try {
      const denied = await fixture.provider.writeText({ displayPath: join(fixture.readOnly, 'denied.txt'), content: 'no' })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.error.code).toBe('read-only-root')
      expect(existsSync(join(fixture.readOnly, 'denied.txt'))).toBe(false)

      const outside = await fixture.provider.writeText({ displayPath: join(fixture.outside, 'outside.txt'), content: 'no' })
      expect(outside.ok).toBe(false)
      if (!outside.ok) expect(outside.error.code).toBe('FS_SANDBOX_DENIED')
      expect(existsSync(join(fixture.outside, 'outside.txt'))).toBe(false)

      const protectedFile = await fixture.provider.writeText({ displayPath: join(fixture.home, 'secret.txt'), content: 'no' })
      expect(protectedFile.ok).toBe(false)
      if (!protectedFile.ok) expect(protectedFile.error.code).toBe('FS_SANDBOX_DENIED')
      expect(existsSync(join(fixture.home, 'secret.txt'))).toBe(false)

      const fullScope = testScope({
        primary: fixture.primary,
        roots: [
          { id: 'extra', path: fixture.extra, access: 'read-write' },
          { id: 'read-only', path: fixture.readOnly, access: 'read-only' },
        ],
        mode: 'enhanced',
        sessionMode: 'danger-full-access',
        protectedHome: fixture.home,
        tempRoots: [],
      })
      const fullFixture = createFixtureEnforcement(createTestAuthority(), fullScope)
      const fullProvider = createEnhancedFileSystem({
        enforcement: fullFixture.enforcement,
        resolveInvocation: request => ok(testInvocation({
          origin: fixture.origin,
          tool: request.tool,
          kind: 'write',
          targets: targetsForPaths(fullScope, request.paths.map(path => path.displayPath)),
        })),
        platform,
      })
      const fullProtected = await fullProvider.writeText({ displayPath: join(fixture.home, 'secret.txt'), content: 'no' })
      expect(fullProtected.ok).toBe(false)
      if (!fullProtected.ok) expect(fullProtected.error.code).toBe('protected-home')
      expect(existsSync(join(fixture.home, 'secret.txt'))).toBe(false)
      const fullOutside = await fullProvider.writeText({ displayPath: join(fixture.outside, 'full.txt'), content: 'full' })
      expect(fullOutside.ok).toBe(true)
      expect(readFileSync(join(fixture.outside, 'full.txt'), 'utf8')).toBe('full')

      const cappedScope = testScope({
        primary: fixture.primary,
        roots: [{ id: 'extra', path: fixture.extra, access: 'read-write' }],
        mode: 'enhanced',
        sessionMode: 'workspace-write',
        toolAccess: { write: 'read-only' },
        activeTool: 'write',
      })
      const cappedFixture = createFixtureEnforcement(createTestAuthority(), cappedScope)
      const capped = createEnhancedFileSystem({
        enforcement: cappedFixture.enforcement,
        resolveInvocation: request => ok(testInvocation({
          origin: fixture.origin,
          tool: request.tool,
          kind: 'write',
          targets: targetsForPaths(cappedScope, request.paths.map(path => path.displayPath)),
        })),
        platform,
      })
      const cappedResult = await capped.writeText({ displayPath: join(fixture.extra, 'capped.txt'), content: 'no' })
      expect(cappedResult.ok).toBe(false)
      if (!cappedResult.ok) expect(cappedResult.error.code).toBe('tool-access-capped')
      expect(existsSync(join(fixture.extra, 'capped.txt'))).toBe(false)

      if (platform !== 'win32') {
        const escape = join(fixture.extra, 'escape')
        symlinkSync(fixture.outside, escape, 'dir')
        const escaped = await fixture.provider.writeText({ displayPath: join(escape, 'via-link.txt'), content: 'no' })
        expect(escaped.ok).toBe(false)
        expect(existsSync(join(fixture.outside, 'via-link.txt'))).toBe(false)

        const redirectedParent = join(fixture.extra, 'redirected')
        mkdirSync(redirectedParent)
        const saved = join(fixture.extra, 'redirected-real')
        renameSync(redirectedParent, saved)
        symlinkSync(fixture.outside, redirectedParent, 'dir')
        const throughParent = await fixture.provider.writeText({ displayPath: join(redirectedParent, 'child.txt'), content: 'no' })
        expect(throughParent.ok).toBe(false)
        expect(existsSync(join(fixture.outside, 'child.txt'))).toBe(false)
      }
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('writes bytes, deletes with version guards and preserves existing permissions', async () => {
    const fixture = active!
    const binary = join(fixture.extra, 'bytes.bin')
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255])
    const written = await fixture.provider.writeBytes({ displayPath: binary, data: bytes, intent: absentIntent() })
    expect(written.ok).toBe(true)
    expect(Buffer.from(readFileSync(binary))).toEqual(Buffer.from(bytes))
    const observed = (await fixture.provider.observeVersion(binary))!
    const staleDelete = await fixture.provider.deleteFile({ displayPath: binary, expectedVersion: `${observed.version}-stale` })
    expect(staleDelete.ok).toBe(false)
    if (!staleDelete.ok) expect(staleDelete.error.code).toBe('FS_STALE_VERSION')
    expect(existsSync(binary)).toBe(true)
    const deleted = await fixture.provider.deleteFile({ displayPath: binary, expectedVersion: observed.version })
    expect(deleted.ok).toBe(true)
    expect(existsSync(binary)).toBe(false)

    const text = join(fixture.extra, 'edit.txt')
    writeFileSync(text, 'before')
    const updated = await fixture.provider.writeText({ displayPath: text, content: 'after' })
    expect(updated.ok).toBe(true)
    expect(readFileSync(text, 'utf8')).toBe('after')
    const observedText = (await fixture.provider.observeVersion(text))!
    const edit = await fixture.provider.editText({
      displayPath: text,
      edit: { oldString: 'after', newString: 'edited' },
      expectedVersion: observedText.version,
    })
    expect(edit.ok).toBe(true)
    expect(readFileSync(text, 'utf8')).toBe('edited')
  })

  it('rejects an aborted operation before publication and leaves no target or residue', async () => {
    const controller = new AbortController()
    const fixture = makeFixture({
      hooks: {
        beforePublish() {
          controller.abort()
        },
      },
    })
    try {
      const target = join(fixture.extra, 'cancelled.txt')
      const result = await fixture.provider.writeText({ displayPath: target, content: 'never', intent: absentIntent() }, { signal: controller.signal })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('FS_ABORTED')
      expect(existsSync(target)).toBe(false)
      expect(readdirSync(fixture.extra).filter(name => name.endsWith('.mrw-stage'))).toEqual([])
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('keeps a pre-existing target when a createIfAbsent name is taken before publish', async () => {
    let targetPath = ''
    const fixture = makeFixture({
      hooks: {
        beforePublish(path) {
          if (path === targetPath && !existsSync(path)) writeFileSync(path, 'raced')
        },
      },
    })
    try {
      targetPath = join(fixture.extra, 'raced.txt')
      const result = await fixture.provider.writeText({ displayPath: targetPath, content: 'mine', intent: absentIntent() })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('FS_NOT_OBSERVED')
      expect(readFileSync(targetPath, 'utf8')).toBe('raced')
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('apply_patch admits each mutation separately and preserves completed, skipped and unknown results', async () => {
    const fixture = active!
    const first = join(fixture.extra, 'patch-first.txt')
    const second = join(fixture.extra, 'patch-second.txt')
    const third = join(fixture.extra, 'patch-third.txt')
    writeFileSync(first, 'one\ntwo\n')
    const added = await fixture.provider.applyPatch([
      { kind: 'add', path: second, content: 'created' },
      { kind: 'update', path: first, hunks: [{ lineNumber: 1, oldLines: ['two'], newLines: ['two-updated'], isEndOfFile: true }] },
      { kind: 'delete', path: join(fixture.extra, 'missing.txt') },
      { kind: 'add', path: third, content: 'must-not-run' },
    ])
    expect(added.ok).toBe(true)
    if (!added.ok) return
    expect(added.value.completed).toHaveLength(2)
    expect(added.value.skipped).toHaveLength(2)
    expect(added.value.results[2]?.code).toBe('FS_STALE_VERSION')
    expect(added.value.results[3]?.code).toBe('not-attempted')
    expect(readFileSync(second, 'utf8')).toBe('created')
    expect(readFileSync(first, 'utf8')).toBe('one\ntwo-updated\n')
    expect(existsSync(third)).toBe(false)
    expect(fixture.authority.state.calls).toHaveLength(3)

    const unknownFixture = makeFixture({
      hooks: {
        async removeFile() {
          throw Object.assign(new Error('unknown deletion'), { code: 'UNKNOWN' })
        },
      },
    })
    try {
      const source = join(unknownFixture.extra, 'unknown-source.txt')
      const destination = join(unknownFixture.extra, 'unknown-destination.txt')
      const untouched = join(unknownFixture.extra, 'after-unknown.txt')
      writeFileSync(source, 'unknown')
      const result = await unknownFixture.provider.applyPatch([
        { kind: 'update', path: source, moveTo: destination },
        { kind: 'add', path: untouched, content: 'skip' },
      ])
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.value.unknown).toHaveLength(1)
        expect(result.value.skipped).toHaveLength(1)
        expect(result.value.skipped[0]?.code).toBe('not-attempted')
      }
      expect(readFileSync(destination, 'utf8')).toBe('unknown')
      expect(existsSync(untouched)).toBe(false)
    } finally {
      rmSync(unknownFixture.base, { recursive: true, force: true })
    }
  })

  it('serializes overlapping mutations on the same provider and sorted target keys', async () => {
    let target = ''
    let entered!: () => void
    const firstStarted = new Promise<void>(resolve => { entered = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    const fixture = makeFixture({
      hooks: {
        async beforePublish(path) {
          if (path === target) {
            calls += 1
            if (calls === 1) {
              entered()
              await gate
            }
          }
        },
      },
    })
    target = join(fixture.extra, 'locked.txt')
    try {
      const first = fixture.provider.writeText({ displayPath: target, content: 'first' })
      await firstStarted
      const second = fixture.provider.writeText({ displayPath: target, content: 'second' })
      await new Promise(resolve => setTimeout(resolve, 5))
      expect(fixture.authority.state.calls).toHaveLength(1)
      release()
      const [one, two] = await Promise.all([first, second])
      expect(one.ok && two.ok).toBe(true)
      expect(fixture.authority.state.calls).toHaveLength(2)
      expect(readFileSync(target, 'utf8')).toBe('second')
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('shares one admission snapshot and never inherits another call incremental roots', async () => {
    const fixture = active!
    const source = join(fixture.extra, 'multi-source.txt')
    const destination = join(fixture.extra2, 'multi-destination.txt')
    writeFileSync(source, 'shared admission')
    const moved = await fixture.provider.moveFile({ source, destination })
    expect(moved.ok).toBe(true)
    expect(fixture.authority.state.calls).toHaveLength(1)
    expect(readFileSync(destination, 'utf8')).toBe('shared admission')

    fixture.authority.state.revoked = true
    const denied = await fixture.provider.writeText({ displayPath: join(fixture.extra, 'after-revoke.txt'), content: 'denied' })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('admission-denied')
    expect(existsSync(join(fixture.extra, 'after-revoke.txt'))).toBe(false)

    fixture.authority.state.revoked = false
    const first = join(fixture.extra, 'parallel-1.txt')
    const second = join(fixture.extra2, 'parallel-2.txt')
    const results = await Promise.all([
      fixture.provider.writeText({ displayPath: first, content: 'one' }),
      fixture.provider.writeText({ displayPath: second, content: 'two' }),
    ])
    expect(results.every(result => result.ok)).toBe(true)
    expect(fixture.authority.state.calls).toHaveLength(4)
    expect(readFileSync(first, 'utf8')).toBe('one')
    expect(readFileSync(second, 'utf8')).toBe('two')
  })
})

describe('Enhanced primary and stale file guards', () => {
  it('writes only the primary target under an unavailable registry', async () => {
    const { provider, primary, extra, fixture, scope } = active!
    fixture.setScope({ ...scope, authority: 'unavailable' })
    const target = join(primary, 'created')
    expect(await provider.writeText({ displayPath: target, content: 'allowed' })).toMatchObject({ ok: true })
    expect(readFileSync(target, 'utf8')).toBe('allowed')
    const other = join(extra, 'denied')
    expect(await provider.writeText({ displayPath: other, content: 'denied' })).toMatchObject({ ok: false })
    expect(existsSync(other)).toBe(false)
  })

  it('rejects same-path, missing, non-file and stale moves before publication', async () => {
    const { provider, primary } = active!
    const source = join(primary, 'source')
    const destination = join(primary, 'destination')
    const directory = join(primary, 'directory')
    mkdirSync(directory)
    writeFileSync(source, 'original')
    for (const [from, to, code] of [
      [source, source, 'FS_SAME_TARGET'],
      [destination, source, 'FS_STALE_VERSION'],
      [directory, destination, 'FS_NOT_REGULAR_FILE'],
      [source, directory, 'FS_NOT_REGULAR_FILE'],
    ] as const) {
      expect(await provider.moveFile({ source: from, destination: to })).toMatchObject({ error: { code } })
    }
    expect(await provider.moveFile({ source, destination, options: { expectedSourceVersion: 'stale' } }))
      .toMatchObject({ error: { code: 'FS_STALE_VERSION' } })
    expect(readFileSync(source, 'utf8')).toBe('original')
    expect(existsSync(destination)).toBe(false)
  })

  it.each([
    { name: 'binary', bytes: Buffer.from([0, 1, 2, 253, 254, 255]) },
    { name: 'invalid UTF-8', bytes: Buffer.from([0xff, 0xfe, 0x61]) },
  ])('rejects $name moves with FS_NOT_TEXT and leaves both endpoints unchanged', async ({ name, bytes }) => {
    const { provider, extra } = active!
    const source = join(extra, `${name}-reject-source`)
    const destination = join(extra, `${name}-reject-destination`)
    const effectiveMode = (path: string): number => {
      const bits = statSync(path).mode & 0o777
      return process.platform === 'win32' ? (bits & 0o200) === 0 ? 0o444 : 0o644 : bits
    }
    writeFileSync(source, bytes)
    chmodSync(source, 0o640)
    writeFileSync(destination, 'old\n')
    chmodSync(destination, 0o600)
    const sourceMode = effectiveMode(source)
    const destinationMode = effectiveMode(destination)
    if (process.platform !== 'win32') {
      expect(sourceMode).toBe(0o640)
      expect(destinationMode).toBe(0o600)
    }
    expect(await provider.moveFile({ source, destination })).toMatchObject({ error: { code: 'FS_NOT_TEXT' } })
    expect(readFileSync(source)).toEqual(bytes)
    expect(effectiveMode(source)).toBe(sourceMode)
    expect(readFileSync(destination, 'utf8')).toBe('old\n')
    expect(effectiveMode(destination)).toBe(destinationMode)
  })

  it.each([
    { name: 'mixed endings', bytes: Buffer.from('one\r\ntwo\n'), stored: Buffer.from('one\ntwo\n'), basis: 'one\ntwo\n' },
    { name: 'BOM', bytes: Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]), stored: Buffer.from('a\n'), basis: 'a\n' },
  ])('rewrites $name during move using the native LF text basis', async ({ name, bytes, stored, basis }) => {
    const { provider, extra } = active!
    const source = join(extra, `${name}-normalize-source`)
    const destination = join(extra, `${name}-normalize-destination`)
    const effectiveMode = (path: string): number => {
      const bits = statSync(path).mode & 0o777
      return process.platform === 'win32' ? (bits & 0o200) === 0 ? 0o444 : 0o644 : bits
    }
    writeFileSync(source, bytes)
    chmodSync(source, 0o640)
    const sourceMode = effectiveMode(source)
    if (process.platform !== 'win32') expect(sourceMode).toBe(0o640)
    expect(await provider.moveFile({ source, destination })).toMatchObject({ ok: true, value: {
      status: 'complete', sourceDeleted: true, operation: 'create', before: null,
      sourceBefore: basis, after: basis,
    } })
    expect(existsSync(source)).toBe(false)
    expect(readFileSync(destination)).toEqual(stored)
    expect(effectiveMode(destination)).toBe(sourceMode)
  })

  it('uses the normalized text length for the move diff limit and always reports normalized after', async () => {
    const fixture = makeFixture({ maxBasisBytes: 5 })
    try {
      const crlfSource = join(fixture.extra, 'crlf-limit-source')
      const crlfDestination = join(fixture.extra, 'crlf-limit-destination')
      writeFileSync(crlfSource, 'a\r\nb\r\n')
      expect(await fixture.provider.moveFile({ source: crlfSource, destination: crlfDestination }))
        .toMatchObject({ ok: true, value: { status: 'complete', sourceBefore: 'a\nb\n', after: 'a\nb\n' } })
      expect(readFileSync(crlfDestination, 'utf8')).toBe('a\r\nb\r\n')

      const atSource = join(fixture.extra, 'at-limit-source')
      const atDestination = join(fixture.extra, 'at-limit-destination')
      writeFileSync(atSource, '12345')
      expect(await fixture.provider.moveFile({ source: atSource, destination: atDestination }))
        .toMatchObject({ ok: true, value: { status: 'complete', sourceBefore: null, after: '12345' } })
      expect(readFileSync(atDestination, 'utf8')).toBe('12345')

      const destSource = join(fixture.extra, 'dest-limit-source')
      const destDestination = join(fixture.extra, 'dest-limit-destination')
      writeFileSync(destSource, 'src\n')
      writeFileSync(destDestination, '12345')
      expect(await fixture.provider.moveFile({ source: destSource, destination: destDestination }))
        .toMatchObject({ ok: true, value: { status: 'complete', before: null, after: 'src\n' } })

      const belowSource = join(fixture.extra, 'dest-below-source')
      const belowDestination = join(fixture.extra, 'dest-below-destination')
      writeFileSync(belowSource, 'src\n')
      writeFileSync(belowDestination, '1234')
      expect(await fixture.provider.moveFile({ source: belowSource, destination: belowDestination }))
        .toMatchObject({ ok: true, value: { status: 'complete', before: '1234', after: 'src\n' } })
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })
})
