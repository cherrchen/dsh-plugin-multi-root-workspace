// @vitest-environment jsdom
/**
 * These probes use the real browser renderer rather than a hand-shaped slot
 * stub: the hero registration must probe the PUBLIC slot service (`spec`, not
 * core-only `specDynamic`), and the directory picker must resolve through the
 * genuine SlotRegistry / ui-renderer Factory machinery, including its nested
 * anchors, portals, and key-event tree.
 */

import { createRequire } from 'node:module'
import { createElement, useEffect, useRef, type ReactNode } from 'react'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readInstalledVersion, SUPPORTED_DSH_RELEASES } from '../src/compat/dsh-version.ts'
import { DIRECTORY_BROWSER_SURFACE_GRACE_MS, type DirectoryFlowOwnerProps } from '../src/compat/directory-browser.ts'
import * as client from '../src/client/index.ts'
import { NS } from '../src/client/locales.ts'

const requireFromTest = createRequire(import.meta.url)

// `conversation.hero.options` does not exist before 0.2.1-alpha.3. The test
// manually declares it under the built-in root, so it is meaningful only on
// releases that actually carry the slot; older lanes skip it.
const installed = readInstalledVersion('@deepseek-ai/dsh')
const releases = SUPPORTED_DSH_RELEASES as readonly string[]
const slotRelease = releases.indexOf('0.2.1-alpha.3')
const installedRelease = installed === undefined ? -1 : releases.indexOf(installed)
const slotBearing = installedRelease >= slotRelease && installedRelease !== -1

interface RendererExports {
  SlotRegistry: new (ctx: Context) => {
    register(options: unknown, component: unknown): () => void
    entries(key: string): readonly { options: { id?: string } }[]
    spec(key: string): unknown
    specDynamic?: unknown
  }
  apply(ctx: Context): void
}

/**
 * Load the real ui-renderer client bundle through the browser module protocol.
 *
 * `0.2.3-alpha.3` ships `ui-slots` as its own `immediately` dynamic plugin,
 * so the renderer's bundle requires it from the module table instead of
 * embedding it. The loader here is that table: each registered bundle's
 * exports are kept under its id, a `/client` request falls back to the bare
 * id (the Web module table's suffix rule), and anything else resolves through
 * Node.
 */
let rendererPromise: Promise<RendererExports> | undefined

async function loadRenderer(): Promise<RendererExports> {
  rendererPromise ??= loadRendererOnce()
  return await rendererPromise
}

async function loadRendererOnce(): Promise<RendererExports> {
  let exported: RendererExports | undefined
  const modules = new Map<string, unknown>()
  const request = (id: string): unknown => modules.get(id) ?? modules.get(id.replace(/\/client$/u, '')) ?? requireFromTest(id) as unknown
  const target = globalThis as unknown as {
    window: {
      __ModuleLoader__?: {
        load(module: { id: string; factory: (request: (id: string) => unknown) => unknown }): void
      }
    }
  }
  target.window.__ModuleLoader__ = {
    load(module) {
      const exports = module.factory(request)
      modules.set(module.id, exports)
      if (module.id === '@deepseek-ai/dsh-client-ui-renderer') exported = exports as RendererExports
    },
  }
  // `0.2.3-alpha.3` publishes the slot core as its own `immediately` client
  // module under `/client`; older hosts embed it in the renderer bundle and do
  // not export that subpath. Probe through a variable specifier so the older
  // lanes reach the renderer instead of failing to resolve the test module.
  const slotsClient = '@deepseek-ai/dsh-client-ui-slots/client'
  try {
    await import(/* @vite-ignore */ slotsClient)
  } catch {
    // Older hosts have no separate slot client module to import.
  }
  await import('@deepseek-ai/dsh-client-ui-renderer/client')
  if (exported === undefined) throw new Error('ui-renderer client bundle did not register with the module loader')
  return exported
}

type RenderFactoryForTest = (
  name: string,
  props: DirectoryFlowOwnerProps,
  options: { readonly fallback: ReactNode },
) => ReactNode

interface UnifiedDirectoryFlowProps extends DirectoryFlowOwnerProps {
  readonly renderFactorySlot?: RenderFactoryForTest
  readonly surface?: 'directory.browser.native'
}

