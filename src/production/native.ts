/** Private supervised tool dispatch. Native verifies exact upstream instances.
 * Enhanced requires an idle context and mounts only the boot-bound pair. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual, types } from 'node:util'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { directorySource } from './managed-directory.ts'
import { createRequire } from 'node:module'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import * as dshFs from '@deepseek-ai/dsh-fs'
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Id, type Invocation, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { managedRemoteSource } from './managed-remote-source.ts'
import { mountManagedDispatch, supervisedFiles, supervisedWorktreeDiscovery, type DispatchExecution, type DispatchPort, type ManagedHost, type ManagedEnhancedOptions, type ManagedNativeOptions } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { activeOperationFrame, authorizeWritePath } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { FileIntent, PatchHunkLike, FileMutationRequest } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import type { LocalByteContent, LocalListing, LocalSearchResult, LocalStat, LocalTextContent } from '@dsh-plugin-multi-root-workspace/features/files'
import type { SkillInvocation, SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import { managedBash } from './managed-bash.ts'
import { MultiRootProviders, isMultiRootProvider } from '../providers.ts'
import { installedFileSource, readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf, takeInstalledOperation, type RootLiveSession } from './root-gate.ts'
import { activateInstalledAuthority, disposeInstalledAuthority, installedAuthority } from './installed-authority.ts'
import { disposeProductionRuntime, getProductionRuntime } from './runtime.ts'

// This host-internal service is not a plugin peer. Resolve its constructor and
// manifest from the DSH anchor, never inline a development copy in the Host.
type ToolClass = typeof import('@deepseek-ai/dsh-tools').default
const nativeTools = new WeakMap<Context, { Tools: ToolClass; guard: ToolClass['prototype']['guard'] }>()
const hostRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
const { SandboxedFileSystem } = hostRequire('@deepseek-ai/dsh-fs-sandbox') as typeof import('@deepseek-ai/dsh-fs-sandbox')
const installedVersion = (name: string) => {
  const manifest = hostRequire.resolve(name + '/package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  return pkg.name === name && typeof pkg.version === 'string' ? pkg.version as string : undefined
}
const originals = Object.freeze({
  write: SandboxedFileSystem.prototype.writeText,
  edit: SandboxedFileSystem.prototype.editText,
  patch: SandboxedFileSystem.prototype.patchText,
  delete: SandboxedFileSystem.prototype.deleteFile,
  move: SandboxedFileSystem.prototype.moveFile,
  resolve: SandboxedFileSystem.prototype.resolve,
  checkedTarget: Reflect.get(SandboxedFileSystem.prototype, 'checkedTarget'),
  confine: LocalSandboxProvider.prototype.confine,
})
const unwrap = (service: object) => Reflect.get(service, symbols.original) ?? service
const services = (ctx: Context) => ({ fs: unwrap(ctx.fs), sandbox: unwrap(ctx.sandbox), tools: unwrap(ctx.tools) })
function exact(ctx: Context, release: string, expectedWrite: unknown = originals.write, expectedEdit: unknown = originals.edit) {
  const loaded = nativeTools.get(ctx)
  if (!loaded) throw new Error('invalid-composition')
  const { Tools, guard } = loaded
  const live = services(ctx)
  if (ctx.get('multiRootRegistry') || ctx.get('multiRootProviders') || ctx.get('multiRootCompat')?.release !== release ||
    !ctx.get('multiRootScope') || !ctx.get('sessions') || !ctx.get('sandboxPolicy') ||
    !['0.2.2-rc.5', '0.2.3-alpha.4'].includes(release) ||
    hostRequire('@deepseek-ai/dsh-tools').default !== Tools ||
    hostRequire('@deepseek-ai/dsh-sandbox-local').LocalSandboxProvider !== LocalSandboxProvider ||
    Object.getPrototypeOf(live.fs) !== SandboxedFileSystem.prototype ||
    Object.getPrototypeOf(live.sandbox) !== LocalSandboxProvider.prototype ||
    Object.getPrototypeOf(live.tools) !== Tools.prototype ||
    live.tools.guard !== guard || Tools.prototype.guard !== guard || typeof live.tools.guard !== 'function' ||
    typeof originals.checkedTarget !== 'function' || live.fs.checkedTarget !== originals.checkedTarget ||
    Reflect.get(SandboxedFileSystem.prototype, 'checkedTarget') !== originals.checkedTarget ||
    live.fs.resolve !== originals.resolve || SandboxedFileSystem.prototype.resolve !== originals.resolve ||
    live.fs.editText !== expectedEdit || SandboxedFileSystem.prototype.editText !== originals.edit ||
    live.fs.writeText !== expectedWrite || SandboxedFileSystem.prototype.writeText !== originals.write ||
    live.sandbox.confine !== originals.confine || LocalSandboxProvider.prototype.confine !== originals.confine ||
    isMultiRootProvider(live.fs, 'fs') || isMultiRootProvider(live.sandbox, 'sandbox')) throw new Error('invalid-composition')
  return live
}

// Capture the existing directory prefix and the missing suffix at dispatch.
// Reject a newly substituted parent, a redirected root or a volume crossing
// before handing the original spelling to either provider.
function parentProof(root: string, path: string, existingParents = false): string | undefined {
  if (!isAbsolute(path) || resolve(path) !== path || path.includes('\0')) return
  const rel = relative(root, path)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return
  const parts = rel.split(sep)
  if (process.platform === 'win32' && (root.startsWith('\\\\') || parts.some(part =>
    /[:. ]$/u.test(part) || part.includes(':') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)))) return
  let current = root
  const parents: string[] = []
  let volume: bigint | undefined
  try {
    for (let i = 0; i <= parts.length; i++) {
      const info = lstatSync(current, { bigint: true, throwIfNoEntry: false })
      if (!info) {
        if (!i || (existingParents && i < parts.length)) return
        break
      }
      volume ??= info.dev
      if (info.dev !== volume || info.isSymbolicLink() || realpathSync.native(current) !== current) return
      if (i === parts.length) {
        if (!info.isFile() || info.nlink !== 1n) return
        break
      }
      if (!info.isDirectory() || !info.ino) return
      parents.push([info.dev, info.ino, info.birthtimeNs].join(':'))
      current = resolve(current, parts[i]!)
    }
    return sha256Hex(canonicalJson([root, rel, parents]))
  } catch { return undefined }
}

type LiteralEdit = Readonly<{ oldString: string; newString: string; replaceAll: boolean }>
type Patch = { kind: 'add'; path: string; content: string } | { kind: 'update'; path: string; hunks: PatchHunkLike[]; moveTo?: string } |
  { kind: 'delete'; path: string }

// Resolve both algorithms through the installed tool, including the copy used
// by the Enhanced provider. Never fall back to a development dependency.
function patchLibrary(release: string) {
  if (release !== '0.2.3-alpha.4') return
  try {
    if (installedVersion('@deepseek-ai/dsh-tool-fs') !== release) return
    const fromTool = createRequire(hostRequire.resolve('@deepseek-ai/dsh-tool-fs/package.json'))
    const pkg = fromTool('@deepseek-ai/dsh-fs-patch/package.json')
    if (pkg.name !== '@deepseek-ai/dsh-fs-patch' || pkg.version !== release) return
    const { parsePatch, applyHunks } = fromTool('@deepseek-ai/dsh-fs-patch')
    if (typeof parsePatch === 'function' && typeof applyHunks === 'function') return {
      parsePatch: parsePatch as (input: string) => Patch[],
      applyHunks: applyHunks as NonNullable<ManagedEnhancedOptions['applyHunks']>,
    }
  } catch { return }
}

function pathsOf(op: Patch) {
  return op.kind === 'update' && op.moveTo !== undefined ? [op.path, op.moveTo] : [op.path]
}

function patchPlan(args: Record<string, unknown>, library: ReturnType<typeof patchLibrary>) {
  if (typeof args.input !== 'string' || Object.keys(args).length !== 1 || !library) return
  try {
    const operations = library.parsePatch(args.input)
    const paths = operations.flatMap(pathsOf)
    if (!paths.length || !paths.every(path => isAbsolute(path) && resolve(path) === path) ||
      new Set(paths.map(path => path.normalize('NFC').toLowerCase())).size !== paths.length) return
    return operations
  } catch { return }
}

function methodOf(content: string | LiteralEdit | Patch) {
  if (typeof content === 'string') return 'writeText'
  if (!('kind' in content)) return 'editText'
  if (content.kind === 'delete') return 'deleteFile'
  if (content.kind === 'add') return 'writeText'
  return content.moveTo ? 'moveFile' : 'patchText'
}

function fileFailure(code: string) {
  if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED') return new dshFs.FsError(code, code)
  const codes: unknown = Reflect.get(dshFs, 'FS_ERROR_CODES')
  return new dshFs.FsError(code, Array.isArray(codes) && codes.includes(code) ? code as dshFs.FsErrorCode : 'FS_IO_ERROR')
}

function patchAllowed(host: ManagedHost, patch: Patch) {
  const facts = { ...writeFacts, 'targets.pinned': true }
  if (!host.canOffer('apply_patch', facts) || !host.canOffer('write.residue', facts)) return false
  if (patch.kind === 'delete') return host.canOffer('delete', facts)
  if (!writeEffectsAvailable(host) || !host.canOffer(patch.kind === 'add' ? 'write' : 'edit', facts)) return false
  return patch.kind !== 'update' || patch.moveTo === undefined || (!!host.enhanced &&
    host.canOffer('move', facts) && host.canOffer('delete', facts) && host.canOffer('write', facts))
}

// A preloaded Native tool and a tool loaded after boot both require the
// actual installed Cordis plugin, its enabled switch and the same live
// definition in the plugin, Host and agent scopes. Pin before any dispatch.
function fileTools(ctx: Context, host: ManagedHost, release: string) {
  type Definition = { name: string; execute: Function }
  type Tools = { get(name: string, agent?: unknown): Definition | undefined
    executable?(name: string, agent: unknown, step: unknown): Definition | undefined }
  const tools = unwrap(ctx.tools) as Tools
  const prototype = nativeTools.get(ctx)!.Tools.prototype as unknown as Tools
  const { get, executable } = prototype
  const lookup = (context: Context, name: string, agent?: unknown) =>
    (context.tools as unknown as Tools).get(name, agent)
  const plugin = hostRequire('@deepseek-ai/dsh-tool-fs')
  const callback = plugin.apply
  const pinned = new Map<string, () => Definition | undefined>()
  function capture(fiber: Context['fiber']) {
    if (fiber.runtime?.callback !== callback || fiber.state !== 2) return
    const config = fiber.effectiveConfig as { write?: boolean; edit?: boolean; applyPatch?: boolean }
    for (const [name, enabled] of Object.entries({ write: config.write, edit: config.edit, apply_patch: config.applyPatch ?? config.edit })) {
      if (!enabled || pinned.has(name)) continue
      const tool = lookup(fiber.ctx, name)
      if (!tool || tool.name !== name || typeof tool.execute !== 'function' || tool !== lookup(ctx, name)) continue
      const execute = tool.execute
      pinned.set(name, () => fiber.state === 2 && fiber.runtime?.callback === callback &&
        ctx.registry.get(plugin)?.fibers.length === 1 && tool.name === name && tool.execute === execute &&
        lookup(fiber.ctx, name) === tool && lookup(ctx, name) === tool ? tool : undefined)
    }
  }
  for (const fiber of ctx.registry.get(plugin)?.fibers ?? []) capture(fiber)
  const off = ctx.on('internal/status', capture, { global: true })
  host.ownDispatch(() => { pinned.clear(); off() })
  return (exec: DispatchExecution) => {
    const tool = pinned.get(exec.name)?.()
    if (!tool || installedVersion('@deepseek-ai/dsh-tool-fs') !== release || plugin.apply !== callback ||
      unwrap(ctx.tools) !== tools || tools.get !== get || prototype.get !== get ||
      lookup(ctx, exec.name, exec.agent) !== tool) return false
    // rc.5 resolves again at entry instead of carrying a captured definition.
    if (release === '0.2.2-rc.5') return exec.name === 'write' && typeof executable === 'function' &&
      tools.executable === executable && prototype.executable === executable &&
      executable.call(ctx.tools as unknown as Tools, exec.name, exec.agent, Reflect.get(exec, 'toolSet')) === tool
    return Reflect.get(exec, 'definition') === tool
  }
}

function sameTarget(target: unknown, path: string): target is object {
  return typeof target === 'object' && target !== null &&
    Object.getOwnPropertyDescriptor(target, 'displayPath')?.value === path &&
    Object.getOwnPropertyDescriptor(target, 'targetKey')?.value === path
}

function filePayload(tool: string, args: Record<string, unknown>): string | LiteralEdit | undefined {
  if (tool === 'write' && typeof args.content === 'string' &&
    Object.keys(args).every(key => key === 'file_path' || key === 'content')) return args.content
  if (tool === 'edit' && typeof args.old_string === 'string' && args.old_string && typeof args.new_string === 'string' &&
    args.old_string !== args.new_string && (args.replace_all === undefined || typeof args.replace_all === 'boolean') &&
    Object.keys(args).every(key => ['file_path', 'old_string', 'new_string', 'replace_all'].includes(key))) {
    return Object.freeze({ oldString: args.old_string, newString: args.new_string, replaceAll: args.replace_all ?? false })
  }
  return undefined
}

function editVersion(input: unknown) {
  if (input === undefined) return undefined
  if (!input || typeof input !== 'object' || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1) throw new Error('native-contract-unsupported')
  const version = Object.getOwnPropertyDescriptor(input, 'version')?.value
  if (typeof version !== 'string' || !version.length || version.length > 512) throw new Error('native-contract-unsupported')
  return Object.freeze({ version })
}

/** Both modes resolve the target from the checked live session and revalidate
 * the same frame before entering their separate file implementations. */
