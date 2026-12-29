/**
 * The worktree suggestion switch: modern volatile Config and legacy namespace
 * forms. Experimental and OFF by default (ADR-0039 §9); the plugin-detail card
 * carries the experimental tag next to the same switch.
 */
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { rootContext } from './cordis-root.ts'
import { configValue } from './skills.ts'

/** The settings namespace / plugin row id of the worktree feature. */
export const WORKTREE_SETTINGS_ID = 'multi-root-worktrees'
/** The bundle key the modern plugin-detail card is registered under. */
export const WORKTREE_BUNDLE_KEY = '@dsh-electron/dsh-plugin-multi-root-workspace'

/** Additional exclusion check after the caller has pinned the approved insert and live entry. */
export function excludesWorktreeFileSource(entry: object, tree: object, row: { id: string; name: string }): boolean {
  if ('getLocation' in entry || 'getLocation' in tree) {
    return 'getLocation' in entry && typeof entry.getLocation === 'function' &&
      'getLocation' in tree && typeof tree.getLocation === 'function' && entry.getLocation() === undefined
  }
  // Cordis Include 1.1 keeps the parsed file separately from its patched tree.
  // Never substitute the merged rows or a second read of a potentially changed file.
  if (!('cache' in tree)) return false
  const { cache } = tree
  if (!cache || typeof cache !== 'object' || !('content' in cache) || typeof cache.content !== 'string' ||
    !('data' in cache) || !Array.isArray(cache.data)) return false
  const pending: unknown[] = [...cache.data]
  const seen = new Set<object>()
  while (pending.length) {
    const item = pending.pop()
    if (!item || typeof item !== 'object' || seen.has(item) || !('id' in item) || !('name' in item) ||
      item.id === row.id || item.name === row.name) return false
    seen.add(item)
    if ('group' in item && item.group) {
      if (!('config' in item) || !Array.isArray(item.config)) return false
      for (const child of item.config) pending.push(child)
    }
  }
  return true
}

interface Settings {
  installSection?: (owner: Context, ns: string, schema: unknown, value: { enabled: boolean }, hooks: {
    setSource(source: () => { enabled?: unknown }): void; onChange(): void; validate(value: { enabled?: unknown }): void
  }) => void
  configure?: (presentation: { auto: boolean }, owner: unknown) => () => void
}

/** One root's shared live worktree settings and package feature gate. */
interface WorktreeSettingsBinding {
  managed?: { read?: () => unknown; retired: boolean }
  read?: () => unknown
  featureGate?: () => boolean
  readonly listeners: Set<() => void>
}

const bindings = new WeakMap<Context, WorktreeSettingsBinding>()

function bindingKey(ctx: Context): Context {
  try {
    return rootContext(ctx)
  } catch {
    return ctx
  }
}

function bindingOf(ctx: Context): WorktreeSettingsBinding {
  const key = bindingKey(ctx)
  let binding = bindings.get(key)
  if (binding === undefined) {
    binding = { listeners: new Set() }
    bindings.set(key, binding)
  }
  return binding
}

function notify(binding: WorktreeSettingsBinding): void {
  for (const listener of [...binding.listeners]) {
    try {
      listener()
    } catch {
      // One subscriber must not break settings propagation or owner teardown.
    }
  }
}

/**
 * The live root settings source consumed by the package WorktreesFeature.
 * Only a literal `true` enables the feature; missing and non-true values are off.
 * @param ctx - any context in the application root.
 * @returns the settings provider shared with the root worktree row.
 */
export function productionWorktreeSettings(ctx: Context): {
  enabled(): boolean
  subscribe(listener: () => void): () => void
} {
  const binding = bindingOf(ctx)
  return {
    enabled: () => {
      const read = binding.managed ? binding.managed.read : binding.read
      if (read === undefined) return false
      try {
        return configValue(read()) === true
      } catch {
        return false
      }
    },
    subscribe: listener => {
      binding.listeners.add(listener)
      return () => { binding.listeners.delete(listener) }
    },
  }
}

