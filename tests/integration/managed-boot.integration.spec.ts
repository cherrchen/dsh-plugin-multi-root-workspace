import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { bootMedia } from '../support/managed-boot-media.ts'
import { supervisedBootFixture } from '../support/managed-boot-fixture.ts'

const cleanups: Array<() => void> = []
let base: string

beforeEach(() => {
  base = authorityFixtureDirectory('owner')
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const mediaLabel = process.env.DSH_TEST_BOOT_MEDIA
describe(mediaLabel ? 'packed DSH boot ' + mediaLabel : 'private DSH boot', () => {
  it.each([
    'missing', 'swapped', 'foreign', 'start-failure', 'revoked', 'success', 'grant-restart',
    'port-absent', 'port-cancel', 'port-swap', 'port-lost', 'port-mismatch', 'port-error', 'port-approved', 'port-late', 'port-lookup-late', 'port-revision',
  ])('supervises %s', async variant => {
    const media = mediaLabel === undefined ? undefined : await bootMedia(mediaLabel, cleanups)
    // Keep the fixture on the verified volume where possible. The child
    // independently checks that automatic temp grants cannot authorize it.
    let extra: string | undefined
    if (variant === 'grant-restart') {
      if (process.platform === 'darwin' || process.env.DSH_AUTHORITY_FIXTURE_ROOT ||
        (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true')) {
        extra = join(base, 'extra')
        mkdirSync(extra, { mode: 0o700 })
      } else {
        const fixture = createFixtureWorkspace('restore')
        cleanups.push(fixture.dispose)
        extra = canonicalPath(fixture.workspace)
      }
    }
    const { supervisor, plan, root, dsh, version, confirm } = await supervisedBootFixture(base, variant, media, extra)
    try {
      const child = supervisor.start()
      if (variant.startsWith('port-')) {
        const committed = ['port-approved', 'port-lookup-late', 'port-revision'].includes(variant)
        const ready = await child.ready
        if (ready) expect(await child.stop()).toBe(true)
        expect(existsSync(join(base, 'reviewed'))).toBe(variant !== 'port-absent')
        expect(existsSync(join(base, 'queried'))).toBe(committed)
        expect(existsSync(join(base, 'checked'))).toBe(true)
        expect(ready).toBe(!['port-swap', 'port-lost', 'port-late', 'port-lookup-late'].includes(variant))
        expect(existsSync(join(base, 'released-native'))).toBe(true)
        const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
        try {
          for (const table of ['commits', 'member', 'receipt']) {
            expect(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n).toBe(committed ? 1 : 0)
          }
        } finally { db.close() }
        return
      }
      if (variant !== 'success' && variant !== 'grant-restart') {
        expect(await child.ready).toBe(false)
        if (variant === 'revoked') expect(existsSync(join(base, 'withdrawn'))).toBe(true)
        expect(existsSync(join(base, 'started-native'))).toBe(false)
        expect(existsSync(join(base, 'released-native'))).toBe(variant !== 'missing')
        expect(existsSync(join(base, 'entered-native'))).toBe(variant === 'start-failure' || variant === 'revoked')
        return
      }
      const admitted = await child.ready
      const step = () => existsSync(join(base, 'grant-step')) ? readFileSync(join(base, 'grant-step'), 'utf8') : undefined
      expect(admitted, step()).toBe(true)
      const until = Date.now() + 60_000
      await expect(supervisor.activateEnhanced(child.run, version, until)).rejects.toThrow('confirmation-required')
      confirm()
      const intent = await supervisor.request(child.run, version, until)
      expect(() => supervisor.start(intent)).toThrow('intent-not-claimable')
      expect(await child.stop()).toBe(true)
      const successor = supervisor.start(intent)
      const ready = await successor.ready
      expect(ready, step()).toBe(true)
      expect(await successor.stop()).toBe(true)
      if (extra) {
        expect(existsSync(join(base, 'cancelled-restore'))).toBe(true)
        expect(readFileSync(join(base, 'primary', 'control'), 'utf8')).toBe('enhanced')
      }
      for (const mode of ['native', 'enhanced']) {
        expect(existsSync(join(base, 'started-' + mode))).toBe(true)
        if (extra) {
          expect(readFileSync(join(extra, mode), 'utf8')).toBe(mode)
        } else if (process.platform === 'darwin' && dsh === '0.2.3-alpha.4') {
          expect(readFileSync(join(base, 'primary', 'bash-' + mode), 'utf8')).toBe(mode)
          expect(existsSync(join(base, 'denied-' + mode))).toBe(false)
          expect(existsSync(join(base, 'preserved-' + mode))).toBe(true)
          expect(existsSync(join(base, 'drained-' + mode))).toBe(true)
        }
        expect(existsSync(join(base, 'released-' + mode))).toBe(true)
      }
      const db = new DatabaseSync(authorityStorePaths(root, plan.profile.store).database, { readOnly: true })
      try {
        if (extra) {
          expect(db.prepare('SELECT access FROM access_grant').all()).toEqual([{ access: 'read-only' }])
          expect(db.prepare('SELECT kind FROM commits ORDER BY rev').all().map(row => row.kind)).toEqual(['add', 'restore', 'access'])
        }
        const run = db.prepare('SELECT phase FROM host_run WHERE run=?')
        expect(run.get(child.run)?.phase).toBe('retired')
        expect(run.get(successor.run)?.phase).toBe('retired')
      } finally { db.close() }
    } finally {
      await supervisor.close()
      if (media) {
        expect(media.current()).toBe(true)
        const modes = variant === 'success' || variant === 'grant-restart' ? ['native', 'enhanced'] : ['native']
        for (const mode of modes) {
          expect(readFileSync(join(base, 'loaded-' + mode), 'utf8')).toBe(media.expected)
        }
      }
    }
  }, 60_000)
})
