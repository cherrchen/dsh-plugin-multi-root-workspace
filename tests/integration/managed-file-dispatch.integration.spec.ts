import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { supervisedBootFixture } from '../support/managed-boot-fixture.ts'

it.each(['file-effects', 'file-no-move'])('binds the built Host to real file tools in both modes (%s)', async variant => {
  const base = authorityFixtureDirectory('owner')
  try {
    const { supervisor, version, confirm, dsh } = await supervisedBootFixture(base, variant)
    const ready = async (child: ReturnType<typeof supervisor.start>, mode: string) => {
      const result = await child.ready
      const checkpoint = join(base, 'files-' + mode)
      expect(result, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'boot failed').toBe(true)
      expect(readFileSync(checkpoint, 'utf8')).toBe('complete')
      const root = join(base, 'extra-' + mode)
      if (dsh === '0.2.3-alpha.4' && variant === 'file-effects' && mode === 'enhanced') {
        expect(readFileSync(join(root, 'moved'), 'utf8')).toBe('two\n')
        expect(readFileSync(join(root, 'kept'), 'utf8')).toBe('external\n')
        expect(readFileSync(join(root, 'kept-dest'), 'utf8')).toBe('two\n')
        expect(existsSync(join(root, 'lost'))).toBe(false)
        expect(readFileSync(join(root, 'lost-dest'), 'utf8')).toBe('two\n')
      } else {
        expect(existsSync(join(root, 'moved'))).toBe(false)
      }
    }
    try {
      const native = supervisor.start()
      await ready(native, 'native')
      confirm()
      const intent = await supervisor.request(native.run, version, Date.now() + 60_000)
      expect(await native.stop()).toBe(true)
      const enhanced = supervisor.start(intent)
      await ready(enhanced, 'enhanced')
      expect(await enhanced.stop()).toBe(true)
    } finally { await supervisor.close() }
  } finally { rmSync(base, { recursive: true, force: true }) }
}, 60_000)

it('cancels in-flight managed file writes and moves deterministically (file-cancel)', async () => {
  const base = authorityFixtureDirectory('owner')
  try {
    const { supervisor, version, confirm, dsh } = await supervisedBootFixture(base, 'file-cancel')
    const ready = async (child: ReturnType<typeof supervisor.start>, mode: string) => {
      const result = await child.ready
      const checkpoint = join(base, 'files-' + mode)
      expect(result, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'boot failed').toBe(true)
      expect(readFileSync(checkpoint, 'utf8')).toBe('complete')
      const root = join(base, 'extra-' + mode)
      expect(existsSync(join(root, 'cw-before'))).toBe(false)
      expect(existsSync(join(root, 'cw-pre'))).toBe(false)
      expect(readFileSync(join(root, 'cw-post'), 'utf8')).toBe('committed')
      expect(readFileSync(join(root, 'cw-recovered'), 'utf8')).toBe('alive')
      if (mode === 'enhanced' && dsh === '0.2.3-alpha.4') {
        expect(readFileSync(join(root, 'cm-pre-src'), 'utf8')).toBe('one\n')
        expect(existsSync(join(root, 'cm-pre-dst'))).toBe(false)
        expect(existsSync(join(root, 'cm-post-src'))).toBe(false)
        expect(readFileSync(join(root, 'cm-post-dst'), 'utf8')).toBe('two\n')
        expect(existsSync(join(root, 'cm-post-skip'))).toBe(false)
      }
      expect(readdirSync(root).filter(name => name.endsWith('.mrw-stage') || name.endsWith('.tmpdir'))).toEqual([])
    }
    try {
      const native = supervisor.start()
      await ready(native, 'native')
      confirm()
      const intent = await supervisor.request(native.run, version, Date.now() + 60_000)
      expect(await native.stop()).toBe(true)
      const enhanced = supervisor.start(intent)
      await ready(enhanced, 'enhanced')
      expect(await enhanced.stop()).toBe(true)
    } finally { await supervisor.close() }
  } finally { rmSync(base, { recursive: true, force: true }) }
}, 60_000)

const staging = (name: string) => name.endsWith('.mrw-stage') || name.endsWith('.tmpdir')

async function checkEdits(variant: 'file-edit' | 'file-concurrent') {
  const base = authorityFixtureDirectory('owner')
  try {
    const { supervisor, version, confirm, dsh } = await supervisedBootFixture(base, variant)
    const ready = async (child: ReturnType<typeof supervisor.start>, mode: string) => {
      const result = await child.ready
      const checkpoint = join(base, 'files-' + mode)
      expect(result, existsSync(checkpoint) ? readFileSync(checkpoint, 'utf8') : 'boot failed').toBe(true)
      expect(readFileSync(checkpoint, 'utf8')).toBe('complete')
      const root = join(base, 'extra-' + mode)
      if (variant === 'file-edit' && dsh === '0.2.2-rc.5') {
        expect(readFileSync(join(root, 'ed-literal'), 'utf8')).toBe('alpha beta gamma\n')
      } else if (variant === 'file-edit') {
        expect(readFileSync(join(root, 'ed-literal'), 'utf8')).toBe('alpha BETA gamma\n')
        expect(readFileSync(join(root, 'ed-ambig'), 'utf8')).toBe('z y z\n')
        expect(readFileSync(join(root, 'ed-guarded'), 'utf8')).toBe('V1\nv2\n')
        expect(readFileSync(join(root, 'ed-crlf'), 'utf8')).toBe('a\r\nB\r\n')
        if (process.platform !== 'win32') {
          expect(readFileSync(join(root, 'ed-mode'), 'utf8')).toBe('kept\n')
          expect(statSync(join(root, 'ed-mode')).mode & 0o777).toBe(0o640)
        }
        expect(readFileSync(join(root, 'deep', 'nested', 'leaf'), 'utf8')).toBe('deep\n')
        expect(readFileSync(join(base, 'escaped-' + mode), 'utf8')).toBe('x\n')
        expect(readdirSync(join(root, 'deep', 'nested')).filter(staging)).toEqual([])
      } else {
        expect(readFileSync(join(root, 'cc-a'), 'utf8')).toBe('A1\n')
        expect(readFileSync(join(root, 'cc-b'), 'utf8')).toBe('B1\n')
        expect(readFileSync(join(root, 'cc-shared'), 'utf8')).toBe('recovered\n')
      }
      expect(readdirSync(root).filter(staging)).toEqual([])
    }
    try {
      const native = supervisor.start()
      await ready(native, 'native')
      confirm()
      const intent = await supervisor.request(native.run, version, Date.now() + 60_000)
      expect(await native.stop()).toBe(true)
      const enhanced = supervisor.start(intent)
      await ready(enhanced, 'enhanced')
      expect(await enhanced.stop()).toBe(true)
    } finally { await supervisor.close() }
  } finally { rmSync(base, { recursive: true, force: true }) }
}

it('enforces the version-specific managed edit contract in both modes', () => checkEdits('file-edit'), 60_000)

it('serializes conflicting managed mutations and recovers on a fresh version in both modes',
  () => checkEdits('file-concurrent'), 60_000)
