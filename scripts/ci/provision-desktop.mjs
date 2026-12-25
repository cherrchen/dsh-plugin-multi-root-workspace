/**
 * Provision the official DeepSeek Harness Desktop rc.5 artifact for
 * certification.
 *
 * The helper downloads (or accepts a local) official artifact into the
 * caller-provided destination, verifies its exact SHA-256 before touching the
 * app directory, then unpacks or silently installs it into `<dest>/app` and
 * reports the `DSH_CERT_DESKTOP_APP_<PLATFORM>` value the Desktop driver uses.
 *
 * The manifest pins the exact SHA-256 of both downloaded rc.5 artifacts; an
 * explicit --sha256 may still override it for a re-published artifact after
 * review. Linux is rejected explicitly because upstream publishes only
 * mac-arm64, mac-x64 and win-x64 Desktop artifacts.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { basename, join, parse, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { captureCommand } from '../lib/dsh-runtime.mjs'
import { resolveResourcePolicy } from '../lib/resource-policy.mjs'

export const DESKTOP_VERSION = '0.2.2-rc.5'
export const UPSTREAM_SUPPORTED_TARGETS = Object.freeze(['darwin-arm64', 'darwin-x64', 'win32-x64'])
export const UPSTREAM_SUPPORTED_DESCRIPTION = 'mac-arm64, mac-x64 and win-x64'
export const DESKTOP_ARTIFACTS = Object.freeze({
  'darwin-arm64': Object.freeze({
    platform: 'darwin',
    arch: 'arm64',
    url: 'https://download.deepseek.com/dsh-desk/bin/mac-arm64/stable/deepseek-harness-0.2.2-rc.5-mac-arm64.zip',
    bytes: 362851939,
    kind: 'zip',
    sha256: '388e6afbaf60df3e1e9871a25b6b105920a82b56ac66dcd451177aec70e04b09',
  }),
  'win32-x64': Object.freeze({
    platform: 'win32',
    arch: 'x64',
    url: 'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.2.2-rc.5-win-x64.exe',
    bytes: 299594368,
    kind: 'nsis',
    sha256: '6482e4cab56c389c9dfa643a8e1dbc8c051d8e73944c6fca4a649234de4a5a2d',
  }),
})

const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_TOOL_OUTPUT = 64 * 1024
const MAX_APP_DISCOVERY_DEPTH = 4
const MAX_APP_DISCOVERY_ENTRIES = 500
const WINDOWS_APP_EXECUTABLES = Object.freeze([
  'DeepSeek Harness.exe',
  'DeepSeekHarness.exe',
  'deepseek-harness.exe',
  'dsh-electron.exe',
  'electron.exe',
])
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', 'resources', 'locales'])

export function usage() {
  return `Usage: node scripts/ci/provision-desktop.mjs --dest <dir> [--sha256 <hex>] [options]

Downloads the official DeepSeek Harness Desktop ${DESKTOP_VERSION} artifact into
the destination directory, verifies its exact SHA-256, then unpacks/installs it
into <dest>/app.

Options:
  --platform <darwin|win32>   Target platform (default: current host)
  --arch <arm64|x64>          Target CPU architecture (default: current host)
  --dest <dir>                Caller-provided destination directory
  --sha256 <hex>              Override the pinned manifest SHA-256 (or DSH_CERT_DESKTOP_SHA256)
  --url <https-url>           Override the official manifest URL
  --archive <file>            Use an already downloaded local artifact
  --mode <install|extract>    Windows NSIS: silent /S /D=<dir> install (default)
                              or 7z extraction; macOS zip always extracts
  --check-only                Resolve and print the plan without downloading
  --env-file <file>           Append DSH_CERT_DESKTOP_APP_<PLATFORM>=<appRoot>
  --json                      Print the full result as JSON
  --help                      Show this help

Environment fallbacks: DSH_CERT_DESKTOP_DEST, DSH_CERT_DESKTOP_SHA256,
DSH_CERT_DESKTOP_URL, DSH_CERT_DESKTOP_ARCHIVE.

Linux has no official Desktop artifact; upstream publishes only mac-arm64,
mac-x64 and win-x64. This helper fails explicitly on Linux.`
}

export function parseProvisionArgs(argv = process.argv.slice(2), env = {}) {
  const options = {
    platform: env.DSH_CERT_DESKTOP_PLATFORM ?? process.platform,
    arch: env.DSH_CERT_DESKTOP_ARCH ?? process.arch,
    dest: env.DSH_CERT_DESKTOP_DEST,
    sha256: env.DSH_CERT_DESKTOP_SHA256,
    url: env.DSH_CERT_DESKTOP_URL,
    archive: env.DSH_CERT_DESKTOP_ARCHIVE,
    mode: undefined,
    checkOnly: false,
    envFile: undefined,
    json: false,
    help: false,
  }
  const valueFor = (arg, index, name) => {
    const equals = arg.indexOf('=')
    if (equals !== -1) {
      const value = arg.slice(equals + 1)
      if (value === '') throw new Error(`missing value for ${name}`)
      return { value, index }
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`missing value for ${name}`)
    return { value, index: index + 1 }
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index])
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--check-only') {
      options.checkOnly = true
      continue
    }
    if (arg === '--json') {
      options.json = true
      continue
    }
    const name = arg.startsWith('--') ? arg.split('=')[0] : arg
    switch (name) {
      case '--platform': {
        const taken = valueFor(arg, index, name)
        options.platform = taken.value
        index = taken.index
        break
      }
      case '--arch': {
        const taken = valueFor(arg, index, name)
        options.arch = taken.value
        index = taken.index
        break
      }
      case '--dest': {
        const taken = valueFor(arg, index, name)
        options.dest = taken.value
        index = taken.index
        break
      }
      case '--sha256': {
        const taken = valueFor(arg, index, name)
        options.sha256 = taken.value
        index = taken.index
        break
      }
      case '--url': {
        const taken = valueFor(arg, index, name)
        options.url = taken.value
        index = taken.index
        break
      }
      case '--archive': {
        const taken = valueFor(arg, index, name)
        options.archive = taken.value
        index = taken.index
        break
      }
      case '--mode': {
        const taken = valueFor(arg, index, name)
        options.mode = taken.value
        index = taken.index
        break
      }
      case '--env-file': {
        const taken = valueFor(arg, index, name)
        options.envFile = taken.value
        index = taken.index
        break
      }
      default:
        throw new Error(`unknown option ${arg}; use --help`)
    }
  }
  if (options.url !== undefined && options.archive !== undefined) {
    throw new Error('--url and --archive are mutually exclusive')
  }
  if (options.mode !== undefined && options.mode !== 'install' && options.mode !== 'extract') {
    throw new Error(`unsupported --mode ${JSON.stringify(options.mode)}; expected install or extract`)
  }
  return options
}

function normalizedSha256(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim().toLowerCase()
}

function archiveNameFor(url, kind, targetKey) {
  if (typeof url === 'string' && url !== '') {
    try {
      const name = basename(new URL(url).pathname)
      if (/^[A-Za-z0-9._-]+$/u.test(name) && name !== '.' && name !== '..') return name
    } catch { /* Invalid URLs are reported by resolveArtifact. */ }
    return `deepseek-harness-${DESKTOP_VERSION}-${targetKey}.${kind === 'zip' ? 'zip' : 'exe'}`
  }
  return `deepseek-harness-${DESKTOP_VERSION}-${targetKey}.${kind === 'zip' ? 'zip' : 'exe'}`
}

