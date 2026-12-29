import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { darwinAclWidening } from '../../packages/adapters/src/platform/acl.ts'
import { hasNoDarwinAcl } from '../../packages/adapters/src/platform/darwin-acl.ts'

const supported = process.platform === 'darwin' && process.arch === 'arm64'

afterEach(() => {
  vi.doUnmock('../../packages/adapters/src/platform/koffi.ts')
  vi.restoreAllMocks()
  vi.resetModules()
})

it.runIf(supported)('observes ACL changes on the same real directory without retaining the previous decision', () => {
  const path = mkdtempSync(join(tmpdir(), 'acl-'))
  try {
    const uid = process.getuid!()
    expect(hasNoDarwinAcl(path)).toBe(true)
    expect(darwinAclWidening(path, uid)).toBeUndefined()
    execFileSync('/bin/chmod', ['+a', 'everyone deny write', path])
    expect(hasNoDarwinAcl(path)).toBe(false)
    expect(darwinAclWidening(path, uid)).toBeUndefined()
    execFileSync('/bin/chmod', ['+a', 'everyone allow read', path])
    expect(hasNoDarwinAcl(path)).toBe(false)
    expect(darwinAclWidening(path, uid)).toContain('ACL entry widens access')
    execFileSync('/bin/chmod', ['-N', path])
    expect(hasNoDarwinAcl(path)).toBe(true)
  } finally {
    rmdirSync(path)
  }
})

it.runIf(supported)('releases each acquired filesec and falls back on failed or incomplete observations', async () => {
  const free = vi.fn()
  const init = vi.fn().mockReturnValueOnce(null).mockReturnValue(1n)
  const stat = vi.fn().mockReturnValueOnce(-1).mockReturnValue(0)
  const query = vi.fn().mockReturnValueOnce(-1).mockReturnValueOnce(0).mockImplementation(() => { throw new Error('query') })
  const func = (prototype: string) => {
    if (prototype.includes('filesec_init')) return init
    if (prototype.includes('lstatx_np')) return stat
    if (prototype.includes('filesec_query_property')) return query
    return free
  }
  vi.doMock('../../packages/adapters/src/platform/koffi.ts', () => ({ loadHostKoffiSync: () => ({ load: () => ({ func }) }) }))
  const { darwinAclWidening: inspect } = await import('../../packages/adapters/src/platform/acl.ts')
  const path = mkdtempSync(join(tmpdir(), 'acl-'))
  try {
    execFileSync('/bin/chmod', ['+a', 'everyone allow read', path])
    for (let count = 0; count < 5; count++) {
      expect(inspect(path, 0)).toContain('ACL entry widens access')
      expect(free).toHaveBeenCalledTimes(count)
    }
    expect(query).toHaveBeenCalledTimes(3)
  } finally {
    rmdirSync(path)
  }
})

it('skips Darwin observation on other platforms', () => {
  const platform = process.platform
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    expect(hasNoDarwinAcl('/missing')).toBe(false)
    expect(darwinAclWidening('/missing', 0)).toBeUndefined()
  } finally {
    Object.defineProperty(process, 'platform', { value: platform })
  }
})

it.runIf(supported)('uses ls on unsupported Darwin CPUs and fails closed when neither reader succeeds', async () => {
  const arch = process.arch
  const path = mkdtempSync(join(tmpdir(), 'acl-'))
  try {
    execFileSync('/bin/chmod', ['+a', 'everyone allow read', path])
    Object.defineProperty(process, 'arch', { value: 'x64' })
    expect(hasNoDarwinAcl(path)).toBe(false)
    expect(darwinAclWidening(path, 0)).toContain('ACL entry widens access')
  } finally {
    Object.defineProperty(process, 'arch', { value: arch })
    rmdirSync(path)
  }
  vi.doMock('../../packages/adapters/src/platform/koffi.ts', () => ({
    loadHostKoffiSync: () => { throw new Error('unavailable') },
  }))
  const { darwinAclWidening: inspect } = await import('../../packages/adapters/src/platform/acl.ts')
  expect(inspect(path, 0)).toContain('could not observe the ACL')
})
