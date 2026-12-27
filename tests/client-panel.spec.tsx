// @vitest-environment jsdom
/**
 * The panel, driven the way the browser drives it: the real client entry is
 * applied to a stub client context, the registered component is rendered, and
 * every action is observed through the stub Connection channel.
 *
 * The stub is deliberate — the panel's contract IS the channel, and asserting
 * the exact (channel, endpoint, payload) triples is what keeps the browser half
 * and the host half from drifting apart. The host side of each endpoint is
 * covered by `tests/command.spec.ts` and by the behavior smoke.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PANEL_CHANNEL, type PanelRequest, type RevealedView, type RootView, type RootsView } from '../src/contract.ts'
import { createPanelClient } from '../src/client/panel-client.ts'
import type { RemoteEndpointView, RemotesView } from '../src/remote/panel-contract.ts'
import type { SshStateView } from '../src/remote/personal-contract.ts'
import * as client from '../src/client/index.ts'
import { WorkspaceFoldersAction } from '../src/client/WorkspaceFoldersAction.tsx'
import { createWorkspaceFoldersDialogController } from '../src/client/workspace-folders-dialog.ts'
import { en, NS, zh } from '../src/client/locales.ts'

// The jsdom environment has no file-URL `import.meta.url`, so the repository
// root comes from the runner's working directory (vitest runs at the root).
const REPO_ROOT = process.cwd()

/** One captured channel call. */
interface Call {
  readonly channel: string
  readonly endpoint: string
  readonly payload: PanelRequest
}

const signals = new WeakMap<Call, AbortSignal>()

/** One slot registration the plugin made. */
interface Registration {
  readonly options: { name: string; id?: string; order?: number; label?: unknown; locale?: string }
  readonly component: () => unknown
}

/** The stub client context, plus what the plugin did with it. */
interface Harness {
  readonly ctx: unknown
  readonly calls: Call[]
  readonly registrations: Registration[]
  readonly dictionaries: { ns: string; dicts: Record<string, unknown> }[]
  setView: (view: HostView) => void
  setSession: (sessionId: string | undefined) => void
  /**
   * Present the 0.1.6-alpha.2 catalog: no `current` field, and the main view
   * is whichever row carries `mainView`. Passing this switches the stub off
   * the legacy selection snapshot until `setSession` is called again.
   */
  setCatalog: (rows: readonly { id: string; mainView?: number }[]) => void
  setFailure: (failure: { code: string; message: string; details?: object } | undefined) => void
  /** What the next `reveal` answers (the real host answers a `RevealedView`). */
  setRevealed: (value: unknown) => void
  /** What the remote section reads (and re-reads after add/remove). */
  setRemotes: (view: RemotesView) => void
  /** What `sshState` answers; `sshBindingRemove` rewrites it in place. */
  setSsh: (view: SshStateView) => void
  /** Flip the remote-tools switch on the composed config form. */
  setRemoteEnabled: (enabled: boolean) => void
  /** Make the NEXT channel call hang until `release` is called. */
  holdNextCall: () => void
  /** Hold the next call to one endpoint and return its own release handle. */
  holdEndpoint: (endpoint: string) => () => void
  /** Release a call held by `holdNextCall`. */
  release: () => void
}

/** Old hosts omit cap metadata; exercise their actual response on the channel. */
type HostView = Omit<RootsView, 'limit' | 'count'> & Partial<Pick<RootsView, 'limit' | 'count'>>

const ROOT_A: RootView = { ordinal: 1, id: 'a', path: '/repos/payments', addedAt: '2026-09-12T00:00:00.000Z', state: 'available', access: 'read-write', alias: 'payments' }
const ROOT_B: RootView = { ordinal: 2, id: 'b', path: '/repos/website', addedAt: '2026-09-12T00:00:00.000Z', state: 'missing', access: 'read-only', detail: 'gone' }
const ROOT_C: RootView = {
  ordinal: 3,
  id: 'c',
  path: '/repos/swapped',
  addedAt: '2026-09-12T00:00:00.000Z',
  state: 'redirected',
  access: 'read-write',
  detail: 'the path now resolves to "/repos/other"',
}

/**
 * The 0.1.6-alpha.2 list snapshot: catalog rows, no `current`.
 * `retainedBy.mainView` is omitted when the row is not the main view, which
 * is what an unselected catalog entry looks like.
 */
function catalogSnapshot(rows: readonly { id: string; mainView?: number }[]): {
  ids: string[]
  byId: Record<string, { id: string; retainedBy: { mainView?: number } }>
  phase: 'ready'
} {
  const byId: Record<string, { id: string; retainedBy: { mainView?: number } }> = {}
  for (const row of rows) {
    byId[row.id] = {
      id: row.id,
      retainedBy: row.mainView === undefined ? {} : { mainView: row.mainView },
    }
  }
  return { ids: rows.map(row => row.id), byId, phase: 'ready' }
}

/** Which optional slots this harness's runtime declares. */
interface MountOptions {
  readonly pickDirectory?: () => Promise<string | null>
  /** The Files-tab actions slot exists and the fork may mount. */
  readonly filesActions?: boolean
  /** Simulate a client composition whose host connection service is absent. */
  readonly noConnection?: boolean
  /** The New Session hero options slot exists (0.2.1-alpha.3+). */
  readonly heroOptions?: boolean
  /** A `multi-root-remote-tools` config form exists, so the panel reads the switch. */
  readonly remoteForm?: boolean
  /**
   * Make `slots.inject` fire the callback even when the hero slot was not
   * declared. Proves the explicit `spec` guard, not just inject's own
   * declaration wait, keeps the entry out of a runtime without the slot.
   */
  readonly permissiveHeroInject?: boolean
}

/** Apply the real client entry to a recording stub context. */
function mount(options: MountOptions = {}): Harness {
  const calls: Call[] = []
  const registrations: Registration[] = []
  const dictionaries: { ns: string; dicts: Record<string, unknown> }[] = []
  let view: HostView = { primaryRoot: '/repos/primary', roots: [ROOT_A, ROOT_B], limit: 16, count: 2 }
  const sessionListeners = new Set<() => void>()
  let currentSession: string | undefined = 'session-1'
  // Undefined keeps the 0.1.5 / 0.1.6-alpha.1 selection snapshot (`current`).
  let catalog: readonly { id: string; mainView?: number }[] | undefined
  let failure: { code: string; message: string; details?: object } | undefined
  let revealed: unknown = { revealed: '/repos/payments' } satisfies RevealedView
  let remoteView: RemotesView = { primaryRoot: '/repos/primary', mode: 'workspace-write', status: { state: 'disabled' }, endpoints: [] }
  // The personal SSH state the menu's unbind flow CAS-writes against. The
  // matching endpoint rows live in `remoteView`; `sshBindingRemove` drops both
  // the binding and the row, exactly as the host's list answers afterwards.
  let sshView: SshStateView = {
    mode: 'personal', enabled: true, linked: true, revision: 7,
    environments: [], credentials: [],
    bindings: [{ environmentId: 'build', rootId: 'app', path: '/srv/root', actions: ['read', 'write', 'exec'] }],
  }
  let gate: Promise<void> | undefined
  let releaseGate: (() => void) | undefined
  let holdFor: string | undefined
  const picked: string | null = '/repos/picked'
  let remoteEnabledFlag = false
  const remoteListeners = new Set<() => void>()
  const remoteForm = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 0, value: { enabled: remoteEnabledFlag } }),
    subscribe: (listener: () => void) => { remoteListeners.add(listener); return () => { remoteListeners.delete(listener) } },
    mutate: async () => true,
  }

  const connection = {
    rpc: {
      call: async (channel: string, endpoint: string, payload: PanelRequest, signal?: AbortSignal) => {
        const request = { channel, endpoint, payload }
        calls.push(request)
        if (signal) signals.set(request, signal)
        const listedView = view
        const remoteListed = remoteView
        if (holdFor === endpoint) {
          holdFor = undefined
          const held = gate
          gate = undefined
          await held
        } else if (gate !== undefined && holdFor === undefined) {
          const held = gate
          gate = undefined
          await held
        }
        if (failure !== undefined) return { ok: false, error: failure }
        if (endpoint === 'move' && payload.entry !== undefined) {
          const target = view.roots.find(root => root.ordinal === payload.entry!.ordinal)
          const without = view.roots.filter(root => root !== target)
          const before = payload.beforeEntry === undefined
            ? undefined
            : without.find(root => root.ordinal === payload.beforeEntry!.ordinal)
          const at = before === undefined ? without.length : without.indexOf(before)
          const reordered = target === undefined
            ? without
            : [...without.slice(0, at), target, ...without.slice(at)]
          view = { ...view, roots: reordered.map((root, index) => ({ ...root, ordinal: index + 1 })) }
        }
        if (endpoint === 'addRemote' || endpoint === 'removeRemote') {
          const state = endpoint === 'addRemote' ? 'registered' as const : 'unregistered' as const
          remoteView = {
            ...remoteView,
            endpoints: remoteView.endpoints.map(entry => (entry.environmentId === payload.environmentId && entry.rootId === payload.rootId
              ? {
                  ...entry,
                  state,
                  capabilities: state === 'registered'
                    ? { read: true, write: true, exec: false, receive: true, send: false }
                    : { read: false, write: false, exec: false, receive: false, send: false },
                  ...(state === 'registered' ? {} : { reason: 'remote-unregistered' }),
                }
              : entry)),
          }
          return { ok: true, value: remoteView }
        }
        if (endpoint === 'sshState') return { ok: true, value: sshView }
        if (endpoint === 'sshBindingRemove') {
          const body = payload as unknown as { revision?: number; environmentId?: string; rootId?: string }
          sshView = {
            ...sshView,
            revision: (body.revision ?? sshView.revision) + 1,
            bindings: sshView.bindings.filter(binding => !(binding.environmentId === body.environmentId && binding.rootId === body.rootId)),
          }
          remoteView = {
            ...remoteView,
            endpoints: remoteView.endpoints.filter(entry => !(entry.environmentId === body.environmentId && entry.rootId === body.rootId)),
          }
          return { ok: true, value: sshView }
        }
        // One shape per endpoint, exactly as the host sends them: `reveal`
        // answers with the revealed path, the remote endpoints answer a
        // remotes view, everything else with the whole roots view. Answering a
        // list for every endpoint is what used to hide the mismatch.
        return {
          ok: true,
          value: endpoint === 'reveal' ? revealed
            : endpoint === 'remotes' ? remoteListed
            : endpoint === 'list' ? listedView : view,
        }
      },
    },
  }
  const ctx = {
    effect: (callback: () => unknown) => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    // This harness exercises the panel, not the workspace menu; a no-op inject
    // keeps the optional context-menu contribution out of it. The menu has its
    // own spec (`client-workspace-menu.spec.ts`). The configForms injection
    // resolves immediately when the option composes the remote form.
    inject: (services: readonly string[], callback: (scope: unknown) => unknown) => {
      if (options.remoteForm === true && services.includes('configForms')) {
        const out = callback(ctx)
        return typeof out === 'function' ? out : () => {}
      }
      return () => {}
    },
    locale: {
      register: (ns: string, dicts: Record<string, unknown>) => {
        dictionaries.push({ ns, dicts })
        return () => {}
      },
      // The real service resolves the live locale per call; for the spec the
      // namespace-qualified key is enough to observe which copy is used.
      bind: (ns: string) => (key: string, params?: Record<string, unknown>) => key === 'panel.accessEffective'
        ? zh['panel.accessEffective'].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
        : `${ns}.${key}`,
    },
    slots: {
      spec: (name: string) => name === 'conversation.hero.options' && options.heroOptions === true
        ? { kind: 'list', scope: 'session' }
        : undefined,
      inject: (name: string, callback: () => unknown) => {
        if (name === 'sidebar.right.tab.files.actions' && options.filesActions !== true) return () => {}
        if (name === 'conversation.hero.options' && options.heroOptions !== true) {
          if (options.permissiveHeroInject === true) callback()
          return () => {}
        }
        expect(['sidebar.footer.action', 'sidebar.right.tab.files.actions', 'sidebar.right.tab.document.actions', 'shell.overlay', 'conversation.hero.options', 'plugins.bundle.config', 'settings.plugin.item']).toContain(name)
        callback()
        return () => {}
      },
      register: (options: Registration['options'], component: () => unknown) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
    get: (name: string) => {
      if (name === 'connection') return options.noConnection === true ? undefined : connection
      if (name === 'uiWorkspace') return { pickDirectory: options.pickDirectory ?? (async () => picked) }
      if (name === 'configForms') return options.remoteForm === true
        ? { get: (entryId: string) => entryId === 'multi-root-remote-tools' ? remoteForm : undefined }
        : undefined
      if (name === 'sessions') {
        return {
          list: {
            subscribe: (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener) } },
            getSnapshot: () => catalog === undefined
              ? { current: currentSession }
              : catalogSnapshot(catalog),
          },
        }
      }
      return undefined
    },
  }
  client.apply(ctx as never)
  return {
    ctx,
    calls,
    registrations,
    dictionaries,
    setView: next => { view = next },
    setSession: next => {
      currentSession = next
      catalog = undefined
      for (const listener of sessionListeners) listener()
    },
    setCatalog: rows => {
      catalog = rows
      for (const listener of sessionListeners) listener()
    },
    setFailure: next => { failure = next },
    setRevealed: next => { revealed = next },
    setRemotes: next => { remoteView = next },
    setSsh: next => { sshView = next },
    setRemoteEnabled: next => {
      remoteEnabledFlag = next
      for (const listener of remoteListeners) listener()
    },
    holdNextCall: () => { holdFor = undefined; gate = new Promise<void>(resolve => { releaseGate = resolve }) },
    holdEndpoint: endpoint => {
      const { promise, resolve } = Promise.withResolvers<void>()
      holdFor = endpoint
      gate = promise
      releaseGate = resolve
      return resolve
    },
    release: () => { releaseGate?.(); releaseGate = undefined },
  }
}

