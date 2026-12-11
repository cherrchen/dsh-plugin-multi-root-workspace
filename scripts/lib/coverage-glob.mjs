/**
 * Glob helpers for coverage thresholds.
 *
 * The threshold globs are a small, fixed vocabulary (`*`, `**`, `?`, `{a,b}`),
 * so a dependency-free matcher is enough and stays identical on every platform.
 * It matches repository-relative POSIX paths.
 *
 * @module scripts/lib/coverage-glob
 */

/**
 * Expand `{a,b}` alternatives (nested groups are supported).
 * @param pattern - glob pattern.
 * @returns every expanded alternative.
 */
export function expandBraces(pattern) {
  const match = /\{([^{}]+)\}/u.exec(pattern)
  if (match === null) return [pattern]
  const start = match.index
  const end = start + match[0].length
  return match[1].split(',').flatMap(part => expandBraces(`${pattern.slice(0, start)}${part}${pattern.slice(end)}`))
}

/**
 * Convert one brace-free glob to an anchored regular expression.
 * @param pattern - glob.
 * @returns the regex source.
 */
export function globSource(pattern) {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (character === '?') {
      source += '[^/]'
      continue
    }
    source += character.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  }
  return source
}

/**
 * Compile a threshold glob into an anchored matcher.
 * @param pattern - brace/glob pattern.
 * @returns a `RegExp` matching repository-relative POSIX paths.
 */
export function globToRegExp(pattern) {
  return new RegExp(`^(?:${expandBraces(pattern).map(globSource).join('|')})$`, 'u')
}

/**
 * Whether a relative path matches a threshold glob.
 * @param relativePath - POSIX path, e.g. `src/fs.ts`.
 * @param pattern - threshold glob.
 * @returns the match result.
 */
export function matchesGlob(relativePath, pattern) {
  return globToRegExp(pattern).test(relativePath)
}
