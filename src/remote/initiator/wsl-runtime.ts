/**
 * Bounded runtime preflight: for an explicitly selected WSL distribution,
 * prove the operator-named Node and OpenSSH are canonical Linux executables
 * on the distribution's own native filesystem, the kernel is a stock WSL2
 * build, and the Node version satisfies the conservative floor.
 * It is not a Bridge deploy, protocol handshake, or capability grant — only
 * the selected distribution is started, only for the probe and `ssh -V`.
 * The ext4 filesystem requirement is intentionally conservative: Windows-
 * mounted trees (drvfs/9p) and WSL1 or custom kernels are unverified and
 * refuse rather than pass.
 */
import { execFile } from 'node:child_process'
import { TextDecoder } from 'node:util'
import { z } from 'zod'
import { windowsInitiatorIdentitySchema, type WindowsInitiatorIdentity } from './identity.ts'
import { isWslUserDistribution, parseWslDistributionVersion, parseWslDistributions, wslExecutable, wslExecArgs } from './wsl.ts'

/** A preflight refusal with a stable code the caller reports verbatim. */
export class WslRuntimeError extends Error {
  readonly code: 'wsl-probe-unavailable' | 'wsl-distribution-unavailable' | 'wsl-runtime-probe-failed' | 'wsl-runtime-invalid' | 'wsl-runtime-incompatible'

  constructor(code: 'wsl-probe-unavailable' | 'wsl-distribution-unavailable' | 'wsl-runtime-probe-failed' | 'wsl-runtime-invalid' | 'wsl-runtime-incompatible', message: string) {
    super(message)
    this.name = 'WslRuntimeError'
    this.code = code
  }
}

type RunWsl = (file: string, args: readonly string[]) => Promise<Uint8Array>

const runWsl: RunWsl = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024, encoding: 'buffer' }, (error, stdout) => error === null ? resolve(stdout) : reject(error)).stdin?.end()
})

const candidatePath = (value: string): boolean => value.length <= 4096
  && /^\/(?:[^/\p{Cc}\\]+\/)*[^/\p{Cc}\\]+$/u.test(value)
  && !value.split('/').some(segment => segment === '.' || segment === '..')

const linuxPath = z.string().refine(candidatePath)

const facts = z.object({
  platform: z.literal('linux'),
  arch: z.enum(['x64', 'arm64']),
  distro: z.string(),
  uid: z.number().int().nonnegative(),
  user: z.string(),
  home: linuxPath,
  node: linuxPath,
  version: z.string(),
  ssh: linuxPath,
  sshVersion: z.string().regex(/^OpenSSH_[0-9][^\r\n]{0,255}$/u),
  kernel: z.string().max(256),
}).strict()

export interface WslRuntimeFacts {
  readonly identity: Extract<WindowsInitiatorIdentity, { kind: 'wsl' }>
  readonly arch: 'x64' | 'arm64'
  readonly uid: number
  readonly home: string
  readonly node: string
  readonly version: string
  readonly ssh: string
  readonly sshVersion: string
  readonly kernel: string
}

/**
 * The conservative probe Node floor: the alpha.2 `engines` spelling
 * (`^24.22.3 || >=26.13.1`), not the global release contract.
 */
export function supportsWslNode(version: string): boolean {
  const match = /^v([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$/u.exec(version)
  if (match === null) return false
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3])
  return major === 24 && (minor > 22 || (minor === 22 && patch >= 3))
    || major > 26 || major === 26 && (minor > 13 || (minor === 13 && patch >= 1))
}

const PROBE = [
  "const { realpathSync, statfsSync } = require('node:fs')",
  "const { userInfo, release } = require('node:os')",
  "const { spawnSync } = require('node:child_process')",
  "const node = realpathSync(process.execPath), ssh = realpathSync(process.argv[1]), user = userInfo(), home = realpathSync(user.homedir)",
  "if (![node, ssh, home].every(path => statfsSync(path).type === 0xef53)) process.exit(2)",
  "const result = spawnSync(ssh, ['-V'], { encoding: 'utf8', timeout: 3000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'] })",
  "if (result.status !== 0) process.exit(2)",
  "process.stdout.write(JSON.stringify({ platform: process.platform, arch: process.arch, distro: process.env.WSL_DISTRO_NAME, uid: user.uid, user: user.username, home, node, version: process.version, ssh, sshVersion: result.stderr.trim(), kernel: release() }))",
].join('; ')

/**
 * Run the runtime preflight inside the explicitly selected distribution.
 * Only the named distribution is contacted — never a default or a fallback —
 * and only through quiet/verbose enumeration plus one `wsl --exec` probe. Facts are
 * schema-validated; no raw subprocess stderr or host path is reported.
 */
