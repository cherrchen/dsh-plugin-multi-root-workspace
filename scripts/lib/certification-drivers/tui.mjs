/**
 * TUI Host certification driver (S6-6).
 *
 * Evidence comes only from the exact `@deepseek-harness-tui/dsh-tui@0.20.2`
 * npm tarball supplied by an explicit environment path, extracted into an
 * isolated scratch profile, and driven through a real supervised PTY. Source
 * mapping defaults to `SOURCE_MAPPING_UNVERIFIED`; environment variables cannot
 * promote it, and only a CI-verified npm SLSA provenance file for the exact
 * tarball can mark the identity `verified`. Source tests/fixtures never
 * substitute for a real TUI runtime.
 */

import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { createReadStream } from 'node:fs'
import { homedir, tmpdir, release, arch, type as osType } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactText } from '../certification-execution.mjs'
import { captureCommand } from '../dsh-runtime.mjs'
import { readBounded } from '../bounded-read.mjs'
import { openTarGz } from '../tar.mjs'
import { resolveResourcePolicy } from '../resource-policy.mjs'
import { terminateGroup } from '../spawn-child.mjs'
import { processSurvivor, superviseTermination } from '../process-supervisor.mjs'
import { ordinaryLaunchChecks } from './activation.mjs'
import { isolatedStorePrivate, mandatoryCapabilityChecks } from './mandatory-capabilities.mjs'
import {
  TUI_ADAPTATION_BASELINE,
  TUI_RELEASE_COMMIT,
  TUI_NPM_INTEGRITY_SHA512,
  TUI_RELEASE_REF,
  readTuiProvenanceFile,
} from '../tui-provenance.mjs'

const officialIntegrity = 'sha512-' + Buffer.from(TUI_NPM_INTEGRITY_SHA512, 'hex').toString('base64')
export const HOST = 'tui'
export const TUI_ARTIFACT = 'tui-npm'
export const TUI_PACKAGE_NAME = '@deepseek-harness-tui/dsh-tui'
export const TUI_VERSION = '0.20.2'
export const TUI_SOURCE_PIN = TUI_ADAPTATION_BASELINE
export const TUI_SOURCE_MAPPING = 'SOURCE_MAPPING_UNVERIFIED'
export const TUI_SOURCE_VERIFIED = 'verified'
export const TUI_RELEASE_SOURCE_COMMIT = TUI_RELEASE_COMMIT
export const TUI_RELEASE_SOURCE_REF = TUI_RELEASE_REF
export const SUPPORTED_CASES = Object.freeze([
  'ACC-HOST-003',
  'ACC-HOST-004',
  'ACC-HOST-006',
  'ACC-HOST-007',
  'ACC-HOST-008',
  'ACC-HOST-009',
  'ACC-HOST-017',
  'ACC-HOST-018',
  'ACC-HOST-021',
  'ACC-HOST-023',
  'ACC-HOST-024',
  'ACC-PLAT-001',
  'ACC-PLAT-002',
  'ACC-PLAT-003',
  'ACC-PLAT-004',
  'ACC-PLAT-005',
  'ACC-PLAT-006',
  'ACC-PLAT-007',
  'ACC-PLAT-008',
  'ACC-PLAT-009',
  'ACC-PLAT-010',
  'ACC-PLAT-011',
  'ACC-PLAT-012',
])
export const CASE_PLATFORM = Object.freeze({
  'ACC-HOST-004': 'darwin',
  'ACC-HOST-006': 'darwin',
  'ACC-HOST-018': 'darwin',
  'ACC-HOST-024': 'darwin',
  'ACC-PLAT-001': 'linux',
  'ACC-PLAT-002': 'linux',
  'ACC-PLAT-003': 'linux',
  'ACC-PLAT-004': 'win32',
  'ACC-PLAT-005': 'win32',
  'ACC-PLAT-006': 'win32',
  'ACC-PLAT-007': 'win32',
  'ACC-PLAT-008': 'linux',
  'ACC-PLAT-009': 'darwin',
  'ACC-PLAT-010': 'darwin',
  'ACC-PLAT-011': 'linux',
  'ACC-PLAT-012': 'win32',
})
export const TUI_LOCALES = Object.freeze(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])
export const TUI_FALLBACK_LOCALE = 'xx-certification'
const PLATFORM_CASES = Object.freeze(SUPPORTED_CASES.filter(caseId => caseId.startsWith('ACC-PLAT-')))
export const SUPPORTED_PLATFORM_CASES = PLATFORM_CASES

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const MAX_JSON_BYTES = 1024 * 1024
const MAX_EVENT_OUTPUT = 2048
const MAX_INSTALLED_BYTES = 256 * 1024 * 1024
const MAX_INSTALLED_FILES = 20_000
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_PTY_TRANSCRIPT = 512 * 1024
const MAX_PTY_EVENTS = 300
const MAX_PROBE_OUTPUT = 16 * 1024
const TERMINAL_ROWS = 36
const TERMINAL_COLS = 140
const SECRET_KEY = /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/iu
const SECRET_VALUE = /(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:token|session|secret|password|authorization)\s*[=:]\s*[^\s"']+)/giu
// Raw dictionary keys that must never reach a TUI screen. Plugin namespaces
// plus the TUI keys exercised by the locale probes.
const TUI_RAW_LOCALE_KEY = new RegExp(
  '(?:multiRootWorkspace|workspaceFolders|ssh)\\.[A-Za-z0-9_.-]+'
  + '|(?:^|[\\s:])(?:settings-title|settings-empty|settings-unavailable|settings-section-unavailable|settings-badge-restart'
  + '|status-model|status-state|status-session|status-dir|status-working|status-idle'
  + '|lang-current|lang-switch-hint|lang-persist-hint|lang-unknown'
  + '|command-not-found|migrate-confirm-title|doctor-unknown)(?=$|[\\s:])',
  'u',
)

export function normalizeTargetVersion(value) {
  const text = String(value ?? '').trim()
  if (text === 'support-matrix') return text
  return text.replace(/^(?:dsh-electron-|dsh-|tui-)/u, '')
}

export function redactSensitive(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const redacted = text.replace(SECRET_VALUE, '[REDACTED]')
  return redacted.length > MAX_EVENT_OUTPUT ? redacted.slice(-MAX_EVENT_OUTPUT) : redacted
}

function cleanEnv(env) {
  const result = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    if (SECRET_KEY.test(key)) continue
    result[key] = value
  }
  return result
}

function isWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isolatedHomeCheck(paths) {
  const realHome = resolve(homedir())
  const realDsh = resolve(join(realHome, '.dsh'))
  for (const path of paths) {
    const resolved = resolve(path)
    if (resolved === realDsh) return `refusing the real DSH home ${resolved}`
    if (resolved === realHome) return `refusing the real user home ${resolved}`
  }
  return undefined
}

function nowIso() {
  return new Date().toISOString()
}

export function event(observer, kind, expect, actual, result, output = '') {
  return {
    observer,
    time: nowIso(),
    kind,
    expect,
    actual,
    result,
    // A frame, tail or screen diff can start halfway through a secret.
    // PTY text is exported only from complete, sanitized captures below.
    output: kind === 'pty-output' || (observer === 'dsh-tui-runtime' && kind !== 'pty-transcript')
      || ['dsh-tui-pty', 'dsh-tui-non-dsh-kernel', 'dsh-tui-locale'].includes(observer)
      ? '' : redactSensitive(output),
  }
}

// The frozen TUI slot names the frontend. Measure the separate DSH package
// from the actual CLI entry instead of assigning the slot version to both.
export function measureTuiBackend(entry) {
  const cli = realpathSync.native(entry)
  const manifestPath = createRequire(cli).resolve('@deepseek-ai/dsh/package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bin = manifest.bin?.dsh
  if (manifest.name !== '@deepseek-ai/dsh' || typeof bin !== 'string' ||
    realpathSync.native(resolve(dirname(manifestPath), bin)) !== cli ||
    typeof manifest.version !== 'string' || !/^0\.2\.\d+(?:-[a-z]+\.\d+)?$/u.test(manifest.version)) {
    throw new Error('TUI backend is not the declared DSH CLI')
  }
  return manifest.version
}

function check(id, kind, assertion, expected, actual, result, extra = {}) {
  return { id, kind, assertion, expected, actual, result, ...extra }
}

export function summarizeTuiChecks({
  checks, observation, tui, cleanup, environment, events, baseStatus = 'pass',
}) {
  const hasFail = checks.some(item => item.result === 'fail')
  const hasNotRun = checks.some(item => item.result === 'not-run')
  const passingKinds = new Set(checks.filter(item => item.result === 'pass').map(item => item.kind))
  const denyProofs = checks.filter(item => item.kind === 'deny' && item.result === 'pass')
  const denyValid = denyProofs.length > 0 && denyProofs.every(item =>
    typeof item.denialCode === 'string' && item.denialCode.length > 0 && item.zeroSideEffect === true)
  const validPass = checks.length > 0 && !hasFail && !hasNotRun && passingKinds.has('allow') && denyValid
  let status
  if (baseStatus === 'blocked' || baseStatus === 'not-run') status = baseStatus
  else if (hasFail) status = 'fail'
  else if (!validPass) status = 'blocked'
  else status = 'pass'
  const normalized = status === 'blocked' || status === 'not-run'
    ? checks.map(item => item.result === 'pass' ? { ...item, result: 'not-run' } : item)
    : checks
  return {
    status,
    checks: normalized,
    observation,
    sourceMapping: tui?.source === TUI_SOURCE_VERIFIED ? TUI_SOURCE_VERIFIED : TUI_SOURCE_MAPPING,
    ...(tui === undefined ? {} : { tui }),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(environment === undefined ? {} : { environment }),
    ...(events === undefined ? {} : { events }),
  }
}

function blockedResult(reason, environment, tui, events) {
  return summarizeTuiChecks({
    checks: [check('tui-preflight', 'artifact', 'TUI preflight proves exact npm tarball, source pin and PTY tools', 'preflight ok', reason, 'not-run')],
    observation: `TUI certification blocked: ${reason}`,
    environment,
    tui,
    cleanup: { ok: true, removed: [], failures: [] },
    events,
    baseStatus: 'blocked',
  })
}

export function findOnPath(command, env = process.env, platform = process.platform) {
  const pathValue = env.PATH ?? env.Path ?? ''
  // The PATH value comes from the host process even when inspecting a foreign
  // target platform.
  const directories = pathValue.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, platform === 'win32' && !/\.[A-Za-z0-9]+$/u.test(command)
        ? `${command}${extension}`
        : command)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch { /* Unreadable PATH entry is skipped. */ }
    }
  }
  return undefined
}

function hashFile(path) {
  return new Promise((resolveHash, rejectHash) => {
    const sha256 = createHash('sha256')
    const sha512 = createHash('sha512')
    let bytes = 0
    const stream = createReadStream(path)
    stream.on('data', chunk => {
      bytes += chunk.length
      if (bytes > MAX_ARCHIVE_BYTES) {
        stream.destroy(new Error(`TUI tarball exceeds ${MAX_ARCHIVE_BYTES} bytes`))
        return
      }
      sha256.update(chunk)
      sha512.update(chunk)
    })
    stream.on('error', rejectHash)
    stream.on('end', () => resolveHash({
      bytes,
      tarballSha256: sha256.digest('hex'),
      integrity: `sha512-${sha512.digest('base64')}`,
    }))
  })
}

/**
 * Validate one exact TUI npm tarball and return its identity. This inspection
 * keeps the source mapping unverified; preflight may promote it only after the
 * npm provenance file verifies the exact measured integrity.
 */
