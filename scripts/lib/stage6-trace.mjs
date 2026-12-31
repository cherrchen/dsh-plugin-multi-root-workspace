/**
 * Planning projection only. The frozen registry owns all case text, stages,
 * axes and assertions. The reviewed choices in stage6-trace/product.json
 * select actual observations before collection. Never read an evidence run,
 * infer coverage, sign an inventory or rewrite a historical record here.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CERTIFICATION_ARTIFACTS } from '../../packages/distribution/src/internal/certification.ts'
import { loadRegistry, REPO_ROOT } from '../check-acceptance.mjs'
import { MAX_EVIDENCE_BYTES, sha256 } from './acceptance-evidence.mjs'
import { HISTORICAL_COMMIT } from './acceptance-migration.mjs'
import { expandMatrix, readSupportVersions } from './acceptance-matrix.mjs'
import { frozenAcceptanceDigest } from './certification-profile.mjs'

const baseline = 'dsh-0.2.2-rc.5'
const tui = 'tui-0.20.2'
const governance = 'ACC-GOV-008'
const limited = 'ACC-HOST-012'
const desktopBasis = 'no-official-linux-desktop-artifact'
const windows2025 = new Set(['ACC-PLAT-004', 'ACC-PLAT-012', 'ACC-PLAT-017'])
const legacyReview = new Set(['ACC-REVIEW-008', 'ACC-REVIEW-010'])
const nativeOnly = new Set(['ACC-CORE-062', 'ACC-EXEC-041', 'ACC-LIFE-004'])
const refs = ['deltas', 'invariants', 'requirements', 'obligations', 'x_items']
const profiles = {
  owner: ['authority-runtime', 'in-process-authority'],
  ipc: ['authority-runtime', 'ipc-process-boundary'],
  identity: ['authority-runtime', 'filesystem-backend'],
  file: ['execution-runtime', 'filesystem-backend'],
  guard: ['execution-runtime', 'plugin-host-seams'],
  process: ['execution-runtime', 'host-platform-adapter'],
  host: ['host-runtime', 'plugin-host-seams'],
  adapter: ['host-runtime', 'host-platform-adapter'],
  artifact: ['artifact-runtime', 'build-distribution'],
}
const media = { web: 'dsh', desktop: 'dsh-electron', tui: 'tui-npm', cli: 'dsh' }

// A backend labels an actual witness. Multiple values represent independent
// observations; e.g. a Linux bwrap run never counts as Landlock evidence.
const backendGroups = {
  peer: ['unix-socket', 'named-pipe'],
  storage: ['sqlite-wal', 'flock', 'windows-acl'],
  leasePeer: ['flock', 'unix-socket', 'named-pipe'],
  walLease: ['sqlite-wal', 'flock'],
  leaseJob: ['flock', 'windows-job'],
  linuxDialect: ['bwrap', 'landlock'],
  linuxStore: ['flock', 'unix-socket', 'sqlite-wal'],
  windowsRunner: ['windows-acl', 'windows-job'],
  windowsStore: ['windows-acl', 'sqlite-wal'],
  windowsSsh: ['openssh', 'wsl-bridge'],
  kernel: ['seatbelt', 'bwrap', 'landlock', 'windows-acl'],
  process: ['seatbelt', 'bwrap', 'landlock', 'windows-acl', 'windows-job'],
  background: ['seatbelt', 'bwrap', 'windows-job'],
  remote: ['openssh', 'ssh-sftp'],
}

function check(valid, message) {
  if (!valid) throw new Error('stage-6 trace: ' + message)
}

function read(root, relative, digest) {
  const body = readFileSync(join(root, relative))
  if (digest) check(sha256(body) === digest, 'input drift ' + relative)
  return JSON.parse(body)
}

// The profile digest covers model, certification, stage-6 and five case
// shards. Obligations, profiles and migration are separate checkpoint inputs.
function registry(root) {
  check(frozenAcceptanceDigest(root).digest === 'fc1561ebfed3eb8ec34ed65042c5dc970fa0d5231452788deda0b6b385b0a614', 'frozen registry drift')
  const { profiles: certification } = read(root, 'scripts/acceptance/certification-profiles.json',
    'd3c989bfb8610b86fa1b8e9bcb1e38edb742cdf612155d4c42f160521521996d')
  read(root, 'scripts/acceptance/obligations.json', 'dd271398e4b5a230b02a8205f4c531658b2df0c4094c62830163cd4764499f13')
  const stage = read(root, 'scripts/acceptance/stage-6.json')
  const context = loadRegistry(root)
  const matrix = readSupportVersions(root)
  const { errors, expansions, summary } = expandMatrix({ ...context, root, stage, matrix })
  check(errors.length === 0 && expansions.length === 6150, 'design matrix drift ' + errors.join(', '))
  check(certification.full.expectedTargets === 19 && certification.full.expectedSlots === 559 &&
    certification[baseline].expectedTargets === 11 && certification[baseline].expectedSlots === 215, 'profile drift')
  return { ...context, stage, expansions, summary, matrix, certificationProfiles: certification }
}

function choices(root, due) {
  const rows = read(root, 'scripts/stage6-trace/product.json')
  const byId = new Map()
  for (const row of rows) {
    check(!byId.has(row.caseId) && due.has(row.caseId) && row.caseId !== governance, 'unexpected choice ' + row.caseId)
    check(Object.hasOwn(profiles, row.profile) && typeof row.observe === 'string' && row.observe.trim() &&
      Array.isArray(row.hosts) && row.hosts.length && new Set(row.hosts).size === row.hosts.length, 'invalid choice ' + row.caseId)
    byId.set(row.caseId, row)
  }
  check(byId.size === due.size - 1, 'missing product choice')
  return byId
}

function versionOf(row) {
  return row.version.startsWith('tui-') ? row.version : 'dsh-' + row.version
}

// ADR-0064 §5 and the Stage 6 plan §分支与验收边界 fix the refactor
// baseline. Explicit case pins still apply. REVIEW-008/010 require loading
// both frozen reviewer generations; retain the legacy compile pin too.
function inScope(item, row) {
  const version = versionOf(row)
  return version === baseline || version === tui || item.applicability.versions?.includes(version) ||
    (legacyReview.has(item.id) && version === 'dsh-0.2.1-rc.5')
}

function designIndex(inputs) {
  const byId = new Map(inputs.cases.map(item => [item.id, item]))
  return inputs.expansions.map(row => {
    const item = byId.get(row.caseId)
    const stage = item.verification.implementation_stage
    const selection = stage !== 'stage-6' ? stage : item.id === governance ? 'governance'
      : inScope(item, row) ? 'stage-6' : 'later-compatibility'
    return { caseId: item.id, targetId: row.targetId, version: versionOf(row), selection,
      capabilities: row.capabilities, backendCapabilities: row.backendCapabilities, status: 'NOT_RUN' }
  })
}

function routes(item, rule, inputs) {
  const targets = inputs.certification.targets
  if (item.targets?.length) {
    const selected = targets.filter(target => item.targets.includes(target.id))
    const hosts = rule.hosts
    check(hosts.every(host => selected.some(row => row.host === host) || host === 'all'), item.id + ' host outside CT')
    return selected.map(target => ({ ...target, selected: hosts.includes('all') || hosts.includes(target.host) }))
  }
  const { platforms, hosts, modes } = item.applicability
  check(!hosts || isDeepStrictEqual([...hosts].sort(), [...rule.hosts].sort()), item.id + ' missing declared Host')
  return rule.hosts.flatMap(host => platforms.map(platform => {
    // No CT: use the platform's real backend vocabulary without borrowing
    // any CT identity. A TUI witness records the DSH backend version on
    // this axis and the exact TUI package in its companion receipt.
    const actual = targets.find(target => target.host === host && target.platform === platform &&
      target.dshVersion === (host === 'tui' ? tui : baseline))
    check(actual, item.id + ' unknown host/platform')
    return { id: null, host, platform, artifact: media[host], backends: actual.backends,
      modes: modes ?? actual.modes, selected: true }
  }))
}

function axesOf(target, version, mode, backend, architecture) {
  return {
    modes: [mode], hosts: [target.host], platforms: [target.platform], versions: [version],
    artifacts: [target.artifact], backends: [backend], architectures: [architecture],
  }
}

function placement(item, target, mode, version, rule) {
  if (!target.selected) {
    check(item.evidence.scope === 'per-platform', item.id + ' unselected Host without platform scope')
    return { kind: 'optional', basis: item.id + ' per-platform；平台层由 ' + rule.hosts.join('+') + ' 实测，不推断本 Host' }
  }
  if (target.host === 'desktop' && target.platform === 'linux' && version === baseline) {
    if (item.id === 'ACC-HOST-002' || item.id === 'ACC-HOST-014') {
      return { kind: 'excluded', basis: desktopBasis }
    }
    // These no-CT shared cases do not prescribe a Linux Desktop launch.
    // Keep Web on Linux and independently observe Desktop on its two OSes.
    check(target.id === null && item.evidence.scope === 'shared-logic', item.id + ' unexpected desktop obligation')
    return { kind: 'optional', basis: item.id + ' 共享入口，Linux 实测 Web，另验 Darwin 和 Windows Desktop' }
  }
  if (nativeOnly.has(item.id) && mode !== 'native') {
    return { kind: 'optional', basis: item.id + ' 前置明确指定 Native，另一模式不替代' }
  }
  if (!target.id && target.host === 'cli' && version === baseline && mode !== 'native') {
    return { kind: 'optional', basis: item.id + ' rc.5 CLI 仅声明 Native，Enhanced 由 Web 独立实测' }
  }
  return { kind: 'mandatory', basis: item.id + ' ' + rule.observe }
}

function combinations(item, rule, design, inputs) {
  if (item.id === governance) return [{
    kind: 'mandatory', basis: 'RDR-02 GOV-008 unit/shared-logic', targetId: null,
    axes: {}, verificationClass: 'shared-logic', variant: 'governance',
  }]
  if (item.id === limited) return [{
    kind: 'excluded', basis: desktopBasis, targetId: 'CT-desktop-linux-rc5', axes: item.applicability,
  }]
  const [verificationClass, architecture] = profiles[rule.profile]
  const result = []
  for (const target of routes(item, rule, inputs)) {
    const targetId = target.id
    const modes = target.modes.filter(mode => !item.applicability.modes || item.applicability.modes.includes(mode))
    const exception = item.applicability.exclusions?.find(entry => entry.target === targetId)
    if (exception) {
      // The target's actual control pipe identifies the excluded Windows
      // context. No SSH backend is present, inferred or marked as observed.
      for (const mode of modes) result.push({
        kind: 'excluded', basis: exception.reason, targetId,
        axes: axesOf(target, target.dshVersion, mode, 'named-pipe', architecture), exclusionCode: exception.code,
      })
      continue
    }
    const versions = design.filter(row => row.selection === 'stage-6' && row.targetId === targetId)
    const backends = (backendGroups[rule.backend] ?? [rule.backend]).filter(backend =>
      target.backends.includes(backend) && (!item.applicability.backends || item.applicability.backends.includes(backend)))
    check(modes.length && versions.length && backends.length, item.id + ' empty ' + target.host + '/' + target.platform)
    for (const { version } of versions) {
      for (const mode of modes) {
        const choice = placement(item, target, mode, version, rule)
        for (const backend of backends) {
          const slot = { ...choice, targetId, axes: axesOf(target, version, mode, backend, architecture) }
          if (choice.kind !== 'mandatory') result.push(slot)
          else for (const variant of CERTIFICATION_ARTIFACTS) result.push({ ...slot, verificationClass, variant })
        }
      }
    }
  }
  check(result.some(row => row.kind === 'mandatory'), item.id + ' no execution')
  check(new Set(result.map(row => JSON.stringify([row.targetId, row.axes, row.variant]))).size === result.length, item.id + ' duplicate')
  return result
}

function receiptNotes(item, slots) {
  const notes = []
  if (slots.some(slot => slot.basis === desktopBasis)) {
    notes.push({ status: 'NOT_RUN', targetId: 'CT-desktop-linux-rc5', basis: desktopBasis,
      requires: '独立核实 Linux rc.5 无官方 Desktop 包；记录后续兼容责任人与官方制品可用后的重验动作' })
  }
  if (windows2025.has(item.id)) {
    notes.push({ runner: 'windows-2025', requires: '维护者允许替代 Windows 11；绑定同次 CI 作业、标签、实际系统版本与 CPU' })
  }
  if (slots.some(slot => slot.kind === 'mandatory' && slot.axes.hosts?.[0] === 'tui')) {
    notes.push({ hostVersion: tui, dshVersion: baseline, requires: '独立标识 TUI npm 包、实际入口与后端 DSH' })
  }
  if (['ACC-HOST-020', 'ACC-HOST-021'].includes(item.id)) {
    notes.push({ companion: 'desktop', requires: '独立 Desktop 八语言人工原件，不把 Web 或 TUI 的实际轴改作 Desktop' })
  }
  if (['ACC-OPS-001', 'ACC-OPS-010'].includes(item.id)) {
    notes.push({ companion: 'dsh-0.1.7-rc.2', requires: '单录具体旧版拒绝对照，不将不支持的版本伪列为 OPS 支持轴' })
  }
  if (item.id === 'ACC-REVIEW-010') {
    notes.push({ companion: 'dsh-0.2.1-rc.1', requires: '按冻结代际分区单录未列入联合合同的相邻版拒绝，不外推支持' })
  }
  return notes
}

function assertionsFor(item) {
  return item.verification.assertions.map((assertion, index) => ({
    caseId: item.id, index, stage: item.verification.implementation_stage,
    source: 'scripts/acceptance/cases/' + item.__shardFile, assertion,
    contracts: item.contracts, preconditions: item.verification.preconditions,
    scope: item.evidence.scope, level: item.evidence.level,
    requires: item.evidence.requirements, notes: item.evidence.notes ?? [],
    refs: refs.flatMap(key => item[key] ?? []), status: 'NOT_RUN',
  }))
}

/** The scope alone is the E inventory. Other projections preserve the full
 * design and independent duties. None is a review, observation or decision. */
