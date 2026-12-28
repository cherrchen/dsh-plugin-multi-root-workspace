/**
 * TEST-ONLY HISTORICAL FIXTURE loader (non-shipped).
 *
 * `tests/support/legacy-composition.patch.yml` holds the pre-switch
 * widened-authority composition so the legacy regression batteries stay
 * exercisable as an isolated historical reference. This helper is the only
 * reader: it is never imported by production code, and callers may write its
 * output ONLY into a scratch `$DSH_HOME` profile patch — never into the
 * product, an operator profile, or a running instance.
 *
 * Since the shipped `registry` row retired the multi-process JSON authority,
 * the fixture's rows are routed to a SEPARATE scratch fixture package —
 * `scripts/lib/historical-fixture.mjs` — whose `lib/` is a host build with
 * `tests/support/historical-registry.ts` substituted for `src/registry.ts`.
 * The shipped installed files are never modified, and the fixture package
 * name is never a shipped name.
 *
 * @module scripts/lib/legacy-composition-fixture
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { assertIsolatedHome } from './dsh-runtime.mjs'
import { ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME, patchRowsFromDocument, transformAliasCordisPatch } from './artifact-parity.mjs'
import { HISTORICAL_FIXTURE_NAME } from './historical-fixture.mjs'

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tests', 'support', 'legacy-composition.patch.yml')
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Prefix-rewrite every row `name` that targets the shipped package so the
 * same composition resolves inside `targetName` — the scratch fixture
 * package — while every non-name byte stays identical. The rewrite is
 * verified against the parsed row list exactly like
 * `transformAliasCordisPatch` does.
 * @param source - fixture patch YAML text.
 * @param targetName - the package the rows must resolve to.
 * @returns the fixture patch with its row names rerouted.
 */
function rerouteCordisPatch(source, targetName) {
  const pattern = new RegExp(
    `(^[ \\t]*(?:-[ \\t]+)?name:[ \\t]*)(['"]?)${escapeRegExp(SCOPED_PACKAGE_NAME)}(?=/|['"]|[ \\t]|$)`,
    'gmu',
  )
  const expectedNames = patchRowsFromDocument(parseYaml(source, { logLevel: 'error' }))
    .filter(row => typeof row.name === 'string').map(row => row.name)
  const transformed = source.replace(pattern, (_match, prefix, quote) => `${prefix}${quote}${targetName}`)
  const actualNames = patchRowsFromDocument(parseYaml(transformed, { logLevel: 'error' }))
    .filter(row => typeof row.name === 'string').map(row => row.name)
  const reroute = name => name === SCOPED_PACKAGE_NAME
    ? targetName
    : name.startsWith(`${SCOPED_PACKAGE_NAME}/`) ? `${targetName}${name.slice(SCOPED_PACKAGE_NAME.length)}` : name
  if (expectedNames.length !== actualNames.length
    || actualNames.some((name, index) => name !== reroute(expectedNames[index]))) {
    throw new Error('[legacy-composition-fixture] rerouting the fixture rows changed the document')
  }
  return transformed
}

/**
 * Read the historical fixture for application into a scratch profile patch.
 * @param home - the scratch `$DSH_HOME` the fixture will be applied under.
 * @param packageName - the package the fixture's rows resolve into: either a
 *   shipped artifact name (legacy callers) or
 *   {@link HISTORICAL_FIXTURE_NAME}, the scratch-only fixture build carrying
 *   the retired Registry.
 * @returns the fixture YAML with a guaranteed trailing newline.
 */
export function legacyCompositionFixture(home, packageName = SCOPED_PACKAGE_NAME) {
  assertIsolatedHome(home)
  if (!PACKAGE_NAME_PATTERN.test(packageName)
    || (packageName !== SCOPED_PACKAGE_NAME && packageName !== ALIAS_PACKAGE_NAME && packageName !== HISTORICAL_FIXTURE_NAME)) {
    throw new Error(`[legacy-composition-fixture] unexpected package name ${JSON.stringify(packageName)}`)
  }
  const raw = readFileSync(FIXTURE, 'utf8')
  const text = packageName === SCOPED_PACKAGE_NAME
    ? raw
    : packageName === ALIAS_PACKAGE_NAME ? transformAliasCordisPatch(raw) : rerouteCordisPatch(raw, packageName)
  console.log('[fixture] HISTORICAL legacy composition applied for test isolation only — not a production composition')
  return text.endsWith('\n') ? text : `${text}\n`
}