function writeDispatch(ctx: Context, release: string) {
  const library = patchLibrary(release)
  const unavailable = () => fail<never>('native-contract-unsupported', 'unverified write invocation')
  const installation = () => ({
    required: ['fs', 'tools', 'sandbox'], allowlist: [release],
    versions: { fs: installedVersion('@deepseek-ai/dsh-fs-sandbox'), tools: installedVersion('@deepseek-ai/dsh-tools'),
      sandbox: installedVersion('@deepseek-ai/dsh-sandbox-local') },
  })
  if (!Object.values(installation().versions).every(version => version === release)) throw new Error('mixed-installation')
  type Frame = {
    live: RootLiveSession; invocation: Invocation; path: string; content: string | LiteralEdit | Patch; budget: Budget
    remaining: { path: string; content: Patch; parents: string }[]; multi: boolean
    current?: () => boolean; exec: DispatchExecution; source: () => boolean
    paths: Map<string, string>; resolved: Map<string, object>; published: Set<object>
    intents: Map<string, { kind: string; target: object; value: unknown; count: number }>
    unknownMove?: string; uncertain?: boolean
    target?: object; root: string; parents: string; used: boolean; ended: boolean; request?: object; mutation?: Invocation
  }
  const prepared = new WeakMap<DispatchExecution, Frame>()
  const notes = new WeakMap<object, string[]>()
  function warn(frame: Frame, message: string) {
    notes.set(frame.exec, [...(notes.get(frame.exec) ?? []), message])
  }
  function verifyIntent(frame: Frame, path: string, target: unknown, value: unknown) {
    const saved = frame.intents.get(path)
    const method = methodOf(frame.content)
    const kind = path !== frame.path || method === 'writeText' ? 'write' : method === 'deleteFile' ? 'delete' : 'edit'
    if (!saved || saved.kind !== kind || saved.target !== target || !isDeepStrictEqual(saved.value, value) ||
      saved.count !== (frame.invocation.tool === 'apply_patch' ? 2 : 1)) throw new Error('stale-authorization')
  }
  function advance(frame: Frame) {
    const next = frame.remaining.shift()
    if (next) {
      delete frame.request
      delete frame.mutation
      delete frame.target
      Object.assign(frame, next, { used: false })
    }
  }
  const active = new AsyncLocalStorage<Frame>()
  const bash = managedBash(ctx, release, hostRequire, installedVersion)
  function check(frame: Frame) {
    const fresh = recheckLiveSession(ctx, frame.live)
    return frame.source() && fresh.ok && sha256Hex(canonicalJson(fresh.value.policy)) === frame.invocation.policy &&
      sha256Hex(canonicalJson([frame.invocation.tool, fresh.value.effectiveCwd, ctx.multiRootScope.dshHomeConfig])) === frame.invocation.limits &&
      !frame.ended && !frame.budget.signal.aborted && performance.now() < frame.budget.deadlineMonoMs &&
      parentProof(frame.root, frame.path) === frame.parents &&
      (!(typeof frame.content === 'object' && 'moveTo' in frame.content && frame.content.moveTo) ||
        parentProof(frame.root, frame.content.moveTo) === frame.paths.get(frame.content.moveTo)) &&
      (frame.root === fresh.value.primaryRoot ||
        (!ctx.multiRootScope.toolAccessInvalid && !ctx.multiRootScope.capsTool(frame.invocation.tool)))
  }
  function dispatch(host: ManagedHost, current: () => ReturnType<typeof services>) {
    const foreground = bash.mount(host)
    let known: (exec: DispatchExecution) => boolean = () => false
    try { known = fileTools(ctx, host, release) } catch { /* An absent tool does not disable unrelated entries. */ }
    host.ownDispatch(ctx.on('tools/post-execute', async (exec, result, next) => {
      const warnings = notes.get(exec)
      notes.delete(exec)
      const decision = await next()
      if (!warnings || decision.kind !== 'accept' || 'value' in decision) return decision
      return { ...decision, content: [...(decision.content ?? result.content), { type: 'text' as const, text: warnings.join('\n') }] }
    }, { global: true }))
    function source(exec: DispatchExecution) {
      const management = installedAuthority(ctx)?.management
      return !!management && management.host === host && known(exec) && (!management.managementCurrent || verified())
    }
    // Capture the real intent decision, including an explicit bare result.
    // No method called from inside the decision can consume it in advance.
    function observe(kind: 'write' | 'edit' | 'delete') {
      return async <T>(target: dshFs.FsTarget, actor: object | undefined, next: () => T | Promise<T>) => {
        const frame = active.getStore()
        if (!frame) return await next()
        const path = target.displayPath
        const prior = frame.intents.get(path)
        const patch = frame.invocation.tool === 'apply_patch'
        const value = await next()
        if (actor !== frame.exec || !sameTarget(target, path) || !frame.paths.has(path) || !check(frame) ||
          parentProof(frame.root, path) !== frame.paths.get(path) || frame.intents.get(path) !== prior ||
          (prior && (!patch || prior.count !== 1 || prior.target !== target))) {
          if (!patch) throw new Error('stale-authorization')
          throw new dshFs.FsError('stale-authorization', 'FS_SANDBOX_DENIED')
        }
        let expected
        try { expected = kind === 'write' ? writeIntent(host, value) : editVersion(value) }
        catch (error) {
          if (!patch) throw error
          throw new dshFs.FsError('unverified patch intent', 'FS_SANDBOX_DENIED')
        }
        if (prior?.value !== undefined && !isDeepStrictEqual(prior.value, expected)) {
          throw new dshFs.FsError('original patch condition changed', 'FS_STALE_VERSION')
        }
        frame.intents.set(path, { kind, target, value: expected, count: (prior?.count ?? 0) + 1 })
        return value
      }
    }
    host.ownDispatch(ctx.on('fs/write-intent', observe('write'), { prepend: true, global: true }))
    if (release === '0.2.3-alpha.4') {
      host.ownDispatch(ctx.on('fs/edit-intent', observe('edit'), { prepend: true, global: true }))
      host.ownDispatch(ctx.on('fs/delete-intent', observe('delete'), { prepend: true, global: true }))
    }
    // Only the installed management controller can prove the deployment
    // after startup. Never infer it from an otherwise live Session or tool.
    let checking = false
    let observed: (() => boolean) | undefined
    const verified = () => {
      const controller = installedAuthority(ctx)?.management
      if (!controller?.managementCurrent || controller.host !== host || checking ||
        (observed && observed !== controller.managementCurrent)) return false
      observed = controller.managementCurrent
      checking = true
      try { return controller.managementCurrent() === true }
      catch { return false }
      finally { checking = false }
    }
    return mountManagedDispatch(host, {
      drainBash: foreground.stop,
      boundBash: exec => foreground.bound(exec) && verified(),
      hostContext: ctx as unknown as DispatchPort, installation,
      services() {
        if (observed && !verified()) throw new Error('invalid-composition')
        return current()
      },
      native: { fs: SandboxedFileSystem, sandbox: LocalSandboxProvider },
      preserveRead: exec => !host.enhanced && exec.environment === undefined && !active.getStore() &&
        ['read', 'read_image', 'list', 'glob', 'grep'].includes(exec.name),
      async prepare(exec) {
        if (exec.name === 'bash') return foreground.prepare(exec)
        const input = inspect(exec)
        if (!input.ok) throw new Error(input.error.code)
        const { live, path, content, invocation, budget, patches } = input.value
        const multi = (patches?.length ?? 0) > 1
        let root = live.primaryRoot
        let parents = parentProof(root, path, multi)
        if (!parents) {
          const view = await readInstalledRoots(ctx, live.origin, budget, 'management')
          if (!view.ok) throw new Error(view.error.code)
          const candidates = view.value.rows.filter(row => row.member.state === 'available' &&
            row.member.access === 'read-write' && parentProof(row.path, path, multi))
          if (candidates.length !== 1) throw new Error('admission-denied')
          const row = candidates[0]!
          root = row.path
          parents = parentProof(root, path, multi)
          if (!parents) throw new Error('stale-authorization')
          invocation.targets = [{ member: row.member.id, components: relative(root, path).split(sep) }]
        }
        const paths = new Map([[path, parents]])
        for (const other of (patches ?? []).flatMap(pathsOf).slice(1)) {
          const proof = parentProof(root, other, multi)
          if (!proof) throw new Error('admission-denied')
          paths.set(other, proof)
        }
        const remaining = (patches ?? []).slice(1).map(content => ({
          path: content.path, content, parents: paths.get(content.path)!,
        }))
        const member = invocation.targets[0]?.member
        if (member) invocation.targets = Array.from(paths.keys(), path => ({
          member, components: relative(root, path).split(sep),
        }))
        prepared.set(exec, { live, invocation, root, parents, path, content, budget, remaining, exec,
          paths, resolved: new Map(), published: new Set(), intents: new Map(), source: () => source(exec),
          multi, used: false, ended: false })
      },
      async around(exec, body, currentCall) {
        if (exec.name === 'bash') return await foreground.around(exec, body, currentCall)
        const frame = prepared.get(exec)
        if (!frame || !check(frame) || frame.used ||
          frame.remaining.some(step => parentProof(frame.root, step.path) !== step.parents)) throw new Error('stale-authorization')
        frame.current = currentCall
        try {
          const result = await active.run(frame, body)
          // DSH's provider union has no unknown-source arm. Keep the known
          // destination change, but never render an unobserved deletion as kept.
          if (!frame.unknownMove) return result
          const response = result as { isError: boolean; value?: { operations: { path: string; status: string }[] } }
          if (response.isError || !response.value) return result
          const operations = response.value.operations.map(row =>
            row.path === frame.unknownMove && row.status === 'failed' ? { ...row, status: 'unknown' } : row)
          return { ...response, value: { ...response.value, operations } }
        }
        finally { frame.ended = true; prepared.delete(exec) }
      },
      resolve(exec) {
        if (exec.name === 'bash') {
          const process = foreground.resolve(exec)
          if (process.ok && !verified()) return unavailable()
          return process
        }
        const input = inspect(exec)
        if (!input.ok) return input
        const frame = prepared.get(exec)
        const { invocation, budget } = input.value
        if (frame && (!check(frame) || frame.live.session !== input.value.live.session ||
          canonicalJson({ ...frame.invocation, targets: [] }) !== canonicalJson(invocation))) return unavailable()
        return ok({ invocation: frame?.invocation ?? invocation, budget: frame?.budget ?? budget,
          facts: writeFacts, ...(host.enhanced && input.value.patches && {
            fileSteps: Object.freeze(input.value.patches.map(op => pathsOf(op).length)),
          }) })
      },
    })
    function inspect(exec: DispatchExecution) {
      if (!source(exec)) return unavailable()
      if (exec.name === 'edit' && release !== '0.2.3-alpha.4') return unavailable()
      if ((exec.name === 'write' || exec.name === 'edit') && !writeEffectsAvailable(host)) {
        return fail<never>('capability-condition-unavailable', 'write staging or cleanup is unverified')
      }
      const { signal, rootCallId, parentCallId } = exec as DispatchExecution & {
        signal?: AbortSignal; rootCallId?: string; parentCallId?: string
      }
      const agent = exec.agent as { session?: { id?: string } } | undefined
      const args = exec.arguments as Record<string, unknown> | undefined
      if (!exec.callId || !agent?.session?.id || !signal || signal.aborted ||
        parentCallId || (rootCallId && rootCallId !== exec.callId) || !args) return unavailable()
      const patches = exec.name === 'apply_patch' ? patchPlan(args, library) : undefined
      const patch = patches?.[0]
      if (exec.name === 'apply_patch' && (!patch || (!host.enhanced && patches?.some(op => pathsOf(op).length === 2)))) return unavailable()
      if (patches?.some(op => !patchAllowed(host, op) ||
        (patches.length > 1 && (op.kind === 'add' || pathsOf(op).length === 2) && !host.canOffer('write.exclusive', writeFacts)))) {
        return fail<never>('capability-condition-unavailable', 'unverified patch effect')
      }
      const content = patch ?? filePayload(exec.name, args)
      const path = patch ? patch.path : args.file_path
      if (content === undefined || typeof path !== 'string') return unavailable()
      const ref = rootOriginOf(ctx, agent.session.id)
      if (!ref.ok) return ref
      const resolved = resolveRootLiveSession(ctx, ref.value)
      if (!resolved.ok) return resolved
      const live = resolved.value
      if (unwrap(live.session) !== unwrap(agent.session) || live.policy.mode !== 'workspace-write' ||
        live.primaryRoot !== live.policy.workspaceRoot || live.effectiveCwd !== live.sessionCwd ||
        (live.policy.additionalWritableRoots?.length ?? 0) !== 0 || !isAbsolute(path) ||
        resolve(path) !== path) return unavailable()
      const limits = ctx.multiRootScope
      if (limits.dshHomeConfig.kind === 'invalid' ||
        ((limits.toolAccessInvalid || limits.capsTool(exec.name)) && !parentProof(live.primaryRoot, path))) return unavailable()
      const invocation: Invocation = {
        call: exec.callId as Id, tool: exec.name, kind: 'write', origin: ref.value,
        env: { kind: 'local', namespace: sha256Hex(canonicalJson([host.profile.store, live.sessionCwd])) },
        args: sha256Hex(canonicalJson(args)), policy: sha256Hex(canonicalJson(live.policy)),
        limits: sha256Hex(canonicalJson([exec.name, live.effectiveCwd, limits.dshHomeConfig])), targets: [],
      }
      return ok({ invocation, live, path, content, patches,
        budget: { signal, deadlineMonoMs: performance.now() + 30_000 } })
    }
  }
  return { active, check, dispatch, verifyIntent, advance, library, warn, sandboxBase: bash.sandboxBase }
}