/**
 * Publish the shared runtime's package WorktreesFeature gate for the root row.
 * @param ctx - any context in the application root.
 * @param gate - the live package feature gate.
 * @returns a release function that clears only this gate.
 */
export function publishWorktreeFeatureGate(ctx: Context, gate: () => boolean): () => void {
  const binding = bindingOf(ctx)
  binding.featureGate = gate
  return () => {
    if (binding.featureGate === gate) delete binding.featureGate
  }
}

/** The live package WorktreesFeature gate when the shared runtime is mounted. */
export function worktreeFeatureGate(ctx: Context): (() => boolean) | undefined {
  return bindings.get(bindingKey(ctx))?.featureGate
}

/** Whether a root already carries a live `multi-root-worktrees` switch. */
export function worktreeSettingsInstalled(ctx: Context): boolean {
  const binding = bindings.get(bindingKey(ctx))
  return binding?.read !== undefined || binding?.managed?.read !== undefined
}

/** Reserve the supervised consumer before runtime construction. A retired
 * world never falls back to a legacy source, even during asynchronous teardown. */
export function reserveManagedWorktreeSettings(ctx: Context) {
  const binding = bindingOf(ctx)
  const owner: NonNullable<WorktreeSettingsBinding['managed']> = { retired: !!binding.read }
  if (binding.managed) {
    binding.managed.retired = true
    delete binding.managed.read
    owner.retired = true
  } else binding.managed = owner
  notify(binding)
  return {
    activate(read: () => unknown) {
      if (owner.retired || owner.read || binding.managed !== owner) return
      owner.read = read
      notify(binding)
    },
    changed() {
      if (!owner.retired && binding.managed === owner) notify(binding)
    },
    retire() {
      if (owner.retired || binding.managed !== owner) return
      owner.retired = true
      delete owner.read
      notify(binding)
    },
  }
}

/**
 * Install the live `multi-root-worktrees.enabled` switch.
 * @param ctx - the host context.
 * @param initial - the loader Config value (read lazily); absent means off.
 * @param changed - called on every settings change.
 * @returns the read accessor, the settings fiber and a release that detaches
 * the binding even when the inject callback never ran.
 */
export function installWorktreeSettings(ctx: Context, initial: () => unknown, changed: () => void): {
  read(): unknown; fiber: Fiber; release(): Promise<void>
} {
  let source: (() => { enabled?: unknown }) | undefined
  const binding = bindingOf(ctx)
  const read = (): unknown => source === undefined ? initial() : source().enabled
  if (binding.managed) {
    binding.managed.retired = true
    delete binding.managed.read
  }
  binding.read = read
  notify(binding)
  const changedAll = (): void => {
    notify(binding)
    changed()
  }
  const clearBinding = (): void => {
    if (binding.read === read) delete binding.read
    notify(binding)
  }
  const fiber = ctx.inject(['settings'], scope => {
    const settings = scope.get('settings') as unknown as Settings
    if (typeof settings.installSection === 'function') {
      settings.installSection(scope, WORKTREE_SETTINGS_ID, z.object({ enabled: z.boolean().default(false) }), { enabled: configValue(initial()) === true }, {
        setSource: current => { source = current; notify(binding) },
        onChange: changedAll,
        validate: value => { if (typeof value.enabled !== 'boolean') throw new Error('multi-root worktrees: enabled must be boolean') },
      })
      notify(binding)
      return () => { source = undefined; clearBinding(); changed() }
    }
    if (typeof settings.configure !== 'function') throw new Error('multi-root worktrees: unsupported Settings service')
    const stop = settings.configure({ auto: false }, scope.fiber)
    // Events are service-owned on newer hosts; the compat boundary narrows the shared name.
    const stopEvent = (scope.on as (...args: any[]) => () => void)('settings/document-updated', (id: string) => { if (id === WORKTREE_SETTINGS_ID) changedAll() })
    notify(binding)
    return () => { stopEvent(); stop(); source = undefined; clearBinding() }
  })
  return {
    fiber,
    read,
    async release() {
      clearBinding()
      await fiber.dispose()
    },
  }
}