/** Test-local copy of upstream's unified router: forwarding is the behavior under test, not the picker's internals. */
function UnifiedDirectoryFlow(props: UnifiedDirectoryFlowProps): ReactNode {
  if (props.renderFactorySlot === undefined || props.surface === undefined) return null
  return props.renderFactorySlot(props.surface, {
    open: props.open,
    busy: props.busy,
    onPicked: props.onPicked,
    onCancel: props.onCancel,
    onError: props.onError,
  }, { fallback: null })
}

interface NativeDirectoryFlowProps extends DirectoryFlowOwnerProps {
  readonly pick?: () => Promise<string | null>
}

/** The upstream native provider's renderless one-pick-per-open-edge contract. */
function NativeDirectoryFlow(props: NativeDirectoryFlowProps): ReactNode {
  const armed = useRef(false)
  const latest = useRef(props)
  latest.current = props
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!props.open) {
      armed.current = false
      return
    }
    if (armed.current || props.pick === undefined) return
    armed.current = true
    void props.pick().then(
      path => {
        if (!alive.current) return
        if (path === null) latest.current.onCancel(); else latest.current.onPicked(path)
      },
      error => {
        if (!alive.current) return
        latest.current.onError(error instanceof Error ? error.message : String(error))
      },
    )
  }, [props.open, props.pick])
  return null
}

/** Minimal shell frame: the real root entry declares and renders only the footer-action seat. */
function ShellFrame(props: { readonly renderSlot?: (key: string, owner: object) => ReactNode }): ReactNode {
  return createElement('main', null, props.renderSlot?.('sidebar.footer.action', { wide: true }))
}

interface RealSlotService {
  installLocale(face: unknown): void
  installScope(scope: string, adapter: unknown): void
  register(options: unknown, component: unknown): () => void
  registerFactory(options: unknown, component: unknown): () => void
}

interface RealComposition {
  readonly container: HTMLElement
  readonly unmount: () => void
}

/**
 * Mount this plugin through the genuine SlotRegistry/ui-renderer pair.
 *
 * The Factory definitions are test-local copies of upstream's router and
 * native-provider contracts, but every resolution, nested anchor, composed
 * `renderFactorySlot`, portal, and focus key path below is the real renderer's.
 */
async function mountRealFactoryComposition(options: {
  readonly provider: boolean
  readonly nativePick: () => Promise<string | null>
  readonly legacyPick: () => Promise<string | null | undefined>
}): Promise<RealComposition> {
  const renderer = await loadRenderer()
  const ctx = new Context()
  const locale = {
    register: () => () => {},
    bind: (ns: string) => (key: string) => `${ns}.${key}`,
    getSnapshot: () => ({ revision: 0 }),
    subscribe: () => () => {},
  }
  const connection = {
    rpc: {
      call: async (_channel: string, endpoint: string) => {
        if (endpoint === 'remotes') {
          return {
            ok: true,
            value: { primaryRoot: '/repos/primary', mode: 'workspace-write', status: { state: 'disabled' }, endpoints: [] },
          }
        }
        if (endpoint === 'sshState') {
          return {
            ok: true,
            value: {
              mode: 'personal', enabled: true, linked: true, revision: 1,
              environments: [], credentials: [], bindings: [],
            },
          }
        }
        return { ok: true, value: { primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0 } }
      },
    },
  }
  ctx.reflect.provide('modules', {
    subscribeModules: () => () => {},
    activeRecords: () => [],
    resolveAsset: (reference: unknown) => reference,
  })
  ctx.reflect.provide('locale', locale)
  ctx.reflect.provide('connection', connection)
  ctx.reflect.provide('sessions', {
    list: {
      getSnapshot: () => ({ current: 'session-1' }),
      subscribe: () => () => {},
    },
  })
  ctx.reflect.provide('uiWorkspace', { pickDirectory: options.legacyPick })

  renderer.apply(ctx)
  const slots = (ctx as unknown as { slots: RealSlotService }).slots
  slots.installLocale(locale)
  const absentScopeBinding = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
  const absentScope = { getSnapshot: () => absentScopeBinding, subscribe: () => () => {} }
  slots.installScope('session', { current: absentScope, bindingSource: () => absentScope })
  slots.register({
    name: 'root',
    children: { 'sidebar.footer.action': { kind: 'list', scope: 'root' } },
  }, ShellFrame)
  slots.registerFactory({
    name: 'directory.browser',
    scope: 'root',
    inject: () => ({ surface: 'directory.browser.native' }),
  }, UnifiedDirectoryFlow)
  if (options.provider) {
    slots.registerFactory({
      name: 'directory.browser.native',
      scope: 'root',
      inject: () => ({ pick: options.nativePick }),
    }, NativeDirectoryFlow)
  }
  client.apply(ctx)

  const uiRenderer = (ctx as unknown as { uiRenderer: { mount(container: HTMLElement): () => void } }).uiRenderer
  const container = document.createElement('div')
  document.body.append(container)
  let release: (() => void) | undefined
  act(() => { release = uiRenderer.mount(container) })
  if (release === undefined) throw new Error('ui-renderer mount returned no disposer')
  return {
    container,
    unmount: () => {
      act(() => { release?.() })
      container.remove()
      ctx.fiber.dispose()
    },
  }
}

