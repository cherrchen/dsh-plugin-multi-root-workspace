import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { link, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Hash } from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createEnhancedFileSystem, type EnhancedFileSystemOptions } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { createNativePlanA, developmentNativeProfile } from '@dsh-plugin-multi-root-workspace/execution/native'
import { applyHunks } from 'execution-patch-reference'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import {
  asHash, createFixtureEnforcement, createTestAuthority, invocationBuilder, testOrigin, testScope,
} from '../support/execution-fixtures.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'

// Isolated files outside automatic temp grants. The Owner and dispatch are fixtures.
let tree: ReturnType<typeof createFixtureWorkspace>
let primary: string
let root: string
let source: string
let destination: string
const hunks = [{ lineNumber: 1, oldLines: ['one'], newLines: ['two'], isEndOfFile: true }]

beforeEach(() => {
  tree = createFixtureWorkspace('file-effects')
  primary = realpathSync(tree.workspace)
  root = realpathSync(tree.outside)
  source = join(root, 'source.txt')
  destination = join(primary, 'destination.txt')
  writeFileSync(source, 'one\r\n')
})
afterEach(() => tree.dispose())

function context(mode: 'native' | 'enhanced') {
  const scope = testScope({ primary, roots: [{ id: 'extra', path: root, access: 'read-write' }], mode, tempRoots: [] })
  const authority = createTestAuthority()
  const resolve = invocationBuilder(scope, { origin: testOrigin() })
  return { ...createFixtureEnforcement(authority, scope), state: authority.state, resolve }
}

function enhanced(options: Pick<EnhancedFileSystemOptions, 'hooks' | 'applyHunks' | 'resolveCanonical' | 'nowMonoMs'> = {}) {
  const { enforcement, resolve, state } = context('enhanced')
  const fs = createEnhancedFileSystem({
    enforcement, applyHunks, ...options,
    resolveInvocation: request => resolve(request.paths.map(path => path.displayPath), request.tool),
  })
  return { fs, state }
}

function exclusive() {
  return { unit: 'absent', anchor: asHash(destination), guard: { kind: 'createIfAbsent' } } as const
}

