/** Deployment-only DSH composition. No runtime import of app-boot (a Host dependency). */
import { createRequire } from 'node:module'
import { isDeepStrictEqual } from 'node:util'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { serveInheritedHost } from './launcher.ts'
import * as Compat from '../compat.ts'
import Scope, { type Config } from '../scope.ts'
import { parseToolAccess } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { worktreeSettingsInstalled } from '../compat/worktree-settings.ts'
import { captureRemoteSource, offerRemoteDeployment, type RemoteSource } from './managed-remote-deployment.ts'

type Load = Parameters<typeof serveInheritedHost>[0]
type World = Awaited<ReturnType<Load>>
type Boot = Parameters<Parameters<Load>[1]['boot']>
type Binding = Readonly<{ mode: Parameters<Load>[0]; epoch: object }>
type Deployment = RemoteSource<Binding, Boot[1]> & Pick<World, 'confirmRoots' | 'lookupApproved'> & {
  host: Boot[0]
  settings: typeof import('@deepseek-ai/dsh-settings').default
  editor: object
  approve(binding: Binding): {
    profile: Boot[1]
    approved: Omit<NonNullable<Boot[2]>, 'insert'>
    legacyRoot: string
    toolAccess?: Config['toolAccess']
  } | undefined
  current(binding: Binding): boolean
  prepare(ctx: Context, binding: Binding): Promise<void>
  start(ctx: Context, binding: Binding, ...ports: Parameters<World['start']>): Promise<void>
}

// rc.5 consumes parsed patches, newer Hosts reread the ordered paths.
// A deployment may carry both fields. Pin each supplied array and its contents.
function pinOverlays(profile: Boot[1]) {
  const inputs = profile as { readonly overlays?: readonly unknown[]; readonly overlayPaths?: readonly string[] }
  const { overlays, overlayPaths } = inputs
  const patches = structuredClone(overlays)
  const paths = structuredClone(overlayPaths)
  return () => inputs.overlays === overlays && inputs.overlayPaths === overlayPaths &&
    isDeepStrictEqual(overlays, patches) && isDeepStrictEqual(overlayPaths, paths)
}

