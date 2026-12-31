import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const HISTORICAL_COMMIT = 'eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e'
export const STAGE_ORDER = Object.freeze(['S6-0', 'S6-1', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6'])
export const DUE_STAGES = Object.freeze(['S6-1', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6'])
export const VERIFICATION_CLASSES = Object.freeze(['shared-logic', 'authority-runtime', 'execution-runtime', 'host-runtime', 'artifact-runtime'])
export const RUNTIME_REQUIRES = Object.freeze(['sqlite', 'real-process', 'ipc', 'flock', 'platform-fs', 'legacy-json', 'physical-identity', 'git', 'ssh-sftp'])
export const EVIDENCE_CATEGORIES = Object.freeze(['identity', 'environment', 'observation', 'negative-path', 'retention', 'reproduction', 'artifact'])
const RUNTIME_OBLIGATION_STAGE = 'S6-2'
const LEGACY_DUE_STAGE = 'stage-6'
const SHA = /^[0-9a-f]{40}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const DUE_FIELDS = ['caseId', 'ordinal', 'assertionSha256', 'scope', 'entry', 'testName']
const RUNTIME_FIELDS = ['id', 'area', 'description', 'testFile', 'testNames', 'requires']
const EVIDENCE_REQUIREMENT_FIELDS = ['verificationClasses', 'requires', 'requiredEvidence', 'outputStatus', 'certification']
const BASE_EVIDENCE = ['identity', 'environment', 'observation', 'negative-path', 'retention', 'reproduction']
const error = message => { throw new Error(message) }
const text = value => typeof value === 'string' && value.trim() !== ''
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = value => createHash('sha256').update(value).digest('hex')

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
    ['src/registry.ts', 'src/compat/authority-storage.ts', 'src/remote/records.ts'].includes(path) ||
    /^src\/registry-lease[^/]*\.ts$/u.test(path) || path === 'src/authority' || path.startsWith('src/authority/')
  ) return 'S6-2'
  if (
    ['src/fs.ts', 'src/sandbox.ts', 'src/dialects.ts', 'src/process-fence.ts', 'src/compat/fs-patch.ts', 'src/compat/sandbox-confine.ts', 'src/compat/tool-context.ts',
      'src/registry-operation.ts', 'src/profile-isolation.ts'].includes(path) ||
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
  const revision = row.testRevision
  let revisedSource
  if (revision !== undefined) {
    if (!object(revision) || !SHA.test(revision.commit ?? '') || !SHA.test(row.migrationCommit ?? '') ||
        !text(revision.previous) || !containsStringLiteral(testSource, revision.previous) ||
        !Array.isArray(revision.replacements) || !revision.replacements.length ||
        !uniqueValues(revision.replacements) || !revision.replacements.every(name => names.includes(name))) {
      issue(label + ': invalid test revision or missing historical test')
      return
    }
    try { revisedSource = readTargetSource(root, { migrationCommit: revision.commit }, row.targetTestPath) }
    catch { issue(label + ': test revision unavailable'); return }
  }
  for (const name of names) {
    const source = revision?.replacements.includes(name) ? revisedSource : testSource
    if (!containsStringLiteral(source, name)) issue(label + ': target test name is absent from target test file')
    if (row.targetTestPath.endsWith('.test.mjs') && (row.migrationCommit ?? null) === null) {
      if (!registeredTestPassed(root, row.targetTestPath, name)) issue(label + ': target test name is not an executed test')
    }
  }
}

// A literal in a comment or helper is not a test declaration. This checks
// static traceability only. Actual execution and skip status come from runners.
function declaredTests(path, source) {
  const ts = createRequire(import.meta.url)('typescript')
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  const names = new Map()
  const aliases = new Set(['it', 'test'])
  function isTest(expression) {
    if (ts.isIdentifier(expression)) return aliases.has(expression.text)
    if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression)) return false
    const property = expression.expression
    return ['skipIf', 'runIf'].includes(property.name.text) && isTest(property.expression)
  }
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isTest(node.initializer)) {
      aliases.add(node.name.text)
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 2 && isTest(node.expression) && ts.isStringLiteralLike(node.arguments[0])) {
      const name = node.arguments[0].text
      names.set(name, (names.get(name) ?? 0) + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return names
}

function validateCurrentTitles({ root, plan, map, targetStageRank, issue }) {
  const files = new Map()
  function check(path, name) {
    if (!text(name) || !text(path) || !path.startsWith('tests/') || path.includes('..')) {
      issue('invalid current test reference')
      return
    }
    if (!files.has(path)) {
      try { files.set(path, declaredTests(path, readFileSync(join(root, path), 'utf8'))) }
      catch { issue('current test source unavailable: ' + path); files.set(path, new Map()) }
    }
    if (files.get(path).get(name) !== 1) issue('expected one current test declaration: ' + path + ': ' + name)
  }
  for (const rows of [map?.mappings, map?.additions]) {
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (text(row?.targetTestName)) check(row.targetTestPath, row.targetTestName)
      if (Array.isArray(row?.targetTestNames)) for (const name of row.targetTestNames) check(row.targetTestPath, name)
    }
  }
  for (const { row } of runtimeRowsAtOrBefore(plan, targetStageRank)) {
    if (Array.isArray(row.testNames)) for (const name of row.testNames) check(row.testFile, name)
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

function uniqueValues(values) {
  return new Set(values).size === values.length
}

function uniqueTexts(values) {
  return Array.isArray(values) && values.length > 0 && values.every(text) && uniqueValues(values)
}

function latestAcceptedStage(plan) {
  const accepted = object(plan?.accepted) ? plan.accepted : {}
  return Object.keys(accepted)
    .filter(id => stageRank(id) !== -1)
    .sort((left, right) => stageRank(left) - stageRank(right))
    .at(-1)
}

/**
 * Resolve the stage a due or exit check targets; an explicit stage overrides the
 * latest accepted stage and never silently falls back to the current stage.
 *
 * @param plan - parsed Stage 6 stage plan.
 * @param stage - explicit candidate stage, or undefined for daily regression.
 * @returns resolved stage id or undefined when the plan has no stage.
 */
export function stageExitTarget(plan, stage) {
  return text(stage) ? stage : (latestAcceptedStage(plan) ?? (text(plan?.current) ? plan.current : undefined))
}

function additionByEntry(additions, entry) {
  return additions.find(candidate => object(candidate) && candidate.targetEntry === entry)
}

function dueRowsAtOrBefore(plan, maxRank) {
  const stages = object(plan?.stages) ? plan.stages : {}
  const rows = []
  for (const [stageId, stageEntry] of Object.entries(stages)) {
    const rank = stageRank(stageId)
    if (rank === -1 || rank > maxRank || !object(stageEntry) || !Array.isArray(stageEntry.dueAssertions)) continue
    for (const row of stageEntry.dueAssertions) if (object(row)) rows.push({ stageId, row })
  }
  return rows
}

function runtimeRowsAtOrBefore(plan, maxRank) {
  const stages = object(plan?.stages) ? plan.stages : {}
  const rows = []
  for (const [stageId, stageEntry] of Object.entries(stages)) {
    const rank = stageRank(stageId)
    if (rank === -1 || rank > maxRank || !object(stageEntry) || !Array.isArray(stageEntry.runtimeObligations)) continue
    for (const row of stageEntry.runtimeObligations) if (object(row)) rows.push({ stageId, row })
  }
  return rows
}

function sharedLogicTestFiles(plan, map, maxRank) {
  const additions = Array.isArray(map?.additions) ? map.additions : []
  const files = new Set()
  for (const { row } of dueRowsAtOrBefore(plan, maxRank)) {
    const addition = text(row.entry) ? additionByEntry(additions, row.entry) : undefined
    if (addition && text(addition.targetTestPath)) files.add(addition.targetTestPath)
  }
  return files
}

function validateRuntimeObligations({ root, plan, stage, targetStageRank, map, issue }) {
  const stages = object(plan?.stages) ? plan.stages : {}
  const stageEntry = object(stages[stage]) ? stages[stage] : undefined
  if (!object(stageEntry)) return
  const required = targetStageRank >= stageRank(RUNTIME_OBLIGATION_STAGE)
  if (stageEntry.runtimeObligations === undefined) {
    if (required) issue('stage ' + stage + ' must declare non-empty runtimeObligations')
    return
  }
  if (!Array.isArray(stageEntry.runtimeObligations) || stageEntry.runtimeObligations.length === 0) {
    issue('stage ' + stage + ' runtimeObligations must be a non-empty array')
    return
  }
  const sharedFiles = sharedLogicTestFiles(plan, map, targetStageRank)
  const ids = new Set()
  const runtimeTests = new Set()
  for (const row of stageEntry.runtimeObligations) {
    if (!object(row)) { issue('stage ' + stage + ' runtimeObligation must be an object'); continue }
    const label = 'stage ' + stage + ' runtimeObligation ' + (text(row.id) ? row.id : '<runtime>')
    for (const key of Object.keys(row)) if (!RUNTIME_FIELDS.includes(key)) issue(label + ' has unknown field ' + key)
    for (const field of RUNTIME_FIELDS) if (!Object.hasOwn(row, field)) issue(label + ' missing field ' + field)
    if (!text(row.id)) issue(label + ' requires id')
    else if (ids.has(row.id)) issue(label + ' duplicate id')
    else ids.add(row.id)
    if (!text(row.area)) issue(label + ' requires area')
    if (!text(row.description)) issue(label + ' requires description')
    let source
    if (!text(row.testFile)) issue(label + ' requires testFile')
    else {
      const path = row.testFile
      if (isAbsolute(path) || path.split('/').includes('..')) issue(label + ' testFile must be repository-relative: ' + path)
      else if (!existsSync(join(root, path))) issue(label + ' testFile missing: ' + path)
      else {
        try { source = readFileSync(join(root, path), 'utf8') } catch (error) { issue(label + ' testFile unreadable: ' + path + ' (' + error.message + ')') }
      }
      if (sharedFiles.has(path)) issue(label + ' testFile is a shared-logic due-assertion test file: ' + path)
    }
    if (!Array.isArray(row.testNames) || row.testNames.length === 0 || row.testNames.some(name => !text(name)) || !uniqueValues(row.testNames)) {
      issue(label + ' testNames must be a non-empty unique string array')
    } else {
      for (const testName of row.testNames) {
        if (source !== undefined && !containsStringLiteral(source, testName)) issue(label + ' testName is absent from runtime test source: ' + testName)
        if (text(row.testFile)) {
          const key = row.testFile + '\0' + testName
          if (runtimeTests.has(key)) issue(label + ' duplicates runtime test association: ' + testName)
          runtimeTests.add(key)
        }
      }
    }
    if (!Array.isArray(row.requires) || row.requires.length === 0 || row.requires.some(value => !RUNTIME_REQUIRES.includes(value)) || !uniqueValues(row.requires)) {
      issue(label + ' requires must be a non-empty unique array from: ' + RUNTIME_REQUIRES.join(', '))
    }
  }
  const nativeRules = stage === 'S6-2'
    ? {
        minimums: { linux: 17, darwin: 16, win32: 10 },
        nativeFile: /^tests\/(integration|e2e)\/[a-z-]+\.(spec|e2e)\.ts$/u,
      }
    : stage === 'S6-3'
      ? {
          minimums: { linux: 4, darwin: 3, win32: 3 },
          nativeFile: /^tests\/integration\/execution-platform\.integration\.spec\.ts$/u,
        }
      : stage === 'S6-5'
        ? {
            minimums: { linux: 4, darwin: 4, win32: 4 },
            nativeFile: /^tests\/integration\/[a-z0-9-]+\.integration\.spec\.ts$/u,
          }
        : stage === 'S6-6'
          ? {
              minimums: { linux: 1, darwin: 1, win32: 1 },
              nativeFile: /^tests\/integration\/[a-z0-9-]+\.integration\.spec\.ts$/u,
            }
          : undefined
  if (nativeRules !== undefined) {
    const rows = stageEntry.nativeObservations
    if (!Array.isArray(rows)) return issue(stage + ' native observations must be an array')
    const { minimums, nativeFile } = nativeRules
    for (const [platform, minimum] of Object.entries(minimums)) {
      const applicable = rows.filter(row => Array.isArray(row?.platforms) && row.platforms.includes(platform))
      const titles = new Set(applicable.map(row => row.title))
      if (titles.size !== applicable.length) issue('duplicate native observation for ' + platform)
      if (titles.size < minimum) issue('incomplete ' + stage + ' native observations for ' + platform)
    }
    const cases = new Map(caseEntries(root).map(item => [item.id, item]))
    for (const row of rows) {
      const ref = row?.relatedAssertion
      const item = cases.get(ref?.caseId)
      const assertion = item?.verification?.assertions?.[ref?.ordinal - 1]
      if (!assertion || digest(JSON.stringify(assertion)) !== ref.sha256 ||
        !row.platforms?.every?.(platform => item.applicability.platforms.includes(platform))) {
        issue('invalid frozen assertion for native observation ' + row?.title)
      }
      if (!object(row) || !ids.has(row.obligation) || !Array.isArray(row.platforms) || !row.platforms.length ||
        !row.platforms.every(platform => ['linux', 'darwin', 'win32'].includes(platform)) ||
        !text(row.title) || !nativeFile.test(row.testFile) ||
        !existsSync(join(root, row.testFile)) || !readFileSync(join(root, row.testFile), 'utf8').includes(row.title)) {
        issue('unbound ' + stage + ' native observation ' + row?.title)
      }
    }
  }
}

function validateEvidenceRequirements({ plan, stage, targetStageRank, issue }) {
  const stages = object(plan?.stages) ? plan.stages : {}
  const stageEntry = object(stages[stage]) ? stages[stage] : undefined
  if (!object(stageEntry)) return
  const required = targetStageRank >= stageRank(RUNTIME_OBLIGATION_STAGE)
  const announced = stageEntry.evidenceRequirements
  if (announced === undefined) {
    if (required) issue('stage ' + stage + ' must declare evidenceRequirements')
    return
  }
  if (!object(announced)) { issue('stage ' + stage + ' evidenceRequirements must be an object'); return }
  for (const key of Object.keys(announced)) if (!EVIDENCE_REQUIREMENT_FIELDS.includes(key)) issue('stage ' + stage + ' evidenceRequirements has unknown field ' + key)
  for (const field of EVIDENCE_REQUIREMENT_FIELDS) if (!Object.hasOwn(announced, field)) issue('stage ' + stage + ' evidenceRequirements missing field ' + field)
  const classes = announced.verificationClasses
  if (!uniqueTexts(classes) || classes.some(value => !VERIFICATION_CLASSES.includes(value))) issue('stage ' + stage + ' evidenceRequirements.verificationClasses must be unique values from: ' + VERIFICATION_CLASSES.join(', '))
  else {
    if (!classes.includes('shared-logic')) issue('stage ' + stage + ' evidenceRequirements must declare shared-logic responsibility')
    if (!classes.some(value => value !== 'shared-logic')) issue('stage ' + stage + ' evidenceRequirements must declare runtime verification classes')
    if (stage === 'S6-2' && !classes.includes('authority-runtime')) issue('stage S6-2 evidenceRequirements must include authority-runtime')
    if (stage === 'S6-4' && !classes.includes('host-runtime')) issue('stage S6-4 evidenceRequirements must include host-runtime')
    if (stage === 'S6-5' && !classes.includes('host-runtime')) issue('stage S6-5 evidenceRequirements must include host-runtime')
    if (stage === 'S6-5' && !classes.includes('execution-runtime')) issue('stage S6-5 evidenceRequirements must include execution-runtime')
  }
  const requires = announced.requires
  if (!uniqueTexts(requires) || requires.some(value => !RUNTIME_REQUIRES.includes(value))) issue('stage ' + stage + ' evidenceRequirements.requires must be unique values from: ' + RUNTIME_REQUIRES.join(', '))
  else {
    const obligations = Array.isArray(stageEntry.runtimeObligations) ? stageEntry.runtimeObligations : []
    const used = new Set(obligations.flatMap(row => object(row) && Array.isArray(row.requires) ? row.requires : []))
    for (const value of used) if (!requires.includes(value)) issue('stage ' + stage + ' evidenceRequirements.requires must include runtime obligation requirement ' + value)
    for (const value of requires) if (!used.has(value)) issue('stage ' + stage + ' evidenceRequirements.requires has no runtime obligation for ' + value)
  }
  const requiredEvidence = announced.requiredEvidence
  if (!uniqueTexts(requiredEvidence) || requiredEvidence.some(value => !EVIDENCE_CATEGORIES.includes(value))) issue('stage ' + stage + ' evidenceRequirements.requiredEvidence must be unique values from: ' + EVIDENCE_CATEGORIES.join(', '))
  else for (const base of BASE_EVIDENCE) if (!requiredEvidence.includes(base)) issue('stage ' + stage + ' evidenceRequirements.requiredEvidence missing ' + base)
  if (announced.outputStatus !== 'NOT_RUN') issue('stage ' + stage + ' evidenceRequirements.outputStatus must be NOT_RUN')
  if (announced.certification !== false) issue('stage ' + stage + ' evidenceRequirements.certification must be false')
}

function validateDueAssertions({ root, plan, targetStage, targetStageRank, map, issue }) {
  const stages = object(plan?.stages) ? plan.stages : {}
  let cases
  try { cases = caseEntries(root) } catch (err) { issue('cannot load acceptance cases for due assertions: ' + err.message); return }
  const caseById = new Map(cases.map(item => [item.id, item]))
  const additions = Array.isArray(map?.additions) ? map.additions : []
  const dueRows = []
  const seenAssociations = new Set()
  for (const [stageId, stageEntry] of Object.entries(stages)) {
    const rank = stageRank(stageId)
    if (rank === -1 || rank > targetStageRank) continue
    if (!object(stageEntry)) continue
    if (stageId === 'S6-1' && stageEntry.dueAssertions === undefined) {
      issue('stage S6-1 must declare non-empty dueAssertions')
      continue
    }
    if (stageEntry.dueAssertions === undefined) {
      if (stageId === 'S6-1' || (stageId === targetStage && stageRank(stageId) >= stageRank('S6-1'))) issue('stage ' + stageId + ' must declare non-empty dueAssertions')
      continue
    }
    if (!Array.isArray(stageEntry.dueAssertions) || stageEntry.dueAssertions.length === 0) {
      issue('stage ' + stageId + ' dueAssertions must be a non-empty array')
      continue
    }
    for (const row of stageEntry.dueAssertions) {
      const label = 'stage ' + stageId + ' dueAssertion'
      if (!object(row)) { issue(label + ' must be an object'); continue }
      const keys = Object.keys(row)
      for (const key of keys) if (!DUE_FIELDS.includes(key)) issue(label + ' has unknown field ' + key)
      for (const field of DUE_FIELDS) if (!Object.hasOwn(row, field)) issue(label + ' missing field ' + field)
      if (!text(row.caseId)) issue(label + ' requires caseId')
      else if (!caseById.has(row.caseId)) issue(label + ' references unknown caseId ' + row.caseId)
      if (!Number.isInteger(row.ordinal) || row.ordinal <= 0) issue(label + ' ordinal must be a positive integer')
      if (!text(row.entry)) issue(label + ' requires entry')
      if (!text(row.testName)) issue(label + ' requires testName')
      if (!DIGEST.test(row.assertionSha256 ?? '')) issue(label + ' assertionSha256 must be lowercase sha256')
      if (row.scope !== 'shared-logic') issue(label + ' scope must be shared-logic')
      const item = text(row.caseId) ? caseById.get(row.caseId) : undefined
      let assertion
      if (item && Number.isInteger(row.ordinal) && row.ordinal > 0) {
        const assertions = item.verification?.assertions ?? []
        if (row.ordinal > assertions.length) issue(label + ' ordinal is out of range for ' + row.caseId)
        else assertion = assertions[row.ordinal - 1]
      }
      if (assertion && DIGEST.test(row.assertionSha256 ?? '') && digest(JSON.stringify(assertion)) !== row.assertionSha256) {
        issue(label + ' assertionSha256 does not match case assertion')
      }
      if (text(row.entry) && text(row.testName)) {
        const associationKey = row.entry + '\0' + row.testName
        if (seenAssociations.has(associationKey)) issue(label + ' duplicates entry/testName association ' + row.entry + ' ' + row.testName)
        seenAssociations.add(associationKey)
      }
      if (text(row.entry)) {
        const addition = additions.find(candidate => object(candidate) && candidate.targetEntry === row.entry)
        if (!addition) issue(label + ' entry is not a declared addition: ' + row.entry)
        else {
          const additionDue = normalizeDueStage(addition.dueStage)
          if (additionDue === undefined || stageRank(additionDue) > targetStageRank) issue(label + ' addition dueStage must be at or before ' + targetStage)
          if (addition.status !== 'migrated') issue(label + ' addition ' + row.entry + ' must have status migrated')
          if (!Array.isArray(addition.caseIds) || !addition.caseIds.includes(row.caseId)) issue(label + ' caseId ' + row.caseId + ' is not declared by addition ' + row.entry)
          if (!Array.isArray(addition.targetTestNames) || !addition.targetTestNames.includes(row.testName)) issue(label + ' testName ' + row.testName + ' is not declared by addition ' + row.entry)
          if (!text(addition.targetTestPath)) issue(label + ' addition ' + row.entry + ' requires targetTestPath')
          else {
            try {
              const source = readTargetSource(root, addition, addition.targetTestPath)
              if (text(row.testName) && !containsStringLiteral(source, row.testName)) issue(label + ' testName is absent from addition target test source: ' + row.testName)
            } catch (err) {
              issue(label + ' addition target test path is unavailable: ' + err.message)
            }
          }
        }
      }
      dueRows.push(row)
    }
  }
  const runtimeRows = runtimeRowsAtOrBefore(plan, targetStageRank).map(({ row }) => row)
  for (const addition of additions) {
    if (!object(addition) || addition.status !== 'migrated') continue
    if (!text(addition.targetEntry)) continue
    const due = normalizeDueStage(addition.dueStage)
    if (due === undefined || stageRank(due) > targetStageRank) continue
    if (!Array.isArray(addition.targetTestNames) || addition.targetTestNames.length === 0) {
      issue(addition.targetEntry + ': migrated addition due at/before ' + targetStage + ' requires targetTestNames')
      continue
    }
    for (const name of addition.targetTestNames) {
      if (!text(name)) { issue(addition.targetEntry + ': invalid targetTestName'); continue }
      const dueCovered = dueRows.some(row => object(row) && row.entry === addition.targetEntry && row.testName === name)
      const runtimeCovered = text(addition.targetTestPath) && runtimeRows.some(row => row.testFile === addition.targetTestPath && Array.isArray(row.testNames) && row.testNames.includes(name))
      if (!dueCovered && !runtimeCovered) issue(addition.targetEntry + ': missing due assertion or runtime obligation coverage for test ' + name)
    }
  }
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
    // The terminal stage stays current for explicit reruns after acceptance.
    if (id === current && id === STAGE_ORDER.at(-1)) {
      for (const prior of STAGE_ORDER.slice(0, -1)) {
        if (!Object.hasOwn(accepted, prior)) issue('terminal acceptance requires accepted prerequisite ' + prior)
      }
      for (const rows of [map?.mappings, map?.additions]) {
        if (!Array.isArray(rows)) continue
        for (const row of rows) {
          if (row?.dueStage === id && (row.status !== 'migrated' || row.migrationCommit !== commit)) {
            issue('terminal migration must be pinned to accepted stage ' + id)
          }
        }
      }
    } else if (stageRank(current) !== -1 && stageRank(id) !== -1 && stageRank(id) >= stageRank(current)) issue('stage plan accepted stage ' + id + ' must precede current stage ' + current)
  }
  const latestAccepted = latestAcceptedStage(plan)
  const targetStage = stageExitTarget(plan, stage)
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
      if (due === undefined) {
        issue((row.caseId ?? '<case>') + ':' + (row.sourcePath ?? '<source>') + ': pending mapping requires a valid dueStage')
        continue
      }
      if (stageRank(due) <= targetStageRank) issue((row.caseId ?? '<case>') + ':' + (row.sourcePath ?? '<source>') + ': pending mapping due at ' + row.dueStage + ' blocks stage exit ' + targetStage)
    }
  }
  if (Array.isArray(map?.additions)) {
    for (const addition of map.additions) {
      if (!object(addition) || addition.status !== 'pending') continue
      const due = normalizeDueStage(addition.dueStage)
      if (due === undefined) {
        issue((Array.isArray(addition.caseIds) && text(addition.caseIds[0]) ? addition.caseIds[0] : '<addition>') + ':' + (addition.targetEntry ?? '<addition>') + ': pending addition requires a valid dueStage')
        continue
      }
      if (stageRank(due) <= targetStageRank) {
        const caseLabel = Array.isArray(addition.caseIds) && text(addition.caseIds[0]) ? addition.caseIds[0] : '<addition>'
        issue(caseLabel + ':' + (addition.targetEntry ?? '<addition>') + ': pending addition due at ' + addition.dueStage + ' blocks stage exit ' + targetStage)
      }
    }
  }
  const requiredStages = targetStage === STAGE_ORDER.at(-1) && latestAccepted === targetStage
    ? STAGE_ORDER.slice(1)
    : [targetStage]
  for (const requiredStage of requiredStages) {
    const requiredPlan = stages?.[requiredStage]
    const declaredStageGate = stageRank(requiredStage) >= stageRank(RUNTIME_OBLIGATION_STAGE)
    if (declaredStageGate && (!object(requiredPlan) || requiredPlan.requiredEntries === undefined)) issue('stage ' + requiredStage + ' must declare non-empty requiredEntries')
    if (object(requiredPlan) && requiredPlan.requiredEntries !== undefined) {
      if (!Array.isArray(requiredPlan.requiredEntries) || (declaredStageGate && requiredPlan.requiredEntries.length === 0)) issue('stage ' + requiredStage + ' requiredEntries must be a ' + (declaredStageGate ? 'non-empty ' : '') + 'array of [entry, test] pairs')
      else for (const pair of requiredPlan.requiredEntries) {
        if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0]) || !text(pair[1])) {
          issue('stage ' + requiredStage + ' requiredEntries must be [entry, test] pairs')
          continue
        }
        if (!existsSync(join(root, pair[0]))) issue('stage ' + requiredStage + ' required entry missing: ' + pair[0])
        if (!existsSync(join(root, pair[1]))) issue('stage ' + requiredStage + ' required test missing: ' + pair[1])
      }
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
  validateDueAssertions({ root, plan, targetStage, targetStageRank, map, issue })
  for (const id of requiredStages) {
    validateRuntimeObligations({ root, plan, stage: id, targetStageRank: stageRank(id), map, issue })
  }
  if (targetStage === STAGE_ORDER.at(-1)) validateCurrentTitles({ root, plan, map, targetStageRank, issue })
  validateEvidenceRequirements({ plan, stage: targetStage, targetStageRank, issue })
  return { errors, stage: targetStage, current: text(current) ? current : null, latestAccepted: latestAccepted ?? null }
}

