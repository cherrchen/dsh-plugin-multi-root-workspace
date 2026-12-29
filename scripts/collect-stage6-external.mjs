// Preparation only. Never start a live test, obtain trust, or write acceptance records.
import { isAbsolute, relative, sep } from 'node:path'
import { REPO_ROOT } from './check-acceptance.mjs'
import { readBounded, sha256 } from './lib/acceptance-evidence.mjs'
import { stage6ProductTrace } from './lib/stage6-trace.mjs'

// Names are inputs to the isolated operator, never values to collect.
const lanes = {
  ssh: [['DSH_MULTI_ROOT_SSH_LIVE'], '隔离 Linux Helper、两个工作区与两个 SFTP 账户。记录连接代次、准入、进程、字节摘要及暂存清理。'],
  broker: [['DSH_MULTI_ROOT_BROKER_LIVE'], '专用 Broker 与独立部署账户。记录清单摘要、隔离探针、socket 权限、托管证明与传输前后效果。'],
  passwordSetup: [['S65_DESCRIPTOR', 'S65_INPUT'], '一次性 sshd 容器。只记录 NTFS 私有创建与 DACL 核对结果，不复制描述符。'],
  password: [['DSH_TEST_PASSWORD_SSHD', 'DSH_TEST_PASSWORD_SSHD_FIXTURE'], '私有描述符与独立 sshd。记录尝试次数、授权条目变化、ACK、回滚、持久化与泄漏检查。'],
  openssh: [['DSH_TEST_WINDOWS_OPENSSH_FIXTURE'], 'B 系统 OpenSSH 与 Linux Helper。记录部署摘要、控制代次、心跳、流摘要、SFTP 与失联回收。'],
  helper: [['S65_OUTPUT', 'S65_GUEST', 'DSH_TEST_WINDOWS_OPENSSH_FIXTURE'], 'C 在独占 Ubuntu 部署 Helper。记录协议、发布版本、Helper 与 Bridge 树摘要。'],
  switch: [['DSH_TEST_S65_WSL'], 'B 与 Ubuntu C。记录选择、确认、CAS、旧句柄退役、票据消费计数与传输摘要。'],
  bridge: [['DSH_TEST_WSL_BRIDGE_FIXTURE'], '独占 Ubuntu 和 Debian WSL2。记录内核、pin 摘要、ACK、代次、断流、进程退出、显式恢复与清理。'],
  terminate: [['DSH_TEST_WSL_BRIDGE_FIXTURE', 'DSH_TEST_WSL_BRIDGE_TERMINATE'], '仅在获准销毁的专用 Debian 记录终止前后状态、丢失通知、无自动重启与显式恢复。'],
}

const suites = {
  'remote-ssh': [20, 'ssh'],
  'remote-faults': [5, 'ssh'],
  'remote-broker': [6, 'broker'],
  'remote-broker-faults': [2, 'broker'],
  'remote-journey': [4, 'broker'],
  'windows-openssh-runtime': [8, 'openssh'],
  'windows-password-sshd': [7, 'password'],
  's65-windows': [6, 'switch'],
  'wsl-bridge-runtime': [22, 'bridge'],
}

// Field collection prompts supplement the frozen expectations. Never expand
// axes here, in particular for Desktop companions or unavailable artifacts.
const prompts = {
  'ACC-REMOTE-009': '分别打开 B、C，复现确认前后失败与客户端越权字段。留两条独立部署、连接及代次时间线和记录差异。',
  'ACC-REMOTE-011': '用隔离扫描样本逐组核对候选边界、拒绝与保存确认。留类型、指纹、候选数、子进程计数和保存前后摘要。',
  'ACC-REMOTE-018': '分别切换 B、C 并重开。对照受信行、运行时路径来源、部署摘要和旧代次可用性。',
  'ACC-REMOTE-027': '在真实确认框前后分别中断证明。留操作员输入、面板阶段、错误码、提交和退役时序。',
  'ACC-PLAT-001': '分开运行两种内核方言。留内核及 ABI、脱敏参数、根授权差异与拒绝时进程计数。',
  'ACC-PLAT-002': '双进程新建、竞争和重启。留创建权限、租约、socket、SQLite 文件组与完整性及回执检查。',
  'ACC-PLAT-003': '分别执行文件、bash、Agent PTY、PTC 和用户终端对照。留取消、失权前后进程树、终端流和文件差异。',
  'ACC-PLAT-005': '分开核对有无 deny broker、两种 pwsh、超时与取消。留令牌属性摘要、ACE、Job 进程树和回收记录。',
  'ACC-PLAT-006': '在 NTFS 新建、争锁并复核异常父链。留卷与 FileIdInfo、创建时 DACL、句柄和 sidecar 继承记录。',
  'ACC-PLAT-007': '双 Host 握手与接管。留 pipe、双方令牌属性、握手摘要、拒绝效果和人工终端与 helper 的独立记录。',
  'ACC-PLAT-008': '双进程握手并对照受限状态。留 socket、pidfd、命名空间、NoNewPrivs、终端来源与回执查询记录。',
  'ACC-PLAT-009': '双进程握手并对照嵌套限制。留进程实例、审计身份核验结果、sandbox 检查和不可用原因。',
  'ACC-LIFE-013': '对照宿主强制全部撤除、单点失效与自行放行。留真实死亡、存活代理、写效果、风险提示和恢复轨迹。',
  'ACC-HOST-011': '在 macOS 关窗、看托盘、二次启动、退出并重开。留单实例拒绝、Renderer 与后端退役的独立收据。',
  'ACC-HOST-012': '先保留官方制品缺失依据与后续责任人。制品可用后再验 Linux 单实例、托盘、flock 释放与降级。',
  'ACC-HOST-013': '在 Windows 关窗、看托盘、二次启动、退出并重开。留 pipe 与租约关闭、单实例拒绝及 ACL 降级原件。',
  'ACC-HOST-014': '逐项操作原生选择器、定位、外开、另存。留窗口、原生调用、进程和文件差异，缺失逐项标记。',
  'ACC-HOST-020': '八语逐一核对 Web 空态、窄宽、确认和旧宿主。留键及占位符差异、页面录像和独立 Desktop 原件。',
  'ACC-HOST-021': '八语逐一用键盘操作官方 TUI，另录 Desktop。留 PTY、设置、状态、确认、错误、非 DSH 与旧宿主降级原件。',
}

