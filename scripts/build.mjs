/**
 * `pnpm build` entry: Build Once.
 *
 * Resolves the resource policy, reuses a matching recorded build (same source
 * and config digest, platform, architecture, Node line and `lib/` digest), or
 * runs the declaration, bundle and declaration-verification stages as separate
 * processes. A stage's heap is gone before the next one starts.
 *
 * `--fresh` ignores reuse, removes `lib/` and the TypeScript cache, and rebuilds
 * from source.
 *
 * @module scripts/build
 */

import { ensureBuild } from './lib/artifact-store.mjs'
import { recordEngineeringEvent } from './lib/engineering-ledger.mjs'
import { policySummary, resolveResourcePolicy } from './lib/resource-policy.mjs'

const args = process.argv.slice(2).filter(arg => arg !== '--')
if (args.some(arg => arg !== '--fresh' && arg !== '--no-fresh')) {
  console.error('[build] usage: node scripts/build.mjs [--fresh]')
  process.exit(2)
}
const fresh = args.includes('--fresh')
const policy = resolveResourcePolicy()
console.log(`[build] policy ${policySummary(policy)}`)

try {
  const result = await ensureBuild({ fresh, policy })
  const label = result.reused ? 'reused' : 'built'
  console.log(`[build] ${label} ${result.key.slice(0, 12)} in ${result.seconds}s`)
  console.log(`[build] lib ${result.libDigest.slice(0, 12)}`)
  recordEngineeringEvent('build-summary', { key: result.key, reused: result.reused, fresh, libDigest: result.libDigest })
} catch (error) {
  console.error(`[build] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
