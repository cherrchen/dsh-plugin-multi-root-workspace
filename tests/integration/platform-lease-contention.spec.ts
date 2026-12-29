import { chmodSync, closeSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { afterEach, expect, it, vi } from 'vitest'
import { consumeLeaseContention, createPlatformLeaseProvider } from '../../packages/adapters/src/platform/lease.ts'
import { createPlatformFixture } from '../support/platform-fixture.ts'

vi.mock('@deepseek-ai/node-addon-system/flock', { spy: true })
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, closeSync: vi.fn(fs.closeSync) }
})

afterEach(() => vi.resetAllMocks())

function setup() {
  const fixture = createPlatformFixture('lease-proof')
  const { directory, lease } = fixture.paths()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const options = { directory, store: fixture.store }
  const provider = createPlatformLeaseProvider(options)
  const acquire = () => provider.acquire(fixture.profile, fixture.budget)
  function replace() {
    unlinkSync(lease)
    writeFileSync(lease, 'replacement', { mode: 0o600 })
  }
  return { fixture, options, provider, acquire, replace, lease }
}

const native = (await vi.importActual<typeof import('@deepseek-ai/node-addon-system/flock')>('@deepseek-ai/node-addon-system/flock')).tryLockExclusive
const posix = it.skipIf(process.platform === 'win32')

posix('binds concurrent real flock denials to their exact result and provider once', async () => {
  const { fixture, options, provider, acquire } = setup()
  const holder = await acquire()
  try {
    if (!holder.ok) throw new Error(holder.error.message)
    const [first, second] = await Promise.all([acquire(), acquire()])
    expect(first).toMatchObject({ ok: false, error: { code: 'registry-contended' } })
    expect(consumeLeaseContention(createPlatformLeaseProvider(options), first)).toBe(false)
    expect(consumeLeaseContention(provider, structuredClone(first))).toBe(false)
    expect(consumeLeaseContention(provider, second)).toBe(true)
    expect(consumeLeaseContention(provider, first)).toBe(true)
    expect(consumeLeaseContention(provider, first)).toBe(false)
  } finally {
    if (holder.ok) await holder.value.dispose()
    fixture.dispose()
  }
})

posix('keeps replacement and EINTR exhaustion separate from real contention', async () => {
  const { fixture, provider, acquire, replace } = setup()
  const lock = vi.mocked(tryLockExclusive)

  try {
    for (const attempt of [
      (fd: number) => { replace(); return native(fd) },
      () => Promise.reject(Object.assign(new Error(), { code: 'EINTR' })),
    ]) {
      lock.mockImplementation(attempt)
      const denied = await acquire()
      expect(denied).toMatchObject({ ok: false, error: { code: 'registry-contended' } })
      expect(lock).toHaveBeenCalledTimes(4)
      expect(consumeLeaseContention(provider, denied)).toBe(false)
      lock.mockReset()
    }
    lock.mockImplementationOnce((fd) => { replace(); return native(fd) })
    const held = await acquire()
    if (!held.ok) throw new Error(held.error.message)
    try {
      expect(held.value.assertHeld().ok).toBe(true)
      expect(lock).toHaveBeenCalledTimes(2)
    } finally { await held.value.dispose() }
  } finally { fixture.dispose() }
})

posix('rejects stale busy inodes, missing paths, unverified errors and close failures', async () => {
  const { fixture, provider, acquire, replace, lease } = setup()
  const holder = await acquire()
  try {
    if (!holder.ok) throw new Error(holder.error.message)
    const lock = vi.mocked(tryLockExclusive)

    lock.mockRejectedValueOnce({ code: 'EAGAIN' })
    const [unproven, busy] = await Promise.all([acquire(), acquire()])
    expect(consumeLeaseContention(provider, unproven)).toBe(false)
    expect(consumeLeaseContention(provider, busy)).toBe(true)
    lock.mockRejectedValueOnce({ code: 'EBUSY', syscall: 'flock' })
    expect(consumeLeaseContention(provider, await acquire())).toBe(false)
    lock.mockImplementationOnce((fd) => { chmodSync(lease, 0o644); return native(fd) })
    const widened = await acquire()
    expect(widened).toMatchObject({ error: { code: 'registry-contended' } })
    expect(consumeLeaseContention(provider, widened)).toBe(false)
    chmodSync(lease, 0o600)
    lock.mockImplementationOnce(async (fd) => {
      const close = vi.mocked(closeSync).getMockImplementation()!
      vi.mocked(closeSync).mockImplementationOnce((file) => { close(file); throw new Error('close failed') })
      await native(fd)
    })
    await expect(acquire()).rejects.toThrow('close failed')
    lock.mockImplementationOnce((fd) => { replace(); return native(fd) })
    const stale = await acquire()
    expect(stale).toMatchObject({ error: { code: 'registry-contended' } })
    expect(consumeLeaseContention(provider, stale)).toBe(false)
    const replacement = await acquire()
    if (!replacement.ok) throw new Error(replacement.error.message)
    try {
      lock.mockImplementationOnce((fd) => { unlinkSync(lease); return native(fd) })
      const missing = await acquire()
      expect(missing).toMatchObject({ error: { code: 'registry-contended' } })
      expect(consumeLeaseContention(provider, missing)).toBe(false)
    } finally { await replacement.value.dispose() }
  } finally {
    if (holder.ok) await holder.value.dispose()
    fixture.dispose()
  }
})

posix('never treats a missing lease path or repeated ENOENT as a busy lock', async () => {
  const { fixture, provider, acquire, lease } = setup()
  const lock = vi.mocked(tryLockExclusive)
  const close = vi.mocked(closeSync).getMockImplementation()!
  try {
    for (const transient of [true, false]) {
      lock.mockClear().mockImplementation(async fd => {
        await native(fd)
        unlinkSync(lease)
        if (transient) {
          // Restore the name only after lstat has observed the missing file.
          vi.mocked(closeSync).mockImplementationOnce(file => {
            close(file)
            writeFileSync(lease, 'replacement', { mode: 0o600 })
          })
        }
      })
      const result = await acquire()
      expect(lock).toHaveBeenCalledTimes(transient ? 4 : 1)
      expect(result).toMatchObject({ ok: false, error: { code: transient ? 'registry-contended' : 'store-file-unsafe' } })
      expect(consumeLeaseContention(provider, result)).toBe(false)
    }
  } finally { fixture.dispose() }
})
