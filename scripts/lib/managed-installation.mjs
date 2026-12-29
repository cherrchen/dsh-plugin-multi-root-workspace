/**
 * Private management process. The deployment authority owns the independently
 * verified approval and the live old-writer exclusion. Neither is read from the
 * distribution, profile settings, process arguments, or a panel request.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs'
import { release, type } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { MAX_EVIDENCE_BYTES, readBounded, sha256 } from './acceptance-evidence.mjs'
import { CATALOG_FILE, canonicalJson, stableJson } from './capability-catalog.mjs'
import { certificationFlagsDigest, gitIdentity } from './certification.mjs'
import { inspectTarball } from './packed-lifecycle.mjs'
import { fileSha256 } from './pack.mjs'

export const launcher = 'lib/authority-launcher.js'
const names = ['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace']
const digest = /^[0-9a-f]{64}$/u
function refuse() { throw new Error('installation-continuity-unknown') }

// Neutral LC-1 disclosure for every trusted operator confirmation: standing
// exceptions regardless of which action is being confirmed. The removal
// prompts prepend the action-specific scope sentence below.
const lc1Notice = '本 Host 保护未生效或被宿主强制全部撤除后，独立原生 Full 可能写入仍登记为只读的目录，其他 Host 的保护不变。' +
  '已准入操作可稍后完成，已启动进程和旧终端后续命令保留原权限，回收需结束或重建。'
const lc1RemovalNotice = '卸载范围为此 Profile 与 Store 的关联运行；须先停止新准入并核验退役，不删除共享授权。' + lc1Notice
const lc1ReinstallNotice = '重装不会自动恢复授权。' + lc1Notice

function identity(path, directory) {
  const entry = lstatSync(path, { bigint: true })
  if (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n) refuse()
  return [entry.dev, entry.ino, entry.birthtimeNs, entry.ctimeNs, entry.size, entry.mode].join(':')
}

// Pin every file and its parents before reading the installed bytes. A change
// between the initial scan and import must not become the new trusted state.
export async function verifyInstalledDistribution({ directory, tarball, artifact, evidencePin }) {
  try {
    if (!names.includes(evidencePin.packageName) || !evidencePin.version ||
      typeof artifact !== 'string' || !digest.test(artifact) ||
      realpathSync.native(directory) !== directory || realpathSync.native(tarball) !== tarball) refuse()
    const archive = identity(tarball, false)
    if (await fileSha256(tarball) !== artifact) refuse()
    const expected = await inspectTarball(tarball)
    if (expected.sha256 !== artifact || !expected.files.some(row => row.path === launcher) ||
      !expected.files.some(row => row.path === 'package.json')) refuse()
    const pins = new Map()
    const pin = (path, folder) => {
      if (!pins.has(path)) pins.set(path, { folder, stamp: identity(path, folder) })
    }
    pin(directory, true)
    for (const row of expected.files) {
      const parts = row.path.split('/')
      let path = directory
      for (const [index, part] of parts.entries()) {
        if (!part || part === '..' || part === '.' || part.includes('\\')) refuse()
        path = join(path, part)
        pin(path, index < parts.length - 1)
      }
    }
    const current = () => {
      try {
        if (realpathSync.native(directory) !== directory || realpathSync.native(tarball) !== tarball ||
          identity(tarball, false) !== archive) return false
        for (const [path, { folder, stamp }] of pins) if (identity(path, folder) !== stamp) return false
        return true
      } catch { return false }
    }
    for (const [path, { folder }] of pins) {
      if (!folder) continue
      const dir = opendirSync(path)
      try {
        for (let item = dir.readSync(); item; item = dir.readSync()) {
          if (!pins.has(join(path, item.name))) refuse()
        }
      } finally { dir.closeSync() }
    }
    for (const row of expected.files) {
      const path = join(directory, row.path)
      const info = lstatSync(path)
      const mode = process.platform === 'win32' ? (info.mode & 0o200 ? 0o644 : 0o444) : info.mode & 0o7777
      if (info.size !== row.size || mode !== row.mode || (row.path === 'package.json' && row.size > 1024 * 1024) ||
        await fileSha256(path) !== row.sha256) refuse()
    }
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    if (manifest.name !== evidencePin.packageName || manifest.version !== evidencePin.version || !current()) refuse()
    return { current, entry: pathToFileURL(join(directory, launcher)).href }
  } catch { return refuse() }
}

async function confirmTerminal(action, details, signal) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || signal.aborted) return false
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  prompt.once('SIGINT', cancel)
  prompt.once('close', cancel)
  try {
    const code = randomUUID().slice(0, 8)
    const answer = await prompt.question(JSON.stringify({ action, ...details }) +
      '\n确认本次操作请输入 ' + code + '，其他输入取消。\n> ', { signal: AbortSignal.any([signal, controller.signal]) })
    return !signal.aborted && !controller.signal.aborted && answer === code
  } catch { return false }
  finally { prompt.close() }
}

/**
 * Run in an isolated management process, with the trusted deployment service
 * already attached. Inspection must cover the exact Host, program, arguments,
 * patch, installed package, certification approvals and exclusive writer policy.
 */
