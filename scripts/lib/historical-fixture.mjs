/**
 * TEST-ONLY HISTORICAL FIXTURE package (non-shipped, scratch-only).
 *
 * `tsdown.historical.config.ts` builds the same host face as the shipped
 * bundle — same workspace aliases, same entries, same shared chunks — with
 * `tests/support/historical-registry.ts` substituted for `src/registry.ts`.
 * Each call emits into its OWN per-process outDir under `.dsh-smoke/`
 * (outside `lib/`, under the gitignored smoke scratch tree) via tsdown's
 * `--out-dir` CLI override, so two smoke processes never share a build
 * target or read each other's half-written output. A preexisting target is
 * refused, never deleted: this module removes only directories it created
 * itself, through {@link disposeHistoricalFixture}.
 *
 * The one place the result may be installed: a scratch `$DSH_HOME` profile's
 * `node_modules`, so a smoke's HISTORICAL phase can route its
 * legacy-composition patch rows to a package whose `registry` row mounts the
 * retired multi-process JSON authority.
 *
 * The installed artifact is never touched: the fixture package has its own
 * name (`@dsh-electron/dsh-plugin-multi-root-workspace-historical`), exists
 * only inside the scratch profile, and is declared there as a `file:`
 * dependency purely so the runtime resolution lists it as a profile-scope
 * package — nothing else reads the dependency specifier.
 *
 * @module scripts/lib/historical-fixture
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertIsolatedHome } from './dsh-runtime.mjs'
import { removeScratchTree } from './smoke-cleanup.mjs'
import { runLocalBin } from './spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/**
 * The fixture package's declared name. Deliberately NOT either shipped name:
 * the patch rows it resolves must never be mistaken for rows of the
 * installed artifact, and no real profile may ever declare this name.
 */
export const HISTORICAL_FIXTURE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace-historical'

/**
 * Where one process's fixture build emits and where its fixture package
 * lives: unique per caller label and per process, so concurrent smokes never
 * share an outDir and a crashed earlier run's leftovers are refused, not
 * silently reused or deleted.
 */
export function historicalFixtureDir(label) {
  if (typeof label !== 'string' || label === '' || /[/\\]/.test(label)) {
    throw new Error(`[historical-fixture] invalid fixture label ${JSON.stringify(label)}`)
  }
  return join(REPO_ROOT, '.dsh-smoke', `historical-fixture-${label}-${process.pid}`)
}

/**
 * The fixture build directories THIS process created exclusively. Only these
 * may be installed or disposed — a stale or foreign tree is refused, never
 * adopted or removed.
 */
const ownedBuilds = new Set()

/**
 * Build the fixture package: the host bundle with the historical Registry
 * substituted, plus a `package.json` mirroring the shipped exports map
 * (default conditions only — the loader resolves `name/subpath` rows through
 * it). The build is re-run on every call: the fixture tracks the working
 * tree, never a cached artifact.
 * @param label - short caller label; disambiguates this process's outDir.
 * @returns the fixture package directory.
 */
