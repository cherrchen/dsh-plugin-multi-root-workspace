/**
 * Central engineering resource policy.
 *
 * Every build, test, pack and verification entry resolves its concurrency and
 * reuse switches from this module instead of hard-coding numbers. Defaults are
 * deliberately low: the repository's full chain runs on laptops and CI runners
 * that cannot host eight parallel Vitest workers plus a bundler at once.
 *
 * Environment variables (all optional):
 *
 * | Variable | Field | Default |
 * | --- | --- | --- |
 * | `DSH_WORKSPACE_CONCURRENCY` | workspace build lanes | `1` |
 * | `DSH_TEST_MAX_WORKERS` | unit-test Vitest workers | `2` |
 * | `DSH_HEAVY_CONCURRENCY` | heavy test groups in flight | `1` |
 * | `DSH_BROWSER_CONCURRENCY` | browser Vitest workers | `1` |
 * | `DSH_COVERAGE_MERGE` | merge per-group V8 coverage | `1` (on) |
 * | `DSH_ARTIFACT_REUSE` | reuse build/pack artifacts | `1` (on) |
 * | `DSH_PROCESS_CLEANUP` | kill leftover child processes | `1` (on) |
 * | `DSH_PACKAGE_MANAGER_CONCURRENCY` | nested package-manager jobs | `1` |
 * | `DSH_CI_VERSION_LANE_CONCURRENCY` | CI version lanes | `1` |
 *
 * `DSH_ARTIFACT_REUSE=0` (or `pnpm build --fresh` /
 * `pnpm verify:all --fresh`) is the independent clean-build path. A value that
 * is not a positive integer, or a boolean that is not one of `1|0|true|false`,
 * is rejected instead of silently falling back: a typo must not raise resource
 * pressure behind the operator's back.
 *
 * @module scripts/lib/resource-policy
 */

/** Defaults shared by local development, `verify:all` and CI. */
export const RESOURCE_DEFAULTS = Object.freeze({
  workspaceConcurrency: 1,
  testMaxWorkers: 2,
  heavyConcurrency: 1,
  browserConcurrency: 1,
  coverageMerge: true,
  artifactReuse: true,
  processCleanup: true,
  packageManagerConcurrency: 1,
  versionLaneConcurrency: 1,
  maxLogBytes: 64 * 1024 * 1024,
  maxFileReadBytes: 8 * 1024 * 1024,
  artifactCacheBytes: 1024 * 1024 * 1024,
  temporaryBytes: 2048 * 1024 * 1024,
  timeoutMs: 15 * 60 * 1000,
  cleanupGraceMs: 1000,
  resourceMeasurement: true,
})

const INTEGER_VARIABLES = Object.freeze({
  DSH_WORKSPACE_CONCURRENCY: 'workspaceConcurrency',
  DSH_TEST_MAX_WORKERS: 'testMaxWorkers',
  DSH_HEAVY_CONCURRENCY: 'heavyConcurrency',
  DSH_BROWSER_CONCURRENCY: 'browserConcurrency',
  DSH_PACKAGE_MANAGER_CONCURRENCY: 'packageManagerConcurrency',
  DSH_CI_VERSION_LANE_CONCURRENCY: 'versionLaneConcurrency',
})

const BOOLEAN_VARIABLES = Object.freeze({
  DSH_COVERAGE_MERGE: 'coverageMerge',
  DSH_ARTIFACT_REUSE: 'artifactReuse',
  DSH_PROCESS_CLEANUP: 'processCleanup',
})

const BOOLEAN_LITERALS = Object.freeze({ '1': true, '0': false, true: true, false: false })

/**
 * Resolve the policy for one process tree.
 * @param env - environment to read; defaults to this process's environment.
 * @returns a frozen policy object with every field resolved.
 */
export function resolveResourcePolicy(env = process.env) {
  const policy = { ...RESOURCE_DEFAULTS }
  for (const [variable, field] of Object.entries(INTEGER_VARIABLES)) {
    const raw = env[variable]
    if (raw === undefined || raw === '') continue
    if (!/^\d+$/u.test(raw) || Number(raw) < 1) {
      throw new Error(`[resource-policy] ${variable} must be a positive integer, got ${JSON.stringify(raw)}`)
    }
    policy[field] = Number(raw)
  }
  for (const [variable, field] of Object.entries(BOOLEAN_VARIABLES)) {
    const raw = env[variable]
    if (raw === undefined || raw === '') continue
    const value = BOOLEAN_LITERALS[raw]
    if (value === undefined) {
      throw new Error(`[resource-policy] ${variable} must be one of 1, 0, true, false; got ${JSON.stringify(raw)}`)
    }
    policy[field] = value
  }
  return Object.freeze(policy)
}

/**
 * Environment entries that reproduce a policy in a child process.
 * @param policy - a resolved policy.
 * @returns `KEY=value` pairs for the explicit values only.
 */
export function policyEnvironment(policy) {
  const environment = {}
  for (const [variable, field] of Object.entries(INTEGER_VARIABLES)) environment[variable] = String(policy[field])
  for (const [variable, field] of Object.entries(BOOLEAN_VARIABLES)) environment[variable] = policy[field] ? '1' : '0'
  return environment
}

/**
 * One-line policy summary for build logs.
 * @param policy - a resolved policy.
 * @returns human-readable key=value pairs.
 */
export function policySummary(policy) {
  return [
    `workspace=${policy.workspaceConcurrency}`,
    `testWorkers=${policy.testMaxWorkers}`,
    `heavy=${policy.heavyConcurrency}`,
    `browser=${policy.browserConcurrency}`,
    `coverageMerge=${policy.coverageMerge ? 'on' : 'off'}`,
    `artifactReuse=${policy.artifactReuse ? 'on' : 'off'}`,
    `processCleanup=${policy.processCleanup ? 'on' : 'off'}`,
    `packageManagers=${policy.packageManagerConcurrency}`,
    `versionLanes=${policy.versionLaneConcurrency}`,
    `maxLog=${policy.maxLogBytes}`,
    `fileRead=${policy.maxFileReadBytes}`,
    `artifactCache=${policy.artifactCacheBytes}`,
    `temporary=${policy.temporaryBytes}`,
    `timeout=${policy.timeoutMs}`,
  ].join(' ')
}

/**
 * Vitest worker count for one group.
 *
 * Heavy groups are the resource hogs: integration, e2e, runtime and browser
 * suites run one worker at a time unless the operator explicitly opted into a
 * higher `DSH_TEST_MAX_WORKERS` for the unit group. Their group-level serial
 * scheduling is enforced by `scripts/run-tests.mjs`.
 * @param policy - a resolved policy.
 * @param group - a group descriptor from `scripts/lib/test-groups.mjs`.
 * @returns the positive worker count.
 */
export function workersForGroup(policy, group) {
  if (group.kind === 'browser') return policy.browserConcurrency
  if (group.heavy) return 1
  return policy.testMaxWorkers
}