export function stage6ProductTrace(root = REPO_ROOT) {
  const inputs = registry(root)
  const design = designIndex(inputs)
  const due = inputs.cases.filter(item => item.verification.implementation_stage === 'stage-6')
  const rules = choices(root, new Set(due.map(item => item.id)))
  const scope = { schema: 1, cases: {} }
  const receipts = {}
  for (const item of due) {
    const slots = combinations(item, rules.get(item.id), design.filter(row => row.caseId === item.id), inputs)
    scope.cases[item.id] = { level: item.evidence.level, combinations: slots }
    receipts[item.id] = receiptNotes(item, slots)
  }
  const assertions = inputs.cases.flatMap(assertionsFor)
  const obligations = inputs.obligations.obligations.map(obligation => ({
    ...obligation,
    cases: inputs.cases.filter(item => refs.some(key => item[key]?.includes(obligation.id)))
      .map(item => ({ caseId: item.id, stage: item.verification.implementation_stage })),
  }))
  check(due.length === 246 && assertions.filter(row => row.stage === 'stage-6').length === 917, 'due partition')
  check(obligations.length === 228 && obligations.every(entry => entry.cases.length), 'obligation linkage')
  check(Buffer.byteLength(JSON.stringify(scope)) < MAX_EVIDENCE_BYTES, 'oversized scope')
  return { scope, design, receipts, assertions, obligations, exclusions: inputs.summary.targetExclusions,
    profiles: inputs.certificationProfiles }
}

