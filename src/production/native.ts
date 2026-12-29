/** Private supervised tool dispatch. Native verifies exact upstream instances.
 * Enhanced requires an idle context and mounts only the boot-bound pair. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import * as dshFs from '@deepseek-ai/dsh-fs'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Id, type Invocation, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { mountManagedDispatch, supervisedFiles, supervisedWorktreeDiscovery, type DispatchExecution, type DispatchPort, type ManagedHost, type ManagedEnhancedOptions, type ManagedNativeOptions } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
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
type Patch = { kind: 'add'; path: string; content: string } | { kind: 'update'; path: string; hunks: unknown[]; moveTo?: string } |
  { kind: 'delete'; path: string }

// Use the parser resolved from the installed tool. The whole operation must
// fit one admission before the Host performs even its patch preflight.
function patchPlan(args: Record<string, unknown>, release: string): Patch[] | undefined {
  if (typeof args.input !== 'string' || Object.keys(args).length !== 1 || release !== '0.2.3-alpha.4') return
  try {
    if (installedVersion('@deepseek-ai/dsh-tool-fs') !== release) return
    const fromTool = createRequire(hostRequire.resolve('@deepseek-ai/dsh-tool-fs/package.json'))
    const pkg = fromTool('@deepseek-ai/dsh-fs-patch/package.json')
    if (pkg.name !== '@deepseek-ai/dsh-fs-patch' || pkg.version !== release) return
    const operations: Patch[] = fromTool('@deepseek-ai/dsh-fs-patch').parsePatch(args.input)
    if (!operations.length || !operations.every(op => typeof op.path === 'string' && isAbsolute(op.path) &&
      resolve(op.path) === op.path && (op.kind === 'delete' || (op.kind === 'add' && typeof op.content === 'string') ||
      (op.kind === 'update' && op.moveTo === undefined && Array.isArray(op.hunks))))) return
    if (operations.length > 1) {
      const keys = operations.map(op => op.path.normalize('NFC').toLowerCase())
      if (new Set(keys).size !== keys.length) return
    }
    return operations
  } catch { return }
}

function patchAllowed(host: ManagedHost, patch: Patch) {
  const facts = { ...writeFacts, 'targets.pinned': true }
  const operation = patch.kind === 'delete' ? 'delete' : patch.kind === 'update' ? 'edit' : 'write'
  return !host.enhanced && host.canOffer('apply_patch', facts) && host.canOffer(operation, facts) &&
    (patch.kind === 'delete' ? host.canOffer('write.residue', facts) : writeEffectsAvailable(host))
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
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1) throw new Error('native-contract-unsupported')
  const version = Object.getOwnPropertyDescriptor(input, 'version')?.value
  if (typeof version !== 'string' || !version.length || version.length > 512) throw new Error('native-contract-unsupported')
  return Object.freeze({ version })
}

/** Both modes resolve the target from the checked live session and revalidate
 * the same frame before entering their separate file implementations. */
