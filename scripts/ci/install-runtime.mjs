// Only for disposable CI checkouts. The release lock and support table remain
// authoritative on main. Use the same repointing as the isolated verify job.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runLocalBin } from '../lib/spawn-child.mjs'
import { REFACTOR_DSH, refactorLane } from './plan.mjs'

const refactor = refactorLane()
if (refactor) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('Repoint only a disposable Actions checkout')
  execFileSync(process.execPath, ['scripts/upgrade-dsh.mjs', REFACTOR_DSH], { stdio: 'inherit' })
  appendFileSync('pnpm-workspace.yaml', '\nminimumReleaseAge: 0\n')
}
if (refactor || !process.argv.includes('--already-installed')) {
  const result = await runLocalBin('pnpm', ['install', refactor ? '--no-frozen-lockfile' : '--frozen-lockfile'], { stdio: 'inherit' })
  if (result.code !== 0) throw new Error('Runtime install failed')
}
const require = createRequire(import.meta.url)
const expected = refactor ? REFACTOR_DSH : require('../../package.json').devDependencies['@deepseek-ai/dsh']
if (require('@deepseek-ai/dsh/package.json').version !== expected) throw new Error('Unexpected installed DSH runtime')
if (refactor) execFileSync(process.execPath, ['scripts/check-dsh-compat.mjs'], { stdio: 'inherit' })
