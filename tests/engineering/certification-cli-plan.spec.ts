import { fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCliPlanProbe, inspectRetiredCliStore } from '../../scripts/lib/certification-drivers/cli.mjs'
import { queryCliRequest } from '../../scripts/lib/certification-drivers/cli-plan.mjs'

const rc = '0.2.2-rc.5'
const alpha = '0.2.3-alpha.4'
const scratch: string[] = []
function directory() {
  const path = realpathSync.native(mkdtempSync(join(tmpdir(), 'cli-interrupt-')))
  scratch.push(path)
  return path
}
afterEach(() => {
  vi.useRealTimers()
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('CLI pending plan', () => {
  it('requires one exact lane and an absolute candidate', () => {
    const path = directory()
    expect(() => createCliPlanProbe('support-matrix', path)).toThrow('cli-plan-unavailable')
    expect(() => createCliPlanProbe(alpha, '../relative')).toThrow('cli-plan-unavailable')
  })

  // Windows process.kill(SIGINT) terminates the process. No synthetic signal
  // there can stand in for a real console event.
  it.runIf(process.platform !== 'win32').each([
    [rc, 'normal', 'cancelled'],
    [alpha, 'normal', 'cancelled'],
    [rc, 'unknown', 'outcome-unknown'],
    [alpha, 'lost', 'outcome-unknown'],
    [rc, 'both-lost', 'outcome-unknown'],
    [alpha, 'accepted-lost', 'failed'],
    [rc, 'other-lost', 'failed'],
    [rc, 'cancel-error', 'failed'],
    [alpha, 'cancel-lost', 'failed'],
    [alpha, 'commit-read', 'failed'],
    [rc, 'changed-read', 'failed'],
    [alpha, 'changed-disconnect', 'failed'],
    [alpha, 'only-read', 'outcome-unknown'],
    [alpha, 'committed', 'failed'],
    [rc, 'wrong', 'failed'],
    [rc, 'marker', 'failed'],
    [alpha, 'primary', 'failed'],
    [alpha, 'revision', 'failed'],
    [rc, 'swapped', 'unavailable'],
    [alpha, 'no-plan', 'unavailable'],
    [rc, 'no-review', 'failed'],
    [alpha, 'early-marker', 'failed'],
    [alpha, 'mixed', 'unavailable'],
  ])('handles %s %s without replay', async (version, variant, outcome) => {
    const child = fork(new URL('./certification-cli-plan-child.mjs', import.meta.url), [version, variant, directory(), directory()], {
      execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: {}, timeout: 10_000,
    })
    const messages: unknown[] = []
    child.on('message', message => {
      if (message === 'plan-pending') child.kill('SIGINT')
      else messages.push(message)
    })
    const [exit, signal] = await once(child, 'close')
    expect([exit, signal]).toEqual([0, null])
    const trace = variant === 'mixed' ? [] : variant === 'swapped' ? ['add', 'settled']
      : ['no-plan', 'no-review', 'early-marker'].includes(variant) ? ['add']
      : variant === 'changed-disconnect' ? ['add', 'cancel', 'settled'] : ['add', 'cancel', 'settled', 'receipt']
    expect(messages).toEqual([{
      listeners: 0, trace, result: expect.objectContaining({ outcome }),
    }])
    if (variant.endsWith('-lost')) expect(messages[0]).toMatchObject({ result: { receipt: 'unverified' } })
    if (variant === 'commit-read') expect(messages[0]).toMatchObject({ result: { receipt: 'committed', changed: null } })
    if (variant.startsWith('changed-')) expect(messages[0]).toMatchObject({ result: { changed: true, incomplete: true } })
    if (variant.startsWith('cancel-')) expect(messages[0]).toMatchObject({ result: { interrupted: false } })
    if (outcome === 'cancelled') {
      expect(messages[0]).toMatchObject({
        result: { version, interrupted: true, changed: false, receipt: 'outcome-unknown' },
      })
    }
  })

  it.runIf(process.platform !== 'win32').each([rc, alpha])('interrupts the %s protocol fixture via foreground PTY Ctrl-C', async version => {
    const file = (path: string) => fileURLToPath(new URL(path, import.meta.url))
    const bridge = spawn('python3', [file('../../scripts/lib/tui-registry-soak/bridge.py'), process.execPath,
      file('./certification-cli-plan-terminal.mjs'), version, directory(), directory()], { timeout: 15_000 })
    const closed = once(bridge, 'close')
    let output = ''
    let sent = false
    let status
    for await (const line of createInterface({ input: bridge.stdout })) {
      const frame = JSON.parse(line)
      if (frame.data) output += Buffer.from(frame.data, 'base64').toString()
      if (!sent && output.includes('plan-pending')) {
        sent = true
        bridge.stdin.write(JSON.stringify({ write: '\x03' }) + '\n')
      }
      if (frame.exitStatus !== undefined) status = frame.exitStatus
    }
    expect(await closed).toEqual([0, null])
    expect(status).toBe(0)
    expect(output).toContain('cancelled-once')
  }, 20_000)

  it.each(['late', 'never'])('rejects %s receipt replies within the cleanup budget', async variant => {
    vi.useFakeTimers()
    const request = randomUUID()
    const execute = vi.fn((_agent, _line, _attachments, signal) => new Promise(resolve => {
      if (variant === 'late') signal.addEventListener('abort', () => resolve({
        result: { kind: 'success', text: 'Request ' + request + ' committed at revision 1.' },
      }), { once: true })
    }))
    const lookup = queryCliRequest({ execute }, {}, request, '0')
    await vi.advanceTimersByTimeAsync(6000)
    await expect(lookup).resolves.toBe('unverified')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0][3].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('binds recovery to the original request and the next canonical revision', async () => {
    const request = randomUUID()
    const agent = {}
    const execute = vi.fn().mockResolvedValueOnce({ result: { kind: 'success', text: 'Request ' + request + ' committed at revision 2.' } })
      .mockRejectedValueOnce(new Error('disconnected'))
    await expect(queryCliRequest({ execute }, agent, request, '0')).resolves.toBe('mismatch')
    await expect(queryCliRequest({ execute }, agent, request, '0')).resolves.toBe('unverified')
    await expect(queryCliRequest({ execute }, agent, request, 0)).rejects.toThrow('cli-plan-unavailable')
    await expect(queryCliRequest({ execute }, agent, request + ' extra', '0')).rejects.toThrow('cli-plan-unavailable')
    expect(execute).toHaveBeenCalledTimes(2)
    for (const [actor, line, attachments, signal] of execute.mock.calls) {
      expect(actor).toBe(agent)
      expect(line).toBe('/workspace-folders receipt ' + request)
      expect(attachments).toEqual([])
      expect(signal.aborted).toBe(false)
    }
  })

  it('requires a retired run and checks each durable effect separately', async () => {
    const path = join(directory(), 'test.db')
    const run = randomUUID()
    const db = new DatabaseSync(path)
    const tables = ['receipt', 'commits', 'consumption', 'access_grant', 'member', 'root']
    try {
      db.exec('CREATE TABLE host_run(run TEXT,phase TEXT); CREATE TABLE meta(singleton INTEGER,rev INTEGER); INSERT INTO meta VALUES(1,0)')
      db.prepare('INSERT INTO host_run VALUES(?,?)').run(run, 'admitted')
      for (const table of tables) db.exec('CREATE TABLE ' + table + '(n INTEGER)')
      await expect(inspectRetiredCliStore(path, run)).rejects.toThrow('cli-plan-unavailable')
      db.exec("UPDATE host_run SET phase='retired'")
      await expect(inspectRetiredCliStore(path, randomUUID())).rejects.toThrow('cli-plan-unavailable')
      await expect(inspectRetiredCliStore(path, run)).resolves.toMatchObject({ changed: false, rev: 0 })
      for (const table of tables) {
        db.exec('INSERT INTO ' + table + ' VALUES(1)')
        await expect(inspectRetiredCliStore(path, run)).resolves.toMatchObject({ changed: true, counts: { [table]: 1 } })
        db.exec('DELETE FROM ' + table)
      }
      db.exec('UPDATE meta SET rev=1')
      await expect(inspectRetiredCliStore(path, run)).resolves.toMatchObject({ changed: true })
    } finally { db.close() }
  })
})