/**
 * Resolve one provisioning plan: platform/arch gate, official URL, archive
 * paths and exact-SHA-256 expectation. Pure except for path resolution.
 */
export function resolveArtifact(options = {}) {
  const platform = String(options.platform ?? process.platform).trim()
  const arch = String(options.arch ?? process.arch).trim()
  const targetKey = `${platform}-${arch}`
  const reasons = []
  if (platform === 'linux') {
    return {
      ok: false,
      code: 'ERR_UNSUPPORTED_PLATFORM',
      reasons: [
        `unsupported platform linux: upstream DeepSeek Harness Desktop publishes only ${UPSTREAM_SUPPORTED_DESCRIPTION}; no official Linux artifact exists (${DESKTOP_VERSION})`,
      ],
      plan: null,
    }
  }
  if (!UPSTREAM_SUPPORTED_TARGETS.includes(targetKey)) {
    return {
      ok: false,
      code: 'ERR_UNSUPPORTED_PLATFORM',
      reasons: [
        `unsupported Desktop target ${targetKey}: upstream DeepSeek Harness Desktop supports ${UPSTREAM_SUPPORTED_DESCRIPTION} only`,
      ],
      plan: null,
    }
  }
  const manifest = DESKTOP_ARTIFACTS[targetKey] ?? null
  const archiveOption = typeof options.archive === 'string' && options.archive.trim() !== '' ? resolve(options.archive) : undefined
  const explicitUrl = typeof options.url === 'string' && options.url.trim() !== '' ? options.url.trim() : undefined
  if (archiveOption !== undefined && explicitUrl !== undefined) reasons.push('--url and --archive are mutually exclusive')
  const url = archiveOption !== undefined ? undefined : (explicitUrl ?? manifest?.url)
  if (archiveOption === undefined && (url === undefined || url === '')) {
    reasons.push(`no verified official ${DESKTOP_VERSION} artifact URL is recorded for ${targetKey}; pass --url for the official artifact or --archive for a local verified copy`)
  }
  if (url !== undefined && url !== '') {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      reasons.push(`invalid artifact URL: ${url}`)
    }
    if (parsed !== undefined && parsed.protocol !== 'https:') reasons.push(`artifact URL must use https: ${url}`)
  }
  const kind = manifest?.kind ?? (platform === 'darwin' ? 'zip' : 'nsis')
  const mode = options.mode ?? (kind === 'zip' ? 'extract' : 'install')
  if (mode !== 'install' && mode !== 'extract') reasons.push(`unsupported provisioning mode ${JSON.stringify(mode)}; expected install or extract`)
  if (kind === 'zip' && mode !== 'extract') reasons.push(`mode ${mode} is not supported for the ${targetKey} zip artifact; use extract`)
  if (kind === 'nsis' && platform !== 'win32') reasons.push(`NSIS artifact ${targetKey} requires platform win32`)
  const usingManifestUrl = manifest !== null && archiveOption === undefined && explicitUrl === undefined && url === manifest.url
  const bytes = Number.isInteger(options.bytes) && options.bytes > 0
    ? options.bytes
    : (usingManifestUrl && Number.isInteger(manifest.bytes) ? manifest.bytes : undefined)
  const expectedSha256 = normalizedSha256(options.sha256 ?? manifest?.sha256)
  if (expectedSha256 !== '' && !/^[0-9a-f]{64}$/u.test(expectedSha256)) {
    reasons.push(`expected SHA-256 must be 64 hex characters, got ${JSON.stringify(options.sha256)}`)
  }
  let dest
  if (typeof options.dest === 'string' && options.dest.trim() !== '') {
    const resolvedDest = resolve(options.dest)
    if (resolvedDest === parse(resolvedDest).root) reasons.push(`refusing the filesystem root as destination: ${resolvedDest}`)
    dest = resolvedDest
  }
  const archiveName = archiveOption !== undefined ? basename(archiveOption) : archiveNameFor(url, kind, targetKey)
  const archivePath = archiveOption ?? (dest === undefined ? undefined : join(dest, archiveName))
  const appRoot = dest === undefined ? undefined : join(dest, 'app')
  const envName = `DSH_CERT_DESKTOP_APP_${platform.toUpperCase()}`
  const plan = {
    version: DESKTOP_VERSION,
    platform,
    arch,
    targetKey,
    kind,
    mode,
    url: url ?? null,
    manifestUrl: manifest?.url ?? null,
    officialBytes: manifest?.bytes ?? null,
    bytes,
    expectedSha256: expectedSha256 === '' ? null : expectedSha256,
    dest,
    appRoot,
    archiveName,
    archivePath,
    archiveProvided: archiveOption !== undefined,
    envName,
  }
  if (reasons.length > 0) return { ok: false, reasons, code: 'ERR_INVALID_PLAN', plan }
  return { ok: true, reasons: [], plan }
}