export function nativeBinding(ctx: Context, release: string) {
  if (installedAuthority(ctx)?.launch.enhanced) throw new Error('invalid-composition')
  const initial = exact(ctx, release)
  const { active, check, dispatch, verifyIntent, advance } = writeDispatch(ctx, release)
  const original = initial.fs.writeText
  const edit = initial.fs.editText
  const supportsEdit = release === '0.2.3-alpha.4' && typeof edit === 'function'
  const patchMethods = {
    patchText: { original: originals.patch, delegate: patchDelegate },
    deleteFile: { original: originals.delete, delegate: deleteDelegate },
    moveFile: { original: originals.move, delegate: moveDelegate },
  }
  const methods = supportsEdit ? Object.entries(patchMethods) : []
  const current = () => {
    const live = exact(ctx, release, delegate, supportsEdit ? editDelegate : edit)
    if (live.fs !== initial.fs || live.tools !== initial.tools || live.sandbox !== initial.sandbox ||
      methods.some(([key, entry]) => Reflect.get(live.fs, key) !== entry.delegate ||
        Reflect.get(SandboxedFileSystem.prototype, key) !== entry.original) ||
      original !== SandboxedFileSystem.prototype.writeText) throw new Error('invalid-composition')
    return live
  }
  const unavailable = () => fail<never>('native-contract-unsupported', 'no verified Native mutation dispatch')
  let bound: ManagedHost | undefined
  async function delegate(this: object, ...args: unknown[]) {
    return invoke(this, 'write', args)
  }
  async function editDelegate(this: object, ...args: unknown[]) {
    return invoke(this, 'edit', args)
  }
  async function patchDelegate(this: object, ...args: unknown[]) {
    return invoke(this, 'patch', args)
  }
  async function deleteDelegate(this: object, ...args: unknown[]) {
    return invoke(this, 'delete', args)
  }
  async function moveDelegate(this: object, ...args: unknown[]) {
    if (active.getStore()) throw new Error('native-contract-unsupported')
    return Reflect.apply(originals.move, this, args)
  }
  async function invoke(receiver: object, method: 'write' | 'edit' | 'patch' | 'delete', args: unknown[]) {
    const frame = active.getStore()
    if (!frame) return Reflect.apply(originals[method] as (...values: unknown[]) => unknown, receiver, args)
    try {
      return await commitStep(frame, receiver, method, args)
    } catch (error) {
      if (!frame.multi || error instanceof dshFs.FsError) throw error
      // A refused later step must preserve DSH's completed and skipped records.
      frame.used = true
      throw new dshFs.FsError('managed patch admission failed', 'FS_SANDBOX_DENIED')
    }
  }
  async function commitStep(frame: NonNullable<ReturnType<typeof active.getStore>>, receiver: object,
    method: 'write' | 'edit' | 'patch' | 'delete', args: unknown[]) {
    const patch = typeof frame.content === 'object' && 'kind' in frame.content ? frame.content : undefined
    const [target, content, intent, signal, policy] = method === 'delete' ? [args[0], undefined, ...args.slice(1)] : args
    const payload = patch?.kind === 'update' ? patch.hunks : patch?.kind === 'add' ? patch.content : patch ? undefined : frame.content
    const tool = frame.invocation.tool
    const expectedMethod = patch ? (patch.kind === 'add' ? 'write' : patch.kind === 'update' ? 'patch' : 'delete') : tool
    if (frame.used || method !== expectedMethod || !bound?.nativePlanA || unwrap(receiver) !== current().fs || !check(frame) ||
      signal !== frame.budget.signal || !sameTarget(target, frame.path) ||
      !isDeepStrictEqual(content, payload) || !isDeepStrictEqual(policy, frame.live.policy)) throw new Error('stale-authorization')
    if (patch ? !patchAllowed(bound, patch) : !writeEffectsAvailable(bound)) throw new Error('capability-condition-unavailable')
    const expected = method === 'write' ? writeIntent(bound, intent) : editVersion(intent)
    verifyIntent(frame, frame.path, target, expected)
    frame.used = true
    const call = randomUUID() as Id
    const member = frame.invocation.targets[0]?.member
    frame.mutation = { ...frame.invocation, parent: frame.invocation.call, call,
      targets: member ? [{ member, components: relative(frame.root, frame.path).split(sep) }] : [] }
    frame.target = target
    const common = { target: Object.freeze({ displayPath: frame.path, targetKey: frame.path }), targetPath: frame.path, expected,
      signal: frame.budget.signal, budget: frame.budget, tool, callId: call, parentCallId: frame.invocation.call }
    const request = method === 'delete' ? { ...common, method: 'deleteFile' as const }
      : method === 'patch' ? { ...common, method: 'patchText' as const, hunks: payload }
      : typeof payload === 'string' ? { ...common, method: 'writeText' as const, content: payload }
      : { ...common, method: 'editText' as const, edit: payload }
    frame.request = request
    const result = await bound.nativePlanA.mutate(request)
    if (!result.ok) {
      if (frame.multi || result.error.code.startsWith('FS_')) throw fileFailure(result.error.code)
      throw new Error(result.error.code)
    }
    // DSH commits in patch order. Never advance past a failed or in-flight mutation.
    advance(frame)
    return result.value
  }
  const native: ManagedNativeOptions = {
    capability: release === '0.2.2-rc.5' ? 'rc5' : 'development',
    writeDelegate: delegate,
    ...(supportsEdit && { editDelegate, patchDelegate, deleteDelegate, moveDelegate }),
    resolveLive(input) {
      const f = active.getStore()
      if (!f || !f.mutation || f.mutation.call !== input.callId || !check(f)) return unavailable()
      const fresh = recheckLiveSession(ctx, f.live)
      if (!fresh.ok || sha256Hex(canonicalJson(fresh.value.policy)) !== f.invocation.policy) return unavailable()
      return ok({ session: fresh.value.session, policy: { ...fresh.value.policy } })
    },
    resolveInvocation(input) {
      const f = active.getStore()
      if (!f || !f.mutation || f.mutation.call !== input.callId || input.parentCallId !== f.invocation.call || !check(f)) return unavailable()
      return ok(f.mutation)
    },
    verifyDispatch(input) {
      const f = active.getStore()
      if (!f || f.request !== input.request || !check(f)) return unavailable()
      if (!sameTarget(f.target, f.path)) return fail<never>('stale-authorization', 'the native file target changed')
      return ok(true as const)
    },
    verifyProvider: provider => provider === current().fs,
  }
  function mount(host: ManagedHost) {
    if ((supportsEdit && Object.hasOwn(initial.fs, 'editText')) || Object.hasOwn(initial.fs, 'writeText') || !Object.isExtensible(initial.fs) ||
      methods.some(([key, entry]) => Object.hasOwn(initial.fs, key) || typeof entry.original !== 'function' ||
        Reflect.get(initial.fs, key) !== entry.original)) return unavailable()
    Object.defineProperties(initial.fs, {
      ...Object.fromEntries(methods.map(([key, entry]) => [key, { value: entry.delegate, configurable: true }])),
      writeText: { value: delegate, configurable: true },
      ...(supportsEdit && { editText: { value: editDelegate, configurable: true } }),
    })
    bound = host
    host.ownDispatch(() => {
      bound = undefined
      const cleaned = methods.map(([key, entry]) => Reflect.get(initial.fs, key) === entry.delegate &&
        Reflect.deleteProperty(initial.fs, key) && Reflect.get(initial.fs, key) === entry.original)
      const restored = !supportsEdit || (initial.fs.editText === editDelegate && Reflect.deleteProperty(initial.fs, 'editText') &&
        initial.fs.editText === edit)
      if (initial.fs.writeText !== delegate || !Reflect.deleteProperty(initial.fs, 'writeText') ||
        initial.fs.writeText !== original || !restored || cleaned.includes(false)) throw new Error('Native method restoration failed')
    })
    return dispatch(host, current)
  }
  return { providers: initial, native, mount }
}

