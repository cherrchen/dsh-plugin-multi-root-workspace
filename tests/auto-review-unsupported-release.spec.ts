import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { apply } from '../src/auto-review/entry.ts'

it('rejects an unknown release before Auto Review loads or takes over the official reviewer', async () => {
  const effect = vi.fn()
  const plugin = vi.fn()
  const ctx = { multiRootCompat: { release: undefined }, effect, plugin } as unknown as Context
  await expect(apply(ctx)).rejects.toThrow(/requires one of DSH.*installed: \(unknown\)/)
  expect(effect).not.toHaveBeenCalled()
  expect(plugin).not.toHaveBeenCalled()
})