function discoveryEntries(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true }).slice(0, MAX_APP_DISCOVERY_ENTRIES)
  } catch {
    return []
  }
}

function windowsExecutableIn(directory) {
  for (const entry of discoveryEntries(directory)) {
    if (!entry.isFile()) continue
    const lower = entry.name.toLowerCase()
    if (WINDOWS_APP_EXECUTABLES.some(name => name.toLowerCase() === lower)) return join(directory, entry.name)
  }
  return undefined
}

function preferNamed(hits, pattern) {
  const preferred = hits.filter(hit => pattern.test(basename(hit)))
  return preferred.length > 0 ? preferred : hits
}

/**
 * Locate the installed/unpacked app root under a provisioning destination.
 * macOS: the `.app` bundle. Windows: the directory holding the Desktop exe.
 */
export function discoverProvisionedAppRoot(root, platform) {
  if (typeof root !== 'string' || root === '' || !existsSync(root) || !statSync(root).isDirectory()) {
    return { ok: false, appRoot: root, reasons: [`provisioned destination does not exist or is not a directory: ${root}`] }
  }
  if (platform === 'darwin') {
    const hits = []
    const queue = [{ directory: root, depth: 0 }]
    let visited = 0
    while (queue.length > 0 && visited < MAX_APP_DISCOVERY_ENTRIES) {
      const { directory, depth } = queue.shift()
      for (const entry of discoveryEntries(directory)) {
        visited += 1
        if (visited > MAX_APP_DISCOVERY_ENTRIES) break
        if (entry.isSymbolicLink()) continue
        const path = join(directory, entry.name)
        if (entry.isDirectory() && /\.app$/iu.test(entry.name)) {
          if (!hits.includes(path)) hits.push(path)
          continue
        }
        if (entry.isDirectory() && depth < MAX_APP_DISCOVERY_DEPTH && !entry.name.startsWith('.') && !SKIPPED_DIRECTORIES.has(entry.name)) {
          queue.push({ directory: path, depth: depth + 1 })
        }
      }
    }
    if (hits.length === 0) return { ok: false, appRoot: root, reasons: [`no macOS .app bundle was found under ${root}`] }
    const preferred = hits.length > 1 ? preferNamed(hits, /deepseek.*harness.*\.app$/iu) : hits
    if (preferred.length > 1) {
      return { ok: false, appRoot: root, reasons: [`ambiguous macOS .app bundles under ${root}: ${preferred.join(', ')}`] }
    }
    return { ok: true, appRoot: preferred[0], reasons: [] }
  }
  if (platform === 'win32') {
    const direct = windowsExecutableIn(root)
    if (direct !== undefined) return { ok: true, appRoot: root, executable: direct, reasons: [] }
    const hits = []
    const queue = [{ directory: root, depth: 0 }]
    let visited = 0
    while (queue.length > 0 && visited < MAX_APP_DISCOVERY_ENTRIES) {
      const { directory, depth } = queue.shift()
      if (depth >= MAX_APP_DISCOVERY_DEPTH) continue
      for (const entry of discoveryEntries(directory)) {
        visited += 1
        if (visited > MAX_APP_DISCOVERY_ENTRIES) break
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        if (entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name)) continue
        const path = join(directory, entry.name)
        const executable = windowsExecutableIn(path)
        if (executable !== undefined) {
          if (!hits.some(hit => hit.appRoot === path)) hits.push({ appRoot: path, executable })
          continue
        }
        queue.push({ directory: path, depth: depth + 1 })
      }
    }
    if (hits.length === 0) {
      return {
        ok: false,
        appRoot: root,
        reasons: [`no Windows Desktop executable (DeepSeek Harness.exe or dsh-electron.exe) was found under ${root}`],
      }
    }
    let preferred = hits
    if (hits.length > 1) preferred = preferNamed(hits.map(hit => hit.appRoot), /deepseek|harness|dsh/iu).map(item => hits.find(hit => hit.appRoot === item))
    if (preferred.length > 1) {
      return {
        ok: false,
        appRoot: root,
        reasons: [`ambiguous Windows Desktop app directories under ${root}: ${preferred.map(hit => hit.appRoot).join(', ')}`],
      }
    }
    return { ok: true, appRoot: preferred[0].appRoot, executable: preferred[0].executable, reasons: [] }
  }
  return {
    ok: false,
    appRoot: root,
    reasons: [`Desktop provisioning discovery is unsupported for platform ${platform}`],
  }
}

