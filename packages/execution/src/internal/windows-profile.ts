/**
 * Windows runner argv and capability identity. Pure string work, no Win32
 * calls at module load; the standalone runner is resolved when a real Windows
 * launch is requested.
 */

import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DialectUnrecognizedError } from './errors.ts'

export const MAX_WINDOWS_DENY_ROOTS = 256

export function assertWindowsDenyCapacity(count: number): void {
  if (!Number.isInteger(count) || count < 1 || count > MAX_WINDOWS_DENY_ROOTS) {
    throw new DialectUnrecognizedError(
      `Windows ambient restriction requires 1–${MAX_WINDOWS_DENY_ROOTS} deny roots including the protected DSH home; got ${count}. `
      + 'Reduce the registered restrictions before launching; no deny roots were dropped',
    )
  }
}

export function windowsCanonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

export function isWindowsNetworkOrDevicePath(path: string): boolean {
  return /^[\\/]{2}/u.test(path)
}

export function workspaceScopeSid(roots: readonly string[]): string {
  const paths = [...new Set(roots.map(root => root.toLowerCase()))].sort()
  const hash = createHash('sha256').update('dsh-multi-root-workspace\0').update(JSON.stringify(paths)).digest()
  const words = [0, 4, 8, 12].map(offset => (hash.readUInt32LE(offset) % (2 ** 30 - 1)) + 1)
  return `S-1-4-${words.join('-')}-2`
}

export function rootDenySid(root: string): string {
  const hash = createHash('sha256').update('dsh-multi-root-deny\0').update(root.toLowerCase()).digest()
  const words = [0, 4, 8, 12].map(offset => (hash.readUInt32LE(offset) % (2 ** 30 - 1)) + 1)
  return `S-1-4-${words.join('-')}-3`
}

export interface WindowsProfile {
  workspace: string
  temp: string
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  additionalRoots: string[]
  deniedRoots: string[]
  upstreamRunner?: string
  protectedHome?: string
  writeSid?: string
  tempWriteSid?: string
}

export function parseWindowsProfile(args: readonly string[], allowAdditional = false): WindowsProfile {
  const fields = new Map<string, string>()
  const additionalRoots: string[] = []
  const deniedRoots: string[] = []
  let upstreamRunner: string | undefined
  let protectedHome: string | undefined
  const known = new Set(['--workspace', '--temp', '--mode', '--write-sid', '--temp-write-sid'])
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (key === undefined || value === undefined || value === '') throw new DialectUnrecognizedError('Windows ACL profile has a missing value')
    if (allowAdditional && key === '--additional-root') { additionalRoots.push(value); continue }
    if (allowAdditional && key === '--deny-root') { deniedRoots.push(value); continue }
    if (allowAdditional && key === '--upstream-runner') {
      if (upstreamRunner !== undefined) throw new DialectUnrecognizedError('Windows ACL profile repeats --upstream-runner')
      upstreamRunner = value
      continue
    }
    if (allowAdditional && key === '--protected-home') {
      if (protectedHome !== undefined) throw new DialectUnrecognizedError('Windows ACL profile repeats --protected-home')
      protectedHome = value
      continue
    }
    if (!known.has(key) || fields.has(key)) throw new DialectUnrecognizedError(`Windows ACL profile has unknown or duplicate flag ${key}`)
    fields.set(key, value)
  }
  if (allowAdditional && upstreamRunner === undefined) throw new DialectUnrecognizedError('Windows multi-root runner requires --upstream-runner')
  if (upstreamRunner !== undefined && (!isAbsolute(upstreamRunner) || !existsSync(upstreamRunner) || !statSync(upstreamRunner).isFile())) {
    throw new DialectUnrecognizedError(`--upstream-runner is not an absolute existing file: ${upstreamRunner}`)
  }
  const workspace = fields.get('--workspace')
  const temp = fields.get('--temp')
  const mode = fields.get('--mode')
  if (workspace === undefined || temp === undefined || (mode !== 'workspace-write' && mode !== 'read-only' && !(allowAdditional && mode === 'danger-full-access'))) {
    throw new DialectUnrecognizedError('Windows multi-root requires --workspace, --temp, and --mode read-only or workspace-write')
  }
  if (mode === 'danger-full-access'
    ? deniedRoots.length === 0 || additionalRoots.length > 0 || fields.has('--write-sid') || fields.has('--temp-write-sid')
    : deniedRoots.length > 0) {
    throw new DialectUnrecognizedError('Windows ambient restriction requires deny roots only, without write grants or capability SIDs')
  }
  if (allowAdditional && mode === 'read-only' && additionalRoots.length === 0) {
    throw new DialectUnrecognizedError('Windows multi-root read-only requires at least one --additional-root')
  }
  const writeSid = fields.get('--write-sid')
  const tempWriteSid = fields.get('--temp-write-sid')
  if ((writeSid === undefined) !== (tempWriteSid === undefined)) throw new DialectUnrecognizedError('Windows ACL profile requires both capability SIDs or neither')
  if (protectedHome !== undefined
    && (mode !== 'danger-full-access' || !win32.isAbsolute(protectedHome)
      || !deniedRoots.some(root => root.toLowerCase() === protectedHome!.toLowerCase()))) {
    throw new DialectUnrecognizedError('--protected-home must be an absolute member of the deny roots on a standalone danger-full-access profile')
  }
  return {
    workspace,
    temp,
    mode,
    additionalRoots,
    deniedRoots,
    ...(upstreamRunner === undefined ? {} : { upstreamRunner }),
    ...(protectedHome === undefined ? {} : { protectedHome }),
    ...(writeSid === undefined ? {} : { writeSid }),
    ...(tempWriteSid === undefined ? {} : { tempWriteSid }),
  }
}

