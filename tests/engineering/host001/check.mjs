// Opt-in local integration test. Never inherit a real DSH profile, network proxy or credentials.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const home = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'h001-'))
try {
  const run = spawnSync(process.execPath, ['--import', 'tsx/esm', '--import', './tests/support/source-loader.mjs',
    'tests/engineering/host001/run.ts'], {
    cwd: root, timeout: 120_000, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home, TMPDIR: home, DSH_TELEMETRY_DISABLED: '1' },
  })
  // Do not forward unstructured server logs or authentication URLs.
  const reports = run.stdout.split('\n').filter(line => line.startsWith('{"dsh":')).map(line => JSON.parse(line))
  if (!reports.length) console.error('fixture did not start', run.status, run.stderr?.match(/(?:^|\n)(\w*Error):/u)?.[1])
  for (const report of reports) console.log(JSON.stringify(report))
  if (run.status !== 0 || reports.length !== 2 || reports.some(({ mode, dsh, ready, clean, report }, index) =>
    mode !== ['native', 'enhanced'][index] || dsh !== '0.2.2-rc.5' || !ready || !clean || !report?.passed)) {
    throw new Error('ACC-HOST-001 requires a built rc.5 fixture and two complete loopback runs')
  }
} finally { rmSync(home, { recursive: true, force: true }) }
