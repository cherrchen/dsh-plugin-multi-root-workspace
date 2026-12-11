/**
 * smoke:packed — does the SHIPPED tarball behave like the checkout?
 *
 * `smoke:behavior` proves the repository's working tree; this smoke proves the
 * artifact a user actually installs. It consumes the artifact store's tarball
 * for the current source digest (packing only when no verified artifact exists),
 * then runs the ENTIRE behavior battery in a child process with two switches:
 *
 * - `DSH_SMOKE_PLUGIN_SOURCE` — `dsh plugin add` installs the tarball, so the
 *   composition exercises the packed files (including `lib/windows-runner.js`,
 *   which is what confines the multi-root pwsh write on Windows);
 * - `DSH_SMOKE_HOME` — a scratch home OUTSIDE the repository, so the battery's
 *   "resolved plugin lives outside the checkout" assertion is meaningful.
 *
 * The first `dsh plugin add <tgz>` must exit 0 with no koffi build-approval
 * stop: koffi is an optional peer supplied by the host, so the tarball asks to
 * build nothing. The shared installer verifies that (exit 0 plus no koffi
 * approval line) and prints the evidence.
 *
 * @module scripts/smoke-packed
 */

import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureTarball } from './lib/artifact-store.mjs'
import { removeScratchTree } from './lib/smoke-cleanup.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const keep = process.env.DSH_SMOKE_KEEP === '1'

const artifact = await ensureTarball({ policy: resolveResourcePolicy() })
console.log(`[smoke:packed] artifact ${artifact.key.slice(0, 12)} (${artifact.reused ? 'reused' : 'packed'}) sha256=${artifact.sha256.slice(0, 16)}`)
console.log(`[smoke:packed] packed artifact: ${artifact.tarball}`)

// The scratch home MUST live outside the repository: the battery asserts the
// installed plugin resolves to a path outside this checkout.
const smokeHome = join(tmpdir(), `dsh-packed-${process.pid}`)
console.log(`[smoke:packed] scratch home root: ${smokeHome}`)

const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'smoke-behavior.mjs')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    DSH_SMOKE_PLUGIN_SOURCE: artifact.tarball,
    DSH_SMOKE_HOME: smokeHome,
    // This child loads the installed koffi.node. Windows cannot delete it
    // until the child exits; this parent owns ALL home cleanup after close.
    DSH_SMOKE_DEFER_HOME_CLEANUP: '1',
  },
})
let code
try {
  code = await new Promise((settle, fail) => {
    child.on('error', fail)
    child.on('close', value => settle(value ?? 1))
  })
} finally {
  try {
    if (keep) {
      console.log(`[smoke:packed] kept scratch home root at ${smokeHome}`)
    } else {
      console.log('[smoke:packed] child closed; removing scratch home')
      await removeScratchTree(smokeHome)
    }
  } finally {
    // The artifact store is the shared Build Once / Pack Once state; the
    // tarball intentionally stays for the rest of this verification flow.
  }
}

if (code !== 0) {
  console.error(`[smoke:packed] the packed artifact failed the behavior battery (exit ${code})`)
  process.exit(code)
}
console.log('[smoke:packed] the packed artifact passed the behavior battery')
