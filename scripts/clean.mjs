/**
 * `pnpm clean` — remove every derived engineering artifact.
 *
 * Independent of `DSH_ARTIFACT_REUSE`: this is the explicit clean path used by
 * benchmark cold builds and by an operator who wants to rule out stale state.
 *
 * @module scripts/clean
 */

import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanEngineeringState } from './lib/artifact-store.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
cleanEngineeringState()
for (const path of ['coverage', '.test-logs']) rmSync(join(REPO_ROOT, path), { recursive: true, force: true })
console.log('[clean] removed lib/, node_modules/.cache/types/, coverage/, .engineering/ and .test-logs/')
