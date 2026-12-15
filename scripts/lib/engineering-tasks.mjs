/** Resolve a registered task into one direct process command, avoiding nested pnpm. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIRECT = new Map([
  ['scripts/build.mjs', ['scripts/build.mjs']],
  ['scripts/build-workspace.mjs', ['scripts/build-workspace.mjs']],
  ['scripts/check-workspace.mjs', ['scripts/check-workspace.mjs']],
  ['scripts/check-acceptance-evidence.mjs', ['scripts/check-acceptance-evidence.mjs']],
  ['scripts/check-entry-migration.mjs', ['scripts/check-entry-migration.mjs']],
  ['scripts/check-acceptance-matrix.mjs', ['scripts/check-acceptance-matrix.mjs']],
  ['scripts/check-coverage-map.mjs', ['scripts/check-coverage-map.mjs']],
  ['scripts/build-declarations.mjs', ['scripts/build-declarations.mjs']],
  ['scripts/build-bundle.mjs', ['scripts/build-bundle.mjs']],
  ['scripts/typecheck.mjs', ['scripts/typecheck.mjs']],
  ['scripts/run-tests.mjs', ['scripts/run-tests.mjs']],
  ['scripts/check-docs.mjs', ['scripts/check-docs.mjs']],
  ['scripts/check-docs-format.mjs', ['scripts/check-docs-format.mjs']],
  ['scripts/check-agents.mjs', ['scripts/check-agents.mjs']],
  ['scripts/check-import-graph.mjs', ['scripts/check-import-graph.mjs']],
  ['scripts/merge-coverage.mjs', ['scripts/merge-coverage.mjs']],
  ['scripts/check-packed-types.mjs', ['scripts/check-packed-types.mjs']],
  ['scripts/check-dsh-compat.mjs', ['scripts/check-dsh-compat.mjs']],
  ['scripts/check-kernel-runner.mjs', ['scripts/check-kernel-runner.mjs']],
  ['scripts/check-registry-authority.mjs', ['scripts/check-registry-authority.mjs']],
  ['scripts/check-auto-review-fork.mjs', ['scripts/check-auto-review-fork.mjs']],
  ['scripts/verify-declarations.mjs', ['scripts/verify-declarations.mjs']],
  ['scripts/verify-release-ci.mjs', ['scripts/verify-release-ci.mjs']],
  ['scripts/ci/run-group.mjs', ['scripts/ci/run-group.mjs']],
  ['scripts/ci/gate.mjs', ['scripts/ci/gate.mjs']],
])

/**
 * Resolve a CLI resource scenario to its canonical measurement scenario.
 *
 * A scenario may be a task id (`docs:check`), a friendly alias (`docs`) or a
 * measurement key (`docs`). Budgets are keyed by the canonical measurement
 * value, never by the executable task id, so measurement and gate agree.
 *
 * @param registry - parsed task registry.
 * @param input - requested scenario.
 * @returns `{task, scenario}`; `task` is undefined when nothing matches.
 */
export function resolveMeasurementScenario(registry, input) {
  const direct = registry.tasks.find(task => task.id === input)
  const candidates = registry.tasks.filter(task => task.measurement === input)
  const executable = candidates.find(task => task.command !== undefined)
    ?? candidates.find(task => task.script !== undefined || task.entry !== undefined)
    ?? candidates[0]
  const task = direct ?? executable
  if (task === undefined) return { task: undefined, scenario: input }
  return { task, scenario: task.measurement ?? input }
}

export function resolveTaskCommand(task, root, extraArgs = []) {
  if (!task) throw new Error('[measure] task is not registered')
  if (task.id === 'package-manager-startup') return { command: 'pnpm', args: ['--version'] }
  if (task.id === 'ci:foundation') return { command: process.execPath, args: ['scripts/ci/check-foundation.mjs', ...extraArgs] }
  if (task.id === 'ci:platform-lanes') return { command: process.execPath, args: ['scripts/ci/platform-lanes.mjs', ...extraArgs] }
  if (task.id === 'ci:platform-evidence') return { command: process.execPath, args: ['scripts/ci/check-platform-evidence.mjs', ...extraArgs] }
  if (task.id === 'harness:platform-safety') return { command: process.execPath, args: ['scripts/harness/platform-safety.mjs', ...extraArgs] }
  if (task.id === 'test:stage6-harness') return { command: join(root, 'node_modules', '.bin', 'vitest'), args: ['run', 'tests/engineering/process-harness.spec.ts', 'tests/engineering/port-contract-harness.spec.ts', 'tests/engineering/gate-foundation.spec.ts', ...extraArgs] }
  if (task.id === 'install') return { command: 'pnpm', args: ['install', '--frozen-lockfile'] }
  if (task.id === 'docs:check') return { command: process.execPath, args: ['scripts/check-docs-all.mjs'] }
  if (task.id === 'verify:all') return { command: process.execPath, args: ['scripts/verify-all.mjs'] }
  if (task.id === 'smoke') return { command: process.execPath, args: ['scripts/run-smoke.mjs'] }
  if (task.id === 'build:fresh') return { command: process.execPath, args: ['scripts/build.mjs', '--fresh'] }
  if (task.id === 'build-cold') return { command: process.execPath, args: ['scripts/build.mjs', '--fresh'] }
  if (task.id === 'test-group') return { command: process.execPath, args: ['scripts/run-tests.mjs', ...extraArgs] }
  if (task.id === 'test:coverage') return { command: process.execPath, args: ['scripts/run-tests.mjs', '--coverage'] }
  if (task.id === 'test:agent') return { command: process.execPath, args: ['scripts/test-agent.mjs', ...extraArgs] }
  if (task.id === 'test') return { command: process.execPath, args: ['scripts/run-tests.mjs'] }
  if (task.id?.startsWith('test:') && task.id.endsWith('browser')) return { command: process.execPath, args: ['scripts/run-tests.mjs', '--groups', task.id === 'test:browser' ? 'browser' : task.id.slice(5)] }
  if (task.id === 'coverage:report') return { command: process.execPath, args: ['scripts/merge-coverage.mjs', '--report-only'] }
  if (task.id === 'coverage:merge') return { command: process.execPath, args: ['scripts/merge-coverage.mjs', '--expect-groups', 'unit,integration,e2e,runtime', '--dir', join(root, 'coverage'), '--no-report'] }
  if (task.script && DIRECT.has(task.script)) {
    const declared = task.entry?.match(/scripts\/[\w./-]+\.mjs\s*(.*)$/u)?.[1]?.trim()
    return { command: process.execPath, args: [...DIRECT.get(task.script), ...(declared ? declared.split(/\s+/u) : [])] }
  }
  if (task.script) {
    const args = task.script.split(' ').filter(Boolean)
    return { command: process.execPath, args: [join(root, 'scripts', args.shift()), ...args] }
  }
  const bin = { lint: 'oxlint', 'test:watch': 'vitest', bench: 'vitest' }[task.id]
  if (bin) return { command: join(root, 'node_modules', '.bin', bin), args: [] }
  if (task.command) {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const invocation = manifest.scripts[task.command]?.match(/^node\s+(.+)$/u)?.[1]
    if (invocation) {
      const [script, ...args] = invocation.split(' ')
      return { command: process.execPath, args: [script, ...args] }
    }
    return { command: 'pnpm', args: ['run', task.command] }
  }
  throw new Error(`[measure] no executable mapping for ${task.id}`)
}