export async function sha256File(file) {
  return await new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    let bytes = 0
    const stream = createReadStream(file)
    stream.on('error', rejectHash)
    stream.on('data', chunk => {
      bytes += chunk.length
      hash.update(chunk)
    })
    stream.on('end', () => resolveHash({ sha256: hash.digest('hex'), bytes }))
  })
}

function verifyArchiveInfo(info, plan) {
  const reasons = []
  if (plan.bytes !== undefined && info.bytes !== plan.bytes) {
    reasons.push(`archive byte size ${info.bytes} differs from expected ${plan.bytes}`)
  }
  if (info.sha256 !== plan.expectedSha256) {
    reasons.push(`archive sha256 ${info.sha256} differs from expected ${plan.expectedSha256}`)
  }
  return { ok: reasons.length === 0, reasons, ...info }
}

async function hashArchive(file, deps) {
  if (typeof deps.hashFile === 'function') return await deps.hashFile(file)
  return await sha256File(file)
}

function defaultLookupTool(command, env = process.env) {
  const pathValue = env.PATH ?? env.Path ?? ''
  const separator = process.platform === 'win32' ? ';' : ':'
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const directory of pathValue.split(separator).filter(Boolean)) {
    for (const extension of extensions) {
      const name = process.platform === 'win32' && !/\.[A-Za-z0-9]+$/u.test(command) ? `${command}${extension}` : command
      const candidate = join(directory, name)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch { /* Unreadable PATH entry is skipped. */ }
    }
  }
  return undefined
}

