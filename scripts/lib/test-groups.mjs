/**
 * Engineering test groups.
 *
 * The Vitest suite is split by resource profile, not by product area. The
 * partition is total and disjoint over the files the default Vitest include
 * would collect:
 *
 * | Group | Files | Heavy |
 * | --- | --- | --- |
 * | `unit` | `*.spec.ts` / `*.spec.tsx` except `*.integration.spec.ts` | no |
 * | `integration` | `*.integration.spec.ts` | yes |
 * | `e2e` | `*.e2e.ts` except `*.live.e2e.ts` | yes |
 * | `runtime` | `*.live.e2e.ts` | yes |
 * | `panel-browser` | `tests/client-panel.browser.tsx` (separate config) | yes |
 * | `remote-tree-browser` | `tests/client-remote-tree.browser.tsx` (separate config) | yes |
 *
 * Heavy groups run one at a time by default (`DSH_HEAVY_CONCURRENCY`), each in
 * its own process. Browser groups keep their existing configs and therefore
 * their existing coverage obligations (none in the Node coverage lane).
 *
 * @module scripts/lib/test-groups
 */

/** Node groups collected by `vitest.config.ts`. */
export const NODE_TEST_GROUPS = Object.freeze([
  Object.freeze({
    name: 'unit',
    kind: 'node',
    heavy: false,
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    exclude: ['tests/**/*.integration.spec.ts'],
  }),
  Object.freeze({
    name: 'integration',
    kind: 'node',
    heavy: true,
    include: ['tests/**/*.integration.spec.ts'],
    exclude: [],
  }),
  Object.freeze({
    name: 'e2e',
    kind: 'node',
    heavy: true,
    include: ['tests/**/*.e2e.ts'],
    exclude: ['tests/**/*.live.e2e.ts'],
  }),
  Object.freeze({
    name: 'runtime',
    kind: 'node',
    heavy: true,
    include: ['tests/**/*.live.e2e.ts'],
    exclude: [],
  }),
])

/** Browser groups; each keeps its own Vitest config file. */
export const BROWSER_TEST_GROUPS = Object.freeze([
  Object.freeze({
    name: 'panel-browser',
    kind: 'browser',
    heavy: true,
    config: 'vitest.panel-browser.config.ts',
    include: ['tests/client-panel.browser.tsx'],
    exclude: [],
  }),
  Object.freeze({
    name: 'remote-tree-browser',
    kind: 'browser',
    heavy: true,
    config: 'vitest.remote-tree-browser.config.ts',
    include: ['tests/client-remote-tree.browser.tsx'],
    exclude: [],
  }),
])

/** All groups in execution order. */
export const TEST_GROUPS = Object.freeze([...NODE_TEST_GROUPS, ...BROWSER_TEST_GROUPS])

/**
 * Look up one group by name.
 * @param name - group name.
 * @returns the group, or `undefined`.
 */
export function findTestGroup(name) {
  return TEST_GROUPS.find(group => group.name === name)
}

/**
 * The group a test file belongs to, independent of Vitest config.
 *
 * `auto-review/` generations are filtered by the baseline lane; this function
 * still classifies them as unit tests, which is why it is only used to prove
 * the partition, never to select files at runtime.
 * @param relativePath - repository-relative POSIX path.
 * @returns the group name, or `undefined` for a file no Node lane collects.
 */
export function classifyTestFile(relativePath) {
  if (!relativePath.startsWith('tests/')) return undefined
  if (/\.live\.e2e\.ts$/u.test(relativePath)) return 'runtime'
  if (/\.e2e\.ts$/u.test(relativePath)) return 'e2e'
  if (/\.integration\.spec\.tsx?$/u.test(relativePath)) return 'integration'
  if (/\.spec\.tsx?$/u.test(relativePath)) return 'unit'
  if (relativePath === 'tests/client-panel.browser.tsx') return 'panel-browser'
  if (relativePath === 'tests/client-remote-tree.browser.tsx') return 'remote-tree-browser'
  return undefined
}

