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
 * @module scripts/lib/legacy-composition-fixture
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { assertIsolatedHome } from './dsh-runtime.mjs'
import { ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME, transformAliasCordisPatch } from './artifact-parity.mjs'

const FIXTURE = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'tests', 'support', 'legacy-composition.patch.yml')

/**
 * Read the historical fixture for application into a scratch profile patch.
 * @param home - the scratch `$DSH_HOME` the fixture will be applied under.
 * @param packageName - the installed package's declared name: the fixture rows
 *   must resolve inside the artifact under test, so an alias artifact gets the
 *   same prefix rewrite `smoke:packed:dual` proves.
 * @returns the fixture YAML with a guaranteed trailing newline.
 */
export function legacyCompositionFixture(home, packageName = SCOPED_PACKAGE_NAME) {
  assertIsolatedHome(home)
  if (packageName !== SCOPED_PACKAGE_NAME && packageName !== ALIAS_PACKAGE_NAME) {
    throw new Error(`[legacy-composition-fixture] unexpected package name ${JSON.stringify(packageName)}`)
  }
  const raw = readFileSync(FIXTURE, 'utf8')
  const text = packageName === ALIAS_PACKAGE_NAME ? transformAliasCordisPatch(raw) : raw
  console.log('[fixture] HISTORICAL legacy composition applied for test isolation only — not a production composition')
  return text.endsWith('\n') ? text : `${text}\n`
}
