/**
 * smoke:compose — the composition acceptance test.
 *
 * It drives the real plugin install chain (`dsh plugin --profile <name> add`),
 * dumps two composed profiles with `dsh --dump-config` — one with the plugin
 * and one without — and asserts the cold Native default: the ONLY difference
 * is the three inserted rows; every upstream row, including both providers,
 * stays byte-identical and enabled.
 *
 * It then applies the non-shipped historical fixture as a TEST profile patch
 * inside the scratch home and repeats the original widened-composition
 * comparison as an explicitly labeled HISTORICAL reference — preserving the
 * validation without claiming the old composition is shipped.
 *
 * The run is always isolated: it uses a scratch `$DSH_HOME` and refuses to touch
 * the operator's real one.
 *
 * @module scripts/smoke-compose
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { createChecker } from './lib/check.mjs'
import { assertIsolatedHome, captureDsh, ensureProfileCopyImport, installPluginProfile, REPO_ROOT, resolveScratchHome, runDsh } from './lib/dsh-runtime.mjs'
import { legacyCompositionFixture } from './lib/legacy-composition-fixture.mjs'

const PLUGIN_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'
const REPLACED = new Map([
  ['fs-sandbox', '@deepseek-ai/dsh-fs-sandbox'],
  ['sandbox', '@deepseek-ai/dsh-sandbox-local'],
])
// The cold Native default inserts exactly these three rows: the compat gate,
// the bare-name client anchor (which also carries the status command), and
// the disabled-required Auto Review entry.
const INSERTED = ['multi-root-compat', 'multi-root-client', 'multi-root-auto-review']
// HISTORICAL: the widened rows the fixture adds on top of the shipped three,
// in fixture order, as an isolated reference only.
const LEGACY_INSERTED = [
  'multi-root-fs',
  'multi-root-sandbox',
  'multi-root-providers',
  'multi-root-scope',
  'multi-root-ops-compatibility',
  'multi-root-registry',
  'multi-root-skills',
  'multi-root-worktrees',
  'multi-root-remote-tools',
  'multi-root-instructions',
  'multi-root-lsp',
  'multi-root-workspace-files',
  'multi-root-process-fence',
  'multi-root-command',
]
const UPSTREAM_STANDALONE = ['bash-sandbox', 'sandbox-policy', 'tool-fs', 'tool-bash', 'terminal-bash']

const check = createChecker('compose')
const home = resolveScratchHome(`compose-${process.pid}`)
const keep = process.env.DSH_SMOKE_KEEP === '1'

/** The dump must be a YAML array of rows; `!!js` tag warnings are expected. */
function parseDump(text, label) {
  const rows = parse(text, { logLevel: 'silent' })
  if (!Array.isArray(rows)) throw new Error(`${label}: --dump-config did not print a YAML array`)
  return rows
}

function byId(rows) {
  const map = new Map()
  for (const row of rows) if (row !== null && typeof row === 'object' && typeof row.id === 'string') map.set(row.id, row)
  return map
}

async function dump(profile) {
  const result = await captureDsh(['--profile', profile, '--dump-config'], { DSH_HOME: home })
  check.ok(result.code === 0, `dsh --profile ${profile} --dump-config exits 0`, result.stderr.trim())
  check.ok(!result.stderr.includes('not found'), `dsh reports no unmatched patch rows for ${profile}`, result.stderr.trim())
  return { rows: parseDump(result.stdout, profile), stderr: result.stderr }
}

/** Rows carrying this plugin's id prefix, in applied order. */
function pluginRows(rows) {
  return rows
    .filter(row => typeof row?.id === 'string' && row.id.startsWith('multi-root-'))
    .map(row => row.id)
}

// Exclusive creation OUTSIDE the cleanup block: a stale or symlinked scratch
// home (left by a crashed run or planted by another process) is refused by
// EEXIST, never removed — teardown below only ever deletes a tree this
// process created itself.
mkdirSync(join(home, '..'), { recursive: true })
mkdirSync(home)