/**
 * Render the component the plugin registered. The registered value is a
 * component function, so it is wrapped in an element: React does not accept a
 * bare function as a child.
 * @param harness - the mounted harness whose registration to render.
 */
function renderPanel(harness: Harness, strictMode = false): void {
  const registration = harness.registrations.find(item => item.options.name === 'sidebar.footer.action')!
  const panel = createElement(registration.component as never)
  render(strictMode ? createElement(StrictMode, null, panel) : panel)
}

/** Render the hero-row occupant the plugin registered. */
function renderHero(
  harness: Harness,
  props: { readonly sessionId?: string } = { sessionId: 'session-1' },
  strictMode = false,
): ReturnType<typeof render> {
  const registration = harness.registrations.find(item => item.options.name === 'conversation.hero.options')!
  const panel = createElement(registration.component as never, props)
  return render(strictMode ? createElement(StrictMode, null, panel) : panel)
}

/** The roots list calls, in order (the remote section reads independently). */
function rootsListing(harness: Harness): Call[] {
  return harness.calls.filter(call => call.endpoint === 'list')
}

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true })
})

afterEach(() => {
  // Vitest runs without globals, so the auto-cleanup hook is never installed.
  cleanup()
  vi.restoreAllMocks()
})

describe('the client entry', () => {
  it('opens the same session-derived panel from the optional Files actions slot', async () => {
    const harness = mount({ filesActions: true })
    const registration = harness.registrations.find(item => item.options.name === 'sidebar.right.tab.files.actions')!
    expect(registration).toBeDefined()
    render(createElement(registration.component as never))
    // Icon-only: the accessible name comes from `aria-label`, never from text.
    const launcher = screen.getByRole('button', { name: /action.title/ })
    expect(launcher.textContent).toBe('')
    fireEvent.click(launcher)
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    expect(harness.calls[0]).toEqual({ channel: PANEL_CHANNEL, endpoint: 'list', payload: { sessionId: 'session-1' } })
  })

  it('declares the services it needs', () => {
    expect(client.inject).toEqual(['slots', 'locale', 'connection'])
  })

  it('registers its dictionaries for every shipped language under its own namespace', () => {
    const harness = mount()
    expect(NS).toBe('multiRootWorkspace')
    expect(harness.dictionaries[0]?.ns).toBe(NS)
    expect(Object.keys(harness.dictionaries[0]?.dicts ?? {}).sort()).toEqual(['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  })

  it('registers into the sidebar footer action with a localized label thunk', () => {
    const harness = mount()
    const registration = harness.registrations.find(item => item.options.name === 'sidebar.footer.action')
    expect(registration?.options.name).toBe('sidebar.footer.action')
    expect(registration?.options.id).toBe(client.SLOT_ID)
    expect(registration?.options.order).toBe(50)
    expect(registration?.options.locale).toBe(NS)
    const label = registration?.options.label
    expect(typeof label).toBe('function')
    expect((label as () => string)()).toBe(`${NS}.action.label`)
  })

  it('renders the footer row with the workspace-tree glyph and its visible label', () => {
    // The compat probe prefers IconWorkspaceTreeOutlineRegular; the jsdom stub
    // does not export it, so the probe falls back to the folder glyph — the
    // point is that the gear the entry used to carry is gone.
    const harness = mount()
    renderPanel(harness)
    const row = document.querySelector('.mrfw-triggerRow')
    expect(row).toBeTruthy()
    expect(document.querySelector('.mrfw-railRow')).toBeNull()
    const trigger = row!.querySelector('.mrfw-trigger') as HTMLButtonElement
    expect(trigger.textContent).toBe(`${NS}.action.label`)
    const icon = trigger.querySelector('svg')
    expect(icon?.getAttribute('data-icon')).toBe('folder-open')
    expect(icon?.getAttribute('data-icon')).not.toBe('settings')
    expect(icon?.getAttribute('width')).toBe('16')
    expect(icon?.getAttribute('height')).toBe('16')
    // The label is real text between the icon and the row's edge, not a title.
    expect(trigger.querySelector('.mrfw-triggerLabel')?.textContent).toBe(`${NS}.action.label`)
  })

  it('renders the rail form as a 36px icon-only seat with an 18px glyph', () => {
    const harness = mount()
    const registration = harness.registrations.find(item => item.options.name === 'sidebar.footer.action')!
    // The slot owner passes { wide: false } when the sidebar is collapsed.
    render(createElement(registration.component as never, { wide: false }))
    expect(document.querySelector('.mrfw-triggerRow.mrfw-railRow')).toBeTruthy()
    const rail = document.querySelector('.mrfw-triggerRail') as HTMLButtonElement
    expect(rail).toBeTruthy()
    // Icon-only: no label span, and the name comes from the title attribute.
    expect(document.querySelector('.mrfw-triggerLabel')).toBeNull()
    expect(rail.getAttribute('title')).toBe(`${NS}.action.title`)
    const icon = rail.querySelector('svg')
    expect(icon?.getAttribute('data-icon')).toBe('folder-open')
    expect(icon?.getAttribute('width')).toBe('18')
    expect(icon?.getAttribute('height')).toBe('18')
  })

  it('registers nothing when no sidebar declares the slot', () => {
    const ctx = {
      effect: () => () => {},
      inject: () => () => {},
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      slots: { inject: () => () => {}, register: () => () => {} },
      get: () => undefined,
    }
    expect(() => { client.apply(ctx as never) }).not.toThrow()
  })
})

describe('the New Session hero entry', () => {
  it('registers its own hero cell and leaves the sidebar registration untouched', () => {
    const harness = mount({ heroOptions: true })
    const hero = harness.registrations.find(item => item.options.name === 'conversation.hero.options')
    expect(hero?.options.id).toBe(client.HERO_SLOT_ID)
    expect(hero?.options.order).toBe(client.HERO_ORDER)
    expect(hero?.options.locale).toBe(NS)
    // The hero slot's owner never projects a label; copy rides the trigger.
    expect(hero?.options.label).toBeUndefined()
    const footer = harness.registrations.find(item => item.options.name === 'sidebar.footer.action')
    expect(footer?.options.id).toBe(client.SLOT_ID)
    expect(footer?.options.order).toBe(50)
  })

  it('coexists with the sidebar footer entry and opens the same dialog', async () => {
    const harness = mount({ heroOptions: true })
    const footer = harness.registrations.find(item => item.options.name === 'sidebar.footer.action')!
    const hero = harness.registrations.find(item => item.options.name === 'conversation.hero.options')!
    render(createElement(footer.component as never))
    render(createElement(hero.component as never, { sessionId: 'session-1' }))

    expect(document.querySelector('.mrfw-trigger')).toBeTruthy()
    const heroTrigger = document.querySelector('.mrfw-heroEntry') as HTMLButtonElement | null
    expect(heroTrigger).toBeTruthy()
    fireEvent.click(heroTrigger!)

    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    expect(harness.calls[0]).toEqual({ channel: PANEL_CHANNEL, endpoint: 'list', payload: { sessionId: 'session-1' } })
  })

  it('registers no hero cell on a runtime that never declares the slot', () => {
    const harness = mount()
    expect(harness.registrations.some(item => item.options.name === 'conversation.hero.options')).toBe(false)
    // The old-runtime path is the sidebar entry, unchanged.
    expect(harness.registrations.some(item => item.options.name === 'sidebar.footer.action')).toBe(true)
  })

  it('keeps the entry out even when inject fires without a declared slot', () => {
    // A permissive inject must not be enough: the explicit spec gate is
    // the support boundary for `conversation.hero.options`.
    const harness = mount({ permissiveHeroInject: true })
    expect(harness.registrations.some(item => item.options.name === 'conversation.hero.options')).toBe(false)
    expect(harness.registrations.some(item => item.options.name === 'sidebar.footer.action')).toBe(true)
  })

  it('reads the composed hero session, never the global current selection', async () => {
    const harness = mount({ heroOptions: true })
    // The harness's global selection is session-1; the composed slot says
    // session-9, and that is what the host must be asked to list.
    renderHero(harness, { sessionId: 'session-9' })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.action.label` }))

    await waitFor(() => {
      expect(harness.calls.some(call => call.endpoint === 'list')).toBe(true)
    })
    // Every section of the shared dialog targets the composed session too.
    expect(harness.calls.find(call => call.endpoint === 'list'))
      .toEqual({ channel: PANEL_CHANNEL, endpoint: 'list', payload: { sessionId: 'session-9' } })
    expect(harness.calls.find(call => call.endpoint === 'remotes')?.payload).toEqual({ sessionId: 'session-9' })
  })

  it('renders an icon and the visible label but no chevron', () => {
    const harness = mount({ heroOptions: true })
    const view = renderHero(harness)
    const trigger = view.container.querySelector('.mrfw-heroEntry') as HTMLButtonElement
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('title')).toBe(`${NS}.action.title`)
    // The accessible name survives the icon-only narrow form.
    expect(trigger.getAttribute('aria-label')).toBe(`${NS}.action.label`)
    expect(trigger.textContent).toBe(`${NS}.action.label`)
    expect(view.container.querySelector('.mrfw-heroEntryIcon svg')).toBeTruthy()
    expect(view.container.querySelector('.mrfw-heroEntryLabel')?.textContent).toBe(`${NS}.action.label`)
    // The row is right-aligned, so the trigger reads label-then-icon: the
    // leading text sits toward the row, and the glyph sits at the outer edge.
    expect(Array.from(trigger.children).map(child => child.className)).toEqual([
      'mrfw-heroEntryLabel',
      'mrfw-heroEntryIcon',
    ])
    // A dialog button, not a dropdown: no chevron/arrow element at all.
    expect(view.container.querySelector('.mrfw-heroEntryChevron')).toBeNull()
    expect(view.container.querySelector('[class*="Chevron"], [class*="chevron"], [class*="Caret"]')).toBeNull()
    expect(trigger.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
  })

  it('does not re-issue list when StrictMode re-renders the hero occupant', async () => {
    const harness = mount({ heroOptions: true })
    const registration = harness.registrations.find(item => item.options.name === 'conversation.hero.options')!
    const element = (): ReturnType<typeof createElement> => createElement(registration.component as never, { sessionId: 'session-1' })
    const view = render(createElement(StrictMode, null, element()))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.action.label` }))
    await waitFor(() => { expect(harness.calls.filter(call => call.endpoint === 'list').length).toBeGreaterThan(0) })
    const before = harness.calls.filter(call => call.endpoint === 'list').length
    view.rerender(createElement(StrictMode, null, element()))
    await act(async () => { await Promise.resolve() })
    expect(harness.calls.filter(call => call.endpoint === 'list')).toHaveLength(before)
  })
})

describe('the panel dialog', () => {
  it('updates the root list floor when existing rows wrap and unwrap', async () => {
    const harness = mount()
    harness.setView({
      primaryRoot: '/repos/primary',
      roots: Array.from({ length: 3 }, (_, index) => ({
        ...ROOT_A,
        ordinal: index + 1,
        id: `wrapped-${index + 1}`,
        path: `/repos/wrapped-${index + 1}`,
        alias: `wrapped-${index + 1}`,
      })),
      limit: 16,
      count: 3,
    })
    const heights = new Map<HTMLElement, number>()
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = heights.get(this) ?? 70
      return new DOMRect(0, 0, 0, height)
    })
    const observe = vi.fn()
    let notifyResize: (() => void) | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        notifyResize = callback
      }

      observe = observe
      disconnect(): void {}
    })
    try {
      renderPanel(harness)
      fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
      await waitFor(() => { expect(screen.getByText('/repos/wrapped-3')).toBeTruthy() })
      const list = document.querySelector('.mrfw-rootList') as HTMLElement
      const rows = Array.from(list.querySelectorAll<HTMLElement>('.mrfw-row'))
      expect(observe.mock.calls.map(([row]) => row)).toEqual(rows)
      const publishedHeight = (): string => list.style.getPropertyValue('--mrfw-root-row-height')
      expect(publishedHeight()).toBe('70px')

      heights.set(rows[0]!, 104)
      heights.set(rows[1]!, 132)
      act(() => { notifyResize!() })
      expect(publishedHeight()).toBe('132px')

      heights.set(rows[1]!, 70)
      act(() => { notifyResize!() })
      expect(publishedHeight()).toBe('104px')

      heights.clear()
      act(() => { notifyResize!() })
      expect(publishedHeight()).toBe('70px')
    } finally {
      spy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('keeps the primary row and add controls out of the scrolling row list', async () => {
    const harness = mount()
    const roots = Array.from({ length: 16 }, (_, index) => ({
      ...ROOT_A,
      ordinal: index + 1,
      id: `root-${index + 1}`,
      path: `/repos/root-${index + 1}`,
      alias: `root-${index + 1}`,
    }))
    harness.setView({ primaryRoot: '/repos/primary', roots, limit: 16, count: 16 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/root-16')).toBeTruthy() })

    const list = document.querySelector('.mrfw-rootList')
    expect(list).toBeTruthy()
    // Every secondary row scrolls; the primary row, both section titles and
    // the add row stay in the fixed part of the dialog.
    expect(list!.querySelectorAll('.mrfw-row')).toHaveLength(16)
    expect(list!.querySelector('.mrfw-rowBare')).toBeNull()
    expect(document.querySelector('.mrfw-rowBare')?.closest('.mrfw-rootList')).toBeNull()
    expect(document.querySelector('.mrfw-actions')?.closest('.mrfw-rootList')).toBeNull()
    expect(list!.closest('.mrfw-sectionAdditional')).toBeTruthy()
    expect(document.querySelectorAll('.mrfw-sectionTitle')[1]?.closest('.mrfw-rootList')).toBeNull()
  })

  it('toggles read-only Root Skills and edits its independent namespace over the channel', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: [{ ...ROOT_B, aliasId: 'website', skillsEnabled: false }], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const toggle = await screen.findByRole('button', { name: `${NS}.panel.skills` })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('title')).toBe(`${NS}.panel.skillsDisabled`)
    expect(toggle.closest('.mrfw-rootText')).toBeNull()
    expect(screen.queryByText('/website:')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'setSkillsEnabled' && call.payload.skillsEnabled === true)).toBe(true) })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.aliasIdEdit` }))
    const input = screen.getByPlaceholderText(`${NS}.panel.aliasIdPlaceholder`)
    fireEvent.change(input, { target: { value: 'site' } })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.aliasSave` }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'setAliasId' && call.payload.aliasId === 'site')).toBe(true) })
    expect(harness.calls.filter(call => call.endpoint === 'setAccess')).toHaveLength(0)
  })

  it('reflects an enabled Skills preference and disables it without changing folder access', async () => {
    const harness = mount()
    const root = { ...ROOT_A, aliasId: 'payments', skillsEnabled: true }
    harness.setView({ primaryRoot: '/repos/primary', roots: [root], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const toggle = await screen.findByRole('button', { name: `${NS}.panel.skills` })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(toggle.getAttribute('title')).toBe(`${NS}.panel.skillsEnabled`)
    harness.setView({ primaryRoot: '/repos/primary', roots: [{ ...root, skillsEnabled: false }], limit: 16, count: 1 })
    fireEvent.click(toggle)
    await waitFor(() => { expect(toggle.getAttribute('aria-pressed')).toBe('false') })
    expect(harness.calls.find(call => call.endpoint === 'setSkillsEnabled')?.payload).toEqual({
      sessionId: 'session-1', entry: { ordinal: root.ordinal, id: root.id, path: root.path, addedAt: root.addedAt }, skillsEnabled: false,
    })
    expect(harness.calls.some(call => call.endpoint === 'setAccess')).toBe(false)
  })

  it.each([false, true])('keeps Skills controls stable while saving (failure: %s)', async failure => {
    const harness = mount()
    const root = { ...ROOT_A, skillsEnabled: true }
    harness.setView({ primaryRoot: '/repos/primary', roots: [root], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const toggle = await screen.findByRole('button', { name: `${NS}.panel.skills` })
    const reveal = screen.getByRole('button', { name: `${NS}.panel.reveal` })
    const opacity = (element: HTMLElement) => getComputedStyle(element).opacity || '1'
    const before = [opacity(toggle), opacity(reveal)]
    toggle.focus()
    harness.holdNextCall()
    fireEvent.click(toggle)
    expect([opacity(toggle), opacity(reveal)]).toEqual(before)
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-busy')).toBe('true')
    expect(toggle.getAttribute('aria-disabled')).toBe('true')
    expect(toggle).toHaveProperty('disabled', false)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(toggle)
    fireEvent.click(reveal)
    expect(harness.calls.filter(call => call.endpoint === 'setSkillsEnabled')).toHaveLength(1)
    expect(harness.calls.some(call => call.endpoint === 'reveal')).toBe(false)
    if (failure) harness.setFailure({ code: 'storage-unavailable', message: 'save failed' })
    else harness.setView({ primaryRoot: '/repos/primary', roots: [{ ...root, skillsEnabled: false }], limit: 16, count: 1 })
    harness.release()
    await waitFor(() => { expect(toggle.getAttribute('aria-busy')).toBeNull() })
    expect(screen.getByRole('button', { name: `${NS}.panel.skills` })).toBe(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe(String(failure))
    expect(document.activeElement).toBe(toggle)
    expect([opacity(toggle), opacity(reveal)]).toEqual(before)
    // The failure notice is drawn from the settled mutation's error state; wait
    // for that commit instead of racing the busy flag's own clear.
    if (failure) await waitFor(() => { expect(screen.queryByRole('status')).not.toBeNull() })
    expect(screen.queryByRole('status') !== null).toBe(failure)
  })

  it('accepts list and mutation results after StrictMode replays mount effects', async () => {
    const harness = mount()
    renderPanel(harness, true)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_B], limit: 16, count: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
    await waitFor(() => { expect(screen.queryByText('/repos/payments')).toBeNull() })
    expect(harness.calls.some(call => call.endpoint === 'remove')).toBe(true)
  })

  it('reads the roots view for the current session and lists both roots', async () => {
    const harness = mount()
    renderPanel(harness)

    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    expect(harness.calls[0]).toEqual({ channel: PANEL_CHANNEL, endpoint: 'list', payload: { sessionId: 'session-1' } })
    // The primary row is two lines: the workspace's upstream title when the host
    // resolved one, the path basename otherwise, and the path underneath.
    expect(screen.getByText('/repos/primary')).toBeTruthy()
    expect(screen.getByText('primary')).toBeTruthy()
    expect(screen.getByText('payments')).toBeTruthy()
    expect(screen.getByText(`${NS}.state.missing`)).toBeTruthy()
  })

  it('embeds no additional-root file tree inside the dialog', async () => {
    // Browsing moved to the Files-tab root switcher; the management rows
    // keep no per-row tree.
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    expect(document.querySelector('.mrfw-ftBody')).toBeNull()
  })

  it('keeps legacy host lists usable even with more than the new default limit', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: Array.from({ length: 17 }, (_, i) => ({
      ...ROOT_A, ordinal: i + 1, id: String(i), path: `/repos/legacy-${i}`, alias: `legacy-${i}`,
    })) })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('legacy-16')).toBeTruthy() })
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('button', { name: `${NS}.panel.add` })).toHaveProperty('disabled', false)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    await waitFor(() => { expect(harness.calls.at(-1)).toMatchObject({ endpoint: 'add', payload: { path: '/repos/picked' } }) })
  })

  it('shows No active session and does not call the host when there is no current session', async () => {
    const harness = mount()
    harness.setSession(undefined)
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText(`${NS}.panel.noSession`)).toBeTruthy() })
    expect(harness.calls).toHaveLength(0)
    // The add row sits out entirely: with no session there is nothing it could
    // name, and the session listener owns the reload once one appears.
    expect(screen.queryByRole('button', { name: `${NS}.panel.add` })).toBeNull()
  })

  it('shows No active session without a host connection when no session is current', async () => {
    const harness = mount({ noConnection: true })
    harness.setSession(undefined)
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText(`${NS}.panel.noSession`)).toBeTruthy() })
    expect(document.querySelector('.mrfw-rootList')).toBeNull()
    expect(harness.calls).toHaveLength(0)
  })

  it('treats a host-rejected stale session as no active session without keeping the root list', async () => {
    const harness = mount()
    harness.setFailure({ code: 'session-not-found', message: 'gone' })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText(`${NS}.panel.noSession`)).toBeTruthy() })
    expect(document.querySelector('.mrfw-rootList')).toBeNull()
    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain(`${NS}.error.session-not-found`) })
  })

  it('calls the host after a session appears', async () => {
    const harness = mount()
    harness.setSession(undefined)
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText(`${NS}.panel.noSession`)).toBeTruthy() })

    act(() => { harness.setSession('session-1') })

    await waitFor(() => { expect(harness.calls.length).toBeGreaterThanOrEqual(1) })
    expect(harness.calls[0]?.payload).toEqual({ sessionId: 'session-1' })
  })

  it('reads the main-view session when the catalog has no current field', async () => {
    const harness = mount()
    // The unrelated row is first, so a reader that takes ids[0] names the
    // wrong session. Only retainedBy.mainView marks the one on screen.
    harness.setCatalog([
      { id: 'session-other' },
      { id: 'session-main', mainView: 1 },
    ])
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    expect(harness.calls[0]).toEqual({ channel: PANEL_CHANNEL, endpoint: 'list', payload: { sessionId: 'session-main' } })
    expect(screen.queryByText(`${NS}.panel.noSession`)).toBeNull()
  })

  it('shows No active session when catalog rows exist but none is the main view', async () => {
    const harness = mount()
    harness.setCatalog([{ id: 'session-other' }])
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText(`${NS}.panel.noSession`)).toBeTruthy() })
    expect(harness.calls).toHaveLength(0)
  })

  it('follows a main-view change on the catalog notification', async () => {
    const harness = mount()
    harness.setCatalog([{ id: 'session-main', mainView: 1 }])
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(rootsListing(harness)).toHaveLength(1) })

    act(() => {
      harness.setCatalog([
        { id: 'session-main' },
        { id: 'session-next', mainView: 1 },
      ])
    })

    await waitFor(() => { expect(rootsListing(harness)).toHaveLength(2) })
    expect(rootsListing(harness)[1]?.payload).toEqual({ sessionId: 'session-next' })
  })

  it('reads the current session again for each request', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(rootsListing(harness)).toHaveLength(1) })

    act(() => { harness.setSession('session-2') })

    await waitFor(() => { expect(rootsListing(harness)).toHaveLength(2) })
    expect(rootsListing(harness)[1]?.payload).toEqual({ sessionId: 'session-2' })
  })

  it('shows the upstream workspace title as the primary row name', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', primaryName: 'Payments Platform', roots: [ROOT_A], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText('Payments Platform')).toBeTruthy() })
    expect(screen.getByText('/repos/primary')).toBeTruthy()
  })

  it('removes and re-aliases roots without showing reorder buttons', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    expect(screen.queryByRole('button', { name: `${NS}.panel.moveUp` })).toBeNull()
    expect(screen.queryByRole('button', { name: `${NS}.panel.moveDown` })).toBeNull()

    // Rename and remove live in the row's ellipsis menu.
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.rename` }))
    const input = screen.getByPlaceholderText(`${NS}.panel.aliasPlaceholder`)
    fireEvent.change(input, { target: { value: 'renamed' } })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.aliasSave` }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'alias')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'alias')?.payload).toEqual({
      sessionId: 'session-1',
      entry: { ordinal: 1, id: 'a', path: '/repos/payments', addedAt: '2026-09-12T00:00:00.000Z' },
      alias: 'renamed',
    })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.remove` })[0]!)
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'remove')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'remove')?.payload).toEqual({
      sessionId: 'session-1',
      entry: { ordinal: 1, id: 'a', path: '/repos/payments', addedAt: '2026-09-12T00:00:00.000Z' },
    })
  })

  it('adds through the composed picker only after the trust confirmation', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    // The picked path is staged, never submitted on its own: the trust dialog
    // is the only writer.
    await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    expect(harness.calls.some(call => call.endpoint === 'add')).toBe(false)

    const dialog = screen.getByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'add')).toBe(true) })
    // The access picker is untouched, so no level travels: a chosen level is
    // the only one a request may carry — a displayed default is not a choice.
    expect(harness.calls.find(call => call.endpoint === 'add')?.payload).toEqual({
      sessionId: 'session-1',
      path: '/repos/picked',
    })
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: `${NS}.panel.addTrustTitle` })).toBeNull() })
  })

  it('rejects cross-endpoint, malformed and ambiguous receipt notices', async () => {
    const correlation = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
    const committed = { correlation, committed: true }
    for (const [endpoint, code, details] of [
      ['list', 'storage-unavailable', committed],
      ['add', 'outcome-unknown', committed],
      ['remove', 'storage-unavailable', { ...committed, extra: true }],
      ['setAccess', 'storage-unavailable', { ...committed, committed: false }],
      ['add', 'outcome-unknown', { correlation: 'host prose' }],
    ] as const) {
      const rpc = { call: async () => ({ ok: false, error: { code, message: 'fallback', details } }) }
      const panel = createPanelClient({ rpc } as unknown as Parameters<typeof createPanelClient>[0])
      await expect(panel.call(endpoint, { sessionId: 'session-1' })).rejects.toMatchObject({ code, change: undefined })
    }
  })

  it.each([
    ['storage-unavailable', 'panel.committed', { committed: true }],
    ['outcome-unknown', 'panel.unknownOutcome', {}],
  ] as const)('preserves the %s request across failed refresh without replay', async (code, label, details) => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    const correlation = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
    harness.setFailure({ code, message: 'host fallback', details: { ...details, correlation } })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    const notice = await screen.findByRole('alert')
    expect(notice.textContent).toContain(`${NS}.${label}`)
    expect(notice.textContent).toContain(correlation)
    expect(notice.textContent).not.toContain('host fallback')
    expect(screen.queryByRole('dialog', { name: `${NS}.panel.addTrustTitle` })).toBeNull()
    expect(screen.queryByText('/repos/payments')).toBeNull()
    const reload = () => fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.refreshRoots` }))
    harness.setFailure({ code: 'storage-unavailable', message: 'still offline' })
    const before = harness.calls.length
    reload()
    await waitFor(() => expect(harness.calls.length).toBeGreaterThan(before))
    expect(screen.getByRole('alert').textContent).toContain(correlation)
    harness.setFailure(undefined)
    reload()
    await screen.findByText('/repos/payments')
    if (code === 'outcome-unknown') {
      expect(screen.getByRole('alert').textContent).toContain(correlation)
      expect(screen.queryByRole('button', { name: `${NS}.panel.more` })).toBeNull()
      expect(screen.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      expect(screen.queryByRole('dialog')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
      await screen.findByText('/repos/payments')
      expect(screen.getByRole('alert').textContent).toContain(correlation)
      expect(screen.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
      act(() => { harness.setSession('session-2') })
      await screen.findByText('/repos/payments')
      expect(screen.queryByRole('alert')).toBeNull()
      act(() => { harness.setSession('session-1') })
      await screen.findByText('/repos/payments')
      expect(screen.getByRole('alert').textContent).toContain(correlation)
    } else expect(screen.queryByRole('alert')).toBeNull()
    expect(harness.calls.filter(call => call.endpoint === 'add')).toHaveLength(1)
  })

  it.each(['new', 'replacement'])('keeps a %s committed receipt when a pre-commit list arrives after reopening', async variant => {
    const harness = mount()
    renderPanel(harness)
    const open = () => fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const removeAndClose = async (index: number) => {
      open()
      await screen.findByText('/repos/payments')
      const finish = harness.holdEndpoint('remove')
      fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[index]!)
      fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      return finish
    }
    const commit = async (finish: () => void, correlation: string) => {
      harness.setFailure({ code: 'storage-unavailable', message: 'late', details: { committed: true, correlation } })
      await act(async () => { finish() })
      harness.setFailure(undefined)
    }
    const first = variant === 'replacement' ? await removeAndClose(1) : undefined
    const latest = await removeAndClose(0)
    if (first) {
      harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_A], limit: 16, count: 1 })
      await commit(first, '1ca05eed-d386-41d9-843e-5f8b3b0dcab7')
    }
    const finishList = harness.holdEndpoint('list')
    open()
    expect(rootsListing(harness)).toHaveLength(first ? 3 : 2)
    if (first) expect(screen.getByRole('alert').textContent).toContain('1ca05eed-d386-41d9-843e-5f8b3b0dcab7')
    const correlation = 'eeaf3575-2cb4-4f1e-8716-e5231a744a0c'
    const roots = first ? [] : [{ ...ROOT_B, ordinal: 1 }]
    harness.setView({ primaryRoot: '/repos/primary', roots, limit: 16, count: roots.length })
    await commit(latest, correlation)
    expect(screen.getByRole('alert').textContent).toContain(correlation)
    await act(async () => { finishList() })
    expect(screen.queryByRole('alert')?.textContent ?? '').toContain(correlation)
    expect(screen.queryByText('/repos/payments')).toBeNull()
    expect(screen.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.refreshRoots` }))
    await screen.findByText('/repos/primary')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('/repos/payments')).toBeNull()
    expect(screen.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(false)
    expect(rootsListing(harness)).toHaveLength(first ? 4 : 3)
    expect(harness.calls.filter(call => call.endpoint === 'remove')).toHaveLength(first ? 2 : 1)
  })

  it.each(['session-1', 'session-2'])('isolates a pending hero list for %s when the footer consumes a receipt', async sessionId => {
    const harness = mount({ heroOptions: true })
    renderPanel(harness)
    const footer = screen.getByRole('button', { name: /action.label/ })
    fireEvent.click(footer)
    await screen.findByText('/repos/payments')
    const finishRemove = harness.holdEndpoint('remove')
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    const same = sessionId === 'session-1'
    if (!same) harness.setView({ primaryRoot: '/repos/other', roots: [ROOT_C], limit: 16, count: 1 })
    const finishList = harness.holdEndpoint('list')
    const hero = renderHero(harness, { sessionId })
    fireEvent.click(within(hero.container).getByRole('button', { name: /action.label/ }))
    const pending = within(screen.getByRole('dialog'))
    const correlation = 'eeaf3575-2cb4-4f1e-8716-e5231a744a0c'
    harness.setFailure({ code: 'storage-unavailable', message: 'late', details: { committed: true, correlation } })
    await act(async () => { finishRemove() })
    expect(pending.queryByText(correlation) !== null).toBe(same)
    harness.setFailure(undefined)
    harness.setView({ primaryRoot: '/repos/primary', roots: [{ ...ROOT_B, ordinal: 1 }], limit: 16, count: 1 })
    fireEvent.click(footer)
    await screen.findByText('/repos/website')
    await act(async () => { finishList() })
    expect(pending.queryByText('/repos/payments')).toBeNull()
    expect(pending.queryByText('/repos/website')).toBeNull()
    expect(rootsListing(harness).map(call => call.payload.sessionId)).toEqual(['session-1', sessionId, 'session-1'])
    if (same) {
      expect(pending.getByRole('alert').textContent).toContain(correlation)
      expect(pending.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
      harness.setView({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0 })
      fireEvent.click(pending.getByRole('button', { name: `${NS}.panel.refreshRoots` }))
      await pending.findByText('/repos/primary')
      expect(pending.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(false)
      expect(rootsListing(harness)).toHaveLength(4)
    } else {
      expect(pending.getByText('/repos/swapped')).toBeTruthy()
    }
    expect(screen.getByText('/repos/website')).toBeTruthy()
    expect(screen.queryByText(correlation)).toBeNull()
    expect(harness.calls.filter(call => call.endpoint === 'remove')).toHaveLength(1)
  })

  it('retains a late uncertain receipt on the original Session through temporary unavailability', async () => {
    const harness = mount()
    renderPanel(harness)
    const open = () => fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    open()
    await screen.findByText('/repos/payments')
    harness.holdEndpoint('remove')
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    open()
    await screen.findByText('/repos/payments')
    const correlation = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
    harness.setFailure({ code: 'outcome-unknown', message: 'late', details: { correlation } })
    await act(async () => { harness.release() })
    expect(screen.getByRole('alert').textContent).toContain(correlation)
    const reload = () => fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.refreshRoots` }))
    harness.setFailure({ code: 'session-not-live', message: 'resuming' })
    reload()
    await screen.findByText(`${NS}.panel.noSession`)
    harness.setFailure(undefined)
    reload()
    await screen.findByText('/repos/payments')
    expect(screen.getByRole('alert').textContent).toContain(correlation)
    expect(screen.queryByRole('button', { name: `${NS}.panel.more` })).toBeNull()
    expect(harness.calls.filter(call => call.endpoint === 'remove')).toHaveLength(1)
  })

  it('discards the old wizard and clipboard feedback on a Session round trip', async () => {
    const harness = mount({ remoteForm: true })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    let reject!: (reason: Error) => void
    vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
    fireEvent.click(screen.getByTitle('/repos/primary'))
    act(() => { harness.setRemoteEnabled(true) })
    fireEvent.pointerEnter(screen.getByRole('button', { name: `${NS}.panel.add` }))
    fireEvent.click(await screen.findByText(`${NS}.panel.addRemote`))
    await screen.findByRole('dialog', { name: `${NS}.wizard.title` })
    act(() => { harness.setSession('session-2') })
    act(() => { harness.setSession('session-1') })
    await screen.findByText('/repos/payments')
    await act(async () => { reject(new Error('old clipboard')) })
    expect(screen.queryByRole('dialog', { name: `${NS}.wizard.title` })).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it.each(['success', 'failure', 'late', 'cleanup'])('protects an uncertain request during %s feedback', async variant => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    let release!: () => void
    const copy = () => fireEvent.click(screen.getByTitle('/repos/primary'))
    if (variant === 'late') {
      vi.mocked(navigator.clipboard.writeText).mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      copy()
    }
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    const correlation = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
    harness.setFailure({ code: 'outcome-unknown', message: 'host', details: { correlation } })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    await screen.findByText(correlation)
    harness.setFailure(undefined)
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_A], limit: 16, count: 1, worktreeCleanupCount: variant === 'cleanup' ? 1 : 0 })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.refreshRoots` }))
    await screen.findByText('/repos/payments')
    if (variant === 'failure') vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('clipboard refused'))
    if (variant === 'cleanup') expect(screen.queryByRole('button', { name: `${NS}.worktree.cleanupBatch` })).toBeNull()
    else await act(async () => { if (variant === 'late') release(); else copy() })
    expect(screen.getByRole('alert').textContent).toContain(correlation)
    expect(screen.queryByRole('button', { name: `${NS}.panel.more` })).toBeNull()
    expect(screen.getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
    expect(harness.calls.filter(call => call.endpoint === 'add')).toHaveLength(1)
  })

  it.each(['pending', 'returned', 'round-trip', 'upgrade'])('discards %s local consent on session switch', async stage => {
    let finish!: (path: string) => void
    const pick = new Promise<string>(resolve => { finish = resolve })
    const harness = mount({ pickDirectory: () => pick })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    const title = stage === 'upgrade' ? 'accessUpgradeTitle' : 'addTrustTitle'
    const modal = () => screen.queryByRole('dialog', { name: `${NS}.panel.${title}` })
    if (stage === 'upgrade') {
      fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[1]!)
      fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadWrite` }))
      expect(modal()).toBeTruthy()
    } else {
      fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
      if (stage === 'returned') {
        await act(async () => { finish('/repos/picked') })
        expect(modal()).toBeTruthy()
      }
    }
    act(() => { harness.setSession('session-2') })
    if (stage === 'round-trip') act(() => { harness.setSession('session-1') })
    await act(async () => { finish('/repos/picked') })
    expect(modal()).toBeNull()
    expect(harness.calls.some(call => ['add', 'setAccess'].includes(call.endpoint))).toBe(false)
  })

  it('keeps the trust dialog open when the host rejects the add', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })

    harness.setFailure({ code: 'missing', message: 'host prose' })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))

    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'add')).toBe(true) })
    expect(screen.getByRole('dialog', { name: `${NS}.panel.addTrustTitle` })).toBeTruthy()
  })

  it('sends nothing when the trust dialog is cancelled', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.aliasCancel` }))

    await waitFor(() => { expect(screen.queryByRole('dialog', { name: `${NS}.panel.addTrustTitle` })).toBeNull() })
    expect(harness.calls.some(call => call.endpoint === 'add')).toBe(false)
  })

  it('opens the hover dropdown only while the remote switch is on', async () => {
    const harness = mount({ remoteForm: true })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    // The switch reads ON: `+` is a menu opener inside its hover wrapper, not
    // the action itself — a plain click submits nothing.
    act(() => { harness.setRemoteEnabled(true) })
    const wrap = await waitFor(() => {
      const element = document.querySelector('.mrfw-addWrap') as HTMLElement | null
      expect(element).not.toBeNull()
      return element as HTMLElement
    })
    fireEvent.pointerEnter(within(wrap).getByRole('button', { name: `${NS}.panel.add` }))
    await screen.findByText(`${NS}.panel.addLocal`)
    expect(screen.getByText(`${NS}.panel.addRemote`)).toBeTruthy()
    expect(harness.calls.some(call => call.endpoint === 'add')).toBe(false)

    // The local entry runs the same staged flow the OFF-shape button runs.
    fireEvent.click(screen.getByText(`${NS}.panel.addLocal`))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    await waitFor(() => {
      expect(harness.calls.find(call => call.endpoint === 'add')?.payload).toEqual({
        sessionId: 'session-1',
        path: '/repos/picked',
      })
    })
  })

  it('drops the dropdown for a direct add button once the switch turns off', async () => {
    const harness = mount({ remoteForm: true })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    expect(document.querySelector('.mrfw-addWrap')).toBeNull()

    act(() => { harness.setRemoteEnabled(true) })
    await waitFor(() => { expect(document.querySelector('.mrfw-addWrap')).not.toBeNull() })
    act(() => { harness.setRemoteEnabled(false) })
    await waitFor(() => { expect(document.querySelector('.mrfw-addWrap')).toBeNull() })

    // OFF: `+` IS the action — a click stages the picked path directly.
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
  })

  it('reveals and copies a path from the row actions', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.reveal` })[0]!)
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'reveal')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'reveal')?.payload).toEqual({
      sessionId: 'session-1',
      entry: { ordinal: 1, id: 'a', path: '/repos/payments', addedAt: '2026-09-12T00:00:00.000Z' },
    })

    fireEvent.click(screen.getByTitle('/repos/payments'))
    await waitFor(() => { expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/repos/payments') })
    // The path region itself is the control: the copy button IS the path
    // text, and the success swaps its accessible name for the feedback window.
    await waitFor(() => { expect(screen.getByTitle('/repos/payments').getAttribute('aria-label')).toBe(`${NS}.panel.copied`) })
  })

  it('does not report an error when a reveal succeeds', async () => {
    // The host answers `{ revealed }` for this endpoint. Parsing that as a roots
    // view is what made every successful reveal paint a failure.
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.reveal` })[0]!)

    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'reveal')).toBe(true) })
    // No failure is painted, and the list survives a reveal untouched.
    await waitFor(() => { expect(screen.queryByRole('status')).toBeNull() })
    expect(screen.getByText('/repos/payments')).toBeTruthy()
    expect(harness.calls.filter(call => call.endpoint === 'list')).toHaveLength(1)
  })

  it('reports a reveal whose answer is not a reveal result', async () => {
    const harness = mount()
    harness.setRevealed({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.reveal` })[0]!)

    await waitFor(() => { expect(screen.getByRole('status').textContent).toContain(`${NS}.error.panel/bad-response`) })
  })

  it('reports a clipboard that refuses the copy', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('denied'))
    fireEvent.click(screen.getByTitle('/repos/payments'))

    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(`${NS}.error.copy-failed`) })
  })

  it.each(['switch', 'close', 'unmount'])('aborts pending removal on %s without replay', async variant => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    harness.holdEndpoint('remove')
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
    const signal = signals.get(harness.calls.find(call => call.endpoint === 'remove')!)
    expect(signal?.aborted).toBe(false)
    if (variant === 'switch') act(() => { harness.setSession('session-2') })
    else if (variant === 'close') fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    else cleanup()
    expect(signal?.aborted).toBe(true)
    if (variant === 'close') fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    if (variant !== 'unmount') await screen.findByText('/repos/payments')
    harness.setFailure({ code: 'storage-unavailable', message: 'late reply' })
    await act(async () => { harness.release() })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(harness.calls.filter(call => call.endpoint === 'remove')).toHaveLength(1)
  })

  it('disables the row actions while a mutation is in flight', async () => {
    // The hold gate keeps the remove's channel call pending, which is the only
    // way to observe the busy window deterministically.
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    harness.holdNextCall()
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.remove` })[0]!)
    expect(harness.calls.some(call => call.endpoint === 'remove')).toBe(true)
    // The menu closed on selection; the row's icon actions carry the busy state.
    expect(screen.getAllByRole('button', { name: `${NS}.panel.reveal` })[0]?.getAttribute('aria-disabled')).toBe('true')

    harness.release()
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: `${NS}.panel.reveal` })[0]).toHaveProperty('disabled', false)
    })
  })

  it('closes on Escape and keeps Tab cycling inside the dialog', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    // Shift-Tab from the first focusable element wraps to the last one: the
    // dialog is modal, so Tab must not escape into the sidebar behind it.
    const dialog = screen.getByRole('dialog')
    const focusable = dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input')
    focusable[0]!.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(focusable[focusable.length - 1])

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('lets the nested upgrade modal keep its own Tab while it is open', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[1]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadWrite` }))
    const upgradeDialog = screen.getByRole('dialog', { name: `${NS}.panel.accessUpgradeTitle` })

    // The confirmation's buttons live outside `dialogRef` (the Modal portals
    // to document.body) but still bubble keys through the dialog's React
    // tree. A Tab must reach the modal's own focus handling — the parent
    // trap would otherwise steal focus to a control behind the modal.
    const modalButton = upgradeDialog.querySelector('button')!
    modalButton.focus()
    fireEvent.keyDown(modalButton, { key: 'Tab' })
    expect(upgradeDialog.contains(document.activeElement)).toBe(true)
  })

  it('renders a redirected root as its own state', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_C], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByText(`${NS}.state.redirected`)).toBeTruthy() })
  })

  it('localizes a failure by its code instead of showing host prose', async () => {
    const harness = mount()
    harness.setFailure({ code: 'nested', message: 'host prose the panel must not show' })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(`${NS}.error.nested`) })
    expect(screen.queryByText(/host prose/)).toBeNull()
  })

  it('shows internal host error details for diagnosis', async () => {
    const harness = mount()
    harness.setFailure({ code: 'panel/internal', message: 'cannot get property "sessions" without inject' })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('cannot get property "sessions" without inject')
    })
  })

  it('falls back to the generic message for a code this build does not know', async () => {
    const harness = mount()
    harness.setFailure({ code: 'brand/new-code', message: 'unexpected' })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    // The unknown code still earns its host detail: the generic key alone
    // would say nothing about what actually failed.
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(`${NS}.error.fallback (unexpected)`)
    })
  })

  it('shows the store failure the host reported', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0, unavailable: 'multi_root_workspace: file is not valid JSON' })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))

    await waitFor(() => {
      expect(screen.getByText(/file is not valid JSON/)).toBeTruthy()
    })
  })

  it('shows an access badge per root and sends the Add row selector with the request', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    // ROOT_A is read-write, ROOT_B is read-only: both carry a badge. The
    // badge rides inside the name line, next to the display name — not in
    // the action cluster.
    const badges = () => Array.from(document.querySelectorAll('.mrfw-accessBadge')).map(node => node.textContent)
    expect(badges()).toEqual([`${NS}.access.readWrite`, `${NS}.access.readOnly`])
    expect(document.querySelector('.mrfw-accessBadge [data-icon="workspace-write"]')).not.toBeNull()
    expect(document.querySelector('.mrfw-accessBadge [data-icon="read-only"]')).not.toBeNull()
    expect(document.querySelectorAll('.mrfw-rootName .mrfw-accessBadge').length).toBe(2)

    // Every path is its own copy control — the primary row's too: a
    // borderless button painting as text, with the hover-revealed icon inside
    // it — no standalone copy action anywhere.
    const pathCopies = Array.from(document.querySelectorAll('.mrfw-pathCopy'))
    expect(pathCopies.length).toBe(3)
    expect(pathCopies[0]?.textContent).toContain('/repos/primary')
    expect(pathCopies[1]?.textContent).toContain('/repos/payments')
    expect(pathCopies[1]?.querySelector('.mrfw-pathCopyIcon')).toBeTruthy()

    // The trust dialog's selector defaults to inherit; choosing read-only goes
    // into the same `add` request the path does. The picker is the host's
    // anchored Menu — a trigger named by its current label, rows by their text.
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    const dialog = await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.accessInherit` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadOnly` }))
    fireEvent.click(within(dialog).getByRole('button', { name: `${NS}.panel.addConfirm` }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'add')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'add')?.payload).toEqual({
      sessionId: 'session-1',
      path: '/repos/picked',
      access: 'read-only',
    })
  })

  it('keeps combined root permissions and tool caps without the introductory permission copy', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', mode: 'danger-full-access', cappedTools: ['bash'],
      roots: [{ ...ROOT_A, access: 'inherit', effectiveAccess: 'full-access' }], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByText('/repos/payments')
    expect(screen.queryByText(/panel.subtitle|panel.mode|mode.danger-full-access/)).toBeNull()
    expect(document.querySelector('.mrfw-accessBadge')?.textContent)
      .toBe(`${NS}.access.inherit（${NS}.effective.full-access）`)
    expect(screen.getByText(/panel.toolCaps/)).toBeTruthy()
  })

  it('keeps the re-register route open at the root limit, and it sends no access', async () => {
    const harness = mount()
    // count >= limit: a full store, one of whose records is withheld.
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_A, ROOT_B], limit: 2, count: 2 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })

    // The NEW-add control stays refused at the limit (the button even relabels
    // itself to explain the refusal)…
    expect(screen.getByRole('button', { name: `${NS}.panel.limitReached` })).toHaveProperty('disabled', true)

    // …but a withheld row keeps its re-register action: a revive consumes no
    // slot and the host accepts it at or above the limit. The request names
    // the stored path and NO access, so the record's level is preserved
    // (ROOT_B is read-only) instead of silently widened.
    const reRegister = screen.getByRole('button', { name: `${NS}.panel.reRegister` })
    expect(reRegister).toHaveProperty('disabled', false)
    fireEvent.click(reRegister)
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'add')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'add')?.payload).toEqual({
      sessionId: 'session-1',
      path: '/repos/website',
    })
  })

  it('stacks the root-limit hint on its own line above the footer controls', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_A, ROOT_B], limit: 2, count: 2 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })

    const footer = document.querySelector('.mrfw-actions') as HTMLElement
    const hint = footer.firstElementChild as HTMLElement
    // The hint owns the footer's first line; it is not a control wedged between
    // the add button and the worktree satellite.
    expect(hint.className).toContain('mrfw-actionsNote')
    expect(hint.textContent).toBe(`${NS}.panel.limitReached`)
    const add = screen.getByRole('button', { name: `${NS}.panel.limitReached` })
    expect(hint.contains(add)).toBe(false)
    // Everything after the hint is still one of the original controls, in order.
    // The add menu wraps its anchor in a span (the real primitive wraps every
    // anchor in one), so the row counts it by the button inside rather than by
    // a flattened tag name.
    expect(Array.from(footer.children).slice(1).every(element => element.tagName === 'BUTTON'
      || element.tagName === 'INPUT'
      || (element.tagName === 'SPAN' && element.querySelector('button') !== null))).toBe(true)
  })

  it('flips a root to read-only without asking, and renders the host answer', async () => {
    const harness = mount()
    const confirm = vi.spyOn(window, 'confirm')
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadOnly` }))
    // A downgrade widens nothing, so it never confirms — not even the modal.
    expect(confirm).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog', { name: `${NS}.panel.accessUpgradeTitle` })).toBeNull()
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'setAccess')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'setAccess')?.payload).toEqual({
      sessionId: 'session-1',
      entry: { ordinal: 1, id: 'a', path: '/repos/payments', addedAt: '2026-09-12T00:00:00.000Z' },
      access: 'read-only',
    })
  })

  it('confirms an upgrade to read-write and paints the host-returned view only', async () => {
    const harness = mount()
    const confirm = vi.spyOn(window, 'confirm')
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })

    // ROOT_B is read-only: upgrading it is a grant, so it asks first — in a
    // dialog layered on this one, never through window.confirm.
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[1]!)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadWrite` }))
    expect(confirm).not.toHaveBeenCalled()
    const upgradeDialog = screen.getByRole('dialog', { name: `${NS}.panel.accessUpgradeTitle` })
    expect(upgradeDialog).toBeTruthy()
    // Cancelled: the layer closes and no channel call at all.
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.aliasCancel` }))
    await waitFor(() => { expect(screen.queryByRole('dialog', { name: `${NS}.panel.accessUpgradeTitle` })).toBeNull() })
    expect(harness.calls.some(call => call.endpoint === 'setAccess')).toBe(false)

    // The host answers a view where B is now writable; the panel must paint
    // THAT answer, not an optimistic local flip.
    const upgradedB: RootView = { ...ROOT_B, access: 'read-write', state: 'available' }
    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[1]!)
    harness.setView({ primaryRoot: '/repos/primary', roots: [ROOT_A, upgradedB], limit: 16, count: 2 })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadWrite` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessUpgradeDo` }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'setAccess')).toBe(true) })
    expect(harness.calls.find(call => call.endpoint === 'setAccess')?.payload).toEqual({
      sessionId: 'session-1',
      entry: { ordinal: 2, id: 'b', path: '/repos/website', addedAt: '2026-09-12T00:00:00.000Z' },
      access: 'read-write',
    })
    await waitFor(() => {
      expect(Array.from(document.querySelectorAll('.mrfw-accessBadge')).map(node => node.textContent))
        .toEqual([`${NS}.access.readWrite`, `${NS}.access.readWrite`])
    })
  })

  it('confirms fixed read-write changing to Full-access inheritance before sending the mutation', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', mode: 'danger-full-access', roots: [ROOT_A], limit: 16, count: 1 })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/payments')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessInherit` }))
    expect(screen.getByRole('dialog', { name: `${NS}.panel.accessUpgradeTitle` })).toBeTruthy()
    expect(harness.calls.some(call => call.endpoint === 'setAccess')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessUpgradeDo` }))
    await waitFor(() => { expect(harness.calls.find(call => call.endpoint === 'setAccess')?.payload.access).toBe('inherit') })
  })

  it('localizes a refused upgrade instead of flipping the badge', async () => {
    const harness = mount()
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })

    fireEvent.click(screen.getAllByRole('button', { name: `${NS}.panel.more` })[1]!)
    harness.setFailure({ code: 'root-unavailable', message: 'host prose' })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessReadWrite` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.accessUpgradeDo` }))

    await waitFor(() => { expect(screen.getByRole('status').textContent).toBe(`${NS}.error.root-unavailable`) })
    // The badge still says what the last host view said.
    expect(document.querySelectorAll('.mrfw-accessBadge')[1]?.textContent).toBe(`${NS}.access.readOnly`)
  })

  it('renders a working entry without any panel client (no Connection in this surface)', async () => {
    const registrations: Registration[] = []
    const ctx = {
      effect: (callback: () => unknown) => { callback(); return () => {} },
      inject: () => () => {},
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      slots: {
        inject: (_name: string, callback: () => unknown) => { callback(); return () => {} },
        register: (options: Registration['options'], component: () => unknown) => {
          registrations.push({ options, component })
          return () => {}
        },
      },
      get: () => undefined,
    }
    client.apply(ctx as never)
    const footer = registrations.find(item => item.options.name === 'sidebar.footer.action')!
    render(createElement(footer.component as never))

    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByRole('status')).toBeTruthy() })
  })
})

/**
 * Render the footer action (or the compact Files launcher) against a
 * recording panel client. The controller is returned so the spec can drive
 * the external open path the workspace menu uses.
 * @param options - omit the owner wiring for the compact launcher.
 */
function renderFoldersAction(options: { owner?: boolean; compact?: boolean; pickDirectory?: () => Promise<string> } = {}): {
  readonly calls: Call[]
  readonly controller: ReturnType<typeof createWorkspaceFoldersDialogController>
} {
  const calls: Call[] = []
  const view: RootsView = { primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0 }
  const panel = {
    call: async (endpoint: string, payload: PanelRequest) => {
      calls.push({ channel: PANEL_CHANNEL, endpoint, payload })
      return view
    },
  }
  const controller = createWorkspaceFoldersDialogController()
  render(createElement(WorkspaceFoldersAction, {
    panel: panel as never,
    pickDirectory: options.pickDirectory,
    t: (key: string) => `${NS}.${key}`,
    sessionId: () => 'session-1',
    ...(options.owner === false ? {} : { dialogController: controller, dialogOwner: true }),
    ...(options.compact === true ? { compact: true } : {}),
  }))
  return { calls, controller }
}

describe('the workspace-folders dialog controller', () => {
  it('rejects opens until an owner registers, then delegates to it', () => {
    const controller = createWorkspaceFoldersDialogController()
    expect(controller.available.getSnapshot()).toBe(false)
    expect(controller.open('s1')).toBe(false)
    const opened: (string | undefined)[] = []
    const release = controller.registerOwner((id) => { opened.push(id) })
    expect(controller.available.getSnapshot()).toBe(true)
    expect(controller.open('s1')).toBe(true)
    expect(opened).toEqual(['s1'])
    release()
    expect(controller.available.getSnapshot()).toBe(false)
    expect(controller.open('s2')).toBe(false)
  })

  it('keeps a newer owner when the replaced owner deregisters', () => {
    const controller = createWorkspaceFoldersDialogController()
    const first: string[] = []
    const second: string[] = []
    const releaseFirst = controller.registerOwner((id) => { first.push(id ?? '<current>') })
    controller.registerOwner((id) => { second.push(id ?? '<current>') })
    releaseFirst()
    expect(controller.available.getSnapshot()).toBe(true)
    expect(controller.open('s1')).toBe(true)
    expect(first).toEqual([])
    expect(second).toEqual(['s1'])
  })

  it('reports a throwing owner as "not opened" and stays available', () => {
    const controller = createWorkspaceFoldersDialogController()
    controller.registerOwner(() => { throw new Error('boom') })
    expect(controller.open('s1')).toBe(false)
    expect(controller.available.getSnapshot()).toBe(true)
  })
})

describe('the footer-owned dialog and external opens', () => {
  it('opens and closes the dialog from the footer button as before', async () => {
    const { calls } = renderFoldersAction()
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByRole('dialog')
    await waitFor(() => {
      expect(calls[0]).toMatchObject({ endpoint: 'list', payload: { sessionId: 'session-1' } })
    })
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.close` }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  })

  it('opens the dialog pinned to the session an external caller names', async () => {
    const { calls, controller } = renderFoldersAction()
    act(() => { expect(controller.open('session-9')).toBe(true) })
    await screen.findByRole('dialog')
    await waitFor(() => {
      expect(calls.some(call => call.endpoint === 'list' && call.payload.sessionId === 'session-9')).toBe(true)
    })
  })

  it('adopts a new target while the dialog is already open', async () => {
    const { calls, controller } = renderFoldersAction()
    act(() => { expect(controller.open('session-9')).toBe(true) })
    await waitFor(() => {
      expect(calls.some(call => call.endpoint === 'list' && call.payload.sessionId === 'session-9')).toBe(true)
    })
    act(() => { expect(controller.open('session-10')).toBe(true) })
    await waitFor(() => {
      expect(calls.some(call => call.endpoint === 'list' && call.payload.sessionId === 'session-10')).toBe(true)
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('drops the old trust prompt when an external caller retargets the open dialog', async () => {
    const { calls, controller } = renderFoldersAction({ pickDirectory: async () => '/repos/first' })
    act(() => { controller.open('session-9') })
    await screen.findByText('/repos/primary')
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.add` }))
    await screen.findByRole('dialog', { name: `${NS}.panel.addTrustTitle` })
    act(() => { controller.open('session-10') })
    await waitFor(() => expect(calls.at(-1)?.payload.sessionId).toBe('session-10'))
    expect(screen.queryByRole('dialog', { name: `${NS}.panel.addTrustTitle` })).toBeNull()
    expect(calls.every(call => call.endpoint === 'list')).toBe(true)
  })

  it('clears the pinned target when the dialog closes', async () => {
    const { calls, controller } = renderFoldersAction()
    act(() => { expect(controller.open('session-9')).toBe(true) })
    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.close` }))
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByRole('dialog')
    await waitFor(() => {
      expect(calls.some(call => call.endpoint === 'list' && call.payload.sessionId === 'session-1')).toBe(true)
    })
  })

  it('makes the controller unavailable again when the footer unmounts', () => {
    const { controller } = renderFoldersAction()
    expect(controller.available.getSnapshot()).toBe(true)
    cleanup()
    expect(controller.available.getSnapshot()).toBe(false)
  })

  it('does not register the compact Files launcher as a dialog owner', async () => {
    const { calls, controller } = renderFoldersAction({ owner: false, compact: true })
    expect(controller.available.getSnapshot()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: `${NS}.action.title` }))
    await screen.findByRole('dialog')
    await waitFor(() => {
      expect(calls[0]).toMatchObject({ endpoint: 'list', payload: { sessionId: 'session-1' } })
    })
  })
})