export function writeInitialMigration(root = process.cwd()) {
  const file = join(root, 'scripts/acceptance/entry-migration.json')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(generateInitialMigration(root), null, 2) + '\n')
  return file
}

function parseReport(value) {
  let report = value
  if (typeof report === 'string') report = JSON.parse(report)
  if (object(report) && !Array.isArray(report.testResults) && !Array.isArray(report.results)) {
    if (Object.hasOwn(report, 'report')) return parseReport(report.report)
    if (typeof report.stdout === 'string') {
      const stdout = report.stdout
      const start = stdout.indexOf('{')
      const end = stdout.lastIndexOf('}')
      if (start !== -1 && end > start) report = JSON.parse(stdout.slice(start, end + 1))
    }
  }
  return report
}

function reportFiles(report) {
  if (!object(report)) return []
  if (Array.isArray(report.testResults)) return report.testResults
  if (Array.isArray(report.results)) return report.results
  return []
}

function assertionResultsAt(report, root, targetPath) {
  const expected = resolve(root, targetPath)
  const results = []
  for (const file of reportFiles(report)) {
    if (!object(file) || !text(file.name)) continue
    if (resolve(root, file.name) !== expected) continue
    const assertions = Array.isArray(file.assertionResults) ? file.assertionResults : Array.isArray(file.tests) ? file.tests : []
    results.push(...assertions)
  }
  return results
}