describe('Enhanced file effects at the native load, store and removal boundaries', () => {
  it.each(['text', 'bytes', 'edit', 'patch', 'delete', 'move-source', 'move-destination'])(
    'preserves a non-enumerable condition on %s', async kind => {
      const { fs, state } = enhanced()
      writeFileSync(destination, 'prior')
      const hidden = <T extends object>(object: T, key: string, value: unknown) =>
        Object.defineProperty(object, key, { value, enumerable: false })
      const stale = (input: { displayPath: string }) => hidden(input, 'expectedVersion', 'stale')
      const write = { displayPath: destination }
      const read = { displayPath: source }
      const effects = {
        text: () => fs.writeText(hidden({ ...write, content: 'unexpected' }, 'intent', exclusive())),
        bytes: () => fs.writeBytes(hidden({ ...write, data: Uint8Array.of(1) }, 'intent', exclusive())),
        edit: () => fs.editText(hidden({ ...read, edit: { oldString: 'one', newString: 'two' } }, 'expectedVersion', 'stale')),
        patch: () => fs.patchText(hidden({ ...read, hunks }, 'expectedVersion', 'stale')),
        delete: () => fs.deleteFile(stale(read)),
        'move-source': () => fs.moveFile(hidden({ source, destination }, 'options', { expectedSourceVersion: 'stale' })),
        'move-destination': () => fs.moveFile({ source, destination, options: hidden({}, 'expectedDestination', exclusive()) }),
      }
      const condition = ['text', 'bytes', 'move-destination'].includes(kind) ? 'FS_NOT_OBSERVED' : 'FS_STALE_VERSION'
      expect(await effects[kind as keyof typeof effects]()).toMatchObject({ ok: false, error: { code: condition } })
      expect(state.calls).toHaveLength(1)
      expect(readFileSync(source, 'utf8')).toBe('one\r\n')
      expect(readFileSync(destination, 'utf8')).toBe('prior')
    },
  )

  it('captures the full batch including hidden move paths and versions before the first action', async () => {
    const row = Object.defineProperties({ kind: 'update' as const, path: source, hunks }, {
      moveTo: { value: destination, writable: true },
      expectedVersion: { value: 'stale', writable: true },
    })
    const first = join(primary, 'first')
    const { fs, state } = enhanced({ hooks: { beforePublish(path) {
      if (path === first) Object.assign(row, { moveTo: undefined, expectedVersion: undefined })
    } } })
    const result = await fs.applyPatch([
      { kind: 'add', path: first, content: 'first' }, row, { kind: 'delete', path: source },
    ])
    expect(result).toMatchObject({ value: { results: [
      { status: 'completed' },
      { code: 'FS_STALE_VERSION', action: { moveTo: destination, expectedVersion: 'stale' } },
      { code: 'not-attempted' },
    ] } })
    expect(state.calls).toHaveLength(2)
    expect(existsSync(destination)).toBe(false)
    expect(readFileSync(source, 'utf8')).toBe('one\r\n')
  })

  it('refuses unreadable or inherited conditions before admission without evaluating accessors', async () => {
    const { fs, state } = enhanced()
    let reads = 0
    const getter = Object.defineProperty({ displayPath: source }, 'expectedVersion', {
      get() { reads++; return 'stale' },
    })
    const inherited = Object.setPrototypeOf({ displayPath: source }, { expectedVersion: 'stale' })
    for (const request of [getter, inherited]) {
      expect(await fs.deleteFile(request)).toMatchObject({ error: { code: 'native-contract-unsupported' } })
    }
    expect(reads).toBe(0)
    expect(state.calls).toHaveLength(0)
    expect(readFileSync(source, 'utf8')).toBe('one\r\n')
  })

  it.each(['timeout', 'cancelled'])('releases only the free endpoint of a two-key waiter on %s', async reason => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { fs, state } = enhanced({ hooks: { async beforePublish(path) {
      if (path === source) {
        entered.resolve()
        await release.promise
      }
    } } })
    const busy = fs.writeText({ displayPath: source, content: 'held' })
    await Promise.race([entered.promise, busy.then(() => { throw new Error('expected source lock') })])
    const controller = new AbortController()
    try {
      const queued = fs.moveFile({ source, destination }, {
        timeoutMs: reason === 'timeout' ? 100 : 30000, signal: controller.signal,
      })
      if (reason === 'cancelled') {
        await fs.writeText({ displayPath: join(primary, 'control'), content: 'control' })
        controller.abort()
      }
      expect(await queued).toMatchObject({ error: { code: reason } })
      expect(await fs.writeText({ displayPath: destination, content: 'free' }, { timeoutMs: 1000 })).toMatchObject({ ok: true })
      expect(await fs.deleteFile({ displayPath: source }, { timeoutMs: 100 })).toMatchObject({ error: { code: 'timeout' } })
      expect(state.calls).toHaveLength(reason === 'timeout' ? 2 : 3)
      expect(readFileSync(destination, 'utf8')).toBe('free')
      expect(readFileSync(source, 'utf8')).toBe('one\r\n')
    } finally {
      release.resolve()
      await busy
    }
    expect(readFileSync(source, 'utf8')).toBe('held')
  })

  it.each([
    { operation: 'write', parent: '.', leaf: 'Σ', alias: 'ς' },
    { operation: 'move', parent: '.', leaf: 'Σ', alias: 'ς' },
    { operation: 'move', parent: 'ı', leaf: 'file', alias: 'FILE' },
    { operation: 'move', parent: 'ışık', leaf: 'file', alias: 'FILE' },
    { operation: 'move', parent: 'Işık', leaf: 'file', alias: 'FILE' },
    { operation: 'move', parent: join('ı', '目录'), leaf: 'file', alias: 'FILE' },
  ])('uses volume equivalence for missing $parent/$leaf during $operation', async ({ operation, parent, leaf, alias }) => {
    const directory = join(primary, parent)
    if (directory !== primary) mkdirSync(directory, { recursive: true })
    const canonical = realpathSync.native(directory)
    const original = join(canonical, leaf)
    const alternate = join(canonical, alias)
    writeFileSync(original, 'probe')
    const probe = statSync(original, { bigint: true })
    const other = statSync(alternate, { bigint: true, throwIfNoEntry: false })
    const same = other !== undefined && probe.dev === other.dev && probe.ino === other.ino
    // Missing Windows names share a conservative folded queue key even
    // when the volume stores these spellings as distinct files.
    const serialized = same || process.platform === 'win32'
    await unlink(original)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { fs, state } = enhanced({ hooks: { async beforePublish(path) {
      if (path === original) {
        entered.resolve()
        await release.promise
      }
    } } })
    const first = operation === 'move' ? fs.moveFile({ source, destination: original })
      : fs.writeText({ displayPath: original, content: 'first' })
    await Promise.race([entered.promise, first.then(() => { throw new Error('expected publication') })])
    const input = { displayPath: alternate, content: 'second' }
    try {
      const timeoutMs = parent === '.' ? (serialized ? 150 : 30000) : 225
      const second = await fs.writeText(input, { timeoutMs })
      expect(second).toMatchObject(serialized ? { error: { code: 'timeout' } } : { ok: true })
      expect(state.calls).toHaveLength(serialized ? 1 : 2)
      expect(existsSync(original)).toBe(false)
      if (serialized) expect(existsSync(alternate)).toBe(false)
      else expect(readFileSync(alternate, 'utf8')).toBe('second')
    } finally {
      release.resolve()
      await first
    }
    expect(await first).toMatchObject(operation === 'move' ? { ok: true, value: { status: 'complete' } } : { ok: true })
    expect(existsSync(source)).toBe(operation !== 'move')
    const published = operation === 'move' ? 'one\r\n' : 'first'
    expect(readFileSync(original, 'utf8')).toBe(published)
    expect(await fs.writeText(input)).toMatchObject({ ok: true })
    expect(readFileSync(original, 'utf8')).toBe(same ? 'second' : published)
    expect(readFileSync(alternate, 'utf8')).toBe('second')
  })

  it.runIf(process.platform !== 'win32')('keeps private text, bytes and owned directories under restrictive umasks', async () => {
    const { fs } = enhanced({ hooks: { inspectTemp({ stagingDir, tempPath }) {
      expect(statSync(stagingDir).mode & 0o777).toBe(0o700)
      expect(statSync(tempPath).mode & 0o777).toBe(0o600)
    } } })
    const nested = join(primary, 'nested')
    const bytes = join(nested, 'bytes')
    const prior = process.umask(0o300)
    try {
      expect(await fs.writeText({ displayPath: destination, content: 'private', intent: exclusive() }))
        .toMatchObject({ ok: true, value: { residue: [] } })
      process.umask(0o777)
      expect(await fs.writeBytes({ displayPath: bytes, data: Uint8Array.of(1) }))
        .toMatchObject({ ok: true, value: { residue: [] } })
      expect(statSync(nested).mode & 0o777).toBe(0o700)
      for (const path of [destination, bytes]) expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      process.umask(prior)
    }
  })

  it.each(['caller', 'budget', 'timeout', 'deadline'])('rejects an expired %s before admission', async reason => {
    const { fs, state } = enhanced()
    const caller = new AbortController()
    const owner = new AbortController()
    if (reason === 'caller') caller.abort()
    if (reason === 'budget') owner.abort()
    const budget = { signal: owner.signal, deadlineMonoMs: performance.now() + (reason === 'deadline' ? 0 : 30000) }
    const result = await fs.writeText({ displayPath: destination, content: 'unexpected' }, {
      signal: caller.signal, budget, timeoutMs: reason === 'timeout' ? 0 : 30000,
    })
    expect(result).toMatchObject({ ok: false, error: { code: caller.signal.aborted || owner.signal.aborted ? 'cancelled' : 'timeout' } })
    expect(state.calls).toHaveLength(0)
    expect(existsSync(destination)).toBe(false)
  })

  it('expires zero timeout on the default clock and applies the earlier deadline during staging', async () => {
    let now = performance.now() + 60000
    const input = { displayPath: destination, content: 'unexpected' }
    const zero = enhanced()
    expect(await zero.fs.writeText(input, { timeoutMs: 0 })).toMatchObject({ error: { code: 'timeout' } })
    expect(zero.state.calls).toHaveLength(0)
    const { fs } = enhanced({ nowMonoMs: () => now, hooks: { beforePublish() { now += 5 } } })
    for (const timeoutMs of [5, 10]) {
      const budget = { signal: new AbortController().signal, deadlineMonoMs: now + (timeoutMs === 5 ? 10 : 5) }
      expect(await fs.writeText(input, { budget, timeoutMs })).toMatchObject({ error: { code: 'timeout' } })
    }
    expect(readdirSync(primary)).toEqual([])
  })

  it('finishes removal after publication but never restarts the patch timeout', async () => {
    let now = performance.now() + 60000
    const { fs, state } = enhanced({ nowMonoMs: () => now, hooks: { async removeFile(path) {
      now += 10
      await unlink(path)
    } } })
    const batch = await fs.applyPatch([
      { kind: 'update', path: source, moveTo: destination },
      { kind: 'add', path: source, content: 'unexpected' },
    ], { timeoutMs: 10 })
    expect(batch).toMatchObject({ value: { results: [
      { status: 'completed', outcome: { status: 'complete' } }, { code: 'timeout' },
    ] } })
    expect(state.calls).toHaveLength(1)
    expect(readFileSync(destination, 'utf8')).toBe('one\r\n')
    expect(existsSync(source)).toBe(false)
  })

  it('holds actual aliases through removal and allows distinct case-sensitive files to proceed', async () => {
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const { fs, state } = enhanced({ hooks: { async removeFile(path) {
      reached.resolve()
      await resume.promise
      await unlink(path)
    } } })
    const moving = fs.moveFile({ source, destination })
    await Promise.race([reached.promise, moving.then(() => { throw new Error('move stopped before removal') })])
    const alternate = join(primary, 'DESTINATION.TXT')
    const alias = existsSync(alternate) && realpathSync.native(alternate) === realpathSync.native(destination)
    if (!alias) writeFileSync(alternate, 'distinct')
    const input = { displayPath: alternate, content: 'second' }
    const owner = new AbortController()
    const caller = new AbortController()
    const budget = { signal: owner.signal, deadlineMonoMs: performance.now() + 30000 }
    try {
      const waiting = fs.writeText({ ...input, displayPath: destination }, { budget, signal: caller.signal })
      await fs.writeText({ displayPath: join(primary, 'independent'), content: 'independent' })
      caller.abort()
      expect(await waiting).toMatchObject({ error: { code: 'cancelled' } })
      const result = await fs.writeText(input, { timeoutMs: alias ? 100 : 30000 })
      expect(result).toMatchObject(alias ? { error: { code: 'timeout' } } : { ok: true })
      expect(state.calls).toHaveLength(alias ? 2 : 3)
      expect(readFileSync(destination, 'utf8')).toBe('one\r\n')
    } finally {
      resume.resolve()
      await moving
    }
    expect(await fs.writeText(input)).toMatchObject({ ok: true })
    expect(readFileSync(destination, 'utf8')).toBe(alias ? 'second' : 'one\r\n')
    expect(readFileSync(alternate, 'utf8')).toBe('second')
  })

  it('serializes new case aliases only when the volume maps them to one name', async () => {
    const first = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const alternate = join(primary, 'DESTINATION.TXT')
    const { fs, state } = enhanced({ hooks: { async beforePublish(path) {
      if (path === destination) {
        first.resolve()
        await resume.promise
      }
    } } })
    const pending = fs.writeText({ displayPath: destination, content: 'first' })
    await Promise.race([first.promise, pending.then(() => { throw new Error('write stopped before publication') })])
    const alias = existsSync(join(root, 'SOURCE.TXT'))
    const next = fs.writeText({ displayPath: alternate, content: 'second' })
    try {
      if (alias) {
        await fs.writeText({ displayPath: join(primary, 'independent'), content: 'independent' })
        expect(existsSync(alternate)).toBe(false)
      } else {
        expect(await next).toMatchObject({ ok: true })
      }
      expect(state.calls).toHaveLength(2)
    } finally {
      resume.resolve()
      await Promise.allSettled([pending, next])
    }
    expect(await pending).toMatchObject({ ok: true })
    expect(await next).toMatchObject({ ok: true })
    expect(readFileSync(alternate, 'utf8')).toBe('second')
    expect(readFileSync(destination, 'utf8')).toBe(alias ? 'second' : 'first')
  })

  it('keeps pre-publication waiters serialized with later requests for the stored spelling', async () => {
    const uppercase = join(primary, 'DESTINATION.TXT')
    const first = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let writes = 0
    const { fs, state } = enhanced({ hooks: { async beforePublish(path) {
      if (path !== uppercase && path !== destination) return
      if (++writes === 1) {
        first.resolve()
        await release.promise
      } else if (writes === 2) {
        second.resolve()
        await finish.promise
      }
    } } })
    const creating = fs.writeText({ displayPath: uppercase, content: 'created' })
    await Promise.race([first.promise, creating.then(() => { throw new Error('expected first publication') })])
    const updating = fs.writeText({ displayPath: destination, content: 'second' })
    try {
      await fs.writeText({ displayPath: join(primary, 'independent'), content: 'independent' })
      release.resolve()
      expect(await creating).toMatchObject({ ok: true })
      await Promise.race([second.promise, updating.then(() => { throw new Error('expected second publication') })])
      const alias = existsSync(destination)
      const third = await fs.writeText({ displayPath: uppercase, content: 'third' }, { timeoutMs: alias ? 100 : 30000 })
      expect(third).toMatchObject(alias ? { error: { code: 'timeout' } } : { ok: true })
      expect(state.calls).toHaveLength(alias ? 3 : 4)
    } finally {
      release.resolve()
      finish.resolve()
      await Promise.allSettled([creating, updating])
    }
    expect(await updating).toMatchObject({ ok: true })
    expect(readFileSync(destination, 'utf8')).toBe('second')
  })

  it.each(['lost-reply', 'absent-source', 'conflict'])('preserves exclusive publication facts for %s', async fault => {
    const { fs, state } = enhanced({ hooks: { async linkFile(tempPath, path) {
      if (fault === 'conflict') writeFileSync(path, 'independent')
      await link(tempPath, path)
      if (fault === 'lost-reply') throw Object.assign(new Error('reply lost'), { code: 'EIO' })
      await unlink(source)
    } } })
    const result = await fs.moveFile({ source, destination, options: { expectedDestination: exclusive() } })
    if (fault === 'absent-source') {
      expect(result).toMatchObject({ ok: true, value: {
        status: 'unknown', sourceDeleted: false, sourceFailure: { code: 'FS_NOT_FOUND' },
      } })
    } else {
      expect(result).toMatchObject({ ok: false, error: {
        code: fault === 'conflict' ? 'FS_NOT_OBSERVED' : 'outcome-unknown',
      } })
    }
    expect(state.calls).toHaveLength(1)
    expect(existsSync(source)).toBe(fault !== 'absent-source')
    expect(readFileSync(destination, 'utf8')).toBe(fault === 'conflict' ? 'independent' : 'one\r\n')
    expect(readdirSync(primary)).toEqual(['destination.txt'])
  })

  it.each(['patch', 'move-source', 'move-destination'])('keeps the original version guard through %s calculation', async variant => {
    writeFileSync(destination, 'previous')
    const changed = variant === 'move-destination' ? destination : source
    const { fs, state } = enhanced({ applyHunks(text, edits) {
      writeFileSync(changed, 'independent save')
      return applyHunks(text, edits)
    } })
    const observed = await fs.observeVersion(destination)
    if (!observed) throw new Error('destination must exist')
    const result = variant === 'patch' ? await fs.patchText({ displayPath: source, hunks })
      : await fs.moveFile({ source, destination, options: {
        hunks, expectedDestination: {
          unit: 'path', anchor: asHash(destination),
          guard: { kind: 'replaceIfVersion', versionDigest: observed.version as Hash },
        },
      } })
    expect(result).toMatchObject({ ok: false, error: { code: 'FS_STALE_VERSION' } })
    expect(state.calls).toHaveLength(1)
    expect(readFileSync(source, 'utf8')).toBe(changed === source ? 'independent save' : 'one\r\n')
    expect(readFileSync(destination, 'utf8')).toBe(changed === destination ? 'independent save' : 'previous')
  })

  it('uses the native 4096-character newline sample for mixed-ending patch input', async () => {
    const prefix = 'one\r\n' + 'x'.repeat(4096)
    writeFileSync(source, prefix + '\nthree\nfour\n')
    const { fs } = enhanced()
    const edits = [{ lineNumber: 1, oldLines: ['one'], newLines: ['two'], isEndOfFile: false }]
    expect(await fs.patchText({ displayPath: source, hunks: edits })).toMatchObject({ ok: true })
    expect(readFileSync(source, 'utf8')).toBe(prefix.replace('one', 'two') + '\r\nthree\r\nfour\r\n')
  })

  it('preserves the original byte payload across a wait even with shared storage', async () => {
    const { fs } = enhanced()
    const data = new Uint8Array(new SharedArrayBuffer(65537))
    data.fill(1)
    const pending = fs.writeBytes({ displayPath: destination, data })
    data.fill(2)
    expect(await pending).toMatchObject({ ok: true })
    expect(readFileSync(destination).equals(Buffer.alloc(data.length, 1))).toBe(true)
  })

  it('allows ordinary same-path replacement after the native store check', async () => {
    const { fs } = enhanced({ hooks: { beforePublish(path) {
      renameSync(path, join(root, 'prior'))
      writeFileSync(path, 'concurrent leaf')
    } } })
    expect(await fs.patchText({ displayPath: source, hunks })).toMatchObject({ ok: true, value: { after: 'two\n' } })
    expect(readFileSync(source, 'utf8')).toBe('two\r\n')
  })

  it('stops the patch after destination publication when source removal fails', async () => {
    const { fs, state } = enhanced({ hooks: {
      async removeFile() { throw Object.assign(new Error('not removed'), { code: 'EACCES' }) },
    } })
    const result = await fs.applyPatch([
      { kind: 'update', path: source, moveTo: destination, hunks },
      { kind: 'add', path: join(root, 'later'), content: 'unreachable' },
    ])
    expect(result).toMatchObject({ ok: true, value: {
      completed: [{ code: 'FS_PERMISSION_DENIED', outcome: { path: destination } }],
      skipped: [{ code: 'not-attempted' }], unknown: [], results: [
      { status: 'completed', code: 'FS_PERMISSION_DENIED', outcome: {
        status: 'source-kept', sourceDeleted: false, path: destination, sourceBefore: 'one\n', after: 'two\n',
      } },
      { status: 'skipped', code: 'not-attempted' },
    ] } })
    expect(state.calls).toHaveLength(1)
    expect(readFileSync(destination, 'utf8')).toBe('two\r\n')
    expect(readFileSync(source, 'utf8')).toBe('one\r\n')
    expect(readdirSync(root)).toEqual(['source.txt'])
  })

  it.each(['delete', 'move'])('preserves unknown %s results when removal loses its reply', async kind => {
    const { fs, state } = enhanced({ hooks: { async removeFile(path) {
      await unlink(path)
      throw Object.assign(new Error('lost reply'), { code: 'EIO' })
    } } })
    const result = await fs.applyPatch([
      kind === 'delete' ? { kind: 'delete', path: source } : { kind: 'update', path: source, moveTo: destination },
      { kind: 'add', path: source, content: 'unreachable' },
    ])
    expect(result).toMatchObject({ ok: true, value: { results: [
      { status: 'unknown' }, { status: 'skipped', code: 'not-attempted' },
    ] } })
    expect(state.calls).toHaveLength(1)
    expect(existsSync(source)).toBe(false)
    expect(existsSync(destination)).toBe(kind === 'move')
  })

  it('honours cancellation during the final delete path check', async () => {
    const controller = new AbortController()
    let removing = false
    const { fs } = enhanced({
      hooks: { inspectBeforeMutation() { removing = true } },
      async resolveCanonical(path) {
        if (removing) controller.abort()
        return path
      },
    })
    expect(await fs.deleteFile({ displayPath: source }, { signal: controller.signal }))
      .toMatchObject({ ok: false, error: { code: 'FS_ABORTED' } })
    expect(readFileSync(source, 'utf8')).toBe('one\r\n')
  })

  it('keeps the move endpoints and edit payload supplied before queuing', async () => {
    const { fs } = enhanced()
    const input = { source, destination, options: { hunks: structuredClone(hunks) } }
    const pending = fs.moveFile(input)
    input.destination = join(primary, 'different.txt')
    input.options.hunks[0]!.newLines[0] = 'different'
    expect(await pending).toMatchObject({ ok: true, value: { path: destination, status: 'complete', after: 'two\n' } })
    expect(readFileSync(destination, 'utf8')).toBe('two\r\n')
    expect(readdirSync(primary)).toEqual(['destination.txt'])
  })

  it('rejects missing endpoint rights before staging or deleting either file', async () => {
    const { enforcement, state, resolve } = context('enhanced')
    const second = join(root, 'destination.txt')
    const fs = createEnhancedFileSystem({
      enforcement,
      resolveInvocation: request => resolve([request.paths[state.calls.length]!.displayPath], request.tool),
    })
    for (let allowed = 0; allowed < 2; allowed++) {
      expect(await fs.moveFile({ source, destination: second })).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
      expect(state.calls[allowed]?.targets).toHaveLength(1)
      expect(readdirSync(root)).toEqual(['source.txt'])
      expect(readFileSync(source, 'utf8')).toBe('one\r\n')
    }
  })

  it('does not reduce object or absent bindings to ordinary unguarded writes', async () => {
    const { fs } = enhanced()
    for (const unit of ['object', 'absent'] as const) {
      const result = await fs.writeText({ displayPath: source, content: 'unexpected',
        intent: { unit, anchor: asHash(source), guard: { kind: 'unconditional' } } })
      expect(result).toMatchObject({ ok: false, error: {
        code: unit === 'object' ? 'native-contract-unsupported' : 'FS_IO_ERROR',
      } })
    }
    expect(readFileSync(source, 'utf8')).toBe('one\r\n')
    expect(readdirSync(root)).toEqual(['source.txt'])
  })

  it('preserves a changed staging directory after publication without retry or foreign cleanup', async () => {
    let residue = ''
    const { fs, state } = enhanced({ hooks: {
      async linkFile(tempPath, target) {
        await link(tempPath, target)
        residue = dirname(tempPath)
        renameSync(residue, join(primary, 'moved-stage'))
        mkdirSync(residue)
        writeFileSync(tempPath, 'unrelated')
      },
    } })
    const result = await fs.writeText({ displayPath: destination, content: 'published',
      intent: { unit: 'absent', anchor: asHash(destination), guard: { kind: 'createIfAbsent' } } })
    expect(result).toMatchObject({ ok: true, value: { residue: [residue] } })
    expect(readFileSync(destination, 'utf8')).toBe('published')
    expect(readFileSync(join(residue, readdirSync(residue)[0]!), 'utf8')).toBe('unrelated')
    expect(state.calls).toHaveLength(1)
  })

  it.each(['content', 'parent'])('rejects changed staging %s and retains unverified residue', async variant => {
    const parent = join(primary, 'nested')
    mkdirSync(parent)
    const path = join(parent, 'new.txt')
    const { fs, state } = enhanced({ hooks: { inspectTemp({ tempPath, stagingDir }) {
      if (variant === 'content') writeFileSync(tempPath, 'foreign')
      else {
        // Keep the open file and staging directory intact across the swap,
        // but park the file outside both directories while they are renamed.
        const parked = join(primary, 'parked')
        renameSync(tempPath, parked)
        renameSync(parent, join(primary, 'original-parent'))
        mkdirSync(parent)
        renameSync(join(primary, 'original-parent', basename(stagingDir)), stagingDir)
        renameSync(parked, tempPath)
      }
    } } })
    const result = await fs.writeText({ displayPath: path, content: 'trusted',
      intent: { unit: 'absent', anchor: asHash(path), guard: { kind: 'createIfAbsent' } } })
    expect(result).toMatchObject({ ok: false, error: { code: 'FS_STALE_VERSION', message: expect.stringContaining('residue') } })
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(parent)).toEqual([expect.stringMatching(/\.mrw-stage$/u)])
    expect(state.calls).toHaveLength(1)
  })
})