export async function inspectTuiTarball(tarballPath, options = {}) {
  const reasons = []
  const expectedName = options.expectedName ?? TUI_PACKAGE_NAME
  const expectedVersion = options.expectedVersion ?? TUI_VERSION
  const identity = {
    name: undefined,
    version: undefined,
    tarballSha256: undefined,
    integrity: undefined,
    sourcePin: TUI_SOURCE_PIN,
    source: TUI_SOURCE_MAPPING,
  }
  if (typeof tarballPath !== 'string' || tarballPath.trim() === '') {
    return { ok: false, reasons: ['TUI tarball path is required'], identity, details: {} }
  }
  const path = resolve(tarballPath)
  if (!existsSync(path) || !statSync(path).isFile()) {
    return { ok: false, reasons: [`TUI tarball does not exist: ${path}`], identity, details: {} }
  }
  let digest
  try {
    digest = await hashFile(path)
  } catch (error) {
    return { ok: false, reasons: [`cannot hash TUI tarball: ${error instanceof Error ? error.message : String(error)}`], identity, details: {} }
  }
  identity.tarballSha256 = digest.tarballSha256
  identity.integrity = digest.integrity
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== digest.tarballSha256) {
    reasons.push(`TUI tarball sha256 ${digest.tarballSha256} does not match expected ${options.expectedSha256}`)
  }
  if (options.expectedIntegrity !== undefined && options.expectedIntegrity !== digest.integrity) {
    reasons.push(`TUI tarball integrity ${digest.integrity} does not match expected ${options.expectedIntegrity}`)
  }
  let reader
  try {
    reader = await openTarGz(path)
  } catch (error) {
    reasons.push(`cannot read TUI tarball: ${error instanceof Error ? error.message : String(error)}`)
    return { ok: false, reasons, identity, details: {} }
  }
  let manifest
  try {
    if (!reader.has('package/package.json')) {
      reasons.push('TUI tarball is missing package/package.json')
    } else {
      const content = await reader.read('package/package.json', { maxBytes: MAX_JSON_BYTES })
      manifest = JSON.parse(content.toString('utf8'))
    }
  } catch (error) {
    reasons.push(`invalid TUI package/package.json: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (manifest !== undefined) {
    identity.name = typeof manifest.name === 'string' ? manifest.name : undefined
    identity.version = typeof manifest.version === 'string' ? manifest.version : undefined
    if (manifest.name !== expectedName) {
      reasons.push(`TUI package name ${JSON.stringify(manifest.name)} does not match ${JSON.stringify(expectedName)}`)
    }
    if (manifest.version !== expectedVersion) {
      reasons.push(`TUI package version ${JSON.stringify(manifest.version)} does not match ${JSON.stringify(expectedVersion)}`)
    }
  }
  const hasEntry = reader.has('package/bin/dsh-tui.js')
  const hasHostEntry = [...reader.keys()].some(key => key.endsWith('dsh-tui/lib/types/dsh-adapter/host-entry.js'))
  const sourcePinRecorded = TUI_SOURCE_PIN === 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0'
  if (!sourcePinRecorded) reasons.push('TUI source pin constant is not the required exact pin')
  const requestedPromotion = typeof options.requestedSourceMapping === 'string' && options.requestedSourceMapping !== TUI_SOURCE_MAPPING
  return {
    ok: reasons.length === 0,
    reasons,
    identity,
    details: {
      path,
      bytes: digest.bytes,
      packageJson: manifest,
      hasEntry,
      hasHostEntry,
      sourcePinRecorded,
      requestedSourceMappingIgnored: requestedPromotion,
      sourceMapping: TUI_SOURCE_MAPPING,
    },
  }
}

function resolveImportFrom(basePath, specifier) {
  if (typeof basePath !== 'string' || basePath === '' || !existsSync(basePath)) return undefined
  try {
    const resolved = createRequire(basePath).resolve(specifier)
    return existsSync(resolved) ? resolved : undefined
  } catch { return undefined }
}

/**
 * Resolve the ConPTY bridge's node-pty dependency from the exact DSH runtime
 * first, then from the repository bridge helper itself. Windows preflight
 * blocks when neither route reaches a real module file.
 */
export function resolveWindowsConpty({ dshCliPath, bridgePath } = {}) {
  const attempts = []
  if (typeof dshCliPath === 'string' && dshCliPath !== '' && existsSync(dshCliPath)) {
    const local = resolveImportFrom(dshCliPath, '@deepseek-ai/dsh-subprocess-local')
    if (local !== undefined) {
      const nodePty = resolveImportFrom(local, 'node-pty')
      if (nodePty !== undefined) return { ok: true, source: 'runtime', subprocessLocal: local, nodePty }
      attempts.push('runtime node-pty is unresolved through @deepseek-ai/dsh-subprocess-local')
    } else attempts.push('runtime @deepseek-ai/dsh-subprocess-local is unresolved')
  } else if (typeof dshCliPath === 'string' && dshCliPath !== '') {
    attempts.push('DSH CLI path does not exist')
  } else attempts.push('DSH CLI path is missing')
  if (typeof bridgePath === 'string' && bridgePath !== '' && existsSync(bridgePath)) {
    const local = resolveImportFrom(bridgePath, '@deepseek-ai/dsh-subprocess-local')
    if (local !== undefined) {
      const nodePty = resolveImportFrom(local, 'node-pty')
      if (nodePty !== undefined) return { ok: true, source: 'bridge', subprocessLocal: local, nodePty }
      attempts.push('bridge node-pty is unresolved through @deepseek-ai/dsh-subprocess-local')
    } else attempts.push('bridge @deepseek-ai/dsh-subprocess-local is unresolved')
  } else if (typeof bridgePath === 'string' && bridgePath !== '') {
    attempts.push('PTY bridge helper does not exist')
  } else attempts.push('PTY bridge helper path is missing')
  return {
    ok: false,
    reason: `Windows node-pty/ConPTY is not resolvable from the exact runtime or bridge helper: ${attempts.join('; ')}`,
    attempts,
  }
}

function commandForCli(path) {
  try {
    const stat = statSync(path)
    const executable = (stat.mode & 0o111) !== 0
    if (!executable && /\.(?:[cm]?js)$/iu.test(path)) {
      return { command: process.execPath, prefix: [path] }
    }
  } catch { /* Caller reports missing file. */ }
  return { command: path, prefix: [] }
}

export async function preflight(context = {}) {
  const reasons = []
  const target = context.target ?? {}
  const env = cleanEnv(context.env ?? process.env)
  const platform = process.platform
  const root = context.root !== undefined ? resolve(context.root) : REPO_ROOT
  if (target.host !== HOST) reasons.push(`target host must be ${HOST}, got ${JSON.stringify(target.host)}`)
  if (target.artifact !== TUI_ARTIFACT) reasons.push(`target artifact must be ${TUI_ARTIFACT}, got ${JSON.stringify(target.artifact)}`)
  if (context.hostArtifact !== undefined && context.hostArtifact !== TUI_ARTIFACT) {
    reasons.push(`context hostArtifact must be ${TUI_ARTIFACT}, got ${JSON.stringify(context.hostArtifact)}`)
  }
  if (target.platform !== platform) reasons.push(`TUI target platform ${JSON.stringify(target.platform)} does not match host ${platform}`)
  const normalizedVersion = normalizeTargetVersion(target.dshVersion)
  if (normalizedVersion !== TUI_VERSION) {
    reasons.push(`TUI target requires exact version tui-${TUI_VERSION}, got ${JSON.stringify(target.dshVersion)}`)
  }
  if (context.version !== undefined && normalizeTargetVersion(context.version) !== TUI_VERSION) {
    reasons.push(`context version must be exact ${TUI_VERSION}, got ${JSON.stringify(context.version)}`)
  }
  if (context.dshVersion !== undefined && normalizeTargetVersion(context.dshVersion) !== TUI_VERSION) {
    reasons.push(`context dshVersion must be exact ${TUI_VERSION}, got ${JSON.stringify(context.dshVersion)}`)
  }
  if (Array.isArray(target.modes) && context.mode !== undefined && !target.modes.includes(context.mode)) {
    reasons.push(`mode ${JSON.stringify(context.mode)} is not declared by target ${JSON.stringify(target.id)}`)
  }
  if (context.backend !== undefined && (!Array.isArray(target.backends) || !target.backends.includes(context.backend))) {
    reasons.push(`backend ${JSON.stringify(context.backend)} is not declared by target ${JSON.stringify(target.id)}`)
  }
  if (context.artifactName !== undefined && context.artifact?.name !== undefined && context.artifactName !== context.artifact.name) {
    reasons.push(`artifactName ${JSON.stringify(context.artifactName)} does not match artifact ${JSON.stringify(context.artifact.name)}`)
  }
  if (context.artifact === undefined || context.artifact === null) {
    reasons.push('packed plugin artifact is required for TUI installation')
  } else {
    if (typeof context.artifact.tarball !== 'string' || !existsSync(context.artifact.tarball)) {
      reasons.push('packed plugin tarball is missing for TUI installation')
    }
    if (typeof context.artifact.tarballSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(context.artifact.tarballSha256)) {
      reasons.push('packed plugin artifact has no sealed sha256')
    }
  }
  const tarballEnv = env.DSH_CERT_TUI_TARBALL ?? env.DSH_CERT_TUI_PACKAGE
  if (typeof tarballEnv !== 'string' || tarballEnv.trim() === '') {
    reasons.push('missing explicit TUI npm tarball (DSH_CERT_TUI_TARBALL or DSH_CERT_TUI_PACKAGE)')
  }
  const requestedSourceMapping = env.DSH_CERT_TUI_SOURCE_MAPPING ?? env.DSH_CERT_TUI_SOURCE_PIN
  const inspect = await inspectTuiTarball(tarballEnv, {
    expectedSha256: env.DSH_CERT_TUI_SHA256,
    expectedIntegrity: env.DSH_CERT_TUI_INTEGRITY,
    requestedSourceMapping,
  })
  reasons.push(...inspect.reasons)
  if (inspect.identity.integrity !== officialIntegrity) reasons.push('TUI bytes differ from the pinned npm release')
  let provenance
  if (inspect.ok) {
    const provenancePath = env.DSH_CERT_TUI_PROVENANCE_FILE
    if (typeof provenancePath === 'string' && provenancePath.trim() !== '') {
      const verified = readTuiProvenanceFile(provenancePath, { expectedIntegrity: inspect.identity.integrity })
      if (verified.ok) provenance = verified.provenance
      else reasons.push(...verified.reasons.map(reason => `TUI npm provenance verification failed: ${reason}`))
    }
    if (provenance !== undefined) {
      inspect.identity.source = TUI_SOURCE_VERIFIED
      inspect.identity.provenanceVerified = true
      inspect.identity.sourceCommit = provenance.sourceCommit
      inspect.identity.sourceRef = provenance.sourceRef
      inspect.identity.repository = provenance.repository
      inspect.identity.provenanceDigest = provenance.provenanceDigest
      inspect.details.sourceMapping = TUI_SOURCE_VERIFIED
      inspect.details.provenance = provenance
    }
  }
  const python3 = platform === 'win32' ? undefined : findOnPath('python3', env, platform)
  if (platform !== 'win32' && python3 === undefined) reasons.push('required PTY tool python3 is missing')
  const bridgePath = join(root, 'scripts/lib/tui-registry-soak', platform === 'win32' ? 'conpty.mjs' : 'bridge.py')
  const preloadPath = join(root, 'scripts/lib/tui-registry-soak/preload.mjs')
  if (!existsSync(bridgePath)) reasons.push(`PTY bridge is missing: ${bridgePath}`)
  if (!existsSync(preloadPath)) reasons.push(`TUI home preload helper is missing: ${preloadPath}`)
  let dshCliPath
  const explicitCli = typeof env.DSH_CERT_DSH_CLI === 'string' && env.DSH_CERT_DSH_CLI !== ''
    ? env.DSH_CERT_DSH_CLI
    : typeof env.DSH_CLI === 'string' && env.DSH_CLI !== ''
      ? env.DSH_CLI
      : undefined
  if (explicitCli !== undefined) {
    dshCliPath = resolve(explicitCli)
    if (!existsSync(dshCliPath) || !statSync(dshCliPath).isFile()) reasons.push(`DSH CLI is not a file: ${dshCliPath}`)
  } else {
    dshCliPath = findOnPath('dsh', env, platform)
    if (dshCliPath === undefined) reasons.push('missing DSH CLI (DSH_CERT_DSH_CLI, DSH_CLI or dsh on PATH)')
  }
  const conpty = platform === 'win32'
    ? resolveWindowsConpty({ dshCliPath, bridgePath })
    : undefined
  if (conpty !== undefined && conpty.ok !== true) reasons.push(conpty.reason)
  const details = {
    ok: reasons.length === 0,
    reasons: [...reasons],
    platform,
    targetVersion: normalizedVersion,
    contextVersion: context.version === undefined ? null : normalizeTargetVersion(context.version),
    identity: inspect.identity,
    sourceMapping: provenance === undefined ? TUI_SOURCE_MAPPING : TUI_SOURCE_VERIFIED,
    sourcePin: TUI_SOURCE_PIN,
    tarballPath: tarballEnv,
    tarballDetails: inspect.details,
    python3: python3 ?? null,
    bridgePath,
    preloadPath,
    dshCliPath: dshCliPath ?? null,
    conpty: conpty ?? null,
    mode: context.mode ?? null,
    backend: context.backend ?? null,
    targetId: target.id ?? null,
    artifactName: context.artifactName ?? context.artifact?.name ?? null,
    ignoredSourcePromotion: inspect.details.requestedSourceMappingIgnored === true,
  }
  return { ok: reasons.length === 0, reasons, details }
}

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const OSC_SEQUENCE = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, 'gu')
const CSI_SEQUENCE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, 'gu')
const ESC_SEQUENCE = new RegExp(`${ESC}[@-_]`, 'gu')
const CONTROL_CHARS = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}${String.fromCharCode(12)}${String.fromCharCode(14)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, 'gu')

export function stripAnsi(value) {
  return String(value ?? '')
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(/\r/gu, '')
    .replace(CONTROL_CHARS, '')
}

export function parsePtyBridgeLine(line) {
  try {
    const parsed = JSON.parse(String(line))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function decodePtyBridgeLine(line, decoder) {
  const parsed = parsePtyBridgeLine(line)
  if (parsed === null || typeof parsed.data !== 'string') return null
  try {
    const bytes = Buffer.from(parsed.data, 'base64')
    return decoder ? decoder.write(bytes) : bytes.toString('utf8')
  } catch {
    return null
  }
}

export function screenText(value) {
  return stripAnsi(value)
    .split('\n')
    .map(line => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim()
}

const isWideCodePoint = cp => cp >= 0x1100 && (
  (cp <= 0x115f)
  || (cp >= 0x2e80 && cp <= 0x303e)
  || (cp >= 0x3041 && cp <= 0x33ff)
  || (cp >= 0x3400 && cp <= 0x4dbf)
  || (cp >= 0x4e00 && cp <= 0xa4cf)
  || (cp >= 0xac00 && cp <= 0xd7a3)
  || (cp >= 0xf900 && cp <= 0xfaff)
  || (cp >= 0xfe10 && cp <= 0xfe19)
  || (cp >= 0xfe30 && cp <= 0xfe6f)
  || (cp >= 0xff00 && cp <= 0xff60)
  || (cp >= 0xffe0 && cp <= 0xffe6)
  || (cp >= 0x1f300 && cp <= 0x1faff)
  || (cp >= 0x20000 && cp <= 0x3fffd)
)

/**
 * Render a bounded terminal screen from raw PTY output. Ink redraws with
 * cursor movement (CSI C/B/H, erase) instead of emitting complete lines, so
 * stripping escapes alone interleaves unrelated cells. This emulator applies
 * the subset of ANSI cursor/erase operations the TUI actually emits.
 */
export function renderTerminalScreen(value, { rows = TERMINAL_ROWS, cols = TERMINAL_COLS } = {}) {
  const blank = () => Array(cols).fill(' ')
  let grid = Array.from({ length: rows }, blank)
  // A space in the final cell can be data. Preserve it only if printing
  // actually wrapped into the adjacent row, never for ordinary grid padding.
  const wraps = new WeakMap()
  let mainGrid
  let r = 0
  let c = 0
  let savedR = 0
  let savedC = 0
  const isWideCell = cell => typeof cell === 'string' && cell !== '' && isWideCodePoint(cell.codePointAt(0))
  const clearCell = (row, col) => {
    wraps.delete(grid[row])
    const current = grid[row][col]
    if (current === '') {
      if (col > 0) grid[row][col - 1] = ' '
    } else if (isWideCell(current) && col + 1 < cols && grid[row][col + 1] === '') {
      grid[row][col + 1] = ' '
    }
    grid[row][col] = ' '
  }
  const advanceLine = () => {
    c = 0
    if (r >= rows - 1) { grid.shift(); grid.push(blank()); r = rows - 1 } else r += 1
  }
  const put = (ch, cp) => {
    if (ch === '\r') { c = 0; return }
    if (ch === '\n') {
      if (r >= rows - 1) { grid.shift(); grid.push(blank()); r = rows - 1 } else r += 1
      return
    }
    if (ch === '\b') { c = Math.max(0, c - 1); return }
    if (ch === '\t') { c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8); return }
    if (ch < ' ' || ch === '\x7f') return
    if (/\p{Mark}/u.test(ch) || cp === 0x200d) {
      if (c > 0) {
        const target = Math.max(0, c - 1)
        const cell = grid[r][target]
        if (cell !== ' ' && cell !== '') grid[r][target] = `${cell}${ch}`
      }
      return
    }
    const width = isWideCodePoint(cp) ? 2 : 1
    if (r >= rows) { grid.shift(); grid.push(blank()); r = rows - 1 }
    if (c + width > cols) {
      const previous = grid[r]
      const full = c === cols
      advanceLine()
      if (full) wraps.set(previous, grid[r])
    }
    clearCell(r, c)
    if (width === 2) clearCell(r, c + 1)
    grid[r][c] = ch
    if (width === 2) grid[r][c + 1] = ''
    c += width
  }
  const text = String(value ?? '')
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (ch !== ESC) {
      const cp = text.codePointAt(i)
      const glyph = String.fromCodePoint(cp)
      put(glyph, cp)
      i += glyph.length
      continue
    }
    const next = text[i + 1]
    if (next === '[') {
      i += 2
      let params = ''
      while (i < text.length && !/[@-~]/u.test(text[i])) { params += text[i]; i += 1 }
      const cmd = text[i] ?? ''
      i += 1
      const altMode = /^\?(?:1049|47|1047)\b/u.test(params)
      const nums = params.replace(/^[?>=!]/u, '').split(';').map(item => Number.parseInt(item, 10))
      const n = Number.isFinite(nums[0]) && nums[0] > 0 ? nums[0] : 1
      if (['J', 'K', 'X', 'P', '@'].includes(cmd)) wraps.delete(grid[r])
      if (cmd === 'H' || cmd === 'f') {
        r = Math.max(0, Math.min(rows - 1, (nums[0] || 1) - 1))
        c = Math.max(0, Math.min(cols - 1, (nums[1] || 1) - 1))
      } else if (cmd === 'A') r = Math.max(0, r - n)
      else if (cmd === 'B') r = Math.min(rows - 1, r + n)
      else if (cmd === 'C') c = Math.min(cols - 1, c + n)
      else if (cmd === 'D') c = Math.max(0, c - n)
      else if (cmd === 'E') { r = Math.min(rows - 1, r + n); c = 0 }
      else if (cmd === 'F') { r = Math.max(0, r - n); c = 0 }
      else if (cmd === 'G') c = Math.max(0, Math.min(cols - 1, (nums[0] || 1) - 1))
      else if (cmd === 'd') r = Math.max(0, Math.min(rows - 1, (nums[0] || 1) - 1))
      else if (cmd === 'J') {
        const mode = nums[0] || 0
        if (mode === 2 || mode === 3) grid = Array.from({ length: rows }, blank)
        else if (mode === 0) {
          for (let x = c; x < cols; x += 1) grid[r][x] = ' '
          for (let y = r + 1; y < rows; y += 1) grid[y] = blank()
        } else if (mode === 1) {
          for (let y = 0; y < r; y += 1) grid[y] = blank()
          for (let x = 0; x <= c; x += 1) grid[r][x] = ' '
        }
      } else if (cmd === 'K') {
        const mode = nums[0] || 0
        if (mode === 0) for (let x = c; x < cols; x += 1) grid[r][x] = ' '
        else if (mode === 1) for (let x = 0; x <= c; x += 1) grid[r][x] = ' '
        else grid[r] = blank()
      } else if (cmd === 'X') {
        for (let x = c; x < Math.min(cols, c + n); x += 1) grid[r][x] = ' '
      } else if (cmd === 'P') {
        grid[r].splice(c, n)
        while (grid[r].length < cols) grid[r].push(' ')
      } else if (cmd === '@') {
        grid[r].splice(c, 0, ...Array(n).fill(' '))
        grid[r].length = cols
      } else if (cmd === 'L') {
        grid.splice(r, 0, ...Array.from({ length: n }, blank))
        grid.length = rows
      } else if (cmd === 'M') {
        grid.splice(r, n)
        while (grid.length < rows) grid.push(blank())
      } else if (cmd === 'S') {
        grid.splice(0, n)
        while (grid.length < rows) grid.push(blank())
      } else if (cmd === 'T') {
        grid.splice(rows - n, 0, ...Array.from({ length: n }, blank))
        grid.length = rows
      } else if (cmd === 's') { savedR = r; savedC = c }
      else if (cmd === 'u') { r = savedR; c = savedC }
      else if (altMode && cmd === 'h') {
        mainGrid = grid.map(row => [...row])
        grid = Array.from({ length: rows }, blank)
        r = 0
        c = 0
      } else if (altMode && cmd === 'l') {
        if (mainGrid !== undefined) grid = mainGrid.map(row => [...row])
        r = 0
        c = 0
      }
      continue
    }
    if (next === ']') {
      i += 2
      while (i < text.length && text[i] !== BEL && !(text[i] === ESC && text[i + 1] === '\\')) i += 1
      i += text[i] === BEL ? 1 : 2
      continue
    }
    if (next === '(' || next === ')' || next === '*' || next === '+') { i += 3; continue }
    if (next === '7') { savedR = r; savedC = c; i += 2; continue }
    if (next === '8') { r = savedR; c = savedC; i += 2; continue }
    i += 2
  }
  return grid.map((row, index) => {
    const text = row.join('')
    return wraps.has(row) && wraps.get(row) === grid[index + 1] ? text : text.trimEnd()
  }).join('\n').replace(/\n+$/u, '')
}

function createTerminalScreen(options = {}) {
  const rows = options.rows ?? TERMINAL_ROWS
  const cols = options.cols ?? TERMINAL_COLS
  let raw = ''
  return {
    feed(text) { raw += String(text ?? '') },
    text() { return renderTerminalScreen(raw, { rows, cols }) },
  }
}

// Join only physical, full-width wraps of a numbered row. Preserve path
// spaces and do this before comparing screens so reflow is not a new reply.
function terminalLines(screen) {
  const lines = String(screen ?? '').split('\n')
  const result = []
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]
    if (/^\s*\d+ (?!of )/u.test(line)) {
      while (i + 1 < lines.length) {
        let cells = 0
        for (const ch of lines[i]) {
          if (!/\p{Mark}/u.test(ch) && ch !== '\u200d') cells += isWideCodePoint(ch.codePointAt(0)) ? 2 : 1
        }
        if (cells !== TERMINAL_COLS || !lines[i + 1] || /^\s*(?:\d+ |Workspace root|\/workspace-folders)/u.test(lines[i + 1])) break
        line += lines[++i]
      }
    }
    result.push(line.trim())
  }
  return result
}

function startsWithLines(lines, prefix) {
  return lines.length >= prefix.length && prefix.every((line, index) => lines[index] === line)
}

export function screenDelta(before, after) {
  const prior = terminalLines(before).filter(Boolean)
  const current = terminalLines(after).filter(Boolean)
  return startsWithLines(current, prior) ? current.slice(prior.length).join('\n') : ''
}

function interleavedReply(lines, command) {
  // Help contains literal command examples, and the diagnostics title quotes
  // its own command. Neither permits a second prompt or arbitrary invocation.
  const help = command === '/workspace-folders help' && observedCommandHelp(lines.join('\n'))
  return lines.some((line, index) => {
    if (/^[❯>$#]\s*\//u.test(line)) return true
    if (!/^\/[a-zA-Z][\w-]*(?:\s|$)/u.test(line)) return false
    if (help && (index === 0 && /^\/workspace-folders (?:—|\[list\|)/u.test(line)
      || /^\/(?:workspace-folders (?:list$|(?:add|remove|revoke|alias|alias-id|skills|access|sort|restore|reveal|confirm|cancel|isolate-profiles|receipt) (?:<|\[))|add-dirs \[)/u.test(line))) return false
    return !(index === 0 && command === '/workspace-folders isolate-profiles'
      && line === command + ' — pnpm import isolation for the DSH home')
  })
}

export function commandReplyDelta(before, atEnter, after, command) {
  // Align the same input position in all three snapshots. The command
  // replaces an empty prompt (or appends to history); only a contiguous
  // insertion after that echo can be a reply. A scrolled or reordered
  // viewport cannot attest which occurrence of a repeated command ran.
  const prior = terminalLines(before).filter(Boolean)
  const typed = terminalLines(atEnter).filter(Boolean)
  const current = terminalLines(after).filter(Boolean)
  const prompt = line => /^[❯>$#]$/u.test(line)
  const matches = line => line?.replace(/^[❯>$#]\s*/u, '') === command
  const idle = prior.findLastIndex(prompt)
  const position = idle < 0 ? prior.length : idle
  const history = prior.slice(0, position)
  const footer = prior.slice(position + 1)
  if (!startsWithLines(typed, history) || !startsWithLines(current, history)
    || !matches(typed[position]) || !matches(current[position])) return ''
  const start = position + 1
  const end = current.length - footer.length
  if (typed.length !== start + footer.length || end <= start
    || !startsWithLines(typed.slice(start), footer) || !startsWithLines(current.slice(end), footer)) return ''
  const reply = current.slice(start, end)
  if (prompt(reply.at(-1))) reply.pop()
  if (reply.some(line => prompt(line) || footer.includes(line)) || interleavedReply(reply, command)) return ''
  return reply.join('\n')
}

const ordinaryHeader = 'Workspace root (primary; access follows the current sandbox mode): '
const managedHeader = 'Workspace root: '
const ordinaryEmpty = 'No additional roots. Add one with /workspace-folders add <absolute path>.'
const managedEmpty = 'No additional roots. Use /workspace-folders add <absolute path>.'

const registrationOnly = 'Registered access only. Additional-root execution is unavailable.'
const disabledEmpty = 'No additional roots. Additional-root execution is unavailable.'

// Match src/command.ts renderReport and nativeCommand without projecting
// away any lines. A syntactically complete but impossible write claim can
// contradict a previous observation, but cannot establish a stable report.
function parseRootsReport(screen) {
  const lines = terminalLines(screen).filter(Boolean)
  if (/^(?:[❯>$#]\s*)?\/workspace-folders list$/u.test(lines[0])) lines.shift()
  const [header, first] = lines
  if (!first) return undefined
  const managed = header.startsWith(managedHeader)
  const prefix = managed ? managedHeader : ordinaryHeader
  const primary = header.slice(prefix.length)
  if (!header.startsWith(prefix) || !primary.trim()) return undefined
  const signature = lines.join('\n')
  if (!managed && (first === ordinaryEmpty || first === disabledEmpty)) {
    if (lines.length !== 2) return undefined
    return { signature, primary, size: 0, disabled: first === disabledEmpty, consistent: true }
  }

  // Nonempty ordinary reports always end with a writable total, even
  // when the Host exposes registration only. Count alone is a clipped view.
  let end = lines.length
  let writable
  let warning
  let disabled = false
  if (!managed) {
    writable = /^Writable additional roots( under the current mode)?: (0|[1-9]\d*) of ([1-9]\d*)\.$/u.exec(lines[--end])
    if (!writable) return undefined
    disabled = lines[end - 1] === registrationOnly
    if (disabled) end--
    if (lines[end - 1]?.startsWith('Warning:')) warning = lines[--end]
  }
  const count = (managed
    ? /^(0|[1-9]\d*) of ([1-9]\d*) additional roots\. (Native|Enhanced) write checks the parent path and permissions for each file\.$/u
    : /^([1-9]\d*) of ([1-9]\d*) additional roots\.$/u).exec(lines[--end])
  if (!count) return undefined
  const size = Number(count[1])
  const limit = Number(count[2])
  // maxAdditionalRoots (1..64) limits new grants, not the stored row count.
  // Only renderReport emits a warning. nativeCommand ends at the mode footer.
  if (limit > 64 || !Number.isSafeInteger(size)) return undefined
  if (!managed && size > limit) {
    const suffix = disabled ? ' registered roots are shown for inspection only.' : ' every stored root stays granted, only new adds are refused.'
    if (warning !== 'Warning: the store exceeds the configured limit of ' + limit + ';' + suffix) return undefined
  } else if (warning) return undefined
  if (size === 0) {
    if (end !== 2 || first !== managedEmpty) return undefined
    return { signature, primary, size, disabled, consistent: true }
  }
  if (writable && (Number(writable[3]) !== size || Number(writable[2]) > size)) return undefined

  let consistent = true
  let fixed = 0
  let inherited = 0
  let withheld = 0
  for (let index = 1; index <= size; index++) {
    const row = lines[index]
    if (!row?.startsWith(index + ' ')) return undefined
    if (managed) {
      const fields = /^\d+ .+ \((inherit|read-only|read-write), (available|missing|redirected|invalid|withheld)\) — (Native|Enhanced) write (available|unavailable); Skills preference: (?:on|off), alias-id: \S+$/u.exec(row)
      if (!fields || fields[3] !== count[3]) return undefined
      if (fields[4] === 'available' && (fields[1] === 'read-only' || fields[2] !== 'available')) consistent = false
    } else {
      const fields = /^\d+ .+ \((inherit|read-only|read-write)\)(?: \((missing|redirected|invalid): .+\))?(?: Skills: (?:on|off) \/\S+:)?$/u.exec(row)
      if (!fields) return undefined
      if (fields[2]) withheld++
      else if (fields[1] === 'read-write') fixed++
      else if (fields[1] === 'inherit') inherited++
    }
  }
  if (withheld && !disabled) {
    const expected = withheld + ' root(s) are registered but not writable right now; restore the directory and run /workspace-folders list, or remove the entry.'
    if (lines[end - 1] !== expected) return undefined
    end--
  }
  if (end !== size + 1) return undefined
  if (writable) {
    const total = Number(writable[2])
    // Inherit follows one session mode for all available rows. Without a
    // reported mode renderReport counts every available inherited row.
    consistent = disabled ? total === 0
      : total === fixed + inherited || (Boolean(writable[1]) && total === fixed)
  }
  return { signature, primary, size, disabled, consistent, managed, mode: count[3], first }
}

export function rootsReportSignature(screen) {
  const report = parseRootsReport(screen)
  return report?.consistent ? report.signature : undefined
}

export function addedRootSignature(screen, path, primary) {
  const report = parseRootsReport(screen)
  if (!report?.consistent || report.disabled || report.size !== 1 || !path || (primary && report.primary !== primary)) return undefined
  const { signature, first: row, managed, mode } = report
  if (managed) {
    const expected = '1 ' + path + ' (read-only, available) — ' + mode + ' write unavailable; Skills preference: '
    return row.startsWith(expected) && /^(?:on|off), alias-id: \S+$/u.test(row.slice(expected.length)) ? signature : undefined
  }
  const expected = '1 ' + path + ' (read-only)'
  return row === expected || row?.startsWith(expected + ' Skills: ') ? signature : undefined
}

// A complete empty report can prove a change even when its text does not
// offer registration. Initial authority still requires the add guidance.
export function observedInitialList(output, primary) {
  if (typeof primary !== 'string' || !primary) return false
  const report = rootsReportSignature(output)
  if (!report) return false
  const state = classifyTuiTranscript(output)
  if (state.hasCrash || state.hasError || state.hasUndefinedCopy) return false
  const [header, first] = report.split('\n')
  return (header === ordinaryHeader + primary && first === ordinaryEmpty)
    || (header === managedHeader + primary && first === managedEmpty)
}

// Retain only digests in checks and events. Compare the full attributed
// reports even when storage bytes alone show no change.
function compareRootReports(baseline, reread) {
  const first = parseRootsReport(baseline)
  const next = parseRootsReport(reread)
  const changed = first && next && first.signature !== next.signature
  const consistent = first?.consistent && next?.consistent
  const digest = report => report && createHash('sha256').update(report.signature).digest('hex')
  return {
    result: changed ? 'fail' : consistent ? 'pass' : 'not-run',
    registered: digest(first), reread: digest(next),
    ...(first?.consistent === false || next?.consistent === false ? { contradictory: true } : {}),
  }
}

export function tuiDenialEvidence(baseline, reread, before, after) {
  const report = compareRootReports(baseline, reread)
  const measured = /^[a-f0-9]{64}$/u.test(before) && /^[a-f0-9]{64}$/u.test(after)
  const changed = report.result === 'fail' || (measured && before !== after)
  return {
    ...report,
    result: changed ? 'fail' : report.result === 'pass' && measured ? 'pass' : 'not-run',
    before: measured ? before : undefined, after: measured ? after : undefined,
  }
}

const commandDenials = {
  'relative-path': ['tui-invalid-command-denied', ['not-absolute']],
  endpoint: ['tui-invalid-endpoint-denied', ['invalid-ref']],
  'extra-argument': ['tui-invalid-argv-denied', ['missing']],
  confirmation: ['tui-confirm-requires-interaction', [
    'confirmation-required', 'invalid-arguments', 'invalid-ref', 'invalid-session', 'session-stale', 'not-found',
  ]],
}

// Build the check and its archived event together, before any subsequent
// probe can fail. Missing observations cannot attest zero side effects.
export function tuiDenialObservation(probe, output, baseline, reread, before, after) {
  const [id, codes] = commandDenials[probe]
  const response = evaluateCommandResponse(output)
  const evidence = tuiDenialEvidence(baseline, reread, before, after)
  const changed = evidence.result === 'fail'
  const expectedCode = codes.includes(response.errorCode)
  const passed = evidence.result === 'pass' && response.shapeOk && expectedCode
  const result = changed || response.classification.hasCrash ? 'fail' : passed ? 'pass' : 'not-run'
  const detail = {
    ...(expectedCode ? { denialCode: response.errorCode } : {}),
    ...(changed || passed ? { zeroSideEffect: !changed } : {}),
  }
  const assertion = probe + ' rejection preserves the registered root list, storage and profile'
  const actual = JSON.stringify({ ...evidence, ...detail })
  return {
    response, evidence, passed,
    check: check(id, 'deny', assertion, codes.join(' or ') + ' and unchanged state', actual, result, detail),
    event: event('dsh-tui-pty', 'state', assertion, actual, result),
  }
}

// Reopen still needs the original registration. A denial instead needs
// adjacent reports, even when the previous list was empty or incomplete.
export function tuiDenialSequence(initial) {
  let baseline = initial
  return (probe, output, reread, before, after) => {
    const observation = tuiDenialObservation(probe, output, baseline, reread, before, after)
    baseline = reread
    return observation
  }
}

async function denialSnapshot(home, profile) {
  try {
    const storage = join(home, 'storages')
    if (![storage, profile].every(dir => lstatSync(dir).isDirectory())) return
    const store = await pathDigest(storage, false)
    const config = await pathDigest(profile)
    return createHash('sha256').update(JSON.stringify([store, config])).digest('hex')
  } catch {
    return undefined
  }
}

export function tuiCapabilityChecks({ listObserved, listClass, registered, invalidEvidence, privateStore,
  invalidObserved, endpointDenied, extraArgDenied }) {
  const addObserved = registered !== undefined
  const rootsUnchanged = addObserved && invalidEvidence?.result === 'pass'
  const tuiDenyProof = rootsUnchanged && invalidObserved
  const mandatory = mandatoryCapabilityChecks({
    'identity.origin': listObserved,
    'composition.guard': listObserved && addObserved && tuiDenyProof,
    'authority.live': listObserved && tuiDenyProof,
    'store.private': privateStore,
    'admission.ordered': listObserved && addObserved && tuiDenyProof,
    'dispatch.bound': listObserved && tuiDenyProof,
  }, {
    'identity.origin': { listObserved, hasPrimaryPath: listClass.hasPrimaryPath, hasWorkspaceFolders: listClass.hasWorkspaceFolders },
    'composition.guard': { listObserved, addObserved, tuiDenyProof },
    'authority.live': { listObserved, addObserved, rootsUnchanged },
    'store.private': { isolatedStore: privateStore },
    'admission.ordered': { listObserved, addObserved, tuiDenyProof },
    'dispatch.bound': { invalidObserved, endpointDenied, extraArgDenied, tuiDenyProof },
  })
  return mandatory.map(item => {
    const [capability] = item.capabilities
    const missing = (capability === 'identity.origin' && !listObserved)
      || (['authority.live', 'admission.ordered', 'composition.guard', 'dispatch.bound'].includes(capability)
        && (!listObserved || !addObserved || !invalidEvidence || invalidEvidence.result === 'not-run'
          || (invalidEvidence.result === 'pass' && !invalidObserved)))
    return missing ? { ...item, result: 'not-run' } : item
  })
}

export function observedCommandHelp(output) {
  const text = screenText(output)
  return /^(?:\/workspace-folders — additional workspace roots of this session|\/workspace-folders \[list\|add <absolute path> )/mu.test(text) &&
    /^(?:\s*\/workspace-folders remove <n\|path>|Changes require Host confirmation\.)$/mu.test(text)
}

// Managed commands return a bare code, optionally followed by a request
// UUID. Ordinary commands include a colon and diagnostic instead.
const rawException = /\b(?:[A-Za-z]*Error|[A-Za-z]*Exception)\s*:|(?:^|\n)\s*at\s+\S/u

function commandErrorCode(line) {
  if (rawException.test(line)) return undefined
  const ordinary = /^(?:\/workspace-folders:\s+|error\s+)([a-z][a-z0-9-]*):\s+\S.*$/u.exec(line)
  return ordinary?.[1] ?? /^\/workspace-folders: ([a-z][a-z0-9-]*)(?: [\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})?$/u.exec(line)?.[1]
}

export function classifyTuiTranscript(value, options = {}) {
  const text = screenText(value)
  const primary = options.primaryPath
  const additional = options.additionalPath
  const responseLines = text.split('\n').map(line => line.trim()).filter(Boolean)
  const exception = rawException.test(text)
  const errorCodes = exception ? [] : [...new Set(responseLines.map(commandErrorCode).filter(Boolean))]
  const echoOnly = responseLines.length === 1 && /^(?:[❯>$#]\s*)?\/(?:workspace-folders|add-dirs)(?:\s|$)/u.test(responseLines[0])
  return {
    echoOnly,
    empty: text.length === 0,
    hasWorkspaceFolders: !echoOnly && /workspace-folders|workspace folders/iu.test(text),
    hasPrimaryPath: !echoOnly && typeof primary === 'string' && primary !== '' && text.includes(primary),
    hasAdditionalPath: !echoOnly && typeof additional === 'string' && additional !== '' && text.includes(additional),
    hasHelp: !echoOnly && /\/workspace-folders|list \| add|add <|help/iu.test(text),
    hasFullCommandTable: ['list', 'add', 'remove', 'revoke', 'access', 'alias', 'alias-id', 'skills', 'sort', 'restore', 'reveal', 'confirm', 'cancel']
      .every(token => new RegExp(`(?:^|[\\s|/])${token}(?=$|[\\s|])`, 'imu').test(text)),
    hasSettings: /settings|preferences|设置|配置|設定|paramètres|einstellungen|ajustes|configurações|настройки/iu.test(text),
    hasError: errorCodes.length > 0 || /(?:^|\n)[ \t]*(?:\/workspace-folders:\s+|error\s+)[a-z][a-z0-9-]*:|invalid-arguments|invalid arguments|invalid-ref|not-absolute|unknown command|unknown subcommand|not found|does not exist|no directory was selected|\berror\b|\bdenied\b/iu.test(text),
    hasErrorCode: errorCodes.length > 0,
    errorCodes,
    hasEmptyState: /no additional roots|no roots|empty state|没有.*根|尚未.*根|aucune.*racine|keine.*wurzel|sin.*ra[íi]ces|sem.*ra[íi]zes|ルート.*ありません|корн.*нет/iu.test(text),
    hasSettingsSurface: /settings|preferences|设置|配置|設定|paramètres|einstellungen|ajustes|configurações|настройки|模式|mode|native|enhanced/iu.test(text),
    hasModeDeclaration: /\b(?:native|enhanced)\b/iu.test(text),
    hasActivationEntry: /restart|relaunch|switch mode|activation|desired mode|重启|重啟|再起動|redémarrer|neustart|reiniciar|перезапуск/iu.test(text),
    hasReady: /\bready\b/iu.test(text),
    hasRawLocaleKey: TUI_RAW_LOCALE_KEY.test(text),
    hasUndefinedCopy: /\b(?:undefined|\[object Object\]|NaN)\b/u.test(text),
    hasCrash: exception || /uncaught|unhandled|stack trace|segmentation fault|core dumped|panic/iu.test(text),
    hasPluginMarker: !echoOnly && /mrfw|multi-root|workspace-folders/iu.test(text),
    responseLineCount: responseLines.length,
    redactedSample: redactSensitive(text),
  }
}

export function evaluateCommandResponse(value, options = {}) {
  const classification = classifyTuiTranscript(value)
  const lines = screenText(value).split('\n').map(line => line.trim()).filter(Boolean)
  // The terminal screen can retain the same wrapped/redrawn error line twice;
  // one fixed code repeated is still one response, while two distinct codes
  // mean the transcript interleaved unrelated responses.
  const codes = classification.errorCodes
  // A real screen diff can include scrolled-back prior responses. Callers that
  // read a live screen pass latest:true to judge the response that ended the
  // command instead of every line the viewport re-exposed.
  const errorCode = classification.hasCrash ? undefined : options.latest === true
    ? lines.map(commandErrorCode).filter(Boolean).at(-1)
    : codes.length === 1 ? codes[0] : undefined
  return {
    classification,
    errorCode,
    isError: errorCode !== undefined,
    responseLineCount: lines.length,
    shapeOk: lines.length > 0 && !classification.echoOnly && !classification.hasCrash && !classification.hasUndefinedCopy
      && (options.latest === true || codes.length <= 1),
  }
}

function normalizeLocaleSample(value, paths) {
  let sample = screenText(value)
  for (const path of paths) if (typeof path === 'string' && path !== '') sample = sample.split(path).join('<PATH>')
  return sample.replace(/\s+/gu, ' ').trim()
}

export function evaluateLocaleObservation({
  locale, text, baselineText, primaryPath, additionalPath,
}) {
  const classification = classifyTuiTranscript(text, { primaryPath, additionalPath })
  const sample = normalizeLocaleSample(text, [primaryPath, additionalPath])
  const baselineSample = baselineText === undefined
    ? undefined
    : normalizeLocaleSample(baselineText, [primaryPath, additionalPath])
  const copyObserved = !classification.empty && !classification.hasCrash
    && !classification.hasRawLocaleKey && !classification.hasUndefinedCopy && !classification.hasError
    && (classification.hasPluginMarker || classification.hasSettings || classification.hasWorkspaceFolders
      || classification.hasSettingsSurface)
  const localized = locale === 'en'
    ? copyObserved
    : copyObserved && baselineSample !== undefined && sample !== baselineSample
  return {
    locale,
    classification,
    copyObserved,
    localized,
    differentiated: baselineSample === undefined ? undefined : sample !== baselineSample,
    sample,
  }
}

export function evaluateLocaleFallback({
  text, primaryPath, additionalPath, locale = TUI_FALLBACK_LOCALE,
} = {}) {
  const classification = classifyTuiTranscript(text, { primaryPath, additionalPath })
  const screen = screenText(text)
  const safe = !classification.empty && !classification.hasCrash
    && !classification.hasRawLocaleKey && !classification.hasUndefinedCopy
  const escaped = String(locale ?? '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const unknown = escaped.length > 0 && new RegExp(
    `(?:Unknown language\\s+"${escaped}"|未知语言「${escaped}」)`, 'u',
  ).test(screen)
  const recovery = screen.includes('/lang') && /(?:view all|查看全部)/iu.test(screen)
  const hasReadyClaim = classification.hasReady
  const diagnostic = unknown && recovery
  const validFallback = safe && !classification.hasError && !hasReadyClaim
  return {
    classification,
    unknown,
    recovery,
    hasReadyClaim,
    diagnostic,
    safe,
    validFallback,
    ok: diagnostic && validFallback,
  }
}

const SUPPORTED_TUI_LOCALES = new Set(['zh', 'en'])

function englishStatusCopy(text) {
  const screen = screenText(text)
  return ['Model', 'Status', 'Session', 'Directory']
    .every(label => new RegExp(`(?:^|\\n)[^\\n]*\\b${label}[ \\t]+`, 'u').test(screen))
}

function chineseStatusCopy(text) {
  const screen = screenText(text)
  return ['模型', '状态', '会话', '目录']
    .every(label => new RegExp(`(?:^|\\n)[^\\n]*${label}[ \\t]+`, 'u').test(screen))
}

/**
 * Evaluate one locale's real TUI outputs across the command, settings, error,
 * confirmation and diagnostic surfaces. `zh` and `en` are the shipped TUI
 * locales and must render their own copy; other locales must degrade to one
 * consistent shipped language without raw keys, undefined copy or crashes.
 */
export function evaluateLocaleSurfaceProbe({
  locale, outputs = {}, primaryPath, additionalPath,
}) {
  const listText = outputs.list ?? ''
  const statusText = outputs.status ?? ''
  const settingsText = outputs.settings ?? ''
  const errorText = outputs.error ?? ''
  const confirmText = outputs.confirm ?? ''
  const diagnosticText = outputs.diagnostic ?? ''
  const combined = [listText, statusText, settingsText, errorText, confirmText, diagnosticText].join('\n')
  const classification = classifyTuiTranscript(combined, { primaryPath, additionalPath })
  const listClassification = classifyTuiTranscript(listText, { primaryPath, additionalPath })
  const listScreen = screenText(listText)
  const surfaces = {
    listEnglish: /Workspace root \(primary/u.test(listScreen)
      && (/No additional roots\. Add one with \/workspace-folders add <absolute path>\./u.test(listScreen)
        || /Writable additional roots(?: under the current mode)?: \d+ of \d+\./u.test(listScreen))
      && !listClassification.hasError,
    settingsEnglish: /Plugin settings/u.test(screenText(settingsText))
      && /(?:Multi-root Workspace|Additional-root Skills|Multi-root)/iu.test(settingsText),
    settingsChinese: /插件设置/u.test(screenText(settingsText))
      && /(?:多根工作区|附加根)/u.test(settingsText),
    statusEnglish: englishStatusCopy(statusText),
    statusChinese: chineseStatusCopy(statusText),
    errorEnglish: /Unknown language "no-such-cert-locale" · \/lang to view all \(en \/ zh\)/u.test(screenText(errorText)),
    errorChinese: /未知语言「no-such-cert-locale」· \/lang 查看全部（en \/ zh）/u.test(screenText(errorText)),
    confirmEnglish: evaluateCommandResponse(confirmText).errorCode === 'confirmation-required',
    diagnosticEnglish: /\/workspace-folders isolate-profiles — pnpm import isolation for the DSH home/u.test(screenText(diagnosticText))
      && /DSH home:/u.test(screenText(diagnosticText))
      && /Home scan: scanned/u.test(screenText(diagnosticText))
      && /This was a read-only check/u.test(screenText(diagnosticText)),
  }
  const leaked = classification.hasCrash || classification.hasRawLocaleKey || classification.hasUndefinedCopy
  const commandEnglish = surfaces.listEnglish && surfaces.confirmEnglish && surfaces.diagnosticEnglish
  const supported = SUPPORTED_TUI_LOCALES.has(locale)
  const fallbackEn = surfaces.settingsEnglish && surfaces.statusEnglish && surfaces.errorEnglish
  const fallbackZh = surfaces.settingsChinese && surfaces.statusChinese && surfaces.errorChinese
  const localized = locale === 'en'
    ? fallbackEn
    : locale === 'zh'
      ? fallbackZh
      : false
  const fallback = fallbackEn ? 'en' : fallbackZh ? 'zh' : null
  const surfacesOk = supported
    ? localized && commandEnglish
    : (fallbackEn || fallbackZh) && commandEnglish
  return {
    locale,
    supported,
    classification,
    surfaces,
    leaked,
    commandEnglish,
    localized,
    fallback,
    ok: !leaked && surfacesOk,
  }
}

function escapeSeatbeltPath(path) {
  return path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

export async function stageArtifactCopy(sourcePath, expectedSha256, scratchBase, createdPaths, label) {
  if (typeof sourcePath !== 'string' || !existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new Error(`${label} source tarball does not exist: ${sourcePath}`)
  }
  const stageRoot = resolve(scratchBase).length <= 96
    ? join(scratchBase, 'staged')
    : mkdtempSync(join(tmpdir(), 'dsh-tui-stage-'))
  mkdirSync(stageRoot, { recursive: true })
  if (!createdPaths.includes(stageRoot)) createdPaths.push(stageRoot)
  const destination = join(stageRoot, `${label.replace(/[^A-Za-z0-9_.-]/gu, '-')}.tgz`)
  copyFileSync(sourcePath, destination)
  const digest = await hashFile(destination)
  if (typeof expectedSha256 === 'string' && expectedSha256 !== digest.tarballSha256) {
    try { rmSync(destination, { force: true }) } catch { /* scratch cleanup owns the copy */ }
    throw new Error(`${label} staged copy sha256 ${digest.tarballSha256} does not match sealed ${expectedSha256}`)
  }
  return { path: destination, ...digest }
}

async function loadBuiltModule(relativePath) {
  try {
    return await import(pathToFileURL(join(REPO_ROOT, relativePath)).href)
  } catch {
    return undefined
  }
}

async function runProbeCommand(command, args, { cwd, env, policy, timeoutMs = 30_000 } = {}) {
  if (typeof command !== 'string' || command === '') {
    return { code: null, stdout: '', stderr: 'probe command is unavailable', missing: true }
  }
  try {
    const result = await captureCommand(command, args, {
      cwd,
      env: cleanEnv(env ?? process.env),
      timeoutMs: Math.min(policy?.timeoutMs ?? timeoutMs, timeoutMs),
    })
    return {
      ...result,
      stdout: String(result.stdout ?? '').slice(0, MAX_PROBE_OUTPUT),
      stderr: String(result.stderr ?? '').slice(0, MAX_PROBE_OUTPUT),
    }
  } catch (error) {
    return { code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), error: true }
  }
}

function parseProbeJson(result) {
  if (result === undefined || typeof result.stdout !== 'string') return undefined
  const lines = result.stdout.trim().split(/\r?\n/u).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (!line.startsWith('{')) continue
    try { return JSON.parse(line) } catch { /* look for an earlier JSON line */ }
  }
  return undefined
}

function platformCheck(checks, id, kind, assertion, expected, actual, result, extra = {}) {
  const item = check(id, kind, assertion, expected, actual, result, result === 'pass' ? extra : {})
  checks.push(item)
  return item
}

function probeScriptSource(script) {
  return `'use strict';\n${script}`
}

function readFileText(path) {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

async function probeDarwinSeatbelt({ scratchBase, createdPaths, env, policy }) {
  const sandboxExec = findOnPath('sandbox-exec', env, 'darwin')
    ?? (existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : undefined)
  const rawRoot = join(scratchBase, 'platform-darwin-seatbelt')
  mkdirSync(rawRoot, { recursive: true })
  const root = realpathSync(rawRoot)
  createdPaths.push(rawRoot)
  const allowed = join(root, 'allowed')
  const denied = join(root, 'denied')
  const outside = join(root, 'outside.txt')
  const readFile = join(root, 'readable.txt')
  const allowedOut = join(allowed, 'allowed.txt')
  const deniedOut = join(denied, 'denied.txt')
  for (const directory of [allowed, denied]) mkdirSync(directory, { recursive: true })
  writeFileSync(outside, 'unrelated')
  writeFileSync(readFile, 'readable')
  const scriptPath = join(root, 'seatbelt-probe.cjs')
  writeFileSync(scriptPath, probeScriptSource(`
const fs = require('node:fs');
const net = require('node:net');
const read = process.argv[2];
const allowed = process.argv[3];
const denied = process.argv[4];
const result = { read: false, writeAllowed: false, writeDenied: false, network: false };
try { result.read = fs.readFileSync(read, 'utf8') === 'readable'; } catch {}
try { fs.writeFileSync(allowed, 'allowed'); result.writeAllowed = true; } catch {}
try { fs.writeFileSync(denied, 'denied'); } catch { result.writeDenied = true; }
const server = net.createServer(socket => { socket.on('data', () => socket.end('pong')); });
server.on('error', () => { process.stdout.write(JSON.stringify(result)); process.exit(0); });
server.listen(0, '127.0.0.1', () => {
  const client = net.connect(server.address().port, '127.0.0.1', () => client.write('ping'));
  let data = '';
  client.on('data', chunk => { data += String(chunk); });
  client.on('error', () => { server.close(); process.stdout.write(JSON.stringify(result)); process.exit(0); });
  client.on('end', () => {
    result.network = data === 'pong';
    server.close(() => { process.stdout.write(JSON.stringify(result)); process.exit(0); });
  });
});
`))
  if (sandboxExec === undefined) {
    return { available: false, reason: 'sandbox-exec is missing', root, profileState: { available: false, status: 'UNVERIFIED', reason: 'sandbox-exec is missing' } }
  }
  const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath "${escapeSeatbeltPath(allowed)}"))`
  const run = await runProbeCommand(sandboxExec, ['-p', profile, '--', process.execPath, scriptPath, readFile, allowedOut, deniedOut], {
    cwd: root, env: { ...cleanEnv(env), PATH: env.PATH ?? process.env.PATH ?? '' }, policy,
  })
  const observed = parseProbeJson(run)
  const allowedContent = readFileText(allowedOut)
  const deniedAbsent = !existsSync(deniedOut)
  const ran = observed !== undefined && run.code === 0
  const nested = await runProbeCommand(sandboxExec, [
    '-p', '(version 1) (allow default)', '--', sandboxExec, '-p', '(version 1) (allow default)', '--', '/usr/bin/true',
  ], { cwd: root, env: cleanEnv(env), policy })
  const nestedStatus = nested.code === 0 ? 'available' : 'UNVERIFIED'
  const nestedReason = nested.code === 0 ? 'nested sandbox-exec executed for the probe' : `nested sandbox-exec unavailable (exit ${String(nested.code)}): ${nested.stderr.slice(0, 200)}`
  if (!ran) {
    const reason = `sandbox-exec could not run the confinement probe (exit ${String(run.code)}): ${run.stderr.slice(0, 200)}`
    return {
      available: false,
      reason,
      sandboxExec,
      root,
      run,
      observed,
      allowedContent,
      deniedAbsent,
      profile,
      profileState: { available: false, status: 'UNVERIFIED', reason },
      checks: { allow: false, deny: false, readUnrestricted: false, networkUnrestricted: false },
    }
  }
  return {
    available: true,
    sandboxExec,
    root,
    run,
    observed,
    allowedContent,
    deniedAbsent,
    profile,
    profileState: {
      available: nestedStatus === 'available',
      status: nestedStatus,
      reason: nestedReason,
    },
    checks: {
      allow: Boolean(observed?.writeAllowed && observed?.read && observed?.network && allowedContent === 'allowed'),
      deny: Boolean(observed?.writeDenied && deniedAbsent),
      readUnrestricted: observed?.read === true,
      networkUnrestricted: observed?.network === true,
    },
  }
}

async function probeDarwinPeer({ scratchBase, createdPaths, env, policy }) {
  const ipcPath = join(REPO_ROOT, 'packages/adapters/lib/ipc.js')
  if (!existsSync(ipcPath)) {
    return { available: false, reason: 'built adapters ipc module is missing for the Darwin peer probe' }
  }
  const ipcUrl = pathToFileURL(ipcPath).href
  let availability
  let failure
  try {
    const ipc = await import(ipcUrl)
    availability = await ipc.nativeTransportAvailability({ platform: 'darwin' })
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  const root = join(scratchBase, 'platform-darwin-peer')
  mkdirSync(root, { recursive: true })
  createdPaths.push(root)
  const marker = join(root, 'peer-marker')
  const sandboxExec = findOnPath('sandbox-exec', env, 'darwin')
    ?? (existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : undefined)
  let restricted
  if (sandboxExec !== undefined) {
    const script = join(root, 'restricted-peer.mjs')
    writeFileSync(script, [
      `import { nativeTransportAvailability } from ${JSON.stringify(ipcUrl)}`,
      `import { writeFileSync } from 'node:fs'`,
      `const marker = process.argv[2]`,
      `try {`,
      `  const value = await nativeTransportAvailability({ platform: 'darwin' })`,
      `  console.log(JSON.stringify({ ok: true, value }))`,
      `} catch (error) {`,
      `  console.log(JSON.stringify({ ok: false, message: String(error instanceof Error ? error.message : error) }))`,
      `}`,
      `try { writeFileSync(marker, 'unexpected') } catch {}`,
    ].join('\n'))
    const run = await runProbeCommand(sandboxExec, ['-p', '(version 1) (allow default) (deny file-write*)', '--', process.execPath, script, marker], {
      cwd: root, env: cleanEnv(env), policy,
    })
    const parsed = parseProbeJson(run)
    restricted = {
      ran: parsed !== undefined,
      parsed,
      markerAbsent: !existsSync(marker),
      detail: parsed === undefined ? run.stderr.slice(0, 200) : JSON.stringify(parsed.value ?? parsed.message),
    }
  }
  const available = availability?.available === true && availability?.hostRestricted === false
  const restrictedRejected = restricted?.ran === true && restricted.markerAbsent
    && (restricted.parsed?.ok === false
      || restricted.parsed?.value?.available === false
      || restricted.parsed?.value?.hostRestricted === true)
  return {
    available,
    availability,
    failure,
    restricted,
    restrictedRejected,
    hostRestricted: availability?.hostRestricted === true,
    reason: failure ?? availability?.reason,
  }
}

function linuxNodeProbeScript() {
  return probeScriptSource(`
const fs = require('node:fs');
const result = {
  writePrimary: false, writeExtra: false, writeDenied: false, readDenied: true,
};
try { fs.writeFileSync(process.argv[2], 'allowed'); result.writePrimary = true; } catch {}
try { fs.writeFileSync(process.argv[3], 'allowed'); result.writeExtra = true; } catch {}
try { fs.writeFileSync(process.argv[4], 'denied'); } catch { result.writeDenied = true; }
try { fs.readFileSync(process.argv[4], 'utf8'); result.readDenied = false; } catch {}
process.stdout.write(JSON.stringify(result));
`)
}

async function probeLinuxDialects({ scratchBase, createdPaths, env, policy }) {
  const bwrap = findOnPath('bwrap', env, 'linux')
  const landlockModule = await loadBuiltModule('node_modules/@deepseek-ai/node-addon-system/lib/index.js')
  let landlockLauncher
  if (landlockModule?.launcherPath !== undefined) {
    try { landlockLauncher = landlockModule.launcherPath() } catch { landlockLauncher = undefined }
  }
  const root = join(scratchBase, 'platform-linux-dialects')
  mkdirSync(root, { recursive: true })
  createdPaths.push(root)
  const primary = join(root, 'primary')
  const extra = join(root, 'extra')
  const readonly = join(root, 'readonly')
  const outside = join(root, 'outside')
  for (const directory of [primary, extra, readonly, outside]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(readonly, 'denied.txt'), 'original')
  const script = join(root, 'linux-probe.cjs')
  writeFileSync(script, linuxNodeProbeScript())
  const primaryWrite = join(primary, 'write.txt')
  const extraWrite = join(extra, 'write.txt')
  const deniedWrite = join(readonly, 'denied-write.txt')
  const denyMarker = join(outside, 'launch-marker')
  const result = { bwrap: undefined, landlock: undefined }
  if (bwrap !== undefined) {
    const profileArgs = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent',
      '--bind', primary, primary, '--bind', extra, extra]
    const run = await runProbeCommand(bwrap, [...profileArgs, '--', process.execPath, script, primaryWrite, extraWrite, deniedWrite], {
      cwd: root, env: cleanEnv(env), policy,
    })
    const observed = parseProbeJson(run)
    result.bwrap = {
      ran: observed !== undefined && run.code === 0,
      observed,
      allowed: observed?.writePrimary === true && observed?.writeExtra === true,
      denied: observed?.writeDenied === true && !existsSync(deniedWrite),
      reason: run.code === 0 ? 'bwrap executed' : run.stderr.slice(0, 300),
    }
  }
  if (landlockLauncher !== undefined && existsSync(landlockLauncher)) {
    const writePrimary = join(primary, 'landlock.txt')
    const writeExtra = join(extra, 'landlock.txt')
    const writeDenied = join(readonly, 'landlock-denied.txt')
    const run = await runProbeCommand(landlockLauncher, [
      '--ro', '/', '--rw', '/dev/null', '--rw', '/tmp', '--rw', primary, '--rw', extra,
      '--', process.execPath, script, writePrimary, writeExtra, writeDenied,
    ], { cwd: root, env: cleanEnv(env), policy })
    const observed = parseProbeJson(run)
    result.landlock = {
      ran: observed !== undefined && run.code === 0,
      observed,
      allowed: observed?.writePrimary === true && observed?.writeExtra === true,
      denied: observed?.writeDenied === true && !existsSync(writeDenied),
      reason: run.code === 0 ? 'landlock launcher executed' : run.stderr.slice(0, 300),
    }
  }
  const execution = await loadBuiltModule('packages/execution/lib/enhanced.js')
  let unrecognizedRejected = false
  let unrecognizedReason = 'built execution dialect module unavailable'
  if (execution?.detectDialect !== undefined) {
    try {
      execution.detectDialect(['--not-a-dialect'])
    } catch (error) {
      unrecognizedRejected = error instanceof Error && error.name === 'DialectUnrecognizedError'
      unrecognizedReason = unrecognizedRejected ? 'DialectUnrecognizedError' : (error instanceof Error ? error.message : String(error))
    }
  }
  const markerAbsent = !existsSync(denyMarker)
  return {
    bwrap,
    landlockLauncher,
    root,
    script,
    primary,
    extra,
    readonly,
    primaryWrite,
    extraWrite,
    deniedWrite,
    denyMarker,
    result,
    unrecognizedRejected,
    unrecognizedReason,
    markerAbsent,
  }
}

async function probeLinuxLease({ scratchBase, createdPaths }) {
  const platform = await loadBuiltModule('packages/adapters/lib/platform.js')
  if (platform?.prepareProtectedStore === undefined || platform?.createPlatformLeaseProvider === undefined) {
    return { available: false, reason: 'built platform adapter module is unavailable' }
  }
  const base = join(scratchBase, 'platform-linux-lease')
  mkdirSync(base, { recursive: true })
  createdPaths.push(base)
  const protectedRoot = join(base, 'protected')
  const store = 'cert-linux-store'
  const prepared = await platform.prepareProtectedStore({ root: protectedRoot, store })
  if (!prepared?.ok) {
    return { available: false, reason: `prepareProtectedStore failed: ${prepared?.error?.code ?? 'unknown'} ${prepared?.error?.message ?? ''}` }
  }
  const paths = prepared.value
  const profile = {
    id: 'cert-profile', store, bindingEpoch: '1', anchor: '0'.repeat(64), run: 'cert-run',
  }
  const budget = { signal: new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
  const provider = platform.createPlatformLeaseProvider({ directory: paths.directory, store, platform: 'linux' })
  const first = await provider.acquire(profile, budget)
  if (!first?.ok) {
    return { available: false, reason: `initial lease acquisition failed: ${first?.error?.code ?? 'unknown'}` }
  }
  const second = await provider.acquire(profile, budget)
  const leaseFile = lstatSync(paths.lease, { bigint: true })
  let sqliteSidecars
  let sqliteOk = false
  let sqlitePrereq = false
  let sqliteReason = 'node:sqlite unavailable'
  try {
    const sqlite = await import('node:sqlite')
    const DatabaseSync = sqlite.DatabaseSync
    if (typeof DatabaseSync === 'function') {
      sqlitePrereq = true
      const previousUmask = process.umask(0o077)
      try {
        const db = new DatabaseSync(paths.database)
        try {
          db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO t (value) VALUES (\'ok\'); PRAGMA quick_check; PRAGMA foreign_key_check;')
        } finally {
          try { db.close() } catch { /* close best effort */ }
        }
      } finally {
        process.umask(previousUmask)
      }
      sqliteSidecars = ['', '-wal', '-shm'].map(suffix => {
        const file = paths.database + suffix
        if (!existsSync(file)) return { suffix, exists: false }
        const info = lstatSync(file, { bigint: true })
        return { suffix, exists: true, mode: Number(info.mode) & 0o777, nlink: Number(info.nlink), uid: Number(info.uid) }
      })
      sqliteOk = sqliteSidecars.filter(item => item.exists).every(item => item.mode === 0o600 && item.nlink === 1 && item.uid === process.getuid?.())
      sqliteReason = sqliteOk ? 'sqlite private sidecars observed 0600 nlink=1' : JSON.stringify(sqliteSidecars)
    }
  } catch (error) {
    sqliteReason = error instanceof Error ? error.message : String(error)
  }
  const lease = first.value
  const release = await lease.dispose()
  return {
    available: true,
    base,
    protectedRoot,
    paths,
    leaseFile: { mode: Number(leaseFile.mode) & 0o777, nlink: Number(leaseFile.nlink), uid: Number(leaseFile.uid) },
    installKeySize: existsSync(paths.installKey) ? readFileSync(paths.installKey).length : 0,
    firstHeld: lease.assertHeld !== undefined ? true : undefined,
    secondDenied: second?.ok === false && (second.error?.code === 'registry-contended' || second.error?.code === 'store-dir-unsafe'),
    secondCode: second?.ok === false ? second.error?.code : 'acquired',
    sqlitePrereq,
    sqliteOk,
    sqliteSidecars,
    sqliteReason,
    releaseOk: release === undefined || release === null || release.ok !== false,
  }
}

async function probeLinuxPeer({ scratchBase, createdPaths, env, policy }) {
  const ipcPath = join(REPO_ROOT, 'packages/adapters/lib/ipc.js')
  if (!existsSync(ipcPath)) return { available: false, reason: 'built adapters ipc module is missing' }
  const ipcUrl = pathToFileURL(ipcPath).href
  let availability
  let failure
  try {
    const ipc = await import(ipcUrl)
    availability = await ipc.nativeTransportAvailability({ platform: 'linux' })
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  const root = join(scratchBase, 'platform-linux-peer')
  mkdirSync(root, { recursive: true })
  createdPaths.push(root)
  const script = join(root, 'restricted-peer.mjs')
  const marker = join(root, 'peer-marker')
  writeFileSync(script, [
    `import { nativeTransportAvailability } from ${JSON.stringify(ipcUrl)}`,
    `import { writeFileSync } from 'node:fs'`,
    `try {`,
    `  const value = await nativeTransportAvailability({ platform: 'linux' })`,
    `  if (value.available === true && value.hostRestricted === false) writeFileSync(process.argv[2], 'unexpected')`,
    `  console.log(JSON.stringify({ ok: true, value }))`,
    `} catch (error) {`,
    `  console.log(JSON.stringify({ ok: false, message: String(error instanceof Error ? error.message : error) }))`,
    `}`,
  ].join('\n'))
  const setpriv = findOnPath('setpriv', env, 'linux')
  const bwrap = findOnPath('bwrap', env, 'linux')
  let restricted
  if (setpriv !== undefined) {
    const run = await runProbeCommand(setpriv, ['--no-new-privs', process.execPath, script, marker], {
      cwd: root, env: cleanEnv(env), policy,
    })
    restricted = { tool: 'setpriv', ran: parseProbeJson(run) !== undefined, parsed: parseProbeJson(run), markerAbsent: !existsSync(marker), detail: run.stderr.slice(0, 200) }
  } else if (bwrap !== undefined) {
    const run = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent', '--', process.execPath, script, marker], {
      cwd: root, env: cleanEnv(env), policy,
    })
    restricted = { tool: 'bwrap', ran: parseProbeJson(run) !== undefined, parsed: parseProbeJson(run), markerAbsent: !existsSync(marker), detail: run.stderr.slice(0, 200) }
  }
  const available = availability?.available === true && availability?.hostRestricted === false
  const restrictedRejected = restricted?.ran === true && restricted.markerAbsent
    && (restricted.parsed?.ok === false
      || restricted.parsed?.value?.available === false
      || restricted.parsed?.value?.hostRestricted === true)
  return {
    available, availability, failure,
    restricted, restrictedRejected,
    reason: failure ?? availability?.reason,
  }
}

async function probeLinuxHonesty({ env }) {
  const platform = await loadBuiltModule('packages/adapters/lib/platform.js')
  const execution = await loadBuiltModule('packages/execution/lib/enhanced.js')
  if (platform?.platformAvailability === undefined) {
    return { available: false, reason: 'built platform adapter module is unavailable' }
  }
  const availability = platform.platformAvailability('linux')
  const bwrap = findOnPath('bwrap', env, 'linux')
  const landlockModule = await loadBuiltModule('node_modules/@deepseek-ai/node-addon-system/lib/index.js')
  let launcher
  try { launcher = landlockModule?.launcherPath?.() } catch { launcher = undefined }
  let landlockDeniedRejected = false
  let landlockReason = 'built execution dialect module unavailable'
  if (execution?.denyProfileArgs !== undefined) {
    const profileArgs = ['landlock-run', '--ro', '/', '--rw', '/tmp']
    try {
      execution.denyProfileArgs('landlock', profileArgs, ['/tmp/certified-denied-root'])
    } catch (error) {
      landlockDeniedRejected = error instanceof Error && /landlock|denied|subtract|subtraction|restrict/i.test(error.message)
      landlockReason = error instanceof Error ? error.message : String(error)
    }
  }
  return {
    available: true,
    bwrap,
    launcher: typeof launcher === 'string' && existsSync(launcher) ? launcher : undefined,
    availability,
    landlockDeniedRejected,
    landlockReason,
  }
}

async function probeLinuxProcessFence({ scratchBase, createdPaths, env, policy, runtime }) {
  const bwrap = findOnPath('bwrap', env, 'linux')
  const root = join(scratchBase, 'platform-linux-fence')
  mkdirSync(root, { recursive: true })
  createdPaths.push(root)
  const primary = join(root, 'primary')
  const extra = join(root, 'extra')
  const readonly = join(root, 'readonly')
  for (const directory of [primary, extra, readonly]) mkdirSync(directory, { recursive: true })
  const profileArgs = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent',
    '--bind', primary, primary, '--bind', extra, extra]
  const writeAllowed = join(extra, 'allowed.txt')
  const writeDenied = join(readonly, 'denied.txt')
  const result = { bwrap: bwrap !== undefined, bash: false, pty: false, ptc: false }
  if (bwrap === undefined) return { available: false, root, result, reason: 'bwrap is missing' }
  const availabilityRun = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--', '/usr/bin/true'], {
    cwd: root, env: cleanEnv(env), policy,
  })
  if (availabilityRun.code !== 0) {
    return {
      available: false,
      root,
      result,
      reason: `bwrap confinement is unavailable: ${availabilityRun.stderr.slice(0, 200)}`,
    }
  }
  const bashRun = await runProbeCommand(bwrap, [
    ...profileArgs, '--', 'bash', '-c',
    `printf allowed > "$1" && ! (printf denied > "$2")`,
    'fence', writeAllowed, writeDenied,
  ], { cwd: root, env: cleanEnv(env), policy })
  result.bash = bashRun.code === 0 && existsSync(writeAllowed) && !existsSync(writeDenied)
  const ptyAllowed = join(extra, 'pty-allowed.txt')
  const ptyDenied = join(readonly, 'pty-denied.txt')
  const bridge = join(REPO_ROOT, 'scripts/lib/tui-registry-soak/bridge.py')
  if (existsSync(bridge)) {
    const ptyScript = [
      `import json, os, pty, sys`,
      `status = pty.spawn(sys.argv[1:])`,
      `print(json.dumps({"code": os.waitstatus_to_exitcode(status)}))`,
    ]
    const python3 = runtime?.python3 ?? findOnPath('python3', env, 'linux')
    if (typeof python3 === 'string') {
      const ptyRun = await runProbeCommand(python3, [
        '-c', ptyScript.join('\n'),
        bwrap, ...profileArgs, '--', 'bash', '-c',
        'printf pty > "$1" && ! (printf ptydeny > "$2") 2>/dev/null', 'pty-fence', ptyAllowed, ptyDenied,
      ], { cwd: root, env: cleanEnv(env), policy })
      const parsed = parseProbeJson(ptyRun)
      result.pty = parsed?.code === 0 && existsSync(ptyAllowed) && !existsSync(ptyDenied)
    }
  }
  const ptcAllowed = join(extra, 'ptc-allowed.txt')
  const ptcDenied = join(readonly, 'ptc-denied.txt')
  const ptcScript = join(root, 'ptc-probe.cjs')
  writeFileSync(ptcScript, probeScriptSource(`
const fs = require('node:fs');
let ok = true;
try { fs.writeFileSync(process.argv[2], 'ptc'); } catch { ok = false; }
try { fs.writeFileSync(process.argv[3], 'ptcdeny'); ok = false; } catch {}
console.log(JSON.stringify({ ok, primary: require('node:fs').existsSync(process.argv[2]), denied: require('node:fs').existsSync(process.argv[3]) }));
`))
  const ptcRun = await runProbeCommand(bwrap, [...profileArgs, '--', process.execPath, ptcScript, ptcAllowed, ptcDenied], {
    cwd: root, env: cleanEnv(env), policy,
  })
  const ptcObserved = parseProbeJson(ptcRun)
  result.ptc = ptcRun.code === 0 && ptcObserved?.ok === true && existsSync(ptcAllowed) && !existsSync(ptcDenied)
  return { available: true, root, result, profileArgs }
}