export async function ensureHistoricalFixture(label) {
  const dir = historicalFixtureDir(label)
  // Exclusive create: any preexisting entry — directory, file, or symlink —
  // is refused by EEXIST, never silently reused or deleted.
  mkdirSync(join(REPO_ROOT, '.dsh-smoke'), { recursive: true })
  try {
    mkdirSync(dir)
  } catch {
    throw new Error(`[historical-fixture] refusing to reuse a preexisting fixture dir: ${dir}`)
  }
  ownedBuilds.add(dir)
  const result = await runLocalBin('tsdown', ['-c', 'tsdown.historical.config.ts', '--out-dir', join(dir, 'lib')], { cwd: REPO_ROOT })
  if (result.code !== 0) throw new Error(`[historical-fixture] tsdown build exited ${result.code}`)
  if (!existsSync(join(dir, 'lib', 'registry.js'))) {
    throw new Error(`[historical-fixture] build produced no lib/registry.js under ${dir}`)
  }
  const shipped = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const exports = {}
  for (const [subpath, entry] of Object.entries(shipped.exports ?? {})) {
    if (typeof entry === 'string') {
      if (subpath === './package.json' || entry.startsWith('./locale/')) exports[subpath] = entry
      continue
    }
    if (entry !== null && typeof entry === 'object' && typeof entry.default === 'string') {
      exports[subpath] = { default: entry.default }
    }
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: HISTORICAL_FIXTURE_NAME,
    version: shipped.version,
    description: 'TEST-ONLY historical fixture build of the multi-root workspace bundle (retired JSON registry); never shipped.',
    type: 'module',
    private: true,
    main: 'lib/index.js',
    exports,
  }, null, 2)}\n`)
  return dir
}

/**
 * Remove the fixture build directory this process created. The only tree
 * this module ever deletes; unrelated `.dsh-smoke/` content stays.
 */
export async function disposeHistoricalFixture(dir) {
  // `delete` also disarms the entry: a second teardown of the same dir is
  // refused, and a dir this process never created can never be removed.
  if (!ownedBuilds.delete(dir)) {
    throw new Error(`[historical-fixture] refusing to remove a fixture dir this process did not create (or already disposed): ${dir}`)
  }
  await removeScratchTree(dir)
}

/**
 * Materialize the fixture package inside one scratch profile: declared as a
 * dependency (so `createRuntimeResolution` lists it as profile-scope) and
 * copied into `node_modules` as a real directory — a real copy, not a link,
 * so its bundled externals resolve against THIS profile's hoisted
 * `node_modules` (the same copies the installed plugin sees), never against
 * the repository's. A profile that already carries the fixture package is
 * refused rather than overwritten: the copy is installed once per profile.
 * @param home - the isolated scratch `$DSH_HOME`.
 * @param profile - the profile receiving the fixture package.
 * @param fixtureDir - the package directory `ensureHistoricalFixture` built.
 * @returns the fixture package name to rewrite patch rows to.
 */
export function installHistoricalFixturePackage(home, profile, fixtureDir) {
  assertIsolatedHome(home)
  if (!ownedBuilds.has(fixtureDir)) {
    throw new Error(`[historical-fixture] refusing to install a fixture build this process did not create: ${fixtureDir}`)
  }
  if (typeof profile !== 'string' || profile === '' || profile === '.' || profile === '..' || /[/\\]/.test(profile)) {
    throw new Error(`[historical-fixture] invalid profile name ${JSON.stringify(profile)}`)
  }
  const profileDir = join(home, 'profiles', profile)
  const target = join(profileDir, 'node_modules', ...HISTORICAL_FIXTURE_NAME.split('/'))
  // lstat, not existsSync: an existing symlink at the target must be refused
  // before the manifest is written, not followed into.
  let targetStat
  try {
    targetStat = lstatSync(target)
  } catch (error) {
    if ((error)?.code !== 'ENOENT') throw error
  }
  if (targetStat !== undefined) {
    throw new Error(`[historical-fixture] refusing to overwrite an existing fixture package: ${target}`)
  }
  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (Object.hasOwn(manifest.dependencies ?? {}, HISTORICAL_FIXTURE_NAME)) {
    throw new Error(`[historical-fixture] ${profile} already declares the fixture package`)
  }
  manifest.dependencies = { ...manifest.dependencies, [HISTORICAL_FIXTURE_NAME]: `file:${fixtureDir.split(sep).join('/')}` }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(fixtureDir, target, { recursive: true })
  return HISTORICAL_FIXTURE_NAME
}

/**
 * The directory {@link installHistoricalFixturePackage} copies into a
 * profile's `node_modules` — needed to dynamically import the fixture's own
 * entries (provider-identity checks) at the very path the loader resolves.
 */
export function installedHistoricalFixtureDir(home, profile) {
  return join(home, 'profiles', profile, 'node_modules', ...HISTORICAL_FIXTURE_NAME.split('/'))
}