it('caps a Native budget at the earlier monotonic deadline and keeps the original version inside the provider', async () => {
  const { enforcement, resolve, state } = context('native')
  const session = {}
  let now = performance.now() + 60000
  let checks = 0
  const delegated = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const provider = {
    async deleteFile(_target: unknown, expected: { version: string }) {
      delegated.resolve()
      await resume.promise
      if (expected.version === 'current') await unlink(source)
      else throw Object.assign(new Error('stale version'), { code: 'FS_STALE_VERSION' })
    },
  }
  const plan = createNativePlanA({
    enforcement, capability: developmentNativeProfile(provider), operationTimeoutMs: 10, nowMonoMs: () => now,
    resolveLive: () => ok({ session, policy: { mode: 'workspace-write' as const, workspaceRoot: primary } }),
    resolveInvocation: input => resolve(input.targets, input.tool),
    verifyProvider: candidate => candidate === provider,
    verifyDispatch() {
      if (++checks === 2) now += 10
      return ok(true as const)
    },
  })
  const input = {
    method: 'deleteFile' as const, target: { displayPath: source, targetKey: source }, targetPath: source,
    expected: { version: 'stale' }, budget: { deadlineMonoMs: now + 30000, signal: new AbortController().signal },
  }
  expect(await plan.mutate(input)).toMatchObject({ error: { code: 'timeout' } })
  const hidden = Object.defineProperty({}, 'version', { value: 'stale' })
  expect(await plan.mutate({ ...input, expected: hidden })).toMatchObject({ error: { code: 'native-contract-unsupported' } })
  const pending = plan.mutate(input)
  await Promise.race([delegated.promise, pending.then(() => { throw new Error('provider was not reached') })])
  input.expected.version = 'current'
  resume.resolve()
  expect(await pending).toMatchObject({ error: { code: 'FS_STALE_VERSION' } })
  expect(state.calls).toHaveLength(2)
  expect(readFileSync(source, 'utf8')).toBe('one\r\n')
})