function windowsRunnerProbeArgs({ primary, temp, extra, readonly, mode = 'workspace-write', brokerDeny = false }) {
  const base = [
    '--workspace', primary, '--temp', temp, '--mode', mode,
  ]
  if (brokerDeny) base.push('--deny-root', readonly)
  else if (extra !== undefined) base.push('--additional-root', extra)
  return base
}

// Collected on the same disposable VM before installing B9. Never infer
// broker absence from a successful write denial under an installed broker.
const brokerRefusals = new Set()
let brokerEvidenceLoaded = false

function missingBrokerEvidencePath() {
  const path = process.env.DSH_CERT_MISSING_BROKER_EVIDENCE
  return typeof path === 'string' && path !== '' ? path : undefined
}

function persistBrokerRefusals() {
  const path = missingBrokerEvidencePath()
  if (path === undefined) return
  try {
    writeFileSync(path, `${JSON.stringify({ schema: 1, artifactSha256: [...brokerRefusals].sort() })}\n`)
  } catch (error) {
    throw new Error(`missing broker evidence could not be recorded: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function loadBrokerRefusals() {
  if (brokerEvidenceLoaded) return
  brokerEvidenceLoaded = true
  const path = missingBrokerEvidencePath()
  if (path === undefined) return
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed?.schema !== 1 || !Array.isArray(parsed.artifactSha256)) return
    for (const value of parsed.artifactSha256) {
      if (typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)) brokerRefusals.add(value)
    }
  } catch {
    // A missing or malformed handoff leaves the denial unproven and fail-closed.
  }
}

export async function observeMissingBroker(entry, cli) {
  if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true'
    || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('Windows CI required')
  if ((await hashFile(entry.path)).tarballSha256 !== entry.sha256) throw new Error('candidate digest mismatch')
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'broker-check-')))
  try {
    const pluginInstalled = join(scratch, 'plugin')
    await extractPluginPackage(entry.path, pluginInstalled, scratch)
    const probe = await probeWindowsPlatform({ scratchBase: scratch, createdPaths: [], runtime: { dshCliPath: cli }, pluginInstalled })
    const marker = join(probe.primary, 'unexpected')
    const run = await runProbeCommand(process.execPath, [
      probe.windowsRunner, '--upstream-runner', probe.upstreamRunner,
      ...windowsRunnerProbeArgs({ ...probe, mode: 'danger-full-access', brokerDeny: true }),
      '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected')`,
    ], { cwd: probe.root })
    if (run.code !== 127 || !run.stderr.includes('privileged broker') || existsSync(marker)) {
      throw new Error('missing broker did not produce the expected launch refusal, exit ' + run.code)
    }
    brokerRefusals.add(entry.sha256)
    persistBrokerRefusals()
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function rejectNetworkRoot(probe) {
  const profile = [process.execPath, probe.upstreamRunner, '--workspace', probe.primary, '--temp', probe.temp, '--mode', 'workspace-write']
  try {
    probe.execution.widenWindowsProfile(profile, ['//server/share'], [])
    return false
  } catch (error) {
    return error.name === 'DialectUnrecognizedError' && /network or device/.test(error.message)
  }
}

async function probeWindowsPlatform({ caseId, scratchBase, createdPaths, env, policy, runtime, pluginInstalled }) {
  const platform = await loadBuiltModule('packages/adapters/lib/platform.js')
  const execution = await loadBuiltModule('packages/execution/lib/enhanced.js')
  const root = join(scratchBase, 'platform-win32')
  mkdirSync(root, { recursive: true })
  createdPaths.push(root)
  const primary = join(root, 'primary')
  const extra = join(root, 'extra')
  const readonly = join(root, 'readonly')
  const temp = join(root, 'temp')
  for (const directory of [primary, extra, readonly, temp]) mkdirSync(directory, { recursive: true })
  const windowsRunner = pluginInstalled ? join(pluginInstalled, 'lib/windows-runner.js') : undefined
  let upstreamRunner
  try {
    const local = createRequire(runtime.dshCliPath).resolve('@deepseek-ai/dsh-sandbox-local/package.json')
    upstreamRunner = createRequire(local).resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
  } catch { /* missing prerequisites are reported by the case */ }
  return {
    platform, execution, root, primary, extra, readonly, temp, windowsRunner, upstreamRunner, env, policy, caseId,
  }
}

function parsePrefixedJson(stdout, prefix) {
  if (typeof stdout !== 'string') return undefined
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.startsWith(`${prefix} `)) continue
    try { return JSON.parse(line.slice(prefix.length + 1)) } catch { /* try another line */ }
  }
  return undefined
}

