/** The worktree Connection client: request ids travel in contract-sized batches. */
import { describe, expect, it } from 'vitest'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { createWorktreeClient } from '../src/client/worktree-client.ts'

interface RecordedCall {
  readonly channel: string
  readonly endpoint: string
  readonly payload: {
    readonly promptIds: readonly string[]
    readonly action?: string
    readonly snooze?: { readonly mode: string }
  }
}

/** A Connection that records payloads and answers the two batched endpoints. */
function fakeConnection(): { readonly connection: ConnectionHandle; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const connection = {
    rpc: {
      async call(channel: string, endpoint: string, payload: RecordedCall['payload']) {
        calls.push({ channel, endpoint, payload })
        if (endpoint === 'worktreePromptSeen') {
          return { ok: true, value: { seen: payload.promptIds.length } }
        }
        if (endpoint === 'worktreePromptResolve') {
          return {
            ok: true,
            value: {
              viewRevision: 'v2',
              prompts: [],
              resolved: payload.promptIds.map(id => ({ id, key: id, path: '/' + id })),
              skipped: [],
            },
          }
        }
        throw new Error('unexpected endpoint ' + endpoint)
      },
    },
  } as unknown as ConnectionHandle
  return { connection, calls }
}

const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `p${index}`)

describe('worktree client request batching', () => {
  it('claims every id in request-sized batches and sums the answer', async () => {
    const { connection, calls } = fakeConnection()
    const client = createWorktreeClient(connection)
    const answer = await client.seen('s1', ids(130))
    expect(answer).toEqual({ seen: 130 })
    expect(calls).toHaveLength(3)
    expect(calls.map(call => call.payload.promptIds.length)).toEqual([64, 64, 2])
    expect(calls[0]!.payload.promptIds[0]).toBe('p0')
    expect(calls[2]!.payload.promptIds.at(-1)).toBe('p129')
  })

  it('confirms in batches and merges the per-row answers', async () => {
    const { connection, calls } = fakeConnection()
    const client = createWorktreeClient(connection)
    const answer = await client.resolve('s1', ids(65), 'add')
    expect(calls.map(call => call.payload.promptIds.length)).toEqual([64, 1])
    expect(calls.every(call => call.endpoint === 'worktreePromptResolve' && call.payload.action === 'add')).toBe(true)
    expect(answer.viewRevision).toBe('v2')
    expect(answer.prompts).toEqual([])
    expect(answer.resolved).toHaveLength(65)
  })

  it('snoozes in batches with the chosen mode on every request', async () => {
    const { connection, calls } = fakeConnection()
    const client = createWorktreeClient(connection)
    await client.snooze('s1', ids(100), { mode: '7d' })
    expect(calls.map(call => call.payload.promptIds.length)).toEqual([64, 36])
    expect(calls.every(call => call.payload.action === 'snooze' && call.payload.snooze?.mode === '7d')).toBe(true)
  })

  it('keeps a single batch in one request', async () => {
    const { connection, calls } = fakeConnection()
    const client = createWorktreeClient(connection)
    await client.seen('s1', ['p0'])
    expect(calls).toHaveLength(1)
    expect(calls[0]!.payload.promptIds).toEqual(['p0'])
  })
})

