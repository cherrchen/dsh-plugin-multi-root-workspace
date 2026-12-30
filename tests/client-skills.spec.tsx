// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SkillsSettingsCard, installSkillsSettingsCard } from '../src/client/skills-settings.tsx'
import { namespaceSource, namespaceSkillRule, installSkillsClient } from '../src/client/skills.tsx'
import { SkillsClient } from '../src/client/skills-client.ts'
import { bindSkillsForm, registerNamespaceRule } from '../src/compat/skills-client.ts'
import type { Translate } from '../src/client/WorkspaceFoldersAction.tsx'
const t: Translate = key => key
const cleanups: (() => void)[] = []
afterEach(() => { cleanup(); for (const stop of cleanups.splice(0).reverse()) stop() })

describe('namespaced Web Skills', () => {
  it('releases a pending changes poll on reset and watches only the replacement catalog', async () => {
    const polls: AbortSignal[] = []
    let generation = 0
    const client = new SkillsClient({ rpc: { call: async (_channel, endpoint, _payload, signal) => {
      if (endpoint === 'skillsChanges') {
        polls.push(signal!)
        return await new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
      }
      return { ok: true, value: { sessionId: 'a', generation: ++generation, enabled: true, skills: [
        { name: 'root:review-' + generation, description: 'Review', modelInvocable: true },
      ] } }
    } } })
    cleanups.push(() => client.dispose())
    const source = namespaceSource(client, t)
    const session = { sessionId: 'a' }
    const stop = source.subscribeLexicon(session, () => {})
    await waitFor(() => expect(polls).toHaveLength(1))
    expect(source.lexicon(session)).toEqual(['root:review-1'])
    client.reset()
    expect(polls[0]!.aborted).toBe(true)
    await waitFor(() => expect(polls).toHaveLength(2))
    expect(source.lexicon(session)).toEqual(['root:review-2'])
    stop()
    expect(polls[1]!.aborted).toBe(true)
    expect(source.lexicon(session)).toBeUndefined()
  })

  it('discards a delayed preview after the last unsubscribe even if the same session reopens', async () => {
    const reply = Promise.withResolvers<unknown>()
    const catalog = { sessionId: 'a', generation: 1, enabled: true, skills: [] }
    const client = new SkillsClient({ rpc: { call: async (_channel, endpoint) =>
      endpoint === 'skillsPreview' ? await reply.promise : { ok: true, value: catalog } } })
    cleanups.push(() => client.dispose())
    const stop = client.subscribe('a', () => {})
    const preview = client.preview('a', 'root:review')
    stop()
    await client.list('a')
    stop()
    reply.resolve({ ok: true, value: { ...catalog, name: 'root:review', content: 'old' } })
    await expect(preview).rejects.toThrow('Stale Skills preview')
    expect(client.snapshot('a')).toEqual(catalog)
  })

  it('completes /root: queries and inserts the full literal reference without internal IDs', async () => {
    const client = new SkillsClient({ rpc: { call: async () => ({ ok: true, value: { sessionId: 'a', generation: 1, enabled: true, skills: [
      { name: 'root:review', description: 'Review', modelInvocable: true }, { name: 'root:user-only', description: 'User', modelInvocable: false },
    ] } }) } }); cleanups.push(() => client.dispose())
    const source = namespaceSource(client, t)
    const candidates = await source.candidates({ sessionId: 'a' }, { query: 'root:', signal: new AbortController().signal })
    expect(candidates.map(row => row.name)).toEqual(['root:review', 'root:user-only'])
    expect(source.onPick({ candidate: candidates[0]! })).toEqual({ text: '/root:review ' })
    expect(source).not.toHaveProperty('openReference')
    expect(namespaceSkillRule.match('before /root:review after', 0)?.data.name).toBe('root:review')
    expect(namespaceSkillRule.match('before /root:review after', 20)).toBeUndefined()
  })

  it('degrades on old hosts without a UserTextRule registry', () => {
    expect(registerNamespaceRule({ get: () => ({}) } as never, namespaceSkillRule)).toBeUndefined()
    let registered: unknown
    const stop = registerNamespaceRule({ get: () => ({ userText: { register: (rule: unknown) => { registered = rule; return () => {} } } }) } as never, namespaceSkillRule)
    expect(registered).toBe(namespaceSkillRule); stop?.()
  })

  it('uses the correct namespace/row and registers one package card on either form shape', () => {
    for (const modern of [false, true]) {
      const selected: string[] = [], registrations: { name: string; key: string }[] = []
      const form = { getSnapshot: () => ({ value: { enabled: true }, status: 'ready', writable: true }), subscribe: () => () => {}, mutate: async () => true }
      const services: Record<string, unknown> = modern ? { configForms: { get: (id: string) => { selected.push(id); return form } } } : { settingsScope: { bind: ({ namespace }: { namespace: string }) => { selected.push(namespace); return form } } }
      const ctx = { get: (name: string) => services[name], inject: (names: string[], callback: (ctx: unknown) => unknown) => { if (names.every(name => name in services)) { const stop = callback(ctx); if (typeof stop === 'function') cleanups.push(stop as () => void) } },
        slots: { inject: (name: string, callback: () => unknown) => { if (name === 'plugins.bundle.config') callback(); return () => {} }, register: (options: { name: string; key: string }) => { registrations.push(options); return () => {} } },
        effect: (setup: () => unknown) => { const stop = setup(); if (typeof stop === 'function') cleanups.push(stop as () => void) },
      }
      expect(bindSkillsForm(ctx as never)).toBe(form)
      installSkillsSettingsCard(ctx as never, t)
      expect(selected).toContain('multi-root-skills')
      expect(selected.includes('multi-root-ops-compatibility')).toBe(modern)
      expect(registrations).toEqual([{ name: 'plugins.bundle.config', key: '@dsh-electron/dsh-plugin-multi-root-workspace', inject: expect.any(Function) }])
    }
  })

  it.each([true, false])('renders sent references as ordinary text without a preview (interactive=%s)', interactive => {
    const seats: { options: { key: string; inject?: (id: string) => object }; component: any }[] = []
    const calls: { endpoint: string; payload: any }[] = []
    const connection = { rpc: { call: async (_channel: string, endpoint: string, payload: any, signal?: AbortSignal) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'skillsChanges') return await new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }) })
      return { ok: true, value: endpoint === 'skillsList' ? { sessionId: payload.sessionId, generation: 1, enabled: true, skills: [] }
        : { sessionId: payload.sessionId, generation: 1, enabled: true, name: payload.name, content: 'PREVIEW BODY' } }
    } } }
    const services: Record<string, unknown> = { connection, uiConversation: { userText: { register: () => () => {} } } }
    const ctx = { get: (key: string) => services[key], inject: (names: string[], callback: (ctx: unknown) => unknown) => { if (names.every(name => name in services)) { const stop = callback(ctx); if (typeof stop === 'function') cleanups.push(stop as () => void) } },
      slots: { inject: (_name: string, callback: () => unknown) => { callback(); return () => {} }, register: (options: any, component: any) => { seats.push({ options, component }); return () => {} } },
      effect: (setup: () => unknown) => { const stop = setup(); if (typeof stop === 'function') cleanups.push(stop as () => void) },
    }
    installSkillsClient(ctx as never, t, () => () => {})
    const seat = seats.find(seat => seat.options.key === 'multi-root-skill')!
    const Component = seat.component
    const { container } = render(<Component node={{ data: { name: 'root:review' } }} interactive={interactive} />)
    const text = screen.getByText('/root:review')
    expect(container.textContent).toBe('/root:review')
    expect(container.firstChild?.nodeType).toBe(Node.TEXT_NODE)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    fireEvent.click(text)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls).toEqual([])
  })

  it.each(['native', 'enhanced'])('names the accepted %s preference even before the form refreshes', async mode => {
    const snapshot = { value: { preferEnhanced: mode === 'native' }, status: 'ready', writable: true, revision: 7 }
    const form = { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async () => true }
    const translate: Translate = (key, params) => key === 'lifecycle.restartRequiredDescription'
      ? 'saved ' + String(params?.mode) : key
    render(<SkillsSettingsCard form={form} t={translate} />)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: mode } })
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('saved ' + (mode === 'native' ? 'lifecycle.modeNative' : 'Enhanced'))
    fireEvent.click(screen.getByText('lifecycle.restartRequiredConfirm'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('saves the desired mode with CAS and prompts for a restart', async () => {
    const writes: unknown[] = []
    let snapshot = { value: { enabled: false, preferEnhanced: false }, status: 'ready', writable: true, revision: 7 }
    const form = { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async (...args: unknown[]) => { writes.push(args); return writes.length === 1 } }
    const view = render(<SkillsSettingsCard form={form} t={t} />)
    const select = screen.getByRole('combobox', { name: 'lifecycle.desiredMode' }) as HTMLSelectElement
    expect(select.value).toBe('native')
    fireEvent.change(select, { target: { value: 'enhanced' } })
    await waitFor(() => expect(select.disabled).toBe(false))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    expect(screen.getByText('lifecycle.restartRequiredTitle')).toBeTruthy()
    snapshot = { ...snapshot, value: { enabled: false, preferEnhanced: true }, revision: 8 }
    view.rerender(<SkillsSettingsCard form={form} t={t} />)
    expect(select.value).toBe('enhanced')
    expect(select.closest('[data-multi-root-mode]')?.getAttribute('data-multi-root-mode')).toBe('native')
    fireEvent.change(select, { target: { value: 'native' } })
    await screen.findByRole('alert')
    expect(select.value).toBe('enhanced')
    expect(writes).toEqual([[[{ op: 'set', path: ['preferEnhanced'], value: true }], 7], [[{ op: 'set', path: ['preferEnhanced'], value: false }], 8]])
    snapshot = { ...snapshot, writable: false }
    view.rerender(<SkillsSettingsCard form={form} t={t} />)
    expect(select.disabled).toBe(true)
  })

  it('renders an accessible global toggle and writes only enabled with its revision fence', async () => {
    const writes: unknown[] = []
    const form = { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async (...args: unknown[]) => { writes.push(args); return true } }
    const snapshot = { value: { enabled: true }, status: 'ready', writable: true, revision: 7 }
    render(<SkillsSettingsCard form={form} t={t} />)
    fireEvent.click(screen.getByRole('switch', { name: 'skills.globalEnable' }))
    await waitFor(() => expect(writes).toEqual([[[{ op: 'set', path: ['enabled'], value: false }], 7]]))
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('worktree settings signal', () => {
  /** The client context the card installer needs; cleanup is registered globally. */
  function cardContext(services: Record<string, unknown>): Record<string, unknown> {
    const stops: (() => void)[] = []
    const ctx: Record<string, unknown> = {
      get: (name: string) => services[name],
      inject: (names: string[], callback: (scope: unknown) => unknown) => {
        if (names.every(name => name in services)) {
          const stop = callback(ctx)
          if (typeof stop === 'function') stops.push(stop as () => void)
        }
      },
      slots: {
        inject: (_name: string, callback: () => unknown) => { callback(); return () => {} },
        register: () => () => {},
      },
      effect: (setup: () => unknown) => { const stop = setup(); if (typeof stop === 'function') stops.push(stop as () => void) },
    }
    cleanups.push(() => { for (const stop of stops.splice(0).reverse()) stop() })
    return ctx
  }

  function formOf(snapshot: () => { value?: { enabled?: boolean }; status: string; writable: boolean }) {
    return { getSnapshot: snapshot, subscribe: () => () => {}, mutate: async () => true }
  }

  function servicesOf(form: ReturnType<typeof formOf> | undefined) {
    return {
      configForms: { get: (id: string) => id === 'multi-root-worktrees' ? form : undefined },
      settingsScope: { bind: () => undefined },
    }
  }

  it('treats a composition without any settings form as unknown, not disabled', () => {
    // The loader row can enable suggestions on a host that composes no browser
    // settings form; the host's own switch must get the chance to answer.
    const signal = installSkillsSettingsCard(cardContext({}) as never, t)
    expect(signal.enabled()).toBe(true)
  })

  it.each(['loading', 'unavailable', 'error'])('treats a %s form as unknown', status => {
    const signal = installSkillsSettingsCard(cardContext(servicesOf(
      formOf(() => ({ status, writable: false })),
    ) as never) as never, t)
    expect(signal.enabled()).toBe(true)
  })

  it('suppresses the overlay only when a ready form reports the switch off', () => {
    let snapshot: { value?: { enabled?: boolean }; status: string; writable: boolean } = { value: { enabled: false }, status: 'ready', writable: true }
    const signal = installSkillsSettingsCard(cardContext(servicesOf(
      formOf(() => snapshot),
    ) as never) as never, t)
    expect(signal.enabled()).toBe(false)
    snapshot = { value: { enabled: true }, status: 'ready', writable: true }
    expect(signal.enabled()).toBe(true)
    // A ready form that has not published a value yet is still unknown: the
    // loader configuration (not the missing browser value) decides.
    snapshot = { value: {}, status: 'ready', writable: true }
    expect(signal.enabled()).toBe(true)
  })
})