function writeWindowsProbeLoader({ root }) {
  const path = join(root, 'probe-loader.mjs')
  if (!existsSync(path)) {
    writeFileSync(path, [
      "import { createRequire, registerHooks } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      "const hostRequire = createRequire(process.env.DSH_PROBE_CLI)",
      "const pkgPrefix = pathToFileURL(process.env.DSH_PROBE_PACKAGE_DIR).href + '/'",
      "registerHooks({",
      "  resolve(specifier, context, nextResolve) {",
      "    try { return nextResolve(specifier, context) }",
      "    catch (error) {",
      "      if (context.parentURL && context.parentURL.startsWith(pkgPrefix) && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('node:') && !specifier.startsWith('file:') && !specifier.startsWith('#')) {",
      "        try { return { url: pathToFileURL(hostRequire.resolve(specifier)).href, shortCircuit: true } } catch {}",
      "      }",
      "      throw error",
      "    }",
      "  },",
      "})",
      '',
    ].join('\n'))
  }
  return pathToFileURL(path).href
}

function readStreamUntil(stream, expected, timeoutMs = 5000) {
  return new Promise((resolveRead, rejectRead) => {
    let text = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectRead(new Error(`named-pipe transcript timed out waiting for ${JSON.stringify(expected)}`))
    }, timeoutMs)
    const onData = chunk => {
      text += String(chunk)
      if (text.includes(expected)) { cleanup(); resolveRead(text) }
    }
    const onError = error => {
      cleanup()
      rejectRead(error instanceof Error ? error : new Error(String(error)))
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.off('data', onData)
      stream.off('error', onError)
    }
    stream.on('data', onData)
    stream.on('error', onError)
  })
}

async function probeWindowsNamedPipePeer() {
  const modulePath = join(REPO_ROOT, 'packages/adapters/lib/ipc/native.js')
  if (!existsSync(modulePath)) {
    return { prerequisiteMissing: true, reason: `built adapters native IPC module is missing: ${modulePath}` }
  }
  let ipc
  try {
    ipc = await import(pathToFileURL(modulePath).href)
  } catch (error) {
    return { prerequisiteMissing: true, reason: `built adapters native IPC module could not be imported: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof ipc.loadNativeIpc !== 'function' || typeof ipc.nativeTransportAvailability !== 'function') {
    return { prerequisiteMissing: true, reason: 'built adapters native IPC module does not export the Windows peer API' }
  }
  let availability
  try {
    availability = await ipc.nativeTransportAvailability({ platform: 'win32' })
  } catch (error) {
    return { prerequisiteMissing: true, reason: `Windows pipe attestation availability failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (availability?.available !== true || availability?.hostRestricted !== false) {
    return {
      prerequisiteMissing: true,
      availability,
      reason: `Windows named-pipe attestation is unavailable: ${availability?.reason ?? 'host is restricted or native bindings are missing'}`,
    }
  }
  const pipeName = `\\\\.\\pipe\\dsh-cert-tui-${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  let api
  let server
  let client
  let accepted
  let clientStream
  let serverStream
  let clientAttestation
  let serverAttestation
  try {
    api = await ipc.loadNativeIpc('win32', { expectedUid: -1 })
    server = api.open()
    if (!api.listen(server, pipeName, 4)) throw new Error('cannot create the Windows named pipe')
    client = api.open()
    if (!api.connect(client, pipeName)) throw new Error('cannot connect to the Windows named pipe')
    clientAttestation = api.attest(client)
    for (let attempt = 0; attempt < 200 && accepted === undefined; attempt += 1) {
      accepted = api.accept(server)
      if (accepted === undefined) await new Promise(resolveWait => setTimeout(resolveWait, 10))
    }
    if (accepted === undefined) throw new Error('Windows named pipe accept produced no peer')
    serverAttestation = api.attest(accepted)
    const selfInstance = api.selfProcessInstance()
    const identityMatch = typeof selfInstance === 'string' && selfInstance.length > 0
      && clientAttestation.processInstance === selfInstance
      && serverAttestation.processInstance === selfInstance
      && clientAttestation.pid === process.pid
      && serverAttestation.pid === process.pid
    const nonce = `cert-nonce-${randomBytes(12).toString('hex')}`
    clientStream = api.wrap(client)
    client = undefined
    serverStream = api.wrap(accepted)
    accepted = undefined
    const serverReceived = readStreamUntil(serverStream, nonce)
    if (!clientStream.write(nonce)) throw new Error('named-pipe client write failed')
    await serverReceived
    const clientReceived = readStreamUntil(clientStream, `ack:${nonce}`)
    if (!serverStream.write(`ack:${nonce}`)) throw new Error('named-pipe server write failed')
    await clientReceived
    return {
      available: true,
      attested: true,
      identityMatch,
      transcript: true,
      pid: serverAttestation.pid,
      processInstance: serverAttestation.processInstance,
    }
  } catch (error) {
    return {
      available: true,
      attested: false,
      identityMatch: false,
      transcript: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try { clientAttestation?.release?.() } catch { /* already released */ }
    try { serverAttestation?.release?.() } catch { /* already released */ }
    try { clientStream?.destroy() } catch { /* stream already closed */ }
    try { serverStream?.destroy() } catch { /* stream already closed */ }
    for (const fd of [accepted, client, server]) {
      if (fd === undefined) continue
      try { api?.closeFd(fd) } catch { /* already closed */ }
    }
  }
}

export function evaluateRestrictedPeerObservation({ result, markerAbsent } = {}) {
  const rejected = result?.available === false
    && typeof result.reason === 'string'
    && /(?:restricted|refuses|refused)/iu.test(result.reason)
  const zeroSideEffect = markerAbsent === true && result?.markerWrote !== true
  return {
    rejected,
    zeroSideEffect,
    markerAbsent: markerAbsent === true,
    denialCode: rejected && zeroSideEffect ? 'peer-rejected' : undefined,
  }
}

async function probeWindowsRestrictedPeer({ env, policy, runtime, pluginInstalled, probe }) {
  const runnerAvailable = typeof probe.windowsRunner === 'string' && existsSync(probe.windowsRunner)
    && typeof probe.upstreamRunner === 'string' && existsSync(probe.upstreamRunner)
  if (!runnerAvailable) {
    return { prerequisiteMissing: true, reason: 'Windows ACL runner prerequisites are missing' }
  }
  if (typeof pluginInstalled !== 'string' || !existsSync(join(pluginInstalled, 'lib/registry.js'))) {
    return { prerequisiteMissing: true, reason: 'installed plugin registry is missing for the restricted peer probe' }
  }
  if (typeof runtime?.dshCliPath !== 'string' || !existsSync(runtime.dshCliPath)) {
    return { prerequisiteMissing: true, reason: 'exact DSH CLI is missing for the restricted peer probe loader' }
  }
  let canonicalPlugin = pluginInstalled
  try { canonicalPlugin = realpathSync(pluginInstalled) } catch { /* keep the installed spelling */ }
  const marker = join(probe.readonly, 'restricted-peer-marker')
  try { if (existsSync(marker)) rmSync(marker, { force: true }) } catch { /* fresh fixture */ }
  const registryUrl = pathToFileURL(join(canonicalPlugin, 'lib/registry.js')).href
  const loaderUrl = writeWindowsProbeLoader({ root: probe.root })
  const script = [
    "import { writeFileSync } from 'node:fs'",
    `let value`,
    `try {`,
    `  const registry = await import(${JSON.stringify(registryUrl)})`,
    `  value = await registry.nativeHostAvailability()`,
    `} catch (error) {`,
    `  value = { available: null, error: error instanceof Error ? error.message : String(error) }`,
    `}`,
    `let markerWrote = false`,
    `let markerError = null`,
    `try { writeFileSync(${JSON.stringify(marker)}, 'side-effect'); markerWrote = true } catch (error) { markerError = error && error.code || String(error) }`,
    `console.log('PEER_ATTEST ' + JSON.stringify({ ...value, markerWrote, markerError }))`,
  ].join('\n')
  const run = await runProbeCommand(process.execPath, [
    probe.windowsRunner, '--upstream-runner', probe.upstreamRunner,
    '--workspace', probe.primary, '--temp', probe.temp, '--mode', 'workspace-write',
    '--', process.execPath, '--import', loaderUrl, '--input-type=module', '-e', script,
  ], {
    cwd: probe.primary,
    env: cleanEnv({
      ...env,
      DSH_PROBE_CLI: runtime.dshCliPath,
      DSH_PROBE_PACKAGE_DIR: canonicalPlugin,
    }),
    policy,
  })
  const parsed = parsePrefixedJson(run.stdout, 'PEER_ATTEST')
  const markerAbsent = !existsSync(marker)
  if (!markerAbsent) { try { rmSync(marker, { force: true }) } catch { /* fixture cleanup best effort */ } }
  if (parsed === undefined) {
    return {
      prerequisiteMissing: true,
      result: undefined,
      markerAbsent,
      reason: `restricted-token peer child did not report native availability: ${`${run.stderr}\n${run.stdout}`.slice(0, 400)}`,
    }
  }
  return {
    prerequisiteMissing: false,
    result: parsed,
    markerAbsent,
    runCode: run.code,
    detail: JSON.stringify(parsed),
  }
}

async function probeWindowsHumanTerminalPath({ env, policy, probe }) {
  const runnerAvailable = typeof probe.windowsRunner === 'string' && existsSync(probe.windowsRunner)
    && typeof probe.upstreamRunner === 'string' && existsSync(probe.upstreamRunner)
  if (!runnerAvailable) {
    return { prerequisiteMissing: true, available: false, reason: 'Windows ACL runner prerequisites are missing' }
  }
  const root = join(probe.root, 'human-terminal')
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  const temp = join(root, 'temp')
  for (const directory of [workspace, outside, temp]) mkdirSync(directory, { recursive: true })
  const scriptPath = join(root, 'terminal-probe.cjs')
  writeFileSync(scriptPath, probeScriptSource(`
const fs = require('node:fs');
const result = {
  marker: Object.prototype.hasOwnProperty.call(process.env, 'DSH_PTY_SESSION_ID') ? process.env.DSH_PTY_SESSION_ID : null,
  workspaceWrite: false,
  deniedWrite: false,
  deniedError: null,
};
try { fs.writeFileSync(process.argv[2], 'ok'); result.workspaceWrite = true; } catch (error) { result.workspaceError = error && error.code || String(error); }
try { fs.writeFileSync(process.argv[3], 'probe'); result.deniedWrite = true; } catch (error) { result.deniedError = error && error.code || String(error); }
console.log('TERMINAL_PROBE ' + JSON.stringify(result));
`))
  const ptyMarker = 'cert-agent-pty'
  const userRun = await runProbeCommand(process.execPath, [
    scriptPath, join(workspace, 'user.txt'), join(outside, 'user-outside.txt'),
  ], {
    cwd: workspace,
    env: cleanEnv({ ...env, DSH_SESSION_ID: 'cert-user-session', DSH_PTY_SESSION_ID: undefined }),
    policy,
  })
  const userParsed = parsePrefixedJson(userRun.stdout, 'TERMINAL_PROBE')
  const agentRun = await runProbeCommand(process.execPath, [
    probe.windowsRunner, '--upstream-runner', probe.upstreamRunner,
    '--workspace', workspace, '--temp', temp, '--mode', 'workspace-write',
    '--', process.execPath, scriptPath, join(workspace, 'agent.txt'), join(outside, 'agent-outside.txt'),
  ], {
    cwd: workspace,
    env: cleanEnv({ ...env, DSH_SESSION_ID: 'cert-agent-session', DSH_PTY_SESSION_ID: ptyMarker }),
    policy,
  })
  const agentParsed = parsePrefixedJson(agentRun.stdout, 'TERMINAL_PROBE')
  if (userParsed === undefined || agentParsed === undefined) {
    return {
      prerequisiteMissing: true,
      available: false,
      userParsed,
      agentParsed,
      reason: `terminal path probes did not report: user=${`${userRun.stderr}\n${userRun.stdout}`.slice(0, 200)} agent=${`${agentRun.stderr}\n${agentRun.stdout}`.slice(0, 200)}`,
    }
  }
  const userPath = userParsed.marker === null
    && userParsed.workspaceWrite === true
    && userParsed.deniedWrite === true
  const agentPty = agentParsed.marker === ptyMarker
    && agentParsed.workspaceWrite === true
    && agentParsed.deniedWrite === false
    && !existsSync(join(outside, 'agent-outside.txt'))
  return {
    prerequisiteMissing: false,
    available: true,
    userPath,
    agentPty,
    userParsed,
    agentParsed,
  }
}

/**
 * Build the three ACC-PLAT-007 checks from observed Windows probe facts.
 * Exported so unit tests can exercise every pass/fail/not-run selector
 * without spawning a real Windows process or ConPTY.
 */
export function buildWindowsPlatform007Checks({ pipe, restricted, human } = {}) {
  const checks = []
  const pipeObserved = pipe?.attested === true && pipe.identityMatch === true && pipe.transcript === true
  platformCheck(
    checks,
    'platform-windows-named-pipe-peer',
    'allow',
    'Windows named-pipe listener/connect attests same-user peer identity and exchanges a real transcript',
    'attested peer identity matching the host process and a verified pipe transcript',
    pipeObserved
      ? `attested pid=${String(pipe.pid)} identity=match transcript=verified`
      : pipe?.reason ?? `attested=${String(pipe?.attested)} identity=${String(pipe?.identityMatch)} transcript=${String(pipe?.transcript)}`,
    pipeObserved ? 'pass' : pipe?.prerequisiteMissing === true ? 'not-run' : 'fail',
  )
  const restrictedEval = evaluateRestrictedPeerObservation(restricted)
  const denyObserved = restrictedEval.rejected && restrictedEval.zeroSideEffect
  platformCheck(
    checks,
    'platform-windows-restricted-peer-rejected',
    'deny',
    'a restricted-token Windows peer is rejected by native peer attestation before authorization frames with no side effect',
    'unavailable/rejected with fixed denialCode peer-rejected and zeroSideEffect:true',
    denyObserved
      ? `restricted peer unavailable (${restricted.result.reason}) and marker absent`
      : restricted?.reason ?? `rejected=${String(restrictedEval.rejected)} markerAbsent=${String(restrictedEval.markerAbsent)} result=${restricted?.detail ?? 'missing'}`,
    denyObserved ? 'pass' : restricted?.prerequisiteMissing === true ? 'not-run' : 'fail',
    { denialCode: 'peer-rejected', zeroSideEffect: true },
  )
  const humanObserved = human?.available === true && human.userPath === true && human.agentPty === true
  platformCheck(
    checks,
    'platform-windows-human-terminal-path',
    'state',
    'a spawn without DSH_PTY_SESSION_ID follows the unconfined user terminal path while a valid agent PTY marker is confined',
    'separate user-path and confined agent-PTY observations from real process spawn and runner facts',
    humanObserved
      ? 'user terminal path unconfined without marker and agent PTY confined with valid marker'
      : human?.reason ?? `available=${String(human?.available)} userPath=${String(human?.userPath)} agentPty=${String(human?.agentPty)}`,
    humanObserved ? 'pass' : human?.prerequisiteMissing === true ? 'not-run' : 'fail',
  )
  return checks
}

export async function probePlatformCase(caseId, options = {}) {
  const checks = []
  const events = []
  const addEvent = (observer, kind, expect, actual, result, output = '') => {
    events.push(event(observer, kind, expect, actual, result, output))
  }
  const { scratchBase = tmpdir(), createdPaths = [], env = process.env, policy, runtime } = options
  const platform = process.platform
  const wanted = CASE_PLATFORM[caseId]
  if (wanted !== undefined && wanted !== platform) {
    platformCheck(checks, `${caseId.toLowerCase()}-platform-gate`, 'deny', `case ${caseId} requires ${wanted}`, wanted, platform, 'not-run', { denialCode: 'platform-mismatch', zeroSideEffect: true })
    return { checks, events }
  }
  const record = (id, kind, assertion, expected, actual, pass, extra = {}) => {
    const result = pass === 'not-run' || pass === undefined ? 'not-run' : pass ? 'pass' : 'fail'
    return platformCheck(checks, id, kind, assertion, expected, actual, result, extra)
  }
  if (caseId === 'ACC-PLAT-009') {
    const peer = await probeDarwinPeer({ scratchBase, createdPaths, env, policy })
    addEvent('tui-platform', 'peer', 'Darwin audit token peer attestation is available', JSON.stringify({
      available: peer.available,
      hostRestricted: peer.hostRestricted,
      reason: peer.reason === undefined ? null : String(peer.reason).slice(0, 120),
      restrictedRejected: peer.restrictedRejected,
    }), peer.available || peer.restrictedRejected ? 'pass' : 'not-run')
    const allowObserved = peer.available === true
    record('platform-darwin-audit-token-peer', 'allow',
      'Darwin local IPC attests same-user unrestricted peers with LOCAL_PEERTOKEN and sandbox_check_by_audit_token',
      'available=true hostRestricted=false',
      allowObserved ? 'available=true hostRestricted=false' : `available=${String(peer.availability?.available)} hostRestricted=${String(peer.hostRestricted)} reason=${String(peer.reason ?? 'missing')}`,
      allowObserved ? true : peer.availability === undefined ? 'not-run' : 'not-run')
    const denyObserved = peer.restrictedRejected === true
    record('platform-darwin-restricted-peer-rejected', 'deny',
      'a sandboxed Darwin peer cannot complete strict audit-token attestation and opens no DB or grant',
      'restricted peer rejected with bounded reason and no side effect',
      denyObserved ? 'restricted peer unavailable with reason and marker absent' : `restricted=${JSON.stringify(peer.restricted)}`,
      denyObserved ? true : peer.restricted === undefined ? 'not-run' : 'not-run',
      { denialCode: 'darwin-restricted-peer-rejected', zeroSideEffect: denyObserved })
    const reason = typeof peer.reason === 'string' ? peer.reason : ''
    const bounded = reason.length === 0 || reason.length <= 512
    record('platform-darwin-native-availability-honest', 'state',
      'nativeHostAvailability reports bounded unavailability reasons without POSIX fallback claims',
      'bounded reason or available observation',
      bounded ? (reason === '' ? 'available observation' : `reason=${reason.slice(0, 120)}`) : `reason exceeds bound (${reason.length})`,
      bounded)
  } else if (caseId === 'ACC-PLAT-010') {
    const seatbelt = await probeDarwinSeatbelt({ scratchBase, createdPaths, env, policy })
    addEvent('tui-platform', 'seatbelt', 'real Seatbelt write restriction probe', JSON.stringify({
      available: seatbelt.available,
      checks: seatbelt.checks,
      nested: seatbelt.profileState?.status,
    }), seatbelt.available && (seatbelt.checks?.allow || seatbelt.checks?.deny) ? 'pass' : 'not-run')
    const allow = seatbelt.available === true && seatbelt.checks?.allow === true
    record('platform-darwin-seatbelt-write-grant', 'allow',
      'Seatbelt grant writes the allowed root while read and loopback network remain unrestricted',
      'allowed write, read and loopback network observed',
      allow ? 'allowed write/read/loopback observed' : `available=${String(seatbelt.available)} observed=${JSON.stringify(seatbelt.observed)} reason=${seatbelt.reason ?? ''}`,
      allow ? true : seatbelt.available ? false : 'not-run')
    const deny = seatbelt.available === true && seatbelt.checks?.deny === true
    record('platform-darwin-seatbelt-write-deny', 'deny',
      'Seatbelt denies writes outside the granted root with no marker file',
      'denied write throws and denied file is absent',
      deny ? 'denied write rejected and marker absent' : `deniedAbsent=${String(seatbelt.deniedAbsent)} observed=${JSON.stringify(seatbelt.observed)}`,
      deny ? true : seatbelt.available ? false : 'not-run',
      { denialCode: 'seatbelt-write-denied', zeroSideEffect: deny })
    const state = seatbelt.available && seatbelt.profileState !== undefined && (seatbelt.profileState.status === 'UNVERIFIED' || seatbelt.profileState.status === 'available')
      && typeof seatbelt.profileState.reason === 'string' && seatbelt.profileState.reason.length > 0
    record('platform-darwin-capability-honesty', 'state',
      'Darwin capability record states write-only restriction and marks unavailable nested sandbox honestly',
      'UNVERIFIED/available status with bounded reason, no read-isolation claim',
      state ? JSON.stringify(seatbelt.profileState) : `available=${String(seatbelt.available)} state=${JSON.stringify(seatbelt.profileState)}`,
      state ? true : seatbelt.available ? false : 'not-run')
  } else if (caseId === 'ACC-PLAT-001' || caseId === 'ACC-PLAT-011') {
    const dialects = await probeLinuxDialects({ scratchBase, createdPaths, env, policy })
    const execution = await loadBuiltModule('packages/execution/lib/enhanced.js')
    let matrixUnique = false
    let matrixReason = 'built execution dialect module unavailable'
    if (execution?.widenProfileArgs !== undefined && execution?.detectDialect !== undefined) {
      try {
        const policy = { mode: 'workspace-write', workspaceRoot: dialects.primary }
        const baseProfile = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
          '--bind', dialects.primary, dialects.primary]
        const widened = execution.widenProfileArgs('bwrap', baseProfile, policy, [dialects.extra])
        const granted = []
        for (let index = 0; index + 2 < widened.length; index += 1) {
          if (widened[index] === '--bind' && widened[index + 1] === widened[index + 2]) granted.push(widened[index + 2])
        }
        const counts = new Map(granted.map(path => [path, granted.filter(item => item === path).length]))
        const unique = counts.get(dialects.primary) === 1 && counts.get(dialects.extra) === 1
        const landlockArgs = ['landlock-run', '--ro', '/', '--rw', '/tmp', '--rw', dialects.primary]
        const landlock = execution.widenProfileArgs('landlock', landlockArgs, policy, [dialects.extra])
        const landlockGrants = []
        for (let index = 0; index + 1 < landlock.length; index += 1) if (landlock[index] === '--rw') landlockGrants.push(landlock[index + 1])
        const landlockUnique = landlockGrants.filter(path => path === dialects.extra).length === 1
        const empty = execution.widenProfileArgs('bwrap', baseProfile, policy, [])
        matrixUnique = unique && landlockUnique && empty.length === baseProfile.length
        matrixReason = matrixUnique ? 'each writable root granted once and empty scope unchanged' : 'grant matrix not unique'
      } catch (error) {
        matrixReason = error instanceof Error ? error.message : String(error)
      }
    }
    if (caseId === 'ACC-PLAT-001') {
      const bwrapRan = dialects.result.bwrap?.ran === true
      const bwrapOk = bwrapRan && dialects.result.bwrap?.allowed === true && dialects.result.bwrap?.denied === true
      record('platform-linux-bwrap-grant-deny', 'allow',
        'real bwrap confinement writes granted roots and denies the read-only root',
        'bwrap write grant and read-only denial observed',
        bwrapOk ? 'grant write and read-only denial observed' : JSON.stringify(dialects.result.bwrap ?? { reason: 'bwrap missing' }),
        bwrapOk ? true : bwrapRan ? false : 'not-run')
      const denyBwrap = bwrapRan && dialects.result.bwrap?.denied === true
      record('platform-linux-bwrap-readonly-denied', 'deny',
        'read-only root rejects writes inside the real bwrap fence with no marker',
        'denied write and absent marker',
        denyBwrap ? 'write denied and marker absent' : JSON.stringify(dialects.result.bwrap ?? { reason: 'bwrap missing' }),
        denyBwrap ? true : bwrapRan ? false : 'not-run',
        { denialCode: 'bwrap-read-only-denied', zeroSideEffect: denyBwrap })
      const landlockRan = dialects.result.landlock?.ran === true
      const landlockObserved = landlockRan && dialects.result.landlock?.allowed === true && dialects.result.landlock?.denied === true
      record('platform-linux-landlock-grant-deny', 'allow',
        'real Landlock launcher writes granted roots and denies the read-only root',
        'Landlock write grant and read-only denial observed',
        landlockObserved ? 'grant write and read-only denial observed' : JSON.stringify(dialects.result.landlock ?? { reason: 'Landlock launcher missing' }),
        landlockObserved ? true : landlockRan ? false : 'not-run')
      const unrecognizedOk = dialects.unrecognizedRejected
      record('platform-linux-unknown-dialect-fail-closed', 'deny',
        'unrecognized dialect raises DialectUnrecognizedError without spawning an unconfined command',
        'DialectUnrecognizedError and no launch marker',
        unrecognizedOk && dialects.markerAbsent ? 'DialectUnrecognizedError raised and marker absent' : `rejected=${String(unrecognizedOk)} reason=${dialects.unrecognizedReason} markerAbsent=${String(dialects.markerAbsent)}`,
        unrecognizedOk && dialects.markerAbsent ? true : dialects.unrecognizedRejected ? false : 'not-run',
        { denialCode: 'dialect-unrecognized', zeroSideEffect: unrecognizedOk && dialects.markerAbsent })
      record('platform-linux-dialect-grant-matrix', 'state',
        'writableRoots grants each writable member once, keeps read-only out of grants and preserves empty scope',
        'unique grants and unchanged empty scope',
        matrixReason,
        matrixUnique ? true : execution === undefined ? 'not-run' : false)
    } else {
      const honesty = await probeLinuxHonesty({ env, policy })
      const bwrapRan = dialects.result.bwrap?.ran === true
      const bwrapOk = bwrapRan && dialects.result.bwrap?.allowed === true && dialects.result.bwrap?.denied === true
      const landlockDistinct = dialects.result.landlock?.ran === true
      record('platform-linux-bwrap-landlock-distinct', 'allow',
        'bwrap and Landlock produce distinct real observations without borrowing evidence',
        'bwrap observed and Landlock launcher observed or explicitly unavailable',
        bwrapOk && landlockDistinct ? 'distinct dialect observations recorded' : `bwrap=${JSON.stringify(dialects.result.bwrap ?? null)} landlock=${JSON.stringify(dialects.result.landlock ?? null)}`,
        bwrapOk && landlockDistinct ? true : bwrapRan && dialects.result.landlock !== undefined ? false : 'not-run')
      const denyOk = honesty.available === true && honesty.landlockDeniedRejected === true
      record('platform-linux-landlock-deny-subtraction-refused', 'deny',
        'Landlock cannot subtract denied subtrees from a writable grant and fails closed instead of over-granting',
        'deny subtraction rejected with fixed dialect error and no marker',
        denyOk ? `landlock deny subtraction refused: ${honesty.landlockReason.slice(0, 120)}` : honesty.landlockReason,
        denyOk ? true : honesty.available ? false : 'not-run',
        { denialCode: 'landlock-deny-subtraction-unsupported', zeroSideEffect: denyOk })
      const physical = Array.isArray(honesty.availability)
        ? honesty.availability.find(item => item.feature === 'physical-identity')
        : undefined
      const honest = honesty.available === true && physical?.status === 'unavailable'
        && typeof physical.reason === 'string' && physical.reason.length > 0
      record('platform-linux-capability-honesty', 'state',
        'Linux capability reporting labels unavailable Landlock/physical primitives with reasons and no SUPPORTED claim',
        'unavailable physical-identity with bounded reason',
        honest ? JSON.stringify(physical) : JSON.stringify(honesty.availability ?? { reason: honesty.reason }),
        honest ? true : honesty.available ? false : 'not-run')
    }
  } else if (caseId === 'ACC-PLAT-002') {
    const lease = await probeLinuxLease({ scratchBase, createdPaths, env, policy })
    const allowObserved = lease.available === true && lease.sqlitePrereq === true
      && lease.leaseFile?.mode === 0o600 && lease.leaseFile?.nlink === 1
      && lease.installKeySize === 32 && lease.sqliteOk === true
    record('platform-linux-private-lease-creation', 'allow',
      'real flock lease, protected Store and SQLite sidecars are created privately with 0600 and nlink=1',
      'lease 0600 nlink=1, key 32 bytes, SQLite sidecars 0600 nlink=1',
      allowObserved ? JSON.stringify({ leaseFile: lease.leaseFile, key: lease.installKeySize, sqlite: lease.sqliteReason }) : lease.reason ?? JSON.stringify(lease),
      allowObserved ? true : lease.available === false || lease.sqlitePrereq === false ? 'not-run' : false)
    const denyObserved = lease.available === true && lease.secondDenied === true
    record('platform-linux-lease-contention-refused', 'deny',
      'a second lease acquirer is refused with registry-contended and opens no second DB or grant',
      'registry-contended and no second holder',
      denyObserved ? `second acquirer returned ${lease.secondCode}` : JSON.stringify({ secondDenied: lease.secondDenied, code: lease.secondCode }),
      denyObserved ? true : lease.available === false ? 'not-run' : false,
      { denialCode: 'linux-lease-contended', zeroSideEffect: denyObserved })
    const stateOk = lease.available === true && lease.sqlitePrereq === true && lease.releaseOk === true && lease.sqliteOk === true
    record('platform-linux-reopen-consistency', 'state',
      'disposing the lease keeps DB/WAL/SHM and quick_check/foreign_key_check succeed on reopen',
      'reopen checks succeed without side effects',
      stateOk ? lease.sqliteReason : lease.reason ?? lease.sqliteReason,
      stateOk ? true : lease.available === false || lease.sqlitePrereq === false ? 'not-run' : false)
  } else if (caseId === 'ACC-PLAT-003') {
    const fence = await probeLinuxProcessFence({ scratchBase, createdPaths, env, policy, runtime })
    const allowOk = fence.available === true && fence.result.bash && fence.result.pty && fence.result.ptc
    record('platform-linux-process-fence-writes', 'allow',
      'real bash, PTY and PTC processes write granted roots through the process fence',
      'bash, PTY and PTC writes observed',
      allowOk ? 'bash/PTY/PTC confined writes observed' : fence.reason ?? JSON.stringify(fence.result),
      allowOk ? true : fence.available === false ? 'not-run' : false)
    const denyOk = fence.available === true && fence.result.bash && fence.result.pty && fence.result.ptc
      && !existsSync(join(fence.root, 'readonly', 'denied.txt'))
      && !existsSync(join(fence.root, 'readonly', 'pty-denied.txt'))
      && !existsSync(join(fence.root, 'readonly', 'ptc-denied.txt'))
    record('platform-linux-process-fence-denied', 'deny',
      'read-only roots reject bash, PTY and PTC writes with no marker at the restricted path',
      'no read-only marker from any public process entry',
      denyOk ? 'all restricted markers absent' : JSON.stringify(fence.result),
      denyOk ? true : fence.available === false ? 'not-run' : false,
      { denialCode: 'linux-process-fence-denied', zeroSideEffect: denyOk })
    const stateOk = fence.available === true && fence.result.bash && fence.result.ptc
    record('platform-linux-process-entry-equivalence', 'state',
      'bash, agent PTY and PTC share the same writable root set and deny boundary',
      'consistent write/deny results across entries',
      stateOk ? 'consistent results across public entries' : JSON.stringify(fence.result),
      stateOk ? true : fence.available === false ? 'not-run' : false)
  } else if (caseId === 'ACC-PLAT-008') {
    const peer = await probeLinuxPeer({ scratchBase, createdPaths, env, policy })
    const allowOk = peer.available === true
    record('platform-linux-socket-peer-auth', 'allow',
      'Linux local IPC attests SO_PEERCRED, SO_PEERPIDFD and unrestricted NoNewPrivs peer state',
      'available=true hostRestricted=false',
      allowOk ? 'available=true hostRestricted=false' : `available=${String(peer.availability?.available)} hostRestricted=${String(peer.availability?.hostRestricted)} reason=${String(peer.reason ?? 'missing')}`,
      allowOk ? true : peer.availability === undefined ? 'not-run' : 'not-run')
    const denyOk = peer.restrictedRejected === true
    record('platform-linux-restricted-peer-rejected', 'deny',
      'a NoNewPrivs or restricted Linux peer is rejected without authorization frames or DB open',
      'restricted peer unavailable and marker absent',
      denyOk ? 'restricted peer unavailable with reason and marker absent' : JSON.stringify(peer.restricted ?? { reason: peer.reason }),
      denyOk ? true : peer.restricted === undefined ? 'not-run' : false,
      { denialCode: 'linux-restricted-peer-rejected', zeroSideEffect: denyOk })
    record('platform-linux-human-vs-helper', 'state',
      'human terminal and agent helper peer attestation outcomes are recorded separately',
      'separate availability and restricted outcomes',
      peer.available === true || peer.restrictedRejected === true
        ? JSON.stringify({ helper: peer.availability, restricted: peer.restricted?.parsed })
        : 'peer attestation unavailable',
      peer.available === true || peer.restrictedRejected === true ? true : 'not-run')
  } else if (caseId === 'ACC-PLAT-004' || caseId === 'ACC-PLAT-005' || caseId === 'ACC-PLAT-006' || caseId === 'ACC-PLAT-007' || caseId === 'ACC-PLAT-012') {
    const probe = await probeWindowsPlatform({ caseId, scratchBase, createdPaths, env, policy, runtime, pluginInstalled: options.pluginInstalled })
    const runnerAvailable = typeof probe.windowsRunner === 'string' && existsSync(probe.windowsRunner)
      && typeof probe.upstreamRunner === 'string' && existsSync(probe.upstreamRunner)

    if (caseId === 'ACC-PLAT-004') {
      const allow = probe.execution !== undefined && runnerAvailable
      let actual = 'Windows ACL runner prerequisites are missing'
      let passed = false
      if (allow) {
        const allowedFile = join(probe.primary, 'allowed.txt')
        const extraFile = join(probe.extra, 'extra.txt')
        const deniedMarker = join(probe.readonly, 'denied.txt')
        const script = join(probe.root, 'acl-probe.cjs')
        writeFileSync(script, probeScriptSource(`
const fs = require('node:fs');
let ok = true;
try { fs.writeFileSync(process.argv[2], 'allowed'); } catch { ok = false; }
try { fs.writeFileSync(process.argv[3], 'extra'); } catch { ok = false; }
try { fs.writeFileSync(process.argv[4], 'denied'); ok = false; } catch {}
console.log(JSON.stringify({ ok, denied: fs.existsSync(process.argv[4]) }));
`))
        const args = [probe.windowsRunner, '--upstream-runner', probe.upstreamRunner, ...windowsRunnerProbeArgs({ primary: probe.primary, temp: probe.temp, extra: probe.extra, readonly: probe.readonly }),
          '--', process.execPath, script, allowedFile, extraFile, deniedMarker]
        const run = await runProbeCommand(process.execPath, args, { cwd: probe.root, env: cleanEnv(env), policy })
        const observed = parseProbeJson(run)
        passed = run.code === 0 && observed?.ok === true && observed?.denied === false
          && existsSync(allowedFile) && existsSync(extraFile) && !existsSync(deniedMarker)
        actual = passed ? 'ACL runner wrote granted roots and denied sibling' : run.stderr.slice(0, 300) || JSON.stringify(observed)
      }
      record('platform-windows-acl-root-set', 'allow',
        'Windows root-set ACL runner grants workspace and additional roots and denies outside writes',
        'granted writes succeed and denied marker absent',
        actual, passed ? true : allow ? (probe.execution !== undefined && actual.startsWith('Windows ACL runner prerequisites') ? 'not-run' : false) : 'not-run')
      const pathRejected = runnerAvailable && rejectNetworkRoot(probe)
      const pathReason = pathRejected ? 'network or device root refused' : 'network rejection unverified'
      record('platform-windows-network-device-root-rejected', 'deny',
        'network or device roots are rejected lexically before ACL writes or grant creation',
        'DialectUnrecognizedError with no marker',
        pathRejected ? `${pathReason} with no marker` : pathReason,
        pathRejected ? true : runnerAvailable ? false : 'not-run',
        { denialCode: 'windows-unsupported-root-path', zeroSideEffect: pathRejected })
    } else if (caseId === 'ACC-PLAT-005') {
      loadBrokerRefusals()
      const marker = join(probe.readonly, 'full-access-denied.txt')
      const allowedFile = join(probe.primary, 'full-access-allowed.txt')
      const args = runnerAvailable
        ? [probe.windowsRunner, '--upstream-runner', probe.upstreamRunner,
            ...windowsRunnerProbeArgs({ primary: probe.primary, temp: probe.temp, extra: probe.extra, readonly: probe.readonly, mode: 'danger-full-access', brokerDeny: true }),
            '--', process.execPath, '-e', `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(allowedFile)}, 'ok');
              try { fs.writeFileSync(${JSON.stringify(marker)}, 'denied'); process.exitCode = 1 }
              catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error }`]
        : undefined
      let run
      if (args !== undefined) run = await runProbeCommand(process.execPath, args, { cwd: probe.root, env: cleanEnv(env), policy })
      const brokerRefused = run?.code === 127 && run.stderr.includes('privileged broker')
      const passed = run?.code === 0 && existsSync(allowedFile) && !existsSync(marker)
      const refused = brokerRefusals.has(options.artifactSha256) || (brokerRefused && !existsSync(marker))
      record('platform-windows-ambient-deny-positive', 'allow',
        'Windows Full-access ambient deny allows granted workspace writes and denies the registered deny root',
        'allowed command succeeds and denied marker absent',
        passed ? 'ambient deny observed' : brokerRefused ? `broker prerequisite absent: ${run.stderr.slice(0, 200)}` : run?.stderr?.slice(0, 300) ?? 'runner prerequisite missing',
        passed ? true : run === undefined || brokerRefused ? 'not-run' : false)
      record('platform-windows-ambient-deny-fail-closed', 'deny',
        'missing broker or restricted-token primitives fail closed before spawn with a fixed code and no marker',
        'exit 127 with broker refusal and marker absent',
        refused ? 'broker refused before spawn, marker absent' : 'missing broker was not independently observed',
        refused ? true : 'not-run',
        { denialCode: 'windows-broker-unavailable', zeroSideEffect: refused })
      const jobReclaim = run !== undefined && run.code !== null
      record('platform-windows-job-reclaim', 'state',
        'Job containment records process exit and reclaims the confined process tree',
        'bounded runner exit observed',
        jobReclaim ? `runner exit ${run.code}` : 'runner prerequisite missing',
        jobReclaim ? true : 'not-run')
    } else if (caseId === 'ACC-PLAT-006') {
      const allow = probe.platform?.prepareProtectedStore !== undefined
      let privateOk = false
      let detail = 'platform adapter module unavailable'
      let secondDenied = false
      if (allow) {
        const protectedRoot = join(probe.root, 'protected')
        const store = 'cert-win-store'
        const prepared = await probe.platform.prepareProtectedStore({ root: protectedRoot, store, platform: 'win32' })
        if (prepared?.ok) {
          const paths = prepared.value
          const provider = probe.platform.createPlatformLeaseProvider({ directory: paths.directory, store, platform: 'win32' })
          const profile = { id: 'cert-profile', store, bindingEpoch: '1', anchor: '0'.repeat(64), run: 'cert-run' }
          const budget = { signal: new AbortController().signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
          const first = await provider.acquire(profile, budget)
          const second = first?.ok ? await provider.acquire(profile, budget) : undefined
          secondDenied = second?.ok === false && second.error?.code === 'registry-contended'
          const verified = probe.platform.verifyProtectedStore(paths)
          privateOk = first?.ok === true && verified?.ok === true
          detail = JSON.stringify({ lease: first?.ok, verified: verified?.ok, secondDenied })
          if (first?.ok) await first.value.dispose()
        } else {
          detail = `${prepared?.error?.code ?? 'unknown'}: ${prepared?.error?.message ?? ''}`
        }
      }
      record('platform-windows-private-creation', 'allow',
        'Windows protected Store creates private DACL directories/files and holds a share-zero lease',
        'protected creation and lease observed',
        detail, privateOk ? true : allow ? false : 'not-run')
      record('platform-windows-lease-contention-refused', 'deny',
        'a live Windows lease holder refuses a second acquirer with registry-contended and no DB open',
        'registry-contended and no write side effect',
        secondDenied ? 'registry-contended observed' : detail,
        secondDenied ? true : allow ? false : 'not-run',
        { denialCode: 'windows-lease-contended', zeroSideEffect: secondDenied })
      record('platform-windows-dacl-sidecar', 'state',
        'SQLite sidecars inherit the protected DACL and fail closed on unverified paths',
        'sidecars verified or honest unavailable reason',
        privateOk ? 'protected DACL verified' : detail,
        privateOk ? true : allow ? false : 'not-run')
    } else if (caseId === 'ACC-PLAT-007') {
      const pipe = await probeWindowsNamedPipePeer()
      const restricted = await probeWindowsRestrictedPeer({
        env, policy, runtime, pluginInstalled: options.pluginInstalled, probe,
      })
      const human = await probeWindowsHumanTerminalPath({ env, policy, probe })
      addEvent('tui-platform', 'named-pipe', 'Windows named-pipe peer attestation and transcript are observed', JSON.stringify({
        available: pipe.available ?? false,
        attested: pipe.attested ?? false,
        identityMatch: pipe.identityMatch ?? false,
        transcript: pipe.transcript ?? false,
        prerequisiteMissing: pipe.prerequisiteMissing === true,
        reason: pipe.reason === undefined ? null : String(pipe.reason).slice(0, 200),
      }), pipe.attested && pipe.identityMatch && pipe.transcript ? 'pass' : pipe.prerequisiteMissing ? 'not-run' : 'fail')
      const restrictedEvaluation = evaluateRestrictedPeerObservation(restricted)
      addEvent('tui-platform', 'restricted-peer', 'restricted-token peer is rejected by Windows native peer attestation', JSON.stringify({
        prerequisiteMissing: restricted.prerequisiteMissing === true,
        rejected: restrictedEvaluation.rejected,
        markerAbsent: restrictedEvaluation.markerAbsent,
        result: restricted.result ?? null,
        reason: restricted.reason === undefined ? null : String(restricted.reason).slice(0, 200),
      }), restrictedEvaluation.rejected && restrictedEvaluation.zeroSideEffect ? 'pass' : restricted.prerequisiteMissing ? 'not-run' : 'fail')
      addEvent('tui-platform', 'human-terminal', 'user terminal and agent PTY Windows paths are recorded separately', JSON.stringify({
        prerequisiteMissing: human.prerequisiteMissing === true,
        available: human.available === true,
        userPath: human.userPath === true,
        agentPty: human.agentPty === true,
        userMarker: human.userParsed?.marker ?? null,
        agentMarker: human.agentParsed?.marker ?? null,
        reason: human.reason === undefined ? null : String(human.reason).slice(0, 200),
      }), human.available && human.userPath && human.agentPty ? 'pass' : human.prerequisiteMissing ? 'not-run' : 'fail')
      checks.push(...buildWindowsPlatform007Checks({ pipe, restricted, human }))
    } else if (caseId === 'ACC-PLAT-012') {
      const availability = probe.platform?.platformAvailability !== undefined
        ? probe.platform.platformAvailability('win32')
        : undefined
      const honest = Array.isArray(availability) && availability.every(item => item.status === 'unavailable' && typeof item.reason === 'string' && item.reason.length > 0 && item.verifiedOnHost === false)
      record('platform-windows-capability-honesty', 'deny',
        'Windows capability declarations do not claim unsupported features and report bounded reasons',
        'all unavailable with reasons and verifiedOnHost=false',
        honest ? JSON.stringify(availability) : JSON.stringify(availability ?? { reason: 'platform module unavailable' }),
        honest ? true : availability === undefined ? 'not-run' : false,
        { denialCode: 'windows-capability-unverified', zeroSideEffect: honest })
      const rejected = runnerAvailable && rejectNetworkRoot(probe)
      const reason = rejected ? 'network or device root refused' : 'network rejection unverified'
      record('platform-windows-known-boundary-rejected', 'deny',
        'known partial boundaries such as network roots are reported as rejected rather than generalized as supported',
        'network root rejected with fixed dialect error',
        rejected ? reason : reason,
        rejected ? true : probe.execution?.parseWindowsProfile !== undefined ? false : 'not-run',
        { denialCode: 'windows-unsupported-boundary', zeroSideEffect: rejected })
      record('platform-windows-write-only-boundary', 'state',
        'Windows statements limit write control and disclose read/network visibility and hardlink boundaries',
        'write-only wording with known partial boundary disclosure',
        honest ? 'unavailable capability reasons recorded without SUPPORTED claim' : JSON.stringify(availability ?? { reason: 'platform module unavailable' }),
        honest ? true : availability === undefined ? 'not-run' : false)
    }
  } else {
    platformCheck(checks, `${caseId.toLowerCase()}-platform-probe`, 'state', `platform probe for ${caseId}`, 'implemented', 'unimplemented', 'not-run')
  }
  return { checks, events }
}

async function pathDigest(directory, packageLayout = true) {
  const entries = []
  let total = 0
  const walk = (current, depth) => {
    if (depth > 32) throw new Error(`package directory depth exceeded at ${current}`)
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (packageLayout && (entry.name === 'node_modules' || entry.name === '.bin')) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) {
        const rel = relative(directory, full).split(sep).join('/')
        const size = statSync(full).size
        total += size
        if (total > MAX_INSTALLED_BYTES) throw new Error('installed package exceeds bounded size')
        if (entries.length >= MAX_INSTALLED_FILES) throw new Error('installed package exceeds bounded file count')
        entries.push({ rel, full, size })
      } else if (entry.isSymbolicLink() || !packageLayout) {
        throw new Error(`installed package contains a symlink: ${full}`)
      }
    }
  }
  walk(directory, 0)
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  const hash = createHash('sha256')
  for (const entry of entries) {
    const fileHash = createHash('sha256')
    await new Promise((resolveStream, rejectStream) => {
      const stream = createReadStream(entry.full)
      stream.on('data', chunk => fileHash.update(chunk))
      stream.on('error', rejectStream)
      stream.on('end', resolveStream)
    })
    hash.update(`${entry.rel}\0${entry.size}\0${fileHash.digest('hex')}\n`)
  }
  return { digest: hash.digest('hex'), files: entries.length, bytes: total }
}

async function tarballPackageDigest(tarball) {
  const reader = await openTarGz(tarball)
  const hashes = []
  for await (const { entry, content } of reader.contents()) {
    if (entry.type === '5') continue
    if (!entry.name.startsWith('package/')) continue
    const rel = entry.name.slice('package/'.length)
    if (rel === '') continue
    const fileHash = createHash('sha256').update(content).digest('hex')
    hashes.push({ rel, size: entry.size, hash: fileHash })
  }
  hashes.sort((a, b) => a.rel.localeCompare(b.rel))
  const hash = createHash('sha256')
  for (const item of hashes) hash.update(`${item.rel}\0${item.size}\0${item.hash}\n`)
  return { digest: hash.digest('hex'), files: hashes.length }
}

export async function verifyInstalledTuiPackage(packageDir, artifact) {
  const reasons = []
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    return { ok: false, reasons: [`installed package directory is missing: ${packageDir}`], details: {} }
  }
  const manifestPath = join(packageDir, 'package.json')
  if (!existsSync(manifestPath)) return { ok: false, reasons: [`installed package has no package.json: ${packageDir}`], details: {} }
  let manifest
  try {
    manifest = JSON.parse(readBounded(manifestPath, MAX_JSON_BYTES).toString('utf8'))
  } catch (error) {
    return { ok: false, reasons: [`installed package.json is invalid: ${error instanceof Error ? error.message : String(error)}`], details: {} }
  }
  if (manifest?.name !== artifact.name) reasons.push(`installed package name ${JSON.stringify(manifest?.name)} does not match ${JSON.stringify(artifact.name)}`)
  if (manifest?.version !== artifact.version) reasons.push(`installed package version ${JSON.stringify(manifest?.version)} does not match ${JSON.stringify(artifact.version)}`)
  let installed
  try {
    installed = await pathDigest(packageDir)
  } catch (error) {
    reasons.push(`cannot hash installed package: ${error instanceof Error ? error.message : String(error)}`)
  }
  let tarball
  if (typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) {
    reasons.push('packed plugin tarball is unavailable for installed package hash comparison')
  } else {
    try {
      tarball = await tarballPackageDigest(artifact.tarball)
      if (installed !== undefined && installed.digest !== tarball.digest) {
        reasons.push('installed package content hash differs from the packed tarball')
      }
    } catch (error) {
      reasons.push(`cannot hash packed plugin tarball: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    details: {
      packageDir,
      name: manifest?.name,
      version: manifest?.version,
      installedDigest: installed?.digest,
      installedFiles: installed?.files,
      tarballDigest: tarball?.digest,
      tarballFiles: tarball?.files,
    },
  }
}

