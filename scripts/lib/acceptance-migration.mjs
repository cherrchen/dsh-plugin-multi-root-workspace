import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const HISTORICAL_COMMIT = 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e'
export const STAGE_ORDER = Object.freeze(['S6-0', 'S6-1', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6'])
export const DUE_STAGES = Object.freeze(['S6-1', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6'])
const LEGACY_DUE_STAGE = 'stage-6'
const SHA = /^[0-9a-f]{40}$/u
const error = message => { throw new Error(message) }
const text = value => typeof value === 'string' && value.trim() !== ''
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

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

export function normalizeDueStage(value) {
  if (value === LEGACY_DUE_STAGE) return 'S6-6'
  return DUE_STAGES.includes(value) ? value : undefined
}

/** Map a pre-refactor production source path to its stage-level migration due stage. */
export function defaultDueStageForSource(sourcePath) {
  const path = sourcePath.replace(/\/+$/u, '')
  if (
    ['src/registry.ts', 'src/registry-operation.ts', 'src/profile-isolation.ts', 'src/compat/authority-storage.ts',
      'src/remote/plane.ts', 'src/remote/records.ts', 'src/remote/manifest.ts', 'src/remote/capabilities.ts', 'src/remote/ssh-environment.ts'].includes(path) ||
    /^src\/registry-lease[^/]*\.ts$/u.test(path) || path === 'src/authority' || path.startsWith('src/authority/')
  ) return 'S6-2'
  if (
    ['src/fs.ts', 'src/sandbox.ts', 'src/dialects.ts', 'src/process-fence.ts', 'src/compat/fs-patch.ts', 'src/compat/sandbox-confine.ts', 'src/compat/tool-context.ts'].includes(path) ||
    /^src\/windows-[^/]*\.ts$/u.test(path) || /^src\/compat\/windows-[^/]*\.ts$/u.test(path) || /^src\/compat\/process-[^/]*\.ts$/u.test(path)
  ) return 'S6-3'
  if (['src/compat.ts', 'src/compat/dsh-version.ts', 'src/providers.ts', 'src/index.ts', 'src/contract.ts', 'src/scope.ts', 'src/command.ts'].includes(path)) return 'S6-4'
  if (
    ['src/instructions', 'src/skills', 'src/lsp', 'src/worktrees'].some(prefix => path === prefix || path.startsWith(prefix)) ||
    ['src/workspace-files.ts', 'src/files-search.ts', 'src/review-context.ts', 'src/ops-compatibility.ts'].includes(path) ||
    path === 'src/remote' || path.startsWith('src/remote/') || path === 'src/client' || path.startsWith('src/client/') ||
    path === 'src/auto-review' || path.startsWith('src/auto-review/')
  ) return 'S6-5'
  return 'S6-6'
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
        dueStage: sourcePath.startsWith('src/') ? defaultDueStageForSource(sourcePath) : null,
        relation: 'identity',
      })
    }
  }
  return { schema: 1, historicalCommit: HISTORICAL_COMMIT, mappings, additions: [] }
}

function loadWorkspacePackages(root) {
  const packages = new Map()
  const directory = join(root, 'packages')
  if (!existsSync(directory)) return packages
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestPath = join(directory, entry.name, 'package.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (text(manifest.name)) packages.set(manifest.name, manifest)
    } catch { /* manifest diagnostics belong to workspace:check */ }
  }
  return packages
}

function checkTargetPath({ root, row, path, label, issue, trees }) {
  if (!text(path)) { issue(label + ': missing target path'); return }
  const commit = row.migrationCommit ?? null
  if (commit === null) {
    if (!existsSync(join(root, path))) issue(label + ': missing target path at working tree: ' + path)
    return
  }
  if (!SHA.test(commit)) {
    issue(label + ': migrationCommit must be null or full SHA')
    return
  }
  try {
    let tree = trees.get(commit)
    if (tree === undefined) {
      tree = retainedTree(root, commit)
      trees.set(commit, tree)
    }
    if (!tree.has(path) && !tree.has(path.replace(/\/$/u, ''))) issue(label + ': missing target path at ' + commit + ': ' + path)
  } catch (err) {
    issue(label + ': ' + err.message)
  }
}