function writeEffectsAvailable(host: ManagedHost) {
  return host.canOffer('write.staging', writeFacts) && host.canOffer('write.residue', writeFacts)
}

// Copy only the exact DSH guard. A forwarded mutable intent must not be
// able to change an exclusive publication into a replacement after admission.
function writeIntent(host: ManagedHost, input: unknown) {
  if (input === undefined) return undefined
  if (!input || typeof input !== 'object' || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype) {
    throw new Error('native-contract-unsupported')
  }
  const kind = Object.getOwnPropertyDescriptor(input, 'kind')?.value
  const length = Reflect.ownKeys(input).length
  if (kind === 'createIfAbsent' && length === 1) {
    if (!host.canOffer('write.exclusive', writeFacts)) throw new Error('capability-condition-unavailable')
    return Object.freeze({ kind: 'createIfAbsent' as const })
  }
  const version = Object.getOwnPropertyDescriptor(input, 'version')?.value
  if (kind === 'replaceIfVersion' && length === 2 && typeof version === 'string' && version.length && version.length <= 512) {
    return Object.freeze({ kind: 'replaceIfVersion' as const, version })
  }
  throw new Error('native-contract-unsupported')
}

const writeFacts = { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false } as const

function assertIdleOverlay(ctx: Context, release: string) {
  const loaded = nativeTools.get(ctx)
  if (!installedAuthority(ctx)?.launch.enhanced || !loaded || !ctx.get('tools') || ctx.get('multiRootRegistry') || ctx.get('multiRootProviders') ||
    ctx.get('fs') || ctx.get('sandbox') || !ctx.get('sessions') || !ctx.get('multiRootScope') ||
    !ctx.get('sandboxPolicy') || ctx.get('multiRootCompat')?.release !== release ||
    !['0.2.2-rc.5', '0.2.3-alpha.4'].includes(release) ||
    hostRequire('@deepseek-ai/dsh-tools').default !== loaded.Tools ||
    Object.getPrototypeOf(unwrap(ctx.tools)) !== loaded.Tools.prototype ||
    typeof loaded.guard !== 'function' || unwrap(ctx.tools).guard !== loaded.guard) throw new Error('invalid-composition')
  return loaded
}