function reportFailureDiagnostics(report) {
  if (!report || !Array.isArray(report.testResults)) return
  const lines = []
  for (const suite of report.testResults) {
    for (const test of suite.assertionResults ?? []) {
      if (test.status !== 'failed') continue
      const message = Array.isArray(test.failureMessages) ? test.failureMessages.join('\n') : ''
      const first = String(message).split('\n').find(line => line.trim() !== '') ?? 'failed'
      lines.push(`${suite.name ?? '?'} :: ${test.fullName ?? test.title ?? '?'}: ${first.slice(0, 800)}`)
    }
  }
  if (lines.length > 0) console.error('[stage-report] failed tests:\n' + lines.slice(0, 24).join('\n'))
}

function runVitestReport(root, files, label = 'stage contract', testNamePattern) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-stage-report-'))
  const output = join(directory, 'report.json')
  try {
    const args = ['node_modules/vitest/vitest.mjs', 'run', ...files, '--reporter=json', '--outputFile=' + output]
    if (testNamePattern) args.push('--testNamePattern=' + testNamePattern)
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    if (result.error) throw new Error(label + ' execution failed: ' + result.error.message)
    if (result.signal) throw new Error(label + ' terminated by ' + result.signal)
    if (existsSync(output)) {
      const report = JSON.parse(readFileSync(output, 'utf8'))
      if (result.status !== 0) reportFailureDiagnostics(report)
      return { report, status: result.status }
    }
    const stdout = result.stdout ?? ''
    const start = stdout.indexOf('{')
    const end = stdout.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try { return { report: JSON.parse(stdout.slice(start, end + 1)), status: result.status } } catch { /* fall through */ }
    }
    throw new Error(label + ' execution failed: ' + (result.stderr || result.stdout || ('exit ' + result.status)))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function loadStagePlan(root, options) {
  if (options.stagePlan !== undefined) return { plan: options.stagePlan }
  try { return { plan: JSON.parse(readFileSync(join(root, 'scripts/acceptance/stage-6.json'), 'utf8'))?.stagePlan } } catch (err) { return { error: 'stage plan unavailable: ' + err.message } }
}