const factoryRelease = releases.indexOf('0.2.3-alpha.4')
const factoryBearing = installedRelease >= factoryRelease && installedRelease !== -1

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the hero slot service probe', () => {
  it.skipIf(!slotBearing)('registers on the real SlotRegistry once the slot is declared', async () => {
    const { SlotRegistry } = await loadRenderer()
    const ctx = new Context()
    const slots = new SlotRegistry(ctx)
    // The real ui-conversation owner declares this child under the built-in
    // root; the parent component is never rendered here.
    const disposeParent = slots.register({
      name: 'root',
      children: { 'conversation.hero.options': { kind: 'list', scope: 'session' } },
    }, () => null)

    const stubCtx = {
      effect: (callback: () => unknown) => {
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      // This probe covers the hero slot registration; the workspace menu's
      // optional context-menu injection is out of scope.
      inject: () => () => {},
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      slots,
      get: () => undefined,
    }

    try {
      expect(() => { client.apply(stubCtx as never) }).not.toThrow()
      expect(slots.entries('conversation.hero.options').some(entry => entry.options.id === client.HERO_SLOT_ID)).toBe(true)
      // The public service carries `spec`; `specDynamic` is core-only. A future
      // service reshaping this surface must update the probe and this test.
      expect(typeof slots.spec).toBe('function')
      expect(slots.specDynamic).toBeUndefined()
    } finally {
      disposeParent()
    }
  })
})