/** The inherited boot creates the branded instances in the distribution.
 * Adapt those very instances to DSH before publishing either service. */
export function enhancedBinding(ctx: Context, release: string) {
  const { Tools, guard } = assertIdleOverlay(ctx, release)
  const { active, check, dispatch, sandboxBase, verifyIntent, advance, library, warn } = writeDispatch(ctx, release)
  const unavailable = () => fail<never>('invalid-composition', 'no admitted Enhanced file call')
  const options: ManagedEnhancedOptions = {
    sandboxBase, ...(library && { applyHunks: library.applyHunks }),
    resolveInvocation(request) {
      const frame = active.getStore()
      if (!frame?.mutation || !frame.used || !check(frame) || frame.request || request.operation !== methodOf(frame.content) ||
        request.tool !== frame.invocation.tool) return unavailable()
      const paths = typeof frame.content === 'object' && 'kind' in frame.content ? pathsOf(frame.content) : [frame.path]
      if (!isDeepStrictEqual(request.paths, paths.map((displayPath, index) => ({
        displayPath, action: index ? 'destination' : ['moveFile', 'deleteFile'].includes(request.operation) ? 'source' : 'write',
      })))) return unavailable()
      frame.request = request
      return ok(frame.mutation)
    },
  }
  const originalTools = unwrap(ctx.tools)
  let verifyRemote: (() => boolean) | undefined
  async function mount(host: ManagedHost) {
    assertIdleOverlay(ctx, release)
    if (!host.enhanced || host.nativePlanA) return unavailable()
    const { fs, sandbox } = host.enhanced
    const write = fs.writeText.bind(fs)
    const edit = fs.editText.bind(fs)
    const update = fs.patchText.bind(fs)
    const remove = fs.deleteFile.bind(fs)
    const move = fs.moveFile.bind(fs)
    const current = () => {
      const live = services(ctx)
      if (!ctx.get('multiRootProviders') || ctx.get('multiRootRegistry') || ctx.get('multiRootCompat')?.release !== release ||
        live.fs !== fs || live.sandbox !== sandbox || !isMultiRootProvider(live.fs, 'fs') ||
        !isMultiRootProvider(live.sandbox, 'sandbox') || Object.getPrototypeOf(live.tools) !== Tools.prototype ||
        live.tools.guard !== guard || Tools.prototype.guard !== guard) throw new Error('invalid-composition')
      return live
    }
    type Frame = NonNullable<ReturnType<typeof active.getStore>>
    function resolveTarget(this: object, path: string, input: { cwd?: string; signal?: AbortSignal }) {
      const frame = active.getStore()
      if (!frame || frame.used || frame.resolved.has(path) || unwrap(this) !== current().fs || !check(frame) ||
        !frame.paths.has(path) || parentProof(frame.root, path) !== frame.paths.get(path) ||
        input?.signal !== frame.budget.signal || input.cwd !== frame.live.effectiveCwd) throw new Error('stale-authorization')
      const target = Object.freeze({ targetKey: path, displayPath: path })
      frame.resolved.set(path, target)
      return target
    }
    function processPath(this: object, target: dshFs.FsTarget) {
      const frame = active.getStore()
      if (!frame || frame.ended || !frame.published.has(target) || unwrap(this) !== current().fs) throw new Error('stale-authorization')
      return target.displayPath
    }

    // Only the real patch tool may simulate its own already-admitted paths.
    // These probes confer no authorization and publish no model observation.
    function probe(receiver: object, target: dshFs.FsTarget, signal?: AbortSignal) {
      const frame = active.getStore()
      const activeFrame = activeOperationFrame()
      const path = target?.displayPath
      if (!frame || frame.invocation.tool !== 'apply_patch' || frame.uncertain || !activeFrame || !target ||
        frame.resolved.get(path) !== target || unwrap(receiver) !== current().fs || !frame.current?.() ||
        (signal !== undefined && signal !== frame.budget.signal) || parentProof(frame.root, path) !== frame.paths.get(path) ||
        !authorizeWritePath({ scope: activeFrame.scope, admission: activeFrame.admission, canonicalTarget: path }).ok) {
        throw new dshFs.FsError('unverified patch target', 'FS_SANDBOX_DENIED')
      }
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!info) return
      if (!info.isFile() || info.nlink !== 1n) throw new dshFs.FsError('not a regular file', 'FS_NOT_REGULAR_FILE')
      return info
    }
    function stat(this: object, target: dshFs.FsTarget, signal?: AbortSignal) {
      const info = probe(this, target, signal)
      if (!info) return
      return { type: 'file', size: Number(info.size),
        version: dshFs.FsVersion([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')) }
    }
    function lstat(this: object, path: string, options: { cwd?: string; signal?: AbortSignal }, signal: AbortSignal) {
      const frame = active.getStore()
      const target = frame?.resolved.get(path)
      if (!frame || !target || options.cwd !== frame.live.effectiveCwd || options.signal !== signal) {
        throw new dshFs.FsError('stale-authorization', 'FS_SANDBOX_DENIED')
      }
      return stat.call(this, target as dshFs.FsTarget, signal)
    }
    async function readText(this: object, target: dshFs.FsTarget, signal: AbortSignal) {
      const frame = active.getStore()
      const before = probe(this, target, signal)
      if (!frame || frame.used || frame.budget.signal !== signal || !before ||
        ![frame.content, ...frame.remaining.map(step => step.content)].some(op =>
          typeof op === 'object' && 'kind' in op && op.kind === 'update' && op.path === target.displayPath)) {
        throw new dshFs.FsError('unverified patch source', 'FS_SANDBOX_DENIED')
      }
      try {
        const file = await open(target.displayPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const opened = await file.stat({ bigint: true })
          const verify = () => {
            const now = probe(this, target, signal)
            if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino ||
              now?.dev !== opened.dev || now.ino !== opened.ino) throw new dshFs.FsError('patch source changed', 'FS_STALE_VERSION')
          }
          verify()
          const bytes = await file.readFile({ signal })
          verify()
          try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
          catch { throw new dshFs.FsError('invalid UTF-8', 'FS_NOT_TEXT') }
        } finally { await file.close() }
      } catch (error) {
        if (error instanceof dshFs.FsError) throw error
        throw new dshFs.FsError('cannot read patch source', signal.aborted ? 'FS_ABORTED' : 'FS_IO_ERROR')
      }
    }

    function destinationIntent(frame: Frame, path: string, target: object, input: unknown): FileIntent {
      const guard = writeIntent(host, input)
      verifyIntent(frame, path, target, guard)
      const anchor = sha256Hex(canonicalJson([frame.invocation, frame.root, frame.paths.get(path), path,
        path === frame.path ? 'write' : 'destination']))
      if (!guard) return { unit: 'path', guard: { kind: 'unconditional' }, anchor }
      if (guard.kind === 'createIfAbsent') return { unit: 'absent', guard, anchor }
      return { unit: 'path', guard: { kind: 'replaceIfVersion', versionDigest: guard.version as typeof anchor }, anchor }
    }
    function outcome<T extends { residue: readonly string[] }>(frame: Frame, result: Result<T>) {
      if (!result.ok) {
        const { code, message } = result.error
        if (code === 'outcome-unknown') frame.uncertain = true
        const residue = /\(staging residue: ([^/\\\n]+\.mrw-stage)\)$/u.exec(message)
        if (residue) warn(frame, 'Staging residue retained: ' + residue[1])
        throw fileFailure(code)
      }
      for (const path of result.value.residue) warn(frame, 'Staging residue retained: ' + basename(path))
      return result.value
    }
    async function commit(frame: Frame, receiver: object, operation: FileMutationRequest['operation'],
      target: dshFs.FsTarget, payload: unknown, expected: unknown, signal: AbortSignal, policy: unknown) {
      const { path, content, invocation, budget } = frame
      const patch = typeof content === 'object' && 'kind' in content ? content : undefined
      const destination = patch?.kind === 'update' ? patch.moveTo : undefined
      const tool = invocation.tool
      if (frame.used || !target || frame.resolved.get(path) !== target || operation !== methodOf(content) ||
        unwrap(receiver) !== current().fs || !frame.current?.() || signal !== budget.signal ||
        !isDeepStrictEqual(policy, frame.live.policy) || !host.precheck().ok) throw new Error('stale-authorization')
      if (patch ? !patchAllowed(host, patch) : !writeEffectsAvailable(host)) throw new Error('capability-condition-unavailable')
      const member = invocation.targets[0]?.member
      const paths = destination ? [path, destination] : [path]
      frame.used = true
      frame.mutation = { ...invocation, parent: invocation.call, call: randomUUID() as Id,
        targets: member ? paths.map(path => ({ member, components: relative(frame.root, path).split(sep) })) : [] }
      const control = { budget }
      const base = { displayPath: path, tool }
      if (operation === 'writeText') {
        const text = patch?.kind === 'add' ? patch.content : content
        if (typeof text !== 'string' || payload !== text) throw new Error('stale-authorization')
        const intent = destinationIntent(frame, path, target, expected)
        const { operation, version, before } = outcome(frame, await write({ ...base, content: text, intent }, control))
        return { operation, version, before, after: text.replaceAll('\r\n', '\n') }
      }
      if (destination && patch?.kind === 'update') {
        if (!payload || frame.resolved.get(destination) !== payload || !expected || typeof expected !== 'object' ||
          types.isProxy(expected) || Object.getPrototypeOf(expected) !== Object.prototype ||
          Reflect.ownKeys(expected).some(key => typeof key !== 'string' ||
            !['hunks', 'expectedSource', 'expectedDestination'].includes(key) ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(expected, key)!, 'value'))) throw new Error('stale-authorization')
        const opts = expected as { hunks: unknown; expectedSource?: unknown; expectedDestination?: unknown }
        if (!isDeepStrictEqual(opts.hunks, patch.hunks)) throw new Error('stale-authorization')
        const source = editVersion(opts.expectedSource)
        verifyIntent(frame, path, target, source)
        const expectedDestination = destinationIntent(frame, destination, payload, opts.expectedDestination)
        const moved = outcome(frame, await move({ source: path, destination, tool, options: {
          hunks: patch.hunks, expectedDestination, ...(source && { expectedSourceVersion: source.version }),
        } }, control))
        if (!moved.version || moved.after === undefined) {
          frame.uncertain = true
          throw fileFailure('outcome-unknown')
        }
        const { operation, version, before, after, sourceBefore, sourceDeleted } = moved
        frame.published.add(payload)
        const result = { sourceBefore, sourceDeleted, destination: { operation, version, before, after } }
        if (moved.status === 'complete') return result
        const unknown = moved.status === 'unknown'
        if (unknown) frame.unknownMove = path
        const code = moved.sourceFailure?.code ?? 'FS_IO_ERROR'
        const message = unknown ? 'Destination published, source deletion unknown. Re-read both paths before retrying.'
          : 'Destination published, source kept (' + code + ').'
        return { ...result, sourceFailure: { code: fileFailure(code).code, message } }
      }
      const version = editVersion(expected)
      verifyIntent(frame, path, target, version)
      const input = { ...base, ...(version && { expectedVersion: version.version }) }
      if (patch?.kind === 'delete') {
        const { before } = outcome(frame, await remove(input, control))
        return { before }
      }
      const editInput = patch?.kind === 'update' ? patch.hunks : content
      if (typeof editInput === 'string' || 'kind' in editInput || !isDeepStrictEqual(editInput, payload)) throw new Error('stale-authorization')
      const result = Array.isArray(editInput)
        ? await update({ ...input, hunks: editInput }, control)
        : await edit({ ...input, edit: editInput }, control)
      const { version: next, before, after } = outcome(frame, result)
      return { version: next, before, after }
    }
    function delegate(operation: FileMutationRequest['operation']) {
      return async function(this: object, target: dshFs.FsTarget, ...args: unknown[]) {
        const frame = active.getStore()
        if (!frame) throw new Error('stale-authorization')
        const [payload, expected, signal, policy] = operation === 'deleteFile' ? [undefined, ...args] : args
        try {
          const result = await commit(frame, this, operation, target, payload, expected, signal as AbortSignal, policy)
          frame.published.add(target)
          if (operation !== 'moveFile' || ('sourceDeleted' in result && result.sourceDeleted)) advance(frame)
          return result
        } catch (error) {
          if (!frame.multi || error instanceof dshFs.FsError) throw error
          frame.used = true
          throw new dshFs.FsError('managed patch admission failed', 'FS_SANDBOX_DENIED')
        }
      }
    }
    Object.defineProperties(fs, {
      resolve: { value: resolveTarget }, processPath: { value: processPath },
      stat: { value: stat }, lstat: { value: lstat }, readText: { value: readText },
      sandboxMode: { value: ctx.sandboxPolicy.defaultMode },
    })
    for (const name of ['writeText', 'editText', 'patchText', 'deleteFile', 'moveFile'] as const) {
      Object.defineProperty(fs, name, { value: delegate(name) })
    }
    const unsupported = () => { throw new Error('capability-condition-unavailable') }
    for (const name of ['writeBytes', 'applyPatch', 'observeVersion']) {
      Object.defineProperty(fs, name, { value: unsupported })
    }
    for (const name of Object.keys(sandbox)) {
      if (name !== 'confine') Object.defineProperty(sandbox, name, { value: unsupported })
    }
    Object.freeze(fs)
    Object.freeze(sandbox)
    ctx.provide('fs', fs as never)
    ctx.provide('sandbox', sandbox as never)
    await ctx.plugin(MultiRootProviders, 'multiRootProviders')
    const mounted = dispatch(host, current)
    if (mounted.ok) verifyRemote = () => current().tools === originalTools
    return mounted
  }
  return { options, mount, remoteCurrent: () => verifyRemote?.() === true }
}

