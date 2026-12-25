// @vitest-environment jsdom
import { createElement } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RemotePreviewFolder, type RemotePreviewFolderProps } from '../src/client/file-preview/Folder.tsx'
import { providerKey } from '../src/client/files-tree/provider.ts'
import type { FilesPaneProps } from '../src/client/files-tree/pane.tsx'
import { RemoteFilesError } from '../src/remote/files-contract.ts'

// Capture the renderer boundary. Folder, the SSH provider and signals are real.
const capture = vi.hoisted(() => vi.fn((_props: FilesPaneProps) => null))
vi.mock('../src/client/files-tree/pane.tsx', () => ({ FilesPane: capture }))
afterEach(() => { cleanup(); capture.mockClear() })

it('ends only the current hold on close and retires the exact grant on a binding change', async () => {
  const tab = new AbortController()
  const record = new AbortController()
  const held = new AbortController()
  const signal = vi.fn(() => held.signal)
  const invalidate = vi.fn()
  const list = vi.fn(async () => { throw new RemoteFilesError('binding-changed') })
  const props = {
    record: {
      relativePath: 'readme.md', label: 'demo', signal: record.signal, address: 'opaque',
      identity: { sessionId: 'session', root: { kind: 'remote', environmentId: 'box', rootId: 'source' }, incarnation: 'a'.repeat(64) },
    },
    info: { panel: { id: 'pane' }, tab: { id: 'tab', signal: tab.signal } },
    surface: { takeover: { signal, invalidate, saved: () => undefined }, useStore: () => undefined },
    client: { list },
    preview: { canRoute: () => true },
    localize: (code: string) => code,
  } as unknown as RemotePreviewFolderProps
  const owner = 'mrfw-remote-preview:pane'
  const key = providerKey(props.record.identity)
  const first = render(createElement(RemotePreviewFolder, props))
  expect(signal).toHaveBeenCalledWith(owner, key, expect.any(Function))
  const initial = capture.mock.calls.at(-1)![0]
  expect(initial.previewPath).toBe('/mrfw/readme.md')
  first.unmount()
  expect(initial.signal.aborted).toBe(true)
  expect(held.signal.aborted).toBe(false)
  expect(invalidate).not.toHaveBeenCalled()

  render(createElement(RemotePreviewFolder, props))
  const active = capture.mock.calls.at(-1)![0]
  expect(active.signal.aborted).toBe(false)
  await act(async () => {
    const ref = active.provider.resource('/mrfw')!
    const result = await active.provider.listDirectory(ref, active.signal)
    expect(result.ok).toBe(false)
  })
  expect(list).toHaveBeenCalledWith({
    sessionId: 'session', environmentId: 'box', rootId: 'source', relativePath: '', authorization: props.record.identity.incarnation,
  }, active.signal)
  expect(invalidate).toHaveBeenCalledWith(owner, key)
  expect(active.signal.aborted).toBe(true)
})