/**
 * Resolve the requested group from `DSH_TEST_GROUP`.
 * @param value - raw `DSH_TEST_GROUP`; empty/undefined means the default lane.
 * @returns the group or `undefined`.
 */
export function resolveTestGroup(value) {
  if (value === undefined || value === '') return undefined
  const group = findTestGroup(value)
  if (group === undefined) {
    throw new Error(`[test-groups] unknown DSH_TEST_GROUP ${JSON.stringify(value)}; expected ${TEST_GROUPS.map(item => item.name).join(', ')}`)
  }
  return group
}

/**
 * Groups selected by a comma-separated `--groups` argument.
 * @param value - e.g. `unit,e2e`, `node`, `browser` or `all`; empty selects node groups.
 * @returns selected groups in canonical order.
 */
export function selectGroups(value) {
  if (value === undefined || value === '') return NODE_TEST_GROUPS
  const names = value.split(',').map(name => name.trim()).filter(Boolean)
  if (names.length === 1 && names[0] === 'node') return NODE_TEST_GROUPS
  if (names.length === 1 && names[0] === 'browser') return BROWSER_TEST_GROUPS
  if (names.length === 1 && names[0] === 'all') return TEST_GROUPS
  return names.map(name => {
    const group = findTestGroup(name)
    if (group === undefined) throw new Error(`[test-groups] unknown group ${JSON.stringify(name)}; expected ${TEST_GROUPS.map(item => item.name).join(', ')}`)
    return group
  })
}

const activation = 'tests/integration/lifecycle-activation.integration.spec.ts'

const journeys = ['context-joint-mode', 'context-activity-mode']
const suffix = 'context-(?:joint|activity)-mode\\)$'

// One logical heavy group, three serial Vitest processes on the NTFS matrix.
// Coverage always needs one complete Istanbul map per logical group.
export function groupProcesses(group, platform, coverage, owned) {
  if (platform !== 'win32' || !owned || coverage || group.name !== 'integration') return [group]
  return [
    { ...group, name: 'integration-activation', selection: group.name, filters: [activation, '-t', '^(?!.*' + suffix + ')'] },
    { ...group, name: 'integration-journeys', selection: group.name, filters: [activation, '-t', suffix] },
    { ...group, selection: group.name, filters: ['--exclude', activation] },
  ]
}

export function checkProcessCases(group, cases) {
  if (!group.selection) return
  const isolated = group.name !== 'integration'
  if (!cases.length || cases.some(row => (row.file.replaceAll('\\', '/') === activation) !== isolated)) {
    throw new Error('Unexpected activation partition in ' + group.name)
  }
}

// Vitest reports non-selected titles as skipped. Preserve both process reports
// on disk and require identical inventories and one real pass per title.
export function combineActivationReports(reports) {
  const base = reports.find(row => row.identity.group === 'integration-activation')
  const extra = reports.find(row => row.identity.group === 'integration-journeys')
  if (!base && !extra) return reports
  if (!base || !extra) throw new Error('Missing activation partition')
  const byName = new Map(extra.cases.map(row => [row.name, row]))
  if (byName.size !== extra.cases.length || base.cases.length !== byName.size ||
    new Set(base.cases.map(row => row.name)).size !== base.cases.length ||
    journeys.some(mode => !extra.cases.some(row => row.name.endsWith('binds the inspected catalog to the inherited Host (' + mode + ')')))) {
    throw new Error('Invalid activation inventory')
  }
  const selected = new RegExp(suffix)
  for (const row of base.cases) {
    const other = byName.get(row.name)
    const journey = selected.test(row.name)
    if (!other || other.file !== row.file || row.state !== (journey ? 'skipped' : 'passed') ||
      other.state !== (journey ? 'passed' : 'skipped')) throw new Error('Invalid activation result: ' + row.name)
  }
  return reports.map(report => report === base || report === extra
    ? { ...report, cases: report.cases.filter(row => row.state === 'passed') }
    : report)
}
