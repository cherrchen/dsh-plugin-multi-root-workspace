import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { runBounded, startSupervisedProcess } from '../../scripts/lib/certification-execution.mjs'

// Only TERM creates the new process group. Its inherited pipes prevent close
// until it exits, so waiting for close before checking the hook loses the race.
it.skipIf(process.platform === 'win32').each([
  ['stop', false], ['overflow', false], ['timeout', false],
  ['stop', true], ['timeout', true],
  ['overflow-visible', false],
] as const)('reaps a TERM-spawned pipe holder on %s (truncated tail: %s)', async (mode, truncated) => {
  const overflow = mode.startsWith('overflow')
  const cwd = mkdtempSync(join(tmpdir(), 'supervisor-exit-'))
  const options = { cwd, env: { PATH: process.env.PATH, HOME: cwd }, maxBytes: 64 }
  const writer = "setTimeout(() => require('node:fs').writeFileSync('late', '1'), 900)"
  const source = `
    const fs = require('node:fs')
    process.once('SIGTERM', () => {
      const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writer)}],
        { detached: true, stdio: 'inherit' })
      child.unref()
      fs.writeFileSync('pid', String(child.pid))
      if (${truncated}) fs.appendFileSync(process.env.DSH_PROCESS_TRACKING_FILE, '27')
      // Keep the parent visible across a supervisor sample after the spawn.
      if (${mode === 'overflow-visible'}) setTimeout(() => process.exit(0), 200)
      else process.exit(0)
    })
    console.log('ready')
    if (${overflow}) console.log('x'.repeat(512))
    setTimeout(() => process.exit(99), 8000)
  `
  try {
    if (mode === 'timeout') {
      const result = await runBounded(process.execPath, ['-e', source], { ...options, timeoutMs: 500 })
      expect(result).toMatchObject({ code: 1, timedOut: true, overflow: false })
      expect(result.stdout).toContain('ready')
      expect(result.error).toMatch(/timed out after 500 ms$/u)
      expect(result.error.startsWith('Command cleanup failed after:')).toBe(truncated)
    } else {
      const host = startSupervisedProcess(process.execPath, ['-e', source], options)
      try {
        if (overflow) await host.exited
        else await vi.waitFor(() => expect(host.stdout()).toContain('ready'), { timeout: 4000 })
        const stop = await host.stop()
        expect(stop).toMatchObject({ ok: !truncated, code: 0, signal: null })
        expect(host.overflow()).toBe(overflow)
        if (truncated) {
          expect(stop.error).toBe('process cleanup unconfirmed')
          expect(await host.stop({ retry: true })).toEqual(stop)
        }
      } finally {
        await host.stop()
      }
    }
    const pid = Number(readFileSync(join(cwd, 'pid'), 'utf8'))
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    await delay(1100)
    expect(existsSync(join(cwd, 'late'))).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

// A TERM'd generation can spawn the next proven generation while it exits.
// The hook records every spawn before its spawner can die, so reclamation
// must converge on a stable record instead of reporting after one pass.
it.skipIf(process.platform === 'win32').each([
  ['stop', 'inherit'], ['stop', 'ignore'], ['finite', 'ignore'],
] as const)('reaps every proven TERM-spawned generation on %s (stdio: %s)', async (mode, stdio) => {
  const cwd = mkdtempSync(join(tmpdir(), 'supervisor-nested-'))
  const options = { cwd, env: { PATH: process.env.PATH, HOME: cwd } }
  const depth = 3
  // Each TERM'd level spawns the next detached generation and waits for its
  // ready file before dying, so a termination pass only ever meets a level
  // whose handler is already installed.
  const source = `
    const fs = require('node:fs')
    const { spawn } = require('node:child_process')
    const level = Number(process.argv[2])
    const wait = process.argv[3] === 'wait'
    function next() {
      const child = spawn(process.execPath, ['tree.cjs', String(level + 1)],
        { detached: true, stdio: ${JSON.stringify(stdio)} })
      child.unref()
      fs.writeFileSync('pid' + (level + 1), String(child.pid))
      const created = Date.now()
      const ready = () => {
        if (fs.existsSync('ready' + (level + 1))) return process.exit(0)
        if (Date.now() - created > 4000) return process.exit(92)
        setTimeout(ready, 5)
      }
      ready()
    }
    if (level === ${depth}) {
      fs.writeFileSync('ready' + level, '1')
      setTimeout(() => fs.writeFileSync('late', 'observed'), 900)
    } else if (level === 0 && !wait) {
      next()
    } else {
      process.once('SIGTERM', next)
      fs.writeFileSync('ready' + level, '1')
      setTimeout(() => process.exit(91), 8000)
    }
  `
  writeFileSync(join(cwd, 'tree.cjs'), source)
  try {
    let reclamation
    if (mode === 'stop') {
      const host = startSupervisedProcess(process.execPath, ['tree.cjs', '0', 'wait'], options)
      try {
        await vi.waitFor(() => expect(existsSync(join(cwd, 'ready0'))).toBe(true), { timeout: 4000 })
        const stop = await host.stop()
        expect(stop).toMatchObject({ ok: true, code: 0, signal: null })
        reclamation = stop.reclamation
      } finally {
        await host.stop()
      }
    } else {
      const run = await runBounded(process.execPath, ['tree.cjs', '0'], options)
      expect(run).toMatchObject({ code: 0, signal: null, timedOut: false, overflow: false })
      expect(run.error).toBeUndefined()
      reclamation = run.reclamation
    }
    // The structured receipt is path-free: pids and counts only.
    expect(reclamation).toMatchObject({ ok: true, converged: true, residual: 0, survivors: [], pending: 0 })
    expect(reclamation.observed.length).toBeGreaterThanOrEqual(depth + 1)
    expect(JSON.stringify(reclamation)).not.toContain(cwd)
    for (let level = 1; level <= depth; level += 1) {
      const pid = Number(readFileSync(join(cwd, `pid${level}`), 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }
    await delay(1100)
    expect(existsSync(join(cwd, 'late'))).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

// Root -> bridge -> leaf are separate process groups. The slow sibling keeps
// the original termination pass open longer than the leaf's delayed write.
it.skipIf(process.platform === 'win32')('reaps new generations during a slow sibling’s grace without signalling a bystander', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'supervisor-branches-'))
  const env = { PATH: process.env.PATH, HOME: cwd }
  const file = (name: string) => join(cwd, name)
  writeFileSync(file('branch.cjs'), `
    const fs = require('node:fs')
    const { spawn } = require('node:child_process')
    const job = process.argv[2]
    const start = name => spawn(process.execPath, [__filename, name], { detached: true, stdio: 'ignore' }).unref()
    setTimeout(() => process.exit(99), 8000)
    if (job === 'root') {
      process.once('SIGTERM', () => {
        start('bridge')
        setTimeout(() => process.exit(0), 200)
      })
      start('slow')
    } else if (job === 'slow') {
      let started = false
      process.on('SIGTERM', () => {
        fs.appendFileSync('signals', Date.now() + '\\n')
        if (!started) setTimeout(() => process.exit(0), 1500)
        started = true
      })
    } else if (job === 'bridge') {
      process.once('SIGTERM', () => {
        start('leaf')
        setInterval(() => { if (fs.existsSync('leaf')) process.exit(0) }, 5)
      })
    } else if (job === 'leaf') {
      setTimeout(() => { fs.writeFileSync('late', '1'); process.exit(0) }, 900)
    } else {
      process.on('SIGTERM', () => fs.writeFileSync('unexpected', '1'))
    }
    fs.writeFileSync(job, String(process.pid))
  `)
  const outside = spawn(process.execPath, ['branch.cjs', 'outside'], { cwd, env, detached: true, stdio: 'ignore' })
  const exited = once(outside, 'exit')
  const host = startSupervisedProcess(process.execPath, ['branch.cjs', 'root'], { cwd, env })
  try {
    await vi.waitFor(() => {
      for (const name of ['outside', 'root', 'slow']) expect(existsSync(file(name))).toBe(true)
    }, { timeout: 4000 })
    const start = Date.now()
    const stop = await host.stop()
    expect(stop).toMatchObject({ ok: true, code: 0, signal: null,
      reclamation: { converged: true, residual: 0, survivors: [], pending: 0 } })
    expect(existsSync(file('late'))).toBe(false)
    const signals = readFileSync(file('signals'), 'utf8').trim().split('\n').map(Number)
    expect(signals.filter(time => time - start < 1000)).toHaveLength(1)
    for (const name of ['root', 'slow', 'bridge', 'leaf']) {
      const pid = Number(readFileSync(file(name), 'utf8'))
      expect(stop.reclamation.cleaned).toContain(pid)
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }
    expect(stop.reclamation.observed).not.toContain(outside.pid)
    expect(stop.reclamation.cleaned).not.toContain(outside.pid)
    expect(process.kill(outside.pid!, 0)).toBe(true)
    expect(existsSync(file('unexpected'))).toBe(false)
  } finally {
    await host.stop()
    outside.kill('SIGKILL')
    await exited
    rmSync(cwd, { recursive: true, force: true })
  }
})
