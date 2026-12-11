/**
 * JavaScript bundle stage.
 *
 * The previous build's content-hashed chunks are removed first, then tsdown
 * runs in its own process. `lib/types/` is never touched here; declarations
 * are a separate stage and share only the output directory.
 *
 * @module scripts/build-bundle
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand, runLocalBin } from './lib/spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

const clean = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'clean-lib.mjs')], { cwd: REPO_ROOT })
if (clean.code !== 0) process.exit(clean.code)

const bundled = await runLocalBin('tsdown', [], { cwd: REPO_ROOT })
process.exit(bundled.code)
