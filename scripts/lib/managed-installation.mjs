/**
 * Private management process. The deployment authority owns the independently
 * verified approval and the live old-writer exclusion. Neither is read from the
 * distribution, profile settings, process arguments, or a panel request.
 */
import { randomUUID } from 'node:crypto'
import { lstatSync, opendirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { inspectTarball } from './packed-lifecycle.mjs'
import { fileSha256 } from './pack.mjs'

const launcher = 'lib/authority-launcher.js'
const names = ['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace']
const digest = /^[0-9a-f]{64}$/u
function refuse() { throw new Error('installation-continuity-unknown') }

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
  if (!['install', 'recover', 'open'].includes(action.kind) || budget.signal.aborted) refuse()
  const remaining = Math.ceil(budget.deadlineMonoMs - performance.now())
  if (!Number.isSafeInteger(remaining) || remaining <= 0) refuse()
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(Math.min(remaining, 2147483647))])
  const approved = structuredClone(deployment.inspect())
  if (!approved || !approved.evidencePin || ![approved.exclusion, approved.install, approved.artifact,
    approved.program, approved.coreDigest, approved.overlayDigest].every(v => typeof v === 'string' && digest.test(v))) refuse()
  const { dir, host, root, legacyRoot, endpointDirectory, config, health, maxAdditionalRoots,
    entry, args = [], execArgv = [], program, evidencePin, enhancedEvidencePin, install, artifact, coreDigest, overlayDigest, exclusion } = approved
  const media = await verifyInstalledDistribution(approved)
  const current = () => media.current() && isDeepStrictEqual(deployment.inspect(), approved)
  if (signal.aborted || !current()) refuse()
  const api = await import(media.entry)
  const readVerifiedCatalog = () => deployment.readVerifiedCatalog()
  if (api.inspectHostProgram(entry, args, execArgv) !== program || !current()) refuse()
  const catalog = readVerifiedCatalog()
  api.verifyInstalledModes(evidencePin, enhancedEvidencePin, catalog, { host, artifact, coreDigest })
  const inspect = () => current() && api.inspectHostProgram(entry, args, execArgv) === program && readVerifiedCatalog() === catalog
    ? { program, evidencePin, enhancedEvidencePin, install, artifact, coreDigest, overlayDigest, exclusion } : undefined
  const common = { host, root, legacyRoot, endpointDirectory, config, health, maxAdditionalRoots, inspect, budget }
  if (action.kind === 'open') {
    return api.openInstalledSupervisor({ ...common, dir, entry, args, execArgv, readVerifiedCatalog,
      ...(enhancedEvidencePin && {
        desiredEnhancedVersion: () => current() ? deployment.desiredEnhancedVersion?.(dir, host) : undefined,
        confirmRestart: async ({ profile, version, expires, mode }) => current() && await confirmTerminal('restart',
          { host, install, profile: profile.id, run: profile.run, mode, version, expires, overlayDigest },
          AbortSignal.timeout(120_000)) && current(),
      }),
      confirm: async (operation, plan) => current() && await confirmTerminal(operation,
        { host, install, plan }, AbortSignal.timeout(120_000)) && current() })
  }
  const recover = action.kind === 'recover' ? action.operation : undefined
  if (action.kind === 'recover' && !recover) refuse()
  const { ctx, sessionId } = action
  if (ctx.get('profileContext')?.dir !== dir) refuse()
  return api.installProfile(ctx, { ...common, recover, sessionId,
    async authorize(plan) {
      if (!current() || signal.aborted) return
      const supplied = deployment.authorize(structuredClone(plan))
      if (!supplied || !['fresh', 'legacy'].includes(supplied.kind)) return
      const approval = supplied.kind === 'fresh' ? { ...supplied } : { ...supplied, claim: structuredClone(supplied.claim) }
      const { operation, profile } = plan
      const details = { host, install, operation, profile: profile.id, store: profile.store,
        kind: approval.kind, source: approval.claim?.isolation.sourceDigest, claims: approval.claim?.claims.length }
      if (!await confirmTerminal(action.kind, details, signal) || !current()) return
      if (approval.kind === 'fresh') return approval
      return { ...approval, async confirm(decision, live) {
        const { plan, digest, request, source, session } = decision
        if (source !== details.source || decision.operation !== operation || !current()) return null
        return await confirmTerminal('seal', { ...details, plan, digest, request, session }, live) && current()
          ? { plan, digest, request } : null
      } }
    },
  })
}
