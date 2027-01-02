#!/usr/bin/env node
/**
 * Stage 6 external execution entry for V/Z/M.
 *
 * Planning and read-only checks by default. External operations (CI dispatch,
 * live suites, human observation) are only listed here; an operator runs them
 * with explicit authorization. This entry never writes acceptance records or
 * reads descriptor values.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { REPO_ROOT } from './check-acceptance.mjs'
import { frozenAcceptanceDigest } from './lib/certification-profile.mjs'
import { stage6ProductTrace } from './lib/stage6-trace.mjs'
import { runCommand } from './lib/spawn-child.mjs'

const PROFILE = 'dsh-0.2.2-rc.5'
const PHASES = ['v', 'z', 'm']
const PACKAGE_IDS = ['U', 'K', 'E', 'T', 'I', 'G', 'F', 'J', 'L', 'W', 'S', 'H', 'P', 'Q', 'V', 'M', 'Z']

function requirePlan(ok) {
  if (!ok) throw new Error('inconsistent stage6 external')
}

function phaseBase(id, title, prerequisites, entries) {
  return {
    id, title, status: 'NOT_RUN', certification: false, prerequisites,
    entries: entries.map(entry => ({ requiresAuthorization: false, ...entry })),
  }
}

function localVSteps() {
  return [
    ['acceptance-check', ['scripts/check-acceptance.mjs']],
    ['acceptance-matrix', ['scripts/check-acceptance-matrix.mjs']],
    ['acceptance-migration', ['scripts/check-entry-migration.mjs']],
    ['acceptance-evidence', ['scripts/check-acceptance-evidence.mjs', 'check']],
    ['acceptance-test', ['--test', 'tests/check-acceptance.test.mjs', 'tests/acceptance-evidence.test.mjs',
      'tests/acceptance-matrix.test.mjs', 'tests/entry-migration.test.mjs', 'tests/stage6-trace.test.mjs']],
    ['external-tests', ['--test', 'tests/collect-stage6-external.test.mjs', 'tests/stage6-external.test.mjs']],
  ]
}

/** Project frozen inputs into executable V/Z/M entries. No status is inferred. */
export function buildExecutionPlan(root = REPO_ROOT) {
  const trace = stage6ProductTrace(root)
  const assertions = trace.assertions.filter(row => row.stage === 'stage-6')
  const profile = trace.profiles[PROFILE]
  const full = trace.profiles.full
  requirePlan(Object.keys(trace.scope.cases).length === 246 && assertions.length === 917 &&
    trace.obligations.length === 228 && trace.design.length === 6150 &&
    profile?.expectedTargets === 11 && profile?.expectedSlots === 215 &&
    full?.expectedTargets === 19 && full?.expectedSlots === 559)
  const caseAssertions = new Map()
  for (const row of assertions) caseAssertions.set(row.caseId, (caseAssertions.get(row.caseId) ?? 0) + 1)
  const external = {
    live: { cases: 0, assertions: 0, mandatory: 0, optional: 0, excluded: 0 },
    manual: { cases: 0, assertions: 0, mandatory: 0, optional: 0, excluded: 0 },
  }
  const externalCases = { live: [], manual: [] }
  for (const [caseId, item] of Object.entries(trace.scope.cases)) {
    if (!Object.hasOwn(external, item.level)) continue
    const bucket = external[item.level]
    const count = caseAssertions.get(caseId) ?? 0
    requirePlan(count > 0)
    bucket.cases++
    bucket.assertions += count
    for (const slot of item.combinations) {
      requirePlan(Object.hasOwn(bucket, slot.kind))
      bucket[slot.kind]++
    }
    externalCases[item.level].push({ caseId, level: item.level, assertions: count,
      receipts: (trace.receipts[caseId] ?? []).length })
  }
  requirePlan(JSON.stringify(external) === JSON.stringify({
    live: { cases: 12, assertions: 39, mandatory: 132, optional: 60, excluded: 0 },
    manual: { cases: 7, assertions: 23, mandatory: 52, optional: 0, excluded: 3 },
  }))

  const phases = {
    v: phaseBase('V', '集成预验与运行证据登记', [
      'dsh-0.2.2-rc.5 重构基线；Node 24.22.3 或 CI 26.13.1；pnpm 11.25.0',
      'T、E、各产品包及 P、Q 后先作集成预验',
      '正式证据等 Z 锁定提交与同次运行后按候选重采，与 M 分环境独立执行',
      '隔离安装与旧写入方持续排除由独立管理方核实；独立复核另由外部提供',
    ], [
      { id: 'v-local-gates', command: 'node scripts/stage6-external.mjs v --run-local', kind: 'local-read-only',
        note: '依次执行本地验收门禁与外部专测；不写登记、不启动外部服务' },
      { id: 'v-product-reconcile', command: 'node scripts/check-stage6-product.mjs', kind: 'local-read-only',
        note: '缺证时保留 BLOCKED 与非零退出，不将预验当作接受' },
      { id: 'v-evidence-record', command: 'node scripts/check-acceptance-evidence.mjs record --input <run.json>',
        kind: 'local-mutation', requiresAuthorization: true,
        note: '正式运行登记；必须先取得 Z0 同候选与独立执行身份' },
      { id: 'v-evidence-export', command: 'node scripts/transfer-acceptance.mjs export <fresh-directory>',
        kind: 'local-mutation', requiresAuthorization: true },
      { id: 'v-evidence-import', command: 'node scripts/transfer-acceptance.mjs import <directory> <indexSha256>',
        kind: 'local-mutation', requiresAuthorization: true },
    ]),
    z: phaseBase('Z', '同候选 CI、认证与产品对账', [
      'V 预验完成且内部整改关闭',
      '维护者授权候选冻结、推送与同提交 CI',
      '同一候选、三平台原件、双包与独立复核齐备',
      '正式签认前不得将预验或本地通过记为认证',
    ], [
      { id: 'z-candidate-check', command: 'node scripts/stage6-external.mjs z --check', kind: 'local-read-only',
        note: '输出提交、树、干净状态与冻结规格摘要；需要时另加 --require-clean' },
      { id: 'z-product-reconcile', command: 'node scripts/check-stage6-product.mjs <review.json> <reviewSha256>',
        kind: 'local-read-only', note: '复核文件与摘要须由独立渠道保管' },
      { id: 'z-stage-exit', command: 'node scripts/check-stage-exit.mjs --stage S6-6', kind: 'local-read-only' },
      { id: 'z-certification-status', command: 'node scripts/run-certification.mjs --lane status --profile ' + PROFILE + ' --json',
        kind: 'local-read-only' },
      { id: 'z-certification-lanes', command: 'node scripts/run-certification.mjs --lane lanes --profile ' + PROFILE + ' --json',
        kind: 'local-mutation', requiresAuthorization: true },
      { id: 'z-certification-gate', command: 'node scripts/check-formal-certification.mjs --profile ' + PROFILE,
        kind: 'local-read-only' },
      { id: 'z-ci-dispatch', command: 'gh workflow run ci.yml --ref develop', kind: 'external',
        requiresAuthorization: true, note: '仅限维护者授权的正式候选，同一提交完整 CI' },
    ]),
    m: phaseBase('M', '真实环境与人工观察', [
      'H、I、P、Z0 的同候选双包完备；与 V 分环境',
      '独立部署方、隔离介质、专用配置与独立观察人另行指定',
      '只报告环境变量名是否存在；不得用日常账户、服务或凭据',
      '自动化观察不能替代人工签认',
    ], [
      { id: 'm-collect', command: 'node scripts/stage6-external.mjs m --collect', kind: 'local-read-only',
        note: '展开 80 项 runtime 声明与 12 项 live、7 项 manual 产品清单' },
      { id: 'm-inventory', command: 'node scripts/collect-stage6-external.mjs', kind: 'local-read-only' },
      { id: 'm-report', command: 'node scripts/stage6-external.mjs m --report <single-vitest-json>',
        kind: 'local-read-only', note: '每次只读一份原件；运行器成功不等于产品通过' },
      { id: 'm-runtime-run', command: 'pnpm exec vitest run <runtime-file-from-collect>', kind: 'external',
        requiresAuthorization: true, note: '逐文件执行并核对声明与跳过；退出码不能代替逐项核实' },
    ]),
  }
  phases.m.cases = externalCases
  phases.m.totals = external

  return {
    schema: 1,
    kind: 'stage6-external-vzm',
    certification: false,
    profile: PROFILE,
    denominators: {
      product: { cases: 246, assertions: 917 },
      obligations: 228,
      designExpansions: 6150,
      certification: { targets: 11, slots: 215 },
      full: { targets: 19, slots: 559 },
      external,
    },
    phases,
  }
}