/** Compare the complete independently held file, before reading results. */
export function assertStage6Scope(candidate, root = REPO_ROOT) {
  const { scope } = stage6ProductTrace(root)
  check(isDeepStrictEqual(scope, candidate), 'product inventory differs from reviewed inputs')
}

// Require actual test calls. In particular, text in a comment, helper name
// or unrelated sibling test cannot stand in for a reviewed assertion. A
// conditional suite or alias is part of the evidence boundary as well.
function traceSource(path, source) {
  const ts = createRequire(import.meta.url)('typescript')
  const file = ts.createSourceFile(path, source.replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true)
  if (file.parseDiagnostics.length) throw new Error('syntax error ' + path)
  const aliases = new Map([['it', 'it'], ['test', 'test'], ['describe', 'describe']])
  const text = node => node.getText(file)
  const line = node => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
  const rows = []
  function declare(node) {
    if (ts.isIdentifier(node)) return aliases.get(node.text)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression
      if (['skipIf', 'runIf', 'each'].includes(method.name.text)) {
        const parent = declare(method.expression)
        if (parent) return parent + '.' + method.name.text + '(' + node.arguments.map(text).join(',') + ')'
      }
    }
    if (ts.isPropertyAccessExpression(node) && ['skip', 'only', 'concurrent', 'sequential'].includes(node.name.text)) {
      const parent = declare(node.expression)
      if (parent) return parent + '.' + node.name.text
    }
  }
  function visit(node, guards) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const alias = declare(node.initializer)
      if (alias) aliases.set(node.name.text, alias)
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      const descriptor = declare(node.expression)
      if (descriptor?.startsWith('describe')) {
        if (descriptor !== 'describe') guards = [...guards, descriptor]
      } else if (descriptor && ts.isStringLiteralLike(node.arguments[0])) {
        const conditions = descriptor.includes('.') ? [...guards, descriptor] : [...guards]
        const assertions = []
        function inspect(child) {
          if (ts.isCallExpression(child)) {
            const call = text(child.expression)
            if (/^(?:expect|assert)(?:[.(]|$)/u.test(call) || ['expectFailure', 'expectOk', 'expectDenied'].includes(call)) {
              assertions.push({ line: line(child), hash: sha256(text(child)) })
              return
            }
            if (call.endsWith('.skip')) conditions.push(call + '()')
          }
          ts.forEachChild(child, inspect)
        }
        for (const arg of node.arguments.slice(1)) inspect(arg)
        rows.push({ title: node.arguments[0].text, line: line(node), conditions, assertions,
          digest: sha256(JSON.stringify([conditions, text(node)])) })
      }
    }
    ts.forEachChild(node, child => visit(child, guards))
  }
  visit(file, [])
  return rows
}