export async function manageInstalledProfile(deployment, action, budget) {
  action = Object.freeze({ ...action })
  budget = Object.freeze({ ...budget })
  if (!['install', 'recover', 'open', 'console'].includes(action.kind) || budget.signal.aborted) refuse()
  const remaining = Math.ceil(budget.deadlineMonoMs - performance.now())
  if (!Number.isSafeInteger(remaining) || remaining <= 0) refuse()
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(Math.min(remaining, 2147483647))])
  // Pin the four management ports before the first await, including absence.
  // A swapped method is never invoked; each captured identity keeps the
  // original receiver for the whole handoff.
  const { inspect, readVerifiedCatalog, authorize, desiredEnhancedVersion } = deployment
  const attached = () => deployment.inspect === inspect && deployment.readVerifiedCatalog === readVerifiedCatalog &&
    deployment.authorize === authorize && deployment.desiredEnhancedVersion === desiredEnhancedVersion
  if (!attached()) refuse()
  const approved = structuredClone(inspect.call(deployment))
  if (!attached() || !approved || !approved.evidencePin || ![approved.exclusion, approved.install, approved.artifact,
    approved.program, approved.coreDigest, approved.overlayDigest].every(v => typeof v === 'string' && digest.test(v))) refuse()
  const { dir, host, root, legacyRoot, endpointDirectory, config, health, maxAdditionalRoots,
    entry, args = [], execArgv = [], program, evidencePin, enhancedEvidencePin, install, artifact, coreDigest, overlayDigest, exclusion } = approved
  const media = await verifyInstalledDistribution(approved)
  // Loss of continuity is sticky: once a swap or drift is observed this
  // management call never trusts the deployment again, even if it returns.
  let valid = true
  const current = () => {
    if (!valid) return false
    try {
      if (!attached()) {
        valid = false
        return false
      }
      const same = media.current() && isDeepStrictEqual(inspect.call(deployment), approved)
      // Monotone latch: a reentrant callback may already have observed loss.
      if (!same || !attached()) valid = false
    } catch { valid = false }
    return valid
  }
  if (signal.aborted || !current()) refuse()
  const api = await import(media.entry)
  if (signal.aborted || !current()) refuse()
  // Invoke a pinned management method once on the original receiver. A throw
  // during the call latches the handoff closed, and the returned value is only
  // honoured while continuity still holds after the call — a callback that
  // reintroduces the original port afterwards never reopens it.
  const pinnedCall = (method, ...args) => {
    if (!current() || typeof method !== 'function') return
    try {
      const value = method.call(deployment, ...args)
      return current() ? value : undefined
    } catch { valid = false; return undefined }
  }
  // The first verified read fixes the catalog for the whole handoff. A reader
  // that returns different bytes, throws or is swapped latches the loss.
  let stable
  const readCatalog = () => {
    if (!valid) return undefined
    try {
      if (!attached() || typeof readVerifiedCatalog !== 'function') refuse()
      const value = readVerifiedCatalog.call(deployment)
      if (!valid || !attached() || (stable !== undefined && value !== stable)) refuse()
      if (stable === undefined && typeof value === 'string') stable = value
      return value
    } catch {
      valid = false
      return undefined
    }
  }
  if (api.inspectHostProgram(entry, args, execArgv) !== program || !current()) refuse()
  const catalog = readCatalog()
  if (typeof catalog !== 'string' || !current()) refuse()
  api.verifyInstalledModes(evidencePin, enhancedEvidencePin, catalog, { host, artifact, coreDigest })
  if (signal.aborted || !current()) refuse()
  // A transient program or catalog change, a throwing callback or any other
  // continuity failure latches the whole handoff closed — not just this call.
  const reinspect = () => {
    if (!current()) return undefined
    try {
      if (api.inspectHostProgram(entry, args, execArgv) !== program || readCatalog() !== catalog || !current()) {
        valid = false
        return undefined
      }
      return { program, evidencePin, enhancedEvidencePin, install, artifact, coreDigest, overlayDigest, exclusion }
    } catch { valid = false; return undefined }
  }
  const common = { host, root, legacyRoot, endpointDirectory, config, health, maxAdditionalRoots, inspect: reinspect, budget }
  const openSupervisor = () => api.openInstalledSupervisor({ ...common, dir, entry, args, execArgv,
    readVerifiedCatalog: readCatalog,
    ...(enhancedEvidencePin && {
      desiredEnhancedVersion: () => pinnedCall(desiredEnhancedVersion, dir, host),
      confirmRestart: async ({ profile, version, expires, mode }) => current() && await confirmTerminal('restart',
        { host, install, profile: profile.id, run: profile.run, mode, version, expires, overlayDigest, notice: lc1Notice },
        AbortSignal.timeout(120_000)) && current(),
    }),
    // The supervisor commits to a frozen LC-1 scope. Fail closed before the
    // prompt on a missing or malformed projection: the phase must match the
    // requested action, Profile fields must be present, and a reinstall
    // must name the prior plan plus the digest of its receipt.
    confirm: async (operation, plan, scope) => {
      const phases = operation === 'uninstall' ? ['uninstall', 'resume-uninstall']
        : operation === 'reinstall' ? ['reinstall'] : undefined
      if (!current() || typeof scope !== 'object' || scope === null || !phases?.includes(scope.phase) ||
        scope.host !== host || typeof scope.profile !== 'string' || !scope.profile ||
        typeof scope.store !== 'string' || !scope.store ||
        typeof scope.bindingEpoch !== 'string' || !scope.bindingEpoch) return false
      const { priorPlan, priorReceiptSha256 } = scope
      if (scope.phase === 'reinstall'
        ? typeof priorPlan !== 'string' || !priorPlan || typeof priorReceiptSha256 !== 'string' || !digest.test(priorReceiptSha256)
        : priorPlan !== undefined || priorReceiptSha256 !== undefined) return false
      return await confirmTerminal(operation, { host, install, plan,
        profile: scope.profile, store: scope.store, bindingEpoch: scope.bindingEpoch,
        phase: scope.phase, priorPlan, priorReceiptSha256,
        notice: scope.phase === 'reinstall' ? lc1ReinstallNotice : lc1RemovalNotice },
        AbortSignal.timeout(120_000)) && current()
    } })
  if (action.kind === 'open') return openSupervisor()
  const authorizeApproval = async (plan, expected) => {
    if (!current() || signal.aborted || typeof authorize !== 'function') return
    const supplied = pinnedCall(authorize, structuredClone(plan))
    if (!current() || !supplied || typeof supplied !== 'object') return
    // Snapshot the approval before the operator await. The caller-owned
    // object stays mutable, so copy the exact fields and bind each callback
    // to the supplied receiver once; a malformed approval fails closed.
    const kind = supplied.kind
    let approval
    if (kind === 'fresh') {
      const { operation: approvedOperation, verifyNoLegacy } = supplied
      if (typeof verifyNoLegacy !== 'function') return
      approval = { kind: 'fresh', operation: approvedOperation, verifyNoLegacy: verifyNoLegacy.bind(supplied) }
    } else if (kind === 'legacy') {
      const { claim, verify } = supplied
      if (typeof verify !== 'function') return
      approval = { kind: 'legacy', claim: structuredClone(claim), verify: verify.bind(supplied) }
    } else return
    // The console's init/migrate split is enforced before any operator
    // approval: a fresh verb never accepts a legacy approval and back.
    if (expected !== undefined && approval.kind !== expected) return
    // A legacy approval under the console requires the pinned installer
    // session to be live before the operator is asked, including recover of a
    // legacy operation; the installer's own live() re-checks it afterwards.
    if (action.kind === 'console' && approval.kind === 'legacy' &&
      (typeof action.sessionId !== 'string' || !action.ctx?.get ||
       action.ctx.get('sessions')?.get(action.sessionId) === undefined)) return
    if (!current()) return
    const { operation, profile } = plan
    const details = { host, install, operation, profile: profile.id, store: profile.store,
      kind: approval.kind, source: approval.claim?.isolation.sourceDigest, claims: approval.claim?.claims.length,
      notice: lc1Notice }
    if (!await confirmTerminal(action.kind, details, signal) || !current()) return
    if (approval.kind === 'fresh') return approval
    return { ...approval, async confirm(decision, live) {
      const { plan, digest, request, source, session } = decision
      if (source !== details.source || decision.operation !== operation || !current()) return null
      return await confirmTerminal('seal', { ...details, plan, digest, request, session }, live) && current()
        ? { plan, digest, request } : null
    } }
  }
  const recover = action.kind === 'recover' ? action.operation : undefined
  if (action.kind === 'recover' && !recover) refuse()
  const { ctx, sessionId } = action
  if (ctx.get('profileContext')?.dir !== dir || !current()) refuse()
  if (action.kind === 'console') {
    // The verified entry gets only trusted closures; the console selects at
    // most one bounded verb on the real TTY and owns no authority itself.
    return api.runInstallationConsole(ctx, { dir, legacyRoot, host, install, signal, sessionId, current,
      installProfile: (kind, operation) => {
        if (kind === 'recover' ? typeof operation !== 'string' || !operation : operation !== undefined) refuse()
        return api.installProfile(ctx, { ...common, recover: kind === 'recover' ? operation : undefined, sessionId,
          authorize: plan => authorizeApproval(plan, kind === 'recover' ? undefined : kind) })
      },
      openSupervisor })
  }
  return api.installProfile(ctx, { ...common, recover, sessionId, authorize: plan => authorizeApproval(plan) })
}

