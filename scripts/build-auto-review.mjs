/** Keep the baseline forks' implementation types out of other lanes. */
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { AUTO_REVIEW_BASELINES, AUTO_REVIEW_CONTRACT_DATA } from './lib/auto-review-development.mjs'
import { policyEnvironment, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { runCommand } from './lib/spawn-child.mjs'
import { ensureNoEmitEvidence } from './lib/typecheck-evidence.mjs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
const pin = manifest.devDependencies['@deepseek-ai/dsh']
const baseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(pin)
const compileHere = baseline !== undefined && AUTO_REVIEW_CONTRACT_DATA.compilePins[baseline] === pin
if (compileHere) {
  const policy = resolveResourcePolicy()
  const result = await ensureNoEmitEvidence({
    configPath: AUTO_REVIEW_BASELINES[baseline].tsconfig,
    typecheckOnly: process.env.DSH_TYPECHECK_ONLY === '1',
    runner: (command, args, options) => {
      const { onSpawn, ...rest } = options
      return runCommand(command, args, { ...rest, env: { ...rest.env, ...policyEnvironment(policy) }, onSpawn })
    },
  })
  if (result.code !== 0) process.exit(result.code)
} else {
  console.log('[auto-review] joint contract implementation typecheck skipped on this lane; the public Loader API and JS artifacts are retained')
}
if (process.env.DSH_TYPECHECK_ONLY !== '1') {
  mkdirSync('lib/types/auto-review', { recursive: true })
  copyFileSync('src/auto-review/api.d.ts', 'lib/types/auto-review/entry.d.ts')
} else {
  console.log('[auto-review] typecheck-only: declaration assembly skipped')
}