async function runTool(command, args, { env, timeoutMs, run }) {
  const runner = typeof run === 'function' ? run : captureCommand
  return await runner(command, args, { env, timeoutMs })
}

async function defaultExtract({ archive, destination, plan, env, deps }) {
  const lookup = deps.lookupTool ?? defaultLookupTool
  const timeoutMs = resolveResourcePolicy(env).timeoutMs
  if (plan.kind === 'zip') {
    const unzip = lookup('unzip', env)
    if (unzip === undefined) {
      throw new Error('unzip is required to extract the macOS zip artifact but was not found on PATH')
    }
    const result = await runTool(unzip, ['-q', '-o', archive, '-d', destination], { env, timeoutMs, run: deps.runTool })
    if (result.code !== 0) {
      throw new Error(`unzip exited ${result.code}: ${(result.stderr || result.stdout || '').trim().slice(-500)}`)
    }
    return
  }
  if (plan.kind === 'nsis') {
    const tool = ['7z', '7zz', '7za'].map(name => lookup(name, env)).find(found => found !== undefined)
    if (tool === undefined) {
      throw new Error('NSIS extraction mode requires 7z (7z/7zz/7za) on PATH; use --mode install on a Windows host or install 7-Zip')
    }
    const result = await runTool(tool, ['x', '-y', `-o${destination}`, archive], { env, timeoutMs, run: deps.runTool })
    if (result.code !== 0) {
      throw new Error(`7z extraction exited ${result.code}: ${(result.stderr || result.stdout || '').trim().slice(-500)}`)
    }
    return
  }
  throw new Error(`unsupported archive kind ${plan.kind}`)
}