function readTargetSource(root, row, path) {
  const commit = row.migrationCommit ?? null
  if (commit === null) return readFileSync(join(root, path), 'utf8')
  return execFileSync('git', ['-C', root, 'show', commit + ':' + path], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
}

function containsStringLiteral(source, name) {
  return ["'", '"', '`'].some(quote => source.includes(quote + name + quote))
}

function registeredTestPassed(root, testPath, name) {
  const pattern = '^' + name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '$'
  const registered = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=' + pattern, testPath], { cwd: root, encoding: 'utf8', timeout: 10_000, maxBuffer: 1024 * 1024 })
  if (registered.error) return false
  const passed = [...registered.stdout.matchAll(/^ok \d+ - (.+)$/gmu)].filter(match => match[1] === name)
  return registered.status === 0 && passed.length === 1 && !/^# fail [1-9]/mu.test(registered.stdout)
}

function validateTestNames({ root, row, label, issue }) {
  const names = []
  if (row.targetTestName !== undefined && row.targetTestName !== null) {
    if (!text(row.targetTestName)) { issue(label + ': invalid targetTestName'); return }
    names.push(row.targetTestName)
  }
  if (row.targetTestNames !== undefined && row.targetTestNames !== null) {
    if (!Array.isArray(row.targetTestNames)) { issue(label + ': targetTestNames must be an array'); return }
    for (const name of row.targetTestNames) {
      if (!text(name)) { issue(label + ': invalid targetTestNames'); return }
      names.push(name)
    }
  }
  if (names.length === 0) return
  if (!text(row.targetTestPath)) { issue(label + ': test name requires targetTestPath'); return }
  let testSource
  try { testSource = readTargetSource(root, row, row.targetTestPath) } catch { issue(label + ': target test path is unavailable'); return }
  for (const name of names) {
    if (!containsStringLiteral(testSource, name)) issue(label + ': target test name is absent from target test file')
    if (row.targetTestPath.endsWith('.test.mjs') && (row.migrationCommit ?? null) === null) {
      if (!registeredTestPassed(root, row.targetTestPath, name)) issue(label + ': target test name is not an executed test')
    }
  }
}

export function validateMigration({ root = process.cwd(), migration }) {
  const errors = []
  const issue = message => errors.push(message)
  let map
  try { map = migration ?? JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8')) } catch (err) { issue(err.message); return { errors } }
  if (map.schema !== 1 || map.historicalCommit !== HISTORICAL_COMMIT || !Array.isArray(map.mappings)) { issue('invalid migration schema or historical identity'); return { errors } }
  if (map.additions !== undefined && !Array.isArray(map.additions)) issue('migration additions must be an array')
  let historicalPaths
  try {
    gitTree(root, map.historicalCommit)
    historicalPaths = retainedTree(root, map.historicalCommit)
  } catch (err) { issue(err.message); return { errors } }
  const cases = caseEntries(root)
  const byId = new Map(cases.map(item => [item.id, item]))
  const head = spawnSync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8', timeout: 10_000 })
  if (head.status !== 0 || !SHA.test(head.stdout.trim())) { issue('missing current commit HEAD'); return { errors } }
  const trees = new Map()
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
      if (!normalizeDueStage(row.dueStage)) issue(label + ': pending target requires dueStage')
      if (!text(row.targetEntry)) issue(label + ': pending target must name its intended targetEntry')
    } else {
      if (row.migrationCommit !== null && row.migrationCommit !== undefined && !SHA.test(row.migrationCommit)) issue(label + ': migrationCommit must be null or full SHA')
      if (!text(row.targetEntry)) issue(label + ': missing targetEntry')
      if (row.targetTestPath !== undefined && row.targetTestPath !== null && !text(row.targetTestPath)) issue(label + ': invalid targetTestPath')
    }
    if (row.status !== 'pending' && row.dueStage !== null && row.dueStage !== undefined && !normalizeDueStage(row.dueStage)) issue(label + ': invalid dueStage')
    if (row.targetPackage !== undefined && row.targetPackage !== null && !text(row.targetPackage)) issue(label + ': invalid targetPackage')
    if (row.targetExport !== undefined && row.targetExport !== null && !text(row.targetExport)) issue(label + ': invalid targetExport')
    if (row.targetSymbol !== undefined && row.targetSymbol !== null && !text(row.targetSymbol)) issue(label + ': invalid targetSymbol')
    const hasTestNames = (row.targetTestName !== undefined && row.targetTestName !== null) || (Array.isArray(row.targetTestNames) && row.targetTestNames.length > 0)
    if (!hasTestNames && row.targetTestPath && row.testNameStatus !== 'unresolved') issue(label + ': unresolved test name must be explicit')
    if (row.status !== 'pending') {
      checkTargetPath({ root, row, path: row.targetEntry, label, issue, trees })
      if (row.targetTestPath) checkTargetPath({ root, row, path: row.targetTestPath, label, issue, trees })
    }
    if (row.targetTestName !== undefined || row.targetTestNames !== undefined) validateTestNames({ root, row, label, issue })
  }
  const additions = Array.isArray(map.additions) ? map.additions : []
  const workspacePackages = loadWorkspacePackages(root)
  const additionIdentities = new Set()
  for (const addition of additions) {
    if (!object(addition)) { issue('addition must be an object'); continue }
    const label = text(addition.targetEntry) ? addition.targetEntry : '<addition>'
    if (!text(addition.reason)) issue(label + ': addition requires reason')
    if (addition.sourcePath !== undefined && addition.sourcePath !== null) issue(label + ': addition must not declare sourcePath')
    if (!Array.isArray(addition.caseIds) || addition.caseIds.length === 0) issue(label + ': addition requires caseIds')
    else {
      const seenCases = new Set()
      for (const caseId of addition.caseIds) {
        if (!text(caseId) || !byId.has(caseId)) issue(label + ': unknown caseId ' + caseId)
        if (seenCases.has(caseId)) issue(label + ': duplicate addition caseId ' + caseId)
        seenCases.add(caseId)
      }
    }
    if (!['retained', 'migrated', 'pending'].includes(addition.status)) issue(label + ': invalid addition status')
    if (addition.status === 'pending' && !normalizeDueStage(addition.dueStage)) issue(label + ': pending addition requires dueStage')
    if (addition.status !== 'pending' && addition.dueStage !== null && addition.dueStage !== undefined && !normalizeDueStage(addition.dueStage)) issue(label + ': invalid addition dueStage')
    if (addition.migrationCommit !== null && addition.migrationCommit !== undefined && !SHA.test(addition.migrationCommit)) issue(label + ': migrationCommit must be null or full SHA')
    if (!text(addition.targetPackage)) issue(label + ': addition requires targetPackage')
    else {
      const manifest = workspacePackages.get(addition.targetPackage)
      if (!manifest) issue(label + ': unknown targetPackage ' + addition.targetPackage)
      else if (!text(addition.targetExport) || !object(manifest.exports) || !Object.hasOwn(manifest.exports, addition.targetExport)) issue(label + ': targetPackage/export mismatch for ' + addition.targetPackage + ' ' + addition.targetExport)
    }
    if (!text(addition.targetExport)) issue(label + ': addition requires targetExport')
    if (!text(addition.targetEntry)) issue(label + ': addition requires targetEntry')
    else {
      const identity = [addition.targetPackage, addition.targetExport, addition.targetEntry].join('\0')
      if (additionIdentities.has(identity)) issue(label + ': duplicate addition identity')
      additionIdentities.add(identity)
    }
    if (addition.targetSymbols !== undefined && addition.targetSymbols !== null) {
      if (!Array.isArray(addition.targetSymbols) || addition.targetSymbols.some(symbol => !text(symbol))) issue(label + ': targetSymbols must be a string array')
    }
    if (addition.targetTestPath !== undefined && addition.targetTestPath !== null && !text(addition.targetTestPath)) issue(label + ': invalid targetTestPath')
    checkTargetPath({ root, row: addition, path: addition.targetEntry, label, issue, trees })
    if (text(addition.targetTestPath)) checkTargetPath({ root, row: addition, path: addition.targetTestPath, label, issue, trees })
    else issue(label + ': addition requires targetTestPath')
    validateTestNames({ root, row: addition, label, issue })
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
  return { errors, mappings: map.mappings.length, additions: additions.length, cases: cases.length }
}

function stageRank(stage) {
  return STAGE_ORDER.indexOf(stage)
}

export function validateStageExit({ root = process.cwd(), migration, stagePlan, stage } = {}) {
  const errors = []
  const issue = message => errors.push(message)
  let plan = stagePlan
  if (plan === undefined) {
    try { plan = JSON.parse(readFileSync(join(root, 'scripts/acceptance/stage-6.json'), 'utf8')).stagePlan } catch (err) { issue('stage plan unavailable: ' + err.message); return { errors } }
  }
  let map = migration
  if (map === undefined) {
    try { map = JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8')) } catch (err) { issue(err.message); return { errors } }
  }
  if (!object(plan)) { issue('missing stagePlan'); return { errors } }
  if (!Array.isArray(plan.order) || JSON.stringify(plan.order) !== JSON.stringify(STAGE_ORDER)) issue('stage plan order must be ' + STAGE_ORDER.join(','))
  const stages = plan.stages
  if (!object(stages)) issue('stage plan stages must be an object')
  else {
    for (const id of STAGE_ORDER) if (!object(stages[id])) issue('stage plan missing stage ' + id)
    for (const id of Object.keys(stages)) if (!STAGE_ORDER.includes(id)) issue('stage plan has unknown stage ' + id)
    for (const [id, entry] of Object.entries(stages)) {
      if (!object(entry)) { issue('stage plan entry for ' + id + ' must be an object'); continue }
      if (!text(entry.title)) issue('stage ' + id + ' must declare a title')
      if (!Array.isArray(entry.prerequisites) || !entry.prerequisites.every(text)) issue('stage ' + id + ' prerequisites must be a string array')
      else for (const prerequisite of entry.prerequisites) {
        const prerequisiteRank = stageRank(prerequisite)
        if (prerequisiteRank === -1) issue('stage ' + id + ' has unknown prerequisite ' + prerequisite)
        else if (prerequisiteRank >= stageRank(id) && stageRank(id) !== -1) issue('stage ' + id + ' prerequisite ' + prerequisite + ' must precede ' + id)
      }
    }
  }
  const current = plan.current
  if (!text(current) || stageRank(current) === -1) issue('stage plan current must name a stage in order')
  const accepted = plan.accepted
  if (!object(accepted)) issue('stage plan accepted must be an object')
  else for (const [id, commit] of Object.entries(accepted)) {
    if (stageRank(id) === -1) issue('stage plan accepted stage ' + id + ' is not in order')
    if (typeof commit !== 'string' || !SHA.test(commit)) issue('stage plan accepted stage ' + id + ' requires a full lowercase commit SHA')
    if (stageRank(current) !== -1 && stageRank(id) !== -1 && stageRank(id) >= stageRank(current)) issue('stage plan accepted stage ' + id + ' must precede current stage ' + current)
  }
  const targetStage = stage ?? current
  if (!text(targetStage) || stageRank(targetStage) === -1) { issue('stage exit requires a stage in order'); return { errors } }
  if (stageRank(current) !== -1 && stageRank(targetStage) > stageRank(current)) issue('stage exit ' + targetStage + ' cannot exceed current stage ' + current)
  const targetStageRank = stageRank(targetStage)
  const targetPlan = object(stages) ? stages[targetStage] : undefined
  if (object(targetPlan) && Array.isArray(targetPlan.prerequisites)) {
    for (const prerequisite of targetPlan.prerequisites) {
      if (object(accepted) && !Object.hasOwn(accepted, prerequisite)) issue('stage ' + targetStage + ' requires accepted prerequisite ' + prerequisite)
    }
  }
  if (!object(map) || !Array.isArray(map.mappings)) issue('stage exit requires migration mappings')
  else {
    for (const row of map.mappings) {
      if (!object(row) || row.status !== 'pending') continue
      const due = normalizeDueStage(row.dueStage)
      if (due === undefined) continue
      if (stageRank(due) <= targetStageRank) issue((row.caseId ?? '<case>') + ':' + (row.sourcePath ?? '<source>') + ': pending mapping due at ' + row.dueStage + ' blocks stage exit ' + targetStage)
    }
  }
  if (Array.isArray(map?.additions)) {
    for (const addition of map.additions) {
      if (!object(addition) || addition.status !== 'pending') continue
      const due = normalizeDueStage(addition.dueStage)
      if (due === undefined) continue
      if (stageRank(due) <= targetStageRank) {
        const caseLabel = Array.isArray(addition.caseIds) && text(addition.caseIds[0]) ? addition.caseIds[0] : '<addition>'
        issue(caseLabel + ':' + (addition.targetEntry ?? '<addition>') + ': pending addition due at ' + addition.dueStage + ' blocks stage exit ' + targetStage)
      }
    }
  }
  if (object(targetPlan) && targetPlan.requiredEntries !== undefined) {
    if (!Array.isArray(targetPlan.requiredEntries)) issue('stage ' + targetStage + ' requiredEntries must be an array of [entry, test] pairs')
    else for (const pair of targetPlan.requiredEntries) {
      if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0]) || !text(pair[1])) {
        issue('stage ' + targetStage + ' requiredEntries must be [entry, test] pairs')
        continue
      }
      if (!existsSync(join(root, pair[0]))) issue('stage ' + targetStage + ' required entry missing: ' + pair[0])
      if (!existsSync(join(root, pair[1]))) issue('stage ' + targetStage + ' required test missing: ' + pair[1])
    }
  }
  const trees = new Map()
  if (Array.isArray(map?.additions)) {
    for (const addition of map.additions) {
      if (!object(addition) || addition.status === 'pending') continue
      const label = text(addition.targetEntry) ? addition.targetEntry : '<addition>'
      checkTargetPath({ root, row: addition, path: addition.targetEntry, label, issue, trees })
      if (!text(addition.targetTestPath)) issue(label + ': addition requires targetTestPath')
      else checkTargetPath({ root, row: addition, path: addition.targetTestPath, label, issue, trees })
      validateTestNames({ root, row: addition, label, issue })
    }
  }
  if (Array.isArray(map?.mappings)) {
    for (const row of map.mappings) {
      if (!object(row) || row.status === 'pending') continue
      const due = normalizeDueStage(row.dueStage)
      const dueRank = due === undefined ? -1 : stageRank(due)
      const currentMapping = row.status === 'migrated' || (dueRank !== -1 && dueRank <= targetStageRank)
      if (!currentMapping) continue
      const label = row.caseId + ':' + row.sourcePath
      checkTargetPath({ root, row, path: row.targetEntry, label, issue, trees })
      if (row.targetTestPath) checkTargetPath({ root, row, path: row.targetTestPath, label, issue, trees })
      validateTestNames({ root, row, label, issue })
    }
  }
  return { errors, stage: targetStage }
}

export function writeInitialMigration(root = process.cwd()) {
  const file = join(root, 'scripts/acceptance/entry-migration.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(generateInitialMigration(root), null, 2) + '\n')
  return file
}