/** Reconcile a 17-package work ledger with the frozen 246/917 partition. */
export function ledgerReconciliation(ledger, root = REPO_ROOT) {
  requirePlan(ledger && typeof ledger === 'object' && !Array.isArray(ledger) &&
    ledger.packages && typeof ledger.packages === 'object' && !Array.isArray(ledger.packages))
  const trace = stage6ProductTrace(root)
  const due = new Set(Object.keys(trace.scope.cases))
  const counts = new Map()
  for (const row of trace.assertions) {
    if (row.stage === 'stage-6') counts.set(row.caseId, (counts.get(row.caseId) ?? 0) + 1)
  }
  const entries = Object.entries(ledger.packages)
  requirePlan(entries.length === PACKAGE_IDS.length)
  const packageIds = new Set(entries.map(([id]) => id))
  requirePlan(packageIds.size === PACKAGE_IDS.length && PACKAGE_IDS.every(id => packageIds.has(id)))
  const seen = new Set()
  const perPackage = []
  let totalCases = 0
  let totalAssertions = 0
  for (const [id, pkg] of entries) {
    requirePlan(pkg && typeof pkg === 'object' && !Array.isArray(pkg))
    const caseIds = pkg.caseIds === undefined ? [] : pkg.caseIds
    requirePlan(Array.isArray(caseIds) && caseIds.every(caseId => typeof caseId === 'string'))
    let assertions = 0
    for (const caseId of caseIds) {
      requirePlan(due.has(caseId) && !seen.has(caseId))
      seen.add(caseId)
      assertions += counts.get(caseId) ?? 0
    }
    const declared = pkg.assertions === undefined ? 0 : pkg.assertions
    requirePlan(Number.isSafeInteger(declared) && declared === assertions)
    perPackage.push({ id, cases: caseIds.length, assertions })
    totalCases += caseIds.length
    totalAssertions += assertions
  }
  requirePlan(totalCases === 246 && totalAssertions === 917 && seen.size === due.size)
  if (ledger.scope?.product !== undefined) {
    requirePlan(Array.isArray(ledger.scope.product) && ledger.scope.product.length === 2 &&
      ledger.scope.product[0] === 246 && ledger.scope.product[1] === 917)
  }
  return { packages: entries.length, cases: totalCases, assertions: totalAssertions,
    distinctCases: seen.size, obligations: trace.obligations.length, perPackage,
    scope: 'denominator-and-package-partition',
    limitation: 'Does not prove per-assertion runtime execution, independent observation, certification, sign-off, or historical responsibility attribution.' }
}

