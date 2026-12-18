import { act, cleanup, render, screen } from '@testing-library/react'
import { useState, type ComponentPropsWithoutRef } from 'react'
import { beforeEach, expect, it } from 'vitest'
import { commands, page, userEvent } from 'vitest/browser'
import { WorkspaceFoldersDialog } from '../src/client/WorkspaceFoldersAction.tsx'
import { DIRECTORY_BROWSER_SURFACE_GRACE_MS } from '../src/compat/directory-browser.ts'
import type { DirectoryFlowOwnerProps, DirectoryFlowRenderer } from '../src/compat/directory-browser.ts'
import { en } from '../src/client/locales.ts'
import type { PanelClient } from '../src/client/panel-client.ts'
import type { RemotesClient } from '../src/client/remotes-client.ts'
import { createSshClient } from '../src/client/ssh-client.ts'
import { STYLES } from '../src/client/styles.ts'
import type { PanelResponseMap } from '../src/contract.ts'
import type { RemotesView } from '../src/remote/panel-contract.ts'

type CloseableDialogProps = Omit<ComponentPropsWithoutRef<typeof WorkspaceFoldersDialog>, 'onClose'>

function CloseableWorkspaceFoldersDialog(props: CloseableDialogProps) {
  const [open, setOpen] = useState(true)
  if (!open) return null
  return <WorkspaceFoldersDialog {...props} onClose={() => { setOpen(false) }} />
}

declare module 'vitest/browser' {
  interface BrowserCommands {
    wheelOverRootList(pixels: number): Promise<void>
  }
}

beforeEach(() => {
  const stylesheet = document.createElement('style')
  stylesheet.textContent = `* { box-sizing: border-box } :root { --ds-font-family-code: monospace }\n${STYLES}`
  document.head.append(stylesheet)
  return () => {
    cleanup()
    stylesheet.remove()
  }
})

async function renderRoot(
  path: string,
  remotes?: RemotesClient,
  pickDirectory: () => Promise<string | null> = async () => null,
  renderDirectoryBrowser?: DirectoryFlowRenderer,
) {
  const responses: Partial<PanelResponseMap> = {
    list: {
      primaryRoot: '/workspaces/main',
      roots: [{
        id: 'deep-root',
        ordinal: 1,
        path,
        alias: 'Deep checkout',
        addedAt: '2026-11-21T00:00:00.000Z',
        state: 'available',
        access: 'read-write',
        skillsEnabled: true,
      }],
      limit: 16,
      count: 1,
    },
  }
  const panel: PanelClient = {
    async call(endpoint) {
      const response = responses[endpoint]
      if (response === undefined) throw new Error(`Unexpected panel endpoint: ${endpoint}`)
      return response
    },
  }
  render(<CloseableWorkspaceFoldersDialog
    panel={panel}
    remotes={remotes}
    ssh={remotes === undefined ? undefined : createSshClient({ rpc: { async call() {
      throw new Error('Unexpected SSH request')
    } } })}
    remoteEnabled={() => remotes !== undefined}
    pickDirectory={pickDirectory}
    {...(renderDirectoryBrowser === undefined ? {} : { renderDirectoryBrowser })}
    sessionId={() => 'layout-test'}
    t={key => en[key]}
  />)

  const alias = await screen.findByText('Deep checkout')
  const row = alias.closest<HTMLElement>('.mrfw-row')!
  const list = row.closest<HTMLElement>('.mrfw-rootList')!
  const body = list.closest<HTMLElement>('.mrfw-body')!
  const addButton = screen.getByRole('button', { name: en['panel.add'] }) as HTMLButtonElement
  const manualButton = screen.getByRole('button', { name: en['panel.addManual'] }) as HTMLButtonElement
  return { row, list, body, addButton, manualButton }
}

function controlsFit(body: HTMLElement, controls: readonly HTMLElement[]): boolean {
  const viewport = body.getBoundingClientRect()
  return controls.every(control => {
    const bounds = control.getBoundingClientRect()
    return bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
  })
}

it('caps an oversized root row and chains wheel scrolling to the add controls', async () => {
  await page.viewport(320, 300)
  const { row, list, body, addButton, manualButton } = await renderRoot(
    '/workspaces/' + 'nested-workspace-segment/'.repeat(16) + 'checkout',
  )
  const cap = window.innerHeight * 0.6

  expect(row.getBoundingClientRect().height).toBeGreaterThan(cap)
  expect(list.getBoundingClientRect().height).toBeCloseTo(cap, 0)

  // Start where the user can point at the list on a short dialog.
  body.scrollTop += list.getBoundingClientRect().top - body.getBoundingClientRect().top
  const bodyStart = body.scrollTop
  expect(addButton.getBoundingClientRect().top).toBeGreaterThan(body.getBoundingClientRect().bottom)

  // A real wheel over the list must fill its scroll range first.
  await commands.wheelOverRootList(list.scrollHeight)
  const remainingListScroll = () => list.scrollHeight - list.clientHeight - list.scrollTop
  await expect.poll(remainingListScroll).toBeLessThanOrEqual(1)
  expect(list.scrollTop).toBeGreaterThan(0)
  expect(body.scrollTop).toBe(bodyStart)

  // Keep the pointer over the list at its end so this wheel exercises chaining.
  await commands.wheelOverRootList(body.scrollHeight)
  await expect.poll(() => body.scrollTop).toBeGreaterThan(bodyStart)
  await expect.poll(() => controlsFit(body, [addButton, manualButton])).toBe(true)
})

