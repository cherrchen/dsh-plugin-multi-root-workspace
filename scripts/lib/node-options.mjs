/** Add one preload to NODE_OPTIONS without breaking paths containing spaces. */
export function nodeOptionsWith(env, hook) {
  return [...new Set([env.NODE_OPTIONS, `--require=${JSON.stringify(hook)}`].filter(Boolean))].join(' ')
}