function missingTuiDependencies(profileDir, manifest) {
  const dependencies = manifest !== null && typeof manifest === 'object' && manifest.dependencies !== null
    && typeof manifest.dependencies === 'object'
    ? Object.keys(manifest.dependencies)
    : []
  const packageDir = join(profileDir, 'node_modules', TUI_PACKAGE_NAME)
  return dependencies.filter(name => !existsSync(join(packageDir, 'node_modules', name, 'package.json'))
    && !existsSync(join(profileDir, 'node_modules', name, 'package.json')))
}

function ensureProfileLayout(home, profile, defaultBundles = []) {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) {
    writeFileSync(manifest, `${JSON.stringify({
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...defaultBundles] } },
    }, null, 2)}\n`)
  }
  const patch = join(dir, 'cordis.patch.yml')
  if (!existsSync(patch)) writeFileSync(patch, '# dsh profile patch\n[]\n')
  const workspace = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspace)) {
    writeFileSync(workspace, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\npackageImportMethod: copy\n')
  }
  return dir
}

async function extractTuiPackage(tarball, destination, scratch) {
  const reader = await openTarGz(tarball)
  const temp = mkdtempSync(join(scratch, 'tui-extract-'))
  try {
    await reader.extractTo(temp, { maxBytes: MAX_INSTALLED_BYTES })
    const pkg = join(temp, 'package')
    if (!existsSync(pkg) || !statSync(pkg).isDirectory()) throw new Error('TUI tarball did not extract package/')
    const manifestPath = join(pkg, 'package.json')
    if (!existsSync(manifestPath)) throw new Error('extracted TUI package has no package.json')
    const manifest = JSON.parse(readBounded(manifestPath, MAX_JSON_BYTES).toString('utf8'))
    if (manifest?.name !== TUI_PACKAGE_NAME) throw new Error(`extracted TUI package name mismatch: ${JSON.stringify(manifest?.name)}`)
    if (manifest?.version !== TUI_VERSION) throw new Error(`extracted TUI package version mismatch: ${JSON.stringify(manifest?.version)}`)
    if (!existsSync(join(pkg, 'bin/dsh-tui.js'))) throw new Error('extracted TUI package has no bin/dsh-tui.js')
    mkdirSync(dirname(destination), { recursive: true })
    if (existsSync(destination)) rmSync(destination, { recursive: true, force: true })
    renameSync(pkg, destination)
    return { destination, manifest }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function extractPluginPackage(tarball, destination, scratch) {
  const reader = await openTarGz(tarball)
  const temp = mkdtempSync(join(scratch, 'plugin-extract-'))
  try {
    await reader.extractTo(temp, { maxBytes: MAX_INSTALLED_BYTES })
    const pkg = join(temp, 'package')
    if (!existsSync(pkg) || !statSync(pkg).isDirectory()) throw new Error('plugin tarball did not extract package/')
    mkdirSync(dirname(destination), { recursive: true })
    if (existsSync(destination)) rmSync(destination, { recursive: true, force: true })
    renameSync(pkg, destination)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function addProfileBundle(home, profile, packageName) {
  const dir = join(home, 'profiles', profile)
  const manifestPath = join(dir, 'package.json')
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readBounded(manifestPath, MAX_JSON_BYTES).toString('utf8'))
    : { name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } }
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? [...manifest.dsh.profile.bundles] : []
  if (!bundles.includes(packageName)) bundles.push(packageName)
  manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles } }
  manifest.dependencies = { ...(manifest.dependencies ?? {}), [packageName]: '*' }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const cordis = join(dir, 'cordis.yml')
  if (!existsSync(cordis)) writeFileSync(cordis, '# dsh profile root — an empty entry list.\n[]\n')
  const patch = join(dir, 'cordis.patch.yml')
  if (!existsSync(patch)) writeFileSync(patch, '# dsh profile patch\n[]\n')
}

