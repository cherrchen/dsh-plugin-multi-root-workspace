/** Windows managed OpenSSH config and known_hosts writers: protected derived files only. */
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, openWindowsFileDirectory, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { ManifestError } from '../manifest.ts'
import { SshEnvironmentError } from '../ssh-environment.ts'
import type { PersonalConfig, PersonalEnvironment } from './config.ts'
import { managedHostAlias } from './ssh-files.ts'
import { openWindowsPersonalFiles } from './windows-config-file.ts'

const invalidTarget = (): ManifestError => new ManifestError('personal-config-invalid', 'the managed SSH target is invalid')
const unsafeRoot = (): ManifestError => new ManifestError('manifest-untrusted', 'the Windows personal store requires a protected local NTFS directory')

const checkedRoot = (root: string): string => {
  try {
    return normalizeWindowsFilePath(root)
  } catch {
    throw unsafeRoot()
  }
}

export function windowsSshConfigPathArgument(path: string): string {
  let normalized: string
  try {
    normalized = normalizeWindowsFilePath(path).replaceAll('\\', '/')
  } catch {
    throw unsafeRoot()
  }
  if (/[%$\p{Cc}"]/u.test(normalized)) throw unsafeRoot()
  return `"${normalized}"`
}

function checkTarget(hostname: string, port: number): void {
  if (hostname.includes('%') || (isIP(hostname) === 0 && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidTarget()
  }
}

/** Read an existing ordinary user config through a pinned plain-file handle. Reparse, hard-linked, absent, shifting, or overlarge input is empty. */
export function readWindowsUserSshConfig(home = homedir()): string {
  try {
    const directory = openWindowsFileDirectory(win32.join(normalizeWindowsFilePath(home), '.ssh'))
    try {
      const source = directory.openRead('config')
      try {
        const before = source.state()
        const { size } = before
        if (size > 1024n * 1024n) return ''
        const bytes = Buffer.alloc(Number(size))
        for (let offset = 0; offset < bytes.length;) {
          const count = source.read(bytes.subarray(offset), offset)
          if (count === 0) return ''
          offset += count
        }
        source.assertAt('config')
        const after = source.state()
        if (after.size !== size || after.links !== 1 || after.lastWrite !== before.lastWrite || after.change !== before.change) return ''
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } finally { source.close() }
    } finally { directory.close() }
  } catch { return '' }
}

/** The one exact managed Include spelling shared by installation and status. */
export function windowsManagedIncludeLine(credentialRoot: string): string {
  const path = win32.join(checkedRoot(credentialRoot), 'ssh_config')
  return `Include ${windowsSshConfigPathArgument(path)}`
}

/** Syntactic leading-Include check: only lines before the first Host/Match can authorize the managed file. */
export function isLeadingManagedInclude(text: string, include: string): boolean {
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === include) return true
    if (/^(host|match)\s/iu.test(line)) break
  }
  return false
}

/** This is a syntactic status check, not a runtime authorization proof. */
export function windowsSshConfigLinked(credentialRoot: string, readUserConfig = readWindowsUserSshConfig): boolean {
  try {
    const path = win32.join(checkedRoot(credentialRoot), 'ssh_config')
    const files = openWindowsPersonalFiles(path)
    try { if (files.fileState(path) === undefined) return false }
    finally { files.close() }
    if (isLeadingManagedInclude(readUserConfig(), windowsManagedIncludeLine(credentialRoot))) return true
  } catch { /* not linked to a usable protected file */ }
  return false
}

/** The exact managed ssh_config payload, pure so writers and read-only proofs share one derivation. */
export function windowsSshConfigText(config: PersonalConfig, credentialRoot: string): string {
  const root = checkedRoot(credentialRoot)
  const knownHosts = windowsSshConfigPathArgument(win32.join(root, 'known_hosts'))
  const blocks = config.environments.flatMap(environment => {
    if (environment.credential.kind !== 'managed') return []
    const { hostname, user, port } = environment.endpoint
    const id = environment.credential.accessKeyId ?? environment.credential.credentialId
    const alias = managedHostAlias(environment.environmentId)
    checkTarget(hostname, port)
    if (!/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}$/u.test(user) || !/^dsh-[a-z0-9][a-z0-9-]{2,62}$/u.test(alias) || !/^[0-9a-f]{12}$/u.test(id)) throw invalidTarget()
    return [
      `Host ${alias}`,
      `  HostName ${hostname}`,
      `  Port ${port}`,
      `  User ${user}`,
      `  IdentityFile ${windowsSshConfigPathArgument(win32.join(root, 'keys', id))}`,
      '  IdentitiesOnly yes',
      '  IdentityAgent none',
      `  UserKnownHostsFile ${knownHosts}`,
      '  GlobalKnownHostsFile none',
      '  StrictHostKeyChecking yes',
      '  BatchMode yes',
      '  ForwardAgent no',
      '  UpdateHostKeys no',
      '',
    ]
  })
  return ['# Managed by @dsh-electron/dsh-plugin-multi-root-workspace', ...blocks, ''].join('\n')
}

