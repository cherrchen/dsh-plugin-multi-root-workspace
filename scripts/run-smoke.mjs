#!/usr/bin/env node
/** Serial smoke composition, behavior, and real journey stages. */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from './lib/spawn-child.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
for (const script of ['smoke-compose.mjs', 'smoke-behavior.mjs', 'smoke-journey.mjs']) {
  const result = await runCommand(process.execPath, [join(root, 'scripts', script)], { cwd: root })
  if (result.code !== 0) process.exit(result.code)
}