/**
 * Resolve the standalone runner emitted beside the package sources. Source
 * layout (`src/internal`) and built layout (`lib/internal`) both map to
 * `lib/windows-runner.js`.
 */
export function windowsRunnerPath(): string {
  return fileURLToPath(new URL('../../lib/windows-runner.js', import.meta.url))
}

function windowsContained(candidate: string, root: string): boolean {
  const normalize = (path: string): string => path.replaceAll('/', '\\').replace(/\\+$/u, '').toLowerCase()
  const target = normalize(candidate)
  const base = normalize(root)
  return target === base || target.startsWith(`${base}\\`)
}

export function restrictWindowsProfile(
  profile: readonly string[],
  deniedRoots: readonly string[],
  protectedHome?: string,
  runnerPath: string = windowsRunnerPath(),
): string[] {
  assertWindowsDenyCapacity(deniedRoots.length)
  if (profile.length < 2 || profile[0] === undefined || profile[1]?.startsWith('--')) {
    throw new DialectUnrecognizedError('Windows ACL runner invocation is not [node, runner, ...flags]')
  }
  const parsed = parseWindowsProfile(profile.slice(2))
  if (deniedRoots.length === 0) throw new DialectUnrecognizedError('Windows ambient restriction requires at least one deny root')
  for (const root of [parsed.workspace, ...deniedRoots]) {
    if (isWindowsNetworkOrDevicePath(root)) throw new DialectUnrecognizedError(`Windows ACL confinement cannot cover network or device paths: ${root}`)
  }
  const label = protectedHome !== undefined && deniedRoots.some(root => root.toLowerCase() === protectedHome.toLowerCase())
    ? ['--protected-home', protectedHome]
    : []
  return [profile[0], runnerPath,
    '--upstream-runner', profile[1]!, '--workspace', parsed.workspace, '--temp', parsed.temp,
    '--mode', 'danger-full-access', ...deniedRoots.flatMap(root => ['--deny-root', root]), ...label]
}

export function widenWindowsProfile(
  profile: readonly string[],
  roots: readonly string[],
  deniedRoots: readonly string[],
  primaryRoot?: string,
  runnerPath: string = windowsRunnerPath(),
): string[] {
  if (profile.length < 2 || profile[0] === undefined || profile[1]?.startsWith('--')) throw new DialectUnrecognizedError('Windows ACL runner invocation is not [node, runner, ...flags]')
  const parsed = parseWindowsProfile(profile.slice(2))
  for (const root of [parsed.workspace, ...roots]) {
    if (isWindowsNetworkOrDevicePath(root)) throw new DialectUnrecognizedError(`Windows ACL confinement cannot cover network or device paths: ${root}`)
  }
  if (primaryRoot !== undefined && windowsCanonicalPath(parsed.workspace) !== primaryRoot) throw new DialectUnrecognizedError('Windows ACL profile workspace does not match the policy root')
  {
    const granted = parsed.mode === 'workspace-write' ? [parsed.workspace, parsed.temp, ...roots] : roots
    const covered = deniedRoots.filter(root => granted.some(target =>
      windowsContained(root, target) || windowsContained(target, root)))
    if (covered.length > 0) {
      throw new DialectUnrecognizedError(
        `Windows ACL cannot deny [${covered.join(', ')}] inside a writable grant — the restricted-token model only grants`,
      )
    }
  }
  if (roots.length === 0) return [...profile]
  return [
    profile[0],
    runnerPath,
    '--upstream-runner', profile[1]!,
    ...profile.slice(2),
    ...roots.flatMap(root => ['--additional-root', root]),
  ]
}

export function isWindowsProfile(args: readonly string[]): boolean {
  return args.includes('--mode') && args.includes('--workspace') && args.includes('--temp')
}