function traceDeclarations(root, path) {
  return traceSource(path, readFileSync(join(root, path), 'utf8'))
}

function caseAssertion(cases, id, index) {
  const item = cases.get(id)
  const actual = item?.verification.assertions[index]
  check(Number.isInteger(index) && actual, 'missing assertion ' + id + '#' + index)
  return { caseId: id, index, stage: item.verification.implementation_stage,
    assertionSha256: sha256(JSON.stringify(actual)), status: 'NOT_RUN' }
}

function assertionRef(cases, row) {
  const ref = caseAssertion(cases, row.caseId, row.ordinal - 1)
  check(ref.assertionSha256 === (row.assertionSha256 ?? row.sha256), 'ordinal drift ' + row.caseId)
  return ref
}

function witnessKey(path, title) {
  return path + '\0' + title
}

// Two parity checks have the same literal title. Each belongs to a
// different feature guard and exercises a different filesystem method.
function sameDeclaration(entry, row) {
  return entry.title === row.title && (!row.branch || entry.conditions[0] === row.branch)
}

function observationKey(path, row) {
  return witnessKey(path, row.title) + (row.branch ? '\0' + row.branch : '')
}

// Canonical relative path: a spelling with empty, '.' or '..' segments may
// still resolve to the same file but is never the same registered identity.
function checkTestPath(testFile) {
  check(/^tests\/[\w./-]+$/u.test(testFile) && testFile.split('/').every(segment =>
    segment !== '' && segment !== '.' && segment !== '..'), 'invalid test path')
}

// Pin the reviewed checks separately from the digest of the entire live
// declaration. New adjacent checks can be added without relabelling a test.
// Delegated cases without an inline assertion pin the exact invocation.
// A rebind item is located by file and title alone: the branch must equal
// the registered value exactly and the proof the complete ordered group —
// a key mismatch is drift, never a downgrade to member checking.
export function assertStage6Declaration(observation, root = REPO_ROOT) {
  const { testFile, declarationSha256, conditions, proof } = observation
  checkTestPath(testFile)
  const matches = traceDeclarations(root, testFile).filter(entry => sameDeclaration(entry, observation))
  const rebind = rebinds.find(entry => entry.testFile === testFile && entry.title === observation.title)
  check(matches.length === 1 && matches[0].digest === declarationSha256 &&
    isDeepStrictEqual(matches[0].conditions, conditions) && Array.isArray(proof) &&
    (proof.length > 0 || !matches[0].assertions.length) && proof.every(claim =>
      matches[0].assertions.some(current => isDeepStrictEqual(current, claim))) &&
    (!rebind || ((rebind.branch ?? undefined) === (observation.branch ?? undefined) &&
      declarationSha256 === rebind.digest &&
      isDeepStrictEqual(proof.map(claim => claim.hash), rebind.current))), 'declaration drift ' + testFile)
}

// Three frozen rows were reviewed against declarations a later commit
// updated: the worktree confirmation gained an AbortSignal argument and two
// LSP queries now surface a structured rejection code. The frozen inputs keep
// the original checks untouched; each rebind below pins the file, title and
// conditions plus the exact declaration digests and the complete assertion
// groups on both sides of the change. The previous side is re-parsed from the
// pinned commit, so a rejection-code rewrite is recorded textually and never
// treated as an equivalent execution path.
const rebinds = [
  {
    testFile: 'tests/client-worktree.spec.tsx',
    title: 'sends the access chosen for each selected row',
    conditions: [],
    commit: '5304f484bf607af554eb7e8f5f345d2b9d213618',
    previousDigest: 'a871d197c9d6d118705adf268bec274dcec5b8c7abc967183d12032e0c0747a2',
    digest: 'c60c1445d30514c300a821980d4f2902abc8f77763f3e30a37b75a220afec9ea',
    previous: [
      'f7749f1489792ad7487900539af01109f750eda0fbec8a42231e90f485721918',
      '2a0900e84bfc820000d0ac70f041330fccf1c44a96236482d5f0dd86efb12604',
    ],
    current: [
      'f7749f1489792ad7487900539af01109f750eda0fbec8a42231e90f485721918',
      'd9791b7515270033e6ce7c202de81f91039816e2e2dbee691322f07b9e926464',
    ],
  },
  {
    testFile: 'tests/lsp-workspaces.e2e.ts',
    title: 'initializes and pools real stdio servers independently for the primary and additional roots',
    conditions: [],
    commit: '5304f484bf607af554eb7e8f5f345d2b9d213618',
    previousDigest: 'a154ef9c768fdf5e3c87c6c696e972fda22441635cc7a138add901f53472c5fe',
    digest: '7956768af9edd25baf5bfa5323902219384a1f4001178b29e6ff838d7fab95ea',
    previous: [
      '766822941f80faf1affe6de94509fc5cd679fb87e148868f22b94b74019e4e13',
      'a155d3eab7542095e09a13ae91651c932c605080089c92d0579e0f609f281efd',
    ],
    current: [
      '766822941f80faf1affe6de94509fc5cd679fb87e148868f22b94b74019e4e13',
      '0b814d127163db25578cb4abc06c85113ec9ed76ff0fdd7972cbd9184b5c1abd',
    ],
  },
  {
    testFile: 'tests/lsp-workspaces.e2e.ts',
    title: 'does not route a redirected root to its new target',
    conditions: ["it.skipIf(process.platform !== 'win32' && symlinkUnsupportedReason() !== undefined)"],
    commit: '5304f484bf607af554eb7e8f5f345d2b9d213618',
    previousDigest: '2352d77fe45d79a43df1470891dc04d6faf961eb5ada8d4a474cd06e04fe9890',
    digest: '5b8787a877fa31e1eda0f7fc56802b59cca182b8a9c1e52403decbb8e770662a',
    previous: ['65c19e4237168c80e22b3c5568ddc78f8ec6cd789a165d1bb0424063d415aab0'],
    current: ['4cd70d2bd14b528698da5fa9244cfdc080bb3f7b3296fb42274ba894e7cee307'],
  },
]