/** Capture before waiting for IPC. The approved layer has one fixed, private layout. */
export function managedBoot(source: Deployment): Load {
  if (!source?.host || typeof source.approve !== 'function' || typeof source.current !== 'function' ||
    typeof source.prepare !== 'function' || typeof source.start !== 'function') throw new Error('private-launch-required')
  const { host, settings, editor, approve, current, prepare, start, confirmRoots, lookupApproved } = source
  if ((confirmRoots !== undefined && typeof confirmRoots !== 'function') ||
    (lookupApproved !== undefined && typeof lookupApproved !== 'function')) throw new Error('private-launch-required')
  const { boot, loadProfileDirectory, readProfilePatches } = host
  const remote = captureRemoteSource(source)
  let used = false
  return async (mode, descriptor) => {
    if (used) throw new Error('invalid-composition')
    used = true
    const binding = Object.freeze({ mode, epoch: Object.freeze({}) })
    const intact = () => source.confirmRoots === confirmRoots && source.lookupApproved === lookupApproved &&
      source.host === host && source.settings === settings && source.editor === editor &&
      source.approve === approve && source.current === current && source.prepare === prepare && source.start === start &&
      host.boot === boot && host.loadProfileDirectory === loadProfileDirectory && host.readProfilePatches === readProfilePatches
    if (!intact() || !settings || !editor) throw new Error('invalid-composition')
    const approval = approve.call(source, binding)
    if (!approval) throw new Error('private-launch-required')
    const { profile, approved, legacyRoot } = approval
    const { dir, installAnchor, patchPath: profilePatch, home } = profile
    const overlaysCurrent = pinOverlays(profile)
    // Only the deployment's existing approval can supply the Scope row.
    // Re-parse before and after callbacks. Never log malformed input bytes.
    const { toolAccess } = approval
    const limits = parseToolAccess(toolAccess)
    const approvedLimits = () => approval.toolAccess === toolAccess &&
      isDeepStrictEqual(parseToolAccess(toolAccess), limits)
    if (!approved || !legacyRoot) throw new Error('invalid-composition')
    const { packageName, packageDir, patchPath } = approved
    if (!packageName || !packageDir || !patchPath) throw new Error('invalid-composition')
    // Keep the same approved layer across asynchronous Host preparation and
    // every later deployment check, including changes made by current().
    const approvedLayer = () => approval.profile === profile && approval.approved === approved &&
      approval.legacyRoot === legacyRoot && profile.dir === dir && profile.installAnchor === installAnchor &&
      profile.home === home && approvedLimits() && overlaysCurrent() && profile.patchPath === profilePatch &&
      approved.dir === dir && approved.installAnchor === installAnchor &&
      approved.packageName === packageName && approved.packageDir === packageDir && approved.patchPath === patchPath
    const check = () => {
      if (!intact() || !approvedLayer() || current.call(source, binding) !== true ||
        !intact() || !approvedLayer()) throw new Error('invalid-composition')
    }
    check()
    const bindRemote = (() => {
      try { return mode === 'enhanced' ? remote?.(binding, profile) : undefined } catch { return }
    })()
    const insert = [
      { id: 'config-editor', name: 'cordis:editor' },
      { id: 'settings', name: 'cordis:settings' },
      descriptor.row,
    ]
    const scopeOf = (ctx: Context) => {
      const service = ctx.get('multiRootScope')
      return service && (Reflect.get(service, symbols.original) ?? service) as Scope | undefined
    }
    let scope: Scope | undefined
    const ctx = await descriptor.boot(host, profile, { dir, installAnchor, packageName, packageDir, patchPath, insert }, async root => {
      check()
      root.provide('profileContext', profile as never)
      Object.assign(root.loader.builtins, { editor, settings, ...descriptor.builtins })
      await prepare.call(source, root, binding)
      check()
      if (root.get('fs') || root.get('sandbox') || scopeOf(root) || root.get('multiRootRegistry')) throw new Error('invalid-composition')
      if (mode === 'native') {
        const fromHost = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
        const { SandboxedFileSystem } = fromHost('@deepseek-ai/dsh-fs-sandbox') as typeof import('@deepseek-ai/dsh-fs-sandbox')
        await root.plugin(SandboxedFileSystem, { cwd: root.sandboxPolicy.workspaceRoot })
        await root.plugin(LocalSandboxProvider, {})
      }
      await root.plugin(Compat)
      await root.plugin(Scope, { toolAccess: limits.invalid ? null : limits.caps } as Config)
      scope = scopeOf(root)
      if (!scope || scope.toolAccessInvalid !== limits.invalid || !isDeepStrictEqual(scope.toolCaps(), limits.cappedTools)) {
        throw new Error('invalid-composition')
      }
      check()
    })
    const exact = (service: object | undefined, plugin: object) => !!service &&
      Object.getPrototypeOf(Reflect.get(service, symbols.original) ?? service) === Reflect.get(plugin, 'prototype')
    const verify = () => {
      check()
      if (!scope || scopeOf(ctx) !== scope || scope.toolAccessInvalid !== limits.invalid ||
        !isDeepStrictEqual(scope.toolCaps(), limits.cappedTools)) throw new Error('invalid-composition')
      if (!exact(ctx.get('settings'), settings) || !exact(ctx.get('configEditor'), editor)) throw new Error('invalid-composition')
    }
    let released = false
    const release = async () => {
      released = true
      await ctx.fiber.dispose()
    }
    // A lost deployment cannot become the source of an earlier decision again.
    let lost = false
    let checking = false
    const deploymentCurrent = () => {
      if (checking) lost = true
      if (lost || released) return false
      checking = true
      try {
        verify()
        return !lost && !released
      } catch {
        lost = true
        return false
      } finally { checking = false }
    }
    const managementCurrent = () => {
      if (lost || released) return false
      try {
        if (deploymentCurrent() && worktreeSettingsInstalled(ctx) && !lost && !released) return true
      } catch { /* do not propagate deployment errors */ }
      lost = true
      return false
    }
    const guarded = async <T>(signal: AbortSignal, invoke: () => Promise<T>) => {
      const live = () => {
        if (signal.aborted || !managementCurrent()) throw new Error('invalid-composition')
      }
      live()
      try {
        return structuredClone(await invoke())
      } finally {
        live()
      }
    }
    try {
      verify()
      if (worktreeSettingsInstalled(ctx)) throw new Error('invalid-composition')
      const world: World = {
        ctx, legacyRoot, release, deploymentCurrent, managementCurrent,
        ...(confirmRoots && {
          confirmRoots: (review, signal) => guarded(signal, () => confirmRoots.call(source, review, signal)),
        }),
        ...(lookupApproved && {
          lookupApproved: (request, signal) => guarded(signal, () => lookupApproved.call(source, request, signal)),
        }),
        async start(...ports) {
          const ready = () => {
            if (!managementCurrent()) throw new Error('invalid-composition')
            const state = ports[0].currentState()
            if (!state.ready || state.effective !== mode) throw new Error('invalid-composition')
          }
          ready()
          await start.call(source, ctx, binding, ...ports)
          ready()
        },
      }
      if (bindRemote) offerRemoteDeployment(world, (installation, live) => bindRemote(installation, () => {
        if (!deploymentCurrent()) return false
        const active = ctx.get('profileContext')
        return !lost && !released && world.ctx === ctx && approval.profile === profile &&
          profile.dir === dir && profile.installAnchor === installAnchor && !!active &&
          (Reflect.get(active, symbols.original) ?? active) === (Reflect.get(profile, symbols.original) ?? profile) && live()
      }))
      return world
    } catch (error) {
      await release()
      throw error
    }
  }
}
