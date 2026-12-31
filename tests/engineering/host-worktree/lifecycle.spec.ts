import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { installDirectory } from '../../../src/production/managed-directory.ts'

// Structural teardown check only. No Session or operation is supplied here.
it('restores every previously wrapped method if a later installation fails', () => {
  const original = { stat() {}, read() {}, readBytes() {}, list() {}, changes() {} }
  const service = { ...original }
  Object.defineProperty(service, 'changes', { value: original.changes, configurable: false, writable: false })
  const inject = vi.fn((_keys: string[], apply: (scope: unknown) => void) => {
    apply({ get: () => service })
  })
  const unused = vi.fn()
  expect(() => installDirectory({ inject } as unknown as Context, {
    list: unused, stat: unused, read: unused, readBytes: unused,
  })).toThrow()
  expect(inject).toHaveBeenCalledOnce()
  expect(unused).not.toHaveBeenCalled()
  for (const method of Object.keys(original) as (keyof typeof original)[]) {
    expect(service[method]).toBe(original[method])
  }
})
