import { expect, it } from 'vitest'
import { withRelayEvidence } from './support/relay-fault-evidence.ts'

const privateText = 'private-marker@192.0.2.1:/private-marker/file'
async function failure(run: Parameters<typeof withRelayEvidence>[0]) {
  let tick = 0
  try {
    await withRelayEvidence(run, () => tick++)
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toHaveProperty('cause')
    const message = (error as Error).message
    expect((error as Error).stack).toBe(message)
    expect(message).not.toMatch(/private-marker|192\.0\.2\.1|\/file/)
    return JSON.parse(message)
  }
  throw new Error('expected failure')
}

it('keeps callback arrival separate from a returned failure stage and assertion diff', async () => {
  const report = await failure(async trace => {
    trace.step('copy')
    trace.callback('preflight')
    trace.returned({
      status: 'failed', stage: 'staging', staging: 'removed', bytes: 0, code: 'transfer-timeout',
      operationId: privateText, from: privateText, to: privateText, sha256: privateText, message: privateText, hint: privateText,
    })
    trace.step('checkInterrupt')
    expect(false, privateText).toBe(true)
  })
  expect(report).toMatchObject({
    identity: { testSha256: expect.stringMatching(/^[a-f0-9]{64}$/), observerSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      node: process.version, runId: expect.any(String) },
    relayBudget: { timeoutMs: 60_000, maxBytes: 67108864 }, relayMiB: 24, relayTestTimeoutMs: 240_000,
    steps: [{ name: 'copy', atMs: 1 }, { name: 'checkInterrupt', atMs: 4 }],
    callbacks: [{ stage: 'preflight', atMs: 2 }], interrupted: false, interruptedAtMs: null,
    copy: { outcome: 'returned', atMs: 3, status: 'failed', stage: 'staging', staging: 'removed', code: 'transfer-timeout', bytes: 0 },
    failureAtMs: 5,
  })
})

it('records staging arrival even if injection throws and copy rejects', async () => {
  const report = await failure(async trace => {
    trace.step('copy')
    trace.callback('staging')
    throw Object.assign(new Error(privateText), { code: 'private-marker' })
  })
  expect(report.callbacks).toEqual([{ stage: 'staging', atMs: 2 }])
  expect(report.interrupted).toBe(false)
  expect(report.copy).toEqual({ outcome: 'rejected', atMs: 3, code: null })
})

it('admits only known rejection codes after injection', async () => {
  const report = await failure(async trace => {
    trace.step('copy')
    trace.callback('staging')
    trace.interrupted()
    throw Object.assign(new Error(privateText), { code: 'connection-lost' })
  })
  expect(report).toMatchObject({ interrupted: true, interruptedAtMs: 3, copy: { outcome: 'rejected', code: 'connection-lost' } })
})

it('does not infer a copy result before the copy starts', async () => {
  const report = await failure(async trace => {
    trace.step('seed')
    throw new Error(privateText)
  })
  expect(report.copy).toBeNull()
  expect(report.callbacks).toEqual([])
})

it('does not echo unexpected result fields or callback values', async () => {
  const report = await failure(async trace => {
    trace.step('copy')
    trace.callback(privateText as never)
    trace.returned({ status: privateText, stage: privateText, staging: privateText, code: 'private-marker', bytes: privateText } as never)
    throw new Error(privateText)
  })
  expect(report.copy).toEqual({ outcome: 'returned', atMs: 3, status: null, stage: null, staging: null, code: null, bytes: null })
  expect(report.callbacks).toEqual([{ stage: null, atMs: 2 }])
})
