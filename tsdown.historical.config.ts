/**
 * TEST-ONLY HISTORICAL FIXTURE build — never shipped, never packed.
 *
 * Emits the SAME host face as `tsdown.config.ts` — same workspace aliases,
 * same entries, same shared chunks — into a separate outDir outside `lib/`
 * (`.dsh-smoke/historical-fixture/lib`, which is gitignored with the rest of
 * the smoke scratch tree), with exactly one substitution: every importer
 * under `src/` that resolves `src/registry.ts` is redirected to
 * `tests/support/historical-registry.ts`, the retired multi-process JSON
 * authority the historical contract batteries keep exercising.
 *
 * The historical module itself imports the SHARED contracts (domain spec,
 * Config, request/result types) from `src/registry.ts`, so the slim service
 * still appears in the graph — as a type/constant provider only, never as
 * the mounted `multi-root-registry` row: the `registry` entry IS the
 * historical class, and so is every sibling entry's registry reference.
 *
 * This file exists only so `scripts/lib/historical-fixture.mjs` can build the
 * scratch fixture package the behavior smoke's HISTORICAL phase resolves its
 * patch rows into. Nothing here affects `pnpm build` or the packed artifact.
 *
 * @module tsdown.historical.config
 */

import { dirname, resolve as resolvePath, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type UserConfig } from 'tsdown'
import faces from './tsdown.config.ts'

const repoRoot = fileURLToPath(new URL('.', import.meta.url))
const registryId = resolvePath(repoRoot, 'src', 'registry.ts')
const historicalId = resolvePath(repoRoot, 'tests', 'support', 'historical-registry.ts')
const srcRoot = `${resolvePath(repoRoot, 'src')}${sep}`

/**
 * Redirect `src/registry.ts` to the historical class ONLY for importers that
 * live under `src/` — the historical module's own `../../src/registry.ts`
 * import must keep reaching the slim module it takes its shared contracts
 * from.
 */
const historicalRegistrySubstitution = {
  name: 'historical-registry-substitution',
  resolveId(source: string, importer: string | undefined): string | undefined {
    if (importer === undefined || !importer.startsWith(srcRoot)) return undefined
    if (!source.endsWith('registry.ts')) return undefined
    return resolvePath(dirname(importer), source) === registryId ? historicalId : undefined
  },
}

const host = faces[0] as UserConfig
// The production metafile records `lib/`; a fixture build must never overwrite
// it, so the deterministic-metafile plugin is dropped from this face.
const plugins = (host.plugins ?? []).filter(
  plugin => !(plugin !== null && typeof plugin === 'object' && 'name' in plugin
    && String((plugin as { name: unknown }).name).startsWith('dsh-build-metafile-')),
)
const historicalHost: UserConfig = {
  ...host,
  name: `${String(host.name)}-historical-fixture`,
  entry: { ...(host.entry as Record<string, string>), registry: 'tests/support/historical-registry.ts' },
  outDir: '.dsh-smoke/historical-fixture/lib',
  plugins: [...plugins, historicalRegistrySubstitution],
}

export default defineConfig([historicalHost])
