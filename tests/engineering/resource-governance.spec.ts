import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { RESOURCE_DEFAULTS } from '../../scripts/lib/resource-policy.mjs'
import { resolveTaskCommand } from '../../scripts/lib/engineering-tasks.mjs'
import { runCommand } from '../../scripts/lib/spawn-child.mjs'
import { validateRegistry } from '../../scripts/check-engineering-registry.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

describe('engineering resource governance', () => {
  it('covers every package and verify entry and preserves low-resource defaults', () => {
    const registry = read('scripts/engineering/task-registry.json')
    const manifest = read('package.json')
    expect(registry.tasks.filter(task => task.id === 'resources:check')).toHaveLength(1)
    for (const command of Object.keys(manifest.scripts)) expect(registry.tasks.filter(task => task.command === command), command).toHaveLength(1)
    expect(RESOURCE_DEFAULTS).toMatchObject({ workspaceConcurrency: 1, heavyConcurrency: 1, browserConcurrency: 1, versionLaneConcurrency: 1 })
    expect(read('scripts/engineering/resource-policy.json').defaults).toMatchObject(RESOURCE_DEFAULTS)
    const result = execFileSync(process.execPath, ['scripts/check-engineering-registry.mjs', '--json'], { encoding: 'utf8' })
    expect(JSON.parse(result).errors).toEqual([])
  })

  it('fails closed for unknown dependencies and unregistered package scripts', () => {
    const registry = read('scripts/engineering/task-registry.json')
    const broken = structuredClone(registry)
    broken.tasks[0].dependsOn = ['not-registered']
    const common = {
      manifest: read('package.json'), policy: read('scripts/engineering/resource-policy.json'),
      verifySource: '', ciRunner: '', agent: '', format: '', coverage: '',
      baseline: read('scripts/engineering/resource-baseline.json'),
    }
    expect(validateRegistry({ ...common, registry: broken })).toContain('baseline:multi-environment: unknown dependency not-registered')
    expect(validateRegistry({ ...common, registry, manifest: { scripts: { 'new:task': 'node scripts/new.mjs' } } })).toContain('package script new:task must have exactly one registry declaration (found 0)')
    expect(validateRegistry({ ...common, registry, ciRunner: 'const concurrent = full ? 2 : 1' })).toContain('CI version-lane concurrency bypasses resource policy')
    const malformed = structuredClone(registry)
    malformed.tasks[0].platforms = []
    expect(validateRegistry({ ...common, registry: malformed })).toContain('baseline:multi-environment: incomplete governance declaration')
    expect(() => resolveTaskCommand({ id: 'unknown' }, process.cwd())).toThrow('no executable mapping')
  })

  it('keeps historical and previous baselines deletion-only and candidate budgets unaccepted', () => {
    const baseline = read('scripts/engineering/resource-baseline.json')
    const ratchet = read('scripts/engineering/resource-ratchet.json')
    expect(digest(baseline.baselines.filter(item => item.kind !== 'candidate'))).toBe(ratchet.historicalBaselinesSha256)
    expect(digest(RESOURCE_DEFAULTS)).toBe(ratchet.defaultResourcePolicySha256)
    expect(baseline.acceptedBudgets).toEqual({})
    expect(baseline.baselines.find(item => item.kind === 'previous-recorded').acceptance).toContain('not-maintainer-accepted')
  })

  it('rejects a measurement above its candidate ceiling', () => {
    const report = { host: { platform: process.platform, arch: process.arch }, measurement: { peakTreeRssBytes: 2 * 1024 ** 3, residualProcesses: 0 } }
    expect(() => execFileSync(process.execPath, ['scripts/check-resource-baseline.mjs', '--scenario', 'docs', '--measurement', '/dev/stdin'], { input: JSON.stringify(report), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })).toThrow()
  })

  it('resolves direct node commands and supports timeout and cancellation', async () => {
    expect(resolveTaskCommand(read('scripts/engineering/task-registry.json').tasks.find(task => task.id === 'typecheck'), process.cwd())).toEqual({ command: process.execPath, args: ['scripts/typecheck.mjs'] })
    await expect(runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 50, cleanup: true })).rejects.toThrow('timed out')
    const controller = new AbortController()
    const running = runCommand(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: controller.signal, cleanup: true })
    controller.abort()
    await expect(running).rejects.toThrow('interrupted')
  })
})
