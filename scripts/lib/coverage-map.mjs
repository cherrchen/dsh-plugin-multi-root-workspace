/** Workspace production-file coverage classification and reporting. */
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COVERAGE_THRESHOLDS } from './coverage-thresholds.mjs'
import { matchesGlob } from './coverage-glob.mjs'
import { loadWorkspaceGraph, posix } from './workspace-graph.mjs'
import { readBounded } from './bounded-read.mjs'

const DEFAULT_ROOT = resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
const MAX_COVERAGE_MAP_BYTES = 8 * 1024 * 1024

function defaultRules() {
  const globs = Object.keys(COVERAGE_THRESHOLDS).filter(pattern => !['lines', 'statements', 'functions', 'branches'].includes(pattern))
  const names = ['core-auth', 'context', 'workspace-files', 'remote-core', 'client', 'features-s65']
  return {
    version: 1,
    thresholds: 'scripts/lib/coverage-thresholds.mjs',
    groups: {
      inherited: { kind: 'threshold', glob: '{src,packages/*/src}/**/*.{ts,tsx}' },
      ...Object.fromEntries(globs.map((glob, index) => [names[index], { kind: 'threshold', glob }])),
    },
    nonCovered: [
      { name: 'platform', reason: 'Windows personal/initiator/ACL and WSL bridge modules are exercised by conditional Windows CI and smoke outside the POSIX Vitest coverage lane.', globs: [
        'src/authority/native-win32.ts', 'src/compat/windows-*.ts', 'src/registry-lease-win32.ts', 'src/windows-*.ts',
        'src/remote/initiator/windows-*.ts', 'src/remote/initiator/wsl-*.ts', 'src/remote/personal/windows-*.ts',
      ] },
      { name: 'process-entry', reason: 'The deprecated broker entrypoint executes in a separate process; built-artifact e2e and smoke gates cover it.', globs: ['src/remote/broker/main.ts'] },
      { name: 'vendored-reviewer', reason: 'Verbatim upstream reviewer source is not plugin-owned coverage; the active baseline has a separate built-artifact differential contract.', globs: ['src/auto-review/*/upstream.ts'] },
    ],
  }
}

function explicitRules(root) {
  try { return JSON.parse(readBounded(join(root, 'workspace-coverage.json'), MAX_COVERAGE_MAP_BYTES).toString('utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Classify every production file against global and security denominators. */
export function analyzeCoverageMap({ root = DEFAULT_ROOT, rules = explicitRules(resolve(root)) ?? defaultRules(), graph = loadWorkspaceGraph(root) } = {}) {
  root = resolve(root)
  const issues = [...graph.issues]
  const files = [...graph.files].map(file => posix(relative(root, file))).sort()
  const groups = Object.entries(rules.groups).map(([name, group]) => ({ name, kind: group.kind, glob: group.glob, files: [] }))
  const effectiveGlobal = { name: 'global', kind: rules.global?.kind ?? 'threshold', glob: rules.global?.glob ?? '{src,packages}/**/*.{ts,tsx}', files: [...files] }
  groups.unshift(effectiveGlobal)
  const globalGroup = groups.find(group => group.name === 'global')
  if (globalGroup !== undefined) globalGroup.files = [...files]
  const securityGroups = groups.filter(group => group.name !== 'global')
  const classified = new Set()
  for (const group of securityGroups) {
    group.files = files.filter(file => matchesGlob(file, group.glob))
    if (group.name === 'inherited') for (const file of group.files) classified.add(file)
  }
  const security = new Map()
  for (const group of securityGroups) {
    for (const file of group.files) {
      if (security.has(file) && security.get(file) !== 'inherited') issues.push(`coverage file has multiple security groups: ${file}`)
      if (!security.has(file) || security.get(file) === 'inherited') security.set(file, group.name)
    }
  }
  if (globalGroup !== undefined) globalGroup.files = [...files]
  else effectiveGlobal.files = [...files]
  for (const file of security.keys()) classified.add(file)
  const nonCovered = (rules.nonCovered ?? []).map(group => ({ ...group, files: files.filter(file => (group.globs ?? []).some(glob => matchesGlob(file, glob))) }))
  for (const group of nonCovered) {
    if (typeof group.reason !== 'string' || group.reason.trim().length === 0) issues.push(`non-covered group ${group.name} needs a rationale`)
    for (const file of group.files) {
      if (security.has(file) && security.get(file) !== 'inherited') issues.push(`non-covered file already has security threshold group: ${file}`)
      classified.add(file)
    }
  }
  for (const file of files) if (!classified.has(file)) issues.push(`unclassified production file: ${file}`)
  return { files, classified: [...classified].sort(), groups, nonCovered, issues }
}

export function reportCoverageMap(analysis) {
  for (const issue of analysis.issues) console.error(`[coverage] FAIL ${issue}`)
  if (analysis.issues.length > 0) {
    console.error(`[coverage] ${analysis.issues.length} classification issue(s)`)
    return false
  }
  const grouped = new Set(analysis.groups
    .filter(group => group.name !== 'global' && group.name !== 'inherited' && group.kind === 'threshold')
    .flatMap(group => group.files))
  const explained = new Set(analysis.nonCovered.flatMap(group => group.files))
  console.log(`[coverage] ${analysis.files.length} production files classified, ${grouped.size} in named threshold groups, ${explained.size} with separate coverage rationale`)
  console.log('[coverage] Use pnpm coverage:denominator for merged coverage and actual exclusions.')
  for (const group of analysis.groups) console.log(`[coverage] ${group.name}: ${group.files.length} file(s) (${group.glob})`)
  for (const group of analysis.nonCovered) console.log(`[coverage] ${group.name}: ${group.files.length} file(s), rationale recorded`)
  return true
}