/**
 * Check independently approved pins against a verified pair and the live
 * runtime. Never select an alternative context on behalf of the installer.
 */
export async function verifyApprovedSelection(approved, manifest, bytes) {
  if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > MAX_EVIDENCE_BYTES) refuse()
  const catalog = JSON.parse(bytes)
  if (stableJson(catalog) !== bytes || !Array.isArray(catalog.contexts)) refuse()
  const { evidencePin, enhancedEvidencePin, host, coreDigest, artifact } = approved
  const matching = manifest.artifacts.filter(row => row.name === evidencePin?.packageName && row.tarballSha256 === artifact)
  const entry = matching[0]
  if (!names.includes(entry?.name) || !['cli', 'web', 'desktop', 'tui'].includes(host) || !digest.test(artifact) ||
    matching.length !== 1 || !digest.test(coreDigest) || coreDigest !== manifest.provenance?.normalized?.coreDigest ||
    entry.coreDigest !== coreDigest || typeof entry.packageDigest !== 'string' || !digest.test(entry.packageDigest) ||
    !digest.test(manifest.inputDigest) || !digest.test(manifest.buildKey)) refuse()
  const runtime = certificationFlagsDigest(manifest)
  const pins = [['native', evidencePin]]
  if (enhancedEvidencePin !== undefined) pins.push(['enhanced', enhancedEvidencePin])
  for (const [mode, pin] of pins) {
    const rows = catalog.contexts.filter(row => row.mode === mode && row.host === host &&
      row.os === process.platform && row.arch === process.arch && row.osBuild === type() + ' ' + release() &&
      row.node === process.versions.node && row.abi === process.versions.modules && row.source === 'verified' &&
      row.dsh === '0.2.2-rc.5' && row.hostVersion === (host === 'tui' ? '0.20.2' : row.dsh) &&
      row.packageName === entry.name && row.version === entry.version && row.tarball === artifact &&
      row.core === coreDigest && row.adapter === manifest.inputDigest && row.runtime === runtime &&
      row.provider === entry.packageDigest)
    if (rows.length !== 1) refuse()
    const row = rows[0]
    if (!isDeepStrictEqual(pin, {
      catalog: sha256(bytes), certification: sha256(canonicalJson(row)),
      packageName: row.packageName, version: row.version, dsh: row.dsh,
      adapter: row.adapter, provider: row.provider, runtime: row.runtime,
    })) refuse()
  }
}

