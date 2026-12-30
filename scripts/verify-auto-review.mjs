/** Both source and publication-shaped installations, on every supported host OS. */
import { fileURLToPath } from 'node:url'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { removeScratchTree } from './lib/smoke-cleanup.mjs'
import { runCommand } from './lib/spawn-child.mjs'
for (const packed of ['0','1']) {
  // A packed child maps the installed koffi.node inside its scratch home, and
  // Windows cannot delete a mapped addon until that child exits — so the
  // parent owns ALL home cleanup after close (the smoke-packed contract).
  const home = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  let output = ''
  const result = await runCommand(process.execPath, [fileURLToPath(new URL('./smoke-auto-review.mjs', import.meta.url))], {
    // No interactive input belongs to this fixture. A TTY makes headless
    // startup require a positional task even with the runner disabled.
    stdio: ['ignore', 'pipe', 'pipe'],
    timeoutMs: resolveResourcePolicy().timeoutMs,
    env: { ...process.env, DSH_AUTO_REVIEW_PACKED: packed, DSH_SMOKE_HOME: home, DSH_SMOKE_DEFER_HOME_CLEANUP: '1' },
    onSpawn(child) {
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on('data', chunk => {
          output = (output + chunk.toString()).slice(-64 * 1024)
        })
      }
    },
  }).then(result => ({ ...result, output }), error => ({ code: 2, output: error.message }))
  if (result.output) process.stderr.write(result.output)
  const code = result.code
  try { await removeScratchTree(home) } finally { if(code!==0)process.exit(code??1) }
}