/** Private supervised local Files port shape. Declared from exported surface
 * types only so declaration emit never names the internal module. */
type SupervisedFiles = Readonly<{
  read: (origin: OriginRef, root: 'primary' | Readonly<{ kind: 'additional'; rootId: string }>,
    components: readonly string[], budget: Budget) => Promise<Result<LocalTextContent>>
  list: (origin: OriginRef, root: 'primary' | Readonly<{ kind: 'additional'; rootId: string }>,
    components: readonly string[], budget: Budget) => Promise<Result<LocalListing>>
  stat: (origin: OriginRef, root: 'primary' | Readonly<{ kind: 'additional'; rootId: string }>,
    components: readonly string[], budget: Budget) => Promise<Result<LocalStat>>
  readBytes: (origin: OriginRef, root: 'primary' | Readonly<{ kind: 'additional'; rootId: string }>,
    components: readonly string[], budget: Budget, offset: number, length: number) => Promise<Result<LocalByteContent>>
  search: (origin: OriginRef, root: 'primary' | Readonly<{ kind: 'additional'; rootId: string }>,
    components: readonly string[], budget: Budget, query: string) => Promise<Result<LocalSearchResult>>
}>

/** Private supervised Skills port shape, declared from exported types only. */
type SupervisedSkills = Readonly<{
  listCatalog(origin: OriginRef, budget: Budget): Promise<Result<SkillsCatalog>>
  getInvocation(origin: OriginRef, budget: Budget, name: string, audience?: 'user' | 'model'): Promise<Result<SkillInvocation>>
  consumeBatch(origin: OriginRef, budget: Budget, receipts: readonly SkillInvocation[], publish: (claim: () => boolean) => boolean): Promise<Result<void>>
}>