function loadStageMigration(root, options) {
  if (options.migration !== undefined) return { migration: options.migration }
  try { return { migration: JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8')) } } catch (err) { return { error: 'entry migration unavailable: ' + err.message } }
}

function resolveExecutionStage(plan, explicitStage) {
  const target = stageExitTarget(plan, explicitStage)
  if (!text(target) || stageRank(target) === -1) return { error: 'stage gate requires a stage in order' }
  if (text(plan?.current) && stageRank(plan.current) !== -1 && stageRank(target) > stageRank(plan.current)) return { error: 'stage ' + target + ' cannot exceed current stage ' + plan.current }
  return { stage: target }
}

function executeReport({ root, files, kind, stage, options, label, testNamePattern }) {
  if (options.report !== undefined) return { report: parseReport(options.report), status: 0 }
  if (typeof options.runTests === 'function') {
    const result = options.runTests({ root, files, kind, stage, testNamePattern })
    if (result && typeof result.then === 'function') throw new Error('runTests must return a report synchronously')
    return { report: parseReport(result), status: 0 }
  }
  return runVitestReport(root, files, label, testNamePattern)
}

/** Execute one stage's shared-logic due assertions and report counts without writing evidence. */
export function executeDueAssertions(root = process.cwd(), options = {}) {
  const result = { stage: null, total: 0, passed: 0, failed: 0, executed: false, files: [], errors: [] }
  const errors = result.errors
  const loadedPlan = loadStagePlan(root, options)
  if (loadedPlan.error) { errors.push(loadedPlan.error); return result }
  const stagePlan = loadedPlan.plan
  const resolved = resolveExecutionStage(stagePlan, options.stage)
  if (resolved.error) { errors.push(resolved.error); return result }
  const stage = result.stage = resolved.stage
  const loadedMigration = loadStageMigration(root, options)
  if (loadedMigration.error) { errors.push(loadedMigration.error); return result }
  const migration = loadedMigration.migration
  let cases
  try { cases = caseEntries(root) } catch (err) { errors.push('acceptance cases unavailable: ' + err.message); return result }
  const due = stagePlan?.stages?.[stage]?.dueAssertions
  if (!Array.isArray(due) || due.length === 0) { errors.push('missing ' + stage + ' due assertions'); return result }
  result.total = due.length
  const additions = Array.isArray(migration?.additions) ? migration.additions : []
  const caseById = new Map(cases.map(item => [item.id, item]))
  const expected = []
  const seenAssociations = new Set()
  for (const row of due) {
    if (!object(row)) { errors.push('malformed due assertion row'); continue }
    const keys = Object.keys(row)
    for (const key of keys) if (!DUE_FIELDS.includes(key)) errors.push('unknown due assertion field: ' + key)
    for (const field of DUE_FIELDS) if (!Object.hasOwn(row, field)) errors.push('missing due assertion field: ' + field)
    const label = (text(row.caseId) ? row.caseId : '<case>') + ' ' + (text(row.testName) ? row.testName : '<test>')
    if (!text(row.caseId)) errors.push('missing due assertion caseId: ' + label)
    const item = text(row.caseId) ? caseById.get(row.caseId) : undefined
    if (text(row.caseId) && !item) errors.push('missing due assertion case: ' + label)
    if (!Number.isInteger(row.ordinal) || row.ordinal <= 0) errors.push('invalid due assertion ordinal: ' + label)
    const assertions = item?.verification?.assertions ?? []
    const assertion = item && Number.isInteger(row.ordinal) && row.ordinal > 0 ? assertions[row.ordinal - 1] : undefined
    if (item && Number.isInteger(row.ordinal) && row.ordinal > 0 && !assertion) errors.push('missing due assertion ordinal: ' + label)
    if (!DIGEST.test(row.assertionSha256 ?? '')) errors.push('invalid due assertion sha256: ' + label)
    else if (assertion && digest(JSON.stringify(assertion)) !== row.assertionSha256) errors.push('due assertion sha256 mismatch: ' + label)
    if (row.scope !== 'shared-logic') errors.push('due assertion scope must be shared-logic: ' + label)
    if (!text(row.entry)) errors.push('missing due assertion entry: ' + label)
    if (!text(row.testName)) errors.push('missing due assertion testName: ' + label)
    if (text(row.entry) && text(row.testName)) {
      const key = row.entry + '\0' + row.testName
      if (seenAssociations.has(key)) errors.push('duplicate due assertion entry/testName: ' + label)
      seenAssociations.add(key)
    }
    const addition = text(row.entry) ? additionByEntry(additions, row.entry) : undefined
    if (text(row.entry) && !addition) errors.push('unknown due assertion addition/entry: ' + row.entry)
    if (addition) {
      const additionDue = normalizeDueStage(addition.dueStage)
      if (additionDue === undefined || stageRank(additionDue) > stageRank(stage)) errors.push('due assertion addition is not due at or before ' + stage + ': ' + row.entry)
      if (addition.status !== 'migrated') errors.push('due assertion addition is not migrated: ' + row.entry)
      if (!Array.isArray(addition.caseIds) || !addition.caseIds.includes(row.caseId)) errors.push('due assertion caseId mismatch: ' + label)
      if (!Array.isArray(addition.targetTestNames) || !addition.targetTestNames.includes(row.testName)) errors.push('due assertion testName mismatch: ' + label)
      if (!text(addition.targetTestPath)) errors.push('missing due assertion test path: ' + row.entry)
      else expected.push({ row, addition })
    }
  }
  const coverageDueRows = dueRowsAtOrBefore(stagePlan, stageRank(stage)).map(({ row }) => row)
  const coverageRuntimeRows = runtimeRowsAtOrBefore(stagePlan, stageRank(stage)).map(({ row }) => row)
  for (const addition of additions) {
    if (!object(addition) || addition.status !== 'migrated') continue
    const additionDue = normalizeDueStage(addition.dueStage)
    if (additionDue === undefined || stageRank(additionDue) > stageRank(stage)) continue
    if (!Array.isArray(addition.targetTestNames) || addition.targetTestNames.length === 0) {
      errors.push('missing due test: ' + addition.targetEntry)
      continue
    }
    for (const name of addition.targetTestNames) {
      const dueCovered = coverageDueRows.some(row => row.entry === addition.targetEntry && row.testName === name)
      const runtimeCovered = text(addition.targetTestPath) && coverageRuntimeRows.some(row => row.testFile === addition.targetTestPath && Array.isArray(row.testNames) && row.testNames.includes(name))
      if (!dueCovered && !runtimeCovered) errors.push('missing due assertion or runtime obligation coverage: ' + addition.targetEntry + ' ' + name)
    }
  }
  if (errors.length > 0) { result.failed = result.total; return result }
  const files = [...new Set(expected.map(({ addition }) => addition.targetTestPath))]
  result.files = files
  let executionStatus = 0
  let report
  try {
    const output = executeReport({ root, files, kind: 'shared-logic', stage, options, label: 'stage ' + stage + ' contract' })
    report = output.report
    executionStatus = output.status
  } catch (err) {
    errors.push('stage ' + stage + ' contract execution failed: ' + err.message)
    result.failed = result.total
    return result
  }
  if (executionStatus !== 0 && executionStatus !== null && executionStatus !== undefined) errors.push('stage ' + stage + ' contract execution failed with exit ' + executionStatus)
  result.executed = true
  for (const { row, addition } of expected) {
    const assertionResults = assertionResultsAt(report, root, addition.targetTestPath)
    const matches = assertionResults.filter(item => object(item) && (item.title ?? item.name) === row.testName)
    const label = row.caseId + ' ' + row.testName
    if (matches.length === 0) { errors.push('missing due test result: ' + label); result.failed += 1 }
    else if (matches.length > 1) { errors.push('duplicate due test result: ' + label); result.failed += 1 }
    else if (matches[0].status !== 'passed') { errors.push('due test did not pass: ' + label + ' (' + String(matches[0].status) + ')'); result.failed += 1 }
    else result.passed += 1
  }
  if (executionStatus !== 0 && executionStatus !== null && executionStatus !== undefined) result.failed = Math.max(result.failed, 1)
  return result
}

/** Execute only the selected stage's shared contracts; never registers platform evidence. */
export function checkDueContracts(root = process.cwd(), options = {}) {
  return executeDueAssertions(root, options).errors
}

/** Execute one stage's real runtime obligations independently of shared-logic due assertions. */
export function executeRuntimeObligations(root = process.cwd(), options = {}) {
  const result = { stage: null, total: 0, passed: 0, failed: 0, tests: 0, passedTests: 0, failedTests: 0, executed: false, files: [], obligations: [], errors: [] }
  const errors = result.errors
  const loadedPlan = loadStagePlan(root, options)
  if (loadedPlan.error) { errors.push(loadedPlan.error); return result }
  const stagePlan = loadedPlan.plan
  const resolved = resolveExecutionStage(stagePlan, options.stage)
  if (resolved.error) { errors.push(resolved.error); return result }
  const stage = result.stage = resolved.stage
  const loadedMigration = loadStageMigration(root, options)
  if (loadedMigration.error) { errors.push(loadedMigration.error); return result }
  const migration = loadedMigration.migration
  const stageEntry = object(stagePlan?.stages?.[stage]) ? stagePlan.stages[stage] : undefined
  const raw = stageEntry?.runtimeObligations
  const required = stageRank(stage) >= stageRank(RUNTIME_OBLIGATION_STAGE)
  if (raw === undefined) {
    if (required) errors.push('stage ' + stage + ' must declare non-empty runtimeObligations')
    return result
  }
  if (!Array.isArray(raw) || raw.length === 0) { errors.push('stage ' + stage + ' runtimeObligations must be a non-empty array'); return result }
  result.total = raw.length
  validateRuntimeObligations({ root, plan: stagePlan, stage, targetStageRank: stageRank(stage), map: migration, issue: message => errors.push(message) })
  result.obligations = raw.filter(row => object(row)).map(row => ({
    id: text(row.id) ? row.id : null,
    area: text(row.area) ? row.area : null,
    description: text(row.description) ? row.description : null,
    testFile: text(row.testFile) ? row.testFile : null,
    testNames: Array.isArray(row.testNames) ? [...row.testNames] : [],
    requires: Array.isArray(row.requires) ? [...row.requires] : [],
    status: 'NOT_RUN',
    results: [],
  }))
  const expected = []
  for (const row of raw) {
    if (!object(row) || !text(row.testFile) || !Array.isArray(row.testNames)) continue
    for (const testName of row.testNames) if (text(testName)) expected.push({ row, testFile: row.testFile, testName })
  }
  result.tests = expected.length
  if (errors.length > 0) {
    result.failed = result.total
    result.failedTests = result.tests
    for (const entry of result.obligations) entry.status = 'failed'
    return result
  }
  const files = [...new Set(expected.map(item => item.testFile))]
  result.files = files
  let executionStatus = 0
  let report
  try {
    // Vitest prefixes nested titles with space-separated suite names. This filter
    // only narrows execution. Evidence still requires one exact file/title below.
    const testNamePattern = stage === 'S6-4'
      ? '(?:^| )(?:' + expected.map(({ testName }) => testName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|') + ')$'
      : undefined
    const output = executeReport({ root, files, kind: 'runtime-obligation', stage, options, testNamePattern, label: 'stage ' + stage + ' runtime obligation' })
    report = output.report
    executionStatus = output.status
  } catch (err) {
    errors.push('stage ' + stage + ' runtime obligation execution failed: ' + err.message)
    result.failed = result.total
    result.failedTests = result.tests
    for (const entry of result.obligations) entry.status = 'failed'
    return result
  }
  if (executionStatus !== 0 && executionStatus !== null && executionStatus !== undefined) errors.push('stage ' + stage + ' runtime obligation execution failed with exit ' + executionStatus)
  result.executed = true
  for (const item of expected) {
    const assertionResults = assertionResultsAt(report, root, item.testFile)
    const matches = assertionResults.filter(entry => object(entry) && (entry.title ?? entry.name) === item.testName)
    const label = (text(item.row.id) ? item.row.id : '<runtime>') + ' ' + item.testName
    let status = 'passed'
    if (matches.length === 0) { errors.push('missing runtime obligation test result: ' + label); status = 'missing' }
    else if (matches.length > 1) { errors.push('duplicate runtime obligation test result: ' + label); status = 'duplicate' }
    else if (matches[0].status !== 'passed') { errors.push('runtime obligation test did not pass: ' + label + ' (' + String(matches[0].status) + ')'); status = String(matches[0].status) }
    const entry = result.obligations.find(candidate => candidate.id === item.row.id)
    if (entry) entry.results.push({ testName: item.testName, status })
    if (status === 'passed') result.passedTests += 1
    else result.failedTests += 1
  }
  for (const entry of result.obligations) {
    const passed = entry.testNames.length > 0 && entry.results.length === entry.testNames.length && entry.results.every(item => item.status === 'passed')
    entry.status = passed ? 'passed' : 'failed'
    if (passed) result.passed += 1
    else result.failed += 1
  }
  if (executionStatus !== 0 && executionStatus !== null && executionStatus !== undefined) result.failed = Math.max(result.failed, 1)
  return result
}

/** Check one stage's runtime obligations without registering evidence. */
export function checkRuntimeObligations(root = process.cwd(), options = {}) {
  return executeRuntimeObligations(root, options).errors
}

/**
 * Validate one explicit S6-5 candidate stage-exit report produced on a native
 * CI runner. This is a structural/report gate: it never certifies product
 * behavior and never writes acceptance evidence.
 *
 * @param report - parsed output of `check-stage-exit.mjs --stage S6-5 --json`.
 * @param options - `{ platform, stage }`; defaults to current platform/S6-5.
 * @returns structured errors and the normalized summary.
 */
export function validateStageExitReport(report, options = {}) {
  const errors = []
  const issue = message => { if (!errors.includes(message)) errors.push(message) }
  const stage = options.stage ?? 'S6-5'
  const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux')
  if (!object(report)) return { errors: ['stage exit report must be an object'], summary: null }
  if (report.gate !== 'acceptance:stage-exit') issue('stage exit report has an unexpected gate')
  if (report.mode !== 'explicit-stage-exit') issue('stage exit report must be an explicit candidate exit')
  if (stage === 'S6-5') {
    if (report.stage !== 'S6-5') issue('stage exit report must target S6-5')
    if (report.current !== 'S6-5') issue('stage exit report must be produced while current stage is S6-5')
  }
  if (report.status !== 'PASS') issue('stage exit report must be PASS')
  if (report.certification !== false) issue('stage exit report must keep certification false')
  if (!Array.isArray(report.errors) || report.errors.length > 0) issue('stage exit report carries errors')

  const migration = report.migration
  if (!object(migration) || typeof migration.historicalCommit !== 'string' || migration.mappings !== 1218
    || typeof migration.additions !== 'number' || migration.additions < 20 || migration.cases !== 287) {
    issue('stage exit report migration summary must preserve 1,218 mappings, existing additions and 287 cases')
  }
  const due = report.due
  if (!object(due) || due.stage !== 'S6-5') issue('stage exit report must summarize S6-5 due work')
  else {
    if (due.mappings?.total !== 175 || due.mappings?.resolved !== 175 || due.mappings?.pending !== 0) {
      issue('stage exit report must resolve all 175 S6-5 due mappings with zero pending')
    }
    if (!(due.additions?.total >= 6) || due.additions?.resolved !== due.additions?.total || due.additions?.pending !== 0) {
      issue('stage exit report must resolve every S6-5 addition with zero pending')
    }
  }
  const shared = report.sharedLogic
  if (!object(shared) || shared.executed !== true || !(shared.assertions >= 50) || shared.passed !== shared.assertions || shared.failed !== 0) {
    issue('stage exit report shared-logic execution must pass every registered S6-5 assertion')
  }
  const runtime = report.runtimeObligations
  if (!object(runtime) || runtime.executed !== true || !(runtime.obligations >= 6)
    || runtime.passed !== runtime.obligations || runtime.failed !== 0
    || !(runtime.tests >= 20) || runtime.passedTests !== runtime.tests || runtime.failedTests !== 0) {
    issue('stage exit report runtime obligations must pass every registered S6-5 test')
  }
  const downstream = report.downstreamPending
  if (!object(downstream) || downstream.status !== 'NOT_RUN' || downstream.mappings !== 41
    || downstream.additions !== 0 || JSON.stringify(downstream.dueStages) !== JSON.stringify({ 'S6-6': 41 })) {
    issue('stage exit report must retain 41 S6-6 pending mappings as NOT_RUN')
  }
  const evidence = report.acceptanceEvidence
  if (!object(evidence) || evidence.status !== 'NOT_RUN' || evidence.certification !== false
    || evidence.runs !== 0 || evidence.accepted !== 0 || evidence.coveredCases !== 0) {
    issue('stage exit report must keep product acceptance evidence NOT_RUN with zero accepted runs')
  }
  const native = report.nativeRegistration
  const minimum = stage === 'S6-5' ? 4 : 1
  if (!object(native) || native.certification !== false || !object(native.required)
    || !['linux', 'darwin', 'win32'].every(name => typeof native.required[name] === 'number' && native.required[name] >= minimum)) {
    issue(`stage exit report must include at least ${minimum} native ${stage} observations for every platform`)
  }
  return {
    errors,
    summary: {
      stage: report.stage,
      current: report.current,
      platform,
      status: report.status,
      certification: false,
      mappings: due?.mappings ?? null,
      additions: due?.additions ?? null,
      sharedLogic: shared ?? null,
      runtimeObligations: runtime ?? null,
      downstreamPending: downstream ?? null,
      native: native?.required ?? null,
    },
  }
}