describe('the panel copy', () => {
  it('keeps every shipped copy in the source of truth for the bundle', () => {
    // The dictionaries live in the host-visible source tree so both the spec and
    // the bundle read one definition; one module per language keeps a
    // translation reviewable on its own.
    const zhSource = readFileSync(join(REPO_ROOT, 'src/client/locales/zh.ts'), 'utf8')
    const enSource = readFileSync(join(REPO_ROOT, 'src/client/locales/en.ts'), 'utf8')
    expect(zhSource).toContain(zh['panel.title'])
    expect(enSource).toContain(en['panel.title'])
    expect(Object.keys(zh).length).toBeGreaterThan(20)
  })
})

it.each([
  ['/repos/primary', '/repos/primary', 'primary'],
  ['/repos/primary/src/nested', '/repos/primary', 'primary'],
  ['/repos/payments', '/repos/payments', 'payments'],
  ['/repos/payments/src/nested', '/repos/payments', 'payments'],
  ['/repos/payments-other', undefined, undefined],
  ['/unregistered/current', undefined, undefined],
  [undefined, undefined, undefined],
])('tags the listed root containing the Agent cwd %s', async (effectiveCwd, expectedPath, expectedName) => {
  const harness = mount()
  harness.setView({ primaryRoot: '/repos/primary', ...(effectiveCwd === undefined ? {} : { effectiveCwd }), roots: [ROOT_A], limit: 16, count: 1 })
  renderPanel(harness)
  fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
  await waitFor(() => { expect(screen.getByText('/repos/primary')).toBeDefined() })
  const tag = screen.queryByText(`${NS}.panel.currentAgentCwd`)
  if (expectedPath === undefined) {
    expect(tag).toBeNull()
  } else {
    expect(tag?.closest('.mrfw-rootText')?.querySelector('.mrfw-rootNameText')?.textContent).toBe(expectedName)
    expect(tag?.closest('.mrfw-rootText')?.querySelector('.mrfw-rootPath')?.textContent).toBe(expectedPath)
    expect(document.querySelectorAll('.mrfw-cwdTag')).toHaveLength(1)
  }
  expect(screen.queryByText(`${NS}.panel.cwdNote`)).toBeNull()
  expect(harness.calls[0]?.payload).toEqual({ sessionId: 'session-1' })
  fireEvent.click(screen.getByTitle('/repos/primary'))
  await waitFor(() => { expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/repos/primary') })
})

it('matches Windows cwd paths with mixed separators and casing', async () => {
  const harness = mount()
  harness.setView({ primaryRoot: 'C:/repos/primary', effectiveCwd: 'd:/REPOS/payments/src/',
    roots: [{ ...ROOT_A, path: 'D:\\repos\\payments' }], limit: 16, count: 1 })
  renderPanel(harness)
  fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
  const tag = await screen.findByText(`${NS}.panel.currentAgentCwd`)
  expect(tag.closest('.mrfw-rootName')?.textContent).toContain('payments')
})

it('ignores a response belonging to the previous session after catalog selection changes', async () => {
  const harness = mount()
  harness.holdNextCall()
  renderPanel(harness)
  fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
  await waitFor(() => { expect(rootsListing(harness)).toHaveLength(1) })
  harness.setView({ primaryRoot: '/repos/second', effectiveCwd: '/repos/second/src', roots: [], limit: 16, count: 0 })
  act(() => { harness.setSession('session-2') })
  await waitFor(() => { expect(screen.getByText('/repos/second')).toBeDefined() })
  harness.release()
  await waitFor(() => { expect(rootsListing(harness)).toHaveLength(2) })
  expect(screen.queryByText('/repos/primary')).toBeNull()
  expect(rootsListing(harness)[1]?.payload).toEqual({ sessionId: 'session-2' })
})

it('offers re-register only for a missing root and explains a redirected one', async () => {
  const harness = mount()
  harness.setView({ primaryRoot: '/repos/primary', roots: [
    ROOT_B,
    ROOT_C,
    { ...ROOT_A, ordinal: 3, id: 'd', path: '/repos/broken', state: 'invalid', detail: 'unusable' },
  ], limit: 16, count: 3 })
  renderPanel(harness)
  fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
  await waitFor(() => { expect(screen.getByText('/repos/website')).toBeTruthy() })
  // Exactly one re-register button — for the missing row. The redirected row
  // shows the inline hint instead, and the invalid row offers neither.
  expect(screen.getAllByRole('button', { name: `${NS}.panel.reRegister` })).toHaveLength(1)
  expect(screen.getByText(`${NS}.panel.redirectedHint`)).toBeTruthy()
  expect(screen.getByText(`${NS}.state.invalid`)).toBeTruthy()
})


describe('the remote-environment section', () => {
  const ENDPOINT: RemoteEndpointView = {
    environmentId: 'build',
    rootId: 'app',
    path: '/srv/root',
    platform: 'linux',
    target: 'ssh://deploy@build.example:2222',
    state: 'unregistered',
    actions: ['read', 'write', 'exec'],
    transfers: [{ direction: 'import', environmentId: 'local', rootId: 'primary' }],
    capabilities: { read: false, write: false, exec: false, receive: false, send: false },
    reason: 'remote-unregistered',
  }
  const ENDPOINT_LOCATION = 'ssh://deploy@build.example:2222/srv/root'

  it('hides the section entirely while the control plane is disabled and issues no remote action', async () => {
    const harness = mount()
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal', status: { state: 'disabled' }, endpoints: [] })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'remotes')).toBe(true) })
    // `disabled` is the operator's switch being off, not a failure: the whole
    // section is suppressed rather than explained as unavailable.
    expect(screen.queryByText(`${NS}.panel.remoteList`)).toBeNull()
    expect(screen.queryByText(/panel.remoteUnavailable/)).toBeNull()
    expect(harness.calls.filter(call => call.endpoint === 'addRemote' || call.endpoint === 'removeRemote')).toHaveLength(0)
    // The listing is session-addressed and carries nothing else.
    const listing = harness.calls.find(call => call.endpoint === 'remotes')
    expect(listing?.payload).toEqual({ sessionId: 'session-1' })
  })

  it('still explains a degraded control plane that is not disabled', async () => {
    const harness = mount()
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal', status: { state: 'config-invalid', reason: 'bad personal configuration' }, endpoints: [] })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText(`${NS}.panel.remoteList`)).toBeTruthy() })
    expect(screen.getByText(/panel.remoteUnavailable/)).toBeTruthy()
    expect(harness.calls.filter(call => call.endpoint === 'addRemote' || call.endpoint === 'removeRemote')).toHaveLength(0)
  })

  it('registers a personal SSH endpoint and renders its new state', async () => {
    const harness = mount()
    harness.setRemotes({
      primaryRoot: '/repos/primary',
      mode: 'workspace-write',
      custodyMode: 'personal',
      status: { state: 'ready' },
      endpoints: [ENDPOINT],
    })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(screen.getByText(ENDPOINT_LOCATION)).toBeTruthy() })
    const remoteRow = screen.getByText(ENDPOINT_LOCATION).closest('.mrfw-row') as HTMLElement
    const text = remoteRow.querySelector('.mrfw-rootText')!
    expect([...text.children].map(element => element.className)).toEqual(['mrfw-rootName', 'mrfw-rootPath mrfw-pathCopy'])
    expect([...text.children[0]!.children].map(element => [element.className, element.textContent])).toEqual([
      ['mrfw-rootNameText', 'root'],
      ['mrfw-cwdTag', 'build'],
      ['mrfw-accessBadge', `${NS}.panel.remoteNoCapabilities`],
    ])
    expect(within(remoteRow).getByTitle(`${NS}.remote.state.unregistered`)).toBeTruthy()
    expect(screen.queryByRole('button', { name: `${NS}.panel.remoteRegister` })).toBeNull()
    fireEvent.click(within(remoteRow).getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remoteRegister` }))
    await waitFor(() => {
      expect(harness.calls.some(call => call.endpoint === 'addRemote')).toBe(true)
    })
    expect(harness.calls.find(call => call.endpoint === 'addRemote')?.payload)
      .toEqual({ sessionId: 'session-1', environmentId: 'build', rootId: 'app' })
    await waitFor(() => { expect(screen.getByTitle(`${NS}.remote.state.registered`)).toBeTruthy() })
    expect(screen.queryByRole('button', { name: `${NS}.panel.remoteRemove` })).toBeNull()
    fireEvent.click(within(remoteRow).getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remoteRemove` }))
    // Personal custody removes the whole row: the confirm says the binding
    // goes too, not the registration-only copy of the deployment path.
    const confirm = await screen.findByRole('dialog', { name: `${NS}.panel.remoteRemove` })
    expect(within(confirm).getByText(`${NS}.panel.remoteConfirmRemoveBound`)).toBeTruthy()
    expect(harness.calls.some(call => call.endpoint === 'removeRemote')).toBe(false)
    // The confirm-delete button shares the SSH buttons' danger styling.
    const deleteButton = within(confirm).getByRole('button', { name: `${NS}.ssh.confirmDelete` })
    expect(deleteButton.className).toContain('mrfw-sshDanger')
    expect(deleteButton.className).toContain('mrfw-sshButton')
    fireEvent.click(deleteButton)
    // Registration first, then the CAS binding removal, then a fresh list —
    // and the row is gone rather than parked on "unregistered".
    await waitFor(() => { expect(screen.queryByText(ENDPOINT_LOCATION)).toBeNull() })
    const sequence = harness.calls.map(call => call.endpoint)
      .filter(endpoint => endpoint === 'removeRemote' || endpoint === 'sshState' || endpoint === 'sshBindingRemove')
    expect(sequence).toEqual(['removeRemote', 'sshState', 'sshBindingRemove'])
    expect(harness.calls.find(call => call.endpoint === 'removeRemote')?.payload)
      .toEqual({ sessionId: 'session-1', environmentId: 'build', rootId: 'app' })
    expect(harness.calls.find(call => call.endpoint === 'sshBindingRemove')?.payload)
      .toEqual({ sessionId: 'session-1', revision: 7, environmentId: 'build', rootId: 'app' })
    expect(harness.calls.at(-1)?.endpoint).toBe('remotes')
  })

  it.each(['removeRemote', 'sshState'])('stops unbinding after a session change during %s', async endpoint => {
    const harness = mount()
    harness.setRemotes({
      primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal',
      status: { state: 'ready' }, endpoints: [{ ...ENDPOINT, state: 'registered' }],
    })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const row = (await screen.findByText(ENDPOINT_LOCATION)).closest('.mrfw-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remoteRemove` }))
    const confirm = await screen.findByRole('dialog', { name: `${NS}.panel.remoteRemove` })
    harness.holdEndpoint(endpoint)
    fireEvent.click(within(confirm).getByRole('button', { name: `${NS}.ssh.confirmDelete` }))
    const pending = () => harness.calls.find(call => call.endpoint === endpoint)
    await waitFor(() => expect(pending()).toBeDefined())
    const signal = signals.get(pending()!)
    expect(signal?.aborted).toBe(false)
    act(() => { harness.setSession('session-2') })
    expect(signal?.aborted).toBe(true)
    await act(async () => { harness.release() })
    expect(harness.calls.some(call => call.endpoint === 'sshBindingRemove')).toBe(false)
    if (endpoint === 'removeRemote') expect(harness.calls.some(call => call.endpoint === 'sshState')).toBe(false)
  })

  it('removes an unregistered personal row by dropping only its binding', async () => {
    const harness = mount()
    harness.setRemotes({
      primaryRoot: '/repos/primary',
      mode: 'workspace-write',
      custodyMode: 'personal',
      status: { state: 'ready' },
      endpoints: [ENDPOINT],
    })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const remoteRow = (await screen.findByText(ENDPOINT_LOCATION)).closest('.mrfw-row') as HTMLElement
    fireEvent.click(within(remoteRow).getByRole('button', { name: `${NS}.panel.more` }))
    // The menu still offers registration, and below it the row's removal —
    // the only cleanup an unregistered ("待绑定") row has.
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('button', { name: `${NS}.panel.remoteRegister` })).toBeTruthy()
    fireEvent.click(within(menu).getByRole('button', { name: `${NS}.panel.remoteRemove` }))
    const confirm = await screen.findByRole('dialog', { name: `${NS}.panel.remoteRemove` })
    expect(within(confirm).getByText(`${NS}.panel.remoteConfirmRemoveBound`)).toBeTruthy()
    fireEvent.click(within(confirm).getByRole('button', { name: `${NS}.ssh.confirmDelete` }))
    await waitFor(() => { expect(screen.queryByText(ENDPOINT_LOCATION)).toBeNull() })
    // Nothing was ever registered, so there is no `removeRemote` to skip —
    // the flow is state read, CAS binding removal, fresh list.
    expect(harness.calls.some(call => call.endpoint === 'removeRemote')).toBe(false)
    const sequence = harness.calls.map(call => call.endpoint)
      .filter(endpoint => endpoint === 'sshState' || endpoint === 'sshBindingRemove')
    expect(sequence).toEqual(['sshState', 'sshBindingRemove'])
    expect(harness.calls.find(call => call.endpoint === 'sshBindingRemove')?.payload)
      .toEqual({ sessionId: 'session-1', revision: 7, environmentId: 'build', rootId: 'app' })
    expect(harness.calls.at(-1)?.endpoint).toBe('remotes')
  })

  it('copies a remote workspace target through the shared row control', async () => {
    const harness = mount()
    harness.setRemotes({
      primaryRoot: '/repos/primary',
      mode: 'workspace-write',
      custodyMode: 'personal',
      status: { state: 'ready' },
      endpoints: [ENDPOINT],
    })
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const path = await screen.findByText(ENDPOINT_LOCATION)
    const remoteRow = path.closest('.mrfw-row') as HTMLElement
    fireEvent.click(remoteRow.querySelector('.mrfw-pathCopy') as HTMLElement)
    await waitFor(() => { expect(navigator.clipboard.writeText).toHaveBeenCalledWith(ENDPOINT_LOCATION) })
    // The shared control swaps its accessible name after a successful copy.
    expect(remoteRow.querySelector('.mrfw-pathCopy')?.getAttribute('aria-label')).toBe(`${NS}.panel.copied`)
  })

  it('drops a remote answer that belongs to the previous session', async () => {
    const harness = mount()
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal', status: { state: 'disabled' }, endpoints: [] })
    harness.holdEndpoint('remotes')
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'remotes')).toBe(true) })
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal', status: { state: 'ready' }, endpoints: [ENDPOINT] })
    act(() => { harness.setSession('session-2') })
    await waitFor(() => { expect(screen.getByText(ENDPOINT_LOCATION)).toBeTruthy() })
    harness.release()
    await new Promise<void>(resolve => { setTimeout(resolve, 20) })
    // The late disabled answer must not replace the new session's view.
    expect(screen.queryByText(/panel.remoteUnavailable/)).toBeNull()
    expect(screen.getByText(ENDPOINT_LOCATION)).toBeTruthy()
  })

  it('refreshes remote settings after an in-flight registration completes', async () => {
    const harness = mount({ remoteForm: true })
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal',
      status: { state: 'ready' }, endpoints: [ENDPOINT] })
    harness.holdEndpoint('addRemote')
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const row = (await screen.findByText(ENDPOINT_LOCATION)).closest('.mrfw-row') as HTMLElement
    fireEvent.click(within(row).getByRole('button', { name: `${NS}.panel.more` }))
    fireEvent.click(await screen.findByRole('button', { name: `${NS}.panel.remoteRegister` }))
    const reads = () => harness.calls.filter(call => call.endpoint === 'remotes').length
    const before = reads()
    act(() => { harness.setRemoteEnabled(true) })
    expect(reads()).toBe(before)
    await act(async () => { harness.release() })
    await screen.findByTitle(`${NS}.remote.state.registered`)
    expect(reads()).toBe(before + 1)
  })

  it('submits one registration per click while the request is in flight', async () => {
    const harness = mount()
    harness.setRemotes({ primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal', status: { state: 'ready' }, endpoints: [ENDPOINT] })
    harness.holdEndpoint('addRemote')
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    const row = (await screen.findByText(ENDPOINT_LOCATION)).closest('.mrfw-row') as HTMLElement
    const more = within(row).getByRole('button', { name: `${NS}.panel.more` })
    fireEvent.click(more)
    const register = await screen.findByRole('button', { name: `${NS}.panel.remoteRegister` })
    fireEvent.click(register)
    await waitFor(() => { expect(harness.calls.some(call => call.endpoint === 'addRemote')).toBe(true) })
    const pending = within(row).getByRole('button', { name: `${NS}.panel.more` })
    expect(pending.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(pending)
    harness.release()
    await waitFor(() => { expect(screen.getByTitle(`${NS}.remote.state.registered`)).toBeTruthy() })
    expect(harness.calls.filter(call => call.endpoint === 'addRemote')).toHaveLength(1)
  })
})


describe('the shared dialog across the four entries', () => {
  // Whatever opened it, the panel is identical: the overlay portals to
  // document.body — transform/backdrop-filter on the dockkit panes would
  // clip a fixed overlay rendered beside the trigger — and every entry
  // forwards the same dependency bundle, so the remote section and the
  // worktree cleanup affordance appear from each trigger.
  const READY: RemotesView = {
    primaryRoot: '/repos/primary', mode: 'workspace-write', custodyMode: 'personal',
    status: { state: 'ready' }, endpoints: [],
  }
  const overlay = (): Element | null => document.body.querySelector(':scope > .mrfw-overlay')
  const expectSharedSections = async (): Promise<void> => {
    await waitFor(() => { expect(screen.getByText(`${NS}.panel.remoteList`)).toBeTruthy() })
    expect(screen.getByRole('button', { name: `${NS}.worktree.cleanupBatch` })).toBeTruthy()
  }

  it('portals the footer dialog to document.body with the shared sections', async () => {
    const harness = mount()
    harness.setView({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0, worktreeCleanupCount: 1 })
    harness.setRemotes(READY)
    renderPanel(harness)
    fireEvent.click(screen.getByRole('button', { name: /action.label/ }))
    await screen.findByRole('dialog')
    expect(overlay()?.parentElement).toBe(document.body)
    await expectSharedSections()
  })

  it('portals the footer-owned dialog opened through the workspace-menu controller', async () => {
    const { controller } = renderFoldersAction()
    act(() => { expect(controller.open('session-9')).toBe(true) })
    await screen.findByRole('dialog')
    expect(overlay()?.parentElement).toBe(document.body)
  })

  it('portals the Files compact launcher dialog to document.body', async () => {
    const harness = mount({ filesActions: true })
    const registration = harness.registrations.find(item => item.options.name === 'sidebar.right.tab.files.actions')!
    render(createElement(registration.component as never))
    fireEvent.click(screen.getByRole('button', { name: /action.title/ }))
    await screen.findByRole('dialog')
    expect(overlay()?.parentElement).toBe(document.body)
  })

  it('portals the Files root-switcher dialog with the shared sections', async () => {
    const harness = mount({ filesActions: true })
    harness.setView({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0, worktreeCleanupCount: 1 })
    harness.setRemotes(READY)
    const registration = harness.registrations.find(item => item.options.name === 'sidebar.right.tab.files.actions')!
    render(createElement(registration.component as never, { absolutePath: '/repos/primary', sessionId: 'session-1' }))
    fireEvent.click(document.querySelector('.mrfw-rootSwitchBtn')!)
    fireEvent.click(await screen.findByRole('button', { name: `${NS}.switcher.manage` }))
    await screen.findByRole('dialog')
    expect(overlay()?.parentElement).toBe(document.body)
    await expectSharedSections()
  })

  it('portals the hero dialog with the shared sections', async () => {
    const harness = mount({ heroOptions: true })
    harness.setView({ primaryRoot: '/repos/primary', roots: [], limit: 16, count: 0, worktreeCleanupCount: 1 })
    harness.setRemotes(READY)
    renderHero(harness)
    fireEvent.click(document.querySelector('.mrfw-heroEntry') as HTMLButtonElement)
    await screen.findByRole('dialog')
    expect(overlay()?.parentElement).toBe(document.body)
    await expectSharedSections()
  })
})

describe('the shared stylesheet element', () => {
  const STYLE_ID = 'multi-root-workspace-styles'
  const OWNERS = Symbol.for('@dsh-electron/multi-root-workspace/style-owners')
  type OwnedStyle = HTMLStyleElement & { [OWNERS]?: Set<symbol> }
  const styleOf = (): OwnedStyle | null => document.getElementById(STYLE_ID) as OwnedStyle | null
  beforeEach(() => { styleOf()?.remove() })
  afterEach(() => { styleOf()?.remove() })

  const styleMount = (): { disposeStyles: () => void } => {
    const disposers = new Map<string, () => void>()
    client.apply({
      effect: (callback: () => unknown, label?: string) => {
        const dispose = callback()
        if (label !== undefined && typeof dispose === 'function') disposers.set(label + ':' + disposers.size, dispose as () => void)
        return () => {}
      },
      inject: () => () => {},
      locale: { register: () => () => {}, bind: () => (key: string) => key },
      slots: { inject: () => () => {}, register: () => () => {} },
      get: () => undefined,
    } as never)
    return {
      disposeStyles: () => {
        for (const [key, dispose] of [...disposers]) if (key.startsWith('multi-root-workspace: styles')) dispose()
      },
    }
  }

  it('replaces a stale legacy sheet; the old disposer cannot kill the new one', () => {
    const legacy = document.createElement('style')
    legacy.id = STYLE_ID
    legacy.textContent = '.legacy{}'
    document.head.append(legacy)
    styleMount()
    const current = styleOf()!
    expect(current).not.toBe(legacy)
    expect(current[OWNERS]?.size).toBe(1)
    expect(current.textContent).toContain('.mrfw-alert')
    legacy.remove()
    expect(styleOf()).toBe(current)
  })

  it('shares one sheet across applies and removes it only when the last owner leaves', () => {
    const first = styleMount()
    const element = styleOf()!
    const second = styleMount()
    expect(styleOf()).toBe(element)
    expect(element[OWNERS]?.size).toBe(2)
    first.disposeStyles()
    expect(styleOf()).toBe(element)
    second.disposeStyles()
    expect(styleOf()).toBeNull()
  })
})
