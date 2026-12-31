/** Installed directory adapter. No provider, RPC or execution-frame installation. */
import { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFiles, WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import type { Budget, ManagementView, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createHash } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { wrapMethod } from '../method-wrapper.ts'
import { installedAuthority } from './installed-authority.ts'
import { watchRevision } from './managed-display.ts'
import { installedFileSource, readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

type List = (ref: OriginRef, root: 'primary' | { kind: 'additional'; rootId: string },
  components: readonly string[], budget: Budget) => Promise<Result<unknown>>
type Ports = { list: List; stat: List; read: List; readBytes(...args: [...Parameters<List>, number, number]): ReturnType<List> }
type Turn = (phase: 'before' | 'read' | 'deliver', primary: string, member: string | undefined, path: string,
  incarnation: string | undefined, components: readonly string[], stamp: ManagementView['version'], withheld: readonly string[]) => Promise<boolean>

// A fresh host-created origin, consumed synchronously by this exact call. No
// caller-supplied function is carried by the deployment Files surface.
const pending = new WeakMap<OriginRef, { directoryTurn: Turn; workspaceBinding: string }>()
export function directorySource<T extends object>(ref: OriginRef, source: Result<T>) {
  const operation = pending.get(ref)
  pending.delete(ref)
  return source.ok && operation ? { ...source, value: { ...source.value, ...operation } } : source
}

// Translate only known Node port denials after admission. A file that grew
// during a read is a changed object, not a preflight size rejection.
export function installedFileLimit(operation: 'list' | 'text' | 'window', error: { code: string; message: string }) {
  if (operation === 'list') {
    return error.code === 'resource-budget' && error.message === 'the directory contains more entries than the listing bound'
      ? 5000 : undefined
  }
  const exceeded = operation === 'text'
    ? error.code === 'file-too-large' && error.message === 'the file exceeds the byte ceiling'
    : error.code === 'resource-budget' && error.message === 'the byte range exceeds the adapter ceiling'
  return exceeded ? 64 * 1024 * 1024 : undefined
}

async function denied() {
  const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
  return new RemoteError('workspace-file/outside-workspace', 'Workspace path unavailable', { path: '' })
}
const budget = (signal: AbortSignal) => ({ signal, deadlineMonoMs: performance.now() + 10000 })
function under(root: string, target: string) {
  const part = relative(root, target)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

function fingerprint(info: BigIntStats, version = false) {
  return [info.dev, info.ino, info.birthtimeNs, ...(version ? [info.size, info.mtimeNs, info.ctimeNs] : [])]
}

async function identity(path: string) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || !info.ino || await realpath(path) !== path) throw await denied()
  return fingerprint(info)
}

async function select(ctx: Context, list: List, wire: WorkspaceFileScope, path: string, signal: AbortSignal, file = false, watch = false) {
  const ref = rootOriginOf(ctx, wire.sessionId)
  if (!ref.ok || !path || path.includes('\0') || path.split(/[\\/]/u).includes('..')) throw await denied()
  const live = resolveRootLiveSession(ctx, ref.value)
  const host = installedAuthority(ctx)?.management?.host
  if (!host || !live.ok || wire.workspaceRoot !== live.value.sessionCwd) throw await denied()
  const view = await readInstalledRoots(ctx, ref.value, budget(signal), 'management')
  if (!view.ok || signal.aborted) throw await denied()
  const source = installedFileSource(ctx, ref.value)
  if (!source.ok) throw await denied()
  const primary = live.value.sessionCwd
  const target = resolve(primary, path)
  const row = view.value.rows.filter(r => under(r.path, target)).sort((a, b) => b.path.length - a.path.length)[0]
  const root = row?.path ?? primary
  if (!under(root, target) || (row && row.member.state !== 'available')) throw await denied()
  const parts = relative(root, target).split(sep).filter(Boolean)
  const selected = row ? { kind: 'additional' as const, rootId: row.member.id } : 'primary'
  const request = { ...wire, workspaceRoot: root }
  let bound: bigint[][] | undefined
  // Keep the original policy, connection and Session across all watch frames.
  const current = () => !signal.aborted && source.value.current() && recheckLiveSession(ctx, live.value).ok
  // Do not let long-lived upstream callbacks inherit a dispatch or tool slot.
  const outsideSlot = AsyncLocalStorage.snapshot()
  let canonical: string | undefined
  let regular = false
  async function check(withheld: readonly string[]) {
    // The existing gate already checked the selected spelling and its
    // canonical destination. Pin both, including a directory alias itself.
    const physical = await realpath(target)
    if (!under(root, physical) || withheld.some(path => under(path, target) || under(path, physical)) ||
      (canonical !== undefined && canonical !== physical)) throw await denied()
    const next = [await identity(root)]
    if (target !== root) {
      const info = await lstat(physical, { bigint: true })
      regular = info.isFile()
      if ((!regular && !info.isDirectory()) || !info.ino) throw await denied()
      if (physical !== target) {
        if (file || regular) throw await denied()
        const link = await lstat(target, { bigint: true })
        next.push(fingerprint(link))
      }
      // Watch identity survives ordinary in-place writes. A one-shot read
      // still pins the entire version across preflight, read and delivery.
      next.push(fingerprint(info, file))
    }
    canonical ??= physical
    bound ??= next
    if (!current() || !isDeepStrictEqual(bound, next) || await realpath(target) !== physical) throw await denied()
  }
  // A synchronous veto only, never a new grant. The original stat admissions
  // pin two objects (root, regular file) and reject aliases for file reads.
  function fileCurrent() {
    try {
      if (!file || !bound || canonical !== target || !current() ||
        realpathSync.native(root) !== root || realpathSync.native(target) !== target) return false
      const parent = lstatSync(root, { bigint: true })
      const entry = lstatSync(target, { bigint: true })
      return parent.isDirectory() && entry.isFile() &&
        isDeepStrictEqual(bound, [fingerprint(parent), fingerprint(entry, true)])
    } catch { return false }
  }
  async function admitted<T>(read: () => Promise<T>, method = list, binding: unknown = null,
    receive?: (value: unknown) => Promise<void>, payload?: 'text' | 'window'): Promise<T> {
    if (!host || !current() || !ref.ok || !view.ok || pending.has(ref.value)) throw await denied()
    let turns = 0
    let checkedRead = false
    let answer: { value: T } | { error: unknown } | undefined
    const workspaceBinding = createHash('sha256').update(JSON.stringify([
      binding, watch, primary, selected, row?.incarnation, parts, bound?.map(entry => entry.map(String)),
    ])).digest('hex')
    const directoryTurn: Turn = async (phase, origin, id, base, incarnation, components, stamp, withheld) => {
      if ((phase === 'before' ? turns !== 0 || !bound : phase !== (turns === 0 ? 'read' : 'deliver')) || origin !== primary || base !== root ||
        id !== row?.member.id || incarnation !== row?.incarnation || !isDeepStrictEqual(parts, components) ||
        !isDeepStrictEqual(stamp, view.value.version)) return false
      await check(withheld)
      if (phase === 'before') {
        checkedRead = regular
        return checkedRead
      }
      if (++turns === 1) {
        // A directory can only complete the two metadata turns. Do not run
        // the requested operation or issue a content call for it.
        if (file && !regular) {
          const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
          answer = { error: new RemoteError('workspace-file/not-regular-file', 'Expected a file', { path: '', kind: 'directory' }) }
        } else {
          try { answer = { value: await outsideSlot(read) } } catch (error) { answer = { error } }
        }
        await check(withheld)
      }
      return true
    }
    let valid = true
    const stop = payload && watchRevision(host, view.value, signal, () => { valid = false })
    pending.set(ref.value, { directoryTurn, workspaceBinding })
    try {
      const result = await method(ref.value, selected, parts, budget(signal))
      // Only the installed content call, after the exact pre-read check.
      // An unresolved realpath (including a dangling link) proves neither
      // containment nor absence. Never retry a failed read to classify it.
      if (!result.ok && payload && checkedRead && turns === 0) {
        const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
        if (!valid || !fileCurrent()) throw await denied()
        const { code } = result.error
        if (payload === 'text' && code === 'invalid-encoding') {
          throw new RemoteError('workspace-file/not-text', 'Invalid UTF-8', { path: '' })
        }
        const limit = installedFileLimit(payload, result.error)
        if (limit !== undefined) {
          throw new RemoteError('workspace-file/too-large', 'Read exceeds the adapter bound', { path: '', limit })
        }
      }
      if (!result.ok && current() && !file && turns === 0) {
        if (result.error.code === 'not-found') {
          const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
          throw new RemoteError('workspace-file/not-found', 'No entry at this path', { path })
        }
        const limit = method === list ? installedFileLimit('list', result.error) : undefined
        if (limit !== undefined) {
          const { RemoteError } = await import('@deepseek-ai/dsh-typert-protocol')
          throw new RemoteError('workspace-file/too-large', 'Directory exceeds the listing bound', { path, limit })
        }
      }
      if (!result.ok || !current() || turns !== 2 || !answer) throw await denied()
      if ('error' in answer) throw answer.error
      await receive?.(result.value)
      return answer.value
    } finally { pending.delete(ref.value); stop?.() }
  }
  return { host, revision: view.value, request, root, target, current, admitted, fileCurrent,
    physical: () => canonical, regular: () => regular, nested: parts.length > 0, object: () => bound?.map(entry => entry.map(String)) }
}

type Route = Awaited<ReturnType<typeof select>>
type Target = Parameters<LocalFileSystem['stat']>[0]

type Content = { text?: string; bytes?: Uint8Array; window?: { offset: number; length: number } }
async function receiver(service: WorkspaceFiles, route: Route, signal: AbortSignal, content?: Content) {
  const { LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
  const { prototype: local } = LocalFileSystem
  const { WorkspaceFiles: Backend } = await import('@deepseek-ai/dsh-api-workspace-files')
  if (!(service instanceof Backend)) throw await denied()
  const isolated = new Context()
  // Newer fs-local releases delegate instance methods to the `files`
  // operations object built by the service constructor; a bare prototype
  // receiver owns none, so the guarded reader borrows an inner service's.
  // That service registers `fs` on the context it is constructed with, so it
  // lives on a peer root that `dispose` tears down together with `isolated`.
  const peer = new Context()
  const dispose = async () => {
    try { await isolated.fiber.dispose() } finally { await peer.fiber.dispose() }
  }
  let initial = true
  async function exact(target: Target) {
    if (signal.aborted || String(target.targetKey) !== route.physical()) throw await denied()
  }
  try {
    const inner = new LocalFileSystem(peer, LocalFileSystem.Config({ cwd: route.root }))
    const reader = {
      config: { cwd: route.root },
      files: Reflect.get(inner, 'files') as object | undefined,
      processPath: local.processPath,
      contains: local.contains,
      fileUrl: local.fileUrl,
      async resolve(path: string, options: Parameters<LocalFileSystem['resolve']>[1]) {
        if (!initial || (path !== route.root && path !== route.target)) throw await denied()
        const result = await local.resolve.call(this as unknown as LocalFileSystem, path, options)
        if (String(result.targetKey) !== (path === route.root ? route.root : route.physical())) throw await denied()
        return result
      },
      async lstat(...args: Parameters<LocalFileSystem['lstat']>) {
        if (!initial || args[0] !== route.target) throw await denied()
        return local.lstat.call(this as unknown as LocalFileSystem, ...args)
      },
      // Use only bytes delivered by the strict installed port. No second file open.
      async *streamText(target: Target) {
        await exact(target)
        if (content?.text === undefined) throw await denied()
        const text = content.text
        if (Buffer.from(text.slice(0, 8192)).subarray(0, 8192).includes(0)) {
          throw new (await import('@deepseek-ai/dsh-typert-protocol')).RemoteError('workspace-file/not-text', 'Binary content', { path: route.target })
        }
        yield text.replace(/^\uFEFF/u, '')
      },
      async readByteRange(target: Target, range: { offset: number; length: number }) {
        await exact(target)
        if (!content?.bytes || !isDeepStrictEqual(range, content.window)) throw await denied()
        return content.bytes
      },
      async readBytes(target: Target, _signal: AbortSignal, limit: number) {
        await exact(target)
        if (!content?.bytes || content.window || content.bytes.length > limit) throw await denied()
        return content.bytes
      },
      async listDir(target: Target, cancel: AbortSignal) {
        await exact(target)
        if (!initial || route.regular()) throw await denied()
        return local.listDir.call(this as unknown as LocalFileSystem, target, cancel)
      },
      async stat(target: Target, cancel: AbortSignal) {
        await exact(target)
        const read = () => local.stat.call(this as unknown as LocalFileSystem, target, cancel)
        return initial ? read() : route.admitted(read)
      },
      async watch(...args: Parameters<LocalFileSystem['watch']>) {
        await exact(args[0])
        if (!initial) throw await denied()
        return local.watch.call(this as unknown as LocalFileSystem, ...args)
      },
      }
    isolated.provide('fs', reader as unknown as LocalFileSystem)
    const backend = new Backend(isolated, Reflect.get(service, 'config') as ConstructorParameters<typeof Backend>[1])
    return { backend, isolated, dispose, live() { initial = false } }
  } catch (error) {
    await dispose()
    throw error
  }
}

type Page = Parameters<WorkspaceFiles['read']>[2]
type Options = Parameters<WorkspaceFiles['readBytes']>[2]
type Methods = Pick<WorkspaceFiles, 'stat' | 'read' | 'readBytes'>
type Upstream = {
  resolvePage(range: Page): { offset: number; limit: number }
  resolveWindow(range: NonNullable<Options['range']>, path: string): { offset: number; length: number }
  relativePath(scope: WorkspaceFileScope, base: string, path: string, signal: AbortSignal): Promise<string>
  config: { maxFileBytes: number }
}

function previews(ctx: Context, service: WorkspaceFiles, ports: Ports, lifetime: AbortSignal,
  wrap: typeof wrapMethod) {
  const selectFile = (wire: WorkspaceFileScope, path: string, signal: AbortSignal) =>
    select(ctx, ports.stat, wire, path, signal, true)
  // Obtain metadata through the exact upstream service under the first stat.
  // The same route retains the Session, policy, stamp and object across calls.
  async function project<T>(route: Route, signal: AbortSignal, binding: unknown,
    invoke: (backend: WorkspaceFiles) => Promise<T>, content?: Content) {
    const { backend, dispose } = await receiver(service, route, signal, content)
    try {
      return await route.admitted(() => invoke(backend), ports.stat, binding)
    } finally { await dispose() }
  }
  function capture<K extends keyof Methods>(key: K, original: Methods[K]) {
    return (backend: WorkspaceFiles) => {
      if (original !== Object.getPrototypeOf(backend)[key]) throw new Error('invalid-composition')
      return backend as unknown as Upstream
    }
  }
  wrap(service, 'stat', original => async (wire, path, cancel) => {
    if (lifetime.aborted) throw await denied()
    const signal = AbortSignal.any([lifetime, cancel])
    const route = await selectFile(wire, path, signal)
    return project(route, signal, ['stat'], backend => {
      capture('stat', original)(backend)
      return original.call(backend, route.request, route.target, signal)
    })
  })
  wrap(service, 'read', original => async (wire, path, input, cancel) => {
    if (lifetime.aborted) throw await denied()
    const signal = AbortSignal.any([lifetime, cancel])
    const range = structuredClone(input)
    const route = await selectFile(wire, path, signal)
    const page = await project(route, signal, ['page', range], async backend =>
      capture('read', original)(backend).resolvePage(range))
    const binding = ['read', page]
    const content: Content = {}
    await route.admitted(async () => true, ports.read, binding, async value => {
      if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string') throw await denied()
      content.text = value.text
    }, 'text')
    return project(route, signal, binding, backend =>
      original.call(backend, route.request, route.target, range, signal), content)
  })
  wrap(service, 'readBytes', original => async (wire, path, input, cancel) => {
    if (lifetime.aborted) throw await denied()
    const signal = AbortSignal.any([lifetime, cancel])
    const { baseFile, range } = structuredClone(input)
    const base = baseFile === undefined ? undefined : await selectFile(wire, baseFile, signal)
    // Use the upstream resolver with only the admitted base. Never treat its
    // answer as a grant. The resolved file must obtain its own exact rights.
    const target = !base ? path : await project(base, signal, ['relative', path, range], backend =>
      capture('readBytes', original)(backend).relativePath(base.request, base.target, path, signal))
    const route = await selectFile(wire, target, signal)
    if (base && (!base.current() || base.root !== route.root || !isDeepStrictEqual(base.revision, route.revision))) throw await denied()
    const relation = base ? [base.target, base.object(), path] : null
    const span = await project(route, signal, ['window', relation, range], async backend => {
      const actual = capture('readBytes', original)(backend)
      if (range !== undefined) return actual.resolveWindow(range, path)
      const info = await backend.stat(route.request, route.target, signal)
      if (info.bytes === undefined || !Number.isSafeInteger(info.bytes)) throw await denied()
      const limit = actual.config.maxFileBytes
      if (info.bytes > limit) throw new (await import('@deepseek-ai/dsh-typert-protocol')).RemoteError('workspace-file/too-large', 'File exceeds cap', { path, limit })
      return { offset: 0, length: info.bytes }
    })
    const binding = ['readBytes', relation, range === undefined ? 'full' : 'range', span]
    const content: Content = range === undefined ? {} : { window: span }
    const fetch: List = (...args) => ports.readBytes(...args, span.offset, span.length)
    const checkBase = async () => {
      if (base) await base.admitted(async () => true, ports.stat, [binding, route.target, route.object()])
    }
    await checkBase()
    await route.admitted(async () => true, fetch, binding, async value => {
      if (!value || typeof value !== 'object' || !('bytes' in value) || !(value.bytes instanceof Uint8Array) ||
        value.bytes.length > span.length || (range === undefined && value.bytes.length !== span.length)) throw await denied()
      content.bytes = value.bytes
    }, range && !base ? 'window' : undefined)
    await checkBase()
    const answer = await project(route, signal, binding, backend =>
      original.call(backend, route.request, route.target, range === undefined ? {} : { range }, signal), content)
    if (!base) return answer

    // The upstream lookup and receiver disposal both await. Re-admit both
    // original references after those awaits, then make the last veto without
    // yielding between checks. These checks are not an atomic filesystem snapshot.
    let valid = true
    const unwatch = watchRevision(base.host, base.revision, signal, () => { valid = false })
    try {
      await checkBase()
      if (!valid) throw await denied()
      await route.admitted(async () => true, ports.stat, ['related.delivery', binding])
      if (!base.fileCurrent() || !route.fileCurrent() || !valid) throw await denied()
      return answer
    } finally { unwatch() }
  })
}

export function installDirectory(ctx: Context, ports: Ports) {
  const { list } = ports
  const fiber = ctx.inject(['workspaceFiles'], scope => {
    const service = scope.get('workspaceFiles') as WorkspaceFiles
    const lifetime = new AbortController()
    const undo: Array<() => void> = []
    const wrap: typeof wrapMethod = (target, key, wrapper) => {
      try {
        const restore = wrapMethod(target, key, wrapper)
        undo.push(restore)
        return restore
      } catch (error) {
        lifetime.abort()
        for (const restore of undo.reverse()) restore()
        throw error
      }
    }
    previews(ctx, service, ports, lifetime.signal, wrap)
    const running = new Set<Promise<void>>()
    let failed = false
    wrap(service, 'list', original => async (wire, path, cancel) => {
      if (lifetime.signal.aborted) throw await denied()
      const signal = AbortSignal.any([lifetime.signal, cancel])
      const route = await select(ctx, list, wire, path, signal)
      if (route.nested) {
        // A failed list never starts another route. Obtain the entry kind
        // first so the upstream service can issue its own not-directory.
        await route.admitted(async () => true, ports.stat, 'list.inspect')
      }
      const { backend, dispose } = await receiver(service, route, signal)
      try {
        if (original !== Object.getPrototypeOf(backend).list) throw await denied()
        return await route.admitted(() => original.call(backend, route.request, route.target, signal), route.regular() ? ports.stat : list)
      } finally { await dispose() }
    })
    wrap(service, 'changes', original => async function* (wire, path, cancel) {
      if (lifetime.signal.aborted) throw await denied()
      const end = new AbortController()
      const signal = AbortSignal.any([lifetime.signal, cancel, end.signal])
      const selected = await select(ctx, list, wire, path, signal, false, true)
      if (selected.nested) await selected.admitted(async () => true, ports.stat, 'changes.inspect')
      // The feed reads only metadata for a regular file. Every stat and
      // every publication uses the same selected origin, target and stamp.
      const route = { ...selected, admitted: <T>(body: () => Promise<T>) =>
        selected.admitted(body, selected.regular() ? ports.stat : list, 'changes') }
      const { backend, isolated, dispose, live } = await receiver(service, route, signal)
      const invalidate = watchRevision(route.host, route.revision, signal, () => end.abort())
      const unobserve = scope.on('fs/observed', (target, observation, actor) => {
        if (!signal.aborted && target.targetKey === route.physical()) isolated.emit('fs/observed', target, observation, actor)
      })
      const release = () => {
        clearInterval(timer)
        invalidate()
        unobserve()
        const done = dispose()
        running.add(done)
        void done.catch(() => { failed = true }).finally(() => running.delete(done))
      }
      // Idle watches receive no frame on a policy or identity change.
      let checking = false
      const timer = setInterval(() => {
        if (checking || signal.aborted) return
        checking = true
        void route.admitted(async () => true).catch(() => end.abort()).finally(() => { checking = false })
      }, 1000)
      signal.addEventListener('abort', release, { once: true })
      if (signal.aborted) { release(); return }
      try {
        if (original !== Object.getPrototypeOf(backend).changes) throw await denied()
        const feed = original.call(backend, route.request, route.target, signal)[Symbol.asyncIterator]()
        try {
          const ready = await route.admitted(() => feed.next())
          live()
          if (ready.done || !route.current()) return
          yield ready.value
          while (!signal.aborted) {
            const frame = await feed.next()
            if (frame.done || !route.current()) return
            yield await route.admitted(async () => frame.value)
          }
        } finally { end.abort(); await feed.return?.() }
      } finally { end.abort() }
    })
    scope.effect(() => async () => {
      lifetime.abort()
      for (const restore of undo.reverse()) restore()
      await Promise.all(running)
      if (failed) throw new Error('directory teardown failed')
    })
  })
  return async () => { await fiber.dispose() }
}
