import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const HISTORICAL_COMMIT = 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e'
const SHA = /^[0-9a-f]{40}$/u
const STAGES = ['5f', 'stage-6', 'ci', 'release']
const error = message => { throw new Error(message) }
const text = value => typeof value === 'string' && value.trim() !== ''

export function gitTree(root, commit = HISTORICAL_COMMIT) {
  if (!SHA.test(commit)) error('signed historical commit must be a full lowercase SHA')
  const result = spawnSync('git', ['-C', root, 'cat-file', '-e', commit + '^{tree}'], { encoding: 'utf8' })
  if (result.status !== 0) error('missing signed historical tree ' + commit)
  return commit
}

function retainedTree(root, commit) {
  if (!SHA.test(commit)) error('retention commit must be a full lowercase SHA')
  const result = spawnSync('git', ['-C', root, 'ls-tree', '-r', '-t', '--name-only', '-z', commit], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  if (result.status !== 0) error('missing retention tree ' + commit)
  return new Set(result.stdout.split('\0').filter(Boolean))
}

export function resolveHistoricalPath(root, path, commit = HISTORICAL_COMMIT) {
  if (!text(path) || path.startsWith('/') || path.split('/').includes('..')) error('invalid historical path')
  gitTree(root, commit)
  const result = spawnSync('git', ['-C', root, 'cat-file', '-e', commit + ':' + path], { encoding: 'utf8' })
  if (result.status !== 0) error('historical path missing at ' + commit + ': ' + path)
  return { path, commit, location: commit + ':' + path }
}

export function caseEntries(root = process.cwd()) {
  const model = JSON.parse(readFileSync(join(root, 'scripts/acceptance/model.json'), 'utf8'))
  return Object.values(model.shards ?? {}).flatMap(shard => {
    const file = join('scripts/acceptance/cases', shard.caseFile)
    return JSON.parse(readFileSync(join(root, file), 'utf8')).map(item => ({ ...item, __caseFile: file }))
  })
}

export const SOURCE_PACKAGES = {
  'src/index.ts': '.',
  'src/compat.ts': './compat',
  'src/fs.ts': './fs',
  'src/sandbox.ts': './sandbox',
  'src/scope.ts': './scope',
  'src/registry.ts': './registry',
  'src/providers.ts': './providers',
  'src/instructions.ts': './instructions',
  'src/lsp.ts': './lsp',
  'src/process-fence.ts': './process-fence',
  'src/windows-runner.ts': './windows-runner',
  'src/review-context.ts': './review-context',
  'src/ops-compatibility.ts': './ops-compatibility',
  'src/workspace-files.ts': './workspace-files',
  'src/remote/tools.ts': './remote-tools',
  'src/skills.ts': './skills',
  'src/worktrees.ts': './worktrees',
  'src/client/index.ts': './client',
  'src/auto-review/entry.ts': './auto-review',
}

export const DEFAULT_PACKAGE = '.'

export function targetForPath(root, sourcePath) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const explicit = SOURCE_PACKAGES[sourcePath]
  if (explicit) {
    const entry = pkg.exports?.[explicit]
    if (!entry?.default) error('package export missing for ' + sourcePath + ': ' + explicit)
    return { packageName: pkg.name, packageExport: explicit, entry: entry.default.replace(/^\.\//u, ''), symbol: null }
  }
  if (!sourcePath.startsWith('src/')) {
    return { packageName: null, packageExport: null, entry: sourcePath, symbol: null }
  }
  const entry = pkg.exports?.['.']?.default
  if (!entry) error('root package entry missing')
  return { packageName: pkg.name, packageExport: '.', entry: entry.replace(/^\.\//u, ''), symbol: sourcePath }
}

export function generateInitialMigration(root = process.cwd()) {
  gitTree(root, HISTORICAL_COMMIT)
  const historicalPaths = retainedTree(root, HISTORICAL_COMMIT)
  const mappings = []
  for (const item of caseEntries(root)) {
    const sources = [...new Set([...(item.evidence?.implementation ?? []), ...(item.evidence?.tests ?? [])])]
    for (const sourcePath of sources) {
      if (!text(sourcePath)) error(item.id + ': empty source path')
      if (!historicalPaths.has(sourcePath) && !historicalPaths.has(sourcePath.replace(/\/$/u, ''))) error('historical path missing at ' + HISTORICAL_COMMIT + ': ' + sourcePath)
      const target = targetForPath(root, sourcePath)
      mappings.push({
        caseId: item.id,
        caseType: item.group,
        sourcePath,
        targetPackage: target.packageName,
        targetExport: target.packageExport,
        targetEntry: target.entry,
        targetSymbol: target.symbol,
        targetTestPath: sourcePath.startsWith('tests/') ? sourcePath : null,
        targetTestName: null,
        testNameStatus: sourcePath.startsWith('tests/') ? 'unresolved' : 'not-applicable',
        migrationCommit: null,
        status: sourcePath.startsWith('src/') ? 'pending' : 'retained',
        dueStage: sourcePath.startsWith('src/') ? 'stage-6' : null,
        relation: 'identity',
      })
    }
  }
  return { schema: 1, historicalCommit: HISTORICAL_COMMIT, mappings }
}

export function validateMigration({ root = process.cwd(), migration }) {
  const errors = []
  const issue = message => errors.push(message)
  let map
  try { map = migration ?? JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8')) } catch (err) { issue(err.message); return { errors } }
  if (map.schema !== 1 || map.historicalCommit !== HISTORICAL_COMMIT || !Array.isArray(map.mappings)) { issue('invalid migration schema or historical identity'); return { errors } }
  let historicalPaths
  try {
    gitTree(root, map.historicalCommit)
    historicalPaths = retainedTree(root, map.historicalCommit)
  } catch (err) { issue(err.message); return { errors } }
  const cases = caseEntries(root)
  const byId = new Map(cases.map(item => [item.id, item]))
  const head = spawnSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 10_000 })
  if (head.status !== 0 || !SHA.test(head.stdout.trim())) { issue('missing current commit HEAD'); return { errors } }
  const currentCommit = head.stdout.trim()
  const currentPaths = retainedTree(root, currentCommit)
  const retentionCommits = new Map()
  const ids = new Set()
  const identities = new Set()
  for (const row of map.mappings) {
    const label = row.caseId + ':' + row.sourcePath
    if (!text(row.caseId) || !byId.has(row.caseId)) { issue(label + ': unknown caseId'); continue }
    if (!text(row.caseType) || row.caseType !== byId.get(row.caseId).group) issue(label + ': caseType mismatch')
    if (!text(row.sourcePath)) { issue(label + ': missing sourcePath'); continue }
    if (ids.has(label)) issue(label + ': duplicate mapping')
    ids.add(label)
    const identity = [row.caseId, row.caseType, row.sourcePath].join('\0')
    if (identities.has(identity)) issue(label + ': duplicate identity')
    identities.add(identity)
    if (!historicalPaths.has(row.sourcePath) && !historicalPaths.has(row.sourcePath.replace(/\/$/u, ''))) { issue(label + ': historical path missing at ' + map.historicalCommit + ': ' + row.sourcePath); continue }
    const refs = [...(byId.get(row.caseId).evidence?.implementation ?? []), ...(byId.get(row.caseId).evidence?.tests ?? [])]
    if (!refs.includes(row.sourcePath)) issue(label + ': sourcePath is not a case reference')
    if (!['identity', 'split', 'merge'].includes(row.relation)) issue(label + ': invalid relation')
    if (!['retained', 'migrated', 'pending'].includes(row.status)) issue(label + ': invalid status')
    if (row.status === 'pending') {
      if (!STAGES.includes(row.dueStage)) issue(label + ': pending target requires dueStage')
      if (!text(row.targetEntry)) issue(label + ': pending target must name its intended targetEntry')
    } else {
      if (row.migrationCommit !== null && !SHA.test(row.migrationCommit)) issue(label + ': migrationCommit must be null or full SHA')
      if (!text(row.targetEntry)) issue(label + ': missing targetEntry')
      if (row.targetTestName !== undefined && row.targetTestName !== null && !text(row.targetTestName)) issue(label + ': invalid targetTestName')
      if (row.targetTestPath !== undefined && row.targetTestPath !== null && !text(row.targetTestPath)) issue(label + ': invalid targetTestPath')
    }
    if (row.targetPackage !== undefined && row.targetPackage !== null && !text(row.targetPackage)) issue(label + ': invalid targetPackage')
    if (row.targetExport !== undefined && row.targetExport !== null && !text(row.targetExport)) issue(label + ': invalid targetExport')
    if (row.targetSymbol !== undefined && row.targetSymbol !== null && !text(row.targetSymbol)) issue(label + ': invalid targetSymbol')
    if (row.targetTestName !== undefined && row.targetTestName !== null) {
      if (!text(row.targetTestName) || !row.targetTestPath) issue(label + ': test name requires targetTestPath')
      else {
        try {
          const testSource = row.migrationCommit ? execFileSync('git', ['-C', root, 'show', row.migrationCommit + ':' + row.targetTestPath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }) : readFileSync(join(root, row.targetTestPath), 'utf8')
          if (!testSource.includes(row.targetTestName)) issue(label + ': target test name is absent from target test file')
          if (row.migrationCommit === null) {
            const pattern = '^' + row.targetTestName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '$'
            const registered = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, row.targetTestPath], { cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 })
            const passed = [...registered.stdout.matchAll(/^ok \d+ - (.+)$/gmu)].filter(match => match[1] === row.targetTestName)
            if (registered.status !== 0 || passed.length !== 1 || /^# fail [1-9]/mu.test(registered.stdout)) issue(label + ': target test name is not an executed test')
          }
        } catch { issue(label + ': target test path is unavailable') }
      }
    } else if (row.targetTestPath && row.testNameStatus !== 'unresolved') issue(label + ': unresolved test name must be explicit')
    if (row.status !== 'pending') {
      const commit = row.migrationCommit ?? currentCommit
      for (const targetPath of [row.targetEntry, row.targetTestPath].filter(Boolean)) {
        let retained = row.migrationCommit === null ? currentPaths : retentionCommits.get(commit)
        if (!retained) {
          try {
            retained = retainedTree(root, commit)
            retentionCommits.set(commit, retained)
          } catch (err) {
            issue(label + ': ' + err.message)
            continue
          }
        }
        if (!retained.has(targetPath) && !retained.has(targetPath.replace(/\/$/u, ''))) issue(label + ': missing target path at ' + commit + ': ' + targetPath)
      }
    }
  }
  for (const item of cases) {
    for (const source of [...(item.evidence?.implementation ?? []), ...(item.evidence?.tests ?? [])]) {
      if (!ids.has(item.id + ':' + source)) issue(item.id + ': missing migration mapping for ' + source)
    }
  }
  const bySource = new Map()
  for (const row of map.mappings) {
    if (!bySource.has(row.sourcePath)) bySource.set(row.sourcePath, [])
    bySource.get(row.sourcePath).push(row)
  }
  for (const rows of bySource.values()) {
    if (rows.length < 2) continue
    const targets = new Set(rows.map(row => row.targetEntry + ':' + (row.targetSymbol ?? '')))
    if (targets.size > 1) issue(rows[0].sourcePath + ': cross-axis inference (one source maps to unrelated targets without declared split rows)')
  }
  return { errors, mappings: map.mappings.length, cases: cases.length }
}

export function writeInitialMigration(root = process.cwd()) {
  const file = join(root, 'scripts/acceptance/entry-migration.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(generateInitialMigration(root), null, 2) + '\n')
  return file
}
