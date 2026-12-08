import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import ubuntuOnly from './scripts/ci/ubuntu-only.json' with { type: 'json' }
import { AUTO_REVIEW_BASELINES, AUTO_REVIEW_CONTRACT_DATA } from './scripts/lib/auto-review-development.mjs'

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

export default defineConfig({
  resolve: {
    alias: {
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
      ...(process.env.DSH_CI_NATIVE_TESTS === '1' ? ubuntuOnly : []),
    ],
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx', 'tests/**/*.e2e.ts'],
    pool: 'forks',
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      // CI writes the report into the artifact directory; local runs keep the
      // conventional git-ignored `coverage/`.
      reportsDirectory: process.env.DSH_COVERAGE_DIR ?? 'coverage',
      reporter: ['text-summary', 'json-summary', 'html'],
      // Keep the report (and its diagnostics) in the artifact even when a test
      // fails; the run is already non-zero.
      reportOnFailure: true,
      include: ['src/**/*.ts', 'src/**/*.tsx'],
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
      thresholds: {
        // Global floors sit ~2 points below the 2026-12-08 baseline
        // (72.02 statements / 66.74 branches / 75.07 functions / 76.15 lines)
        // so a real regression fails without pinning the suite to a number it
        // cannot hold across platforms. Platform-only modules are excluded
        // from the group floors below because the coverage lane runs on Linux.
        lines: 74,
        statements: 70,
        functions: 73,
        branches: 64,
        // Security-critical groups, aggregated over the matched files. The
        // platform-only Windows/ACL/lease modules are deliberately outside
        // these globs; they are exercised by the Windows CI lane.
        'src/{roots,scope,fs,sandbox,dialects,providers,registry,registry-operation,registry-lease,process-fence}.ts': {
          lines: 90,
          statements: 88,
          functions: 90,
          branches: 78,
        },
        'src/{instructions,skills,lsp,review-context}.ts': {
          lines: 90,
          statements: 86,
          functions: 90,
          branches: 75,
        },
        'src/{workspace-files,files-search,contract,command}.ts': {
          lines: 88,
          statements: 86,
          functions: 93,
          branches: 78,
        },
        'src/remote/{files-service,files-contract,transfer,exec,tools,manifest,protocol,plane,records}.ts': {
          lines: 75,
          statements: 73,
          functions: 72,
          branches: 60,
        },
        'src/client/**/*.{ts,tsx}': {
          lines: 85,
          statements: 82,
          functions: 78,
          branches: 72,
        },
      },
    },
  },
})