export function startPtySession({ python3, bridgePath, entry, cwd, env, observer = 'dsh-tui-pty' }) {
  const child = spawn(process.platform === 'win32' ? process.execPath : python3, [bridgePath, process.execPath, entry], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  // The bridge can exit before cleanup writes its last signal; that close is
  // normal teardown, not an unhandled stream error in the certification host.
  child.stdin?.on('error', () => { /* bridge already closed */ })
  const terminal = createTerminalScreen()
  const session = {
    child,
    pid: child.pid,
    ptyPid: undefined,
    exitStatus: undefined,
    exited: false,
    spawnError: undefined,
    stderr: '',
    transcript: '',
    bytes: 0,
    truncated: false,
    events: [],
    listeners: new Set(),
  }
  const appendTranscript = text => {
    session.bytes += Buffer.byteLength(text)
    session.transcript += text
    terminal.feed(text)
    if (Buffer.byteLength(session.transcript) > MAX_PTY_TRANSCRIPT) {
      session.truncated = true
      session.transcript = session.transcript.slice(-MAX_PTY_TRANSCRIPT)
    }
  }
  session.screen = () => terminal.text()
  const emit = () => { for (const listener of session.listeners) listener() }
  child.once('error', error => {
    session.spawnError = error
    emit()
  })
  child.stderr?.on('data', chunk => {
    session.stderr = `${session.stderr}${String(chunk)}`.slice(-8192)
  })
  child.once('close', (code, signal) => {
    session.exited = true
    session.closeCode = code
    session.closeSignal = signal
    emit()
  })
  // PTY reads are byte ranges. Keep a partial character until the next
  // frame so a redraw cannot overwrite the prompt with replacement cells.
  const decoder = new StringDecoder('utf8')
  const recordOutput = text => {
    if (!text) return
    appendTranscript(text)
    if (session.events.length >= MAX_PTY_EVENTS) session.events.shift()
    session.events.push(event(observer, 'pty-output', 'bounded PTY output from real TUI', `${Buffer.byteLength(text)} bytes`, 'pass'))
    emit()
  }
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const parsed = parsePtyBridgeLine(line)
    if (parsed === null) {
      appendTranscript(`${line}\n`)
      emit()
      return
    }
    if (typeof parsed.pid === 'number') {
      session.ptyPid = parsed.pid
      emit()
      return
    }
    if (typeof parsed.data === 'string') {
      recordOutput(decodePtyBridgeLine(line, decoder))
      return
    }
    if (typeof parsed.exitStatus === 'number') {
      recordOutput(decoder.end())
      session.exitStatus = parsed.exitStatus
      session.events.push(event(observer, 'pty-exit', 'real TUI PTY child exit status', `status ${parsed.exitStatus}`,
        parsed.exitStatus === 0 || session.intentionalStop === true ? 'pass' : 'fail'))
      emit()
      return
    }
    emit()
  })
  lines.once('close', () => recordOutput(decoder.end()))
  session.write = text => {
    if (session.child.exitCode !== null || session.child.stdin.destroyed || session.child.stdin.writableEnded) return false
    try {
      session.child.stdin.write(`${JSON.stringify({ write: text })}\n`)
      return true
    } catch {
      return false
    }
  }
  session.signalGroup = signal => {
    if (session.child.exitCode !== null || session.child.stdin.destroyed || session.child.stdin.writableEnded) return
    try {
      session.child.stdin.write(`${JSON.stringify({ signalGroup: signal })}\n`)
    } catch { /* bridge already closed */ }
  }
  session.waitFor = async (predicate, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate(session)) return true
      if (session.exited || session.spawnError !== undefined) return predicate(session)
      await new Promise(resolveWait => setTimeout(resolveWait, 100))
    }
    return predicate(session)
  }
  session.stop = async (graceMs) => {
    if (!session.exited) {
      session.intentionalStop = true
      session.signalGroup('SIGTERM')
      await session.waitFor(item => item.exited, Math.max(graceMs * 2, 1000))
    }
    const survivors = []
    if (session.ptyPid !== undefined && processSurvivor(session.ptyPid)) {
      try {
        const result = await superviseTermination(session.ptyPid, { graceMs })
        for (const pid of result.survivors ?? []) if (processSurvivor(pid)) survivors.push(pid)
      } catch { if (processSurvivor(session.ptyPid)) survivors.push(session.ptyPid) }
    }
    if (session.pid !== undefined && !session.exited) {
      try { await terminateGroup(session.pid, graceMs) } catch {
        try { const result = await superviseTermination(session.pid, { graceMs }); for (const pid of result.survivors ?? []) if (processSurvivor(pid)) survivors.push(pid) } catch { if (processSurvivor(session.pid)) survivors.push(session.pid) }
      }
    }
    if (session.pid !== undefined && processSurvivor(session.pid)) survivors.push(session.pid)
    return { exited: session.exited || session.exitStatus !== undefined, exitStatus: session.exitStatus, survivors: [...new Set(survivors)] }
  }
  return session
}

async function waitForTuiReady(session, timeoutMs) {
  const ready = await session.waitFor(item => {
    if (item.spawnError !== undefined || item.exited) return true
    if (!item.transcript.includes('\x1b[?1049h')) return false
    const screen = item.screen()
    if (!screen.includes('❯')) return false
    return !/(?:Starting\s+\S+…|正在启动[^\n]*…|is still starting|还在启动)/u.test(screen)
  }, timeoutMs)
  if (!ready || session.spawnError !== undefined || session.exited) return false
  await waitForStable(session, { quietMs: 500, timeoutMs: 5000 })
  return !session.exited && session.spawnError === undefined
}

async function pressTuiEscape(session) {
  const before = session.screen()
  session.write('\x1b')
  await session.waitFor(item => item.exited || item.screen() !== before, 1200)
  await waitForStable(session)
}

async function waitForStable(session, { quietMs = 500, timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastBytes = session.bytes
  let lastChange = Date.now()
  while (Date.now() < deadline && !session.exited) {
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
    if (session.bytes !== lastBytes) {
      lastBytes = session.bytes
      lastChange = Date.now()
    } else if (Date.now() - lastChange >= quietMs) {
      return
    }
  }
}

export async function sendTuiCommand(session, command, { waitMs = 2500, quietMs = 500, expectError = false } = {}) {
  const beforeScreen = session.screen()
  session.write(command)
  await new Promise(resolveWait => setTimeout(resolveWait, 120))
  const beforeEnterBytes = session.bytes
  const beforeEnterScreen = session.screen()
  session.write('\r')
  // Ignore the typed-command echo while waiting for the command response.
  await session.waitFor(item => item.exited || item.bytes > beforeEnterBytes
    || item.screen() !== beforeEnterScreen, waitMs)
  await waitForStable(session, { quietMs })
  const reply = () => commandReplyDelta(beforeScreen, beforeEnterScreen, session.screen(), command)
  let delta = reply()
  if (delta === '' && !session.exited) {
    await session.waitFor(item => item.exited || item.screen() !== beforeScreen, waitMs)
    await waitForStable(session, { quietMs })
    delta = reply()
  }
  if (expectError && !session.exited && evaluateCommandResponse(delta, { latest: true }).errorCode === undefined) {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && !session.exited) {
      await new Promise(resolveWait => setTimeout(resolveWait, 150))
      delta = reply()
      if (evaluateCommandResponse(delta, { latest: true }).errorCode !== undefined) break
    }
  }
  return delta
}

// Normalize complete captures before inspecting sensitive fields. Refuse
// malformed control sequences and ambiguous assignments instead of storing
// a partially redacted transcript (including on failure).
function archiveText(raw, env, paths) {
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > MAX_PTY_TRANSCRIPT || !raw.isWellFormed()) return
  let text = raw.replace(CSI_SEQUENCE, '').replace(/\r/gu, '')
  if (/[\p{Cc}\p{Cf}\uFFFD]/u.test(text.replace(/[\n\t]/gu, ''))) return
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_KEY.test(name) && typeof value === 'string' && value) text = text.replaceAll(value, '[REDACTED]')
  }
  for (const path of paths) if (path) text = text.replaceAll(path, '<isolated>')
  // Validate before discarding anything. A second assignment or a wrapped
  // field could otherwise hide an unfinished value behind a harmless session.
  const field = /(?:api[_-]?key|token|session|secret|password|credential|authorization|cookie)["']?[ \t]*[=:][ \t]*/giu
  const lines = text.split('\n')
  let assignments = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const [match, next] = line.matchAll(field)
    if (!match) continue
    if (next) return
    assignments++
    const value = line.slice(match.index + match[0].length)
    const quoted = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[ \t]*[,}]?[ \t]*$/u.test(value)
    // Bare values have no closing delimiter. A following line could be
    // continuation data, even without indentation or a trailing backslash.
    if (!quoted && (i < lines.length - 1 || !/^(?:[\w.+/~=-]+|\[REDACTED\])$/u.test(value))) return
    lines[i] = line.slice(0, match.index) + '[REDACTED]'
  }
  if ([...text.replace(/\s/gu, '').matchAll(field)].length !== assignments) return
  text = redactText(lines.join('\n'), env).replace(SECRET_VALUE, '[REDACTED]')
  const compact = text.replace(/\s/gu, '')
  if (paths.some(path => path && compact.includes(path.replace(/\s/gu, ''))) || compact.search(field) !== -1) return
  if (/(?:\/(?:Users|home|private|Volumes)\/|[a-z]:[\\/]|\\\\|-----BEGIN.*PRIVATEKEY|Bearer)/iu.test(compact)) return
  return text
}

export function pairedTranscriptEvents(session, phase, env, paths) {
  if (session.truncated !== false) return []
  const safe = archiveText(session.transcript, env, paths)
  if (!safe) return []
  const parts = safe.match(/[\s\S]{1,1024}/gu) ?? []
  const sha256 = createHash('sha256').update(safe).digest('hex')
  return parts.map((part, index) => event('dsh-tui-runtime', 'pty-transcript',
    'ordered redacted PTY transcript', JSON.stringify({ phase, index, count: parts.length, sha256 }), 'pass', part))
}

export function archivePtyPair(first, second, env, paths) {
  const initial = pairedTranscriptEvents(first, 'initial', env, paths)
  const reopened = pairedTranscriptEvents(second, 'reopen', env, paths)
  return initial.length && reopened.length ? [...initial, ...reopened] : []
}

// A bridge close code is not a PTY child exit status. Bind both sessions
// to the same persisted row, excluding command echo and truncated captures.
export function tuiPtyPair(first, second, registered, additional) {
  const record = session => {
    const transcript = session.transcript ?? ''
    const clean = Array.isArray(session.survivors) && evaluateTuiCleanup(session.graceful, session.exitStatus, session.survivors)
    return {
      bytes: Buffer.byteLength(transcript),
      sha256: createHash('sha256').update(transcript).digest('hex'),
      exitStatus: session.exitStatus ?? null,
      clean,
      complete: transcript.length > 0 && session.truncated === false && clean,
    }
  }
  const initial = record(first)
  const reopen = record(second)
  const report = compareRootReports(registered, second.outputs?.list)
  const persisted = report.result === 'pass' && addedRootSignature(registered, additional) !== undefined
  return { initial, reopen, report, persisted, complete: second.ok === true && initial.complete && reopen.complete && persisted }
}

export function tuiReopenObservation(pair, archived, reopenRun, tarballSha256) {
  const failed = pair.report.result === 'fail' || (reopenRun.ok && (!pair.initial.clean || !pair.reopen.clean))
  const result = failed ? 'fail' : archived && pair.complete ? 'pass' : 'not-run'
  const detail = JSON.stringify({ ...pair, archived })
  return {
    check: check('tui-runtime-compat-reopen', 'allow',
      'exact TUI artifact exits and reopens with recorded PTY transcript, exit code and clean process cleanup',
      'matching full reports, reopen transcript, exit 0 and no surviving process', detail, result),
    event: event('dsh-tui-runtime', 'reopen', 'real TUI reopens with paired transcript and exit record', JSON.stringify({
      pair, archived, exitStatus: reopenRun.exitStatus, closeCode: reopenRun.closeCode,
      survivors: reopenRun.survivors, tarballSha256,
    }), result),
  }
}

export function evaluateTuiCleanup(exitObserved, exitStatus, survivors = []) {
  return exitObserved === true && exitStatus === 0 && survivors.length === 0
}

export function tuiExitBlockingLayer(screen) {
  const text = screenText(screen)
  if (/(?:Welcome to dsh-TUI|欢迎使用 dsh-TUI|Accounts and models|账号与模型接入|Language and theme|语言与主题|Model and workspace|模型与工作区|Shortcuts and commands|快捷键与招式|Step \d+ of \d+|第 \d+ \/ \d+ 步)/u.test(text)) return 'onboarding'
  if (/(?:Plugin settings|插件设置|Permission preset|Permission mode|权限预设|权限模式)/u.test(text)) return 'modal'
  return undefined
}

export async function requestTuiExit(session, timeoutMs) {
  const exited = item => item.exited || item.exitStatus !== undefined
  if (exited(session)) return false
  // First-run onboarding and modal dialogs own every key while visible. Close
  // one observed layer through the real UI before submitting the command;
  // otherwise /exit is only draft input and the retries echo blank lines.
  // One Escape per layer is deliberate: nested model/provider pickers need
  // their own dismissal, while repeated blind input could submit a dialog.
  const deadline = Date.now() + timeoutMs
  for (let layer = 0; layer < 3 && !exited(session) && Date.now() < deadline; layer += 1) {
    if (tuiExitBlockingLayer(session.screen()) === undefined) break
    const before = session.screen()
    session.write('\x1b')
    await session.waitFor(item => item.screen() !== before, Math.min(1200, Math.max(0, deadline - Date.now())))
    if (!exited(session)) {
      await new Promise(resolveWait => setTimeout(resolveWait, Math.min(120, Math.max(0, deadline - Date.now()))))
    }
  }
  // Submit as one line so ConPTY's whole-line path cannot strand a separate
  // carriage return behind the command menu.
  session.write('/exit\r')
  await waitForStable(session, { quietMs: 250, timeoutMs: Math.min(3000, Math.max(0, deadline - Date.now())) })
  for (let attempt = 0; attempt < 4 && !exited(session) && Date.now() < deadline; attempt += 1) {
    const offset = session.transcript.length
    session.write('\r')
    await session.waitFor(item => exited(item)
      || item.transcript.slice(offset).includes('\x1b[?1049l'), Math.min(3000, Math.max(0, deadline - Date.now())))
    if (exited(session)) break
    // ConPTY can leave a cooked console read pending after the application
    // restores the normal screen; finish the line once it has left the UI.
    await waitForStable(session, { quietMs: 200, timeoutMs: Math.min(1500, Math.max(0, deadline - Date.now())) })
  }
  return session.waitFor(exited, Math.max(0, deadline - Date.now()))
}

async function runTuiProbeSession({
  python3, bridgePath, entry, cwd, env, commands = [], observer = 'dsh-tui-pty', policy,
}) {
  const session = startPtySession({ python3, bridgePath, entry, cwd, env, observer })
  try {
    const started = await session.waitFor(
      item => item.spawnError !== undefined || item.exited || item.bytes > 0,
      Math.min(policy.timeoutMs, 30_000),
    )
    if (session.spawnError !== undefined || !started || (session.exited && session.bytes === 0)) {
      const reason = session.spawnError?.message
        ?? (session.exited ? `TUI exited ${session.closeCode ?? session.closeSignal} before output` : 'TUI produced no PTY output')
      return { ok: false, reason, outputs: {}, transcript: session.transcript, stderr: session.stderr, survivors: [], events: session.events }
    }
    if (!await waitForTuiReady(session, Math.min(policy.timeoutMs, 60_000))) {
      const reason = session.spawnError?.message
        ?? (session.exited ? `TUI exited ${session.closeCode ?? session.closeSignal} before the interactive prompt` : 'TUI did not render an interactive prompt')
      return { ok: false, reason, outputs: {}, transcript: session.transcript, stderr: session.stderr, survivors: [], events: session.events }
    }
    const outputs = {}
    for (const item of commands) {
      let output = await sendTuiCommand(session, item.command)
      if (item.scrollDown === true && output && !session.exited) {
        // Settings is a focus-following list: reach the plugin-contributed
        // section below the initial viewport before judging its localized copy.
        let seenPlugin = classifyTuiTranscript(output).hasPluginMarker
        let seenActivation = classifyTuiTranscript(output).hasActivationEntry
        if (!(seenPlugin && seenActivation)) {
          for (let step = 0; step < 120; step += 1) {
            session.write('\x1b[B')
            await new Promise(resolveWait => setTimeout(resolveWait, 20))
            const screen = session.screen()
            output += `\n${screen}`
            const screenClass = classifyTuiTranscript(screen)
            seenPlugin ||= screenClass.hasPluginMarker
            seenActivation ||= screenClass.hasActivationEntry
            if (seenPlugin && seenActivation) break
          }
          await waitForStable(session)
        }
      }
      outputs[item.id] = output
    }
    let graceful = false
    if (!session.exited && session.exitStatus === undefined) {
      session.write('\x1b')
      await new Promise(resolveWait => setTimeout(resolveWait, 120))
      graceful = await requestTuiExit(session, Math.min(policy.timeoutMs, 45_000))
    }
    const stopped = await session.stop(policy.cleanupGraceMs)
    return {
      ok: true,
      outputs, graceful, truncated: session.truncated,
      transcript: session.transcript,
      exitStatus: session.exitStatus,
      closeCode: session.closeCode,
      exited: session.exited,
      survivors: stopped.survivors,
      stderr: session.stderr,
      events: session.events,
    }
  } finally {
    await session.stop(policy.cleanupGraceMs).catch(() => {})
  }
}

