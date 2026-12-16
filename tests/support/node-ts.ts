/**
 * Node's native TypeScript execution changed in Node 26: type stripping is the
 * default and `--experimental-transform-types` is gone, while Node 22/24 still
 * need the flag to execute the `.ts` child fixtures directly. Child-process
 * fixtures take their argv from here so the suite runs on both engine lines.
 *
 * Private workspace packages resolve to `lib/` through package exports, but
 * `lib/` is a build output absent from a clean checkout and the CI source
 * archive. Child fixtures therefore preload `source-loader.mjs`, the same
 * source plane Vitest aliases use; otherwise only the child process fails with
 * ERR_MODULE_NOT_FOUND while the test process itself passes.
 *
 * @module tests/support/node-ts
 */
import { fileURLToPath, pathToFileURL } from 'node:url'

const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)

/** Absolute path of the test-only workspace-source resolver for child processes. */
export const SOURCE_LOADER_PATH = fileURLToPath(new URL('./source-loader.mjs', import.meta.url))

/**
 * Silence expected engine warnings in child stderr: `--experimental-transform-types`
 * on Node 22/24 and `node:sqlite` on Node 22. Unexpected diagnostics still
 * reach stderr.
 */
export const NODE_CHILD_WARNING_ARGS: readonly string[] = ['--disable-warning=ExperimentalWarning']

/**
 * Flags that make `node <file.ts>` work on this engine line. Node 26 keeps
 * type stripping but dropped the transform that parameter properties need, so
 * the fixtures load the `tsx` dev-only loader there instead.
 */
export const NODE_TS_ARGS: readonly string[] = major >= 26 ? ['--import', 'tsx'] : ['--experimental-transform-types']

/** Engine flags plus the workspace-source resolver preload for child fixtures. */
export const NODE_SOURCE_ARGS: readonly string[] = [
  ...NODE_CHILD_WARNING_ARGS,
  ...NODE_TS_ARGS,
  '--import', pathToFileURL(SOURCE_LOADER_PATH).href,
]
