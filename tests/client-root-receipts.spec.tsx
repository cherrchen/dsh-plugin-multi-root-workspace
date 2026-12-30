// @vitest-environment jsdom
/**
 * Same-session-key receipt ordering in the panel's shared receipt store
 * (pendingReceipts, keyed by PanelClient + Session).
 *
 * Two mounted WorkspaceFoldersDialog instances share one PanelClient and one
 * session — the footer/hero topology. Both fire `remove` while the other's
 * call is still in flight, so two receipts race onto the SAME session key.
 * The store's precedence is the audited invariant: an `unknown` outcome is
 * never displaced by a later `committed` (or another `unknown`), while a
 * `committed` notice IS replaced by a later `unknown`. While any receipt is
 * pending the rows degrade to read-only text and every mutation is refused
 * before it reaches the channel — a late reply can only mark the session it
 * was issued under, never a neighboring one.
 *
 * jsdom + a stub PanelClient only: no real browser, no host, no network.
 * Both dialogs portal to document.body, so they are addressed by their
 * `role="dialog"` order, not by their (empty) render containers.
 */
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFoldersDialog } from '../src/client/WorkspaceFoldersAction.tsx'
import { PanelError, type PanelClient } from '../src/client/panel-client.ts'
import { NS } from '../src/client/locales.ts'
import type { RootView, RootsView } from '../src/contract.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const ROOT_A: RootView = {
  ordinal: 1, id: 'a', path: '/repos/payments',
  addedAt: '2026-09-12T00:00:00.000Z', state: 'available', access: 'read-write', alias: 'payments',
}
const VIEW: RootsView = { primaryRoot: '/repos/primary', roots: [ROOT_A], limit: 16, count: 1 } as RootsView

const U1 = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
const U2 = 'eeaf3575-2cb4-4f1e-8716-e5231a744a0c'

const dialogs = (): HTMLElement[] => screen.getAllByRole('dialog')
const firstDialog = (): HTMLElement => dialogs()[0]!
const secondDialog = (): HTMLElement => dialogs()[1]!

function harness() {
  const calls: { endpoint: string; payload: unknown }[] = []
  const pendingRemoves: Array<{ reject: (reason: unknown) => void }> = []
  const panel = {
    call: vi.fn(async (endpoint: string, payload: unknown) => {
      calls.push({ endpoint, payload })
      if (endpoint === 'list') return VIEW
      if (endpoint === 'remove') {
        const { promise, reject } = Promise.withResolvers<never>()
        pendingRemoves.push({ reject })
        return await promise
      }
      throw new Error('unexpected endpoint ' + endpoint)
    }),
  } as unknown as PanelClient
  const props = {
    panel,
    t: ((key: string) => `${NS}.${key}`) as never,
    pickDirectory: async () => '/repos/picked',
    sessionId: () => 's-1',
    onClose: () => {},
  }
  const receipt = (state: 'committed' | 'unknown', request: string) =>
    new PanelError(state === 'unknown' ? 'outcome-unknown' : 'storage-unavailable', 'late reply', undefined, { state, request })
  return { calls, pendingRemoves, panel, props, receipt }
}

async function removeIn(dialog: HTMLElement): Promise<void> {
  fireEvent.click(within(dialog).getAllByRole('button', { name: `${NS}.panel.more` })[0]!)
  fireEvent.click(screen.getByRole('button', { name: `${NS}.panel.remove` }))
}

async function mountPair(h: ReturnType<typeof harness>) {
  render(createElement(WorkspaceFoldersDialog, h.props))
  render(createElement(WorkspaceFoldersDialog, h.props))
  await within(firstDialog()).findByText('/repos/payments')
  await within(secondDialog()).findByText('/repos/payments')
  await removeIn(firstDialog())
  await vi.waitFor(() => { expect(h.pendingRemoves).toHaveLength(1) })
  await removeIn(secondDialog())
  await vi.waitFor(() => { expect(h.pendingRemoves).toHaveLength(2) })
}

function expectBanner(dialog: HTMLElement, label: 'panel.committed' | 'panel.unknownOutcome', shown: string, hidden: string) {
  const alert = within(dialog).getByRole('alert')
  expect(alert.textContent).toContain(`${NS}.${label}`)
  expect(alert.textContent).toContain(shown)
  expect(alert.textContent).not.toContain(hidden)
  // While a receipt is pending the issuing dialog drops its view and no
  // mutation control survives on either surface sharing the session key.
  expect(within(dialog).queryByRole('button', { name: `${NS}.panel.more` })).toBeNull()
  expect(within(dialog).getByRole('button', { name: `${NS}.panel.add` }).hasAttribute('disabled')).toBe(true)
}

describe('same-session-key receipt ordering across two mounted dialogs', () => {
  it.each([
    ['unknown', 'committed', U1, 'panel.unknownOutcome'],
    ['committed', 'unknown', U2, 'panel.unknownOutcome'],
    ['unknown', 'unknown', U1, 'panel.unknownOutcome'],
    ['committed', 'committed', U2, 'panel.committed'],
  ] as const)('first=%s then second=%s keeps the right receipt', async (first, second, expected, label) => {
    const h = harness()
    await mountPair(h)
    await act(async () => { h.pendingRemoves[0]!.reject(h.receipt(first, U1)) })
    const firstLabel = first === 'committed' ? 'panel.committed' : 'panel.unknownOutcome'
    expectBanner(firstDialog(), firstLabel, U1, U2)
    expectBanner(secondDialog(), firstLabel, U1, U2)
    await act(async () => { h.pendingRemoves[1]!.reject(h.receipt(second, U2)) })
    expectBanner(firstDialog(), label, expected, expected === U1 ? U2 : U1)
    expectBanner(secondDialog(), label, expected, expected === U1 ? U2 : U1)
    expect(h.calls.filter(call => call.endpoint === 'remove')).toHaveLength(2)
  })

  it('a pending receipt refuses new mutations on BOTH dialogs before they reach the channel', async () => {
    const h = harness()
    await mountPair(h)
    await act(async () => { h.pendingRemoves[0]!.reject(h.receipt('committed', U1)) })
    await act(async () => { h.pendingRemoves[1]!.reject(h.receipt('unknown', U2)) })
    for (const dialog of dialogs()) {
      expectBanner(dialog, 'panel.unknownOutcome', U2, U1)
      expect(within(dialog).queryByRole('button', { name: `${NS}.panel.remove` })).toBeNull()
      expect(within(dialog).queryByRole('button', { name: `${NS}.panel.skills` })).toBeNull()
    }
    // Two initial lists only — a pending receipt cannot mint a third call.
    expect(h.calls.filter(call => call.endpoint === 'remove')).toHaveLength(2)
    expect(h.calls.filter(call => call.endpoint === 'list')).toHaveLength(2)
  })
})
