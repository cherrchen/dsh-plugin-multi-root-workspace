/**
 * Shared S6-6 certification execution framework.
 *
 * Resolves one exact target and its frozen requirement slots, validates the
 * dual production artifacts and exact Host runtime, then drives the Host
 * driver for every required case/version/mode/artifact/backend combination.
 * Only real executed PASS/FAIL cases on a clean Git tree are sealed through
 * `persistCertificationRecord`; preflight-blocked and unexecuted slots never
 * produce records. Nothing here grants an exemption for dirty trees or
 * version mismatches.
 *
 * @module scripts/lib/certification-execution
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch as osArch, release as osRelease, tmpdir, type as osType } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CERTIFICATION_ARTIFACTS } from '../../packages/distribution/src/internal/certification.ts'
import hostCases from '../acceptance/cases/5f-d-host.json' with { type: 'json' }
import { OPTIONAL_CAPABILITIES } from './capability-catalog.mjs'
import {
  checkCertificationRegistry,
  gitIdentity,
  manifestProvenanceIssue,
  persistCertificationRecord,
  readDualArtifactManifest,
  readTargets,
} from './certification.mjs'
import { buildCertificationRequirements } from './certification-requirements.mjs'
import { readBounded } from './bounded-read.mjs'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { runCommand } from './spawn-child.mjs'
import { openTarGz } from './tar.mjs'

export const CERTIFICATION_EXECUTION_SCHEMA = 1
export const CERTIFICATION_DRIVER_HOSTS = Object.freeze(['web', 'desktop', 'tui', 'cli'])
const DEFAULT_EVENT_OUTPUT_BYTES = 4096
// CLI Host cases exercise managed commands. A platform check can stand alone
// only when neither its frozen obligations nor the actual checks need native proof.
const needsNativeProof = cap => !OPTIONAL_CAPABILITIES.includes(cap)
const portableCliCases = new Set(hostCases.filter(item => item.group === 'platform' &&
  item.applicability.hosts.includes('cli') && !item.capabilities?.some(needsNativeProof)).map(item => item.id))
const SENSITIVE_KEY = /^(?:authorization|cookie|set-cookie|token|authtoken|access_token|api_key|apikey|password|secret|session_token|refresh_token|client_secret)$/iu
const QUERY_SECRET = /([?&](?:token|authToken|access_token|api_key|apikey|key|secret|password|code)=)([^&#\s"'<>]+)/giu

/** Normalize a version token to the exact release spelling used by records. */
export function normalizeVersion(value) {
  if (typeof value !== 'string') return ''
  let token = value.trim()
  if (token === 'support-matrix') return token
  while (token.startsWith('tui:')) token = token.slice(4)
  if (token.startsWith('tui-')) return token.slice(4)
  if (token.startsWith('dsh-')) return token.slice(4)
  return token
}

/** DSH prints one release on stdout. Diagnostic text is never a runtime identity. */
export function reportedDshVersion(run) {
  if (run.code !== 0 || run.error || run.signal || run.timedOut || run.overflow || typeof run.stdout !== 'string') return undefined
  const value = run.stdout.trim()
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(value)
    ? value : undefined
}

/** Canonical requirement/context version: stripped DSH, `tui-` prefixed TUI. */
export function canonicalTargetVersion(target, value) {
  if (value === undefined || value === null || value === '') {
    if (target?.dshVersion === 'support-matrix') return undefined
    const normalized = normalizeVersion(target?.dshVersion)
    return typeof target?.dshVersion === 'string' && target.dshVersion.startsWith('tui-') ? `tui-${normalized}` : normalized
  }
  const normalized = normalizeVersion(String(value))
  if (normalized === '') return ''
  if (normalized === 'support-matrix') return normalized
  return typeof target?.dshVersion === 'string' && target.dshVersion.startsWith('tui-') ? `tui-${normalized}` : normalized
}

/** Redact secret-bearing values from one string. */
export function redactText(input, env = process.env) {
  if (input === undefined || input === null) return ''
  let text = String(input)
  if (env !== undefined && env !== null) {
    for (const key of ['DEEPSEEK_API_KEY', 'DSH_CERT_TOKEN', 'DSH_TOKEN', 'DSH_WEB_TOKEN']) {
      const value = env[key]
      if (typeof value === 'string' && value.length >= 6) text = text.split(value).join('[REDACTED]')
    }
  }
  text = text.replace(QUERY_SECRET, '$1[REDACTED]')
  text = text.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, '$1[REDACTED]')
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/gu, '[REDACTED]')
  text = text.replace(/((?:cookie|set-cookie|authorization)\s*[:=]\s*)([^\r\n]+)/giu, '$1[REDACTED]')
  return text
}

/** Redact a URL while preserving its scheme, authority and path. */
export function redactUrl(value) {
  if (typeof value !== 'string') return redactText(value)
  try {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(key) || /token|key|secret|auth/iu.test(key)) url.searchParams.set(key, '[REDACTED]')
    }
    if (url.username !== '') url.username = '[REDACTED]'
    if (url.password !== '') url.password = '[REDACTED]'
    return url.href
  } catch {
    return redactText(value)
  }
}

/** Recursively redact an event/check/observation value into JSON-safe data. */
export function redactValue(value, env = process.env, depth = 0) {
  if (depth > 16) return '[truncated]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactText(value, env)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(item => redactValue(item, env, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) out[key] = '[REDACTED]'
      else out[key] = redactValue(item, env, depth + 1)
    }
    return out
  }
  return redactText(String(value), env)
}

export function boundedText(value, maxBytes = DEFAULT_EVENT_OUTPUT_BYTES, env = process.env) {
  const text = redactText(typeof value === 'string' ? value : JSON.stringify(value ?? ''), env)
  if (Buffer.byteLength(text) <= maxBytes) return text
  return text.slice(0, maxBytes)
}

function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex')
}

function ensureObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function parseArgs(args) {
  const options = {
    targetId: null,
    allRequired: false,
    json: false,
    preflightOnly: false,
    caseId: null,
    artifact: null,
    mode: null,
    version: null,
    backend: null,
    profile: null,
    help: false,
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const next = () => {
      const value = args[++index]
      if (value === undefined || value === '') throw new Error(`${arg} requires a value`)
      return value
    }
    if (arg === '--target') options.targetId = next()
    else if (arg === '--all-required') options.allRequired = true
    else if (arg === '--json') options.json = true
    else if (arg === '--preflight-only') options.preflightOnly = true
    else if (arg === '--case') options.caseId = next()
    else if (arg === '--artifact') options.artifact = next()
    else if (arg === '--mode') options.mode = next()
    else if (arg === '--version') options.version = next()
    else if (arg === '--backend') options.backend = next()
    else if (arg === '--profile') options.profile = next()
    else if (arg === '--help') options.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

export { parseArgs as parseCertifyArgs }

export function certifyUsage() {
  return 'usage: node scripts/certify-host.mjs --target <id> [--all-required] [--json] [--preflight-only] [--case ID] [--artifact NAME] [--mode M] [--version V] [--backend B] [--profile ID] [--help]'
}

/** Run a finite child command with bounded output and supervised teardown. */
export async function runBounded(command, args, options = {}) {
  // First structured interruption on a thrown supervisor error, in original
  // failure order. Composite failures keep it on the earliest member.
  const firstInterruption = error => {
    if (error === undefined || error === null) return undefined
    if (typeof error.interrupted === 'string') return error.interrupted
    if (error instanceof AggregateError && Array.isArray(error.errors)) {
      for (const item of error.errors) {
        const kind = firstInterruption(item)
        if (kind !== undefined) return kind
      }
    }
    return undefined
  }
  const policy = resolveResourcePolicy(options.env)
  const maxBytes = options.maxBytes ?? policy.maxLogBytes
  const started = Date.now()
  const controller = new AbortController()
  let stdout = ''
  let stderr = ''
  let bytes = 0
  let overflow = false
  let result
  let reclamation
  try {
    result = await runCommand(command, args, {
      cwd: options.cwd,
      env: options.env ?? { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeoutMs: options.timeoutMs ?? policy.timeoutMs,
      cleanup: options.cleanup ?? true,
      signal: controller.signal,
      onCleanup(report) {
        reclamation = report
        options.onCleanup?.(report)
      },
      onSpawn(child) {
        for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
          if (stream === null) continue
          stream.setEncoding('utf8')
          stream.on('data', chunk => {
            bytes += Buffer.byteLength(chunk)
            if (bytes > maxBytes) {
              overflow = true
              const reason = new Error('bounded output exceeded')
              reason.interrupted = 'overflow'
              controller.abort(reason)
              return
            }
            if (key === 'stdout') stdout += chunk
            else stderr += chunk
          })
        }
        options.onSpawn?.(child)
      },
    })
  } catch (error) {
    reclamation = error?.reclamation ?? (error instanceof AggregateError
      ? error.errors?.find(item => item?.reclamation)?.reclamation : undefined)
    result = { code: 1, signal: null, error }
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10
  if (overflow) {
    stdout = stdout.slice(0, 65536)
    stderr = stderr.slice(0, 65536)
  }
  // The first interruption is a structured field delivered by the supervisor,
  // never a guess from diagnostic text that may embed private paths. The only
  // 'cancelled' source here is this controller's overflow abort, so a
  // cancelled-with-overflow result records the bound overflow as first cause.
  const interrupted = firstInterruption(result.error)
  const timedOut = result.timedOut === true || interrupted === 'timeout' || result.error?.timedOut === true
  return {
    command: [command, ...args].join(' '),
    code: overflow ? 1 : result.code,
    signal: result.signal ?? null,
    timedOut,
    interrupted: overflow && interrupted === 'cancelled' ? 'overflow' : interrupted ?? (timedOut ? 'timeout' : undefined),
    // An independent teardown receipt: true only when the supervisor or Job
    // attested full cleanup, never inferred from the error text.
    cleanupVerified: result.error === undefined
      ? result.cleanupVerified === true || reclamation?.ok === true
      : result.error.cleanupVerified === true,
    overflow,
    error: result.error instanceof Error ? result.error.message : result.error === undefined ? undefined : String(result.error),
    seconds,
    stdout,
    stderr,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    stdoutSha256: sha256Text(stdout),
    stderrSha256: sha256Text(stderr),
    stdoutTail: stdout.slice(-4000),
    stderrTail: stderr.slice(-4000),
    // Structured reclamation receipt for callers that cannot parse the
    // flattened error: pids and counts only, never paths.
    reclamation,
  }
}

/**
 * Start one long-lived Host process under bounded output capture. The caller
 * must await stop() even after exited: closing the pipes is not tree cleanup.
 */
export function startSupervisedProcess(command, args, options = {}) {
  const policy = resolveResourcePolicy(options.env)
  const maxBytes = options.maxBytes ?? Math.min(policy.maxLogBytes, 16 * 1024 * 1024)
  const windows = process.platform === 'win32'
  const controller = new AbortController()
  let stdout = ''
  let stderr = ''
  let bytes = 0
  let overflow = false
  let exitInfo
  let launchFailure
  let launchError
  let child
  let launched = false
  let ownedPid
  let verified = false
  let reclamation
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers()
  const running = runCommand(command, args, {
    cwd: options.cwd,
    env: options.env ?? { ...process.env },
    // String mode streams the Windows Job pipes without a second, unbounded
    // copy in the finite-command collector.
    stdio: windows ? 'pipe' : [options.stdin === 'pipe' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    cleanup: true,
    shell: false,
    signal: controller.signal,
    onCleanup(result) {
      reclamation = result
      if (!windows) verified = result.residual === 0
    },
    onSpawn(handle) {
      child = handle
      launched = child.pid !== undefined
      const jobResult = windows && launched ? windowsJobResultPath(child) : undefined
      if (!windows) ownedPid = child.pid
      else if (options.stdin !== 'pipe') child.stdin?.end()
      for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
        if (stream === null || stream === undefined) continue
        stream.setEncoding('utf8')
        stream.on('data', chunk => {
          bytes += Buffer.byteLength(chunk)
          if (bytes > maxBytes) {
            overflow = true
            controller.abort()
            return
          }
          if (key === 'stdout') stdout += chunk
          else stderr += chunk
          options.onOutput?.(key, chunk)
        })
      }
      child.once('error', error => {
        const failure = { code: 1, signal: null, error: error instanceof Error ? error.message : String(error) }
        if (!launched && exitInfo === undefined) {
          launchFailure = failure
          launchError = error
        }
        exitInfo ??= failure
        resolveExit(exitInfo)
      })
      child.once('close', (code, signal) => {
        exitInfo = { code: code ?? 1, signal }
        // On Windows the handle belongs to PowerShell. Cancellation rejects
        // runCommand even on success, and may precede actual Host launch.
        // Read the Job receipt before the runner removes its private directory.
        if (windows && launched) {
          ownedPid = verifiedWindowsJobPid(jobResult)
          verified = ownedPid !== undefined
          if (!verified) exitInfo.error = 'Windows Job start or cleanup unconfirmed'
        }
        resolveExit(exitInfo)
      })
    },
  })
  // A Job receipt precedes removal of the runner's directory. Accept only
  // this request's cancellation, never a later failure merely because we aborted.
  const finished = running.then(() => true, error => {
    reclamation ??= error?.reclamation ?? (error instanceof AggregateError
      ? error.errors?.find(item => item?.reclamation)?.reclamation : undefined)
    if (child === undefined) {
      launchFailure = { code: 1, signal: null, error: 'supervisor launch failed' }
      exitInfo = launchFailure
      resolveExit(exitInfo)
      return false
    }
    // With no PID, close can confirm a failed launch only if teardown did
    // not introduce another error. The first stop still reports launchFailure.
    if (!launched) return launchError !== undefined && error === launchError
    return controller.signal.aborted && (windows
      ? error?.message === command + ' interrupted by cancelled'
      : error?.cause === controller.signal.reason)
  })
  let pendingStop
  let lastStop
  async function waitForCleanup() {
    const result = exitInfo ?? await exited
    const complete = await finished
    if ((!complete || (launched && !verified)) && result.error === undefined) {
      return { ...result, error: 'process cleanup unconfirmed' }
    }
    return result
  }
  async function stopOnce() {
    if (launched && (exitInfo === undefined || exitInfo.error !== undefined)) controller.abort()
    if (lastStop === undefined && launchFailure !== undefined) return { ok: false, ...launchFailure }
    let timer
    try {
      const result = await Promise.race([
        waitForCleanup(),
        new Promise(resolveSleep => {
          timer = setTimeout(() => resolveSleep({ code: 1, signal: null, timeout: true }),
            launched ? 5000 : 1000)
        }),
      ])
      if (lastStop === undefined && launchFailure !== undefined) return { ok: false, ...launchFailure }
      return { ok: !result.timeout && result.error === undefined, ...result, ...(reclamation === undefined ? {} : { reclamation }) }
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    child,
    get pid() { return ownedPid },
    stdin: options.stdin === 'pipe' ? child?.stdin : null,
    stdout: () => stdout,
    stderr: () => stderr,
    overflow: () => overflow,
    exitInfo: () => exitInfo,
    reclamation: () => reclamation,
    exited,
    async stop({ retry = false } = {}) {
      if (pendingStop !== undefined) return pendingStop
      if (lastStop !== undefined && (!retry || lastStop.ok)) return lastStop
      pendingStop = stopOnce()
      try {
        lastStop = await pendingStop
        return lastStop
      } finally {
        pendingStop = undefined
      }
    },
  }
}

function windowsJobResultPath(child) {
  const request = child.spawnargs?.at(-1)
  const runner = fileURLToPath(new URL('./windows-job-runner.ps1', import.meta.url))
  if (typeof request !== 'string' || child.spawnargs.at(-2) !== runner) return
  const directory = dirname(request)
  if (request === join(directory, 'request.json')) return join(directory, 'result.json')
}

function verifiedWindowsJobPid(path) {
  if (path === undefined) return
  try {
    const receipt = JSON.parse(readBounded(path, 64 * 1024).toString('utf8'))
    if (receipt.started === true && receipt.cleanupVerified === true && !receipt.startError &&
        Number.isSafeInteger(receipt.ownedPid) && receipt.ownedPid > 0) return receipt.ownedPid
  } catch { /* no Job evidence */ }
}

/** Read the packed package identity from a tarball's package.json. */
export async function inspectTarballIdentity(tarball) {
  const reader = await openTarGz(tarball)
  const manifestPath = reader.has('package/package.json')
    ? 'package/package.json'
    : reader.has('package.json') ? 'package.json' : undefined
  if (manifestPath === undefined) throw new Error(`tarball ${tarball} has no package.json`)
  const content = await reader.read(manifestPath, { maxBytes: 1024 * 1024 })
  let parsed
  try {
    parsed = JSON.parse(content.toString('utf8'))
  } catch (error) {
    throw new Error(`tarball ${manifestPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const identity = ensureObject(parsed)
  if (identity === undefined) throw new Error('tarball package.json must be an object')
  if (typeof identity.name !== 'string' || identity.name === '') throw new Error('tarball package.json has no name')
  if (typeof identity.version !== 'string' || identity.version === '') throw new Error('tarball package.json has no version')
  return { name: identity.name, version: identity.version }
}

/** Validate one complete artifact against the dual manifest, disk and tarball identity. */
export async function validateArtifact({ root, manifest, artifactName }) {
  if (!CERTIFICATION_ARTIFACTS.includes(artifactName)) throw new Error(`unknown certification artifact ${JSON.stringify(artifactName)}`)
  if (manifest === undefined || manifest === null) throw new Error('dual artifact manifest is missing')
  if (!Array.isArray(manifest.artifacts)) throw new Error('dual artifact manifest has no artifacts array')
  const entry = manifest.artifacts.find(item => item?.name === artifactName)
  if (entry === undefined) throw new Error(`dual artifact manifest is missing ${artifactName}`)
  if (typeof entry.version !== 'string' || entry.version.trim() === '' || entry.version === 'undefined') {
    throw new Error(`${artifactName} manifest has no exact package version`)
  }
  if (typeof entry.tarball !== 'string' || entry.tarball === '') throw new Error(`${artifactName} manifest has no tarball path`)
  if (!existsSync(entry.tarball) || !statSync(entry.tarball).isFile()) throw new Error(`${artifactName} tarball is missing: ${entry.tarball}`)
  const actualSha = createHash('sha256').update(readFileSync(entry.tarball)).digest('hex')
  if (actualSha !== entry.tarballSha256) {
    throw new Error(`${artifactName} tarball sha256 mismatch: registry=${entry.tarballSha256} actual=${actualSha}`)
  }
  const actualBytes = statSync(entry.tarball).size
  if (actualBytes !== entry.bytes) {
    throw new Error(`${artifactName} tarball byte size mismatch: manifest=${entry.bytes} actual=${actualBytes}`)
  }
  const internal = await inspectTarballIdentity(entry.tarball)
  if (internal.name !== artifactName) {
    throw new Error(`${artifactName} tarball declares package name ${JSON.stringify(internal.name)}`)
  }
  if (internal.version !== entry.version) {
    throw new Error(`${artifactName} tarball declares version ${JSON.stringify(internal.version)}; manifest=${JSON.stringify(entry.version)}`)
  }
  if (manifest.provenance !== undefined && manifest.provenance !== null) {
    const issue = manifestProvenanceIssue(manifest, gitIdentity(root))
    if (issue !== undefined) throw new Error(`${artifactName} ${issue}`)
  }
  const rootManifest = join(root, 'package.json')
  if (existsSync(rootManifest)) {
    try {
      const pkg = JSON.parse(readFileSync(rootManifest, 'utf8'))
      if (typeof pkg?.version === 'string' && pkg.version !== entry.version) {
        throw new Error(`${artifactName} version ${entry.version} differs from repository package version ${pkg.version}`)
      }
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`repository package.json is invalid: ${error.message}`)
      throw error
    }
  }
  return {
    name: entry.name,
    version: entry.version,
    tarball: entry.tarball,
    tarballSha256: entry.tarballSha256,
    bytes: entry.bytes,
  }
}

function findDshPackageJson(startPath) {
  let directory = dirname(resolve(startPath))
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = join(directory, 'package.json')
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
        if (parsed?.name === '@deepseek-ai/dsh' && typeof parsed.version === 'string' && parsed.version !== '') {
          return { directory, path: candidate, manifest: parsed }
        }
      } catch { /* keep walking */ }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

async function detectCliVersion(cliPath, env) {
  const pkg = findDshPackageJson(cliPath)
  if (pkg !== undefined) return { version: pkg.manifest.version, packageRoot: pkg.directory }
  const captured = await runBounded(process.execPath, [cliPath, '--version'], { env, timeoutMs: 15_000 })
  const version = reportedDshVersion(captured)
  if (!version) throw new Error('cannot determine DSH CLI version from --version output')
  return { version, packageRoot: undefined }
}

async function resolveSingleCli({ root, env, version }) {
  const explicit = typeof env.DSH_CERT_DSH_CLI === 'string' && env.DSH_CERT_DSH_CLI !== '' ? env.DSH_CERT_DSH_CLI : undefined
  let cliPath
  if (explicit !== undefined) {
    if (!existsSync(explicit)) throw new Error(`DSH_CERT_DSH_CLI points at a missing path: ${explicit}`)
    cliPath = resolve(explicit)
    if (statSync(cliPath).isDirectory()) {
      const pkgPath = join(cliPath, 'package.json')
      if (!existsSync(pkgPath)) throw new Error(`DSH_CERT_DSH_CLI directory has no package.json: ${cliPath}`)
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const bin = typeof pkg.bin === 'string' ? pkg.bin : ensureObject(pkg.bin)?.dsh
      if (typeof bin !== 'string' || bin === '') throw new Error(`DSH_CERT_DSH_CLI package has no dsh bin: ${cliPath}`)
      cliPath = resolve(cliPath, bin)
      if (!existsSync(cliPath)) throw new Error(`DSH_CERT_DSH_CLI bin is missing: ${cliPath}`)
    }
  } else {
    try {
      const require = createRequire(join(root, 'package.json'))
      cliPath = require.resolve('@deepseek-ai/dsh/lib/bin.js')
    } catch (error) {
      throw new Error(`cannot resolve the repository-installed DSH CLI: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const detected = await detectCliVersion(cliPath, env)
  if (detected.version !== version) {
    throw new Error(`DSH CLI version mismatch: required ${version}, found ${detected.version} at ${cliPath}`)
  }
  return { cli: cliPath, version: detected.version, ...(detected.packageRoot === undefined ? {} : { packageRoot: detected.packageRoot }) }
}

function readMatrixManifest(rootDirectory) {
  const manifestPath = join(rootDirectory, 'versions.json')
  if (!existsSync(manifestPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const map = new Map()
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (ensureObject(item) !== undefined && typeof item.version === 'string') map.set(item.version, item)
      }
    } else {
      for (const [key, value] of Object.entries(parsed)) map.set(key, value)
    }
    return map
  } catch {
    return undefined
  }
}

function matrixCliCandidates(rootDirectory, version, manifestMap) {
  const candidates = []
  const manifestEntry = manifestMap?.get(version)
  if (typeof manifestEntry === 'string') candidates.push(resolve(rootDirectory, manifestEntry))
  else if (ensureObject(manifestEntry) !== undefined) {
    for (const key of ['cli', 'bin', 'path', 'binPath']) {
      if (typeof manifestEntry[key] === 'string') candidates.push(resolve(rootDirectory, manifestEntry[key]))
    }
  }
  for (const base of [join(rootDirectory, version), join(rootDirectory, `dsh-${version}`), join(rootDirectory, 'versions', version)]) {
    if (!existsSync(base)) continue
    if (statSync(base).isFile()) {
      candidates.push(base)
      continue
    }
    const pkgPath = join(base, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.dsh
        if (typeof bin === 'string' && bin !== '') candidates.push(resolve(base, bin))
      } catch { /* ignore malformed candidate; later candidates still apply */ }
    }
    for (const candidate of [
      join(base, 'lib', 'bin.js'),
      join(base, 'bin.js'),
      join(base, 'bin', 'dsh.js'),
      join(base, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join(base, 'node_modules', '@deepseek-ai', 'dsh', 'bin.js'),
    ]) candidates.push(candidate)
    const packageDir = join(base, 'node_modules', '@deepseek-ai', 'dsh')
    if (existsSync(join(packageDir, 'package.json'))) {
      try {
        const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
        const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.dsh
        if (typeof bin === 'string' && bin !== '') candidates.push(resolve(packageDir, bin))
      } catch { /* ignore */ }
    }
  }
  return [...new Set(candidates)]
}

async function resolveMatrixRuntime(root, env, versions) {
  const matrixRoot = typeof env.DSH_CERT_DSH_MATRIX_ROOT === 'string' && env.DSH_CERT_DSH_MATRIX_ROOT !== ''
    ? resolve(env.DSH_CERT_DSH_MATRIX_ROOT)
    : undefined
  if (matrixRoot === undefined) {
    throw new Error('support-matrix targets require DSH_CERT_DSH_MATRIX_ROOT with per-version DSH CLI bins for all 29 exact releases')
  }
  if (!existsSync(matrixRoot) || !statSync(matrixRoot).isDirectory()) {
    throw new Error(`DSH_CERT_DSH_MATRIX_ROOT is not a directory: ${matrixRoot}`)
  }
  const manifestMap = readMatrixManifest(matrixRoot)
  const resolved = {}
  const missing = []
  const mismatched = []
  for (const version of versions) {
    const candidates = matrixCliCandidates(matrixRoot, version, manifestMap)
    const cli = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile())
    if (cli === undefined) {
      missing.push(version)
      continue
    }
    try {
      const detected = await detectCliVersion(cli, env)
      if (detected.version !== version) mismatched.push(`${version}->${detected.version}`)
      else resolved[version] = { cli, version, ...(detected.packageRoot === undefined ? {} : { packageRoot: detected.packageRoot }) }
    } catch (error) {
      mismatched.push(`${version}->${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (missing.length > 0 || mismatched.length > 0) {
    throw new Error(`DSH matrix root is incomplete: missing=[${missing.join(', ')}] mismatched=[${mismatched.join(', ')}]`)
  }
  return { matrix: true, matrixRoot, versions: resolved, versionList: [...versions] }
}

/** Resolve the exact per-version DSH CLI runtime needed by web/cli drivers. */
export async function resolveHostRuntime({ root, target, versions, env = process.env }) {
  const base = {
    platform: process.platform,
    arch: process.arch,
    node: process.execPath,
    nodeVersion: process.versions.node,
    versions: {},
  }
  if (!['web', 'cli'].includes(target.host)) return { ...base, delegated: true }
  if (target.dshVersion === 'support-matrix') {
    const matrixVersions = Array.isArray(versions) && versions.length > 0 ? versions.map(normalizeVersion) : []
    if (matrixVersions.length !== 29 || new Set(matrixVersions).size !== 29) {
      throw new Error(`support-matrix requires all 29 exact DSH releases, got ${matrixVersions.length}`)
    }
    const matrix = await resolveMatrixRuntime(root, env, matrixVersions)
    return { ...base, ...matrix, dshVersion: undefined }
  }
  const version = normalizeVersion(target.dshVersion)
  if (version === '' || version === 'support-matrix') throw new Error(`target ${target.id} has no exact DSH version`)
  const single = await resolveSingleCli({ root, env, version })
  return { ...base, matrix: false, versions: { [version]: single }, dshCli: single.cli, dshVersion: version }
}

async function loadDriverModule(root, host) {
  if (!CERTIFICATION_DRIVER_HOSTS.includes(host)) throw new Error(`unknown certification host ${JSON.stringify(host)}`)
  const path = join(dirname(fileURLToPath(import.meta.url)), 'certification-drivers', `${host}.mjs`)
  if (!existsSync(path)) throw new Error(`certification driver for host ${host} is missing: ${path}`)
  const imported = await import(pathToFileURL(path).href)
  const driver = {
    HOST: imported.HOST,
    SUPPORTED_CASES: imported.SUPPORTED_CASES,
    preflight: imported.preflight,
    runCase: imported.runCase,
  }
  if (driver.HOST !== host) throw new Error(`driver ${path} declares HOST=${JSON.stringify(driver.HOST)}; expected ${host}`)
  if (!Array.isArray(driver.SUPPORTED_CASES) || !driver.SUPPORTED_CASES.every(value => typeof value === 'string')) {
    throw new Error(`driver ${path} has no SUPPORTED_CASES array`)
  }
  if (typeof driver.preflight !== 'function' || typeof driver.runCase !== 'function') {
    throw new Error(`driver ${path} must export preflight and runCase functions`)
  }
  return driver
}

const checkKinds = new Set(['allow', 'deny', 'state', 'artifact', 'protocol', 'side-effect', 'absence', 'sequence'])

function normalizeCheck(raw, fallbackId, env) {
  const check = ensureObject(raw)
  if (check === undefined) throw new Error(`check ${fallbackId} must be an object`)
  for (const key of ['id', 'kind', 'assertion', 'expected', 'actual', 'result']) {
    if (typeof check[key] !== 'string' || check[key].trim() === '') throw new Error(`check ${fallbackId} is missing ${key}`)
  }
  const normalized = {
    id: redactText(check.id, env),
    kind: check.kind,
    assertion: redactText(check.assertion, env),
    expected: redactText(check.expected, env),
    actual: redactText(check.actual, env),
    result: check.result,
  }
  if (!checkKinds.has(normalized.kind) || !['pass', 'fail', 'not-run'].includes(normalized.result)) {
    throw new Error('invalid check kind or result')
  }
  if (typeof check.denialCode === 'string') normalized.denialCode = redactText(check.denialCode, env)
  if (typeof check.zeroSideEffect === 'boolean') normalized.zeroSideEffect = check.zeroSideEffect
  const capabilities = check.capabilities
  if (capabilities !== undefined) {
    const ids = Array.isArray(capabilities) ? [...new Set(capabilities)] : []
    if (!ids.length || !ids.every(value => typeof value === 'string' && /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/u.test(value))) {
      throw new Error(`check ${fallbackId} has invalid capabilities`)
    }
    normalized.capabilities = ids
  }
  return normalized
}

const eventFields = new Set(['observer', 'time', 'kind', 'expect', 'actual', 'result', 'output'])
const eventIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/u

function normalizeEvent(raw, observer, env) {
  if (!ensureObject(raw)) throw new Error('invalid event')
  // Driver and runner diagnostics have no independent provenance. Reserve the
  // observation kind and checkId even when the entire envelope looks valid.
  if ('checkId' in raw || raw.kind === 'managed-observation') throw new Error('invalid event provenance')
  const event = { ...raw }
  if (event.kind === 'managed-observation' || Object.keys(event).some(key => !eventFields.has(key)) ||
    (event.kind !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(event.kind)) ||
    (event.observer !== undefined && event.observer !== observer && !eventIdentifier.test(event.observer))) {
    throw new Error('invalid event metadata')
  }
  const safe = redactValue(event, env)
  for (const key of eventFields) {
    if (!Object.hasOwn(event, key)) continue
    if (key === 'output' && typeof event.output === 'object' && event.output !== null) continue
    if (typeof event[key] !== 'string') throw new Error('invalid event field')
    if (['observer', 'time', 'kind', 'result'].includes(key) &&
      (!event[key].trim() || safe[key] !== event[key])) throw new Error('invalid event metadata')
  }
  // Built-in diagnostics describe a precondition or sandbox setting, never proof.
  const diagnostic = ['desktop', 'tui'].some(host =>
    observer === `scripts/lib/certification-drivers/${host}.mjs` && event.observer === `${host}-driver` &&
    ((event.result === 'blocked' && ['preflight', 'artifact', 'isolation'].includes(event.kind)) ||
      (host === 'desktop' && event.result === 'observed' && event.kind === 'sandbox')))
  if (['self', 'fixture'].includes(event.observer?.trim().toLowerCase()) ||
    (!diagnostic && event.result !== undefined && !['pass', 'fail', 'not-run'].includes(event.result))) {
    throw new Error('invalid event observer or result')
  }
  if (event.time !== undefined) {
    const date = event.time.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(event.time) ||
      !Number.isFinite(Date.parse(event.time)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new Error('invalid event time')
    }
  }
  return {
    ...safe,
    observer: safe.observer ?? redactText(observer, env),
    time: safe.time ?? new Date().toISOString(),
    kind: safe.kind ?? 'observation',
    expect: safe.expect ?? '',
    actual: safe.actual ?? '',
    result: diagnostic ? 'not-run' : safe.result ?? 'not-run',
    output: boundedText(safe.output ?? '', DEFAULT_EVENT_OUTPUT_BYTES, env),
  }
}

function eventFrom(observer, kind, expect, actual, result, output, env, extra = {}) {
  return normalizeEvent({
    observer,
    time: new Date().toISOString(),
    kind,
    expect,
    actual,
    result,
    output: output ?? '',
    ...extra,
  }, observer, env)
}

function tuiIdentityFrom(result, env, target) {
  const direct = ensureObject(result?.tui)
  const environment = ensureObject(result?.environment)
  const candidate = direct ?? ensureObject(environment?.tui)
  if (candidate === undefined) return undefined
  const source = target.host === 'tui' ? String(candidate.source ?? 'SOURCE_MAPPING_UNVERIFIED') : String(candidate.source ?? 'verified')
  if (!['verified', 'SOURCE_MAPPING_UNVERIFIED'].includes(source)) {
    throw new Error(`TUI identity source ${JSON.stringify(source)} is invalid`)
  }
  const identity = {
    name: String(candidate.name ?? ''),
    version: String(candidate.version ?? ''),
    tarballSha256: String(candidate.tarballSha256 ?? ''),
    integrity: String(candidate.integrity ?? ''),
    sourcePin: String(candidate.sourcePin ?? ''),
    source,
  }
  if (target.host === 'tui' && source === 'verified') {
    for (const key of ['sourceCommit', 'sourceRef', 'repository', 'provenanceDigest']) {
      if (typeof candidate[key] !== 'string' || candidate[key].length === 0) {
        throw new Error(`verified TUI identity is missing ${key}`)
      }
      identity[key] = candidate[key]
    }
  }
  return redactValue(identity, env)
}

function sanitizeResult(result, target, entry, checks, env) {
  const raw = ensureObject(result)
  if (raw === undefined) throw new Error('driver runCase did not return an object')
  const status = raw.status
  if (!['pass', 'fail', 'blocked', 'not-run'].includes(status)) throw new Error('invalid driver status')
  if (raw.infrastructureFailure !== undefined && typeof raw.infrastructureFailure !== 'boolean') {
    throw new Error('invalid infrastructure flag')
  }
  if (raw.cleanup !== undefined && typeof ensureObject(raw.cleanup)?.ok !== 'boolean') {
    throw new Error('invalid cleanup result')
  }
  if ((status === 'pass' || status === 'fail') && checks.length === 0) {
    throw new Error(`driver ${status} result must carry checks`)
  }
  const resultEnvironment = ensureObject(raw.environment) ?? {}
  for (const fixed of ['platform', 'host', 'mode', 'dshVersion', 'hostArtifact', 'backend']) {
    if (resultEnvironment[fixed] === undefined) continue
    if (fixed === 'platform' && resultEnvironment[fixed] !== target.platform) throw new Error(`driver environment platform differs from target`)
    if (fixed === 'host' && resultEnvironment[fixed] !== target.host) throw new Error(`driver environment host differs from target`)
    if (fixed === 'mode' && resultEnvironment[fixed] !== entry.mode) throw new Error(`driver environment mode differs from requested mode`)
    if (fixed === 'hostArtifact' && resultEnvironment[fixed] !== target.artifact) throw new Error(`driver environment hostArtifact differs from target`)
    if (fixed === 'backend' && resultEnvironment[fixed] !== entry.backend) throw new Error(`driver environment backend differs from requested backend`)
    if (fixed === 'dshVersion' && normalizeVersion(String(resultEnvironment[fixed])) !== entry.envVersion) {
      throw new Error(`driver environment dshVersion differs from requested exact version`)
    }
  }
  const backend = entry.backend
  if (typeof backend !== 'string' || !target.backends.includes(backend)) {
    throw new Error(`requested backend ${JSON.stringify(backend)} is not a target backend`)
  }
  const tui = target.host === 'tui' ? tuiIdentityFrom(raw, env, target) : undefined
  const sourceMapping = target.host === 'tui'
    ? String(raw.sourceMapping ?? tui?.source ?? 'SOURCE_MAPPING_UNVERIFIED')
    : String(raw.sourceMapping ?? 'verified')
  if (!['verified', 'SOURCE_MAPPING_UNVERIFIED'].includes(sourceMapping)) {
    throw new Error(`sourceMapping ${JSON.stringify(sourceMapping)} is invalid`)
  }
  if (target.host !== 'tui' && sourceMapping !== 'verified') {
    throw new Error(`sourceMapping ${JSON.stringify(sourceMapping)} is only legal for TUI targets`)
  }
  if (target.host === 'tui' && tui !== undefined && sourceMapping !== tui.source) {
    throw new Error(`sourceMapping ${JSON.stringify(sourceMapping)} must match TUI identity source ${JSON.stringify(tui.source)}`)
  }
  if (target.host === 'tui' && (status === 'pass' || status === 'fail') && tui === undefined) {
    throw new Error('TUI driver result must include exact npm TUI identity')
  }
  return {
    status,
    observation: typeof raw.observation === 'string' && raw.observation.trim() !== ''
      ? redactText(raw.observation, env)
      : `host ${target.host} case ${entry.caseId} on ${target.id} (${entry.mode}/${entry.backend})`,
    environment: {
      platform: target.platform,
      arch: typeof resultEnvironment.arch === 'string' && resultEnvironment.arch !== '' ? resultEnvironment.arch : osArch(),
      osBuild: typeof resultEnvironment.osBuild === 'string' && resultEnvironment.osBuild !== '' ? resultEnvironment.osBuild : `${osType()} ${osRelease()}`,
      node: typeof resultEnvironment.node === 'string' && resultEnvironment.node !== '' ? resultEnvironment.node : process.versions.node,
      abi: typeof resultEnvironment.abi === 'string' && resultEnvironment.abi !== '' ? resultEnvironment.abi : process.versions.modules,
      host: target.host,
      mode: entry.mode,
      dshVersion: entry.envVersion,
      hostArtifact: target.artifact,
      backend,
    },
    sourceMapping,
    ...(tui === undefined ? {} : { tui }),
  }
}

function assertPassEvidence(checks) {
  if (!checks.every(check => check.result === 'pass')) return 'PASS requires every check to pass'
  const allows = checks.filter(check => check.kind === 'allow')
  const denies = checks.filter(check => check.kind === 'deny')
  if (allows.length === 0) return 'PASS requires at least one allow check'
  if (denies.length === 0) return 'PASS requires at least one deny check'
  for (const deny of denies) {
    if (typeof deny.denialCode !== 'string' || deny.denialCode === '') return 'PASS deny check requires a fixed denialCode'
    if (deny.zeroSideEffect !== true) return 'PASS deny check requires zeroSideEffect:true'
  }
  return undefined
}

// A malformed sibling must neither hide a provenance violation nor erase
// another check's measured failure. Only a completely valid batch may seal.
function readDriverItems(items, normalize) {
  const valid = []
  let invalid = 0
  if (items === undefined) return { valid, invalid }
  if (!Array.isArray(items)) return { valid, invalid: 1 }
  for (let i = 0; i < items.length; i++) {
    try {
      valid.push(normalize(items[i], i))
    } catch {
      invalid++
    }
  }
  return { valid, invalid }
}

// These are fixed public reasons, never prefixes for arbitrary driver text.
const infrastructureReasons = new Set(['lost process ownership', 'first stop failed'])
const publicObservations = new Set([
  ...infrastructureReasons,
  'missing independent observations',
  'independent managed CLI observations unavailable',
  'pending plan requires the supervised CLI command and receipt ports',
  'CLI Host preconditions are not satisfied: Enhanced CLI requires the exact Linux alpha.4 Host lane and a known package',
  'CLI Host preconditions are not satisfied: Enhanced activation is not exposed by the real CLI Host; only Native mode can be certified',
  'TUI certification blocked: TUI target axes do not match this host',
  'Desktop certification blocked: desktop target axes do not match this host',
])

// Built-in catch blocks may themselves return a failed completion check.
// It cannot be the sole evidence for a product failure.
const completionChecks = new Set(['cli-driver-execution', 'web-driver-execution', 'desktop-probe', 'tui-probe'])

function inspectDriverResult(raw, target, entry, env) {
  const observer = `scripts/lib/certification-drivers/${target.host}.mjs`
  const events = readDriverItems(raw?.events, event => normalizeEvent(event, observer, env))
  const checks = readDriverItems(raw?.checks, (check, i) => normalizeCheck(check, `${entry.caseId}-${i}`, env))
  const failedChecks = checks.valid.filter(check => check.result === 'fail' && !completionChecks.has(check.id))
  const failed = failedChecks.length > 0
  let result
  try {
    result = sanitizeResult(raw, target, entry, checks.valid, env)
  } catch {
    // Keep the independent event verdict and valid measurements below.
  }
  let status = result?.status ?? (failed ? 'fail' : 'blocked')
  if (failed && (status === 'pass' || (target.host === 'cli' && status === 'blocked'))) status = 'fail'
  const observation = raw?.observation
  let reason
  if (raw?.infrastructureFailure === true || (!failed && checks.valid.some(check => check.result === 'fail'))) {
    reason = infrastructureReasons.has(observation) ? observation : 'driver infrastructure failure'
  } else if (status === 'not-run' && failed) {
    reason = 'not-run conflicts with a failed check'
  } else if (status === 'pass' && !checks.invalid) {
    reason = assertPassEvidence(checks.valid)
  }
  if (events.invalid) reason ??= 'invalid event from driver'
  if (checks.invalid) reason ??= 'invalid check from driver'
  if (!result) reason ??= 'invalid driver result'
  if (status === 'fail' && !failed) reason ??= 'FAIL requires a failed driver check'
  if (reason && status === 'pass') status = 'blocked'
  if (reason && failed && status === 'blocked') status = 'fail'
  return {
    result, checks, events, status, reason, failedChecks, cleanup: ensureObject(raw?.cleanup),
    observation: publicObservations.has(observation) ? observation : undefined,
  }
}

const diagnosticKinds = new Set(['state', 'observation', 'cleanup', 'preflight', 'artifact', 'isolation', 'sandbox', 'backend'])
const diagnosticLimit = 16

function failureDiagnostics({ failedChecks, checks, events }) {
  return {
    failedCheckCount: failedChecks.length, invalidCheckCount: checks.invalid,
    eventCount: events.valid.length, invalidEventCount: events.invalid,
    failedChecks: failedChecks.slice(0, diagnosticLimit).map((check, i) => ({
      id: `failure-${i + 1}`, kind: check.kind, result: 'fail', actual: 'failed',
    })),
    events: events.valid.slice(0, diagnosticLimit).map(event => ({
      kind: diagnosticKinds.has(event.kind) ? event.kind : 'other', result: event.result,
    })),
  }
}

function executionReport(execution, inspected) {
  if (execution.sealed || !inspected?.failedChecks.length) return execution
  return { ...execution, diagnostics: failureDiagnostics(inspected) }
}

function cleanupSummary(cleanup, env) {
  const errors = Array.isArray(cleanup?.errors) ? cleanup.errors : []
  // Desktop and TUI failures include local paths. Count them without reading their text.
  const errorCount = errors.length + (Array.isArray(cleanup?.failures) ? cleanup.failures.length : 0)
  return {
    ok: cleanup?.ok === true,
    errorCount,
    errors: Array.from({ length: Math.min(errorCount, diagnosticLimit) }, (_, i) => {
      const error = errors[i]
      return typeof error === 'string' && redactText(error, env) === 'stop failed Bearer [REDACTED]'
        ? 'stop failed Bearer [REDACTED]' : 'driver cleanup failed'
    }),
  }
}

/** Do not turn a requested backend name into proof by copying it into the
 * environment. Reuse the native platform probes without starting a GUI. */
export async function supplementalBackendProof({ backend, target, scratchRoot, env, caseId }, checks = []) {
  if (['sqlite-wal', 'flock', 'unix-socket', 'named-pipe'].includes(backend)) {
    const { probePlatformForCase, evaluatePlatformProbe } = await import('./certification-drivers/desktop.mjs')
    const probe = await probePlatformForCase({ platform: target.platform, backend, scratchRoot, env })
    return evaluatePlatformProbe(probe)
  }
  if (target.host === 'web' && ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend)) {
    // The Web driver proves the selected remote backend with real protocol
    // operations after the case's own checks. Its check IDs are stable and
    // platform-agnostic; a missing or not-run proof never passes here.
    const passed = (id, kind, denialCode, stale) => checks.some(item => item.id === id
      && item.kind === kind && item.result === 'pass'
      && (denialCode === undefined || (item.denialCode === denialCode && item.zeroSideEffect === true))
      && (!stale || item.zeroSideEffect === true))
    if (backend === 'openssh' && passed('web-backend-openssh-available', 'allow')
      && passed('web-backend-openssh-peer-refused', 'deny', 'ssh-peer-refused')) {
      return { status: 'pass', details: { host: 'web', client: 'OpenSSH', peers: 4, refused: true } }
    }
    if (backend === 'ssh-sftp' && passed('web-backend-ssh-sftp-read', 'allow')
      && passed('web-backend-ssh-sftp-deny', 'deny', 'sftp-permission-denied')) {
      return { status: 'pass', details: { host: 'web', transport: 'SFTP', version: 3, read: true, removeDenied: true } }
    }
    if (backend === 'wsl-bridge' && passed('web-backend-wsl-bridge-read', 'allow')
      && passed('web-backend-wsl-bridge-deny', 'deny', 'sftp-permission-denied')
      && passed('web-backend-wsl-bridge-stale', 'deny', 'binding-changed', true)) {
      return { status: 'pass', details: { host: 'web', transport: 'WSL2 Bridge', version: 3, read: true, removeDenied: true, staleBindingDenied: true } }
    }
  }
  if (target.id === 'CT-cli-win32-rc5' && target.platform === 'win32' && target.host === 'cli'
    && ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend)
    && checks.some(c => c.id === 'packed-' + backend + '-read' && c.kind === 'allow' && c.result === 'pass')
    && checks.some(c => c.id === 'packed-' + backend + '-deny' && c.kind === 'deny' && c.result === 'pass'
      && c.denialCode === 'sftp-permission-denied' && c.zeroSideEffect === true)
    && (backend !== 'wsl-bridge' || checks.some(c => c.id === 'packed-wsl-stale' && c.kind === 'deny'
      && c.result === 'pass' && c.denialCode === 'binding-changed' && c.zeroSideEffect === true))) {
    return { status: 'pass', details: { transport: backend === 'wsl-bridge' ? 'WSL2 Bridge' : 'Windows OpenSSH',
      version: 3, read: true, removeDenied: true } }
  }
  if (backend === 'openssh' && target.host === 'cli' && ['ACC-PLAT-017', 'ACC-PLAT-018'].includes(caseId)) {
    // These CLI cases exercise the OpenSSH binary, exact peers and a refused
    // connection. They establish neither SFTP transfer nor WSL bridge use.
    return undefined
  }
  if (backend === 'openssh' && ['CT-cli-darwin-rc5', 'CT-cli-linux-rc5'].includes(target.id)
    && checks.some(item => item.id === 'backend-' + target.platform + '-ssh-backend-available' && item.result === 'pass')
    && checks.some(item => item.id === 'backend-' + target.platform + '-ssh-peer-refused' && item.result === 'pass' && item.zeroSideEffect === true)) {
    return { status: 'pass', details: { client: 'OpenSSH', peers: 4, refused: true } }
  }
  if (backend === 'ssh-sftp' && ['CT-cli-darwin-rc5', 'CT-cli-linux-rc5'].includes(target.id)
    && checks.some(item => item.id === 'packed-sftp-read' && item.kind === 'allow' && item.result === 'pass')
    && checks.some(item => item.id === 'packed-sftp-deny' && item.kind === 'deny' && item.result === 'pass'
      && item.denialCode === 'sftp-permission-denied' && item.zeroSideEffect === true)) {
    return { status: 'pass', details: { transport: 'OpenSSH loopback', version: 3, read: true, removeDenied: true } }
  }
  if (['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend)) {
    return { status: 'not-run', reasons: [`no positive ${backend} operation observed for ${caseId}`] }
  }
  return undefined
}

function requirementSlotSummary(slot) {
  return slot ?? 'unknown-requirement'
}

function missingSummary(verdict, unexecuted) {
  const required = verdict?.required ?? 0
  const covered = verdict?.covered ?? 0
  const missing = Array.isArray(verdict?.missing) ? verdict.missing : []
  const parts = [`missing certification requirements ${covered}/${required}`]
  if (missing.length > 0) parts.push(`missing=${missing.slice(0, 8).map(requirementSlotSummary).join(', ')}${missing.length > 8 ? ` (+${missing.length - 8})` : ''}`)
  if (unexecuted.length > 0) {
    const sample = unexecuted.slice(0, 6).map(item => `${item.caseId}@${normalizeVersion(item.version)}:${item.reason}`)
    parts.push(`unexecuted=${unexecuted.length} [${sample.join(', ')}${unexecuted.length > 6 ? ', ...' : ''}]`)
  }
  return parts.join('; ')
}

/**
 * Execute one exact certification target.
 * @param {object} options - parsed CLI options plus optional root.
 * @param {object} overrides - test seams for requirements, driver loading, persistence and coverage.
 * @returns the single JSON report object.
 */
export async function runCertifyHost(options = {}, overrides = {}) {
  const root = resolve(overrides.root ?? options.root ?? process.cwd())
  const env = overrides.env ?? process.env
  const platform = overrides.platform ?? process.platform
  const arch = overrides.arch ?? process.arch
  const reasons = []
  const observer = 'scripts/lib/certification-execution.mjs'
  const preflightReasons = []
  const preflightEventDetails = {}
  const emptyReport = (targetId, host, platformValue, status, certified = false) => ({
    schema: CERTIFICATION_EXECUTION_SCHEMA,
    targetId: targetId ?? null,
    host: host ?? null,
    platform: platformValue ?? null,
    status,
    reasons,
    preflight: { ok: false, reasons: preflightReasons, details: {} },
    records: [],
    executions: [],
    coverage: null,
    certified,
  })

  const targetId = options.targetId
  if (typeof targetId !== 'string' || targetId.trim() === '') throw new Error('--target <id> is required')

  // Requirement/target resolution is fatal when the frozen matrix itself errors.
  let built
  const buildOptions = options.profile === undefined || options.profile === null || options.profile === ''
    ? {}
    : { profile: options.profile }
  try {
    built = overrides.buildRequirements !== undefined
      ? await overrides.buildRequirements(root, buildOptions)
      : buildCertificationRequirements(root, buildOptions)
  } catch (error) {
    reasons.push(`certification requirements are unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return emptyReport(targetId, null, platform, 'BLOCKED')
  }
  const targets = Array.isArray(built?.targets) && built.targets.length > 0 ? built.targets : (() => {
    try { return readTargets(root, buildOptions) } catch { return [] }
  })()
  const target = targets.find(item => item?.id === targetId)
  if (target === undefined) throw new Error(`unknown certification target: ${targetId}`)
  const host = target.host
  const targetPlatform = target.platform
  const supportMatrix = Array.isArray(built?.supportMatrix) ? built.supportMatrix : []
  if (Array.isArray(built?.errors) && built.errors.length > 0) {
    preflightReasons.push(`invalid certification requirements: ${built.errors.slice(0, 5).join('; ')}`)
  }
  const requirements = Array.isArray(built?.requirements) ? built.requirements : []

  if (!['web', 'desktop', 'tui', 'cli'].includes(host)) preflightReasons.push(`target host ${JSON.stringify(host)} is not a certification host`)
  if (platform !== targetPlatform) preflightReasons.push(`target platform ${targetPlatform} is not this runner platform ${platform}`)
  if (!Array.isArray(target.modes) || target.modes.length === 0) preflightReasons.push(`target ${target.id} declares no modes`)
  if (!Array.isArray(target.backends) || target.backends.length === 0) preflightReasons.push(`target ${target.id} declares no backends`)

  // A dirty worktree can never execute or seal certification evidence; there is no bypass.
  let identity
  try {
    identity = overrides.gitIdentity !== undefined ? await overrides.gitIdentity(root) : gitIdentity(root)
  } catch {
    preflightReasons.push('cannot read Git identity')
  }
  if (identity?.dirty === true) preflightReasons.push('refusing certification execution/sealing from a dirty working tree')
  preflightEventDetails.testedCommit = identity?.testedCommit ?? null
  preflightEventDetails.testedTree = identity?.testedTree ?? null
  preflightEventDetails.dirty = identity?.dirty === true

  // Derive required axes from requirement slots, never from invented combinations.
  const targetSlots = requirements.filter(slot => slot?.targetId === target.id)
  const caseSlotsRaw = targetSlots.filter(slot => typeof slot.caseId === 'string')
  const modeSlots = [...new Set(targetSlots.filter(slot => typeof slot.mode === 'string').map(slot => slot.mode))]
  const artifactSlots = [...new Set(targetSlots.filter(slot => typeof slot.artifactName === 'string').map(slot => slot.artifactName))]
  const backendSlots = [...new Set(targetSlots.filter(slot => typeof slot.backend === 'string').map(slot => slot.backend))]
  const availableModes = modeSlots.length > 0 ? modeSlots : [...(target.modes ?? [])]
  const requiredArtifacts = artifactSlots.length > 0 ? artifactSlots : [...CERTIFICATION_ARTIFACTS]
  const availableBackends = backendSlots.length > 0 ? backendSlots : [...(target.backends ?? [])]
  for (const mode of availableModes) if (!target.modes.includes(mode)) preflightReasons.push(`requirement mode ${JSON.stringify(mode)} is outside target ${target.id}`)
  for (const backend of availableBackends) if (!target.backends.includes(backend)) preflightReasons.push(`requirement backend ${JSON.stringify(backend)} is outside target ${target.id}`)
  if (availableModes.length === 0) preflightReasons.push(`target ${target.id} has no executable modes`)
  if (availableBackends.length === 0) preflightReasons.push(`target ${target.id} has no executable backends`)

  // Group case slots deterministically by case/version/obligations.
  const caseSlots = []
  const caseSlotKeys = new Set()
  for (const slot of caseSlotsRaw) {
    if (typeof slot.version !== 'string' || slot.version.trim() === '') {
      preflightReasons.push(`requirement for case ${slot.caseId} on ${target.id} has no exact version`)
      continue
    }
    const envVersion = normalizeVersion(slot.version)
    if (envVersion === '' || envVersion === 'support-matrix') {
      preflightReasons.push(`requirement for case ${slot.caseId} on ${target.id} has non-exact version ${JSON.stringify(slot.version)}`)
      continue
    }
    if (target.dshVersion !== 'support-matrix' && envVersion !== normalizeVersion(target.dshVersion)) {
      preflightReasons.push(`requirement version ${slot.version} differs from target exact version ${target.dshVersion}`)
      continue
    }
    if (target.dshVersion === 'support-matrix') {
      if (supportMatrix.length !== 29 || new Set(supportMatrix.map(normalizeVersion)).size !== 29) {
        preflightReasons.push(`support-matrix target requires all 29 exact DSH releases, got ${supportMatrix.length}`)
      } else if (!supportMatrix.some(value => normalizeVersion(value) === envVersion)) {
        preflightReasons.push(`requirement version ${slot.version} is outside the support matrix`)
        continue
      }
    }
    const obligations = Array.isArray(slot.obligations) ? [...new Set(slot.obligations.filter(value => typeof value === 'string'))].sort() : []
    const key = `${slot.caseId}\u0000${slot.version}\u0000${obligations.join(',')}`
    if (caseSlotKeys.has(key)) continue
    caseSlotKeys.add(key)
    caseSlots.push({
      caseId: slot.caseId,
      version: canonicalTargetVersion(target, slot.version),
      envVersion,
      obligations,
    })
  }
  if (caseSlots.length === 0) preflightReasons.push(`no exact case requirement slots exist for target ${target.id}`)

  if (options.caseId !== null && options.caseId !== undefined && !caseSlots.some(slot => slot.caseId === options.caseId)) {
    preflightReasons.push(`case ${options.caseId} is not a required case slot for target ${target.id}`)
  }
  if (options.version !== null && options.version !== undefined) {
    const wanted = normalizeVersion(String(options.version))
    if (!caseSlots.some(slot => slot.envVersion === wanted)) {
      preflightReasons.push(`version ${options.version} is not a required version slot for target ${target.id}`)
    }
  }
  if (options.mode !== null && options.mode !== undefined && !availableModes.includes(options.mode)) {
    preflightReasons.push(`mode ${options.mode} is not a required mode for target ${target.id}`)
  }
  if (options.backend !== null && options.backend !== undefined && !availableBackends.includes(options.backend)) {
    preflightReasons.push(`backend ${options.backend} is not a required backend for target ${target.id}`)
  }
  if (options.artifact !== null && options.artifact !== undefined && !CERTIFICATION_ARTIFACTS.includes(options.artifact)) {
    preflightReasons.push(`unknown certification artifact ${JSON.stringify(options.artifact)}`)
  }
  const selectedArtifacts = requiredArtifacts.filter(name => options.artifact === null || options.artifact === undefined || name === options.artifact)
  if (selectedArtifacts.length === 0) preflightReasons.push('no required plugin artifact selected')

  // Validate the complete dual artifact manifest and tarball identities.
  let manifest
  try {
    manifest = overrides.readDualArtifactManifest !== undefined
      ? await overrides.readDualArtifactManifest(root)
      : readDualArtifactManifest(root)
  } catch (error) {
    preflightReasons.push(`dual artifact manifest is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (manifest === undefined) preflightReasons.push('dual artifact manifest is missing; run node scripts/build-artifacts.mjs')
  if (manifest !== undefined) {
    const provenanceIssue = manifestProvenanceIssue(manifest, identity)
    if (provenanceIssue !== undefined) preflightReasons.push(`dual artifact manifest: ${provenanceIssue}`)
  }
  const validatedArtifacts = new Map()
  if (manifest !== undefined) {
    for (const artifactName of selectedArtifacts) {
      try {
        const artifact = overrides.validateArtifact !== undefined
          ? await overrides.validateArtifact({ root, manifest, artifactName })
          : await validateArtifact({ root, manifest, artifactName })
        validatedArtifacts.set(artifactName, artifact)
      } catch (error) {
        preflightReasons.push(`artifact ${artifactName}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // Exact DSH CLI runtime resolution (web/cli); desktop/tui drivers own preflight.
  let baseRuntime
  try {
    if (overrides.resolveHostRuntime !== undefined) {
      baseRuntime = await overrides.resolveHostRuntime({ root, target, versions: supportMatrix, env })
    } else {
      baseRuntime = await resolveHostRuntime({ root, target, versions: target.dshVersion === 'support-matrix' ? supportMatrix : [], env })
    }
  } catch (error) {
    preflightReasons.push(`runtime preflight failed: ${error instanceof Error ? error.message : String(error)}`)
    baseRuntime = { platform, arch, node: process.execPath, nodeVersion: process.versions.node, versions: {} }
  }

  // Load and preflight the Host driver.
  let driver
  try {
    driver = overrides.loadDriver !== undefined
      ? await overrides.loadDriver(host, { root })
      : await loadDriverModule(root, host)
    if (driver === null || typeof driver !== 'object') throw new Error('driver module is empty')
    if (driver.HOST !== host) throw new Error(`driver HOST ${JSON.stringify(driver.HOST)} differs from target host ${host}`)
    if (!Array.isArray(driver.SUPPORTED_CASES) || !driver.SUPPORTED_CASES.every(value => typeof value === 'string')) {
      throw new Error('driver SUPPORTED_CASES must be an array of case ids')
    }
    if (typeof driver.preflight !== 'function' || typeof driver.runCase !== 'function') {
      throw new Error('driver must export preflight and runCase functions')
    }
  } catch (error) {
    preflightReasons.push(`host driver unavailable: ${error instanceof Error ? error.message : String(error)}`)
    driver = undefined
  }

  let driverPreflight
  let finalRuntime = baseRuntime
  const firstArtifact = validatedArtifacts.values().next().value
  const firstCaseSlot = caseSlots[0]
  const preflightArtifact = firstArtifact ?? (manifest?.artifacts?.find(item => selectedArtifacts.includes(item.name)))
  const preflightContext = {
    root,
    target,
    artifactName: firstArtifact?.name ?? selectedArtifacts[0],
    artifact: preflightArtifact === undefined ? undefined : {
      name: preflightArtifact.name,
      version: preflightArtifact.version,
      tarball: preflightArtifact.tarball,
      tarballSha256: preflightArtifact.tarballSha256,
      bytes: preflightArtifact.bytes,
    },
    version: firstCaseSlot?.version ?? canonicalTargetVersion(target),
    dshVersion: firstCaseSlot?.envVersion ?? normalizeVersion(target.dshVersion),
    mode: availableModes[0],
    backend: availableBackends[0],
    caseId: firstCaseSlot?.caseId,
    obligations: firstCaseSlot?.obligations ?? [],
    scratchRoot: undefined,
    home: undefined,
    env,
    runtime: baseRuntime,
  }
  if (driver !== undefined) {
    try {
      const result = await driver.preflight(preflightContext)
      const raw = ensureObject(result)
      if (raw === undefined) throw new Error('preflight did not return an object')
      const driverDetails = ensureObject(raw.details)
      driverPreflight = {
        ok: raw.ok === true,
        reasons: Array.isArray(raw.reasons) ? raw.reasons.filter(item => typeof item === 'string').map(item => redactText(item, env)) : [],
        details: redactValue(driverDetails ?? {}, env),
      }
      if (driverPreflight.ok !== true) {
        if (driverPreflight.reasons.length === 0) preflightReasons.push('driver preflight reported not ok without a reason')
        else preflightReasons.push(...driverPreflight.reasons)
      }
      finalRuntime = { ...baseRuntime, ...(driverDetails ?? {}) }
    } catch (error) {
      preflightReasons.push(`driver preflight failed: ${redactText(error instanceof Error ? error.message : String(error), env)}`)
      driverPreflight = { ok: false, reasons: [redactText(error instanceof Error ? error.message : String(error), env)], details: {} }
    }
  }

  const preflight = {
    ok: preflightReasons.length === 0,
    reasons: preflightReasons,
    details: {
      ...redactValue(preflightEventDetails, env),
      runtime: redactValue(finalRuntime, env),
      baseRuntime: redactValue(baseRuntime, env),
      ...(driverPreflight === undefined ? {} : { driver: driverPreflight.details }),
      artifacts: [...validatedArtifacts.values()].map(item => ({
        name: item.name,
        version: item.version,
        tarballSha256: item.tarballSha256,
        bytes: item.bytes,
      })),
    },
  }
  const baseOutput = {
    schema: CERTIFICATION_EXECUTION_SCHEMA,
    targetId: target.id,
    host,
    platform: targetPlatform,
    status: 'BLOCKED',
    reasons,
    preflight,
    records: [],
    executions: [],
    coverage: null,
    certified: false,
  }

  if (reasons.length === 0) reasons.push(...preflightReasons)
  if (options.preflightOnly === true) {
    reasons.length = 0
    reasons.push(...preflightReasons)
    baseOutput.status = preflight.ok ? 'NOT_RUN' : 'BLOCKED'
    if (preflight.ok) reasons.push('preflight ok; no cases executed (--preflight-only)')
    return baseOutput
  }
  if (!preflight.ok) {
    reasons.length = 0
    reasons.push(...preflightReasons)
    return baseOutput
  }

  // Build the exact execution plan from required slots only.
  const supported = new Set(driver.SUPPORTED_CASES)
  const filterMode = options.mode === null || options.mode === undefined ? undefined : options.mode
  const filterVersion = options.version === null || options.version === undefined ? undefined : normalizeVersion(String(options.version))
  const filterBackend = options.backend === null || options.backend === undefined ? undefined : options.backend
  const plan = []
  const unexecuted = []
  for (const slot of caseSlots) {
    if (options.caseId !== null && options.caseId !== undefined && slot.caseId !== options.caseId) continue
    if (filterVersion !== undefined && slot.envVersion !== filterVersion) continue
    if (!supported.has(slot.caseId)) {
      unexecuted.push({
        caseId: slot.caseId,
        version: slot.version,
        envVersion: slot.envVersion,
        obligations: slot.obligations,
        reason: 'case is not supported by the host driver',
      })
      continue
    }
    for (const mode of availableModes) {
      if (filterMode !== undefined && mode !== filterMode) continue
      for (const artifactName of selectedArtifacts) {
        if (!validatedArtifacts.has(artifactName)) continue
        for (const backend of availableBackends) {
          if (filterBackend !== undefined && backend !== filterBackend) continue
          plan.push({
            caseId: slot.caseId,
            version: slot.version,
            envVersion: slot.envVersion,
            obligations: slot.obligations,
            mode,
            artifactName,
            backend,
          })
        }
      }
    }
  }

  const records = []
  const executions = []
  const scratchBase = overrides.scratchBase ?? tmpdir()
  const persist = overrides.persistCertificationRecord ?? persistCertificationRecord
  const now = overrides.now ?? (() => new Date().toISOString())

  for (const entry of plan) {
    const artifact = validatedArtifacts.get(entry.artifactName)
    let scratchRoot
    try {
      scratchRoot = mkdtempSync(join(scratchBase, 'dsh-cert-'))
    } catch {
      executions.push({
        ...entry,
        status: 'blocked',
        sealed: false,
        ...(host === 'cli' ? { infrastructureFailure: true } : {}),
        reason: 'cannot create isolated scratch root',
      })
      reasons.push(`case ${entry.caseId}: cannot create isolated scratch root`)
      continue
    }
    const home = join(scratchRoot, 'home')

    const context = {
      root,
      target,
      artifactName: entry.artifactName,
      artifact: {
        name: artifact.name,
        version: artifact.version,
        tarball: artifact.tarball,
        tarballSha256: artifact.tarballSha256,
        bytes: artifact.bytes,
      },
      version: entry.version,
      dshVersion: entry.envVersion,
      mode: entry.mode,
      caseId: entry.caseId,
      obligations: entry.obligations,
      backend: entry.backend,
      scratchRoot,
      home,
      env,
      runtime: finalRuntime,
    }
    const events = [
      eventFrom(observer, 'preflight', 'target preflight passed', 'preflight passed', 'pass',
        { targetId: target.id, version: entry.version, mode: entry.mode, artifactName: entry.artifactName, backend: entry.backend }, env),
    ]
    let inspected
    let backendProof
    let failure = 'cannot create isolated home'
    try {
      mkdirSync(home, { recursive: true })
      failure = 'driver runCase threw'
      const raw = await driver.runCase(context)
      failure = 'invalid driver result'
      inspected = inspectDriverResult(raw, target, entry, env)
      if (inspected.status === 'pass') {
        failure = 'backend probe threw'
        backendProof = await supplementalBackendProof(context, inspected.checks.valid)
      }
    } catch {
      if (inspected) {
        inspected.reason = failure
        inspected.status = 'blocked'
      }
    }
    let residue = false
    let cleanupError
    try {
      rmSync(scratchRoot, { recursive: true, force: true })
      residue = existsSync(scratchRoot)
    } catch {
      cleanupError = 'scratch root removal failed'
      residue = existsSync(scratchRoot)
    }
    const sanitized = inspected?.result
    const cleanupOk = !residue && cleanupError === undefined && inspected?.cleanup?.ok !== false
    const execution = {
      caseId: entry.caseId,
      version: entry.version,
      envVersion: entry.envVersion,
      mode: entry.mode,
      artifactName: entry.artifactName,
      backend: entry.backend,
      status: inspected?.status ?? 'fail',
      sealed: false,
    }
    const observation = inspected?.observation
    if (host === 'cli' && observation) execution.observation = observation
    if (!cleanupOk) {
      execution.cleanup = { residue, cleanupError, driver: cleanupSummary(inspected?.cleanup, env) }
      execution.infrastructureFailure = true
      reasons.push(`case ${entry.caseId} cleanup failed`)
      if (execution.status === 'pass') execution.status = 'blocked'
    }
    // Infrastructure and protocol errors cannot manufacture a product FAIL.
    // Report only closed summaries. Never archive even the valid siblings.
    if (!sanitized || inspected.reason || (!cleanupOk && !inspected.failedChecks.length)) {
      execution.infrastructureFailure = true
      execution.reason = inspected?.reason ?? (inspected ? 'cleanup failed' : failure)
      reasons.push(`case ${entry.caseId}: ${execution.reason}`)
      executions.push(executionReport(execution, inspected))
      continue
    }

    let status = execution.status
    let invalidReason
    const checks = inspected.checks.valid
    checks.push({
      id: 'cleanup-scratch-root',
      kind: 'side-effect',
      assertion: 'driver cleanup removes every child/browser/temp artifact',
      expected: 'no scratch residue',
      actual: cleanupOk ? 'scratch root removed and driver cleanup ok'
        : residue ? 'scratch root still exists' : cleanupError ?? 'driver reported cleanup failure',
      result: cleanupOk ? 'pass' : 'fail',
    })
    for (const event of inspected.events.valid) events.push(event)
    // A supplemental probe cannot supply a missing Host allow/deny assertion.
    if (status === 'pass' && backendProof !== undefined) {
      const detail = redactText(JSON.stringify(backendProof), env).slice(0, 1200)
      checks.push({
        id: 'selected-backend-proof', kind: 'state',
        assertion: 'the selected backend has its own runtime evidence',
        expected: entry.backend, actual: detail, result: backendProof.status,
      })
      events.push(eventFrom(observer, 'backend', entry.backend, detail, backendProof.status, backendProof.details, env))
      if (backendProof.status !== 'pass') {
        status = backendProof.status === 'not-run' ? 'blocked' : 'fail'
        invalidReason = status === 'blocked' ? 'backend proof unavailable' : 'backend proof failed'
      }
    }
    // There is no independently administered pre-seal CLI collector here.
    // Neither driver pairs nor a later index over sealed records can supply it.
    if (host === 'cli' && status === 'pass' && (!portableCliCases.has(entry.caseId) ||
      checks.some(check => check.capabilities?.some(needsNativeProof)))) {
      status = 'blocked'
      invalidReason = 'independent managed CLI observations unavailable'
    }
    if (host === 'cli' && status === 'blocked' &&
      (invalidReason ?? observation) === 'independent managed CLI observations unavailable') {
      // Report only frozen identifiers, never free-form driver labels.
      const registered = hostCases.find(item => item.id === entry.caseId)
      execution.missingManagedCapabilities = (registered?.capabilities ?? []).filter(needsNativeProof)
    }
    const cleanupActual = host === 'cli' && !cleanupOk && !residue ? 'cleanup failed' : cleanupOk ? 'removed' : 'residue remains'
    events.push(eventFrom(observer, 'cleanup', 'scratch root removed after case', cleanupActual,
      cleanupOk ? 'pass' : 'fail', { residue, cleanupError, driverCleanup: inspected.cleanup ?? {} }, env))

    execution.status = status
    if (invalidReason !== undefined) execution.reason = invalidReason
    if (status === 'pass' || status === 'fail') {
      const unsealedStatus = host === 'cli' && status === 'fail' ? 'fail' : 'blocked'
      // Re-check the tree immediately before sealing; a dirty tree can never seal.
      let sealIdentity
      try {
        sealIdentity = overrides.gitIdentity !== undefined ? await overrides.gitIdentity(root) : gitIdentity(root)
      } catch {
        sealIdentity = undefined
        execution.reason = 'cannot verify clean Git tree before sealing'
      }
      if (sealIdentity?.dirty === true) {
        execution.status = unsealedStatus
        execution.reason = 'refusing to seal certification evidence from a dirty working tree'
        reasons.push(`case ${entry.caseId}: ${execution.reason}`)
      } else if (sealIdentity === undefined) {
        execution.status = unsealedStatus
        execution.reason = execution.reason ?? 'cannot verify clean Git tree before sealing'
        reasons.push(`case ${entry.caseId}: ${execution.reason}`)
      } else if (sealIdentity.testedCommit !== identity?.testedCommit || sealIdentity.testedTree !== identity?.testedTree) {
        execution.status = unsealedStatus
        execution.reason = 'Git commit/tree changed while certification cases were running'
        reasons.push(`case ${entry.caseId}: ${execution.reason}`)
      } else {
        try {
          const record = await persist({
            root,
            input: { specCommit: identity.testedCommit, time: now() },
            archiveLines: events,
            checks,
            status: status === 'pass' ? 'PASS' : 'FAIL',
            targetId: target.id,
            caseId: entry.caseId,
            obligations: entry.obligations,
            environment: sanitized.environment,
            artifactName: entry.artifactName,
            manifest,
            observation: sanitized.observation,
            sourceMapping: sanitized.sourceMapping,
            ...(sanitized.tui === undefined ? {} : { tui: sanitized.tui }),
          })
          execution.sealed = true
          execution.runId = record.runId
          records.push({
            runId: record.runId,
            caseId: record.caseId,
            targetId: record.targetId,
            status: record.status,
            digest: record.digest,
            artifactName: record.artifact.name,
            artifactVersion: record.artifact.version,
            dshVersion: record.environment.dshVersion,
            mode: record.environment.mode,
            backend: record.environment.backend,
            sourceMapping: record.sourceMapping,
            archive: record.archive.path,
          })
        } catch {
          execution.status = 'fail'
          execution.reason = 'persist failed'
          reasons.push(`case ${entry.caseId}: ${execution.reason}`)
        }
      }
    } else if (status === 'blocked' || status === 'not-run') {
      const detail = invalidReason ?? observation
      reasons.push(`case ${entry.caseId} ${status}${detail ? `: ${detail}` : ''}`)
    }
    if (status === 'fail') {
      reasons.push(`case ${entry.caseId} failed${invalidReason === undefined ? '' : `: ${invalidReason}`}`)
    }
    executions.push(executionReport(execution, inspected))
  }

  if (unexecuted.length > 0) {
    reasons.push(`unexecuted cases: ${unexecuted.slice(0, 8).map(item => `${item.caseId}@${item.version}`).join(', ')}${unexecuted.length > 8 ? ` (+${unexecuted.length - 8})` : ''}`)
  }
  if (plan.length === 0) {
    reasons.push(`no executable case/version/mode/artifact/backend combinations for target ${target.id}`)
  }

  // Recompute authoritative coverage from the newly sealed records.
  let coverage
  let coverageError
  try {
    const coverageOptions = {
      requirements,
      targets,
      supportMatrix,
      manifest,
      identity,
      ...buildOptions,
    }
    coverage = overrides.checkCertificationRegistry !== undefined
      ? await overrides.checkCertificationRegistry(root, coverageOptions)
      : checkCertificationRegistry(root, coverageOptions)
  } catch (error) {
    coverageError = error instanceof Error ? error.message : String(error)
  }

  const executedFail = executions.some(item => item.status === 'fail' || item.infrastructureFailure === true) || records.some(record => record.status === 'FAIL')
  const allPlanSealedPass = plan.length > 0
    && executions.length === plan.length
    && executions.every(item => item.status === 'pass' && item.sealed === true)
  const verdict = coverage?.verdicts?.find(item => item.targetId === target.id)
  let status = 'BLOCKED'
  let certified = false
  if (coverageError !== undefined) {
    status = 'FAIL'
    reasons.push(`coverage recomputation failed: ${redactText(coverageError, env)}`)
  } else if (executedFail || verdict?.status === 'FAIL') {
    status = 'FAIL'
    if (verdict?.conflicts?.length > 0) reasons.push(`conflicts: ${verdict.conflicts.slice(0, 8).join(', ')}`)
    if (verdict?.missing?.length > 0) reasons.push(missingSummary(verdict, unexecuted))
  } else if (verdict?.certified === true && allPlanSealedPass) {
    status = 'PASS'
    certified = true
  } else if (
    verdict?.status === 'PASS'
    && verdict.certified === false
    && verdict.reason === 'SOURCE_MAPPING_UNVERIFIED'
    && (verdict.missing?.length ?? 0) === 0
    && verdict.covered === verdict.required
    && allPlanSealedPass
  ) {
    status = 'PASS'
    certified = false
    reasons.push('SOURCE_MAPPING_UNVERIFIED')
  } else {
    status = 'BLOCKED'
    if (verdict?.certified === true || (verdict?.status === 'PASS' && verdict?.covered === verdict?.required)) {
      reasons.push('required case/version/mode/artifact/backend combinations were not all executed and sealed; partial combinations cannot certify a target')
    }
    reasons.push(missingSummary(verdict, unexecuted))
  }
  if (host === 'tui' && certified !== true && verdict?.reason === 'SOURCE_MAPPING_UNVERIFIED'
    && !reasons.includes('SOURCE_MAPPING_UNVERIFIED')) {
    reasons.push('SOURCE_MAPPING_UNVERIFIED')
  }

  return {
    ...baseOutput,
    status,
    reasons: [...new Set(reasons)],
    records,
    executions,
    coverage: coverage === undefined ? null : redactValue(coverage, env),
    certified,
  }
}

export { runCommand }