describe('managed Worktree receipts', () => {
  const correlation = 'b19e8244-d1cd-4cc8-97a8-66666a9b1fab'
  function failing(code: string, details: object) {
    const connection = { rpc: { call: async () => ({ ok: false, error: { code, message: 'failed', details } }) } }
    return createWorktreeClient(connection as unknown as ConnectionHandle)
  }

  it('preserves the original request for an unknown add or a committed cleanup', async () => {
    await expect(failing('outcome-unknown', { correlation }).resolve('s', ['p'], 'add'))
      .rejects.toMatchObject({ change: { state: 'unknown', request: correlation } })
    await expect(failing('storage-unavailable', { correlation, committed: true }).cleanup('s', ['r']))
      .rejects.toMatchObject({ change: { state: 'committed', request: correlation } })
  })

  it('keeps the current unknown request distinct from earlier commits in a batch', async () => {
    const details = { correlation, committed: true }
    await expect(failing('outcome-unknown', details).resolve('s', ['p', 'q'], 'add'))
      .rejects.toMatchObject({ change: { state: 'unknown', request: correlation } })
    await expect(failing('cancelled', details).cleanup('s', ['a', 'b']))
      .rejects.toMatchObject({ change: { state: 'partial', reason: 'cancelled', request: correlation } })
  })

  it.each(['cancelled', 'outcome-unknown', 'unavailable', 'aborted'] as const)(
    'retains confirmed and skipped rows across a 64+1 split on %s', async code => {
      const controller = new AbortController()
      const resolved = [{ id: 'p0', key: 'k', path: '/first', rootId: 'member' }]
      const skipped = ids(64).slice(1).map(id => ({ id, code: 'worktree/prompt-stale' }))
      const batches: number[] = []
      const client = createWorktreeClient({ rpc: {
        async call(_channel: string, _endpoint: string, payload: RecordedCall['payload']) {
          batches.push(payload.promptIds.length)
          if (batches.length === 1) {
            if (code === 'aborted') controller.abort()
            return { ok: true, value: { prompts: [], viewRevision: 'v2', resolved, skipped } }
          }
          if (code === 'unavailable') throw new Error('transport closed')
          return { ok: false, error: { code, message: 'failed', details: code === 'outcome-unknown' ? { correlation } : {} } }
        },
      } } as unknown as ConnectionHandle)
      const failure = await client.resolve('s', ids(65), 'add', {}, controller.signal).catch(error => error)
      expect(batches).toEqual(code === 'aborted' ? [64] : [64, 1])
      expect(failure).toMatchObject({ resolved, skipped })
      expect(failure.change).toEqual(code === 'outcome-unknown'
        ? { state: 'unknown', request: correlation, prior: true }
        : { state: 'partial', reason: code === 'unavailable' ? 'unconfirmed' : 'cancelled' })
    })

  it.each(['dismiss', 'snooze'] as const)('keeps acknowledged %s rows without reporting a root grant on abort', async action => {
    const controller = new AbortController()
    const resolved = [{ id: 'p0', key: 'k', path: '/first' }]
    const skipped = ids(64).slice(1).map(id => ({ id, code: 'worktree/prompt-stale' }))
    const batches: number[] = []
    const client = createWorktreeClient({ rpc: {
      async call(_channel: string, _endpoint: string, payload: RecordedCall['payload']) {
        batches.push(payload.promptIds.length)
        controller.abort()
        return { ok: true, value: { prompts: [], viewRevision: 'received', resolved, skipped } }
      },
    } } as unknown as ConnectionHandle)
    await expect(client.resolve('s', ids(65), action, action === 'dismiss' ? { dontRemind: true }
      : { snooze: { mode: '7d' } }, controller.signal)).rejects.toMatchObject({
      code: 'cancelled', change: undefined, resolved, skipped, viewRevision: 'received',
    })
    expect(batches).toEqual([64])
  })

  it('does not infer a commit from a fully skipped earlier batch', async () => {
    const skipped = ids(64).map(id => ({ id, code: 'worktree/prompt-stale' }))
    const client = createWorktreeClient({ rpc: {
      async call(_channel: string, _endpoint: string, payload: RecordedCall['payload']) {
        return payload.promptIds.length === 64
          ? { ok: true, value: { prompts: [], viewRevision: 'v2', resolved: [], skipped } }
          : { ok: false, error: { code: 'cancelled', message: 'cancelled', details: {} } }
      },
    } } as unknown as ConnectionHandle)
    await expect(client.resolve('s', ids(65), 'add')).rejects.toMatchObject({
      code: 'cancelled', change: undefined, resolved: [], skipped,
    })
  })

  it('does not treat reminders or malformed failures as management receipts', async () => {
    const client = failing('outcome-unknown', { correlation })
    await expect(client.resolve('s', ['p'], 'dismiss')).rejects.toMatchObject({ change: undefined })
    await expect(client.prompt('s')).rejects.toMatchObject({ change: undefined })
    await expect(failing('outcome-unknown', { correlation: 'invalid' }).cleanup('s', ['r']))
      .rejects.toMatchObject({ change: undefined })
    await expect(failing('storage-unavailable', { correlation, committed: true, path: 'unexpected' }).resolve('s', ['p'], 'add'))
      .rejects.toMatchObject({ change: undefined })
  })
})
