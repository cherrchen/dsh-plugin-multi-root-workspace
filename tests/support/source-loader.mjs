/** Register the test-only source resolver for child processes. */
import { register } from 'node:module'
register('./source-hooks.mjs', import.meta.url)