export async function openSupervised(ctx: Context, legacyRoot: string) {
  const startup = installedAuthority(ctx)
  if (!startup?.launch.ticket || startup.consumed || !startup.launch.supervisedEntry) throw new Error('private-launch-required')
  try {
    const { default: Tools } = await import('@deepseek-ai/dsh-tools')
    nativeTools.set(ctx, { Tools, guard: Tools.prototype.guard })
    if (startup.launch.enhanced) assertIdleOverlay(ctx, startup.launch.ticket.release)
    else exact(ctx, startup.launch.ticket.release)
    const failure = await activateInstalledAuthority(ctx, startup, legacyRoot)
    if (failure) throw new Error(failure)
    const result = await getProductionRuntime(ctx)
    if (!result.ok) throw new Error(result.error.code)
    const host = result.value.managedHost
    if (!host.currentState().ready) throw new Error('capability-missing')
    const supervised = supervisedFiles(
      startup.launch.ticket, host, result.value.composition,
      ref => directorySource(ref, installedFileSource(ctx, ref)),
      (frame, budget) => takeInstalledOperation(host, frame, budget),
    )
    if (supervised === undefined) throw new Error('authority-unavailable')
    const { skills: skillsPort, remote, mountFiles, ...fileMethods }: typeof supervised & { remote?: unknown } = supervised
    const skills: SupervisedSkills = skillsPort
    const files: SupervisedFiles = Object.freeze(fileMethods)
    const discoverWorktrees = supervisedWorktreeDiscovery(
      startup.launch.ticket, host, result.value.composition,
      ref => installedFileSource(ctx, ref),
      (frame, budget) => takeInstalledOperation(host, frame, budget),
    )
    return {
      host,
      files,
      mountFiles,
      remoteFiles: Object.hasOwn(supervised, 'remote') ? managedRemoteSource(remote) : undefined,
      skills,
      ...(discoverWorktrees && { discoverWorktrees }),
      canOfferWrite(sessionId: string) {
        const ref = rootOriginOf(ctx, sessionId)
        if (!ref.ok) return false
        const live = resolveRootLiveSession(ctx, ref.value)
        if (!live.ok) return false
        const { policy, primaryRoot, effectiveCwd, sessionCwd } = live.value
        const scope = ctx.get('multiRootScope')
        return !!scope && !scope.toolAccessInvalid && !scope.capsTool('write') && scope.dshHomeConfig.kind !== 'invalid' &&
          policy.mode === 'workspace-write' && primaryRoot === policy.workspaceRoot && effectiveCwd === sessionCwd &&
          !policy.additionalWritableRoots?.length && host.canOffer('write', writeFacts) && writeEffectsAvailable(host)
      },
      originOf(sessionId: string) {
        if (!host.currentState().ready) return fail<never>('authority-unavailable', 'supervised Host is inactive')
        return rootOriginOf(ctx, sessionId)
      },
      // Retain the shared disposal promise even if Cordis started teardown.
      async release() { await result.value.dispose() },
    }
  } catch (error) {
    await disposeProductionRuntime(ctx)
    await disposeInstalledAuthority(ctx)
    throw error
  }
}