// A frozen row keeps the reviewed checks of the previous declaration. A
// registered rebind always runs for its row: the exact declaration digests
// on both sides are approved first, then conditions and the complete
// assertion groups. Anything else stays a failure, so a partial or drifted
// group can never bind.
function rebindGroup(root, testFile, row, current) {
  const rebind = rebinds.find(entry => entry.testFile === testFile && entry.title === row.title &&
    (entry.branch ?? undefined) === (row.branch ?? undefined))
  if (!rebind) return undefined
  const label = testFile + ' ' + row.title
  check(current.digest === rebind.digest, 'unreviewed declaration revision ' + label)
  const source = execFileSync('git', ['-C', root, 'show', rebind.commit + ':' + testFile],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const previous = traceSource(testFile, source).filter(entry => sameDeclaration(entry, row))
  check(previous.length === 1 && previous[0].digest === rebind.previousDigest,
    'unproven previous declaration ' + label)
  check(isDeepStrictEqual(current.conditions, rebind.conditions) &&
    isDeepStrictEqual(previous[0].conditions, rebind.conditions), 'rebind conditions changed ' + label)
  check(isDeepStrictEqual(row.checks, rebind.previous) &&
    rebind.previous.every(hash => previous[0].assertions.some(assertion => assertion.hash === hash)),
    'incomplete rebind group ' + label)
  check(rebind.current.every(hash => current.assertions.some(assertion => assertion.hash === hash)),
    'reviewed assertion changed ' + label)
  return rebind.current
}

/** Re-validate one frozen row through its reviewed rebind: the same path,
 * title and conditions must select exactly one live declaration, the stored
 * checks must equal the complete previous group, and both declaration
 * digests are proven — the previous side against the pinned commit. */
export function assertStage6Rebind(row, root = REPO_ROOT) {
  const { testFile, title } = row
  checkTestPath(testFile)
  const matches = traceDeclarations(root, testFile).filter(entry => sameDeclaration(entry, row))
  check(matches.length === 1, 'missing or duplicate test ' + testFile + ' ' + title)
  const [current] = matches
  check(isDeepStrictEqual(row.conditions ?? [], current.conditions), 'test condition changed ' + testFile + ' ' + title)
  const group = rebindGroup(root, testFile, row, current)
  check(group, 'no reviewed rebind ' + testFile + ' ' + title)
  return {
    declarationSha256: current.digest, conditions: current.conditions,
    proof: group.map(hash => current.assertions.find(assertion => assertion.hash === hash)),
  }
}

function observations(root, table, cases, declarations, observed) {
  for (const [testFile, rows] of Object.entries(table)) {
    checkTestPath(testFile)
    if (!declarations.has(testFile)) declarations.set(testFile, traceDeclarations(root, testFile))
    for (const row of rows) {
      const id = observationKey(testFile, row)
      const label = testFile + ' ' + row.title
      const matches = declarations.get(testFile).filter(entry => sameDeclaration(entry, row))
      check(matches.length === 1 && !observed.has(id), 'missing or duplicate test ' + label)
      const [current] = matches
      check(isDeepStrictEqual(row.conditions ?? [], current.conditions), 'test condition changed ' + label)
      const proof = []
      if (row.delegation) {
        check(!row.checks && current.digest === row.delegation, 'delegated check changed ' + label)
      } else {
        // Three governance checks gained explicit observation logging
        // during remediation. Keep the exact callback and check paired.
        let checks = row.checks
        if (row.versions) {
          check(!checks && Object.keys(row.versions).length === 2 && Object.hasOwn(row.versions, current.digest),
            'unreviewed governance revision ' + label)
          checks = [row.versions[current.digest]]
        }
        check(checks?.length && new Set(checks).size === checks.length, 'missing reviewed checks ' + label)
        // A registered rebind always runs: the exact declaration digests on
        // both sides are approved before any assertion is looked up, so old
        // assertion text lingering in an unreachable branch cannot stand in.
        const resolved = rebindGroup(root, testFile, row, current) ?? checks
        for (const hash of resolved) {
          const found = current.assertions.find(assertion => assertion.hash === hash)
          check(found, 'reviewed assertion changed ' + label)
          proof.push(found)
        }
      }
      const focus = Object.entries(row.focus).flatMap(([caseId, indices]) =>
        indices.map(index => caseAssertion(cases, caseId, index)))
      check(row.seen?.trim() && focus.length > 0, 'missing behavior review ' + label)
      observed.set(id, {
        testFile, title: row.title, line: current.line, conditions: current.conditions,
        ...(row.branch ? { branch: row.branch } : {}),
        declarationSha256: current.digest, proof, behavior: row.seen, focus,
        contextOnly: row.contextOnly === true, status: 'NOT_RUN',
      })
    }
  }
}

// The six feature entries use search terms in the frozen migration, not
// export names. Keep the original term and point to the actual interface.
// In particular, remote.git has no corresponding feature entry at all.
const featureAnchors = {
  'files.ts': {
    FILES: 'createFilesFeature', search: 'FilesFeature.search', preview: 'FilesFeature.openPreview',
    list: 'FilesFeature.list', read: 'FilesFeature.read', stat: 'FilesFeature.stat', watch: 'FilesFeature.watch',
    tree: 'FilesFeature.treeState', identity: 'fileNodeIdentity', browser: 'FilesFeature.openTarget',
  },
  'context.ts': {
    instructions: 'createInstructionMessage', skills: 'createSkillsFeature', lsp: 'createLspRouter',
    topology: 'buildTopologyContribution', provenance: 'KnownRootProvenance',
    isolation: 'ContextSessionSelector', context: 'createContextFeature',
  },
  'worktrees.ts': {
    worktrees: 'createWorktreesFeature', discovery: 'WorktreeInventoryPort.discover', sidecar: 'WorktreeSidecarStore',
    cleanup: 'WorktreeFeature.cleanup', ownership: 'WorktreeCleanupIdentity', prompt: 'WorktreeFeature.prompt',
    git: 'WorktreeInventoryPort',
  },
  'review.ts': {
    review: 'createAutoReviewFeature', context: 'buildReviewContext', fingerprint: 'assertReviewContextCurrent',
    release: 'isAutoReviewRelease', settings: 'normalizeAutoReviewSettings', loader: 'ReviewLoaderPort',
    close: 'AutoReviewFeature.close',
  },
  'ops.ts': {
    ops: 'createOpsCompatibilityFeature', settings: 'OpsFeature.updateSettings', guard: 'OpsFeature.guardBeforeBody',
    token: 'OpsFeature.checkToken', activity: 'OpsFeature.observeActivity', close: 'OpsFeature.close',
    compatibility: 'opsCompatibilityRelease',
  },
  'remote.ts': {
    remote: 'createRemoteFeature', manifest: 'parseRemoteManifest', hostkey: 'RemoteFeature.scanHostKeys',
    copy: 'RemoteFeature.remoteCopy', bash: 'RemoteFeature.remoteBash', transport: 'RemoteTransportPort',
    windows: 'createWindowsInitiatorManager', git: null,
  },
}

function symbolLines(root, path, symbols) {
  const ts = createRequire(import.meta.url)('typescript')
  const declared = new Map()
  const seen = new Set()
  function scan(modulePath) {
    if (seen.has(modulePath)) return
    seen.add(modulePath)
    const source = readFileSync(join(root, modulePath), 'utf8')
    const file = ts.createSourceFile(modulePath, source, ts.ScriptTarget.Latest, true)
    function record(node, prefix = '') {
      if (node && ts.isIdentifier(node)) {
        declared.set(prefix + node.text, { path: modulePath, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 })
      }
    }
    for (const node of file.statements) {
      if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const entry of node.exportClause.elements) record(entry.name)
      } else if (ts.isExportDeclaration(node) && !node.exportClause && node.moduleSpecifier?.text?.startsWith('./')) {
        const relative = node.moduleSpecifier.text
        check(!relative.includes('..'), 'unexpected re-export ' + modulePath)
        scan(posix.join(posix.dirname(modulePath), relative))
      } else if (node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
        if (ts.isVariableStatement(node)) {
          for (const entry of node.declarationList.declarations) record(entry.name)
        } else {
          record(node.name)
          const type = ts.isTypeAliasDeclaration(node) ? node.type : node
          const shape = ts.isTypeReferenceNode(type) && type.typeName.getText(file) === 'Readonly'
            ? type.typeArguments[0] : type
          for (const member of shape.members ?? []) {
            if (ts.isMethodSignature(member)) record(member.name, node.name.text + '.')
          }
        }
      }
    }
  }
  scan(path)
  const aliases = path.startsWith('packages/features/src/') ? featureAnchors[posix.basename(path)] : undefined
  if (aliases) check(isDeepStrictEqual(Object.keys(aliases), symbols), 'feature labels drift ' + path)
  return symbols.map(label => {
    const name = aliases ? aliases[label] : label
    if (name === null) return { label, name, relation: 'no-export', reason: '远端入口没有独立 Git 导出，Git 清点归本地 Worktree。' }
    check(declared.has(name), 'missing export ' + path + ' ' + name)
    return { label, name, relation: aliases ? 'feature-anchor' : 'export', ...declared.get(name) }
  })
}

