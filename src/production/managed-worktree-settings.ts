/** Private switch for a single supervised load. No Registry or provider dependencies. */
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { volatileField } from '../compat/skills.ts'
import {
  excludesWorktreeFileSource,
  reserveManagedWorktreeSettings,
  WORKTREE_SETTINGS_ID,
} from '../compat/worktree-settings.ts'
import type {} from '../compat.ts'

/** The managed row's configuration — the live switch only. */
export interface Config {
  /** The live suggestion switch (also exposed through Settings). */
  readonly enabled?: boolean
}

/** The schemastery face of {@link Config}. */
export const Config = z.object({
  enabled: volatileField(z.boolean().default(false)),
})

/** The same compat gate as every widened-authority row; an unsupported host mounts no switch. */
const inject = ['multiRootCompat']

/** Plugin-registry identity; the row owns the `multi-root-worktrees` settings namespace. */
const name = WORKTREE_SETTINGS_ID

// Cordis returns a fresh access proxy for traced services.
function identity(value: object) {
  return Reflect.get(value, Symbol.for('cordis.original')) ?? value
}

type Row = { id: string; name: string }
type Entry = { options: Row; fiber?: Context['fiber']; parent: { tree: unknown } }
type Include = {
  options: Row & { config: { path: string; patches: { id?: string; insert?: Row[] }[] } }
  subtree: { root: { data: Row[] }; store: Record<string, Entry> }
}