function requirePlan(ok) {
  if (!ok) throw new Error('inconsistent external collection')
}

function route(lane, title) {
  if (lane === 'switch') {
    if (title.startsWith('protects password fixture ')) return 'passwordSetup'
    if (title.startsWith('installs pinned Helper ')) return 'helper'
    requirePlan(title.startsWith('persists real selections '))
  }
  if (lane === 'bridge' && title.includes('Debian terminate')) return 'terminate'
  return lane
}

async function discover() {
  // Some live modules open descriptors during import, before skipIf takes effect.
  // This CLI process never forwards the operator's environment to Vitest.
  const keep = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT', 'COMSPEC'])
  for (const key of Object.keys(process.env)) if (!keep.has(key.toUpperCase())) delete process.env[key]
  process.env.DSH_TEST_GROUP = 'runtime'
  const { createVitest } = await import('vitest/node')
  const runner = await createVitest('test', {
    root: REPO_ROOT, watch: false, maxWorkers: 1, includeTaskLocation: true, reporters: [], silent: true,
  }, { envDir: false, logLevel: 'silent' })
  try {
    const { testModules, unhandledErrors } = await runner.collect()
    requirePlan(!unhandledErrors.length && testModules.length === Object.keys(suites).length)
    const rows = []
    for (const mod of testModules) {
      const file = mod.relativeModuleId.replaceAll('\\', '/')
      const name = /^tests\/([a-z0-9-]+)\.live\.e2e\.ts$/u.exec(file)?.[1]
      requirePlan(Object.hasOwn(suites, name) && !mod.errors().length)
      const [count, group] = suites[name]
      const tests = [...mod.children.allTests()]
      requirePlan(tests.length === count)
      for (const test of tests) {
        requirePlan(test.result().state === 'skipped')
        // Match the JSON reporter's ancestry separator, including expanded .each cases.
        const title = test.fullName.replaceAll(' > ', ' ')
        const lane = route(group, title)
        const [inputs, observe] = lanes[lane]
        rows.push({
          id: 'runtime-' + sha256(JSON.stringify([file, title])).slice(0, 16),
          file, line: test.location.line, title, lane, inputs, observe, status: 'NOT_RUN',
        })
      }
    }
    requirePlan(rows.length === 80 && new Set(rows.map(row => row.id)).size === rows.length &&
      new Set(rows.map(row => row.file)).size === Object.keys(suites).length)
    return rows.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)
  } finally {
    await runner.close()
  }
}

