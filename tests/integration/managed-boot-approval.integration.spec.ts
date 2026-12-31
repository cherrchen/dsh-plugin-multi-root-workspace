import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { supervisedBootFixture } from '../support/managed-boot-fixture.ts'

const cases = ['native', 'enhanced'].flatMap(mode =>
  ['prepare-patch', 'prepare-home', 'prepare-append', 'live-patch', 'live-home', 'live-content', 'current-content']
    .map(change => ({ mode, change })))

it.each(cases)('retires a changed supervised DSH approval ($mode $change)', async ({ mode, change }) => {
  const base = authorityFixtureDirectory('owner')
  try {
    const { supervisor, version, confirm, dsh } = await supervisedBootFixture(base, 'approval-' + mode + '-' + change)
    try {
      let child = supervisor.start()
      if (mode === 'enhanced') {
        expect(await child.ready).toBe(true)
        confirm()
        const intent = await supervisor.request(child.run, version, Date.now() + 60_000)
        expect(await child.stop()).toBe(true)
        child = supervisor.start(intent)
      }
      const ready = await child.ready
      if (ready) await child.stop()
      const live = !change.startsWith('prepare-')
      expect(readFileSync(join(base, 'approval-changed'), 'utf8')).toBe(dsh)
      expect(ready).toBe(false)
      expect(existsSync(join(base, 'rechecked-changed'))).toBe(false)
      expect(existsSync(join(base, 'entered-' + mode))).toBe(live)
      expect(existsSync(join(base, 'withdrawn'))).toBe(live)
      expect(existsSync(join(base, 'started-' + mode))).toBe(false)
      expect(existsSync(join(base, 'released-' + mode))).toBe(true)
    } finally { await supervisor.close() }
  } finally { rmSync(base, { recursive: true, force: true }) }
}, 60_000)