/** Regenerate the managed ssh_config. The caller holds the personal management transaction lease. */
export function renderWindowsSshConfig(config: PersonalConfig, credentialRoot: string): void {
  const root = checkedRoot(credentialRoot)
  const path = win32.join(root, 'ssh_config')
  const files = openWindowsPersonalFiles(path)
  try {
    files.writeBytes(path, Buffer.from(windowsSshConfigText(config, root)))
  } finally {
    files.close()
  }
}

const managedFilesUnverifiable = (): SshEnvironmentError =>
  new SshEnvironmentError('host-identity-unverifiable', 'the managed SSH files could not be verified')
const directoryListingFailed = (): SshEnvironmentError =>
  new SshEnvironmentError('remote-path-listing-failed', 'the SSH directory listing could not be completed')

/**
 * Read-only proof that the derived managed files still exactly authorize this
 * environment: config bytes match the current personal config, known_hosts is
 * a protected file, and the selected key exists as a protected file. No key
 * bytes are read and nothing is written.
 */
export function proveWindowsManagedSshFiles(config: PersonalConfig, environment: PersonalEnvironment, credentialRoot: string): { configFile: string; knownHostsFile: string; stamp: string } {
  if (environment.credential.kind !== 'managed') throw managedFilesUnverifiable()
  const root = checkedRoot(credentialRoot)
  const path = win32.join(root, 'ssh_config')
  const knownHosts = win32.join(root, 'known_hosts')
  const id = environment.credential.accessKeyId ?? environment.credential.credentialId
  const keyPath = win32.join(root, 'keys', id)
  const stampState = (state: WindowsFileState): Record<string, string> => ({
    volumeSerial: String(state.volumeSerial),
    fileIndex: String(state.fileIndex),
    lastWrite: String(state.lastWrite),
    change: String(state.change),
    size: String(state.size),
    links: String(state.links),
  })
  let configState: WindowsFileState | undefined
  let knownHostsState: WindowsFileState | undefined
  let keyState: WindowsFileState | undefined
  try {
    const expected = windowsSshConfigText(config, root)
    const files = openWindowsPersonalFiles(path)
    try {
      configState = files.fileState(path)
      if (configState === undefined) throw managedFilesUnverifiable()
      if (files.readOptional(path) !== expected) throw managedFilesUnverifiable()
      const after = files.fileState(path)
      if (after === undefined || JSON.stringify(stampState(after)) !== JSON.stringify(stampState(configState))) throw managedFilesUnverifiable()
      knownHostsState = files.fileState(knownHosts)
      if (knownHostsState === undefined) throw managedFilesUnverifiable()
    } finally {
      files.close()
    }
  } catch (error) {
    if (error instanceof SshEnvironmentError) throw error
    throw managedFilesUnverifiable()
  }
  try {
    const keys = openWindowsPersonalFiles(keyPath)
    try {
      keyState = keys.fileState(keyPath)
      if (keyState === undefined) throw directoryListingFailed()
    } finally {
      keys.close()
    }
  } catch (error) {
    if (error instanceof SshEnvironmentError) throw error
    throw managedFilesUnverifiable()
  }
  const stamp = JSON.stringify({ config: stampState(configState), knownHosts: stampState(knownHostsState), key: stampState(keyState) })
  return { configFile: path, knownHostsFile: knownHosts, stamp }
}

/** Replace one target's confirmed host keys. The caller holds the personal management transaction lease. */
export function recordWindowsKnownHost(credentialRoot: string, hostname: string, port: number, lines: readonly string[]): void {
  const root = checkedRoot(credentialRoot)
  checkTarget(hostname, port)
  const lookup = port === 22 ? hostname : `[${hostname}]:${port}`
  const lookupKey = lookup.toLowerCase()
  if (lines.length === 0 || lines.some(line => {
    const fields = line.split(' ')
    return /[\p{Cc}]/u.test(line) || fields.length !== 3 || fields[0]?.toLowerCase() !== lookupKey || !/^(?:ssh-|ecdsa-|sk-)[\w@.-]+$/u.test(fields[1] ?? '') || !/^[A-Za-z0-9+/]+={0,2}$/u.test(fields[2] ?? '')
  })) throw new ManifestError('host-identity-unverifiable', 'the confirmed host key lines do not match their target')
  const path = win32.join(root, 'known_hosts')
  const files = openWindowsPersonalFiles(path)
  try {
    const kept = (files.readOptional(path) ?? '').split(/\r?\n/u).filter(line => line.trim() !== '' && line.split(/\s+/u, 1)[0]?.toLowerCase() !== lookupKey)
    files.writeBytes(path, Buffer.from([...kept, ...new Set(lines), ''].join('\n')))
  } finally {
    files.close()
  }
}
