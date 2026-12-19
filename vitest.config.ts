import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import ubuntuOnly from './scripts/ci/ubuntu-only.json' with { type: 'json' }
import { AUTO_REVIEW_BASELINES, AUTO_REVIEW_CONTRACT_DATA } from './scripts/lib/auto-review-development.mjs'
import { COVERAGE_THRESHOLDS } from './scripts/lib/coverage-thresholds.mjs'
import { resolveResourcePolicy, workersForGroup } from './scripts/lib/resource-policy.mjs'
import { resolveTestGroup } from './scripts/lib/test-groups.mjs'

const pin = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).devDependencies['@deepseek-ai/dsh']
// Only the baseline this development pin belongs to is collected. Both
// generations live in the tree so the published artifact can serve either host,
// but a lane compiles, imports and executes only its own.
const activeBaseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(pin)
const autoReviewExclude = [
  ...(activeBaseline === '0.2.1' ? [] : ['tests/auto-review/legacy/**']),
  ...(activeBaseline === '0.2.2' ? [] : ['tests/auto-review/current/**']),
  // The review-context suite mounts host services that only a baseline lane's
  // development packages provide.
  ...(activeBaseline === undefined ? ['tests/auto-review/ops-context.spec.ts'] : []),
]
// The lane collects and executes only its own Auto Review generation, so the
// other generation would always report zero and must not count against the
// threshold. Both stay in the tree for the published artifact.
const autoReviewCoverageExclude = [
  ...(activeBaseline === '0.2.1' ? [] : ['src/auto-review/legacy/**']),
  ...(activeBaseline === '0.2.2' ? [] : ['src/auto-review/current/**']),
]

const policy = resolveResourcePolicy()
const activeGroup = resolveTestGroup(process.env.DSH_TEST_GROUP)
const rawCoverage = process.env.DSH_COVERAGE_RAW === '1'