async function defaultNsisInstall({ archive, destination, plan, env, deps }) {
  if (plan.platform !== 'win32') throw new Error(`silent NSIS install is only defined for win32, got ${plan.platform}`)
  if (process.platform !== 'win32') {
    throw new Error('silent NSIS install requires a Windows host; use --mode extract on another host or run on Windows')
  }
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
    ? deps.timeoutMs
    : resolveResourcePolicy(env).timeoutMs
  // NSIS requires /S and /D=<dir> where /D is last and the path is not quoted
  // (upstream NSIS install-command-line semantics). windowsVerbatimArguments
  // keeps the unquoted /D value intact for paths containing spaces.
  const args = ['/S', `/D=${destination}`]
  return await new Promise((resolveInstall, rejectInstall) => {
    let settled = false
    const state = { timer: undefined }
    const fail = error => {
      if (settled) return
      settled = true
      clearTimeout(state.timer)
      rejectInstall(error)
    }
    let child
    try {
      child = spawn(archive, args, {
        env,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
      return
    }
    state.timer = setTimeout(() => {
      try { child.kill() } catch { /* already exited */ }
      fail(new Error(`NSIS installer timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    state.timer.unref?.()
    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    const append = (target, chunk) => {
      outputBytes += chunk.length
      if (outputBytes > MAX_TOOL_OUTPUT) return
      if (target === 'stdout') stdout += String(chunk)
      else stderr += String(chunk)
    }
    child.stdout?.on('data', chunk => append('stdout', chunk))
    child.stderr?.on('data', chunk => append('stderr', chunk))
    child.once('error', error => fail(error))
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(state.timer)
      if (code === 0) {
        resolveInstall({ code, stdout, stderr })
      } else {
        rejectInstall(new Error(`NSIS installer exited ${code ?? signal}: ${(stderr || stdout).trim().slice(-500)}`))
      }
    })
  })
}

export function defaultDownload({ url, destination, plan }, { get = httpsGet, open = createWriteStream } = {}) {
  return new Promise((resolveDownload, rejectDownload) => {
    let settled = false
    let redirectsLeft = 5
    const succeed = value => {
      if (settled) return
      settled = true
      resolveDownload(value)
    }
    const fail = error => {
      if (settled) return
      settled = true
      rejectDownload(error instanceof Error ? error : new Error(String(error)))
    }
    const attempt = target => {
      let parsed
      try {
        parsed = new URL(target)
      } catch (error) {
        fail(new Error(`invalid download URL ${target}: ${error instanceof Error ? error.message : String(error)}`))
        return
      }
      if (parsed.protocol !== 'https:') {
        fail(new Error(`refusing non-https download URL ${target}`))
        return
      }
      const request = get(parsed, {
        headers: { 'user-agent': `dsh-certification-provisioning/${DESKTOP_VERSION}` },
        timeout: 120_000,
      }, response => {
        const status = response.statusCode ?? 0
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location
          response.resume()
          if (location === undefined || location === '') {
            fail(new Error(`redirect from ${target} has no Location header`))
            return
          }
          if (redirectsLeft <= 0) {
            fail(new Error(`too many redirects while downloading ${url}`))
            return
          }
          redirectsLeft -= 1
          attempt(new URL(location, target).href)
          return
        }
        if (status !== 200) {
          response.resume()
          fail(new Error(`download failed with HTTP ${status} for ${target}`))
          return
        }
        const declaredLength = Number(response.headers['content-length'])
        if (plan.bytes !== undefined && Number.isFinite(declaredLength) && declaredLength !== plan.bytes) {
          response.resume()
          fail(new Error(`server reported content length ${declaredLength} but expected ${plan.bytes}`))
          return
        }
        const hash = createHash('sha256')
        let bytes = 0
        const output = open(destination, { mode: 0o600 })
        const abort = error => {
          response.destroy()
          output.destroy()
          fail(error)
        }
        response.on('error', abort)
        output.on('error', abort)
        response.on('data', chunk => {
          bytes += chunk.length
          if (bytes > MAX_ARCHIVE_BYTES) {
            abort(new Error(`download exceeded ${MAX_ARCHIVE_BYTES} bytes`))
            return
          }
          if (plan.bytes !== undefined && bytes > plan.bytes) {
            abort(new Error(`download exceeded expected artifact size ${plan.bytes}`))
            return
          }
          hash.update(chunk)
        })
        // A Windows executable cannot be started while its writer is open.
        // A premature close or an error during close must not publish a digest.
        output.once('close', () => {
          if (settled) return
          if (!output.writableFinished || !response.readableEnded) {
            abort(new Error('desktop archive closed before transfer completed'))
            return
          }
          if (plan.bytes !== undefined && bytes !== plan.bytes) {
            fail(new Error(`downloaded ${bytes} bytes but expected ${plan.bytes}`))
            return
          }
          succeed({ bytes, sha256: hash.digest('hex') })
        })
        response.pipe(output)
      })
      request.on('timeout', () => request.destroy(new Error(`download timed out for ${target}`)))
      request.on('error', error => fail(error))
    }
    attempt(url)
  })
}

async function waitForProvisionedAppRoot(root, platform, { maxWaitMs = 0, intervalMs = 1000, sleep } = {}) {
  const deadline = Date.now() + maxWaitMs
  let attempt = 0
  let discovered = discoverProvisionedAppRoot(root, platform)
  while (!discovered.ok && Date.now() < deadline) {
    attempt += 1
    if (typeof sleep === 'function') await sleep(intervalMs)
    else await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
    discovered = discoverProvisionedAppRoot(root, platform)
  }
  return { ...discovered, attempts: attempt + 1 }
}

function failure(reasons, extra = {}) {
  return { ok: false, reasons: Array.isArray(reasons) ? reasons : [String(reasons)], ...extra }
}

/**
 * Download/verify/unpack one Desktop artifact. Injectable `deps.download`,
 * `deps.extract`, `deps.install` and `deps.hashFile` keep tests offline and
 * deterministic.
 */
export async function installDesktop(options = {}, deps = {}) {
  const resolved = resolveArtifact(options)
  if (!resolved.ok) return { ...resolved, ok: false }
  const plan = resolved.plan
  if (options.checkOnly === true) {
    return {
      ok: true,
      status: 'check-only',
      reasons: [],
      plan,
      envName: plan.envName,
      expectedSha256: plan.expectedSha256,
      sha256Required: plan.expectedSha256 === null,
      url: plan.url,
      archivePath: plan.archivePath,
      appRoot: plan.appRoot,
    }
  }
  if (plan.dest === undefined) {
    return failure(['missing caller-provided destination directory (--dest or DSH_CERT_DESKTOP_DEST)'], { plan })
  }
  if (plan.expectedSha256 === null) {
    return failure([
      'expected SHA-256 is required: pass --sha256 (or DSH_CERT_DESKTOP_SHA256); no verified digest is available for this artifact',
    ], { plan })
  }
  const env = options.env ?? process.env
  try {
    if (existsSync(plan.dest) && !statSync(plan.dest).isDirectory()) {
      return failure([`destination exists and is not a directory: ${plan.dest}`], { plan })
    }
    mkdirSync(plan.dest, { recursive: true })
  } catch (error) {
    return failure([`cannot prepare destination ${plan.dest}: ${error instanceof Error ? error.message : String(error)}`], { plan })
  }

  const archivePath = plan.archivePath
  let archiveInfo
  let reused = false
  let existingFailure
  if (plan.archiveProvided) {
    if (!existsSync(archivePath) || !statSync(archivePath).isFile()) {
      return failure([`--archive does not exist or is not a file: ${archivePath}`], { plan, phase: 'verify' })
    }
    archiveInfo = verifyArchiveInfo(await hashArchive(archivePath, deps), plan)
    if (!archiveInfo.ok) {
      return failure(archiveInfo.reasons, { plan, phase: 'verify', archive: { path: archivePath, sha256: archiveInfo.sha256, bytes: archiveInfo.bytes } })
    }
    reused = true
  } else {
    if (existsSync(archivePath) && statSync(archivePath).isFile()) {
      const existing = verifyArchiveInfo(await hashArchive(archivePath, deps), plan)
      if (existing.ok) {
        archiveInfo = existing
        reused = true
      } else {
        existingFailure = existing.reasons.join('; ')
      }
    }
    if (archiveInfo === undefined) {
      const partPath = `${archivePath}.part`
      try { rmSync(partPath, { force: true }) } catch { /* stale partial cleanup is best-effort */ }
      const downloader = deps.download ?? defaultDownload
      let downloaded
      try {
        downloaded = await downloader({ url: plan.url, destination: partPath, plan, env })
      } catch (error) {
        try { rmSync(partPath, { force: true }) } catch { /* best-effort */ }
        const reasons = [`artifact download failed: ${error instanceof Error ? error.message : String(error)}`]
        if (existingFailure !== undefined) reasons.push(`cached archive verification: ${existingFailure}`)
        return failure(reasons, { plan, phase: 'download', archive: { path: archivePath } })
      }
      if (!existsSync(partPath) || !statSync(partPath).isFile()) {
        return failure([`artifact download did not create ${partPath}`], { plan, phase: 'download' })
      }
      let info
      const reportedSha = typeof downloaded?.sha256 === 'string' ? downloaded.sha256.toLowerCase() : ''
      if (/^[0-9a-f]{64}$/u.test(reportedSha)) {
        info = { sha256: reportedSha, bytes: statSync(partPath).size }
      } else {
        info = await hashArchive(partPath, deps)
      }
      const verified = verifyArchiveInfo(info, plan)
      if (!verified.ok) {
        try { rmSync(partPath, { force: true }) } catch { /* best-effort */ }
        const reasons = [...verified.reasons]
        if (existingFailure !== undefined) reasons.push(`cached archive verification: ${existingFailure}`)
        return failure(reasons, { plan, phase: 'verify', archive: { path: archivePath, sha256: verified.sha256, bytes: verified.bytes } })
      }
      try {
        rmSync(archivePath, { force: true })
        renameSync(partPath, archivePath)
      } catch (error) {
        try { rmSync(partPath, { force: true }) } catch { /* best-effort */ }
        return failure([`cannot store verified archive at ${archivePath}: ${error instanceof Error ? error.message : String(error)}`], { plan, phase: 'archive' })
      }
      archiveInfo = verified
    }
  }
  const archive = { path: archivePath, sha256: archiveInfo.sha256, bytes: archiveInfo.bytes, reused }

  try {
    rmSync(plan.appRoot, { recursive: true, force: true })
    mkdirSync(plan.appRoot, { recursive: true })
  } catch (error) {
    return failure([`cannot prepare app root ${plan.appRoot}: ${error instanceof Error ? error.message : String(error)}`], { plan, archive, phase: 'prepare' })
  }
  if (plan.mode === 'extract') {
    const extractor = deps.extract ?? defaultExtract
    try {
      await extractor({ archive: archivePath, destination: plan.appRoot, plan, env, deps })
    } catch (error) {
      return failure([`artifact extraction failed: ${error instanceof Error ? error.message : String(error)}`], { plan, archive, phase: 'extract' })
    }
  } else {
    const installer = deps.install ?? defaultNsisInstall
    try {
      await installer({ archive: archivePath, destination: plan.appRoot, plan, env, deps })
    } catch (error) {
      return failure([`artifact install failed: ${error instanceof Error ? error.message : String(error)}`], { plan, archive, phase: 'install' })
    }
  }
  const discovered = await waitForProvisionedAppRoot(plan.appRoot, plan.platform, {
    maxWaitMs: Number.isFinite(deps.maxWaitMs) ? deps.maxWaitMs : (plan.kind === 'nsis' && plan.mode === 'install' ? 60_000 : 0),
    intervalMs: Number.isFinite(deps.intervalMs) && deps.intervalMs > 0 ? deps.intervalMs : 1000,
    sleep: deps.sleep,
  })
  if (!discovered.ok) {
    return failure(discovered.reasons, { plan, archive, phase: 'discover', appRoot: plan.appRoot })
  }
  return {
    ok: true,
    status: 'installed',
    reasons: [],
    plan,
    archive,
    appRoot: discovered.appRoot,
    envName: plan.envName,
    envValue: discovered.appRoot,
    env: { [plan.envName]: discovered.appRoot },
  }
}

function formatCheckOnly(result) {
  const { plan } = result
  return [
    `check-only: Desktop ${plan.version} ${plan.targetKey} (${plan.mode})`,
    `url: ${plan.url ?? '(none; local archive)'}`,
    `archive: ${plan.archivePath ?? '(destination not provided)'}`,
    `appRoot: ${plan.appRoot ?? '(destination not provided)'}`,
    `sha256: ${plan.expectedSha256 ?? '(not provided; required for provisioning)'}`,
    `bytes: ${plan.bytes ?? plan.officialBytes ?? 'unknown'}`,
    `env: ${plan.envName}=<discovered app root after provisioning>`,
  ].join('\n')
}

function formatInstalled(result) {
  return [
    `provisioned Desktop ${result.plan.version} ${result.plan.targetKey} (${result.plan.mode})`,
    `archive: ${result.archive.path} (sha256=${result.archive.sha256}, bytes=${result.archive.bytes}${result.archive.reused ? ', reused' : ''})`,
    `appRoot: ${result.appRoot}`,
    `${result.envName}=${result.envValue}`,
  ].join('\n')
}

async function main() {
  let options
  try {
    options = parseProvisionArgs(process.argv.slice(2), process.env)
  } catch (error) {
    console.error(`provision-desktop: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }
  let result
  try {
    result = await installDesktop(options)
  } catch (error) {
    result = failure([error instanceof Error ? error.message : String(error)])
  }
  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    console.log(result.status === 'check-only' ? formatCheckOnly(result) : formatInstalled(result))
  } else {
    console.error(`provision-desktop: ${result.reasons.join('; ')}`)
  }
  if (!result.ok) {
    process.exitCode = 1
    return
  }
  if (result.status === 'installed' && typeof options.envFile === 'string' && options.envFile !== '') {
    try {
      appendFileSync(resolve(options.envFile), `${result.envName}=${result.envValue}\n`)
    } catch (error) {
      console.error(`provision-desktop: cannot append ${options.envFile}: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
