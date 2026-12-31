import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runCommand } from '../../scripts/lib/spawn-child.mjs'
import { ownedDescendants, rememberOwned, rememberRoot, superviseTermination, trackedSpawns } from '../../scripts/lib/process-supervisor.mjs'
import procStatGone from '../../scripts/lib/proc-stat-gone.cjs'
import { runMeasured } from '../../scripts/lib/process-metrics.mjs'

function alive(pid: number) {
  try { process.kill(pid, 0); return true } catch { return false }
}

// Redirect only the fixture's stat read. Process liveness, identity binding
// and error propagation still use the real supervisor.
async function withStatReader(pid: number, read: () => string, check: (bind: typeof rememberRoot) => void) {
  vi.resetModules()
  vi.doMock('node:fs', async importOriginal => {
    const fs = await importOriginal<typeof import('node:fs')>()
    return {
      ...fs,
      readFileSync(file: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) {
        return file === '/proc/' + pid + '/stat' ? read() : fs.readFileSync(file, options)
      },
    }
  })
  try { check((await import('../../scripts/lib/process-supervisor.mjs')).rememberRoot) }
  finally { vi.doUnmock('node:fs'); vi.resetModules() }
}

function descendantFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-process-'))
  const record = join(directory, 'pid')
  const source = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(record)},String(child.pid));setInterval(()=>{},1000)`
  return { directory, record, source }
}

describe('owned process lifecycle', () => {
  it.skipIf(process.platform === 'win32')('removes private tracking on synchronous spawn and observer failures', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'launch-'))
    const onCleanup = vi.fn()
    vi.stubEnv('TMPDIR', directory)
    try {
      await expect(runCommand(process.execPath, ['bad\0arg'], { cleanup: true, onCleanup }))
        .rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' })
      expect(onCleanup).not.toHaveBeenCalled()
      expect(readdirSync(directory)).toEqual([])
      let pid = 0
      const failure = new Error('observer failed')
      await expect(runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        cleanup: true, onSpawn(child: { pid: number }) { pid = child.pid; throw failure },
        onCleanup() { onCleanup(readdirSync(directory)) },
      })).rejects.toBe(failure)
      expect(pid).toBeGreaterThan(0)
      expect(alive(pid)).toBe(false)
      expect(onCleanup).toHaveBeenCalledWith([])
    } finally {
      vi.unstubAllEnvs()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('keeps cancellation and removal failures separate and withholds cleanup confirmation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'teardown-'))
    const removal = new Error('tracking removal failed')
    const controller = new AbortController()
    const onCleanup = vi.fn()
    vi.stubEnv('TMPDIR', directory)
    vi.resetModules()
    vi.doMock('node:fs', async importOriginal => {
      const fs = await importOriginal<typeof import('node:fs')>()
      return {
        ...fs,
        rmSync(path: Parameters<typeof rmSync>[0], options?: Parameters<typeof rmSync>[1]) {
          if (String(path).startsWith(join(directory, 'dsh-process-'))) throw removal
          fs.rmSync(path, options)
        },
      }
    })
    try {
      const { runCommand: run } = await import('../../scripts/lib/spawn-child.mjs')
      await expect(run(process.execPath, ['-e', 'process.exit(0)'], { cleanup: true, onCleanup })).rejects.toBe(removal)
      expect(onCleanup).not.toHaveBeenCalled()
      const task = run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        cleanup: true, signal: controller.signal, onSpawn: () => controller.abort(), onCleanup,
      })
      await expect(task).rejects.toMatchObject({
        cause: expect.objectContaining({ cause: controller.signal.reason }),
        errors: [expect.objectContaining({ message: expect.stringContaining('interrupted by cancelled') }), removal],
      })
      expect(onCleanup).not.toHaveBeenCalled()
      expect(readdirSync(directory)).toHaveLength(2)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
      vi.unstubAllEnvs()
      rmSync(directory, { recursive: true, force: true })
    }
  })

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

  // A signal-0 probe proves the PID number is bound, not that the tracked
  // process survived: a spawn still entering the table or a PID recycled
  // after the snapshot is live yet absent. Synthetic tables and a scripted
  // probe exercise the fresh-sample decision without any real process.
  function psMock(tables: string[]) {
    const queue = [...tables]
    return async (importOriginal: () => Promise<typeof import('node:child_process')>) => {
      const cp = await importOriginal()
      return {
        ...cp,
        execFile(file: string, args: readonly string[], options: unknown, callback?: (error: unknown, stdout: string) => void) {
          const cb = (typeof options === 'function' ? options : callback)!
          if (file !== 'ps' || queue.length === 0) cb(new Error('unexpected process sample'), '')
          else cb(null, queue.shift()!)
          return { kill() {}, unref() {} } as never
        },
      }
    }
  }

  async function withTableSupervisor(tables: string[], births = new Map<number, number>()) {
    vi.resetModules()
    vi.doMock('node:child_process', psMock(tables))
    if (process.platform === 'linux') {
      vi.doMock('node:fs', async importOriginal => {
        const fs = await importOriginal<typeof import('node:fs')>()
        return {
          ...fs,
          readlinkSync(path: Parameters<typeof fs.readlinkSync>[0]) {
            return path === '/proc/self/ns/pid' ? 'pid:[1]' as never : fs.readlinkSync(path)
          },
          readFileSync(file: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) {
            const tick = births.get(Number(/^\/proc\/(\d+)\/stat$/u.exec(String(file))?.[1]))
            return tick === undefined ? fs.readFileSync(file, options as never)
              : `1 (fixture) S ${process.pid} ${'0 '.repeat(17)}${tick}` as never
          },
        }
      })
    }
    return await import('../../scripts/lib/process-supervisor.mjs')
  }

  const unmockTable = () => {
    vi.doUnmock('node:child_process')
    vi.doUnmock('node:fs')
    vi.resetModules()
  }

  const esrch = () => Object.assign(new Error('missing process'), { code: 'ESRCH' })
  const selfRow = () => `${process.pid} 1 ${process.pid} Ss 01:00`

  it.skipIf(process.platform === 'win32')('confirms a live tracked PID absent from one snapshot by a fresh sample', async () => {
    const root = 2_147_483_000
    const pid = 2_147_483_001
    const live = new Set([pid])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) { live.delete(Math.abs(target)); return true }
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${selfRow()}\n${pid} ${process.pid} ${pid} S 00:00`,
        selfRow(),
      ], new Map([[pid, 900]]))
      const birth = process.platform === 'linux' ? 'pid:[1]:900' : '-'
      const descendants = [...mod.trackedSpawns(`${pid} ${Date.now()} ${process.pid} ${birth}\n`, root, true)]
      const result = await mod.superviseTermination(root, { descendants, graceMs: 5 })
      expect(result).toMatchObject({ ok: true, survivors: [], cleaned: [pid] })
      expect(probe.mock.calls).toContainEqual([pid, 'SIGTERM'])
    } finally {
      probe.mockRestore()
      unmockTable()
    }
  })

  it.skipIf(process.platform === 'win32')('releases a tracked number recycled after the snapshot without signaling', async () => {
    const root = 2_147_483_000
    const pid = 2_147_483_001
    const live = new Set([pid])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) throw new Error('unverified ownership')
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${selfRow()}\n${pid} 1 ${pid} S 00:00`,
        selfRow(),
      ], new Map([[pid, 901]]))
      const birth = process.platform === 'linux' ? 'pid:[1]:900' : '-'
      const descendants = [...mod.trackedSpawns(`${pid} ${Date.now() - 60_000} ${process.pid} ${birth}\n`, root, true)]
      expect(await mod.superviseTermination(root, { descendants, graceMs: 5 }))
        .toEqual({ ok: true, survivors: [] })
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
    } finally {
      probe.mockRestore()
      unmockTable()
    }
  })

  it.skipIf(process.platform === 'win32')('still fails closed on a bound number missing after a fresh sample', async () => {
    const root = 2_147_483_000
    const pid = 2_147_483_001
    const live = new Set([pid])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) throw new Error('unverified ownership')
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([selfRow(), selfRow()], new Map([[pid, 900]]))
      const birth = process.platform === 'linux' ? 'pid:[1]:900' : '-'
      const descendants = [...mod.trackedSpawns(`${pid} ${Date.now()} ${process.pid} ${birth}\n`, root, true)]
      expect(await mod.superviseTermination(root, { descendants, graceMs: 5 }))
        .toEqual({ ok: false, survivors: [], reason: '[process] live owned process missing from snapshot' })
    } finally {
      probe.mockRestore()
      unmockTable()
    }
  })

  it.skipIf(process.platform === 'win32')('releases a number that unbinds between the probe and the fresh sample', async () => {
    const root = 2_147_483_000
    const pid = 2_147_483_001
    let bound = true
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) throw new Error('unverified ownership')
      if (target === pid && bound) { bound = false; return true }
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([selfRow(), selfRow(), selfRow()])
      const birth = process.platform === 'linux' ? 'pid:[1]:900' : '-'
      const descendants = [...mod.trackedSpawns(`${pid} ${Date.now()} ${process.pid} ${birth}\n`, root, true)]
      expect(await mod.superviseTermination(root, { descendants, graceMs: 5 }))
        .toEqual({ ok: true, survivors: [] })
    } finally {
      probe.mockRestore()
      unmockTable()
    }
  })

  it.skipIf(process.platform === 'win32')('confirms a live root absent from one snapshot by a fresh sample', async () => {
    const root = 2_147_483_000
    const live = new Set([root])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) { live.delete(Math.abs(target)); return true }
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${selfRow()}\n${root} ${process.pid} ${root} S 00:00`,
        selfRow(),
      ], new Map([[root, 900]]))
      const observed = new Map()
      mod.rememberRoot(observed, { pid: root, exitCode: null, signalCode: null }, Date.now())
      const result = await mod.superviseTermination(root, { descendants: [...observed.values()], graceMs: 5 })
      expect(result).toMatchObject({ ok: true, survivors: [], cleaned: [root] })
      // Group membership is inferred from the same fresh sample, so the
      // root terminates through its process group rather than a bare PID.
      expect(probe.mock.calls).toContainEqual([-root, 'SIGTERM'])
    } finally {
      probe.mockRestore()
      unmockTable()
    }
  })

  // Every fresh sample faces the same integrity gate as the first: a table
  // missing this supervisor's own row is a remnant that can neither verify
  // an owned process nor attest cleanup, no matter which rows it carries.
  it.skipIf(process.platform === 'win32')('refuses to verify a tracked PID from a fresh sample missing itself', async () => {
    const root = 2_147_483_000
    const pid = 2_147_483_001
    const now = 1_700_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const live = new Set([pid])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) throw new Error('signalled from a remnant sample')
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${pid} ${process.pid} ${pid} S 00:00`,
      ], new Map([[pid, 900]]))
      const birth = process.platform === 'linux' ? 'pid:[1]:900' : '-'
      const descendants = [...mod.trackedSpawns(`${pid} ${now} ${process.pid} ${birth}\n`, root, true)]
      expect(await mod.superviseTermination(root, { descendants, graceMs: 5 }))
        .toEqual({ ok: false, survivors: [], reason: '[process] incomplete process snapshot' })
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
    } finally {
      clock.mockRestore()
      probe.mockRestore()
      unmockTable()
    }
  })

  it.skipIf(process.platform === 'win32')('refuses to adopt a root from a fresh sample missing itself', async () => {
    const root = 2_147_483_000
    const now = 1_700_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const live = new Set([root])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) throw new Error('signalled from a remnant sample')
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${root} ${process.pid} ${root} S 00:00`,
      ], new Map([[root, 900]]))
      const observed = new Map()
      mod.rememberRoot(observed, { pid: root, exitCode: null, signalCode: null }, now)
      expect(await mod.superviseTermination(root, { descendants: [...observed.values()], graceMs: 5 }))
        .toEqual({ ok: false, survivors: [], reason: '[process] incomplete process snapshot' })
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
    } finally {
      clock.mockRestore()
      probe.mockRestore()
      unmockTable()
    }
  })

  // The fresh sample that proves the root also decides group membership and
  // descendants: a group member that only exists in the fresh sample must be
  // terminated through the group signal in the same round.
  it.skipIf(process.platform === 'win32')('infers group and descendants from the same fresh sample that holds the root', async () => {
    const root = 2_147_483_000
    const member = 2_147_483_002
    const now = 1_700_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const live = new Set([root, member])
    const probe = vi.spyOn(process, 'kill').mockImplementation((target: number, signal: string | number) => {
      if (signal !== 0) {
        if (target < 0) live.clear()
        else live.delete(target)
        return true
      }
      if (live.has(target)) return true
      throw esrch()
    })
    try {
      const mod = await withTableSupervisor([
        selfRow(),
        `${selfRow()}\n${root} ${process.pid} ${root} S 00:00\n${member} 1 ${root} S 00:00`,
        selfRow(),
      ], new Map([[root, 900], [member, 901]]))
      const observed = new Map()
      mod.rememberRoot(observed, { pid: root, exitCode: null, signalCode: null }, now)
      expect(await mod.superviseTermination(root, { descendants: [...observed.values()], graceMs: 5 }))
        .toEqual({ ok: true, survivors: [], cleaned: [root, member] })
      expect(probe.mock.calls).toContainEqual([-root, 'SIGTERM'])
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[-root, 'SIGTERM']])
    } finally {
      clock.mockRestore()
      probe.mockRestore()
      unmockTable()
    }
  })

  it('never interprets a partial tracking append as a live PID', () => {
    const birth = process.platform === 'linux' ? 'pid:[101]:900' : '-'
    const record = `45 10000 44 ${birth}\n`
    expect([...trackedSpawns(record + '27', 44)]).toMatchObject([{ pid: 45, ppid: 44, startedAtMs: 10000, birth }])
    expect(() => [...trackedSpawns(record + '27', 44, true)]).toThrow('incomplete tracking record')
    for (const line of ['27', '27 100', '0 100 44 ' + birth, '45 100 44 unknown']) {
      expect(() => [...trackedSpawns(line + '\n', 44, true)]).toThrow('tracking')
    }
  })

  it.skipIf(process.platform === 'win32')('preserves hook identity across ps refreshes and repeated PID records', async () => {
    const own = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    const exited = new Promise<void>(resolve => own.once('exit', () => resolve()))
    const pid = own.pid!
    try {
      const sampled = (await ownedDescendants(process.pid)).find((row: { pid: number }) => row.pid === pid)!
      const birth = sampled.birth ?? '-'
      const precise = [...trackedSpawns(`${pid} ${sampled.startedAtMs - 1} ${process.pid} ${birth}\n`, process.pid)][0]
      const observed = new Map()
      for (const row of [sampled, precise, sampled]) rememberOwned(observed, process.pid, row)
      expect(observed.get(pid)).toBe(precise)
      if (process.platform === 'linux') {
        const namespace = readlinkSync('/proc/self/ns/pid')
        const start = BigInt(birth.split(':').at(-1)!)
        const delayed = `${pid} ${Date.now() + 3000} ${process.pid}`
        for (const token of [`pid:[1]:${start + 2n}`, `${namespace}:${start - 1n}`]) {
          for (const row of trackedSpawns(`${delayed} ${token}\n`, process.pid)) rememberOwned(observed, process.pid, row)
        }
        expect(observed.get(pid)).toBe(precise)
        const [later] = trackedSpawns(`${pid} 1 ${process.pid} ${namespace}:${start + 1n}\n`, process.pid)
        for (const row of [later, precise, sampled]) rememberOwned(observed, process.pid, row)
        expect(observed.get(pid)).toBe(later)
      }
    } finally {
      own.kill()
      await exited
    }
  })

  const conflicts = process.platform === 'linux' ? ['parent', 'birth', 'closed handle'] : ['parent', 'closed handle']
  it.skipIf(process.platform === 'win32').each(conflicts)('refuses to adopt or signal a replacement tree after a %s mismatch', async mismatch => {
    const own = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' })
    const exited = new Promise<void>(resolve => own.once('exit', () => resolve()))
    const pid = own.pid!
    const observed = new Map()
    const started = Date.now()
    const originalKill = process.kill
    const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (signal !== 0) throw new Error('unexpected signal')
      return originalKill(target, signal)
    })
    try {
      const handle = mismatch === 'closed handle' ? { pid, exitCode: 0, signalCode: null } : own
      rememberRoot(observed, handle, started)
      const root = observed.get(pid)
      expect(Object.isFrozen(root)).toBe(true)
      const later = process.platform === 'linux' ? root.birth.replace(/\d+$/u, (tick: string) => String(BigInt(tick) + 1n)) : '-'
      for (const row of trackedSpawns(`${pid} ${started + 1} ${process.pid} ${later}\n`, pid)) rememberOwned(observed, pid, row)
      expect(observed.get(pid)).toBe(root)
      const changed = mismatch === 'parent' ? { ...root, ppid: process.pid + 1 }
        : mismatch === 'birth' ? { ...root, birth: later } : root
      expect(await ownedDescendants(pid, { notBeforeMs: started, rootIdentity: changed })).toEqual([])
      const result = await superviseTermination(pid, { descendants: [changed], notBeforeMs: started, graceMs: 5 })
      expect(result).toMatchObject({ ok: false, reason: '[process] root identity changed', survivors: [] })
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
      expect(alive(pid)).toBe(true)
    } finally {
      probe.mockRestore()
      own.kill()
      await exited
    }
  })

  it.skipIf(process.platform === 'win32')('rejects an incomplete final tracking record before attesting cleanup', async () => {
    const onCleanup = vi.fn()
    const source = "require('node:fs').appendFileSync(process.env.DSH_PROCESS_TRACKING_FILE, '27')"
    await expect(runCommand(process.execPath, ['-e', source], { cleanup: true, onCleanup }))
      .rejects.toThrow('incomplete tracking record')
    expect(onCleanup).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('reaps a detached child after a nested measured parent exits by signal', async () => {
    const fixture = descendantFixture()
    const outer = join(fixture.directory, 'outer')
    writeFileSync(outer, 'unrelated outer stream\n')
    const env = { ...process.env, DSH_PROCESS_TRACKING_FILE: outer, DSH_RESOURCE_MEASUREMENT_ACTIVE: '1' }
    try {
      const source = fixture.source.replace("stdio:'ignore'", "detached:true,stdio:'ignore'")
        .replace(/;setInterval.*$/u, ";child.unref();process.kill(process.pid,'SIGTERM')")
      const result = await runMeasured(process.execPath, ['-e', source], { env, cleanup: true })
      expect(result).toMatchObject({ nested: true, signal: 'SIGTERM', exitCode: 1, samples: 0,
        peakTreeRssBytes: null, residualProcesses: null, internalMetrics: { available: false } })
      expect(readFileSync(outer, 'utf8')).toBe('unrelated outer stream\n')
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(alive(pid)).toBe(false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('never signals a sibling from a bare PID or a near-time sample', async () => {
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const exited = new Promise<void>(resolve => sibling.once('exit', () => resolve()))
    const pid = sibling.pid!
    const originalKill = process.kill
    const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (signal !== 0) throw new Error('unverified ownership')
      return originalKill(target, signal)
    })
    try {
      expect(pid).toBeGreaterThan(0)
      for (const metadata of [{ pid }, { pid, startedAtMs: Date.now() }]) {
        const result = await superviseTermination(2_147_483_000, { descendants: [metadata], graceMs: 5 })
        expect(result).toEqual({ ok: true, survivors: [] })
      }
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
      expect(alive(pid)).toBe(true)
    } finally {
      probe.mockRestore()
      sibling.kill()
      await exited
    }
  })

  it.skipIf(process.platform !== 'linux')('confirms a Linux stat read race only after the owned process exits', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
    const exited = once(child, 'exit')
    const pid = child.pid!
    let fd: number | undefined
    try {
      // Hold the same real procfs descriptor across exit. Opening the path
      // afterwards would only exercise ENOENT.
      fd = openSync('/proc/' + pid + '/stat', 'r')
      child.stdin.end()
      expect(await exited).toEqual([0, null])
      let failure: unknown
      await withStatReader(pid, () => {
        try { return readFileSync(fd!, 'utf8') }
        catch (error) { failure = error; throw error }
      }, bind => {
        const probe = vi.spyOn(process, 'kill')
        try {
          const observed = new Map()
          bind(observed, child, Date.now())
          expect(failure).toMatchObject({ code: 'ESRCH', syscall: 'read' })
          expect(probe.mock.calls).toEqual([[pid, 0]])
          expect(observed.get(pid)).toMatchObject({ pid, ppid: process.pid, birth: undefined })
        } finally { probe.mockRestore() }
      })
    } finally {
      if (fd !== undefined) closeSync(fd)
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
  })

  it('requires a matching stat path and confirmed PID disappearance on Linux open races', () => {
    const pid = process.pid
    const failure = { code: 'ESRCH', syscall: 'open', path: '/proc/' + pid + '/stat' }
    const probe = vi.spyOn(process, 'kill')
    try {
      expect(procStatGone(pid, { ...failure, path: '/proc/self/ns/pid' })).toBe(false)
      expect(probe).not.toHaveBeenCalled()
      expect(procStatGone(pid, failure)).toBe(false)
      for (const code of ['EPERM', 'EINVAL', 'ESRCH']) {
        probe.mockImplementationOnce(() => { throw Object.assign(new Error(), { code, syscall: 'kill' }) })
        expect(procStatGone(pid, failure)).toBe(code === 'ESRCH')
      }
      expect(probe.mock.calls).toEqual(Array(4).fill([pid, 0]))
    } finally { probe.mockRestore() }
  })

  it.skipIf(process.platform !== 'linux')('preserves Linux stat errors for live, reused or unconfirmed PIDs', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
    const exited = once(child, 'exit')
    const pid = child.pid!
    try {
      let failure: Error
      await withStatReader(pid, () => { throw failure }, bind => {
        const originalKill = process.kill
        const probe = vi.spyOn(process, 'kill')
        try {
          for (const [code, syscall, status] of [
            ['ESRCH', 'read', 'live'], ['ESRCH', 'read', 'EPERM'], ['ESRCH', 'read', 'EINVAL'],
            ['ESRCH', 'open'], ['ESRCH'], ['EIO', 'read'], ['EACCES', 'open'],
          ] as const) {
            probe.mockClear()
            probe.mockImplementation((target, signal) => {
              if (target !== pid || signal !== 0) throw new Error('unexpected signal')
              if (status === 'live') return originalKill(target, signal)
              throw Object.assign(new Error('probe failed'), { code: status, syscall: 'kill' })
            })
            failure = Object.assign(new Error('stat failed'), { code, syscall })
            const observed = new Map()
            let received: unknown
            try { bind(observed, child, Date.now()) } catch (error) { received = error }
            expect(received).toBe(failure)
            expect(observed.size).toBe(0)
            expect(probe.mock.calls).toEqual(status ? [[pid, 0]] : [])
          }
        } finally { probe.mockRestore() }
      })
      expect(alive(pid)).toBe(true)
    } finally {
      child.stdin.end()
      await exited
    }
  })

  it.skipIf(process.platform !== 'linux')('discards a hook PID from a different Linux namespace or birth tick', async () => {
    const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const exited = new Promise<void>(resolve => sibling.once('exit', () => resolve()))
    const pid = sibling.pid!
    const originalKill = process.kill
    const probe = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (signal !== 0) throw new Error('wrong namespace')
      return originalKill(target, signal)
    })
    try {
      const root = 2_147_483_000
      const namespace = readlinkSync('/proc/self/ns/pid')
      for (const birth of ['pid:[1]:1', namespace + ':0']) {
        const descendants = [...trackedSpawns(`${pid} ${Date.now()} ${root} ${birth}\n`, root, true)]
        expect(await superviseTermination(root, { descendants, graceMs: 5 })).toEqual({ ok: true, survivors: [] })
      }
      expect(probe.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([])
      expect(alive(pid)).toBe(true)
    } finally {
      probe.mockRestore()
      sibling.kill()
      await exited
    }
  })

  it('verifies cleanup of a separately tracked child after immediate parent exit', { timeout: 15_000 }, async () => {
    const fixture = descendantFixture()
    const env = { ...process.env }
    delete env.DSH_PROCESS_TRACKING_FILE
    try {
      const source = fixture.source.replace("stdio:'ignore'", "detached:true,stdio:'ignore'")
        .replace(/;setInterval.*$/u, ';child.unref();process.exit(7)')
      const result = await runCommand(process.execPath, ['-e', source], { env, cleanup: true })
      expect(result.code).toBe(7)
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(alive(pid)).toBe(false)
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
  })

  it('measures the same supervised tree and verifies cleanup before reporting', { timeout: 15_000 }, async () => {
    const fixture = descendantFixture()
    const env = { ...process.env }
    delete env.DSH_RESOURCE_MEASUREMENT_ACTIVE
    delete env.DSH_PROCESS_TRACKING_FILE
    try {
      // A Windows sample may contain only the Job supervisor. Keep the
      // command alive until one actual sample contains both fixture PIDs.
      const parentRecord = join(fixture.directory, 'parent')
      const receipt = join(fixture.directory, 'observed')
      const source = fixture.source.replace(/;setInterval.*$/u, `;
        fs.writeFileSync(${JSON.stringify(parentRecord)}, String(process.pid))
        setInterval(() => { if (fs.existsSync(${JSON.stringify(receipt)})) process.exit(0) }, 25)
      `)
      const timeoutMs = 8_000
      const deadline = performance.now() + timeoutMs
      let witnessed: readonly number[] | undefined
      const result = await runMeasured(process.execPath, ['-e', source], {
        env, cleanup: true, timeoutMs,
        onSample(pids: readonly number[]) {
          if (witnessed || performance.now() >= deadline || !existsSync(parentRecord)) return
          const parent = Number(readFileSync(parentRecord, 'utf8'))
          const child = Number(readFileSync(fixture.record, 'utf8'))
          if (parent > 0 && child > 0 && parent !== child && pids.includes(parent) && pids.includes(child)) {
            witnessed = pids
            writeFileSync(receipt, '', { flag: 'wx' })
          }
        },
      })
      expect(result).toMatchObject({ exitCode: 0, residualProcesses: 0 })
      expect(result.samples).toBeGreaterThan(0)
      expect(result.observedProcesses).toBeGreaterThan(1)
      const pid = Number(readFileSync(fixture.record, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      expect(witnessed).toEqual(expect.arrayContaining([Number(readFileSync(parentRecord, 'utf8')), pid]))
      expect(alive(pid)).toBe(false)
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally { rmSync(fixture.directory, { recursive: true, force: true }) }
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