/** Only the trusted managed include receives this per-launch module. */
export function createManagedWorktreeLoad() {
  const row = Object.freeze({ id: name, name: 'cordis:managed-worktree-settings' })
  const mounted = new WeakMap<Context['fiber'], () => unknown>()
  let withdrawn: ((fiber: Context['fiber']) => void) | undefined
  const plugin = {
    name, Config, inject,
    apply(ctx: Context, config: Config) {
      const fiber = ctx.fiber
      mounted.set(fiber, () => config.enabled)
      void ctx.effect(function* () {
        yield () => { mounted.delete(fiber); withdrawn?.(fiber) }
      }, 'managed worktree settings source')
    },
  }
  let proof: ((ctx: Context, entry: Entry) => boolean) | undefined
  let sealed = false
  const descriptor = Object.freeze({
    // The assembler supplies its trusted DSH runtime and independently approved
    // installation coordinates. Never accept a post-boot patch list as evidence.
    async boot(host: typeof import('@deepseek-ai/dsh-app-boot'), profile: ProfileContext,
      approved: {
        dir: string; installAnchor: string; packageName: string; packageDir: string
        patchPath: string; insert: readonly Row[]
      } | undefined, prepare: (ctx: Context) => Promise<void>) {
      if (sealed) throw new Error('managed worktree source already bound')
      sealed = true
      const { name: bin, dir, installAnchor } = profile
      const snapshot = host.loadProfileDirectory(bin, dir, installAnchor)
      const patches = host.readProfilePatches(bin, profile, snapshot)
      const file = join(dir, 'cordis.yml')
      const layers = snapshot.layers.filter(layer => layer.packageName === approved?.packageName)
      const layer = layers[0]
      const insert = approved?.insert ?? []
      const slot = insert.indexOf(row)
      const index = layer && snapshot.layers.slice(0, snapshot.layers.indexOf(layer))
        .reduce((total, item) => total + item.patches.length, 0)
      const trusted = index === undefined ? undefined : patches[index]
      const verified = approved && approved.dir === dir && approved.installAnchor === installAnchor &&
        profile.patchPath === snapshot.patchPath && layers.length === 1 && layer &&
        layer.packageDir === approved.packageDir && isDeepStrictEqual(layer.patchPaths, [approved.patchPath]) &&
        slot >= 0 && insert.lastIndexOf(row) === slot &&
        isDeepStrictEqual(layer.patches, [{ insert }]) && isDeepStrictEqual(trusted, { insert })
      const expected = structuredClone(insert)
      const ctx = await host.boot(bin, file, patches, prepare)
      try {
        if (verified) bind(ctx, profile, dir, installAnchor, pathToFileURL(file).href, expected, slot, patches)
        return ctx
      } catch (error) {
        await ctx.fiber.dispose()
        throw error
      }
    },
    row,
    builtins: Object.freeze({ 'managed-worktree-settings': Object.freeze(plugin) }),
  })

  function bind(ctx: Context, profile: ProfileContext, dir: string, anchor: string, path: string,
    insert: readonly Row[], slot: number, patches: readonly { insert?: readonly Partial<Row>[] }[]) {
    const loader = ctx.get('loader')
    const include = loader?.resolve('include') as unknown as Include | undefined
    if (!loader || !include) return
    const tree = include.subtree
    const original = tree.store[row.id]
    const fiber = original?.fiber?.ctx.fiber
    const matches = (candidate: Partial<Row>) => candidate.id === row.id || candidate.name === row.name
    // Settings recomposes detached rows. Compare the complete approved segment
    // with the active tree, allowing only the switch's live enabled field.
    // Root-file rows appear only in the active tree. Pin each offset once so
    // later reordering cannot establish a new position for the trusted segment.
    const initial = include.options.config.patches
    if (!Array.isArray(initial)) return
    const treeStart = tree.root.data.findIndex(matches) - slot
    const mergedStart = initial.flatMap(item => item.insert ?? []).findIndex(matches) - slot
    const segment = (rows: Row[], start: number) => rows.slice(start, start + insert.length)
    const intact = (rows: Row[]) => insert.every((item, offset) => {
      const live = rows[mergedStart + offset]
      if (offset !== slot || !live || !('config' in live)) return isDeepStrictEqual(item, live)
      const { config, ...base } = live
      return isDeepStrictEqual(base, item) && !!config && typeof config === 'object' &&
        Object.keys(config).every(key => key === 'enabled')
    })
    const check = (root: Context, entry: Entry) => {
      const live = root.get('loader')
      const activeProfile = root.get('profileContext')
      const config = include.options.config
      if (!Array.isArray(config?.patches)) return false
      const merged = config.patches.flatMap(item => item.insert ?? [])
      const sources = merged.filter(matches)
      const source = sources[0]
      return root === ctx && !!live && identity(live) === identity(loader) &&
        Object.is(live.resolve('include'), include) && include.options.name === 'cordis:include' &&
        include.subtree === tree && config.path === path && profile.dir === dir && profile.installAnchor === anchor &&
        !!activeProfile && identity(activeProfile) === identity(profile) &&
        treeStart >= 0 && mergedStart >= 0 && intact(merged) &&
        isDeepStrictEqual(segment(merged, mergedStart), segment(tree.root.data, treeStart)) &&
        patches.flatMap(item => item.insert ?? []).filter(matches).length === 1 &&
        source?.id === row.id && source.name === row.name &&
        sources.length === 1 &&
        tree.root.data.filter(matches).length === 1 &&
        [...live.entries()].filter(item => matches(item.options as Row)).length === 1 &&
        original === entry && tree.store[row.id] === entry && entry.parent.tree === tree &&
        excludesWorktreeFileSource(entry, tree, row) &&
        !!fiber && entry.fiber?.ctx.fiber === fiber
    }
    proof = original && check(ctx, original) ? check : () => false
  }
  return {
    descriptor,
    prepare(ctx: Context) {
      const owner = reserveManagedWorktreeSettings(ctx)
      sealed = true
      const editor = ctx.get('configEditor') as { entries(): Entry[] } | undefined
      const settings = ctx.get('settings')
      const current = () => {
        try {
          const rows = editor?.entries().filter(entry => entry.options.id === row.id)
          return rows?.length === 1 ? rows[0] : undefined
        } catch {
          return undefined
        }
      }
      const entry = current()
      const originalEditor = editor && identity(editor)
      const originalSettings = settings && identity(settings)
      const fiber = entry?.fiber?.ctx.fiber
      const read = fiber && mounted.get(fiber)
      const valid = () => {
        const live = ctx.get('settings')
        const activeEditor = ctx.get('configEditor')
        return !!settings && !!live && !!editor && !!activeEditor &&
          originalSettings === identity(live) && originalEditor === identity(activeEditor) &&
          typeof Reflect.get(live, 'configure') === 'function' && !Reflect.get(live, 'installSection') &&
          !ctx.get('multiRootRegistry') && !!fiber && !!read && mounted.get(fiber) === read &&
          !!entry && proof?.(ctx, entry) === true && current() === entry && entry.fiber?.ctx.fiber === fiber && entry.options.name === row.name
      }
      withdrawn = removed => { if (removed === fiber) owner.retire() }
      const stopService = ctx.on('internal/service', key => {
        if (key === 'settings' || key === 'configEditor' || key === 'multiRootRegistry') owner.retire()
      })
      let stopUpdate: () => void
      try {
        stopUpdate = (ctx.on as (...args: any[]) => () => void)('settings/document-updated', (id: string) => {
          if (id === row.id) owner.changed()
        })
      } catch (error) {
        withdrawn = undefined
        try { owner.retire() } finally { stopService() }
        throw error
      }
      let released = false
      return {
        activate() {
          if (!valid()) return owner.retire()
          owner.activate(() => {
            try {
              if (valid()) return read?.()
            } catch (error) {
              owner.retire()
              throw error
            }
            owner.retire()
            return false
          })
        },
        release() {
          if (released) return
          released = true
          withdrawn = undefined
          try { owner.retire() } finally {
            try { stopUpdate() } finally { stopService() }
          }
        },
      }
    },
  }
}