export async function probeWslRuntime(
  selection: { readonly distribution: string; readonly node: string; readonly ssh: string },
  run: RunWsl = runWsl,
): Promise<WslRuntimeFacts> {
  const { distribution, node, ssh } = selection
  if (run === runWsl && process.platform !== 'win32') {
    throw new WslRuntimeError('wsl-probe-unavailable', 'the WSL runtime preflight requires a native Windows host')
  }
  let wsl: string
  try {
    wsl = wslExecutable()
  } catch {
    throw new WslRuntimeError('wsl-probe-unavailable', 'the WSL executable is unavailable on this host')
  }
  if (!candidatePath(node) || !candidatePath(ssh)) {
    throw new WslRuntimeError('wsl-runtime-invalid', 'the selected runtime executables must be absolute Linux paths')
  }
  let installed: readonly string[]
  try {
    installed = parseWslDistributions(await run(wsl, ['--list', '--quiet']))
  } catch {
    throw new WslRuntimeError('wsl-probe-unavailable', 'cannot enumerate the installed WSL distributions')
  }
  if (!installed.includes(distribution) || !isWslUserDistribution(distribution)) {
    throw new WslRuntimeError('wsl-distribution-unavailable', 'the selected WSL distribution is not installed')
  }
  let version: 1 | 2
  try {
    version = parseWslDistributionVersion(await run(wsl, ['--list', '--verbose']), distribution)
  } catch {
    throw new WslRuntimeError('wsl-probe-unavailable', 'cannot determine the selected WSL distribution version')
  }
  if (version === 1) {
    throw new WslRuntimeError('wsl-runtime-incompatible', 'the selected WSL distribution does not provide a supported Linux runtime')
  }
  let args: string[]
  try {
    args = wslExecArgs(installed, distribution, [
      '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
      node, '-e', PROBE, '--', ssh,
    ])
  } catch {
    throw new WslRuntimeError('wsl-distribution-unavailable', 'the selected WSL distribution is not installed')
  }
  let output: Uint8Array
  try {
    output = await run(wsl, args)
  } catch {
    throw new WslRuntimeError('wsl-runtime-probe-failed', 'the selected WSL distribution could not run the runtime probe')
  }
  let result: z.infer<typeof facts>
  try {
    result = facts.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(output)))
  } catch {
    throw new WslRuntimeError('wsl-runtime-invalid', 'the selected WSL distribution did not report a valid Linux runtime')
  }
  const identity = windowsInitiatorIdentitySchema.safeParse({ kind: 'wsl', distribution: result.distro, user: result.user })
  if (result.distro !== distribution || !identity.success || identity.data.kind !== 'wsl') {
    throw new WslRuntimeError('wsl-runtime-invalid', 'the probed WSL runtime does not match the selected distribution')
  }
  const { distro: _distro, platform: _platform, user: _user, ...runtime } = result
  if (!/-microsoft-standard-WSL2$/iu.test(result.kernel) || !supportsWslNode(result.version)) {
    throw new WslRuntimeError('wsl-runtime-incompatible', 'the selected WSL distribution does not provide a supported Linux runtime')
  }
  return { identity: Object.freeze(identity.data), ...runtime }
}

/**
 * Read-only installed-distribution enumeration for the Settings picker.
 *
 * This is the same `--list --quiet` read the preflight already performs, but
 * it never contacts a distribution and never runs `--exec`. System-owned
 * distributions (`docker-desktop`, `rancher-desktop`, `podman-machine`) are
 * filtered out: they are not user Linux installations and the probe would
 * refuse them anyway. A host without WSL, or a failed read, throws the fixed
 * `wsl-probe-unavailable` code rather than returning a partial list.
 * @param run - subprocess seam; the default requires a native Windows host.
 * @returns the installed user distributions in WSL's own order.
 * @throws {WslRuntimeError} when the host cannot enumerate or the output is malformed.
 */
export async function enumerateWslDistributions(run: RunWsl = runWsl): Promise<readonly string[]> {
  if (run === runWsl && process.platform !== 'win32') {
    throw new WslRuntimeError('wsl-probe-unavailable', 'the WSL runtime preflight requires a native Windows host')
  }
  let wsl: string
  try {
    wsl = wslExecutable()
  } catch {
    throw new WslRuntimeError('wsl-probe-unavailable', 'the WSL executable is unavailable on this host')
  }
  let installed: readonly string[]
  try {
    installed = parseWslDistributions(await run(wsl, ['--list', '--quiet']))
  } catch {
    throw new WslRuntimeError('wsl-probe-unavailable', 'cannot enumerate the installed WSL distributions')
  }
  return Object.freeze(installed.filter(isWslUserDistribution))
}
