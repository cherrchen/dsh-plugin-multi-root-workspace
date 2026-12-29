import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadHostKoffiSync } from '../../packages/adapters/src/platform/koffi.ts'
import { verifyWindowsObject, windowsNative } from '../../packages/adapters/src/platform/windows.ts'

vi.mock('../../packages/adapters/src/platform/koffi.ts', () => ({ loadHostKoffiSync: vi.fn() }))

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' }, arch: { value: 'x64' } }))
})
afterEach(() => { vi.unstubAllGlobals() })

function host() {
  const calls: string[] = []
  const state = { restricted: false, failBind: false }
  const bind = vi.fn((prototype: string) => {
    if (state.failBind) throw new Error('binding unavailable')
    const name = prototype.split('(')[0]!.split(' ')[1]!
    return () => {
      calls.push(name)
      return name === 'IsTokenRestricted' ? Number(state.restricted) : 1
    }
  })
  const load = vi.fn(() => ({ func: bind }))
  const decode = vi.fn(() => 'descriptor')
  const api = { load, decode, errno: () => 0 }
  vi.mocked(loadHostKoffiSync).mockReturnValue(api)
  function nextUser(sid: string) {
    decode.mockReturnValueOnce('S-1-16-8192').mockReturnValueOnce(sid)
  }
  return { calls, state, load, bind, nextUser }
}

it('shares Win64 bindings while rechecking each token and rebuilding both descriptors', () => {
  const h = host()
  for (const sid of ['first', 'second']) {
    h.nextUser(sid)
    expect(windowsNative().sid).toBe(sid)
  }
  h.state.restricted = true
  expect(verifyWindowsObject('unused', true).ok).toBe(false)
  const count = (name: string) => h.calls.filter(call => call === name).length
  expect(count('OpenProcessToken')).toBe(3)
  expect(count('IsTokenRestricted')).toBe(3)
  expect(count('CloseHandle')).toBe(3)
  expect(count('GetTokenInformation')).toBe(8)
  expect(count('ConvertStringSecurityDescriptorToSecurityDescriptorW')).toBe(4)
  expect([h.load.mock.calls.length, h.bind.mock.calls.length]).toEqual([2, 13])
})

it('isolates hosts and DLLs and retries failed symbol resolution', () => {
  const first = host()
  first.nextUser('first')
  const win = windowsNative()
  const second = host()
  second.state.failBind = true
  expect(() => windowsNative()).toThrow('binding unavailable')
  second.state.failBind = false
  second.nextUser('second')
  const other = windowsNative()
  const prototype = 'int Example()'
  expect(other.k(prototype)).not.toBe(win.k(prototype))
  expect(other.k(prototype)).not.toBe(other.a(prototype))
  expect(other.k(prototype)).toBe(other.k(prototype))
})