export default defineConfig({
  resolve: {
    alias: {
      // Workspace packages are private source packages; tests resolve their
      // frozen exports directly to source so a clean checkout does not need a
      // prior workspace:build emit.
      '@dsh-plugin-multi-root-workspace/domain': resolve(import.meta.dirname, 'packages/domain/src/index.ts'),
      '@dsh-plugin-multi-root-workspace/application/ports': resolve(import.meta.dirname, 'packages/application/src/ports.ts'),
      '@dsh-plugin-multi-root-workspace/application/use-cases': resolve(import.meta.dirname, 'packages/application/src/use-cases.ts'),
      '@dsh-plugin-multi-root-workspace/application/views': resolve(import.meta.dirname, 'packages/application/src/views.ts'),
      '@dsh-plugin-multi-root-workspace/authority/owner': resolve(import.meta.dirname, 'packages/authority/src/owner.ts'),
      '@dsh-plugin-multi-root-workspace/authority/follower': resolve(import.meta.dirname, 'packages/authority/src/follower.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/sqlite': resolve(import.meta.dirname, 'packages/adapters/src/sqlite.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/platform': resolve(import.meta.dirname, 'packages/adapters/src/platform.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/ipc': resolve(import.meta.dirname, 'packages/adapters/src/ipc.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/dsh': resolve(import.meta.dirname, 'packages/adapters/src/dsh.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/git': resolve(import.meta.dirname, 'packages/adapters/src/git.ts'),
      '@dsh-plugin-multi-root-workspace/adapters/ssh': resolve(import.meta.dirname, 'packages/adapters/src/ssh.ts'),
      '@dsh-plugin-multi-root-workspace/distribution/bootstrap': resolve(import.meta.dirname, 'packages/distribution/src/bootstrap.ts'),
      '@dsh-plugin-multi-root-workspace/distribution/launcher': resolve(import.meta.dirname, 'packages/distribution/src/launcher.ts'),
      '@dsh-plugin-multi-root-workspace/distribution/client': resolve(import.meta.dirname, 'packages/distribution/src/client.ts'),
      '@dsh-plugin-multi-root-workspace/hosts/web': resolve(import.meta.dirname, 'packages/hosts/src/web.ts'),
      '@dsh-plugin-multi-root-workspace/hosts/desktop': resolve(import.meta.dirname, 'packages/hosts/src/desktop.ts'),
      '@dsh-plugin-multi-root-workspace/hosts/tui': resolve(import.meta.dirname, 'packages/hosts/src/tui.ts'),
      '@dsh-plugin-multi-root-workspace/hosts/commands': resolve(import.meta.dirname, 'packages/hosts/src/commands.ts'),
      '@dsh-plugin-multi-root-workspace/hosts/settings': resolve(import.meta.dirname, 'packages/hosts/src/settings.ts'),
      '@dsh-plugin-multi-root-workspace/features/files': resolve(import.meta.dirname, 'packages/features/src/files.ts'),
      '@dsh-plugin-multi-root-workspace/features/context': resolve(import.meta.dirname, 'packages/features/src/context.ts'),
      '@dsh-plugin-multi-root-workspace/features/worktrees': resolve(import.meta.dirname, 'packages/features/src/worktrees.ts'),
      '@dsh-plugin-multi-root-workspace/features/review': resolve(import.meta.dirname, 'packages/features/src/review.ts'),
      '@dsh-plugin-multi-root-workspace/features/ops': resolve(import.meta.dirname, 'packages/features/src/ops.ts'),
      '@dsh-plugin-multi-root-workspace/features/remote': resolve(import.meta.dirname, 'packages/features/src/remote.ts'),
      '@dsh-plugin-multi-root-workspace/execution/native': resolve(import.meta.dirname, 'packages/execution/src/native.ts'),
      '@dsh-plugin-multi-root-workspace/execution/enhanced': resolve(import.meta.dirname, 'packages/execution/src/enhanced.ts'),
      '@dsh-plugin-multi-root-workspace/execution/runtime': resolve(import.meta.dirname, 'packages/execution/src/runtime.ts'),
      // The host's published primitives barrel carries bare `.module.css`
      // imports and host-side dependencies the jsdom suite cannot resolve; the
      // stand-in keeps the same DOM shape (see tests/stubs/ui-primitives.tsx).
      '@deepseek-ai/dsh-client-ui-primitives': resolve(import.meta.dirname, 'tests/stubs/ui-primitives.tsx'),
    },
  },
  test: {
    exclude: [
      ...configDefaults.exclude,
      'node_modules/**',
      ...autoReviewExclude,
      ...(activeGroup?.exclude ?? []),
      ...(process.env.DSH_CI_NATIVE_TESTS === '1' ? ubuntuOnly : []),
    ],
    include: activeGroup?.include ?? ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx', 'tests/**/*.e2e.ts'],
    pool: 'forks',
    testTimeout: 30_000,
    maxWorkers: activeGroup === undefined ? policy.testMaxWorkers : workersForGroup(policy, activeGroup),
    coverage: {
      provider: 'v8',
      // CI writes the report into the artifact directory; local runs keep the
      // conventional git-ignored `coverage/`.
      reportsDirectory: process.env.DSH_COVERAGE_DIR ?? 'coverage',
      reporter: rawCoverage ? ['json'] : ['text-summary', 'json-summary', 'html'],
      // Keep the report (and its diagnostics) in the artifact even when a test
      // fails; the run is already non-zero.
      reportOnFailure: true,
      include: ['src/**/*.ts', 'src/**/*.tsx', 'packages/*/src/**/*.{ts,tsx}'],
      all: true,
      exclude: [
        // Type-only surfaces.
        'src/**/*.d.ts',
        // Verbatim upstream reviewer sources (vendored, not this plugin's code).
        'src/auto-review/legacy/upstream.ts',
        'src/auto-review/current/upstream.ts',
        ...autoReviewCoverageExclude,
        // Standalone process entries: they run in their own Node process, so
        // the Vitest process cannot observe their execution. Their behavior is
        // covered by the built-artifact e2e/smoke gates. `windows-deny.ts` is
        // part of the runner process's implementation.
        'src/windows-runner.ts',
        'src/windows-deny.ts',
        'src/remote/broker/main.ts',
      ],
      thresholds: rawCoverage ? {} : COVERAGE_THRESHOLDS,
    },
  },
})
