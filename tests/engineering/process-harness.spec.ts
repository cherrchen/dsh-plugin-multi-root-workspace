import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { runLocalBin } from '../../scripts/lib/spawn-child.mjs'
import { boundedCollector, fixturePath, runCrashPoint, runHarnessChild, runNodeFixture, runRefusalProbe } from '../support/process-harness.ts'

const crash = fixturePath('crash-point.mjs')
const refusal = fixturePath('refusal-probe.mjs')

describe('owned child process harness', () => {
  it.runIf(process.platform === 'win32')('resolves the pnpm shim outside the version checkout', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pnpm fixture '))
    try {
      const result = await runLocalBin('pnpm', ['--version'], { cwd })
      assert.equal(result.code, 0)
      assert.ok(result.ownedPid > 0)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('truncates output by bytes without splitting UTF-8 code points', () => {
    const collector = boundedCollector(5)
    collector.write(Buffer.from('é'))
    collector.write(Buffer.from('ab'))
    collector.write(Buffer.from('c'))
    assert.deepEqual(collector.result(), { text: 'éabc', bytes: 5, truncated: false })
  })

  it('captures bounded real child stdout, stderr and exit status', async () => {
    const result = await runHarnessChild(process.execPath, [fixturePath('bounded-output.mjs'), '250000'])
    assert.equal(result.code, 0)
    assert.equal(result.timedOut, false)
    assert.match(result.stdout.text, /^hello\n/u)
    assert.equal(result.stdout.truncated, true)
    assert.equal(result.stdout.bytes, 250007)
    assert.equal(result.stderr.text, 'warning\n')
  })

  it('times out a real long-lived child and cleans it up', async () => {
    const result = await runHarnessChild(process.execPath, [fixturePath('linger.mjs')], { timeoutMs: 100 })
    assert.equal(result.timedOut, true)
    assert.match(result.error, /timed out after 100 ms/u)
    assert.equal(result.stdout.text, 'READY\n')
    assert.equal(result.cleanup, true)
  })

  it('runs crash-point fixtures and requires the named crash evidence', async () => {
    const result = await runCrashPoint('owner-follower', crash)
    assert.equal(result.code, 23)
    assert.match(result.stdout.text, /^CRASH_POINT:owner-follower$/mu)
    await assert.rejects(runCrashPoint('missing', crash), /was not observed/u)
  })

  it('runs refusal fixtures and requires a nonzero observable refusal', async () => {
    const result = await runRefusalProbe('scope-mismatch', refusal)
    assert.equal(result.code, 17)
    assert.match(result.stdout.text, /^REFUSED:scope-mismatch$/mu)
    await assert.rejects(runRefusalProbe('missing', refusal), /did not reject/u)
  })

  it('supports an already aborted cancellation without spawning work', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await runNodeFixture('console.log("SHOULD_NOT_RUN")', [], { signal: controller.signal })
    assert.match(result.error, /interrupted by cancelled/u)
     assert.equal(result.stdout.text, '')
    assert.equal(result.spawned, false)
    assert.equal(result.cleanup, null)
  })

  it('reports a failed exec instead of pretending it passed', async () => {
    const result = await runHarnessChild('/definitely/missing/dsh-harness', [])
    assert.equal(result.code, null)
    assert.match(result.error, /ENOENT/u)
  })
})
