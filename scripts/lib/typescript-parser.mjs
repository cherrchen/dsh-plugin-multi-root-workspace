/** Load the TypeScript parser only when at least one source record needs parsing. */
let parserPromise

export function loadTypeScriptParser() {
  parserPromise ??= import('typescript')
  return parserPromise
}