it('rechecks Native cancellation and the selected method after waiting for admission', async () => {
  const { enforcement, resolve, state } = context('native')
  const session = {}
  const controller = new AbortController()
  const provider = {
    async deleteFile() { await unlink(source) },
    async patchText() { writeFileSync(source, 'unexpected patch') },
  }
  let checks = 0
  const plan = createNativePlanA({
    enforcement, capability: developmentNativeProfile(provider),
    resolveLive: () => ok({ session, policy: { mode: 'workspace-write' as const, workspaceRoot: primary } }),
    resolveInvocation: input => resolve(input.targets, input.tool),
    verifyProvider: candidate => candidate === provider,
    verifyDispatch() {
      if (++checks === 2) controller.abort()
      return ok(true as const)
    },
  })
  const target = { displayPath: source, targetKey: source }
  expect(await plan.mutate({ method: 'deleteFile', target, targetPath: source, signal: controller.signal }))
    .toMatchObject({ ok: false, error: { code: 'cancelled' } })
  const request = { method: 'patchText' as const, target, targetPath: source, hunks, tool: 'apply_patch' }
  const pending = plan.mutate(request)
  Object.assign(request, { method: 'deleteFile' })
  expect(await pending).toMatchObject({ ok: false, error: { code: 'stale-authorization' } })
  expect(state.calls).toHaveLength(2)
  expect(readFileSync(source, 'utf8')).toBe('one\r\n')
})

