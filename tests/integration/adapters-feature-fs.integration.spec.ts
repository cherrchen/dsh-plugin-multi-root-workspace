import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createNodeAtomicJsonStore,
  createNodeContextFsPort,
  createNodeLocalFilesPort,
  createNodeWorktreeSidecarStore,
  LOCAL_FS_ERROR_CODES,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) {
    try {
      chmodSync(join(directory, 'locked'), 0o700)
    } catch {
      // not every fixture creates the locked directory
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

function makeBase(): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-feature-fs-')))
  temporary.push(base)
  return base
}

describe('node local files port', () => {
  it('canonicalizes, stats and lists names preserving spaces, unicode and backslashes', async () => {
    const base = makeBase()
    const root = join(base, 'root')
    mkdirSync(root)
    const literalBackslash = process.platform !== 'win32'
    for (const name of literalBackslash ? ['space dir', 'unicode-测试目录', 'literal\\name'] : ['space dir', 'unicode-测试目录']) {
      mkdirSync(join(root, name))
    }
    writeFileSync(join(root, 'plain.txt'), 'hello')
    const link = join(root, 'link-to-plain')
    let symlinkAvailable = true
    try {
      symlinkSync(join(root, 'plain.txt'), link)
    } catch {
      symlinkAvailable = false
    }
    const port = createNodeLocalFilesPort()
    const canonical = await port.canonicalize(root)
    expect(canonical.ok).toBe(true)
    if (!canonical.ok) return
    expect(canonical.value).toBe(root)
    const statResult = await port.stat(join(root, 'plain.txt'))
    expect(statResult).toMatchObject({
      ok: true,
      value: {
        kind: 'file',
        size: 5,
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        canonical: join(root, 'plain.txt'),
      },
    })
    if (statResult.ok) {
      expect(statResult.value.dev).toMatch(/^[0-9]+$/u)
      expect(statResult.value.ino).toMatch(/^[0-9]+$/u)
    }
    const listed = await port.list(root)
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      const names = listed.value.map(entry => entry.name)
      expect(names).toEqual(expect.arrayContaining([...(literalBackslash ? ['literal\\name'] : []), 'space dir', 'unicode-测试目录', 'plain.txt']))
      expect(names).toEqual([...names].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)))
    }
    if (symlinkAvailable) {
      const lstatResult = await port.lstat(link)
      expect(lstatResult).toMatchObject({ ok: true, value: { isSymbolicLink: true, kind: 'other' } })
      const statLinked = await port.stat(link)
      expect(statLinked).toMatchObject({ ok: true, value: { isFile: true, kind: 'file', canonical: join(root, 'plain.txt') } })
    }
    const missing = await port.stat(join(root, 'missing'))
    expect(missing).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.notFound } })
  })

  it('decodes only file bytes and returns independent exact-sized byte buffers', async () => {
    const file = join(makeBase(), 'text.txt')
    const port = createNodeLocalFilesPort()
    for (const content of ['', '\uFEFF界😀', 'a'.repeat(8192)]) {
      writeFileSync(file, content)
      const size = Buffer.byteLength(content)
      const limit = Math.max(1, size)
      expect(await port.readText(file, limit)).toMatchObject({ ok: true, value: { content, size } })
      const direct = await port.read(file, limit)
      const bytes = await port.readBytes(file, limit)
      expect(direct.ok && bytes.ok).toBe(true)
      if (direct.ok && bytes.ok) {
        expect(direct.value.buffer.byteLength).toBe(size)
        expect(direct.value.buffer).not.toBe(bytes.value.buffer)
        expect(direct.value).toEqual(bytes.value)
        direct.value.fill(0)
        expect(bytes.value.buffer.byteLength).toBe(size)
        expect(Buffer.from(bytes.value).toString('utf8')).toBe(content)
      }
    }
    expect(await port.readText(file, 8191)).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.fileTooLarge } })
    expect(await port.readText(file, 8192, AbortSignal.abort())).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.cancelled } })
  })

  it('discards text when cancelled after the first file read', async () => {
    const file = join(makeBase(), 'cancel.txt')
    writeFileSync(file, 'ready')
    const port = createNodeLocalFilesPort()
    const controller = new AbortController()
    const probe = await open(file, 'r')
    const prototype: typeof probe = Object.getPrototypeOf(probe)
    await probe.close()
    const read = vi.spyOn(prototype, 'read')
    try {
      const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!
      Object.defineProperty(controller.signal, 'aborted', {
        get() {
          if (read.mock.calls.length) controller.abort()
          return aborted.call(controller.signal)
        },
      })
      expect(await port.readText(file, 5, controller.signal)).toMatchObject({
        ok: false, error: { code: LOCAL_FS_ERROR_CODES.cancelled },
      })
      expect(read).toHaveBeenCalledOnce()
    } finally {
      read.mockRestore()
    }
    expect(await port.readText(file, 5)).toMatchObject({ ok: true, value: { content: 'ready' } })
  })

  it('reads bounded bytes and strict UTF-8 text, rejecting over-cap files, directories and invalid encodings', async () => {
    const base = makeBase()
    const file = join(base, 'data.txt')
    writeFileSync(file, 'héllo')
    const binary = join(base, 'bad.bin')
    writeFileSync(binary, Buffer.from([0xff, 0xfe, 0xff]))
    const port = createNodeLocalFilesPort()
    const bytes = await port.read(file, 16)
    expect(bytes.ok).toBe(true)
    if (bytes.ok) expect(Buffer.from(bytes.value).toString('utf8')).toBe('héllo')
    const aliased = await port.readBytes(file, 16)
    expect(aliased).toEqual(bytes)
    const over = await port.read(file, 2)
    expect(over).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.fileTooLarge } })
    const dirRead = await port.read(base, 1024)
    expect(dirRead).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.notAFile } })
    const text = await port.readText(file, 16)
    expect(text).toEqual({
      ok: true,
      value: { content: 'héllo', size: 6, canonical: file, isFile: true },
    })
    const invalid = await port.readText(binary, 16)
    expect(invalid).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidEncoding } })
    const link = join(base, 'link.txt')
    try {
      symlinkSync(file, link)
      const noFollow = createNodeLocalFilesPort({ followSymlinks: false })
      expect(await noFollow.read(link, 64)).toMatchObject({ ok: false })
      expect(await port.read(link, 64)).toMatchObject({ ok: true })
    } catch {
      // symlink creation unsupported on this host
    }
  })

  it('binds a no-follow object read to the admitted canonical file', async () => {
    const base = makeBase()
    const canonicalBase = realpathSync(base)
    const real = join(canonicalBase, 'real')
    mkdirSync(real)
    const file = join(real, 'bound.txt')
    writeFileSync(file, 'bound content\n')
    const canonical = realpathSync(file)
    const noFollow = createNodeLocalFilesPort({ followSymlinks: false })
    const direct = await noFollow.read({
      path: canonical,
      rootPath: real,
      requestedPath: canonical,
      relative: ['bound.txt'],
    })
    expect(direct).toMatchObject({ ok: true, value: { text: 'bound content\n' } })
    const realRequest = { path: real, rootPath: real, requestedPath: real, relative: [] as string[] }
    expect(await noFollow.list(realRequest)).toMatchObject({
      ok: true,
      value: { entries: [{ name: 'bound.txt', type: 'file' }] },
    })
    expect(await noFollow.stat({ ...realRequest })).toMatchObject({ ok: true, value: { kind: 'directory' } })
    const ordinary = createNodeLocalFilesPort()
    symlinkSync(real, join(canonicalBase, 'linked'), 'junction')
    mkdirSync(join(real, 'sub'))
    const linked = join(canonicalBase, 'linked', 'bound.txt')
    const request = { path: linked, rootPath: join(canonicalBase, 'linked'), requestedPath: linked, relative: ['bound.txt'] }
    expect(await noFollow.read(request)).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect(await ordinary.read(request)).toMatchObject({ ok: true, value: { text: 'bound content\n' } })
    const linkedDir = join(canonicalBase, 'linked')
    const dirRequest = { path: linkedDir, rootPath: linkedDir, requestedPath: linkedDir, relative: [] as string[] }
    const sub = join(canonicalBase, 'linked', 'sub')
    const nested = { path: sub, rootPath: real, requestedPath: sub, relative: ['sub'] }
    expect.soft(await noFollow.list(nested)).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect.soft(await noFollow.stat(request)).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect.soft(await noFollow.search({ rootPath: sub, query: 'bound' })).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect(await noFollow.list(dirRequest)).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect(await noFollow.stat({ ...dirRequest })).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect(await noFollow.readBytes({ ...request, offset: 1, length: 3 })).toMatchObject({
      ok: false,
      error: { code: LOCAL_FS_ERROR_CODES.invalidPath },
    })
    expect(await ordinary.list(dirRequest)).toMatchObject({
      ok: true,
      value: { entries: [{ name: 'bound.txt', type: 'file' }, { name: 'sub', type: 'directory' }] },
    })
    expect(await ordinary.stat(request)).toMatchObject({ ok: true, value: { kind: 'file' } })
    const ranged = await ordinary.readBytes({ ...request, offset: 1, length: 3 })
    expect(ranged.ok).toBe(true)
    if (ranged.ok) expect(Buffer.from(ranged.value.bytes).toString('utf8')).toBe('oun')
    expect(await noFollow.search({ rootPath: real, query: 'bound' })).toMatchObject({
      ok: true,
      value: { matches: [{ path: 'bound.txt', type: 'file' }], truncated: false, incomplete: false },
    })
    expect(await ordinary.search({ rootPath: linkedDir, query: 'bound' })).toMatchObject({
      ok: true,
      value: { matches: [{ path: 'bound.txt', type: 'file' }] },
    })
  })

  it('searches with independent truncated/incomplete flags, root-only ignore files and symlink skipping', async () => {
    const base = makeBase()
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    mkdirSync(root)
    mkdirSync(outside)
    writeFileSync(join(base, '.gitignore'), 'outside-ignored.txt\n')
    writeFileSync(join(root, '.gitignore'), 'ignored.txt\nignored-dir/\n')
    writeFileSync(join(root, 'ignored.txt'), 'x')
    writeFileSync(join(root, 'outside-ignored.txt'), 'x')
    mkdirSync(join(root, 'ignored-dir'))
    writeFileSync(join(root, 'ignored-dir', 'ignored-child.txt'), 'x')
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'nested', '.gitignore'), 'skip-me.txt\n')
    writeFileSync(join(root, 'nested', 'skip-me.txt'), 'x')
    writeFileSync(join(root, 'nested', 'match-me.txt'), 'x')
    mkdirSync(join(root, '.git', 'info'), { recursive: true })
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'excluded-by-git.txt\n')
    writeFileSync(join(root, 'excluded-by-git.txt'), 'x')
    writeFileSync(join(root, 'alpha.txt'), 'x')
    writeFileSync(join(root, 'beta.txt'), 'x')
    writeFileSync(join(root, '.hidden.txt'), 'x')
    writeFileSync(join(outside, 'alpha-outside.txt'), 'x')
    let symlinkAvailable = true
    try {
      symlinkSync(outside, join(root, 'linked-dir'))
      symlinkSync(join(outside, 'alpha-outside.txt'), join(root, 'alpha-link.txt'))
    } catch {
      symlinkAvailable = false
    }
    const port = createNodeLocalFilesPort()
    const full = await port.search({ root, query: 'match' })
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.value.matches).toEqual([{ path: 'nested/match-me.txt', type: 'file' }])
      expect(full.value.truncated).toBe(false)
      expect(full.value.incomplete).toBe(false)
    }
    const findAlpha = await port.search({ root, query: 'alpha' })
    expect(findAlpha.ok).toBe(true)
    if (findAlpha.ok) {
      expect(findAlpha.value.matches).toEqual([{ path: 'alpha.txt', type: 'file' }])
    }
    const hidden = await port.search({ root, query: 'hidden', includeHidden: true })
    expect(hidden).toMatchObject({ ok: true, value: { matches: [{ path: '.hidden.txt', type: 'file' }] } })
    const ignored = await port.search({ root, query: 'ignored' })
    expect(ignored.ok).toBe(true)
    if (ignored.ok) {
      // Root .gitignore ignored files remain hidden; the parent directory's
      // .gitignore must not be read, so outside-ignored.txt is still found.
      expect(ignored.value.matches).toEqual([{ path: 'outside-ignored.txt', type: 'file' }])
    }
    const outsideIgnored = await port.search({ root, query: 'outside-ignored' })
    expect(outsideIgnored).toMatchObject({ ok: true, value: { matches: [{ path: 'outside-ignored.txt', type: 'file' }] } })
    const excluded = await port.search({ root, query: 'excluded-by-git' })
    expect(excluded).toMatchObject({ ok: true, value: { matches: [] } })
    const excludedPaths = await port.search({ root, query: 'beta', excludedPaths: ['beta.txt'] })
    expect(excludedPaths).toMatchObject({ ok: true, value: { matches: [] } })
    if (symlinkAvailable) {
      const symlinkSearch = await port.search({ root, query: 'alpha-outside' })
      expect(symlinkSearch).toMatchObject({ ok: true, value: { matches: [] } })
    }
    const truncated = await port.search({ root, query: 'txt', maxMatches: 1, maxVisited: 1000 })
    expect(truncated.ok).toBe(true)
    if (truncated.ok) {
      expect(truncated.value.matches).toHaveLength(1)
      expect(truncated.value.truncated).toBe(true)
      expect(truncated.value.incomplete).toBe(false)
    }
    const incomplete = await port.search({ root, query: 'no-match', maxMatches: 100, maxVisited: 2 })
    expect(incomplete.ok).toBe(true)
    if (incomplete.ok) {
      expect(incomplete.value.incomplete).toBe(true)
      expect(incomplete.value.truncated).toBe(false)
    }
    const both = await port.search({ root, query: 'txt', maxMatches: 1, maxReadBytes: 0, maxVisited: 1000 })
    expect(both.ok).toBe(true)
    if (both.ok) {
      expect(both.value.truncated).toBe(true)
      expect(both.value.incomplete).toBe(true)
    }
  })

  it('watches changes with debounce and stops after the disposer', async () => {
    const base = makeBase()
    const frames: unknown[] = []
    const port = createNodeLocalFilesPort()
    const controller = new AbortController()
    const watched = await port.watch(base, frame => frames.push(frame), controller.signal)
    expect(watched.ok).toBe(true)
    if (!watched.ok) return
    try {
      // macOS FSEvents recursive watches arm asynchronously; let the kernel
      // watcher settle before producing the first change.
      await new Promise(resolve => setTimeout(resolve, 100))
      const firstChange = new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (frames.length > 0) {
            clearInterval(timer)
            resolve()
          }
        }, 20)
      })
      writeFileSync(join(base, 'first.txt'), 'one')
      await Promise.race([
        firstChange,
        new Promise((_, reject) => setTimeout(() => reject(new Error('watch frame timeout')), 5000)),
      ])
      expect(frames[0]).toMatchObject({ type: 'change' })
      watched.value()
      const countAfterDispose = frames.length
      writeFileSync(join(base, 'second.txt'), 'two')
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(frames.length).toBe(countAfterDispose)
    } finally {
      watched.value()
      controller.abort()
    }
  })

  it('writes protected JSON atomically with 0600/0700 modes and rejects symlink targets', async () => {
    const base = makeBase()
    const directory = join(base, 'store')
    const store = createNodeAtomicJsonStore<{ count: number }>({ directory, name: 'state.json' })
    expect(await store.read()).toEqual({ ok: true, value: null })
    expect(await store.write({ count: 1 })).toEqual({ ok: true, value: undefined })
    expect(await store.read()).toEqual({ ok: true, value: { count: 1 } })
    expect(await store.write({ count: 2 })).toEqual({ ok: true, value: undefined })
    expect(await store.read()).toEqual({ ok: true, value: { count: 2 } })
    expect(readdirSync(directory)).toEqual(['state.json'])
    if (process.platform !== 'win32') {
      expect(statSync(join(directory, 'state.json')).mode & 0o777).toBe(0o600)
      expect(statSync(directory).mode & 0o777).toBe(0o700)
    }
    expect(await store.remove()).toEqual({ ok: true, value: undefined })
    expect(await store.read()).toEqual({ ok: true, value: null })
    // A symlink at the protected file path is never followed or replaced.
    const outside = join(base, 'outside.json')
    writeFileSync(outside, '{"secret":true}')
    try {
      mkdirSync(directory, { recursive: true })
      symlinkSync(outside, join(directory, 'state.json'))
      expect(await store.read()).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.storePathUnsafe } })
      expect(await store.write({ count: 3 })).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.storePathUnsafe } })
      // Symlink parent directories are rejected before touching the target.
      const linkDir = join(base, 'link-dir')
      symlinkSync(base, linkDir)
      const linkedStore = createNodeAtomicJsonStore({ directory: linkDir, name: 'linked.json' })
      expect(await linkedStore.write({ bad: true })).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.storePathUnsafe } })
      expect(existsSync(join(base, 'linked.json'))).toBe(false)
    } catch {
      // symlink creation unsupported on this host
    }
    const sidecarDirectory = join(base, 'sidecar')
    const sidecar = createNodeWorktreeSidecarStore(sidecarDirectory)
    const key = 'workspace-primary'
    expect(await sidecar.read(key)).toEqual({ ok: true, value: null })
    expect(await sidecar.write(key, { path: '/tmp/wt' })).toEqual({ ok: true, value: undefined })
    expect(await sidecar.read(key)).toEqual({ ok: true, value: { path: '/tmp/wt' } })
    const expectedName = createHash('sha256').update(key).digest('hex') + '.json'
    expect(sidecar.fileFor(key)).toBe(join(sidecarDirectory, expectedName))
    expect(existsSync(join(sidecarDirectory, expectedName))).toBe(true)
    expect(await sidecar.remove(key)).toEqual({ ok: true, value: undefined })
    expect(await sidecar.read(key)).toEqual({ ok: true, value: null })
  })

  it('answers feature files and context port request shapes', async () => {
    const base = makeBase()
    const root = join(base, 'root')
    mkdirSync(join(root, 'dir'), { recursive: true })
    writeFileSync(join(root, 'dir', 'file.txt'), 'hello feature\n')
    const port = createNodeLocalFilesPort()
    const listed = await port.list({ path: root, rootPath: root, requestedPath: root, relative: [] })
    expect(listed.ok).toBe(true)
    if (listed.ok) {
      expect(listed.value.entries).toEqual([{ name: 'dir', type: 'directory' }])
      expect(listed.value.truncated).toBe(false)
    }
    const nestedList = await port.list({ path: join(root, 'dir'), rootPath: root, requestedPath: join(root, 'dir'), relative: ['dir'] })
    expect(nestedList).toEqual({ ok: true, value: { entries: [{ name: 'file.txt', type: 'file' }], truncated: false } })
    const stated = await port.stat({ path: root, rootPath: root, requestedPath: root, relative: [] })
    expect(stated).toMatchObject({ ok: true, value: { kind: 'directory', absolutePath: root } })
    const file = join(root, 'dir', 'file.txt')
    const text = await port.read({ path: file, rootPath: root, requestedPath: file, relative: ['dir', 'file.txt'] }, {
      signal: new AbortController().signal,
      deadlineMonoMs: performance.now() + 5000,
    })
    expect(text).toEqual({ ok: true, value: { text: 'hello feature\n', size: 14 } })
    const bytes = await port.readBytes({ path: file, rootPath: root, requestedPath: file, relative: ['dir', 'file.txt'], offset: 6, length: 7 })
    expect(bytes.ok).toBe(true)
    if (bytes.ok) expect(Buffer.from(bytes.value.bytes).toString('utf8')).toBe('feature')
    const searched = await port.search({ rootPath: root, requestedRootPath: root, query: 'file' })
    expect(searched).toEqual({ ok: true, value: { matches: [{ path: 'dir/file.txt', type: 'file' }], truncated: false, incomplete: false } })
    const dirSearch = await port.search({ rootPath: root, query: 'dir' })
    expect(dirSearch).toMatchObject({ ok: true, value: { matches: [{ path: 'dir', type: 'directory' }] } })
    const dirEntries = await port.readDir(root)
    expect(dirEntries).toMatchObject({ ok: true, value: expect.arrayContaining([{ name: 'dir', kind: 'directory' }]) })
    const head = await port.readHead(file, 5)
    expect(head).toEqual({ ok: true, value: 'hello' })
    const context = createNodeContextFsPort()
    expect(await context.stat(root)).toMatchObject({ ok: true, value: { kind: 'directory' } })
    expect(await context.readText(file, { maxBytes: 64 })).toEqual({ ok: true, value: 'hello feature\n' })
    expect(await context.readHead(file, 5)).toEqual({ ok: true, value: 'hello' })
    const frames: unknown[] = []
    const watch = await port.watch({ path: root, rootPath: root, requestedPath: root, relative: [] }, frame => frames.push(frame), {
      signal: new AbortController().signal,
      deadlineMonoMs: performance.now() + 5000,
    })
    expect(watch.ok).toBe(true)
    if (watch.ok) await watch.value()
  })

  it('supports exclusive writes and atomic replacement', async () => {
    const base = makeBase()
    const file = join(base, 'exclusive.bin')
    const first = await createNodeLocalFilesPort().writeNoReplace(file, new Uint8Array([1, 2, 3]))
    expect(first.ok).toBe(true)
    const second = await createNodeLocalFilesPort().writeNoReplace(file, new Uint8Array([4]))
    expect(second).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.alreadyExists } })
    const replaced = await createNodeLocalFilesPort().writeAtomic(file, new Uint8Array([9, 8]))
    expect(replaced.ok).toBe(true)
    const read = await createNodeLocalFilesPort().read(file, 10)
    expect(read.ok).toBe(true)
    if (read.ok) expect([...read.value]).toEqual([9, 8])
  })

  it('closes handles and removes partial paths when writes are cancelled', async () => {
    const base = makeBase()
    const port = createNodeLocalFilesPort()
    const bytes = new Uint8Array([1, 2, 3, 4])
    const signalAbortingOn = (abortOnCheck: number): AbortSignal => {
      let checks = 0
      return {
        get aborted() {
          checks += 1
          return checks >= abortOnCheck
        },
      } as unknown as AbortSignal
    }
    for (const abortOnCheck of [2, 3]) {
      const exclusive = join(base, `cancelled-exclusive-${abortOnCheck}.bin`)
      const exclusiveResult = await port.writeNoReplace(exclusive, bytes, { signal: signalAbortingOn(abortOnCheck) })
      expect(exclusiveResult).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.cancelled } })
      expect(existsSync(exclusive)).toBe(false)
      const atomic = join(base, `cancelled-atomic-${abortOnCheck}.bin`)
      const atomicResult = await port.writeAtomic(atomic, bytes, { signal: signalAbortingOn(abortOnCheck) })
      expect(atomicResult).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.cancelled } })
      expect(existsSync(atomic)).toBe(false)
    }
    expect(readdirSync(base)).toEqual([])
  })

  it('supervised Skills context reads only the admitted canonical spelling', async () => {
    const base = realpathSync(makeBase())
    const real = join(base, 'real')
    mkdirSync(join(real, 'sub'), { recursive: true })
    const skill = join(real, 'SKILL.md')
    const text = '---\nname: demo\n---\nSkill body\n'
    writeFileSync(skill, text)
    const alias = join(base, 'linked')
    symlinkSync(real, alias, 'junction')
    const strict = createNodeContextFsPort({ followSymlinks: false })
    expect(await strict.canonicalize(join(alias, 'SKILL.md'))).toEqual({ ok: true, value: realpathSync(skill) })
    expect(await strict.readHead(skill, 16)).toEqual({ ok: true, value: '---\nname: demo\n-' })
    expect(await strict.readText(skill)).toEqual({ ok: true, value: text })
    expect(await strict.stat(skill)).toMatchObject({ ok: true, value: { kind: 'file' } })
    expect(await strict.readDir(real)).toMatchObject({
      ok: true,
      value: expect.arrayContaining([{ name: 'SKILL.md', kind: 'file' }]),
    })
    const aliasSkill = join(alias, 'SKILL.md')
    expect.soft(await strict.readHead(aliasSkill, 16)).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    expect.soft(await strict.readText(aliasSkill)).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    expect.soft(await strict.stat(aliasSkill)).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    expect.soft(await strict.readDir(join(alias, 'sub'))).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    const ordinary = createNodeContextFsPort()
    expect(await ordinary.readText(aliasSkill)).toEqual({ ok: true, value: text })
  })
})
