import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { isPathUnder } from '../src/containment.ts'
import { requireEffectiveManagedSshConfig } from '../src/remote/initiator/managed-link-effective.ts'
import { browseManagementDirectories } from '../src/remote/initiator/management-directory-listing.ts'
import { parkedWatch } from '../src/client/files-tree/parked-watch.ts'

it('recognizes aliases by existing ancestor identity without granting sibling prefixes', async () => {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'containment-'))
  try {
    const root = join(base, 'owned')
    const alias = join(base, 'alias')
    await mkdir(root)
    await symlink(root, alias, 'junction')
    expect(await isPathUnder(join(root, 'missing'), root)).toBe(true)
    expect(await isPathUnder(join(alias, 'missing', 'nested'), root)).toBe(true)
    expect(await isPathUnder(join(base, 'owned-other', 'missing'), root)).toBe(false)
    expect(await isPathUnder(alias, join(base, 'missing-root'))).toBe(false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

const effective = 'identityfile managed-id\r\nidentitiesonly yes\r\nidentityagent none\r\ncanonicalizehostname false'
it('accepts a single normalized managed identity and no SSH mediator', () => {
  expect(() => requireEffectiveManagedSshConfig(effective, 'MANAGED-ID', value => value.toLowerCase())).not.toThrow()
  expect(() => requireEffectiveManagedSshConfig(effective, 'different-id')).toThrow(/managed identity/)
})

it.each([
  'identityfile duplicate', 'identitiesonly no', 'identityagent agent', 'proxycommand command',
  'proxyjump host', 'hostkeyalias alternate', 'canonicalizehostname yes',
])('rejects extra effective SSH configuration %s', line => {
  expect(() => requireEffectiveManagedSshConfig(effective + '\n' + line, 'managed-id')).toThrow(/managed identity/)
})

function directoryClient() {
  return {
    init: vi.fn(async () => ({ version: 3, extensions: {} })),
    realpath: vi.fn(async (_input: string) => '/srv/current'),
    readdir: vi.fn(async (_input: string) => ['.', '..', 'child', 'file', 'nested/path'].map(name => ({
      name, longname: '', attrs: { flags: 4, permissions: name === 'file' ? 0o100644 : 0o40755 },
    }))),
    dispose: vi.fn(),
  }
}

it('lists only directories under the server-resolved directory and closes the SFTP channel', async () => {
  const client = directoryClient()
  const result = await browseManagementDirectories(client, ' ', new AbortController().signal)
  expect(client.realpath).toHaveBeenCalledWith('.')
  expect(client.readdir).toHaveBeenCalledWith('/srv/current')
  expect(result).toEqual({ path: '/srv/current', parent: '/srv', entries: [{ name: 'child', path: '/srv/current/child' }] })
  expect(client.dispose).toHaveBeenCalledOnce()
})

it('rejects cancellation before opening and before returning in-flight directory data', async () => {
  const client = directoryClient()
  const abort = new AbortController()
  await expect(browseManagementDirectories(client, 'path', AbortSignal.abort())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
  expect(client.init).not.toHaveBeenCalled()
  expect(client.dispose).toHaveBeenCalledOnce()
  client.dispose.mockClear()
  client.readdir.mockImplementationOnce(async () => { abort.abort(); return [] })
  await expect(browseManagementDirectories(client, 'path', abort.signal)).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
  expect(client.realpath).toHaveBeenCalledWith('path')
  expect(client.dispose).toHaveBeenCalled()
})

it('does not expose raw transport diagnostics to the directory picker', async () => {
  const client = directoryClient()
  client.realpath.mockRejectedValueOnce(new Error('private transport detail'))
  await expect(browseManagementDirectories(client, 'path', new AbortController().signal)).rejects.toMatchObject({
    code: 'remote-path-listing-failed', message: 'the SSH directory listing could not be completed',
  })
  expect(client.readdir).not.toHaveBeenCalled()
  expect(client.dispose).toHaveBeenCalledOnce()
})

it('keeps an unmapped directory dormant until abort without a ready or change event', async () => {
  const abort = new AbortController()
  const iterator = parkedWatch(abort.signal)[Symbol.asyncIterator]()
  const first = iterator.next()
  expect(iterator.next()).toBe(first)
  expect(await Promise.race([first, Promise.resolve('parked')])).toBe('parked')
  abort.abort()
  await expect(first).resolves.toEqual({ done: true, value: undefined })
  await expect(parkedWatch(abort.signal)[Symbol.asyncIterator]().next()).resolves.toEqual({ done: true, value: undefined })
})