it.runIf(readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') === '0.2.3-alpha.4')(
  'uses the mounted Native patch and delete guards once and rejects split moves without delegation',
  async () => {
    const ctx = new Context()
    const policy = { mode: 'workspace-write' as const, workspaceRoot: primary }
    const session = {}
    const { enforcement, resolve, state } = context('native')
    try {
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SandboxPolicyService, policy)
      await ctx.plugin(SandboxedFileSystem, { cwd: primary })
      const current = () => Reflect.get(ctx.fs, symbols.original) as typeof ctx.fs
      const provider = current()
      const target = await provider.resolve(source)
      const version = (await provider.stat(target))?.version
      if (!version) throw new Error('source must exist')
      const plan = createNativePlanA({
        enforcement, capability: developmentNativeProfile(provider),
        resolveLive: () => ok({ session, policy }),
        resolveInvocation: input => resolve(input.targets, input.tool),
        verifyProvider: candidate => candidate === current() && candidate instanceof SandboxedFileSystem,
        verifyDispatch: ({ request, tool }) => tool === 'apply_patch' && request.method !== 'moveFile' &&
          request.target === target && request.targetPath === source ? ok(true as const) : fail('stale-authorization', 'unexpected call'),
      })
      const common = { target, targetPath: source, tool: 'apply_patch' }
      const create = { ...common, method: 'writeText' as const, content: 'unexpected', expected: { kind: 'createIfAbsent' } }
      const pending = plan.mutate(create)
      Reflect.deleteProperty(create, 'expected')
      expect(await pending).toMatchObject({ error: { code: 'stale-authorization' } })
      const stale = { ...common, method: 'deleteFile' as const, expected: { version: 'stale' } }
      const deleting = plan.mutate(stale)
      stale.expected.version = version
      expect(await deleting).toMatchObject({ error: { code: 'stale-authorization' } })
      expect(readFileSync(source, 'utf8')).toBe('one\r\n')
      const patch = await plan.mutate<{ version: string }>({ ...common, method: 'patchText', hunks, expected: { version } })
      if (!patch.ok) throw new Error(patch.error.code)
      expect(readFileSync(source, 'utf8')).toBe('two\r\n')
      expect(await plan.mutate({ method: 'moveFile', source: target, sourcePath: source,
        destination: await provider.resolve(destination), destinationPath: destination }))
        .toMatchObject({ ok: false, error: { code: 'native-contract-unsupported' } })
      expect(await plan.mutate({ ...common, method: 'deleteFile', expected: { version } }))
        .toMatchObject({ ok: false, error: { code: 'FS_STALE_VERSION' } })
      expect(readFileSync(source, 'utf8')).toBe('two\r\n')
      const remove = { ...common, method: 'deleteFile' as const, expected: { version: patch.value.version } }
      state.revoked = true
      expect(await plan.mutate(remove)).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
      state.revoked = false
      await expect(provider.deleteFile(target, undefined, undefined, policy)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      expect(await plan.mutate(remove)).toMatchObject({ ok: true, value: { before: 'two\n' } })
      expect(readdirSync(root)).toEqual([])
      expect(state.calls.map(call => call.tool)).toEqual(Array(6).fill('apply_patch'))
    } finally {
      await ctx.fiber.dispose()
    }
  },
)