try {
  if (!existsSync(join(REPO_ROOT, 'lib', 'fs.js'))) throw new Error('lib/ is missing — run `pnpm build` before the smoke')

  assertIsolatedHome(home)

  const baselineProfile = 'mr-baseline'
  const pluginProfile = 'mr-plugin'

  console.log(`[smoke:compose] scratch home: ${home}`)
  // Copy import lands before `plugin install` materializes store references —
  // the hardlink preflight counts every multi-link file under the home.
  ensureProfileCopyImport(home, baselineProfile)
  const initCode = await runDsh(['plugin', '--profile', baselineProfile, 'install'], { DSH_HOME: home })
  check.ok(initCode === 0, 'baseline profile initialized without the plugin', `exit ${initCode}`)

  const addCode = await installPluginProfile(pluginProfile, home)
  check.ok(addCode === 0, 'plugin installed into a profile through `dsh plugin add`', `exit ${addCode}`)

  const baseline = await dump(baselineProfile)
  const composed = await dump(pluginProfile)

  const baselineRows = byId(baseline.rows)
  const composedRows = byId(composed.rows)

  // --- the cold Native default composition -----------------------------------
  // 1. The baseline really is the untouched composition.
  for (const [id, name] of REPLACED) {
    const row = baselineRows.get(id)
    check.ok(row !== undefined, `baseline still mounts ${id}`, `rows: ${[...baselineRows.keys()].length}`)
    check.equal(row?.name, name, `baseline ${id} points at the upstream provider`)
    check.ok(row?.disabled !== true, `baseline ${id} is enabled`)
  }

  // 2. Exactly the three default plugin rows were inserted, in order.
  check.equal(pluginRows(composed.rows), INSERTED, 'exactly the three default plugin rows were inserted, in order')
  for (const id of INSERTED) {
    const row = composedRows.get(id)
    check.ok(
      row?.name === PLUGIN_NAME || row?.name?.startsWith(`${PLUGIN_NAME}/`) === true,
      `${id} resolves inside ${PLUGIN_NAME}`,
      String(row?.name),
    )
    if (id === 'multi-root-auto-review') {
      check.ok(row?.disabled === true, `${id} ships disabled`)
    } else {
      check.ok(row?.disabled !== true, `${id} is enabled`)
    }
  }
  check.equal(composedRows.get('multi-root-client')?.name, PLUGIN_NAME,
    'the client anchor mounts the bare package name')

  // 3. NO upstream row is disabled or changed: the ordinary patch replaces
  // nothing, so the composed tree equals the baseline row for row.
  const composedWithoutInserted = composed.rows.filter(row => !(typeof row?.id === 'string' && row.id.startsWith('multi-root-')))
  check.equal(composedWithoutInserted.length, baseline.rows.length, 'the default composed tree adds no rows beyond the plugin rows')
  check.equal(
    composedWithoutInserted.map(row => row?.id),
    baseline.rows.map(row => row?.id),
    'row order is unchanged',
  )
  const changed = []
  for (const [index, before] of baseline.rows.entries()) {
    const after = composedWithoutInserted[index]
    if (JSON.stringify(before) !== JSON.stringify(after)) changed.push(after?.id)
  }
  check.equal(changed, [], 'every upstream row is byte-identical — no providers disabled, unchanged fs and sandbox')

  // --- HISTORICAL: the isolated legacy composition -----------------------------
  // Applied ONLY as a test profile patch inside this scratch home; nothing
  // production reads it and it asserts nothing about the shipped default.
  console.log('[smoke:compose] historical composition (isolated fixture):')
  writeFileSync(join(home, 'profiles', pluginProfile, 'cordis.patch.yml'), legacyCompositionFixture(home))
  const historical = await dump(pluginProfile)
  const historicalRows = byId(historical.rows)

  check.equal(pluginRows(historical.rows), [...INSERTED, ...LEGACY_INSERTED],
    'historical: the full widened row set is applied in order')
  for (const id of LEGACY_INSERTED) {
    const row = historicalRows.get(id)
    check.ok(
      row?.name?.startsWith(`${PLUGIN_NAME}/`) === true,
      `historical: ${id} resolves inside ${PLUGIN_NAME}`,
      String(row?.name),
    )
    check.ok(row?.disabled !== true, `historical: ${id} is enabled`)
  }

  // The two replaced rows are disabled, and nothing else changed about them.
  for (const [id] of REPLACED) {
    const before = baselineRows.get(id)
    const after = historicalRows.get(id)
    check.equal(after?.disabled, true, `historical: ${id} is disabled in the composed tree`)
    const { disabled: _dropped, ...restAfter } = after ?? {}
    check.equal(restAfter, before, `historical: ${id} is byte-identical apart from \`disabled\``)
  }

  // Every other row is untouched, in the same order.
  const historicalWithoutInserted = historical.rows.filter(row => !(typeof row?.id === 'string' && row.id.startsWith('multi-root-')))
  check.equal(historicalWithoutInserted.length, baseline.rows.length, 'historical: the composed tree adds no rows beyond the plugin rows')
  check.equal(
    historicalWithoutInserted.map(row => row?.id),
    baseline.rows.map(row => row?.id),
    'historical: row order is unchanged',
  )
  const historicalChanged = []
  for (const [index, before] of baseline.rows.entries()) {
    const after = historicalWithoutInserted[index]
    if (JSON.stringify(before) !== JSON.stringify(after)) historicalChanged.push(after?.id)
  }
  check.equal(historicalChanged.sort(), [...REPLACED.keys()].sort(), 'historical: only the two replaced rows differ')

  // The rows this plugin deliberately keeps upstream are still enabled.
  for (const id of UPSTREAM_STANDALONE) {
    if (!baselineRows.has(id)) continue
    const before = baselineRows.get(id)
    const after = historicalRows.get(id)
    check.equal(after?.disabled, before?.disabled, `historical: ${id} keeps its upstream enablement`)
  }

  check.finish()
} finally {
  if (!keep && process.env.DSH_SMOKE_KEEP !== '1') rmSync(home, { recursive: true, force: true })
  else console.log(`[smoke:compose] kept scratch home at ${home}`)
}