// Only the deployment service can attach these two read ports. Preserve the
// source identity as well as its approval across awaits. Certification remains
// responsible for verifying the independent observations and their provenance.
function bindManagementSource(deployment) {
  try {
    const source = Object.hasOwn(deployment, 'managedSource') ? deployment.managedSource : undefined
    if (source === undefined) return undefined
    const { inspectManagedEvidence: inspect, readManagedEvidence: read } = source
    if (typeof inspect !== 'function' || typeof read !== 'function') refuse()
    const attached = () => Object.hasOwn(deployment, 'managedSource') && deployment.managedSource === source &&
      source.inspectManagedEvidence === inspect && source.readManagedEvidence === read
    if (!attached()) refuse()
    const pin = structuredClone(inspect.call(source))
    if (!attached()) refuse()
    function inspectManagedEvidence() {
      if (!attached()) refuse()
      const current = structuredClone(inspect.call(source))
      if (!attached() || !isDeepStrictEqual(current, pin)) refuse()
      return current
    }
    function readManagedEvidence() {
      inspectManagedEvidence()
      const bytes = read.call(source)
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_EVIDENCE_BYTES) refuse()
      const copy = Buffer.from(bytes)
      inspectManagedEvidence()
      return copy
    }
    return { index: pin?.indexSha256, port: Object.freeze({ inspectManagedEvidence, readManagedEvidence }) }
  } catch { return refuse() }
}