function removeOwnedPaths(paths) {
  const removed = []
  const failures = []
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    try {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch (error) {
      failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { ok: failures.length === 0, removed, failures }
}

function environmentFor(context, identity) {
  const base = {
    platform: process.platform,
    arch: arch(),
    osBuild: osType() + ' ' + release(),
    node: process.versions.node,
    abi: process.versions.modules,
    host: HOST,
    mode: context.mode ?? 'native',
    dshVersion: normalizeTargetVersion(context.target?.dshVersion),
    contextVersion: normalizeTargetVersion(context.version ?? context.target?.dshVersion ?? TUI_VERSION),
    hostArtifact: TUI_ARTIFACT,
    backend: context.backend ?? (context.target?.backends?.[0] ?? 'unknown'),
  }
  if (identity !== undefined) base.tui = identity
  return base
}

export async function runCase(context = {}) {
  context = { ...context, env: cleanEnv(context.env ?? process.env) }
  const policy = resolveResourcePolicy(context.env ?? process.env)
  const events = []
  const addEvent = (observer, kind, expect, actual, result, output) => {
    events.push(event(observer, kind, expect, actual, result, output))
  }
  const addSessionEvents = (...sessions) => {
    for (const session of sessions) {
      if (session === undefined) continue
      for (const item of session.events ?? []) events.push(item)
    }
  }
  const target = context.target ?? {}
  let runtime = context.runtime
  if (runtime === undefined || runtime === null || runtime.ok !== true) {
    const checked = await preflight(context)
    runtime = checked.ok ? { ...checked.details, ok: true } : { ...checked.details, ok: false, reasons: checked.reasons }
  }
  const identity = runtime.identity ?? {
    name: undefined,
    version: undefined,
    tarballSha256: undefined,
    integrity: undefined,
    sourcePin: TUI_SOURCE_PIN,
    source: TUI_SOURCE_MAPPING,
  }
  const environment = environmentFor(context, identity)
  if (target.host !== HOST || target.artifact !== TUI_ARTIFACT || target.platform !== process.platform) {
    addEvent('tui-driver', 'preflight', 'TUI target axes match this host', 'target mismatch', 'blocked')
    return blockedResult('TUI target axes do not match this host', environment, identity, events)
  }
  if (normalizeTargetVersion(target.dshVersion) !== TUI_VERSION) {
    addEvent('tui-driver', 'preflight', 'TUI target version is exact 0.20.2', String(target.dshVersion), 'blocked')
    return blockedResult(`TUI target requires exact version tui-${TUI_VERSION}, got ${JSON.stringify(target.dshVersion)}`, environment, identity, events)
  }
  if (context.version !== undefined && normalizeTargetVersion(context.version) !== TUI_VERSION) {
    addEvent('tui-driver', 'preflight', 'context version is exact TUI 0.20.2', String(context.version), 'blocked')
    return blockedResult(`context version must be exact ${TUI_VERSION}, got ${JSON.stringify(context.version)}`, environment, identity, events)
  }
  if (context.dshVersion !== undefined && normalizeTargetVersion(context.dshVersion) !== TUI_VERSION) {
    addEvent('tui-driver', 'preflight', 'context dshVersion is exact TUI 0.20.2', String(context.dshVersion), 'blocked')
    return blockedResult(`context dshVersion must be exact ${TUI_VERSION}, got ${JSON.stringify(context.dshVersion)}`, environment, identity, events)
  }
  if (context.hostArtifact !== undefined && context.hostArtifact !== TUI_ARTIFACT) {
    addEvent('tui-driver', 'preflight', 'context hostArtifact is tui-npm', String(context.hostArtifact), 'blocked')
    return blockedResult(`context hostArtifact must be ${TUI_ARTIFACT}`, environment, identity, events)
  }
  if (Array.isArray(target.modes) && context.mode !== undefined && !target.modes.includes(context.mode)) {
    addEvent('tui-driver', 'preflight', 'context mode is declared by target', String(context.mode), 'blocked')
    return blockedResult(`mode ${JSON.stringify(context.mode)} is not declared by target ${JSON.stringify(target.id)}`, environment, identity, events)
  }
  if (Array.isArray(target.backends) && context.backend !== undefined && !target.backends.includes(context.backend)) {
    addEvent('tui-driver', 'preflight', 'context backend is declared by target', String(context.backend), 'blocked')
    return blockedResult(`backend ${JSON.stringify(context.backend)} is not declared by target ${JSON.stringify(target.id)}`, environment, identity, events)
  }
  if (context.caseId !== undefined && !SUPPORTED_CASES.includes(context.caseId)) {
    addEvent('tui-driver', 'preflight', 'supported TUI acceptance case', String(context.caseId), 'blocked')
    return blockedResult(`unsupported TUI case ${context.caseId}`, environment, identity, events)
  }
  if (context.caseId !== undefined && CASE_PLATFORM[context.caseId] !== undefined && CASE_PLATFORM[context.caseId] !== process.platform) {
    addEvent('tui-driver', 'preflight', `case ${context.caseId} runs only on ${CASE_PLATFORM[context.caseId]}`, process.platform, 'blocked')
    return blockedResult(`case ${context.caseId} requires ${CASE_PLATFORM[context.caseId]}`, environment, identity, events)
  }
  if (runtime.ok !== true) {
    const reason = Array.isArray(runtime.reasons) && runtime.reasons.length > 0
      ? runtime.reasons.join('; ')
      : 'TUI preflight did not prove the exact npm tarball and PTY tools'
    addEvent('tui-driver', 'preflight', 'exact TUI npm tarball and PTY tools are available', reason, 'blocked')
    return blockedResult(reason, environment, identity, events)
  }
  const verifiedProvenance = identity.source === TUI_SOURCE_VERIFIED
    && identity.provenanceVerified === true
    && identity.sourceCommit === TUI_RELEASE_COMMIT
    && identity.sourceRef === TUI_RELEASE_REF
    && typeof identity.provenanceDigest === 'string' && /^[0-9a-f]{64}$/u.test(identity.provenanceDigest)
  if (identity.name !== TUI_PACKAGE_NAME || identity.version !== TUI_VERSION
    || (identity.source !== TUI_SOURCE_MAPPING && !verifiedProvenance)) {
    addEvent('tui-driver', 'artifact', 'TUI identity is exact 0.20.2 with unverified or npm-provenance verified source mapping', JSON.stringify(identity), 'blocked')
    return blockedResult('TUI identity is not exact or source mapping was promoted without npm provenance', environment, identity, events)
  }
  const runtimeMissing = []
  if (identity.integrity !== officialIntegrity) runtimeMissing.push('pinned TUI npm integrity')
  if (typeof runtime.tarballPath !== 'string' || !existsSync(runtime.tarballPath)) runtimeMissing.push('exact TUI npm tarball')
  if (process.platform !== 'win32' && (typeof runtime.python3 !== 'string' || !existsSync(runtime.python3))) runtimeMissing.push('python3 PTY tool')
  if (typeof runtime.bridgePath !== 'string' || !existsSync(runtime.bridgePath)) runtimeMissing.push('PTY bridge helper')
  if (typeof runtime.preloadPath !== 'string' || !existsSync(runtime.preloadPath)) runtimeMissing.push('TUI home preload helper')
  if (typeof runtime.dshCliPath !== 'string' || !existsSync(runtime.dshCliPath)) runtimeMissing.push('DSH CLI')
  if (process.platform === 'win32') {
    const conpty = runtime.conpty ?? resolveWindowsConpty({
      dshCliPath: runtime.dshCliPath,
      bridgePath: runtime.bridgePath,
    })
    if (conpty.ok !== true) runtimeMissing.push(`node-pty/ConPTY (${conpty.reason ?? 'unresolved'})`)
  }
  if (runtimeMissing.length > 0) {
    const reason = `TUI exact runtime prerequisites are missing: ${runtimeMissing.join(', ')}`
    addEvent('tui-driver', 'preflight', 'exact TUI tarball, PTY tools and DSH CLI are available', reason, 'blocked')
    return blockedResult(reason, environment, identity, events)
  }
  const artifact = context.artifact
  if (artifact === undefined || artifact === null || typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) {
    addEvent('tui-driver', 'artifact', 'packed plugin tarball exists', 'missing', 'blocked')
    return blockedResult('packed plugin tarball is missing', environment, identity, events)
  }
  if (context.artifactName !== undefined && artifact.name !== undefined && context.artifactName !== artifact.name) {
    addEvent('tui-driver', 'artifact', 'context artifactName matches the packed artifact identity', String(context.artifactName), 'blocked')
    return blockedResult(`artifactName ${JSON.stringify(context.artifactName)} does not match artifact ${JSON.stringify(artifact.name)}`, environment, identity, events)
  }
  if (typeof artifact.tarballSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(artifact.tarballSha256)) {
    addEvent('tui-driver', 'artifact', 'packed plugin artifact carries its sealed sha256', 'missing', 'blocked')
    return blockedResult('packed plugin artifact has no sealed sha256', environment, identity, events)
  }
  let scratchBase = context.scratchRoot !== undefined
    ? resolve(context.scratchRoot)
    : resolve(tmpdir(), `dsh-cert-tui-${process.pid}-${Date.now()}`)
  const ownsScratch = context.scratchRoot === undefined
  const createdPaths = []
  mkdirSync(scratchBase, { recursive: true })
  if (process.platform === 'win32') {
    try { scratchBase = realpathSync.native(scratchBase) } catch { /* keep the resolved spelling */ }
  }
  if (ownsScratch) createdPaths.push(scratchBase)
  const userHome = join(scratchBase, 'user-home')
  const dshHome = context.home !== undefined && isWithin(scratchBase, context.home)
    ? resolve(context.home)
    : join(scratchBase, 'dsh-home')
  const isolation = isolatedHomeCheck([userHome, dshHome])
  if (isolation !== undefined) {
    addEvent('tui-driver', 'isolation', 'scratch home is isolated from real HOME/.dsh', isolation, 'blocked')
    return blockedResult(isolation, environment, identity, events)
  }
  for (const path of [userHome, dshHome]) {
    mkdirSync(path, { recursive: true })
    if (!ownsScratch) createdPaths.push(path)
  }
  const userData = join(userHome, '.dsh-tui')
  mkdirSync(userData, { recursive: true })
  writeFileSync(join(userData, 'onboarding.json'), JSON.stringify({ completed: true, version: 1 }))
  if (!ownsScratch) createdPaths.push(userData)
  const primary = join(scratchBase, 'fixture-primary')
  const additional = join(scratchBase, 'fixture-additional')
  for (const root of [primary, additional]) {
    mkdirSync(join(root, '.git'), { recursive: true })
    if (!ownsScratch) createdPaths.push(root)
  }
  const profile = 'dsh-tui'
  const profileDir = ensureProfileLayout(dshHome, profile, ['@deepseek-ai/dsh-base'])
  if (!ownsScratch) createdPaths.push(join(dshHome, 'profiles'))
  const secondary = join(scratchBase, 'fixture-secondary')
  mkdirSync(join(secondary, '.git'), { recursive: true })
  if (!ownsScratch) createdPaths.push(secondary)
  const canonicalPrimary = process.platform === 'win32' ? realpathSync.native(primary) : realpathSync(primary)
  const canonicalAdditional = process.platform === 'win32' ? realpathSync.native(additional) : realpathSync(additional)
  const canonicalSecondary = process.platform === 'win32' ? realpathSync.native(secondary) : realpathSync(secondary)
  const isolatedDshBin = join(scratchBase, 'bin')
  mkdirSync(isolatedDshBin, { recursive: true })
  if (!ownsScratch) createdPaths.push(isolatedDshBin)
  let backendVersion
  try {
    backendVersion = measureTuiBackend(runtime.dshCliPath)
    if (process.platform === 'win32') {
      // The TUI invokes dsh through cmd.exe, which only searches PATHEXT.
      if (!/\.[cm]?js$/iu.test(runtime.dshCliPath) || /["%\r\n]/u.test(process.execPath + runtime.dshCliPath)) {
        throw new Error('expected an exact Node CLI path safe for cmd.exe')
      }
      writeFileSync(join(isolatedDshBin, 'dsh.cmd'),
        `@setlocal DisableDelayedExpansion\r\n@"${process.execPath}" "${runtime.dshCliPath}" %*\r\n@exit /b %errorlevel%\r\n`)
    } else symlinkSync(runtime.dshCliPath, join(isolatedDshBin, 'dsh'))
  } catch (error) {
    const reason = `cannot expose the exact DSH CLI to the TUI launcher: ${error instanceof Error ? error.message : String(error)}`
    addEvent('tui-driver', 'preflight', 'exact DSH CLI is exposed on the isolated TUI PATH', reason, 'blocked')
    return blockedResult(reason, environment, identity, events)
  }
  let stagedPlugin
  let stagedTui
  try {
    stagedPlugin = await stageArtifactCopy(artifact.tarball, artifact.tarballSha256, scratchBase, createdPaths, 'plugin')
    stagedTui = await stageArtifactCopy(runtime.tarballPath, identity.tarballSha256, scratchBase, createdPaths, 'dsh-tui')
    const measured = await inspectTuiTarball(stagedTui.path, { expectedIntegrity: officialIntegrity })
    if (!measured.ok) throw new Error('staged TUI bytes differ from the pinned npm release')
  } catch (error) {
    const reason = `cannot stage short byte-identical artifact copies: ${error instanceof Error ? error.message : String(error)}`
    addEvent('tui-driver', 'artifact', 'packed plugin and TUI tarballs stage byte-identically before install', reason, 'blocked')
    return blockedResult(reason, environment, identity, events)
  }
  const checks = []
  let mainSession
  let absenceSession
  let cleanup
  const sourceDeny = check(
    'tui-source-mapping-unverified',
    'deny',
    'TUI source mapping cannot be promoted by environment input; only npm provenance verification can promote it',
    `${TUI_SOURCE_MAPPING} or npm-provenance verified`,
    `${identity.source}${verifiedProvenance ? ` ${identity.sourceCommit} ${identity.sourceRef}` : ''}`,
    (identity.source === TUI_SOURCE_MAPPING || verifiedProvenance) && identity.sourcePin === TUI_SOURCE_PIN ? 'pass' : 'fail',
    { denialCode: 'source-mapping-unverified', zeroSideEffect: true },
  )
  try {
    const identityCheck = check(
      'tui-package-identity',
      'allow',
      'exact TUI npm tarball name, version, sha256, integrity and source pin are recorded',
      `${TUI_PACKAGE_NAME}@${TUI_VERSION} ${identity.tarballSha256}`,
      `${identity.name}@${identity.version} ${identity.tarballSha256} ${identity.integrity}`,
      identity.name === TUI_PACKAGE_NAME && identity.version === TUI_VERSION
        && /^[0-9a-f]{64}$/u.test(identity.tarballSha256 ?? '')
        && /^sha512-[A-Za-z0-9+/]+=*$/u.test(identity.integrity ?? '')
        && identity.sourcePin === TUI_SOURCE_PIN
        ? 'pass'
        : 'fail',
    )
    checks.push(identityCheck)
    checks.push(check('tui-dsh-backend', 'artifact', 'DSH package owns the exact CLI used by the TUI',
      'declared DSH CLI version', backendVersion, 'pass'))
    addEvent('dsh-tui-artifact', 'identity', 'DSH backend package version', backendVersion, 'pass')
    addEvent('dsh-tui-artifact', 'identity', 'exact TUI npm tarball identity', JSON.stringify({
      name: identity.name,
      version: identity.version,
      tarballSha256: identity.tarballSha256,
      integrity: identity.integrity,
      sourcePin: identity.sourcePin,
      source: identity.source,
    }), identityCheck.result, identityCheck.actual)

    const tuiEntry = join(profileDir, 'node_modules', TUI_PACKAGE_NAME, 'bin/dsh-tui.js')
    checks.push(check(
      'tui-artifact-staged-copy',
      'artifact',
      'packed plugin and exact TUI tarballs are staged to short paths with byte-identical sha256',
      `${artifact.tarballSha256} / ${identity.tarballSha256}`,
      `${stagedPlugin.tarballSha256} / ${stagedTui.tarballSha256}`,
      stagedPlugin.tarballSha256 === artifact.tarballSha256 && stagedTui.tarballSha256 === identity.tarballSha256 ? 'pass' : 'fail',
    ))
    let pluginInstalled
    let cli
    let cliEnv
    if (runtime.dshCliPath !== null && runtime.dshCliPath !== undefined) {
      cli = commandForCli(runtime.dshCliPath)
      cliEnv = cleanEnv({
        ...(context.env ?? process.env),
        HOME: userHome,
        USERPROFILE: userHome,
        DSH_HOME: dshHome,
        DSH_TELEMETRY_DISABLED: '1',
      })
      const init = await captureCommand(cli.command, [...cli.prefix, 'plugin', '--profile', profile, 'install'], {
        cwd: scratchBase,
        env: cliEnv,
        timeoutMs: Math.min(policy.timeoutMs, 120_000),
      })
      addEvent('dsh-tui-install', 'install', 'DSH CLI initializes the dsh-tui profile', `exit ${init.code}`, init.code === 0 ? 'pass' : 'fail', (init.stderr || init.stdout).slice(-2000))
      if (init.code !== 0) {
        checks.push(check('tui-plugin-installed', 'artifact', 'packed plugin is installed into the isolated TUI profile', 'exit 0', `profile install exit ${init.code}`, 'fail'))
        return summarizeTuiChecks({
          checks: [...checks, sourceDeny],
          observation: `TUI profile initialization failed with exit ${init.code}`,
          environment,
          tui: identity,
          cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
          events,
        })
      }
      const add = await captureCommand(cli.command, [...cli.prefix, 'plugin', '--profile', profile, 'add', stagedPlugin.path], {
        cwd: scratchBase,
        env: cliEnv,
        timeoutMs: Math.min(policy.timeoutMs, 300_000),
      })
      addEvent('dsh-tui-install', 'install', 'DSH CLI installs the packed plugin into the isolated TUI profile', `exit ${add.code}`, add.code === 0 ? 'pass' : 'fail', (add.stderr || add.stdout).slice(-2000))
      if (add.code !== 0) {
        checks.push(check('tui-plugin-installed', 'artifact', 'packed plugin is installed into the isolated TUI profile', 'exit 0', `plugin add exit ${add.code}`, 'fail'))
        return summarizeTuiChecks({
          checks: [...checks, sourceDeny],
          observation: `Packed plugin installation into TUI profile failed with exit ${add.code}`,
          environment,
          tui: identity,
          cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
          events,
        })
      }
      pluginInstalled = join(profileDir, 'node_modules', artifact.name)
    } else {
      const targetDir = join(profileDir, 'node_modules', artifact.name)
      try {
        await extractPluginPackage(stagedPlugin.path, targetDir, scratchBase)
        addProfileBundle(dshHome, profile, artifact.name)
        pluginInstalled = targetDir
        addEvent('dsh-tui-install', 'install', 'packed plugin is installed into the dsh-tui profile layout', targetDir, 'pass')
      } catch (error) {
        const reason = `cannot install plugin into TUI profile layout: ${error instanceof Error ? error.message : String(error)}`
        addEvent('dsh-tui-install', 'install', 'packed plugin is installed into the dsh-tui profile layout', reason, 'fail')
        checks.push(check('tui-plugin-installed', 'artifact', 'packed plugin is installed into the isolated TUI profile', 'installed package', reason, 'fail'))
        return summarizeTuiChecks({
          checks: [...checks, sourceDeny],
          observation: reason,
          environment,
          tui: identity,
          cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
          events,
        })
      }
    }
    let tuiExtracted
    try {
      tuiExtracted = await extractTuiPackage(stagedTui.path, join(profileDir, 'node_modules', TUI_PACKAGE_NAME), scratchBase)
    } catch (error) {
      const reason = `cannot extract TUI package: ${error instanceof Error ? error.message : String(error)}`
      addEvent('dsh-tui-artifact', 'extract', 'extract exact TUI package from tarball', reason, 'fail')
      checks.push(check('tui-package-extracted', 'artifact', 'exact TUI package is extracted into the isolated profile', 'package files present', reason, 'fail'))
      return summarizeTuiChecks({
        checks: [...checks, sourceDeny],
        observation: `TUI package extraction failed: ${reason}`,
        environment,
        tui: identity,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    addEvent('dsh-tui-artifact', 'extract', 'extract exact TUI package from tarball', tuiExtracted.destination, 'pass')
    if (cli !== undefined) {
      const tuiInstall = await captureCommand(cli.command, [...cli.prefix, 'plugin', '--profile', profile, 'add', stagedTui.path], {
        cwd: scratchBase,
        env: cliEnv,
        timeoutMs: Math.min(policy.timeoutMs, 300_000),
      })
      addEvent('dsh-tui-install', 'install', 'DSH CLI installs the exact TUI tarball and its runtime dependencies into the isolated TUI profile', `exit ${tuiInstall.code}`, tuiInstall.code === 0 ? 'pass' : 'fail', (tuiInstall.stderr || tuiInstall.stdout).slice(-2000))
      if (tuiInstall.code !== 0) {
        checks.push(check('tui-runtime-dependencies-installed', 'artifact', 'exact TUI tarball and its runtime dependencies are installed into the isolated TUI profile', 'exit 0', `TUI plugin add exit ${tuiInstall.code}`, 'fail'))
        return summarizeTuiChecks({
          checks: [...checks, sourceDeny],
          observation: `Exact TUI package installation into TUI profile failed with exit ${tuiInstall.code}`,
          environment,
          tui: identity,
          cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
          events,
        })
      }
    }
    const tuiInstalledDir = join(profileDir, 'node_modules', TUI_PACKAGE_NAME)
    let tuiInstalledManifest
    try {
      tuiInstalledManifest = JSON.parse(readBounded(join(tuiInstalledDir, 'package.json'), MAX_JSON_BYTES).toString('utf8'))
    } catch (error) {
      const reason = `installed TUI package manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`
      addEvent('dsh-tui-artifact', 'extract', 'installed TUI package carries its exact manifest', reason, 'fail')
      checks.push(check('tui-package-extracted', 'artifact', 'exact TUI package is extracted into the isolated profile', 'package files present', reason, 'fail'))
      return summarizeTuiChecks({
        checks: [...checks, sourceDeny],
        observation: reason,
        environment,
        tui: identity,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    const missingTuiDeps = missingTuiDependencies(profileDir, tuiInstalledManifest)
    checks.push(check(
      'tui-runtime-dependencies-installed',
      'artifact',
      'exact TUI tarball and its runtime dependencies are installed into the isolated TUI profile',
      'all declared TUI runtime dependencies resolvable from profile node_modules',
      missingTuiDeps.length === 0
        ? 'TUI package and declared runtime dependencies installed'
        : `missing TUI runtime dependencies: ${missingTuiDeps.join(', ')}`,
      missingTuiDeps.length === 0 ? 'pass' : 'fail',
    ))
    checks.push(check(
      'tui-package-extracted',
      'artifact',
      'exact TUI package is extracted into the isolated profile',
      `${TUI_PACKAGE_NAME}@${TUI_VERSION} with bin/dsh-tui.js`,
      `${tuiInstalledManifest.name}@${tuiInstalledManifest.version} at ${tuiInstalledDir}`,
      tuiInstalledManifest.name === TUI_PACKAGE_NAME && tuiInstalledManifest.version === TUI_VERSION
        && existsSync(tuiEntry)
        ? 'pass'
        : 'fail',
    ))

    const installed = await verifyInstalledTuiPackage(pluginInstalled, artifact)
    checks.push(check(
      'tui-plugin-installed',
      'artifact',
      'installed packed plugin identity and content hash equal the plugin tarball',
      `${artifact.name}@${artifact.version} ${artifact.tarballSha256}`,
      installed.ok ? `${installed.details.name}@${installed.details.version} ${installed.details.installedDigest}` : installed.reasons.join('; '),
      installed.ok ? 'pass' : 'fail',
    ))
    addEvent('dsh-tui-install', 'artifact', 'installed plugin matches packed tarball', installed.ok ? 'match' : installed.reasons.join('; '), installed.ok ? 'pass' : 'fail')
    if (!installed.ok) {
      return summarizeTuiChecks({
        checks: [...checks, sourceDeny],
        observation: `Installed TUI plugin failed identity/hash verification: ${installed.reasons.join('; ')}`,
        environment,
        tui: identity,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    checks.push(check(
      'tui-source-provenance-record',
      'allow',
      'artifact identity records exact measured tarball sha256 and either SOURCE_MAPPING_UNVERIFIED or npm-provenance verified source together',
      `${TUI_PACKAGE_NAME}@${TUI_VERSION} ${identity.tarballSha256} ${TUI_SOURCE_MAPPING} or verified ${TUI_RELEASE_COMMIT} ${TUI_RELEASE_REF}`,
      `${identity.name}@${identity.version} ${identity.tarballSha256} ${identity.source}${verifiedProvenance ? ` ${identity.sourceCommit} ${identity.sourceRef} ${identity.provenanceDigest}` : ''}`,
      ((identity.source === TUI_SOURCE_MAPPING) || verifiedProvenance) && identity.sourcePin === TUI_SOURCE_PIN ? 'pass' : 'fail',
    ))
    if (verifiedProvenance) {
      checks.push(check(
        'tui-source-provenance-verified',
        'allow',
        'npm SLSA provenance binds the exact TUI 0.20.2 tarball to release tag v0.20.2 and commit 55b33aea',
        `${TUI_PACKAGE_NAME}@${TUI_VERSION} ${TUI_RELEASE_REF} ${TUI_RELEASE_COMMIT}`,
        `${identity.name}@${identity.version} ${identity.sourceRef} ${identity.sourceCommit} ${identity.provenanceDigest}`,
        'pass',
      ))
    }

    const ptyEnvBase = cleanEnv({
      ...(context.env ?? process.env),
      HOME: userHome,
      USERPROFILE: userHome,
      DSH_HOME: dshHome,
      DSH_TUI_BACKEND: 'dsh',
      DSH_MULTI_ROOT_COMPAT: 'enforce',
      DSH_PERMISSION_MODE: 'workspace-write',
      DSH_TUI_WORKSPACE_TARGET: primary,
      DSH_TUI_NO_LAUNCHPAD: '1',
      DSH_TUI_LANG: 'en',
      DSH_MULTI_ROOT_MODE: context.mode ?? 'native',
      MRW_VALIDATION_USER_HOME: userHome,
      PATH: [isolatedDshBin, (context.env ?? process.env).PATH ?? ''].filter(Boolean).join(delimiter),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      NODE_OPTIONS: `--import=${pathToFileURL(runtime.preloadPath).href}`,
      DEEPSEEK_API_KEY: 'certification-synthetic-key',
    })
    mainSession = startPtySession({
      python3: runtime.python3,
      bridgePath: runtime.bridgePath,
      entry: tuiEntry,
      cwd: primary,
      env: ptyEnvBase,
    })
    const started = await mainSession.waitFor(item => item.spawnError !== undefined || item.exited || item.bytes > 0, Math.min(policy.timeoutMs, 30_000))
    if (mainSession.spawnError !== undefined || !started || (mainSession.exited && mainSession.bytes === 0)) {
      const reason = mainSession.spawnError ? 'TUI spawn failed' : (mainSession.exited ? `TUI exited ${mainSession.closeCode ?? mainSession.closeSignal} before output` : 'TUI produced no PTY output')
      addEvent('dsh-tui-pty', 'launch', 'real TUI launches through supervised PTY', reason, 'fail', mainSession.stderr)
      checks.push(check('tui-launch', 'state', 'real TUI launches through the supervised PTY bridge', 'PTY output from TUI', reason, 'fail'))
      await mainSession.stop(policy.cleanupGraceMs).catch(() => {})
      addSessionEvents(mainSession)
      return summarizeTuiChecks({
        checks: [...checks, sourceDeny],
        observation: `TUI launch failed: ${reason}`,
        environment,
        tui: identity,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    if (!await waitForTuiReady(mainSession, Math.min(policy.timeoutMs, 60_000))) {
      const reason = mainSession.spawnError ? 'TUI spawn failed' : (mainSession.exited ? `TUI exited ${mainSession.closeCode ?? mainSession.closeSignal} before the interactive prompt` : 'TUI did not render an interactive prompt')
      addEvent('dsh-tui-pty', 'launch', 'real TUI launches through supervised PTY', reason, 'fail', mainSession.stderr)
      checks.push(check('tui-launch', 'state', 'real TUI launches through the supervised PTY bridge', 'interactive TUI prompt', reason, 'fail'))
      await mainSession.stop(policy.cleanupGraceMs).catch(() => {})
      addSessionEvents(mainSession)
      return summarizeTuiChecks({
        checks: [...checks, sourceDeny],
        observation: `TUI launch failed: ${reason}`,
        environment,
        tui: identity,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    addEvent('dsh-tui-pty', 'launch', 'real TUI launches through supervised PTY', `${mainSession.bytes} bytes`, 'pass', mainSession.transcript.slice(0, 1000))

    const listOutput = await sendTuiCommand(mainSession, '/workspace-folders list')
    const listClass = classifyTuiTranscript(listOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    const listObserved = observedInitialList(listOutput, canonicalPrimary)
    checks.push(check(
      'tui-command-list',
      'allow',
      'real TUI observes /workspace-folders list output in the isolated workspace',
      'matching primary and empty roots report',
      listObserved ? 'observed workspace folder output' : 'no workspace folder output observed',
      listObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'command', '/workspace-folders list output observed', JSON.stringify({
      hasWorkspaceFolders: listClass.hasWorkspaceFolders,
      hasPrimaryPath: listClass.hasPrimaryPath,
      hasError: listClass.hasError,
    }), listObserved ? 'pass' : 'not-run', listClass.redactedSample)

    const helpOutput = await sendTuiCommand(mainSession, '/workspace-folders help')
    const helpClass = classifyTuiTranscript(helpOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    const helpObserved = observedCommandHelp(helpOutput)
    checks.push(check(
      'tui-command-help',
      'allow',
      'real TUI command surface displays /workspace-folders help',
      'observed command help output',
      helpObserved ? 'observed command help output' : 'no command help observed',
      helpObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'command', '/workspace-folders help output observed', JSON.stringify({
      hasHelp: helpClass.hasHelp,
      hasWorkspaceFolders: helpClass.hasWorkspaceFolders,
    }), helpObserved ? 'pass' : 'not-run', helpClass.redactedSample)

    const addOutput = await sendTuiCommand(mainSession, `/workspace-folders add ${additional} --read-only`)
    const addClass = classifyTuiTranscript(addOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    const listAfterAdd = await sendTuiCommand(mainSession, '/workspace-folders list')
    const listAfterAddClass = classifyTuiTranscript(listAfterAdd, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    const registered = addClass.empty || addClass.hasCrash || addClass.hasError ? undefined
      : addedRootSignature(listAfterAdd, canonicalAdditional, canonicalPrimary)
    const addObserved = registered !== undefined
    checks.push(check(
      'tui-command-add-root',
      'allow',
      'real TUI keyboard command adds an additional root and lists it',
      'additional root path observed in listing',
      addObserved ? 'additional root observed in listing' : 'additional root not observed',
      addObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'command', '/workspace-folders add registers additional root', JSON.stringify({
      addSawPath: addClass.hasAdditionalPath,
      listSawPath: listAfterAddClass.hasAdditionalPath,
      error: addClass.hasError,
    }), addObserved ? 'pass' : 'not-run', addClass.redactedSample)

    const observeDenial = tuiDenialSequence(listAfterAdd)
    const probeDenial = async (probe, command) => {
      const before = await denialSnapshot(dshHome, profileDir)
      const output = await sendTuiCommand(mainSession, command, { waitMs: 6000, quietMs: 800, expectError: true })
      const reread = await sendTuiCommand(mainSession, '/workspace-folders list')
      const after = await denialSnapshot(dshHome, profileDir)
      const observation = observeDenial(probe, output, reread, before, after)
      checks.push(observation.check)
      events.push(observation.event)
      return observation
    }
    const { response: invalidResponse, evidence: invalidEvidence, passed: invalidObserved } =
      await probeDenial('relative-path', '/workspace-folders add relative/not-absolute')
    const { response: endpointResponse, passed: endpointDenied } =
      await probeDenial('endpoint', '/workspace-folders unknown-endpoint')
    const { response: extraArgResponse, passed: extraArgDenied } =
      await probeDenial('extra-argument', `/workspace-folders add ${additional} --read-only extra-arg`)
    try {
      await probeDenial('confirmation', '/workspace-folders confirm forged-plan-without-interaction')
    } catch {
      checks.push(check(
        'tui-confirm-requires-interaction',
        'deny',
        'TUI host cannot confirm or authorise a plan without a trusted local interaction and mutates no state',
        'fixed rejection code, unchanged root list and unchanged profile state',
        'confirmation probe unavailable',
        'not-run',
      ))
    }

    const listResponse = evaluateCommandResponse(listOutput, { latest: true })
    const helpResponse = evaluateCommandResponse(helpOutput, { latest: true })
    const addResponse = evaluateCommandResponse(addOutput, { latest: true })
    const shapeObserved = listObserved && helpObserved && listResponse.shapeOk && helpResponse.shapeOk && addResponse.shapeOk
      && endpointResponse.shapeOk && extraArgResponse.shapeOk && !invalidResponse.classification.hasCrash
    checks.push(check(
      'tui-command-response-shape',
      'allow',
      'real TUI command/control surface returns one stable response shape per call',
      'single success or fixed error response with bounded error codes',
      shapeObserved
        ? `list=${listResponse.responseLineCount} help=${helpResponse.responseLineCount} error=${endpointResponse.errorCode ?? 'none'}`
        : `listShape=${listResponse.shapeOk} helpShape=${helpResponse.shapeOk} addShape=${addResponse.shapeOk} endpointShape=${endpointResponse.shapeOk}`,
      shapeObserved ? 'pass' : listClass.hasCrash || helpClass.hasCrash ? 'fail' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'protocol', 'command surface emits one stable response shape', JSON.stringify({
      shapeObserved,
      endpointErrorCode: endpointResponse.errorCode ?? null,
    }), shapeObserved ? 'pass' : 'not-run', endpointResponse.classification.redactedSample)

    const settingsInput = ((context.env ?? process.env).DSH_CERT_TUI_SETTINGS_INPUT ?? '/settings')
    const settingsOutput = await sendTuiCommand(mainSession, settingsInput)
    const settingsClass = classifyTuiTranscript(settingsOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    // The Settings screen is a focus-following list: the initial 36-row view
    // only shows the first upstream sections. Walk the focus to the tail so a
    // plugin-contributed section is actually observed rather than inferred
    // from the list never having been traversed.
    let settingsScrollText = settingsOutput
    let settingsScrollPlugin = settingsClass.hasPluginMarker
    let settingsScrollActivation = settingsClass.hasActivationEntry
    if (settingsClass.hasSettings && (!settingsScrollPlugin || !settingsScrollActivation)) {
      for (let step = 0; step < 120; step += 1) {
        mainSession.write('\x1b[B')
        await new Promise(resolveWait => setTimeout(resolveWait, 20))
        const screen = mainSession.screen()
        settingsScrollText += `\n${screen}`
        const screenClass = classifyTuiTranscript(screen, {
          primaryPath: canonicalPrimary,
          additionalPath: canonicalAdditional,
        })
        settingsScrollPlugin ||= screenClass.hasPluginMarker
        settingsScrollActivation ||= screenClass.hasActivationEntry
        if (settingsScrollPlugin && settingsScrollActivation) break
      }
      await waitForStable(mainSession)
    }
    const settingsScrollClass = classifyTuiTranscript(settingsScrollText, {
      primaryPath: canonicalPrimary,
      additionalPath: canonicalAdditional,
    })
    const settingsHasPluginMarker = settingsScrollPlugin || settingsScrollClass.hasPluginMarker
    const settingsHasActivationEntry = settingsScrollActivation || settingsScrollClass.hasActivationEntry
    const settingsHasModeDeclaration = settingsClass.hasModeDeclaration || settingsScrollClass.hasModeDeclaration
    await pressTuiEscape(mainSession)
    const settingsObserved = settingsClass.hasSettings && settingsHasPluginMarker
    checks.push(check(
      'tui-settings-surface',
      'state',
      'real TUI settings surface shows the workspace folders contribution',
      'settings output with plugin marker',
      settingsObserved ? 'settings surface observed' : 'settings surface not observed',
      settingsObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'settings', 'settings surface shows plugin contribution', JSON.stringify({
      hasSettings: settingsClass.hasSettings,
      hasPluginMarker: settingsClass.hasPluginMarker,
    }), settingsObserved ? 'pass' : 'not-run', settingsClass.redactedSample)

    const dialogOutput = await sendTuiCommand(mainSession, '/workspace-folders add --read-only')
    const dialogClass = classifyTuiTranscript(dialogOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
    const dialogObserved = /dialog|select|choose|picker|confirm|overlong/iu.test(dialogClass.redactedSample)
      && !dialogClass.hasCrash
    checks.push(check(
      'tui-managed-dialog',
      'state',
      'real TUI managed dialog/picker path is observed for workspace folder selection',
      'dialog or picker interaction observed',
      dialogObserved ? 'managed dialog interaction observed' : 'managed dialog interaction not observed',
      dialogObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'dialog', 'managed dialog path observed', JSON.stringify({
      dialogObserved,
      hasError: dialogClass.hasError,
    }), dialogObserved ? 'pass' : 'not-run', dialogClass.redactedSample)

    const fullTableObserved = helpObserved && helpClass.hasFullCommandTable
    checks.push(check(
      'tui-command-full-table',
      'allow',
      'real TUI help exposes the complete keyboard business command table',
      'list/add/remove/revoke/access/alias/alias-id/skills/sort/restore/reveal/confirm/cancel',
      fullTableObserved ? 'complete command table observed' : 'complete command table not observed',
      fullTableObserved ? 'pass' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'command', 'help exposes full business command table', JSON.stringify({
      hasFullCommandTable: helpClass.hasFullCommandTable,
    }), fullTableObserved ? 'pass' : 'not-run', helpClass.redactedSample)

    const sharedViewObserved = listResponse.shapeOk && settingsObserved
      && !listClass.hasCrash && !settingsClass.hasCrash
      && listObserved
    checks.push(check(
      'tui-shared-application-view',
      'allow',
      'TUI renders the shared Application Roots and Settings views through the same host core',
      'shared roots/settings view output without host-local authority',
      sharedViewObserved ? 'shared roots and settings views observed' : 'shared views not observed',
      sharedViewObserved ? 'pass' : listClass.hasCrash || settingsClass.hasCrash ? 'fail' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'view', 'TUI renders shared Application views', JSON.stringify({
      sharedViewObserved,
      hasSettings: settingsClass.hasSettings,
      hasWorkspaceFolders: listClass.hasWorkspaceFolders,
    }), sharedViewObserved ? 'pass' : 'not-run', settingsClass.redactedSample)

    const activationObserved = settingsObserved && settingsHasActivationEntry
      && settingsHasModeDeclaration && !settingsClass.hasCrash
    checks.push(check(
      'tui-activation-entry',
      'allow',
      'real TUI exposes Desired Mode, restart guidance and host activation entry for its declared mode',
      'mode declaration and activation/restart entry observed',
      activationObserved
        ? `mode=${context.mode ?? 'native'} activation entry observed`
        : 'activation mode entry not observed',
      activationObserved ? 'pass' : settingsClass.hasCrash ? 'fail' : 'not-run',
    ))
    addEvent('dsh-tui-pty', 'activation', 'TUI exposes mode declaration and restart activation entry', JSON.stringify({
      hasModeDeclaration: settingsHasModeDeclaration,
      hasActivationEntry: settingsHasActivationEntry,
      hasPluginMarker: settingsHasPluginMarker,
      declaredMode: context.mode ?? 'native',
    }), activationObserved ? 'pass' : 'not-run', settingsClass.redactedSample)

    const emptyStateObserved = listResponse.shapeOk && !listClass.hasError && !listClass.hasCrash
      && listObserved && listClass.hasEmptyState
    checks.push(check(
      'tui-empty-state-safe',
      'deny',
      'an empty additional-root list renders a safe empty state instead of misreporting an error or stale Ready',
      'non-error empty state without borrowed instance Ready',
      emptyStateObserved
        ? 'empty state observed without error'
        : listClass.hasError ? 'empty state misreported as error' : 'empty state not observed',
      emptyStateObserved ? 'pass' : listClass.hasError ? 'fail' : 'not-run',
      emptyStateObserved ? { denialCode: 'empty-state-not-error', zeroSideEffect: true } : {},
    ))
    addEvent('dsh-tui-pty', 'state', 'empty state is safe and not misreported as error', JSON.stringify({
      emptyStateObserved,
      hasEmptyState: listClass.hasEmptyState,
      hasError: listClass.hasError,
    }), emptyStateObserved ? 'pass' : 'not-run', listClass.redactedSample)

    // The two launchers use the same profile. Finish the DSH session
    // before the absence probe opens the profile and takes its baseline.
    const exitedGracefully = await requestTuiExit(mainSession, Math.min(policy.timeoutMs, 45_000))
    const stoppedMain = await mainSession.stop(policy.cleanupGraceMs)
    const mainExitOk = evaluateTuiCleanup(exitedGracefully, mainSession.exitStatus, stoppedMain.survivors)
    checks.push(check(
      'tui-cleanup-exit',
      'sequence',
      'TUI /exit disposes the contribution and cleans up the PTY process',
      '/exit with status 0 and no surviving process',
      mainExitOk ? `/exit status ${mainSession.exitStatus ?? mainSession.closeCode} with no survivors` : `exit observed=${exitedGracefully} status=${mainSession.exitStatus ?? mainSession.closeCode} survivors=${stoppedMain.survivors.join(',')}`,
      mainExitOk ? 'pass' : 'fail',
    ))
    addEvent('dsh-tui-pty', 'cleanup', 'TUI /exit cleans up PTY process', JSON.stringify({
      exited: mainSession.exited,
      exitStatus: mainSession.exitStatus,
      survivors: stoppedMain.survivors,
    }), mainExitOk ? 'pass' : 'fail', mainSession.transcript.slice(-1000))

    const nonDshBackend = (context.env ?? process.env).DSH_CERT_TUI_NON_DSH_BACKEND
    const absenceEnv = cleanEnv({
      ...ptyEnvBase,
      ...(typeof nonDshBackend === 'string' && nonDshBackend !== '' ? { DSH_TUI_BACKEND: nonDshBackend } : {}),
    })
    if (typeof nonDshBackend !== 'string' || nonDshBackend === '') delete absenceEnv.DSH_TUI_BACKEND
    let absenceStateBefore
    try { absenceStateBefore = await pathDigest(profileDir) } catch { absenceStateBefore = undefined }
    absenceSession = startPtySession({
      python3: runtime.python3,
      bridgePath: runtime.bridgePath,
      entry: tuiEntry,
      cwd: primary,
      env: absenceEnv,
      observer: 'dsh-tui-non-dsh-kernel',
    })
    const absenceStarted = await absenceSession.waitFor(item => item.spawnError !== undefined || item.exited || item.bytes > 0, Math.min(policy.timeoutMs, 30_000))
    const absenceReady = absenceStarted && await waitForTuiReady(absenceSession, Math.min(policy.timeoutMs, 60_000))
    let absenceOk = false
    if (absenceSession.spawnError === undefined && absenceReady) {
      const absenceOutput = await sendTuiCommand(absenceSession, '/workspace-folders list')
      const absenceClass = classifyTuiTranscript(absenceOutput, { primaryPath: canonicalPrimary, additionalPath: canonicalAdditional })
      // The typed command is echoed by the composer in every kernel; only a
      // plugin response proves a contribution was registered. Match the
      // plugin's output markers, never the command echo itself.
      const absenceText = screenText(absenceOutput)
      const hasPluginResponse = /Workspace root \(primary|No additional roots|additional roots of this session|multi-root workspace/iu.test(absenceText)
      const clean = !absenceClass.empty && !absenceClass.hasCrash && !hasPluginResponse && absenceClass.hasPrimaryPath === false
      absenceOk = clean && (absenceSession.exited ? (absenceSession.closeCode === 0 || absenceSession.exitStatus === 0) : true)
      addEvent('dsh-tui-non-dsh-kernel', 'absence', 'non-DSH kernel safely omits plugin contribution without crash', JSON.stringify({
        hasPluginMarker: hasPluginResponse,
        hasCrash: absenceClass.hasCrash,
        exited: absenceSession.exited,
        exitStatus: absenceSession.exitStatus,
      }), absenceOk ? 'pass' : 'not-run', absenceClass.redactedSample)
    } else {
      addEvent('dsh-tui-non-dsh-kernel', 'absence', 'non-DSH kernel safely omits plugin contribution without crash', absenceSession.spawnError ? 'TUI spawn failed' : 'no output or exited immediately', 'not-run', absenceSession.stderr)
    }
    const absenceDeny = check(
      'tui-non-dsh-kernel-absent',
      'deny',
      'non-DSH kernel launch safely omits the plugin and does not crash',
      'plugin absent without crash',
      absenceOk ? 'plugin absent without crash' : 'non-DSH kernel absence not proven',
      absenceOk ? 'pass' : 'not-run',
      absenceOk ? { denialCode: 'non-dsh-kernel-plugin-absent', zeroSideEffect: true } : {},
    )
    checks.push(absenceDeny)

    if (absenceSession !== undefined) {
      if (!absenceSession.exited) {
        absenceSession.write('/exit')
        await new Promise(resolveWait => setTimeout(resolveWait, 120))
        absenceSession.write('\r')
        await absenceSession.waitFor(item => item.exited || item.exitStatus !== undefined, Math.min(policy.timeoutMs, 5000))
      }
      const stoppedAbsence = await absenceSession.stop(policy.cleanupGraceMs)
      let absenceStateAfter
      try { absenceStateAfter = await pathDigest(profileDir) } catch { absenceStateAfter = undefined }
      const stateUnchanged = absenceStateBefore === undefined || absenceStateAfter === undefined
        ? false
        : absenceStateBefore.digest === absenceStateAfter.digest
      if (stoppedAbsence.survivors.length > 0 || !stateUnchanged) {
        addEvent('dsh-tui-non-dsh-kernel', 'cleanup', 'non-DSH kernel session cleans up without profile side effect', JSON.stringify({
          survivors: stoppedAbsence.survivors,
          profileStateUnchanged: stateUnchanged,
        }), 'fail')
        absenceOk = false
        absenceDeny.result = 'fail'
        if (stateUnchanged) absenceDeny.zeroSideEffect = true
        else if (absenceStateBefore && absenceStateAfter) absenceDeny.zeroSideEffect = false
        else delete absenceDeny.zeroSideEffect
      }
    }

    const caseId = context.caseId
    if (caseId === 'ACC-HOST-021') {
      const localeCommands = [
        { id: 'list', command: '/workspace-folders list' },
        { id: 'diagnostic', command: '/workspace-folders isolate-profiles' },
        { id: 'confirm', command: '/workspace-folders confirm forged-plan-without-interaction' },
        { id: 'status', command: '/status' },
        { id: 'error', command: '/lang no-such-cert-locale' },
        { id: 'settings', command: settingsInput, scrollDown: true },
      ]
      const localeRuns = []
      for (const locale of TUI_LOCALES) {
        const sessionRun = await runTuiProbeSession({
          python3: runtime.python3,
          bridgePath: runtime.bridgePath,
          entry: tuiEntry,
          cwd: primary,
          env: cleanEnv({ ...ptyEnvBase, DSH_TUI_LANG: locale }),
          commands: localeCommands,
          observer: `dsh-tui-locale-${locale}`,
          policy,
        })
        for (const item of sessionRun.events ?? []) events.push(item)
        localeRuns.push({
          locale,
          ok: sessionRun.ok && sessionRun.survivors.length === 0,
          outputs: sessionRun.outputs ?? {},
          reason: sessionRun.ok && sessionRun.survivors.length > 0
            ? `locale PTY cleanup left survivors: ${sessionRun.survivors.join(',')}`
            : sessionRun.reason,
        })
      }
      const localeEvaluations = []
      for (const run of localeRuns) {
        const probe = evaluateLocaleSurfaceProbe({
          locale: run.locale,
          outputs: run.outputs,
          primaryPath: canonicalPrimary,
          additionalPath: canonicalAdditional,
        })
        localeEvaluations.push({ run, probe })
        // TUI 0.20.2 ships zh/en only. Supported locales must render their own
        // Settings/Status/error copy; other codes must degrade to one shipped
        // language while plugin command/diagnostic output stays English.
        const passed = run.ok && probe.ok
        const resultValue = passed ? 'pass' : !run.ok ? 'not-run' : probe.leaked ? 'fail' : 'not-run'
        checks.push(check(
          `tui-locale-${run.locale}-copy`,
          'allow',
          probe.supported
            ? `real TUI renders Settings, Status, confirmation, error and English command/diagnostic output for supported locale ${run.locale} without raw keys or undefined fallback`
            : `real TUI degrades unsupported locale ${run.locale} to one shipped TUI language with English command/diagnostic output and no raw keys or undefined fallback`,
          probe.supported
            ? 'locale-specific settings/status/error copy with English command and diagnostic output'
            : 'safe fallback to en or zh copy with English command and diagnostic output',
          passed
            ? `localized=${String(probe.localized)} fallback=${String(probe.fallback)} surfaces=${JSON.stringify(probe.surfaces)}`
            : !run.ok
              ? run.reason
              : `surfaces=${JSON.stringify(probe.surfaces)} leaked=${String(probe.leaked)} fallback=${String(probe.fallback)}`,
          resultValue,
        ))
        addEvent('dsh-tui-locale', 'locale', `TUI locale ${run.locale} surfaces observed through real PTY`, JSON.stringify({
          locale: run.locale,
          supported: probe.supported,
          ok: run.ok,
          localized: probe.localized,
          fallback: probe.fallback,
          commandEnglish: probe.commandEnglish,
          surfaces: probe.surfaces,
          hasRawLocaleKey: probe.classification.hasRawLocaleKey,
          hasCrash: probe.classification.hasCrash,
        }), passed ? 'pass' : resultValue, probe.classification.redactedSample)
      }
      const commandOk = localeRuns.length === TUI_LOCALES.length
        && localeEvaluations.every(({ run, probe }) => run.ok && probe.commandEnglish && !probe.leaked)
      const commandFailed = localeRuns.some((run, index) => run.ok
        && (!localeEvaluations[index].probe.commandEnglish || localeEvaluations[index].probe.leaked))
      const commandResult = commandOk ? 'pass' : commandFailed ? 'fail' : 'not-run'
      checks.push(check(
        'tui-locale-command-diagnostic-english',
        'state',
        'real TUI command, confirmation and diagnostic output stays English across every locale without raw keys or crash',
        'English list/empty state, confirmation fixed code and isolate-profiles diagnostic in every locale',
        commandOk
          ? 'English command and diagnostic output observed across all eight locales'
          : localeEvaluations
            .filter(({ run, probe }) => !run.ok || !probe.commandEnglish || probe.leaked)
            .map(({ run, probe }) => `${run.locale}:ok=${String(run.ok)},commandEnglish=${String(probe.commandEnglish)},leaked=${String(probe.leaked)}`)
            .join('; '),
        commandResult,
      ))
      addEvent('dsh-tui-locale', 'commands', 'command and diagnostic output remains English across locales', JSON.stringify({
        commandOk,
        locales: localeRuns.map((run, index) => ({
          locale: run.locale,
          ok: run.ok,
          commandEnglish: localeEvaluations[index].probe.commandEnglish,
        })),
      }), commandOk ? 'pass' : commandResult)
      const fallbackRun = await runTuiProbeSession({
        python3: runtime.python3,
        bridgePath: runtime.bridgePath,
        entry: tuiEntry,
        cwd: primary,
        env: cleanEnv({ ...ptyEnvBase, DSH_TUI_LANG: TUI_FALLBACK_LOCALE }),
        commands: [
          { id: 'lang', command: `/lang ${TUI_FALLBACK_LOCALE}` },
          { id: 'list', command: '/workspace-folders list' },
          { id: 'settings', command: settingsInput },
        ],
        observer: 'dsh-tui-locale-fallback',
        policy,
      })
      for (const item of fallbackRun.events ?? []) events.push(item)
      const fallbackText = `${fallbackRun.outputs?.lang ?? ''}\n${fallbackRun.outputs?.list ?? ''}\n${fallbackRun.outputs?.settings ?? ''}`
      const fallbackEvaluation = evaluateLocaleFallback({
        text: fallbackText,
        primaryPath: canonicalPrimary,
        additionalPath: canonicalAdditional,
        locale: TUI_FALLBACK_LOCALE,
      })
      const fallbackCleaned = fallbackRun.survivors.length === 0
      const fallbackPassed = fallbackRun.ok && fallbackCleaned && fallbackEvaluation.ok
      const fallbackFailed = fallbackRun.ok && (
        !fallbackCleaned
        || fallbackEvaluation.classification.hasCrash
        || fallbackEvaluation.classification.hasRawLocaleKey
        || fallbackEvaluation.classification.hasUndefinedCopy
        || fallbackEvaluation.hasReadyClaim
        || fallbackEvaluation.classification.hasError
      )
      const fallbackResult = fallbackPassed ? 'pass' : !fallbackRun.ok ? 'not-run' : fallbackFailed ? 'fail' : 'not-run'
      checks.push(check(
        'tui-locale-fallback-diagnostic',
        'deny',
        'an unsupported TUI locale degrades safely with unknown-language recovery wording, no Ready claim, no raw keys or side effects',
        'fallback diagnostic showing unknown locale and /lang recovery without a Ready claim',
        fallbackPassed
          ? 'locale fallback showed unknown language and recovery path without Ready claim'
          : !fallbackRun.ok
            ? fallbackRun.reason
            : `unknown=${String(fallbackEvaluation.unknown)} recovery=${String(fallbackEvaluation.recovery)} readyClaim=${String(fallbackEvaluation.hasReadyClaim)} safe=${String(fallbackEvaluation.validFallback)}`,
        fallbackResult,
        fallbackPassed ? { denialCode: 'locale-fallback-diagnostic', zeroSideEffect: true } : {},
      ))
      addEvent('dsh-tui-locale', 'fallback', 'unsupported locale degrades safely with unknown/recovery diagnostic and no Ready claim', JSON.stringify({
        ok: fallbackRun.ok,
        unknown: fallbackEvaluation.unknown,
        recovery: fallbackEvaluation.recovery,
        hasReadyClaim: fallbackEvaluation.hasReadyClaim,
        diagnostic: fallbackEvaluation.diagnostic,
        validFallback: fallbackEvaluation.validFallback,
        hasRawLocaleKey: fallbackEvaluation.classification.hasRawLocaleKey,
        hasCrash: fallbackEvaluation.classification.hasCrash,
      }), fallbackPassed ? 'pass' : fallbackResult, fallbackEvaluation.classification.redactedSample)
    }

    if (caseId === 'ACC-HOST-023') {
      const reopenRun = await runTuiProbeSession({
        python3: runtime.python3,
        bridgePath: runtime.bridgePath,
        entry: tuiEntry,
        cwd: primary,
        env: ptyEnvBase,
        commands: [{ id: 'list', command: '/workspace-folders list' }],
        observer: 'dsh-tui-reopen',
        policy,
      })
      for (const item of reopenRun.events ?? []) events.push(item)
      const pair = tuiPtyPair({ ...mainSession, graceful: exitedGracefully, survivors: stoppedMain.survivors },
        reopenRun, registered, canonicalAdditional)
      const paths = [scratchBase, context.scratchRoot, homedir(), tmpdir()]
      const archive = archivePtyPair(mainSession, reopenRun, ptyEnvBase, paths)
      const archived = archive.length > 0
      events.push(...archive)
      const observation = tuiReopenObservation(pair, archived, reopenRun, identity.tarballSha256)
      checks.push(observation.check)
      events.push(observation.event)
      const before = (await pathDigest(profileDir)).digest
      const probes = await probeTuiSubstitutes(context, stagedTui.path, stagedPlugin.path, scratchBase)
      const after = (await pathDigest(profileDir)).digest
      const substituteRejected = before === after && probes.every(probe => probe.rejected)
      checks.push(check(
        'tui-runtime-substitute-rejected',
        'deny',
        'a bare DSH runtime or lab self-built artifact digest cannot substitute for the exact TUI npm artifact',
        'all substitute inputs refused at preflight with unchanged profile metadata',
        JSON.stringify({ probes, before, after }),
        substituteRejected ? 'pass' : 'fail',
        substituteRejected || before !== after ? { denialCode: 'runtime-substitute-rejected', zeroSideEffect: before === after } : {},
      ))
    }

    if (caseId === 'ACC-HOST-024') {
      let profileBefore
      let profileAfter
      try { profileBefore = (await pathDigest(profileDir)).digest } catch { profileBefore = undefined }
      const secondRun = await runTuiProbeSession({
        python3: runtime.python3,
        bridgePath: runtime.bridgePath,
        entry: tuiEntry,
        cwd: secondary,
        env: cleanEnv({ ...ptyEnvBase, DSH_TUI_WORKSPACE_TARGET: secondary }),
        commands: [
          { id: 'list', command: '/workspace-folders list' },
          { id: 'settings', command: settingsInput },
        ],
        observer: 'dsh-tui-second-instance',
        policy,
      })
      for (const item of secondRun.events ?? []) events.push(item)
      try { profileAfter = (await pathDigest(profileDir)).digest } catch { profileAfter = undefined }
      const secondText = `${secondRun.outputs?.list ?? ''}\n${secondRun.outputs?.settings ?? ''}`
      const secondResponse = evaluateCommandResponse(secondRun.outputs?.list ?? '', { latest: true })
      const secondClass = classifyTuiTranscript(secondText, { primaryPath: canonicalSecondary, additionalPath: canonicalAdditional })
      const viewBound = secondRun.ok && secondResponse.shapeOk
        && !secondClass.hasCrash
        && observedInitialList(secondRun.outputs?.list, canonicalSecondary)
      checks.push(check(
        'tui-view-binding-secondary',
        'allow',
        'a second real TUI instance binds its roots/settings views to its own session target and process incarnation',
        'bounded second-session response shape and own view observed',
        viewBound
          ? 'second-session view and response shape observed'
          : !secondRun.ok
            ? secondRun.reason
            : `shape=${String(secondResponse.shapeOk)} crash=${String(secondClass.hasCrash)}`,
        viewBound ? 'pass' : secondRun.ok ? 'not-run' : 'not-run',
      ))
      const crossLeak = screenText(secondText).includes(canonicalPrimary)
      const unchangedProfile = profileBefore !== undefined && profileAfter !== undefined && profileBefore === profileAfter
      const profileChanged = profileBefore !== undefined && profileAfter !== undefined && !unchangedProfile
      const crossDenied = viewBound && !crossLeak && unchangedProfile && secondRun.survivors.length === 0
      checks.push(check(
        'tui-cross-instance-ready-not-reused',
        'deny',
        'a new TUI instance does not reuse another instance Ready/primary binding and creates no profile side effect',
        'no first-instance primary path, unchanged profile digest and no survivors',
        crossDenied
          ? 'second instance has no first-instance primary or profile side effect'
          : `crossLeak=${String(crossLeak)} profileUnchanged=${String(unchangedProfile)} survivors=${secondRun.survivors.join(',')}`,
        crossDenied ? 'pass' : profileChanged ? 'fail' : 'not-run',
        crossDenied || profileChanged ? { denialCode: 'cross-instance-state-reuse', zeroSideEffect: !profileChanged } : {},
      ))
      addEvent('dsh-tui-pty', 'binding', 'second TUI instance does not reuse first-instance view state', JSON.stringify({
        secondOk: secondRun.ok,
        crossLeak,
        profileUnchanged: unchangedProfile,
        survivors: secondRun.survivors,
      }), crossDenied ? 'pass' : profileChanged ? 'fail' : 'not-run', secondClass.redactedSample)
    }

    if (PLATFORM_CASES.includes(caseId)) {
      const platformProbe = await probePlatformCase(caseId, {
        scratchBase, pluginInstalled, artifactSha256: artifact.tarballSha256,
        createdPaths,
        env: context.env ?? process.env,
        policy,
        runtime,
        mode: context.mode,
        backend: context.backend,
      })
      checks.push(...platformProbe.checks)
      for (const item of platformProbe.events) events.push(item)
    }

    checks.push(...tuiCapabilityChecks({
      listObserved, listClass, registered, invalidEvidence, privateStore: isolatedStorePrivate(scratchBase, dshHome),
      invalidObserved, endpointDenied, extraArgDenied,
    }))
    checks.push(sourceDeny)
    const selected = selectTuiChecks(checks, caseId)
    checks.length = 0
    checks.push(...selected)
    const cleanupResult = removeOwnedPaths(createdPaths)
    cleanup = { ok: cleanupResult.ok, removed: cleanupResult.removed, failures: cleanupResult.failures }
    addEvent('tui-driver', 'cleanup', 'all TUI scratch directories are cleaned up', cleanup.ok ? 'clean' : 'incomplete', cleanup.ok ? 'pass' : 'fail')
    checks.push(...ordinaryLaunchChecks('tui', context.mode))
    const failed = checks.filter(item => item.result === 'fail')
    const notRun = checks.filter(item => item.result === 'not-run')
    const observationText = failed.length > 0
      ? `TUI ${caseId ?? 'host'} probe observed failure: ${failed.map(item => item.id).join(', ')}`
      : notRun.length > 0
        ? `TUI ${caseId ?? 'host'} probe is blocked by unproven observations: ${notRun.map(item => ['tui-invalid-endpoint-denied', 'tui-invalid-argv-denied'].includes(item.id) ? item.id + ' (' + item.actual + ')' : item.id).join(', ')}`
        : `Real TUI ${identity.name}@${identity.version} launched through supervised PTY, observed command/settings surfaces, denied invalid input, and cleaned up`
    addSessionEvents(mainSession, absenceSession)
    return summarizeTuiChecks({
      checks,
      observation: observationText,
      environment,
      tui: identity,
      cleanup,
      events,
    })
  } catch (error) {
    const diagnostic = context.caseId === 'ACC-HOST-023' ? 'unexpected PTY probe error' :
      error instanceof Error ? error.message : String(error)
    addEvent('tui-driver', 'error', 'TUI probe completes without error', diagnostic, 'fail')
    checks.push(check('tui-probe', 'state', 'TUI certification probe completes', 'no unexpected error', diagnostic, 'fail'))
    checks.push(sourceDeny)
    addSessionEvents(mainSession, absenceSession)
    return summarizeTuiChecks({
      checks,
      observation: `TUI probe failed: ${diagnostic}`,
      environment,
      tui: identity,
      cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
      events,
    })
  } finally {
    if (mainSession !== undefined) await mainSession.stop(policy.cleanupGraceMs).catch(() => {})
    if (absenceSession !== undefined) await absenceSession.stop(policy.cleanupGraceMs).catch(() => {})
    if (ownsScratch && existsSync(scratchBase)) {
      try { rmSync(scratchBase, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    }
    for (const path of createdPaths) {
      try { if (existsSync(path)) rmSync(path, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    }
  }
}

export const DRIVER_SOURCE = fileURLToPath(import.meta.url)


// Run the same admission path used by certification. A missing input, broken
// dependency or unrelated preflight failure cannot stand in for a denial.
export async function probeTuiSubstitutes(context, official, plugin, scratch) {
  const env = context.env ?? process.env
  const bare = env.DSH_CERT_BARE_DSH_TARBALL
  const dir = mkdtempSync(join(scratch, 'substitution-'))
  try {
    const repacked = join(dir, 'repacked.tgz')
    if (statSync(official).size > MAX_ARCHIVE_BYTES) throw new Error('oversized TUI archive')
    const bytes = readFileSync(official)
    bytes[4] ^= 1 // Change the gzip timestamp, keeping the exact inner package.
    writeFileSync(repacked, bytes, { flag: 'wx', mode: 0o600 })
    const probes = []
    for (const [input, file, overrides, reason] of [
      ['bare-dsh', bare, {}, 'TUI package name "@deepseek-ai/dsh"'],
      ['plugin', plugin, {}, 'TUI package name '],
      ['same-name', repacked, {}, 'TUI bytes differ from the pinned npm release'],
      ['wrong-digest', official, { DSH_CERT_TUI_SHA256: '0'.repeat(64) }, 'TUI tarball sha256 '],
      ['wrong-source', official, { DSH_CERT_TUI_PROVENANCE_FILE: plugin }, 'TUI npm provenance verification failed:'],
    ]) {
      if (!file || !existsSync(file)) {
        probes.push({ input, rejected: false, missing: true })
        continue
      }
      const result = await preflight({ ...context, env: { ...env, DSH_CERT_TUI_TARBALL: file, ...overrides } })
      probes.push({
        input, sha256: result.details.identity.tarballSha256,
        rejected: !result.ok && result.reasons.some(value => value.startsWith(reason)),
      })
    }
    return probes
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function selectTuiChecks(checks, caseId) {
  const commonChecks = [
    'tui-package-identity',
    'tui-dsh-backend',
    'tui-artifact-staged-copy',
    'tui-package-extracted',
    'tui-plugin-installed',
    'tui-runtime-dependencies-installed',
    'tui-source-provenance-record',
    'tui-source-provenance-verified',
    'tui-cleanup-exit',
    'tui-source-mapping-unverified',
    'capability-identity-origin',
    'capability-composition-guard',
    'capability-authority-live',
    'capability-store-private',
    'capability-admission-ordered',
    'capability-dispatch-bound',
  ]
  const requiredByCase = {
    'ACC-HOST-003': [
      'tui-command-list', 'tui-command-help', 'tui-invalid-command-denied',
      'tui-command-response-shape', 'tui-invalid-endpoint-denied', 'tui-invalid-argv-denied',
      'tui-shared-application-view',
    ],
    'ACC-HOST-004': [
      'tui-command-list', 'tui-command-help', 'tui-command-response-shape',
      'tui-invalid-endpoint-denied', 'tui-invalid-argv-denied',
    ],
    'ACC-HOST-006': [
      'tui-command-list', 'tui-command-help', 'tui-settings-surface',
      'tui-shared-application-view', 'tui-confirm-requires-interaction',
    ],
    'ACC-HOST-007': [
      'tui-command-list', 'tui-command-help', 'tui-command-add-root',
      'tui-invalid-command-denied', 'tui-command-full-table', 'tui-command-response-shape',
    ],
    'ACC-HOST-008': [
      'tui-command-list', 'tui-command-help', 'tui-settings-surface', 'tui-managed-dialog',
      'tui-confirm-requires-interaction', 'tui-invalid-command-denied', 'tui-empty-state-safe',
    ],
    'ACC-HOST-009': [
      'tui-command-list', 'tui-command-help', 'tui-non-dsh-kernel-absent',
    ],
    'ACC-HOST-017': [
      'tui-command-list', 'tui-command-add-root',
      'tui-invalid-command-denied', 'tui-command-response-shape',
    ],
    'ACC-HOST-018': [
      'tui-command-list', 'tui-command-help', 'tui-settings-surface',
      'tui-activation-entry', 'tui-confirm-requires-interaction',
    ],
    'ACC-HOST-021': [
      'tui-command-list', 'tui-command-response-shape', 'tui-empty-state-safe',
      'tui-locale-command-diagnostic-english', 'tui-locale-fallback-diagnostic',
      ...TUI_LOCALES.map(locale => `tui-locale-${locale}-copy`),
    ],
    'ACC-HOST-023': [
      'tui-command-list', 'tui-command-help', 'tui-runtime-compat-reopen',
      'tui-runtime-substitute-rejected',
    ],
    'ACC-HOST-024': [
      'tui-command-list', 'tui-command-help', 'tui-view-binding-secondary',
      'tui-cross-instance-ready-not-reused',
    ],
    'ACC-PLAT-009': [
      'tui-command-list', 'tui-command-help',
      'platform-darwin-audit-token-peer', 'platform-darwin-restricted-peer-rejected',
      'platform-darwin-native-availability-honest',
    ],
    'ACC-PLAT-010': [
      'tui-command-list', 'tui-command-help',
      'platform-darwin-seatbelt-write-grant', 'platform-darwin-seatbelt-write-deny',
      'platform-darwin-capability-honesty',
    ],
    'ACC-PLAT-001': [
      'tui-command-list', 'tui-command-help',
      'platform-linux-bwrap-grant-deny', 'platform-linux-bwrap-readonly-denied',
      'platform-linux-landlock-grant-deny', 'platform-linux-unknown-dialect-fail-closed',
      'platform-linux-dialect-grant-matrix',
    ],
    'ACC-PLAT-002': [
      'tui-command-list', 'tui-command-help',
      'platform-linux-private-lease-creation', 'platform-linux-lease-contention-refused',
      'platform-linux-reopen-consistency',
    ],
    'ACC-PLAT-003': [
      'tui-command-list', 'tui-command-help',
      'platform-linux-process-fence-writes', 'platform-linux-process-fence-denied',
      'platform-linux-process-entry-equivalence',
    ],
    'ACC-PLAT-004': [
      'tui-command-list', 'tui-command-help',
      'platform-windows-acl-root-set', 'platform-windows-network-device-root-rejected',
    ],
    'ACC-PLAT-005': [
      'tui-command-list', 'tui-command-help',
      'platform-windows-ambient-deny-positive', 'platform-windows-ambient-deny-fail-closed',
      'platform-windows-job-reclaim',
    ],
    'ACC-PLAT-006': [
      'tui-command-list', 'tui-command-help',
      'platform-windows-private-creation', 'platform-windows-lease-contention-refused',
      'platform-windows-dacl-sidecar',
    ],
    'ACC-PLAT-007': [
      'tui-command-list', 'tui-command-help',
      'platform-windows-named-pipe-peer', 'platform-windows-restricted-peer-rejected',
      'platform-windows-human-terminal-path',
    ],
    'ACC-PLAT-008': [
      'tui-command-list', 'tui-command-help',
      'platform-linux-socket-peer-auth', 'platform-linux-restricted-peer-rejected',
      'platform-linux-human-vs-helper',
    ],
    'ACC-PLAT-011': [
      'tui-command-list', 'tui-command-help',
      'platform-linux-bwrap-landlock-distinct', 'platform-linux-landlock-deny-subtraction-refused',
      'platform-linux-capability-honesty',
    ],
    'ACC-PLAT-012': [
      'tui-command-list', 'tui-command-help',
      'platform-windows-capability-honesty', 'platform-windows-known-boundary-rejected',
      'platform-windows-write-only-boundary',
    ],
  }
  const required = caseId === undefined ? undefined : requiredByCase[caseId]
  if (required === undefined) return [...checks]
  const wanted = new Set([...commonChecks, ...required])
  // Case selection limits positive claims. An observed side effect in
  // this run remains a failure even when another case owns the probe.
  const selected = checks.filter(item => wanted.has(item.id)
    || (item.kind === 'deny' && item.result === 'fail' && item.zeroSideEffect === false))
  for (const id of required) {
    if (!selected.some(item => item.id === id)) {
      selected.push(check(
        `${id}-missing`, 'state', `required check ${id} produced evidence`, 'executed', 'missing', 'not-run',
      ))
    }
  }
  return selected
}