describe('the real directory Factory integration', () => {
  it.skipIf(!factoryBearing)('resolves a live renderless provider without taking the dead-end recovery', async () => {
    let resolveNative!: (value: string | null) => void
    const nativePick = vi.fn(() => new Promise<string | null>(resolve => { resolveNative = resolve }))
    const legacyPick = vi.fn(async () => '/repos/legacy-unexpected')
    const composition = await mountRealFactoryComposition({ provider: true, nativePick, legacyPick })
    try {
      fireEvent.click(await screen.findByRole('button', { name: `${NS}.action.label` }))
      const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.title` })
      await waitFor(() => { expect(document.activeElement).toBe(dialog) })
      await waitFor(() => {
        expect(screen.getByRole('button', { name: `${NS}.panel.add` })).toHaveProperty('disabled', false)
      })

      vi.useFakeTimers()
      fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
      expect(nativePick).toHaveBeenCalledTimes(1)
      const unified = document.querySelector('[data-slot-factory="directory.browser"]')
      expect(unified).not.toBeNull()
      expect(unified!.querySelector('[data-slot-factory="directory.browser.native"]')).not.toBeNull()

      act(() => { vi.advanceTimersByTime(DIRECTORY_BROWSER_SURFACE_GRACE_MS * 2) })
      expect(legacyPick).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog', { name: `${NS}.panel.addManualTitle` })).toBeNull()

      await act(async () => { resolveNative('/repos/real-factory') })
      const trust = screen.getByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
      expect(within(trust).getByText('/repos/real-factory')).toBeTruthy()
      expect(screen.getByRole('dialog', { name: `${NS}.panel.title` })).toBeTruthy()
      expect(dialog.compareDocumentPosition(trust) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)

      // The nested modal owns Tab while it is open: the parent dialog must not
      // pull focus back behind it even though both portals belong to the real
      // renderer's React tree.
      const modalButton = within(trust).getAllByRole('button')[0]!
      modalButton.focus()
      fireEvent.keyDown(modalButton, { key: 'Tab' })
      expect(trust.contains(document.activeElement)).toBe(true)
    } finally {
      vi.useRealTimers()
      composition.unmount()
    }
  })

  it.skipIf(!factoryBearing)('restores focus and keeps manual entry available after a real provider cancellation', async () => {
    let resolveNative!: (value: string | null) => void
    const nativePick = vi.fn(() => new Promise<string | null>(resolve => { resolveNative = resolve }))
    const legacyPick = vi.fn(async () => '/repos/legacy-unexpected')
    const composition = await mountRealFactoryComposition({ provider: true, nativePick, legacyPick })
    try {
      fireEvent.click(await screen.findByRole('button', { name: `${NS}.action.label` }))
      await screen.findByRole('dialog', { name: `${NS}.panel.title` })
      await waitFor(() => {
        expect(screen.getByRole('button', { name: `${NS}.panel.add` })).toHaveProperty('disabled', false)
      })

      const addButton = screen.getByRole('button', { name: `${NS}.panel.add` }) as HTMLButtonElement
      addButton.focus()
      fireEvent.click(addButton)
      expect(nativePick).toHaveBeenCalledTimes(1)
      expect(addButton.disabled).toBe(false)
      expect(addButton.getAttribute('aria-disabled')).toBe('true')
      screen.getByRole('dialog', { name: `${NS}.panel.title` }).focus()
      expect(document.activeElement).not.toBe(addButton)

      await act(async () => { resolveNative(null) })
      expect(addButton.disabled).toBe(false)
      expect(addButton.getAttribute('aria-disabled')).toBeNull()
      expect(document.activeElement).toBe(addButton)

      // A browse provider's listing failures never reach `onError`; the manual
      // path is therefore a parallel add route rather than an error-only arm.
      const manualAction = screen.getByRole('button', { name: `${NS}.panel.addManual` })
      expect(manualAction).toHaveProperty('disabled', false)
      fireEvent.click(manualAction)
      const manual = screen.getByRole('dialog', { name: `${NS}.panel.addManualTitle` })
      fireEvent.change(within(manual).getByLabelText(`${NS}.panel.addManualLabel`), {
        target: { value: '/repos/known-unlistable' },
      })
      fireEvent.click(within(manual).getByRole('button', { name: `${NS}.panel.addConfirm` }))
      const trust = screen.getByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
      expect(within(trust).getByText('/repos/known-unlistable')).toBeTruthy()
    } finally {
      composition.unmount()
    }
  })

  it.skipIf(!factoryBearing)('recovers when the real unified Factory resolves to no provider occurrence', async () => {
    let resolveLegacy!: (value: string | null) => void
    const nativePick = vi.fn(async () => null)
    const legacyPick = vi.fn(() => new Promise<string | null>(resolve => { resolveLegacy = resolve }))
    const composition = await mountRealFactoryComposition({ provider: false, nativePick, legacyPick })
    try {
      fireEvent.click(await screen.findByRole('button', { name: `${NS}.action.label` }))
      await screen.findByRole('dialog', { name: `${NS}.panel.title` })
      await waitFor(() => {
        expect(screen.getByRole('button', { name: `${NS}.panel.add` })).toHaveProperty('disabled', false)
      })

      vi.useFakeTimers()
      fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
      const unified = document.querySelector('[data-slot-factory="directory.browser"]')
      expect(unified).not.toBeNull()
      expect(unified!.querySelector('[data-slot-factory="directory.browser.native"]')).toBeNull()
      expect(nativePick).not.toHaveBeenCalled()
      expect(legacyPick).not.toHaveBeenCalled()

      act(() => { vi.advanceTimersByTime(DIRECTORY_BROWSER_SURFACE_GRACE_MS) })
      expect(legacyPick).toHaveBeenCalledTimes(1)
      await act(async () => { resolveLegacy('/repos/provider-missing') })

      const trust = screen.getByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
      expect(within(trust).getByText('/repos/provider-missing')).toBeTruthy()
    } finally {
      vi.useRealTimers()
      composition.unmount()
    }
  })
})
