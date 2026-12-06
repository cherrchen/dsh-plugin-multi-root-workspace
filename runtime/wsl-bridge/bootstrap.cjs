'use strict'
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const { createRequire } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const EXT_MAGIC = 0xef53
const MAX_STDIN = 8 * 1024 * 1024
const MAX_ENTRIES = 100_000
const MAX_BYTES = 1024 * 1024 * 1024
const EXPECTED_DEPENDENCIES = Object.freeze({
  '@deepseek-ai/cordis': '4.2.0-alpha.1',
  '@deepseek-ai/dsh-ssh': '0.2.3-alpha.2',
  '@deepseek-ai/dsh-fs-ssh': '0.2.3-alpha.2',
  '@deepseek-ai/dsh-sandbox-ssh': '0.2.3-alpha.2',
  '@deepseek-ai/dsh-subprocess-ssh': '0.2.3-alpha.2',
  '@deepseek-ai/dsh-session-projection': '0.2.3-alpha.2',
  '@deepseek-ai/dsh-sandbox-policy': '0.2.3-alpha.2',
  zod: '4.6.7',
})
function invalid() {
  throw new Error('invalid')
}
function fixedFailure(mode) {
  process.stderr.write(`wsl-bridge-${mode}-failed\n`)
  process.exit(1)
}
function object(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid()
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) invalid()
  return value
}
function text(value, maximum = 4096) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum || value.includes('\0')) invalid()
  return value
}
function linuxPath(value) {
  text(value)
  if (!value.startsWith('/') || value.includes(String.fromCharCode(92)) || value.includes(String.fromCharCode(0))) invalid()
  const segments = value.split('/')
  if (segments[0] !== '' || segments.length < 2) invalid()
  for (const segment of segments.slice(1)) {
    if (segment === '' || segment === '.' || segment === '..') invalid()
    if (Array.from(segment).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) invalid()
  }
  return value
}
function identityName(value) {
  text(value, 256)
  if (value.trim() !== value || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) invalid()
  return value
}
function parsePayload(json, mode) {
  let value
  try { value = JSON.parse(json) } catch { invalid() }
  const keys = ['id', 'distribution', 'user', 'arch', 'uid', 'home', 'node', 'version', 'ssh']
  if (mode === 'install') keys.push('npmCli')
  else keys.push('treeSha256')
  const payload = object(value, keys)
  if (!/^[0-9a-f]{32}$/u.test(payload.id)) invalid()
  if (mode === 'launch' && !/^[0-9a-f]{64}$/u.test(payload.treeSha256)) invalid()
  identityName(payload.distribution)
  identityName(payload.user)
  if (payload.arch !== 'x64' && payload.arch !== 'arm64') invalid()
  if (!Number.isInteger(payload.uid) || payload.uid < 0) invalid()
  linuxPath(payload.home)
  linuxPath(payload.node)
  text(payload.version, 64)
  linuxPath(payload.ssh)
  if (mode === 'install') linuxPath(payload.npmCli)
  return payload
}
function extMagic(file) {
  return fs.statfsSync(file).type === EXT_MAGIC
}
function assertCanonicalFile(file, executable = true) {
  linuxPath(file)
  if (fs.realpathSync(file) !== path.normalize(file)) invalid()
  const stat = fs.statSync(file)
  if (!stat.isFile() || (executable && (stat.mode & 0o111) === 0) || !extMagic(file)) invalid()
}
function assertRuntimeFacts(payload) {
  if (process.platform !== 'linux' || process.arch !== payload.arch || process.version !== payload.version) invalid()
  const user = os.userInfo()
  if (user.uid !== payload.uid || user.username !== payload.user) invalid()
  if (process.getuid() !== payload.uid) invalid()
  if (process.env.WSL_DISTRO_NAME !== payload.distribution) invalid()
  if (fs.realpathSync(user.homedir) !== payload.home) invalid()
  if (!extMagic(payload.home)) invalid()
  if (fs.realpathSync(process.execPath) !== payload.node) invalid()
  assertCanonicalFile(payload.node)
  assertCanonicalFile(payload.ssh)
}
function assertPrivateDirectory(directory, device) {
  const stat = fs.lstatSync(directory)
  if (fs.realpathSync(directory) !== path.normalize(directory)) invalid()
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 || !extMagic(directory)
    || device !== undefined && stat.dev !== device) invalid()
  return stat.dev
}
function deploymentRoot(payload) {
  assertRuntimeFacts(payload)
  const parent = path.join(payload.home, '.dsh-wsl-bridge')
  const root = path.join(parent, payload.id)
  return { parent, root, homeDevice: fs.statSync(payload.home).dev }
}
function readBoundedStdin() {
  const chunks = []
  let total = 0
  for (;;) {
    const chunk = Buffer.alloc(65_536)
    const count = fs.readSync(0, chunk, 0, chunk.length, null)
    if (count === 0) break
    total += count
    if (total > MAX_STDIN) invalid()
    chunks.push(chunk.subarray(0, count))
  }
  return Buffer.concat(chunks).toString('utf8')
}
function sameDependencies(actual, expected) {
  const actualKeys = Object.keys(actual).sort()
  const expectedKeys = Object.keys(expected).sort()
  return actualKeys.length === expectedKeys.length
    && actualKeys.every((key, index) => key === expectedKeys[index] && actual[key] === expected[key])
}
function parseEnvelope() {
  let value
  try { value = JSON.parse(readBoundedStdin()) } catch { invalid() }
  const envelope = object(value, ['entry', 'packageJson', 'lockfile'])
  for (const key of ['entry', 'packageJson', 'lockfile']) text(envelope[key], MAX_STDIN)
  const manifest = JSON.parse(envelope.packageJson)
  if (manifest.name !== 'dsh-wsl-bridge-runtime' || manifest.version !== '1.0.0'
    || manifest.private !== true || manifest.type !== 'module'
    || manifest.dependencies === null || typeof manifest.dependencies !== 'object'
    || !sameDependencies(manifest.dependencies, EXPECTED_DEPENDENCIES)) invalid()
  const lock = JSON.parse(envelope.lockfile)
  if (lock.lockfileVersion !== 3 || lock.name !== 'dsh-wsl-bridge-runtime' || lock.version !== '1.0.0'
    || lock.packages === null || typeof lock.packages !== 'object'
    || lock.packages[''] === null || typeof lock.packages[''] !== 'object'
    || !sameDependencies(lock.packages[''].dependencies ?? {}, EXPECTED_DEPENDENCIES)) invalid()
  return envelope
}
function prepareFreshGeneration(parent, root, device) {
  try {
    fs.mkdirSync(parent, { mode: 0o700 })
  } catch (error) {
    if (error === null || typeof error !== 'object' || error.code !== 'EEXIST') throw error
  }
  assertPrivateDirectory(parent, device)
  if (fs.lstatSync(parent).isSymbolicLink()) invalid()
  fs.mkdirSync(root, { mode: 0o700 })
  assertPrivateDirectory(root, device)
}
function writeOwnerFile(file, contents) {
  fs.writeFileSync(file, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) invalid()
}
function npmPackagePath(root, name) {
  return path.join(root, 'node_modules', ...name.split('/'), 'package.json')
}
function inside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}
function assertInstalledPackages(root) {
  for (const [name, version] of Object.entries(EXPECTED_DEPENDENCIES)) {
    const file = npmPackagePath(root, name)
    if (!inside(root, file) || fs.realpathSync(file) !== path.normalize(file)) invalid()
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) invalid()
    let manifest
    try { manifest = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { invalid() }
    if (manifest.name !== name || manifest.version !== version) invalid()
  }
}
function hashFile(file, stat) {
  const size = stat.size
  const hash = createHash('sha256')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size
      || opened.uid !== stat.uid || opened.nlink !== stat.nlink || (opened.mode & 0o7777) !== (stat.mode & 0o7777)) invalid()
    const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, size)))
    let offset = 0
    while (offset < size) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset)
      if (count <= 0) invalid()
      hash.update(chunk.subarray(0, count))
      offset += count
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}
function scanTree(root, device) {
  const records = []
  let entries = 0
  let bytes = 0
  const visit = (absolute, relative) => {
    entries += 1
    if (entries > MAX_ENTRIES) invalid()
    const stat = fs.lstatSync(absolute)
    if (stat.uid !== process.getuid() || stat.dev !== device) invalid()
    const mode = stat.mode & 0o7777
    if (stat.isDirectory()) {
      if ((mode & 0o022) !== 0 || !extMagic(absolute)) invalid()
      records.push({ p: relative, t: 'd', m: mode })
      const names = fs.readdirSync(absolute).sort()
      for (const name of names) {
        if (name === '.' || name === '..' || name.includes('/') || name.includes(String.fromCharCode(0))) invalid()
        visit(path.join(absolute, name), relative === '' ? name : `${relative}/${name}`)
      }
      return
    }
    if (stat.isFile()) {
      if (stat.nlink !== 1 || (mode & 0o022) !== 0 || !extMagic(absolute)) invalid()
      bytes += stat.size
      if (bytes > MAX_BYTES) invalid()
      records.push({ p: relative, t: 'f', m: mode, s: stat.size, h: hashFile(absolute, stat) })
      return
    }
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(absolute)
      if (path.isAbsolute(target) || target.includes(String.fromCharCode(0))) invalid()
      const lexical = path.normalize(path.join(path.dirname(absolute), target))
      if (!inside(root, lexical)) invalid()
      const canonical = fs.realpathSync(lexical)
      if (canonical !== lexical || !inside(root, canonical) || !extMagic(canonical)) invalid()
      const targetStat = fs.statSync(canonical)
      if ((!targetStat.isFile() && !targetStat.isDirectory()) || targetStat.dev !== device) invalid()
      records.push({ p: relative, t: 'l', m: mode, target })
      return
    }
    invalid()
  }
  visit(root, '')
  records.sort((left, right) => left.p < right.p ? -1 : left.p > right.p ? 1 : 0)
  const hash = createHash('sha256')
  for (const record of records) hash.update(JSON.stringify(record)).update(String.fromCharCode(10))
  return hash.digest('hex')
}
function install(payload) {
  const envelope = parseEnvelope()
  const { parent, root, homeDevice } = deploymentRoot(payload)
  // `command -v npm` normally names a symlink into the npm package; resolve it
  // before the canonical-file proof so the documented onboarding path works.
  // The resolved target still has to be a regular, canonical ext4 file.
  const npmCli = fs.realpathSync(payload.npmCli)
  assertCanonicalFile(npmCli, false)
  prepareFreshGeneration(parent, root, homeDevice)
  writeOwnerFile(path.join(root, 'bridge.js'), envelope.entry)
  writeOwnerFile(path.join(root, 'package.json'), envelope.packageJson)
  writeOwnerFile(path.join(root, 'package-lock.json'), envelope.lockfile)
  // npm refuses one path as both user and global config; this empty file is the isolated globalconfig equivalent.
  writeOwnerFile(path.join(root, 'npm-globalconfig'), '')
  const before = fs.readFileSync(path.join(root, 'package-lock.json'))
  const result = spawnSync(process.execPath, [
    npmCli,
    'ci',
    '--ignore-scripts',
    '--include=optional',
    '--no-audit',
    '--no-fund',
    '--userconfig=/dev/null',
    `--globalconfig=${path.join(root, 'npm-globalconfig')}`,
  ], {
    cwd: root,
    env: { HOME: payload.home, PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10 * 60 * 1000,
    maxBuffer: 64 * 1024,
  })
  if (result.error !== undefined || result.status !== 0) invalid()
  if (!fs.readFileSync(path.join(root, 'package-lock.json')).equals(before)) invalid()
  assertInstalledPackages(root)
  const requireRuntime = createRequire(path.join(root, 'package.json'))
  const nodePtyEntry = fs.realpathSync(requireRuntime.resolve('node-pty'))
  if (!inside(root, nodePtyEntry) || typeof requireRuntime('node-pty').spawn !== 'function') invalid()
  const treeSha256 = scanTree(root, homeDevice)
  process.stdout.write(`${JSON.stringify({ id: payload.id, treeSha256 })}${String.fromCharCode(10)}`)
}
function launch(payload) {
  const { parent, root, homeDevice } = deploymentRoot(payload)
  assertPrivateDirectory(parent, homeDevice)
  assertPrivateDirectory(root, homeDevice)
  if (scanTree(root, homeDevice) !== payload.treeSha256) invalid()
  if (!/-microsoft-standard-WSL2$/iu.test(os.release())) invalid()
  const entry = path.join(root, 'bridge.js')
  const stat = fs.lstatSync(entry)
  if (!stat.isFile()) invalid()
  return import(pathToFileURL(entry).href)
}
function main() {
  const [, mode, json, ...extra] = process.argv
  if ((mode !== 'install' && mode !== 'launch') || typeof json !== 'string' || extra.length !== 0) invalid()
  const payload = parsePayload(json, mode)
  if (mode === 'install') {
    install(payload)
    return undefined
  }
  return launch(payload)
}
try {
  const outcome = main()
  if (outcome !== undefined && typeof outcome?.catch === 'function') {
    outcome.catch(() => fixedFailure('launch'))
  }
} catch {
  fixedFailure(process.argv[1] === 'launch' ? 'launch' : 'install')
}
