/**
 * Node's native TypeScript execution changed in Node 26: type stripping is the
 * default and `--experimental-transform-types` is gone, while Node 22/24 still
 * need the flag to execute the `.ts` child fixtures directly. Child-process
 * fixtures take their argv from here so the suite runs on both engine lines.
 *
 * @module tests/support/node-ts
 */
const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)

/**
 * Flags that make `node <file.ts>` work on this engine line. Node 26 keeps
 * type stripping but dropped the transform that parameter properties need, so
 * the fixtures load the `tsx` dev-only loader there instead.
 */
export const NODE_TS_ARGS: readonly string[] = major >= 26 ? ['--import', 'tsx'] : ['--experimental-transform-types']
