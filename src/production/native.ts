/** The supervised Native exception is local to this entry. It never provides the
 * Enhanced brand gate, injects a replacement provider or opens legacy JSON. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Id, type Invocation, type Budget } from '@dsh-plugin-multi-root-workspace/application/ports'
import { mountManagedDispatch, type DispatchExecution, type DispatchPort, type ManagedHost, type ManagedNativeOptions } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { isMultiRootProvider } from '../providers.ts'
import { readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf, type RootLiveSession } from './root-gate.ts'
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
  resolve: SandboxedFileSystem.prototype.resolve,
  checkedTarget: Reflect.get(SandboxedFileSystem.prototype, 'checkedTarget'),
  confine: LocalSandboxProvider.prototype.confine,
})
const unwrap = (service: object) => Reflect.get(service, symbols.original) ?? service
const services = (ctx: Context) => ({ fs: unwrap(ctx.fs), sandbox: unwrap(ctx.sandbox), tools: unwrap(ctx.tools) })
function exact(ctx: Context, release: string, expectedWrite: unknown = originals.write) {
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
    live.fs.writeText !== expectedWrite || SandboxedFileSystem.prototype.writeText !== originals.write ||
    live.sandbox.confine !== originals.confine || LocalSandboxProvider.prototype.confine !== originals.confine ||
    isMultiRootProvider(live.fs, 'fs') || isMultiRootProvider(live.sandbox, 'sandbox')) throw new Error('invalid-composition')
  return live
}

// Disallow redirection, missing parents, special files and hard-linked targets.
function normalFile(primary: string, path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || path.includes('\0')) return false
  const rel = relative(primary, path)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return false
  let current = primary
  const parts = rel.split(sep)
  for (const [i, component] of parts.entries()) {
    current = resolve(current, component)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) return i === parts.length - 1
    if (stat.isSymbolicLink() || realpathSync.native(current) !== current ||
      (i === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) return false
  }
  return true
}

export function nativeBinding(ctx: Context, release: string) {
  const initial = exact(ctx, release)
  const installation = () => ({
    required: ['fs', 'tools', 'sandbox'], allowlist: [release],
    versions: { fs: installedVersion('@deepseek-ai/dsh-fs-sandbox'), tools: installedVersion('@deepseek-ai/dsh-tools'),
      sandbox: installedVersion('@deepseek-ai/dsh-sandbox-local') },
  })
  if (!Object.values(installation().versions).every(version => version === release)) throw new Error('mixed-installation')
  const original = initial.fs.writeText
  const current = () => {
    const live = exact(ctx, release, delegate)
    if (live.fs !== initial.fs || live.tools !== initial.tools || live.sandbox !== initial.sandbox ||
      original !== SandboxedFileSystem.prototype.writeText) throw new Error('invalid-composition')
    return live
  }
  const unavailable = () => fail<never>('native-contract-unsupported', 'no verified Native mutation dispatch')
  type Frame = {
    live: RootLiveSession; invocation: Invocation; path: string; content: string; budget: Budget
    root: string; used: boolean; ended: boolean; request?: object; mutation?: Invocation
  }
  const prepared = new WeakMap<DispatchExecution, Frame>()
  const active = new AsyncLocalStorage<Frame>()
  let bound: ManagedHost | undefined
  function check(frame: Frame) {
    const fresh = recheckLiveSession(ctx, frame.live)
    return fresh.ok && sha256Hex(canonicalJson(fresh.value.policy)) === frame.invocation.policy &&
      sha256Hex(canonicalJson(['write', fresh.value.effectiveCwd, ctx.multiRootScope.dshHomeConfig])) === frame.invocation.limits &&
      !frame.ended && !frame.budget.signal.aborted && performance.now() < frame.budget.deadlineMonoMs &&
      normalFile(frame.root, frame.path) &&
      !ctx.multiRootScope.toolAccessInvalid && !ctx.multiRootScope.capsTool('write')
  }
  async function delegate(this: object, ...args: unknown[]) {
    const frame = active.getStore()
    if (!frame) return Reflect.apply(original, this, args)
    const [target, content, expected, signal, policy] = args
    const file = target as { displayPath?: unknown; targetKey?: unknown }
    if (frame.used || !bound?.nativePlanA || unwrap(this) !== current().fs || !check(frame) ||
      signal !== frame.budget.signal || file?.displayPath !== frame.path || file.targetKey !== frame.path ||
      content !== frame.content || !isDeepStrictEqual(policy, frame.live.policy)) throw new Error('stale-authorization')
    frame.used = true
    const call = randomUUID() as Id
    frame.mutation = { ...frame.invocation, parent: frame.invocation.call, call }
    const request = { method: 'writeText' as const, target, targetPath: frame.path, content: frame.content, expected,
      signal: frame.budget.signal, budget: frame.budget, tool: 'write', callId: call, parentCallId: frame.invocation.call }
    frame.request = request
    const result = await bound.nativePlanA.mutate(request)
    if (!result.ok) throw new Error(result.error.code)
    return result.value
  }
  const native: ManagedNativeOptions = {
    capability: release === '0.2.2-rc.5' ? 'rc5' : 'development',
    writeDelegate: delegate,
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
      return ok(true as const)
    },
    verifyProvider: provider => provider === current().fs,
  }
  function mount(host: ManagedHost) {
    if (Object.hasOwn(initial.fs, 'writeText') || !Object.isExtensible(initial.fs)) return unavailable()
    Object.defineProperty(initial.fs, 'writeText', { value: delegate, configurable: true })
    bound = host
    host.ownDispatch(() => {
      bound = undefined
      if (initial.fs.writeText !== delegate || !Reflect.deleteProperty(initial.fs, 'writeText') ||
        initial.fs.writeText !== original) throw new Error('Native method restoration failed')
    })
    return mountManagedDispatch(host, {
      hostContext: ctx as unknown as DispatchPort, services: current, installation,
      native: { fs: SandboxedFileSystem, sandbox: LocalSandboxProvider },
      preserveRead: exec => exec.environment === undefined && !active.getStore() &&
        ['read', 'read_image', 'list', 'glob', 'grep'].includes(exec.name),
      async prepare(exec) {
        const input = inspect(exec)
        if (!input.ok) throw new Error(input.error.code)
        const { live, path, content, invocation, budget } = input.value
        let root = live.primaryRoot
        if (!normalFile(root, path)) {
          const view = await readInstalledRoots(ctx, live.origin, budget, 'management')
          if (!view.ok) throw new Error(view.error.code)
          const candidates = view.value.rows.filter(row => row.member.state === 'available' &&
            row.member.access === 'read-write' && normalFile(row.path, path))
          if (candidates.length !== 1) throw new Error('admission-denied')
          const row = candidates[0]!
          root = row.path
          invocation.targets = [{ member: row.member.id, components: relative(root, path).split(sep) }]
        }
        prepared.set(exec, { live, invocation, root, path, content, budget, used: false, ended: false })
      },
      async around(exec, body) {
        const frame = prepared.get(exec)
        if (!frame || !check(frame) || frame.used) throw new Error('stale-authorization')
        try { return await active.run(frame, body) }
        finally { frame.ended = true; prepared.delete(exec) }
      },
      resolve(exec) {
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
        const { signal, rootCallId, parentCallId } = exec as DispatchExecution & {
          signal?: AbortSignal; rootCallId?: string; parentCallId?: string
        }
        const agent = exec.agent as { session?: { id?: string } } | undefined
        const args = exec.arguments as { file_path?: unknown; content?: unknown } | undefined
        if (exec.name !== 'write' || !exec.callId || !agent?.session?.id || !signal || signal.aborted ||
          parentCallId || (rootCallId && rootCallId !== exec.callId) || typeof args?.file_path !== 'string' ||
          typeof args.content !== 'string' || Object.keys(args).some(k => k !== 'file_path' && k !== 'content')) return unavailable()
        const ref = rootOriginOf(ctx, agent.session.id)
        if (!ref.ok) return ref
        const resolved = resolveRootLiveSession(ctx, ref.value)
        if (!resolved.ok) return resolved
        const live = resolved.value
        if (unwrap(live.session) !== unwrap(agent.session) || live.policy.mode !== 'workspace-write' ||
          live.primaryRoot !== live.policy.workspaceRoot || live.effectiveCwd !== live.sessionCwd ||
          (live.policy.additionalWritableRoots?.length ?? 0) !== 0 || !isAbsolute(args.file_path) ||
          resolve(args.file_path) !== args.file_path) return unavailable()
        const limits = ctx.multiRootScope
        if (limits.toolAccessInvalid || limits.capsTool(exec.name) || limits.dshHomeConfig.kind === 'invalid') return unavailable()
        const invocation: Invocation = {
          call: exec.callId as Id, tool: exec.name, kind: 'write', origin: ref.value,
          env: { kind: 'local', namespace: sha256Hex(canonicalJson([host.profile.store, live.sessionCwd])) },
          args: sha256Hex(canonicalJson(args)), policy: sha256Hex(canonicalJson(live.policy)),
          limits: sha256Hex(canonicalJson([exec.name, live.effectiveCwd, limits.dshHomeConfig])), targets: [],
        }
        return ok({ invocation, live, path: args.file_path, content: args.content,
          budget: { signal, deadlineMonoMs: performance.now() + 30_000 } })
    }
  }
  return { providers: initial, native, mount }
}

const writeFacts = { 'session.workspaceWrite': true, 'dispatch.known': true, 'target.unrestricted': false } as const

export async function openNative(ctx: Context, legacyRoot: string) {
  const startup = installedAuthority(ctx)
  if (!startup?.launch.ticket || startup.consumed || !startup.launch.nativeEntry) throw new Error('private-launch-required')
  try {
    const { default: Tools } = await import('@deepseek-ai/dsh-tools')
    nativeTools.set(ctx, { Tools, guard: Tools.prototype.guard })
    exact(ctx, startup.launch.ticket.release)
    const failure = await activateInstalledAuthority(ctx, startup, legacyRoot)
    if (failure) throw new Error(failure)
    const result = await getProductionRuntime(ctx)
    if (!result.ok) throw new Error(result.error.code)
    const host = result.value.managedHost
    if (!host.currentState().ready) throw new Error('capability-missing')
    return {
      host,
      canOfferWrite(sessionId: string) {
        const ref = rootOriginOf(ctx, sessionId)
        if (!ref.ok) return false
        const live = resolveRootLiveSession(ctx, ref.value)
        if (!live.ok) return false
        const { policy, primaryRoot, effectiveCwd, sessionCwd } = live.value
        const scope = ctx.get('multiRootScope')
        return !!scope && !scope.toolAccessInvalid && !scope.capsTool('write') && scope.dshHomeConfig.kind !== 'invalid' &&
          policy.mode === 'workspace-write' && primaryRoot === policy.workspaceRoot && effectiveCwd === sessionCwd &&
          !policy.additionalWritableRoots?.length && host.canOffer('write', writeFacts)
      },
      originOf(sessionId: string) {
        if (!host.currentState().ready) return fail<never>('authority-unavailable', 'Native Host is inactive')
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