function historicalInputs(root) {
  const { cases, stage } = registry(root)
  const migration = read(root, 'scripts/acceptance/entry-migration.json',
    '3472a97f9a5e1812ed2a4bd7e303a227437ad0b9863c48db3838b4e4b6a3dbef')
  check(migration.historicalCommit === HISTORICAL_COMMIT, 'wrong signed tree')
  const byId = new Map(cases.map(item => [item.id, item]))
  return { root, byId, migration, stages: stage.stagePlan.stages, declarations: new Map(), observed: new Map() }
}

function relation(observation, original) {
  const adjacent = observation.contextOnly || !observation.focus.some(ref =>
    ref.caseId === original.caseId && ref.index === original.index)
  return adjacent ? 'context-only' : 'partial'
}

// The two platform changes in e4a9bbe5 and the split recorded by 24cfec3b
// require different observations. The old Windows-unsupported assertion is
// not an alias for a foreign-platform rejection or for native Windows.
const revisions = {
  'RT-SQLITE-01': {
    previous: 'rejects incompatible compatibility vectors and platform capability gaps',
    replacement: [
      'rejects incompatible compatibility vectors and foreign platforms',
      'refuses loose modes and symlinked database directories',
    ],
    boundary: 'Windows 对照 Linux，其他系统对照 Windows，异平台应缺能力。目录模式与链接仅在 POSIX 测。Windows DACL、自动 sidecar 和重开另取 RT-CREATE-01。',
  },
  'RT-IPC-02': {
    previous: 'reports host restriction and fails closed on Windows or mismatched platforms',
    replacement: ['reports host restriction and fails closed on foreign platforms'],
    boundary: '逐个异平台拒绝监听和连接。Windows 本机另验命名管道双向认证。POSIX 受限子进程条件跳过不计实测。',
  },
}