function readLedger(path) {
  if (typeof path !== 'string' || !path) throw new Error('missing ledger path')
  return JSON.parse(readFileSync(path, 'utf8'))
}

async function runLocalV(root) {
  const results = []
  for (const [id, argv] of localVSteps()) {
    let code = null
    let failure
    try {
      const result = await runCommand(process.execPath, argv, { cwd: root, stdio: 'ignore' })
      code = result.code
      if (code !== 0) failure = 'nonzero-exit'
    } catch {
      failure = 'spawn-or-cleanup'
    }
    results.push({ id, exitCode: code, status: failure ? 'FAIL' : 'PASS', ...(failure ? { failure } : {}) })
  }
  return { kind: 'stage6-external-v-local', certification: false,
    status: results.every(row => row.status === 'PASS') ? 'PASS' : 'FAIL', results }
}

function candidateCheck(root, requireClean) {
  const git = args => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const commit = git(['rev-parse', 'HEAD'])
  const tree = git(['rev-parse', 'HEAD^{tree}'])
  const dirty = git(['status', '--porcelain', '--untracked-files=all']).length > 0
  const { digest } = frozenAcceptanceDigest(root)
  requirePlan(/^[0-9a-f]{40}$/u.test(commit) && /^[0-9a-f]{40}$/u.test(tree) &&
    /^[0-9a-f]{64}$/u.test(digest))
  return { kind: 'stage6-external-z-check', certification: false, profile: PROFILE,
    candidate: { commit, tree, dirty }, specDigest: digest, clean: !dirty, requireClean }
}