it('fits a wrapped row below the cap and keeps the add controls visible without scrolling', async () => {
  await page.viewport(400, 640)
  const { row, list, body, addButton, manualButton } = await renderRoot(
    '/workspaces/' + 'nested-workspace-segment/'.repeat(3) + 'checkout',
  )
  const cap = window.innerHeight * 0.6
  const rowHeight = row.getBoundingClientRect().height
  const listHeight = list.getBoundingClientRect().height

  expect(rowHeight).toBeLessThan(cap)
  expect(listHeight).toBeGreaterThanOrEqual(rowHeight)
  expect(listHeight - rowHeight).toBeLessThan(1)
  expect(body.scrollHeight).toBe(body.clientHeight)
  expect(controlsFit(body, [addButton, manualButton])).toBe(true)
})

it('keeps the SSH section and split add menu reachable after scrolling the local list', async () => {
  await page.viewport(400, 480)
  const view: RemotesView = {
    primaryRoot: '/workspaces/main',
    mode: 'workspace-write',
    custodyMode: 'personal',
    status: { state: 'ready' },
    endpoints: [{
      environmentId: 'build',
      rootId: 'app',
      path: '/srv/build-checkout',
      platform: 'linux',
      state: 'registered',
      actions: ['read'],
      transfers: [],
      capabilities: { read: true, write: false, exec: false, receive: false, send: false },
    }],
  }
  const readRemotes = async (): Promise<RemotesView> => view
  const { list, body, addButton, manualButton } = await renderRoot(
    '/workspaces/' + 'nested-workspace-segment/'.repeat(30) + 'checkout',
    { list: readRemotes, add: readRemotes, remove: readRemotes },
  )
  const remoteRow = (await screen.findByText('build-checkout')).closest<HTMLElement>('.mrfw-row')!
  const manage = screen.getByRole('button', { name: en['panel.remoteManage'] })
  expect(list.contains(remoteRow)).toBe(false)
  expect(list.contains(manage)).toBe(false)

  body.scrollTop += list.getBoundingClientRect().top - body.getBoundingClientRect().top
  const bodyStart = body.scrollTop
  await commands.wheelOverRootList(list.scrollHeight)
  await expect.poll(() => list.scrollHeight - list.clientHeight - list.scrollTop).toBeLessThanOrEqual(1)
  expect(list.scrollTop).toBeGreaterThan(0)
  expect(body.scrollTop).toBe(bodyStart)

  await commands.wheelOverRootList(body.scrollHeight)
  await expect.poll(() => controlsFit(body, [remoteRow, manage, addButton, manualButton])).toBe(true)
  await page.getByRole('button', { name: en['panel.add'], exact: true }).hover()
  await expect.element(page.getByRole('button', { name: en['panel.addLocal'] })).toBeEnabled()
  await expect.element(page.getByRole('button', { name: en['panel.addRemote'] })).toBeEnabled()
})

it('restores keyboard focus to Add after a renderless Factory cancellation', async () => {
  await page.viewport(400, 640)
  let owner: DirectoryFlowOwnerProps | undefined
  const renderDirectoryBrowser: DirectoryFlowRenderer = (name, props) => {
    if (name === 'directory.browser') owner = props
    return (
      <span data-slot-factory={name}>
        <span data-slot-factory="directory.browser.native" />
      </span>
    )
  }
  const { addButton, manualButton } = await renderRoot(
    '/workspaces/keyboard-focus',
    undefined,
    async () => null,
    renderDirectoryBrowser,
  )
  const dialog = addButton.closest<HTMLElement>('[role="dialog"]')!

  addButton.focus()
  expect(document.activeElement).toBe(addButton)
  await userEvent.keyboard('{Enter}')
  await expect.poll(() => addButton.getAttribute('aria-disabled')).toBe('true')
  expect(addButton.disabled).toBe(false)
  expect(owner).toBeDefined()
  expect(document.activeElement).toBe(addButton)

  // A host-native chooser can hand focus back somewhere other than the
  // trigger. Park focus on the dialog to prove cancellation still restores it.
  dialog.focus()
  expect(document.activeElement).not.toBe(addButton)
  await act(async () => { owner!.onCancel() })
  await expect.poll(() => addButton.getAttribute('aria-disabled')).toBeNull()
  await expect.poll(() => document.activeElement === addButton).toBe(true)

  await userEvent.tab()
  expect(document.activeElement).toBe(manualButton)
  expect(dialog.contains(document.activeElement)).toBe(true)
})

it('keeps keyboard Escape available while an empty Factory starts', async () => {
  await page.viewport(400, 640)
  let legacyCalls = 0
  const renderDirectoryBrowser: DirectoryFlowRenderer = name => <span data-slot-factory={name} />
  const { addButton } = await renderRoot(
    '/workspaces/escape-startup',
    undefined,
    async () => {
      legacyCalls += 1
      return null
    },
    renderDirectoryBrowser,
  )

  addButton.focus()
  expect(document.activeElement).toBe(addButton)
  await userEvent.keyboard('{Enter}')
  await expect.poll(() => addButton.getAttribute('aria-disabled')).toBe('true')
  expect(addButton.disabled).toBe(false)
  expect(document.activeElement).toBe(addButton)

  await userEvent.keyboard('{Escape}')
  await expect.poll(() => screen.queryByRole('dialog', { name: en['panel.title'] })).toBeNull()
  await new Promise<void>(resolve => {
    window.setTimeout(resolve, DIRECTORY_BROWSER_SURFACE_GRACE_MS + 100)
  })
  expect(legacyCalls).toBe(0)
  expect(screen.queryByRole('dialog', { name: en['panel.addManualTitle'] })).toBeNull()
})