// Only the three exact skipped mappings from the earlier run. Other
// associations of PLAT-017 with feature tests are not WSL observations.
const skipped = {
  'ACC-CORE-052': ['src/roots.ts', 'Linux 真 ext4 与 DSH_EXT4_ACCEPTANCE。重挂与重复 UUID 另需 DSH_DUPLICATE_EXT4。'],
  'ACC-CORE-053': ['src/roots.ts', 'Windows NTFS 实卷、完整对象标识与 USN，另验 junction 和大小写旧拼写。'],
  'ACC-PLAT-017': ['src/remote/initiator/wsl-deployment.ts', 'windows-2025 的实际 WSL 发行版枚举与缺失拒绝，不替代 B/C 切换及实机 SSH。'],
}

function priorSkip(row) {
  if (skipped[row.caseId]?.[0] !== row.sourcePath) return {}
  return {
    historicalLimitation: {
      report: 'docs/reports/2026-12-25-stage-6-remediation.md',
      run: '2026-12-25T11-55-28-363Z-30964',
      result: 'SKIPPED',
      outstanding: skipped[row.caseId][1],
    },
  }
}

function traceReferences(input) {
  const { root, byId, migration, stages, declarations, observed } = input
  observations(root, read(root, 'scripts/stage6-trace/observations.json',
    'ce57bcf6b8623d20a408e7d2112ce2bda6a513a3e6d828722ffb65ca1e2bac1c'), byId, declarations, observed)
  const seen = new Set()
  function locate(path, title) {
    const key = witnessKey(path, title)
    const row = observed.get(key)
    check(row, 'unreviewed reference ' + path + ' ' + title)
    seen.add(key)
    return row
  }
  const additions = migration.additions.map(item => ({
    ...item,
    exports: symbolLines(root, item.targetEntry, item.targetSymbols),
    tests: item.targetTestNames.map(title => locate(item.targetTestPath, title)),
    // Each association must still be checked against the original case.
    responsibilities: item.caseIds.map(id => ({
      caseId: id, stage: byId.get(id).verification.implementation_stage,
      indices: byId.get(id).verification.assertions.map((_, index) => index), status: 'NOT_RUN',
    })),
  }))
  const shared = []
  const runtime = []
  const native = []
  for (const [stage, plan] of Object.entries(stages)) {
    for (const row of plan.dueAssertions ?? []) {
      const entry = additions.find(candidate => candidate.targetEntry === row.entry)
      check(entry?.caseIds.includes(row.caseId) && entry.targetTestNames.includes(row.testName), 'shared entry drift ' + row.caseId)
      const observation = locate(entry.targetTestPath, row.testName)
      const original = assertionRef(byId, row)
      shared.push({ stage, ...row, original, observation, relation: relation(observation, original) })
    }
    for (const row of plan.runtimeObligations ?? []) {
      const revision = revisions[row.id]
      if (revision) check(revision.replacement.every(name => row.testNames.includes(name)), 'lost split ' + row.id)
      runtime.push({ stage, ...row, references: row.testNames.map(title => locate(row.testFile, title)),
        ...(revision ? { revision: structuredClone(revision) } : {}) })
    }
    for (const row of plan.nativeObservations ?? []) {
      check(runtime.some(entry => entry.id === row.obligation && entry.stage === stage), 'unknown native obligation ' + row.obligation)
      const observation = locate(row.testFile, row.title)
      const original = assertionRef(byId, row.relatedAssertion)
      native.push({ stage, ...row, original, observation, relation: relation(observation, original) })
    }
  }
  const resolved = migration.mappings.filter(row => row.testNameStatus === 'resolved').map(row => ({
    ...row, ...priorSkip(row), observation: locate(row.targetTestPath, row.targetTestName),
  }))
  check(seen.size === observed.size && observed.size === 475, 'unused or missing reviewed behavior')
  check(additions.length === 29 && shared.length === 137 && native.length === 43 && resolved.length === 330 &&
    runtime.length === 33 && runtime.reduce((total, row) => total + row.references.length, 0) === 251, 'trace partition')
  return { additions, shared, runtime, native, resolved }
}

/** Static links only. A source-level relation never changes a run status.
 * Retain each association even when multiple stages cite one declaration. */
export function stage6ReferenceTrace(root = REPO_ROOT) {
  return traceReferences(historicalInputs(root))
}