/**
 * Private deployment entry for a certified Stage 6 checkout. The independently
 * attached deployment authority still owns inspection, writer exclusion and
 * per-reservation approval. No argv, configuration row or terminal input can
 * substitute for that authority.
 */
export async function manageCertifiedProfile(root, deployment, action, budget) {
  action = Object.freeze({ ...action })
  budget = Object.freeze({ ...budget })
  const live = () => !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
  if (!live()) refuse()
  const initial = gitIdentity(root)
  if (initial.dirty || !live()) refuse()
  const { inspect, readVerifiedCatalog, authorize, desiredEnhancedVersion } = deployment
  // The first deployment inspection must not choose its own evidence source.
  const attached = () => deployment.inspect === inspect && deployment.readVerifiedCatalog === readVerifiedCatalog &&
    deployment.authorize === authorize && deployment.desiredEnhancedVersion === desiredEnhancedVersion
  const evidence = bindManagementSource(deployment)
  const checkSource = () => {
    if (evidence) evidence.port.inspectManagedEvidence()
    else if (Object.hasOwn(deployment, 'managedSource') && deployment.managedSource !== undefined) refuse()
  }
  if (!attached()) refuse()
  const approved = structuredClone(inspect.call(deployment))
  if (!approved?.evidencePin || !attached()) refuse()
  checkSource()
  if (!attached()) refuse()
  const file = join(root, CATALOG_FILE)
  const stamp = identity(file, false)
  const bytes = readBounded(file)

  // Loss of continuity permanently closes this handoff. A subsequent deployment
  // must start again with its own approval, even if the old bytes reappear.
  let valid = true
  function current(certified) {
    if (!valid) return false
    try {
      // Check the pinned method identities before calling through them, then
      // re-read the index first and the deployment approval. Either service
      // can observe revocation during a read, so finish on the original pin.
      if (!attached()) refuse()
      if (certified && sha256(evidence.port.readManagedEvidence()) !== evidence.index) refuse()
      if (readVerifiedCatalog.call(deployment) !== bytes || !isDeepStrictEqual(inspect.call(deployment), approved)) refuse()
      checkSource()
      if (!attached() || readBounded(file) !== bytes || identity(file, false) !== stamp) valid = false
    } catch { valid = false }
    return valid
  }

  const { authorityGraph, candidatePair } = await import('../check-stage6-product.mjs')
  const { checkFormalCertification } = await import('../check-formal-certification.mjs')
  if (!live()) refuse()
  const graph = authorityGraph(JSON.parse(readBounded(join(root, '.engineering/metafile/host.json'))))
  const { manifest } = await candidatePair(root, {
    commit: initial.testedCommit, tree: initial.testedTree, dirty: initial.dirty,
  }, graph)
  if (!manifest || !live() || !current(false)) refuse()
  await verifyApprovedSelection(approved, manifest, bytes)
  if (!live() || !current(false)) refuse()
  // An absent source still reaches the real gate for its missing-proof verdict.
  const result = checkFormalCertification(root, {
    profile: 'dsh-0.2.2-rc.5', manifestValue: manifest, managedSource: evidence?.port,
  })
  if (result.ok !== true || result.testedCommit !== initial.testedCommit || result.testedTree !== initial.testedTree ||
    !evidence || result.capability?.managedIndexSha256 !== evidence.index ||
    !live() || !isDeepStrictEqual(initial, gitIdentity(root)) || !current(true) || !live()) refuse()
  return manageInstalledProfile({
    inspect: () => current(true) ? structuredClone(approved) : undefined,
    readVerifiedCatalog: () => current(true) ? bytes : undefined,
    authorize: plan => current(true) && typeof authorize === 'function'
      ? authorize.call(deployment, plan) : undefined,
    desiredEnhancedVersion: (dir, host) => current(true) && typeof desiredEnhancedVersion === 'function'
      ? desiredEnhancedVersion.call(deployment, dir, host) : undefined,
  }, action, budget)
}