function parseArgs(args) {
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'plan'
  const rest = command === 'plan' && args[0]?.startsWith('--') ? args : args.slice(1)
  const options = { command, ledger: undefined, report: undefined, runLocal: false, check: false,
    collect: false, requireClean: false }
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    if (arg === '--ledger') {
      options.ledger = rest[++index]
      if (!options.ledger) throw new Error('missing ledger path')
    } else if (arg === '--report') {
      options.report = rest[++index]
      if (!options.report) throw new Error('missing report path')
    } else if (arg === '--run-local') options.runLocal = true
    else if (arg === '--check') options.check = true
    else if (arg === '--collect') options.collect = true
    else if (arg === '--require-clean') options.requireClean = true
    else throw new Error('unknown argument')
  }
  requirePlan(PHASES.includes(command) || command === 'plan' || command === 'check')
  requirePlan((!options.runLocal || command === 'v') && (!options.check || command === 'z') &&
    (!options.collect || command === 'm') && (options.report === undefined || command === 'm') &&
    (!options.requireClean || (command === 'z' && options.check)))
  return options
}

async function main(args, root = REPO_ROOT) {
  const options = parseArgs(args)
  // Validate a supplied ledger before any action, including the m collection child.
  const ledger = options.ledger === undefined ? undefined : ledgerReconciliation(readLedger(options.ledger), root)
  if (options.command === 'm' && (options.collect || options.report !== undefined)) {
    try {
      const argv = ['scripts/collect-stage6-external.mjs', ...(options.report === undefined ? [] : ['--report', options.report])]
      const { code } = await runCommand(process.execPath, argv, { cwd: root, stdio: 'inherit' })
      process.exitCode = code
    } catch {
      console.error('stage6-external: collection failed, check runtime declarations and optional Vitest JSON report')
      process.exitCode = 1
    }
    return
  }
  const plan = buildExecutionPlan(root)
  if (options.command === 'plan') {
    console.log(JSON.stringify(ledger === undefined ? plan : { ...plan, ledger }, null, 2))
    return
  }
  if (options.command === 'check') {
    console.log(JSON.stringify({ kind: 'stage6-external-check', certification: false,
      denominators: plan.denominators, phases: Object.keys(plan.phases), ...(ledger === undefined ? {} : { ledger }) }, null, 2))
    return
  }
  if (options.command === 'v' && options.runLocal) {
    const result = await runLocalV(root)
    console.log(JSON.stringify(ledger === undefined ? result : { ...result, ledger }, null, 2))
    if (result.status !== 'PASS') process.exitCode = 1
    return
  }
  if (options.command === 'z' && options.check) {
    const result = candidateCheck(root, options.requireClean)
    console.log(JSON.stringify(ledger === undefined ? result : { ...result, ledger }, null, 2))
    if (options.requireClean && result.candidate.dirty) process.exitCode = 1
    return
  }
  const phase = plan.phases[options.command]
  console.log(JSON.stringify(ledger === undefined ? phase : { ...phase, ledger }, null, 2))
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(() => {
    // File-system and Git errors can contain local absolute paths.
    console.error('stage6-external: command failed, check arguments and frozen inputs')
    process.exitCode = 1
  })
}
