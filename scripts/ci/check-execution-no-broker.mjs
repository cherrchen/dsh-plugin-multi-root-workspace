/** Run only on the clean Windows image without the privileged broker. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'win32')
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-no-broker-')))
try {
  const workspace = join(root, 'workspace')
  const denied = join(root, 'denied')
  const marker = join(root, 'spawned')
  mkdirSync(workspace)
  mkdirSync(denied)
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('../../packages/execution/lib/windows-runner.js', import.meta.url)),
    '--upstream-runner', fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')),
    '--workspace', workspace, '--temp', tmpdir(), '--mode', 'danger-full-access',
    '--deny-root', denied, '--', process.execPath, '-e',
    "require('node:fs').writeFileSync(process.argv[1], 'spawned')", marker,
  ], { encoding: 'utf8', timeout: 30_000 })
  assert.ifError(result.error)
  assert.equal(existsSync(marker), false)
  assert.equal(result.status, 127, result.stderr)
  assert.match(result.stderr, /Windows read-only roots require the installed privileged broker/u)
  console.log(JSON.stringify({ caseId: 'ACC-PLAT-005', broker: 'absent', exitCode: result.status, marker: false }))
} finally {
  rmSync(root, { recursive: true, force: true })
}
