import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { RemoteCopyResult, RemoteCopyStage } from '../../src/remote/transfer.ts'

export const relayBudget = { maxBytes: 64 * 1024 * 1024, timeoutMs: 60_000 }
export const relayMiB = 24
export const relayTestTimeoutMs = 240_000

const stages = ['admission', 'source', 'preflight', 'staging', 'verify', 'publish', 'cleanup']
const codes = [
  'admission-changed', 'cancelled', 'connection-lost', 'destination-connection-lost',
  'source-connection-lost', 'source-changed', 'source-open-failed', 'source-too-large',
  'target-exists', 'staging-unavailable', 'transfer-timeout', 'transfer-too-large',
  'transfer-unavailable', 'transfer-failed', 'verify-mismatch', 'publish-failed', 'publish-unverified',
]

function allowed(value: unknown, values: string[]) {
  return typeof value === 'string' && values.includes(value) ? value : null
}

function errorCode(error: unknown) {
  try {
    return allowed((error as { code?: unknown } | null)?.code, codes)
  } catch {
    return null
  }
}

function sourceHash(url: URL) {
  try {
    return createHash('sha256').update(readFileSync(url)).digest('hex')
  } catch {
    return null
  }
}

type Step = 'mount' | 'registerSource' | 'registerDestination' | 'open' | 'seed' | 'checkSeed'
  | 'copy' | 'checkInterrupt' | 'checkCommit' | 'checkStatus' | 'reopen' | 'list' | 'checkTarget'
  | 'checkResidue' | 'cleanup'

export async function withRelayEvidence(run: (trace: {
  step: (name: Step) => void
  callback: (stage: RemoteCopyStage) => void
  interrupted: () => void
  returned: (result: RemoteCopyResult) => void
}) => Promise<void>, now = () => performance.now()) {
  const identity = {
    runId: randomUUID(), node: process.version, platform: process.platform, arch: process.arch,
    testSha256: sourceHash(new URL('../remote-faults.live.e2e.ts', import.meta.url)),
    observerSha256: sourceHash(new URL(import.meta.url)),
  }
  const start = now()
  const elapsed = () => Math.round(now() - start)
  const steps: { name: Step; atMs: number }[] = []
  const callbacks: { stage: string | null; atMs: number }[] = []
  let interruptedAtMs: number | null = null
  let copy: object | null = null
  try {
    await run({
      step(name) { steps.push({ name, atMs: elapsed() }) },
      callback(stage) { callbacks.push({ stage: allowed(stage, stages), atMs: elapsed() }) },
      interrupted() { interruptedAtMs = elapsed() },
      returned(result) {
        copy = {
          outcome: 'returned', atMs: elapsed(),
          status: allowed(result.status, ['committed', 'failed', 'cancelled', 'partial', 'unknown']),
          stage: allowed(result.stage, stages),
          staging: allowed(result.staging, ['none', 'removed', 'residual', 'unknown']),
          code: errorCode(result),
          bytes: Number.isSafeInteger(result.bytes) && result.bytes >= 0 ? result.bytes : null,
        }
      },
    })
  } catch (error) {
    const failureAtMs = elapsed()
    if (steps.at(-1)?.name === 'copy' && !copy) {
      copy = { outcome: 'rejected', atMs: failureAtMs, code: errorCode(error) }
    }
    // Never attach the original error, assertion diff, endpoint labels or data digest.
    const failure = new Error(JSON.stringify({
      identity, relayBudget, relayMiB, relayTestTimeoutMs, steps, callbacks,
      interruptedAtMs, interrupted: interruptedAtMs !== null, copy, failureAtMs,
    }))
    failure.stack = failure.message
    throw failure
  }
}