// Preserve the exact historical blob or directory, including directory
// references whose registered spelling ends in '/'. Look up the whole tree
// once. The current checkout is never substituted for the signed origin.
function historicalRows({ root, migration, byId }) {
  const listing = execFileSync('git', ['-C', root, 'ls-tree', '-r', '-t', '-z', HISTORICAL_COMMIT],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const entries = new Map()
  for (const record of listing.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    const [, type, object] = record.slice(0, tab).split(' ')
    entries.set(record.slice(tab + 1), { commit: HISTORICAL_COMMIT, type, object })
  }
  const keys = new Set()
  const rows = migration.mappings.map((row, index) => {
    const key = witnessKey(row.caseId, row.sourcePath)
    const origin = entries.get(row.sourcePath.replace(/\/$/u, ''))
    check(origin && !keys.has(key), 'missing historical object or duplicate association ' + row.sourcePath)
    keys.add(key)
    const item = byId.get(row.caseId)
    const responsibility = item.verification.assertions.map((_, ordinal) => caseAssertion(byId, item.id, ordinal))
    return { ...row, index, origin, responsibility, statusNow: 'NOT_RUN' }
  })
  check(rows.length === 1218 && new Set(rows.map(row => row.sourcePath)).size === 291 &&
    rows.filter(row => row.status === 'retained').length === 674 &&
    rows.filter(row => row.status === 'migrated').length === 544, 'history denominator')
  return rows
}

function nonTestReferences(root, rows) {
  const sources = read(root, 'scripts/stage6-trace/sources.json',
    'f32dea345e621257bc9063cc4e3e7df2b7df7b83828a4ed3a13e29ecc4fee513')
  const sites = new Map()
  const sourceOnly = rows.filter(row => row.testNameStatus === 'not-applicable')
  for (const [path, source] of Object.entries(sources)) {
    const required = sourceOnly.filter(row => row.targetEntry === path)
    check(required.length && isDeepStrictEqual(new Set(Object.keys(source.focus)), new Set(required.map(row => row.caseId))),
      'source associations drift ' + path)
    const content = readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n')
    const lines = content.split('\n')
    const anchor = source.field ? JSON.stringify(source.field) + ':' : source.anchor
    const positions = []
    if (source.field) check(Object.hasOwn(JSON.parse(content), source.field), 'missing registered field ' + path)
    for (const [index, line] of lines.entries()) {
      if (source.field ? line.startsWith('  ' + anchor) : line.trim().startsWith(anchor)) positions.push(index + 1)
    }
    check(anchor && source.seen.trim() && positions.length === 1, 'missing or ambiguous source anchor ' + path)
    sites.set(path, { path, anchor, line: positions[0], sourceSha256: sha256(content), behavior: source.seen })
  }
  check(sites.size === 50 && sourceOnly.length === 114, 'source denominator')
  return sourceOnly.map(row => {
    const site = sites.get(row.targetEntry)
    check(site && row.targetTestPath === null && row.targetTestName === null, 'source is not a test ' + row.sourcePath)
    const focus = sources[site.path].focus[row.caseId].map(index => row.responsibility[index])
    check(focus.every(Boolean), 'invalid source assertion ' + site.path)
    return { ...row, site, focus, relationNow: focus.length ? 'source-reference' : 'context-only' }
  })
}

/** A non-test reference may identify a rule, a configuration, or a port.
 * It cannot supply a missing test result or discharge a case. */
export function stage6SourceTrace(root = REPO_ROOT) {
  const input = historicalInputs(root)
  const origins = historicalRows(input)
  return { origins, sourceOnly: nonTestReferences(root, origins) }
}

// One target can replace several historical paths. Review the target once,
// retain every original association and never infer a match from a path.
function unnamedTests(input, rows) {
  const { root, byId, declarations, observed } = input
  const tables = read(root, 'scripts/stage6-trace/history.json',
    '797f64981dabe4d68886f87100171fdc254e8210864b605ffc78ee8eed03aae3')
  const links = new Map()
  let declarationsReviewed = 0
  for (const [path, table] of Object.entries(tables)) {
    const registered = rows.filter(row => row.testNameStatus === 'unresolved' && row.targetTestPath === path)
    check(registered.length && isDeepStrictEqual(new Set(registered.map(row => row.caseId)),
      new Set(Object.keys(table.associations))), 'unreviewed historical association ' + path)
    observations(root, { [path]: table.observations.filter(row => !row.reference) }, byId, declarations, observed)
    const reviewed = table.observations.map(row => observed.get(row.reference
      ? witnessKey(path, row.reference) : observationKey(path, row)))
    check(reviewed.length && reviewed.every(Boolean) && new Set(reviewed).size === reviewed.length,
      'missing or repeated historical observation ' + path)
    declarationsReviewed += reviewed.length
    for (const [caseId, indices] of Object.entries(table.associations)) {
      const related = reviewed.flatMap((entry, index) =>
        !entry.contextOnly && entry.focus.some(ref => ref.caseId === caseId) ? [index] : [])
      check(isDeepStrictEqual(related, indices), 'changed historical focus ' + path + ' ' + caseId)
      // Empty indices retain the reviewed file context, with no assertion
      // credited. A link in a different file never repairs this one.
      // When a file also contains a partial match, retain its explicit
      // context-only neighbors (e.g. the recovery budget) without credit.
      const tests = indices.length
        ? reviewed.filter(entry => entry.focus.some(ref => ref.caseId === caseId))
        : reviewed
      links.set(witnessKey(path, caseId), tests)
    }
  }
  check(Object.keys(tables).length === 161 && links.size === 740 && declarationsReviewed === 570 &&
    observed.size === 908, 'historical test partition')
  return links
}

/** Project all 1,218 source associations in the original order. Static
 * overlap is only a review pointer. Keep every assertion due, even when
 * each has a related check, and preserve the signed testNameStatus. */
export function stage6HistoryTrace(root = REPO_ROOT) {
  const input = historicalInputs(root)
  const rows = historicalRows(input)
  traceReferences(input)
  const sources = new Map(nonTestReferences(root, rows).map(row => [row.index, row]))
  const unnamed = unnamedTests(input, rows)
  return rows.map(row => {
    const item = input.byId.get(row.caseId)
    const obligation = {
      title: item.title, level: item.evidence.level, scope: item.evidence.scope,
      preconditions: item.verification.preconditions, assertions: item.verification.assertions,
    }
    const source = sources.get(row.index)
    if (source) return { ...source, obligation }
    const tests = row.testNameStatus === 'resolved'
      ? [input.observed.get(witnessKey(row.targetTestPath, row.targetTestName))]
      : unnamed.get(witnessKey(row.targetTestPath, row.caseId))
    check(tests?.length && tests.every(Boolean), 'missing reviewed history ' + row.index)
    const focus = row.responsibility.filter(ref => tests.some(test => relation(test, ref) === 'partial'))
    return {
      ...row, ...priorSkip(row), obligation, tests, focus,
      relationNow: focus.length ? 'partial' : 'context-only',
    }
  })
}
