/** Deployment-only DSH composition. No runtime import of app-boot (a Host dependency). */
import { createRequire } from 'node:module'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { serveInheritedHost } from './launcher.ts'
import * as Compat from '../compat.ts'
import Scope from '../scope.ts'
import { worktreeSettingsInstalled } from '../compat/worktree-settings.ts'

type Load = Parameters<typeof serveInheritedHost>[0]
type World = Awaited<ReturnType<Load>>
type Boot = Parameters<Parameters<Load>[1]['boot']>
type Binding = Readonly<{ mode: Parameters<Load>[0]; epoch: object }>
type Deployment = {
  host: Boot[0]
  settings: typeof import('@deepseek-ai/dsh-settings').default
  editor: object
  approve(binding: Binding): {
    profile: Boot[1]
    approved: Omit<NonNullable<Boot[2]>, 'insert'>
    legacyRoot: string
  } | undefined
  current(binding: Binding): boolean
  prepare(ctx: Context, binding: Binding): Promise<void>
  start(ctx: Context, binding: Binding, ...ports: Parameters<World['start']>): Promise<void>
}

/** Capture before waiting for IPC. The approved layer has one fixed, private layout. */
export function managedBoot(source: Deployment): Load {
  if (!source?.host || typeof source.approve !== 'function' || typeof source.current !== 'function' ||
    typeof source.prepare !== 'function' || typeof source.start !== 'function') throw new Error('private-launch-required')
  const { host, settings, editor, approve, current, prepare, start } = source
  const { boot, loadProfileDirectory, readProfilePatches } = host
  let used = false
  return async (mode, descriptor) => {
    if (used) throw new Error('invalid-composition')
    used = true
    const binding = Object.freeze({ mode, epoch: Object.freeze({}) })
    const intact = () => source.host === host && source.settings === settings && source.editor === editor &&
      source.approve === approve && source.current === current && source.prepare === prepare && source.start === start &&
      host.boot === boot && host.loadProfileDirectory === loadProfileDirectory && host.readProfilePatches === readProfilePatches
    const check = () => {
      if (!intact() || current.call(source, binding) !== true || !intact()) throw new Error('invalid-composition')
    }
    if (!intact() || !settings || !editor) throw new Error('invalid-composition')
    const approval = approve.call(source, binding)
    if (!approval) throw new Error('private-launch-required')
    const { profile, approved, legacyRoot } = approval
    check()
    if (!approved || approved.dir !== profile.dir || approved.installAnchor !== profile.installAnchor ||
      !approved.packageName || !approved.packageDir || !approved.patchPath || !legacyRoot) throw new Error('invalid-composition')
    const insert = [
      { id: 'config-editor', name: 'cordis:editor' },
      { id: 'settings', name: 'cordis:settings' },
      descriptor.row,
    ]
    const ctx = await descriptor.boot(host, profile, { ...approved, insert }, async root => {
      check()
      root.provide('profileContext', profile as never)
      Object.assign(root.loader.builtins, { editor, settings, ...descriptor.builtins })
      await prepare.call(source, root, binding)
      check()
      if (root.get('fs') || root.get('sandbox') || root.get('multiRootRegistry')) throw new Error('invalid-composition')
      if (mode === 'native') {
        const fromHost = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
        const { SandboxedFileSystem } = fromHost('@deepseek-ai/dsh-fs-sandbox') as typeof import('@deepseek-ai/dsh-fs-sandbox')
        await root.plugin(SandboxedFileSystem, { cwd: root.sandboxPolicy.workspaceRoot })
        await root.plugin(LocalSandboxProvider, {})
      }
      await root.plugin(Compat)
      await root.plugin(Scope)
      check()
    })
    const exact = (service: object | undefined, plugin: object) => !!service &&
      Object.getPrototypeOf(Reflect.get(service, symbols.original) ?? service) === Reflect.get(plugin, 'prototype')
    const verify = () => {
      check()
      if (!exact(ctx.get('settings'), settings) || !exact(ctx.get('configEditor'), editor)) throw new Error('invalid-composition')
    }
    const release = async () => { await ctx.fiber.dispose() }
    try {
      verify()
      if (worktreeSettingsInstalled(ctx)) throw new Error('invalid-composition')
      return {
        ctx, legacyRoot, release,
        async start(...ports) {
          const ready = () => {
            verify()
            const state = ports[0].currentState()
            if (!state.ready || state.effective !== mode || !worktreeSettingsInstalled(ctx)) throw new Error('invalid-composition')
          }
          ready()
          await start.call(source, ctx, binding, ...ports)
          ready()
        },
      }
    } catch (error) {
      await release()
      throw error
    }
  }
}
