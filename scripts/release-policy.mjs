// Phase A. Changing the active lines requires a reviewed source change.
// Phase B adds develop/beta. Phase C replaces the main line after acceptance.
const stable = {
  branch: 'main',
  tag: 'latest',
  prerelease: false,
  pattern: /^0\.1\.(0|[1-9]\d*)$/u,
  order: version => BigInt(version.split('.')[2]),
  first: '0.1.0',
  baseline: null, // null explicitly includes all history for the first release
}
const activeLines = [stable]

export function releasePolicy(version, gitTag, branch) {
  const matches = activeLines.filter(line => typeof version === 'string' && line.pattern.test(version))
  if (matches.length !== 1 || gitTag !== 'v' + version) {
    throw new Error(`Release policy rejected version ${version} and tag ${gitTag}`)
  }
  const [line] = matches
  if (branch !== undefined && branch !== line.branch) {
    throw new Error(`Expected release branch ${line.branch}, got ${branch}`)
  }
  return line
}

// The first release may name an explicit ancestor from a different line
// (e.g. the last stable release at promotion). Never guess a missing base.
export function notesBase(line, version, ancestors) {
  if (version === line.first) {
    if (line.baseline === null || ancestors.includes(line.baseline)) return line.baseline
    throw new Error('Missing approved first-release baseline')
  }
  const current = line.order(version)
  let best
  for (const tag of ancestors) {
    if (!tag.startsWith('v') || !line.pattern.test(tag.slice(1))) continue
    const order = line.order(tag.slice(1))
    if (order < current && (!best || order > best.order)) best = { tag, order }
  }
  if (!best) throw new Error('Missing previous release on this line')
  return best.tag
}
