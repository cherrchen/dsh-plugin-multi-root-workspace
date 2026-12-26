import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runCommand } from '../../scripts/lib/spawn-child.mjs'
import { superviseTermination } from '../../scripts/lib/process-supervisor.mjs'

function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function descendantFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-process-'))
  const record = join(directory, 'pid')
  const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(record)},String(child.pid));setInterval(()=>{},1000)`
  return { directory, record, source }
}

describe('owned process lifecycle', () => {
  it('reaps nested descendants after normal parent exit', { timeout: 10_000 }, async () => {
    const fixture = descendantFixture()
    try {
      const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(fixture.record)},String(child.pid));process.exit(0)`
      const result = await runCommand(process.execPath, ['-e', source], { cleanup: true })
      expect(result.code).toBe(0)
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(alive(pid)).toBe(false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it('acknowledges cancellation during startup without leaving an owned process', async () => {
    const fixture = descendantFixture()
    try {
      const controller = new AbortController()
      const running = runCommand(process.execPath, ['-e', fixture.source], {
        cleanup: true, signal: controller.signal, onSpawn: () => controller.abort(),
      })
      await expect(running).rejects.toThrow('interrupted')
      if (existsSync(fixture.record)) {
        expect(() => process.kill(Number(readFileSync(fixture.record, 'utf8')), 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
      }
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it('reaps nested descendants after cancellation', { timeout: 10_000 }, async () => {
    const fixture = descendantFixture()
    try {
      const controller = new AbortController()
      const running = runCommand(process.execPath, ['-e', fixture.source], { cleanup: true, signal: controller.signal })
      while (!existsSync(fixture.record)) await new Promise(resolve => setTimeout(resolve, 10))
      controller.abort()
      await expect(running).rejects.toThrow('interrupted')
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(alive(pid)).toBe(false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it.each([0, 7, 124, 'timeout'] as const)('independently observes descendant cleanup after %s', async outcome => {
    const fixture = descendantFixture()
    try {
      const source = outcome === 'timeout' ? fixture.source : fixture.source.replace(/;setInterval.*$/u, ';process.exit(' + outcome + ')')
      const task = runCommand(process.execPath, ['-e', source], {
        cleanup: true, shell: process.platform === 'win32' && outcome !== 7, timeoutMs: outcome === 'timeout' ? 1500 : 10_000,
      })
      if (outcome === 'timeout') await expect(task).rejects.toThrow('timed out')
      else expect(await task).toMatchObject({ code: outcome, ...(process.platform === 'win32' && { cleanupVerified: true }) })
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it('finishes Windows cleanup on an absent root without touching a live descendant', async () => {
    const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw Object.assign(new Error('missing process'), { code: 'ESRCH' })
    })
    try {
      const result = await superviseTermination(2_147_483_000, {
        platform: 'win32', descendants: [{ pid: process.pid, startedAtMs: Date.now() }],
      })
      expect(result).toEqual({ ok: true, survivors: [] })
      expect(probe.mock.calls).toEqual([[2_147_483_000, 0]])
    } finally { probe.mockRestore() }
  })

  it('does not treat a reused tracked PID as an owned survivor', { timeout: 10_000 }, async () => {
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const spawned = Promise.withResolvers<void>()
    unrelated.once('spawn', () => spawned.resolve())
    unrelated.once('error', spawned.reject)
    await spawned.promise
    try {
      const result = await superviseTermination(2_147_483_000, {
        descendants: [{ pid: unrelated.pid, startedAtMs: Date.now() - 60_000 }],
        graceMs: 50,
      })
      expect(result).toEqual({ ok: true, survivors: [] })
      expect(alive(unrelated.pid!)).toBe(true)
    } finally {
      try { unrelated.kill('SIGKILL') } catch { /* already gone */ }
    }
  })

  it('returns nonzero for child failure and rejects spawn failure', async () => {
    const failure = await runCommand(process.execPath, ['-e', 'process.exit(7)'], { cleanup: true })
    expect(failure.code).toBe(7)
    await expect(runCommand('dsh-command-that-does-not-exist', [], { cleanup: true })).rejects.toThrow()
  })

  it('does not leave timed-out descendants alive', async () => {
    const fixture = descendantFixture()
    try {
      await expect(runCommand(process.execPath, ['-e', fixture.source], { cleanup: true, timeoutMs: 150 })).rejects.toThrow('timed out')
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(alive(pid)).toBe(false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it('Windows tree cleanup checks command exit rather than fire-and-forget', () => {
    const supervisor = readFileSync('scripts/lib/process-supervisor.mjs', 'utf8')
    expect(supervisor).toContain('taskkill.exe')
    expect(supervisor).toContain('survivors')
    expect(supervisor).not.toContain('() => resolve())')
    const result = spawnSync(process.execPath, ['--check', 'scripts/lib/process-supervisor.mjs'])
    expect(result.status).toBe(0)
  })
})