// Keep one attempt separate, even for a filtered S65 invocation. Only send
// known IDs and enumerated runner states across the private report boundary.
export function collectAttempt(runtime, bytes) {
  const report = JSON.parse(bytes)
  const { numTotalTestSuites: total, numPassedTestSuites: passed, numFailedTestSuites: failed,
    numPendingTestSuites: pending } = report
  // Vitest counts the file itself and every nested suite. A filtered file
  // can report all assertions skipped and still have a passed file suite.
  requirePlan(Array.isArray(report.testResults) && report.testResults.length > 0 &&
    [total, passed, failed, pending].every(n => Number.isSafeInteger(n) && n >= 0) &&
    total === passed + failed + pending && total >= report.testResults.length)
  const ids = new Map(runtime.map(row => [JSON.stringify([row.file, row.title]), row.id]))
  const files = {}
  let visibleSuites = report.testResults.length
  let failedWithoutAssertion = 0
  let passedFiles = 0
  const states = {}
  for (const suite of report.testResults) {
    requirePlan(typeof suite.name === 'string' && ['passed', 'failed'].includes(suite.status) &&
      Array.isArray(suite.assertionResults))
    const file = (isAbsolute(suite.name) ? relative(REPO_ROOT, suite.name) : suite.name).split(sep).join('/')
    requirePlan(!Object.hasOwn(files, file) && runtime.some(row => row.file === file))
    files[file] = suite.status
    // Every distinct ancestor path prefix proves one suite in this file.
    // Empty suites and repeated names can make the actual total higher.
    const root = new Map()
    let hasFailedTest = false
    for (const test of suite.assertionResults) {
      const id = ids.get(JSON.stringify([file, test.fullName]))
      requirePlan(id && !Object.hasOwn(states, id) && ['passed', 'failed', 'skipped', 'todo'].includes(test.status))
      const ancestors = test.ancestorTitles === undefined ? [] : test.ancestorTitles
      requirePlan(Array.isArray(ancestors))
      let children = root
      for (const name of ancestors) {
        requirePlan(typeof name === 'string')
        if (!children.has(name)) {
          visibleSuites++
          requirePlan(visibleSuites <= total)
          children.set(name, new Map())
        }
        children = children.get(name)
      }
      states[id] = test.status
      if (test.status === 'failed') hasFailedTest = true
    }
    // The JSON reporter marks a file failed for its own failure OR a failed
    // assertion. An import/hook failure may leave no assertion results at all.
    if (suite.status === 'passed') {
      requirePlan(suite.assertionResults.length > 0 && !hasFailedTest)
      passedFiles++
    } else if (!hasFailedTest) failedWithoutAssertion++
  }
  const values = Object.values(states)
  const count = state => values.filter(value => value === state).length
  requirePlan(failedWithoutAssertion <= failed && passedFiles <= total - failed &&
    values.length === report.numTotalTests && report.success === (failed === 0 && count('failed') === 0) &&
    count('failed') === report.numFailedTests && count('passed') === report.numPassedTests &&
    count('skipped') === report.numPendingTests && count('todo') === report.numTodoTests)
  return { reportSha256: sha256(bytes), runnerSuccess: report.success,
    suiteCounts: { total, passed, failed, pending }, files,
    counts: { passed: count('passed'), failed: count('failed'), skipped: count('skipped'), todo: count('todo') }, states,
    missing: runtime.filter(row => !Object.hasOwn(states, row.id)).map(row => row.id) }
}

export function productChecklist() {
  const { scope, assertions, receipts } = stage6ProductTrace()
  const result = {}
  for (const level of ['live', 'manual']) {
    const cases = []
    const totals = { cases: 0, assertions: 0, mandatory: 0, optional: 0, excluded: 0 }
    for (const [caseId, item] of Object.entries(scope.cases)) {
      if (item.level !== level) continue
      requirePlan(Object.hasOwn(prompts, caseId))
      const rows = assertions.filter(row => row.caseId === caseId)
      const { source, preconditions, requires, notes } = rows[0]
      totals.cases++
      totals.assertions += rows.length
      for (const slot of item.combinations) totals[slot.kind]++
      cases.push({ caseId, status: 'NOT_RUN', source, preconditions, prompt: prompts[caseId], requires, notes,
        combinations: item.combinations, receipts: receipts[caseId],
        assertions: rows.map(({ index, assertion }) => ({
          index, ...assertion, collect: ['actualSha256', 'rawSha256', ...(assertion.kind === 'deny' ? ['absenceSha256'] : [])],
        })) })
    }
    result[level] = { totals, cases }
  }
  return result
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    requirePlan(args.length === 0 || (args.length === 2 && args[0] === '--report'))
    const keys = new Set(Object.values(lanes).flatMap(([names]) => names))
    const present = Object.fromEntries([...keys].map(key => [key, Object.hasOwn(process.env, key)]))
    const product = productChecklist()
    const runtime = await discover()
    const attempt = args.length ? collectAttempt(runtime, readBounded(args[1])) : undefined
    const byLane = Object.fromEntries(Object.keys(lanes).map(lane => [lane, runtime.filter(row => row.lane === lane).length]))
    requirePlan(byLane.terminate === 3 && byLane.helper === 1 && byLane.passwordSetup === 1)
    console.log(JSON.stringify({ kind: 'stage6-external-preparation', certification: false,
      present, byLane, runtime, attempt, product }, null, 2))
  } catch {
    // Invalid input or import errors may contain paths, credentials or diagnostics.
    console.error('stage6-external: collection failed, check runtime declarations and optional Vitest JSON report')
    process.exitCode = 1
  }
}
