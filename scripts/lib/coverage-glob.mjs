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
  // Split the outer alternatives first. Expanding siblings first produces
  // a Cartesian product of duplicate paths for independent package groups.
  const start = pattern.indexOf('{')
  if (start < 0) return [pattern]
  const parts = []
  let depth = 0
  let left = start + 1
  for (let i = left; i < pattern.length; i++) {
    const ch = pattern[i]
    if (depth === 0 && (ch === ',' || ch === '}')) {
      parts.push(pattern.slice(left, i))
      if (ch === '}') {
        return parts.flatMap(part => expandBraces(pattern.slice(0, start) + part + pattern.slice(i + 1)))
      }
      left = i + 1
    } else if (ch === '{') depth++
    else if (ch === '}') depth--
  }
  return [pattern]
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