function writeDispatch(ctx: Context, release: string) {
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
    target?: object; root: string; parents: string; used: boolean; ended: boolean; request?: object; mutation?: Invocation
  }
  const prepared = new WeakMap<DispatchExecution, Frame>()
  const active = new AsyncLocalStorage<Frame>()
  const bash = managedBash(ctx, release, hostRequire, installedVersion)
  function check(frame: Frame) {
    const fresh = recheckLiveSession(ctx, frame.live)
    return fresh.ok && sha256Hex(canonicalJson(fresh.value.policy)) === frame.invocation.policy &&
      sha256Hex(canonicalJson([frame.invocation.tool, fresh.value.effectiveCwd, ctx.multiRootScope.dshHomeConfig])) === frame.invocation.limits &&
      !frame.ended && !frame.budget.signal.aborted && performance.now() < frame.budget.deadlineMonoMs &&
      parentProof(frame.root, frame.path) === frame.parents &&
      !ctx.multiRootScope.toolAccessInvalid && !ctx.multiRootScope.capsTool(frame.invocation.tool)
  }
  function dispatch(host: ManagedHost, current: () => ReturnType<typeof services>) {
    const foreground = bash.mount(host)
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
        const remaining = (patches ?? []).slice(1).map(op => {
          const proof = parentProof(root, op.path, true)
          if (!proof) throw new Error('admission-denied')
          return { path: op.path, content: op, parents: proof }
        })
        const member = invocation.targets[0]?.member
        if (member && remaining.length) {
          invocation.targets = [invocation.targets[0]!, ...remaining.map(step => ({
            member, components: relative(root, step.path).split(sep),
          }))]
        }
        prepared.set(exec, { live, invocation, root, parents, path, content, budget, remaining,
          multi, used: false, ended: false })
      },
      async around(exec, body, currentCall) {
        if (exec.name === 'bash') return await foreground.around(exec, body, currentCall)
        const frame = prepared.get(exec)
        if (!frame || !check(frame) || frame.used ||
          frame.remaining.some(step => parentProof(frame.root, step.path) !== step.parents)) throw new Error('stale-authorization')
        try { return await active.run(frame, body) }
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
          facts: writeFacts })
      },
    })
    function inspect(exec: DispatchExecution) {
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
      const patches = exec.name === 'apply_patch' ? patchPlan(args, release) : undefined
      const patch = patches?.[0]
      if (patches?.some(op => !patchAllowed(host, op) ||
        (patches.length > 1 && op.kind === 'add' && !host.canOffer('write.exclusive', writeFacts)))) {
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
      if (limits.toolAccessInvalid || limits.capsTool(exec.name) || limits.dshHomeConfig.kind === 'invalid') return unavailable()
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
  return { active, check, dispatch, sandboxBase: bash.sandboxBase }
}

export function nativeBinding(ctx: Context, release: string) {
  if (installedAuthority(ctx)?.launch.enhanced) throw new Error('invalid-composition')
  const initial = exact(ctx, release)
  const { active, check, dispatch } = writeDispatch(ctx, release)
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
    const expected = method === 'write' ? verifiedCreateIntent(bound, intent) : editVersion(intent)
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
      if (frame.multi) {
        const code = result.error.code
        // Older DSH versions do not export a code list and never enter this path.
        const codes: unknown = Reflect.get(dshFs, 'FS_ERROR_CODES')
        throw new dshFs.FsError(code, Array.isArray(codes) && codes.includes(code) ? code as dshFs.FsErrorCode : 'FS_IO_ERROR')
      }
      throw new Error(result.error.code)
    }
    // DSH commits in patch order. Never advance past a failed or in-flight mutation.
    const next = frame.remaining.shift()
    if (next) {
      delete frame.request
      delete frame.mutation
      delete frame.target
      Object.assign(frame, next, { used: false })
    }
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
function verifiedCreateIntent(host: ManagedHost, input: unknown) {
  if (input === undefined) return undefined
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== 1 || Object.getOwnPropertyDescriptor(input, 'kind')?.value !== 'createIfAbsent') {
    throw new Error('native-contract-unsupported')
  }
  if (!host.canOffer('write.exclusive', writeFacts)) throw new Error('capability-condition-unavailable')
  return Object.freeze({ kind: 'createIfAbsent' as const })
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
  const { active, check, dispatch, sandboxBase } = writeDispatch(ctx, release)
  const unavailable = () => fail<never>('invalid-composition', 'no admitted Enhanced file call')
  const options: ManagedEnhancedOptions = {
    sandboxBase,
    resolveInvocation(request) {
      const frame = active.getStore()
      if (!frame?.mutation || !frame.used || !check(frame) || frame.request || request.operation !== (frame.invocation.tool === 'edit' ? 'editText' : 'writeText') ||
        request.tool !== frame.invocation.tool || request.paths.length !== 1 || request.paths[0]?.displayPath !== frame.path) return unavailable()
      frame.request = request
      return ok(frame.mutation)
    },
  }
  async function mount(host: ManagedHost) {
    assertIdleOverlay(ctx, release)
    if (!host.enhanced || host.nativePlanA) return unavailable()
    const { fs, sandbox } = host.enhanced
    const write = fs.writeText.bind(fs)
    const edit = fs.editText.bind(fs)
    const current = () => {
      const live = services(ctx)
      if (!ctx.get('multiRootProviders') || ctx.get('multiRootRegistry') || ctx.get('multiRootCompat')?.release !== release ||
        live.fs !== fs || live.sandbox !== sandbox || !isMultiRootProvider(live.fs, 'fs') ||
        !isMultiRootProvider(live.sandbox, 'sandbox') || Object.getPrototypeOf(live.tools) !== Tools.prototype ||
        live.tools.guard !== guard || Tools.prototype.guard !== guard) throw new Error('invalid-composition')
      return live
    }
    function resolveTarget(this: object, path: string, input: { cwd?: string; signal?: AbortSignal }) {
      const frame = active.getStore()
      if (!frame || frame.used || frame.target || unwrap(this) !== current().fs || !check(frame) ||
        path !== frame.path || input?.signal !== frame.budget.signal || input.cwd !== frame.live.effectiveCwd) {
        throw new Error('stale-authorization')
      }
      frame.target = Object.freeze({ targetKey: path, displayPath: path })
      return frame.target
    }
    function processPath(this: object, target: object) {
      const frame = active.getStore()
      if (!frame?.used || !frame.target || target !== frame.target || unwrap(this) !== current().fs) throw new Error('stale-authorization')
      return frame.path
    }
    async function editDelegate(this: object, target: object, content: unknown, expected: unknown, signal: AbortSignal, policy: unknown) {
      const frame = active.getStore()
      if (!frame || frame.used || frame.invocation.tool !== 'edit' || !target || target !== frame.target ||
        typeof frame.content === 'string' || 'kind' in frame.content || !isDeepStrictEqual(content, frame.content) ||
        unwrap(this) !== current().fs || !check(frame) || frame.budget.signal !== signal ||
        !isDeepStrictEqual(policy, frame.live.policy) || !host.precheck().ok) throw new Error('stale-authorization')
      if (!writeEffectsAvailable(host)) throw new Error('capability-condition-unavailable')
      const version = editVersion(expected)
      frame.used = true
      frame.mutation = { ...frame.invocation, parent: frame.invocation.call, call: randomUUID() as Id }
      const result = await edit({ displayPath: frame.path, edit: frame.content,
        ...(version !== undefined && { expectedVersion: version.version }) }, { budget: frame.budget })
      if (!result.ok) throw new Error(result.error.code)
      const { version: next, before, after } = result.value
      return { version: next, before, after }
    }
    async function delegate(this: object, target: object, content: string, expected: unknown, signal: AbortSignal, policy: unknown) {
      const frame = active.getStore()
      if (!frame || frame.used || frame.invocation.tool !== 'write' || !target || target !== frame.target || unwrap(this) !== current().fs ||
        !check(frame) || frame.budget.signal !== signal || frame.content !== content ||
        !isDeepStrictEqual(policy, frame.live.policy) || !host.precheck().ok) throw new Error('stale-authorization')
      if (!writeEffectsAvailable(host)) throw new Error('capability-condition-unavailable')
      const guard = verifiedCreateIntent(host, expected)
      frame.used = true
      frame.mutation = { ...frame.invocation, parent: frame.invocation.call, call: randomUUID() as Id }
      const anchor = sha256Hex(canonicalJson([frame.invocation, frame.root, frame.parents, frame.path, 'write']))
      const intent = guard ? { unit: 'absent' as const, guard, anchor }
        : { unit: 'path' as const, guard: { kind: 'unconditional' as const }, anchor }
      const result = await write({ displayPath: frame.path, content, intent }, { budget: frame.budget })
      if (!result.ok) throw new Error(result.error.code)
      return { operation: result.value.operation, version: result.value.version, before: result.value.before, after: content }
    }
    Object.defineProperties(fs, {
      resolve: { value: resolveTarget }, processPath: { value: processPath },
      sandboxMode: { value: ctx.sandboxPolicy.defaultMode }, writeText: { value: delegate }, editText: { value: editDelegate },
    })
    const unsupported = () => { throw new Error('capability-condition-unavailable') }
    for (const name of ['writeBytes', 'patchText', 'deleteFile', 'moveFile', 'applyPatch', 'observeVersion']) {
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
    return dispatch(host, current)
  }
  return { options, mount }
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
      ref => installedFileSource(ctx, ref),
      (frame, budget) => takeInstalledOperation(host, frame, budget),
    )
    if (supervised === undefined) throw new Error('authority-unavailable')
    const { skills: skillsPort, ...fileMethods } = supervised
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
