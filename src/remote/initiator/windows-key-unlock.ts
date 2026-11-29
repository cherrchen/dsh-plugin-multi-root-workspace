/** One-shot encrypted Windows private-key conversion through the pinned
 * package Askpass artifact. The passphrase never reaches argv, stdout, stderr,
 * logs, or errors. */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { CredentialError } from '../personal/credentials.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { readWindowsAskpassArtifact } from './windows-askpass-artifact.ts'
import { windowsOpenSshCommands, windowsOpenSshEnv } from './windows-openssh.ts'

const KEY_NAME = /^\.dsh-key-[a-f0-9-]{36}$/u
const TIMEOUT_MS = 20_000

const importFailed = (): CredentialError => new CredentialError('credential-import-failed', 'the private key or passphrase was rejected')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

const identity = (state: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'> | undefined, other: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'> | undefined): boolean =>
  state !== undefined && other !== undefined && state.volumeSerial === other.volumeSerial && state.fileIndex === other.fileIndex

function filteredUnlockEnv(): NodeJS.ProcessEnv {
  const environment = windowsOpenSshEnv()
  for (const key of Object.keys(environment)) {
    const lower = key.toLowerCase()
    if (lower === 'devpath' || lower.startsWith('complus_') || lower.startsWith('coreclr_') || lower.startsWith('cor_') || lower.startsWith('dotnet_') || lower.startsWith('appdomain_manager_')) {
      delete environment[key]
    }
  }
  if (typeof process.env.SystemRoot === 'string' && process.env.SystemRoot.trim() !== '') environment.SystemRoot = process.env.SystemRoot
  if (typeof process.env.ProgramData === 'string' && process.env.ProgramData.trim() !== '') environment.ProgramData = process.env.ProgramData
  return environment
}

async function runKeygen(keyPath: string, cwd: string, stagedExe: string, stagedSecret: string): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    let settled = false
    const child = spawn(windowsOpenSshCommands().keygen, ['-p', '-f', keyPath, '-N', ''], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      cwd,
      env: {
        ...filteredUnlockEnv(),
        LC_ALL: 'C',
        SSH_ASKPASS: stagedExe,
        SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: 'dsh',
        DSH_SSH_SECRET_FILE: stagedSecret,
      },
    })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* close decides the fixed outcome */ }
    }, TIMEOUT_MS)
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(code)
    })
  })
}

function validatePassphrase(passphrase: string): Buffer {
  if (passphrase.length === 0 || passphrase.length > 1024 || /[\r\n\0]/u.test(passphrase)) throw importFailed()
  const bytes = Buffer.from(passphrase, 'utf8')
  if (bytes.length === 0 || bytes.length > 4096) {
    bytes.fill(0)
    throw importFailed()
  }
  return bytes
}

function validateKeyPath(credentialRoot: string, keyPath: string): string {
  let root: string
  let key: string
  try {
    root = normalizeWindowsFilePath(credentialRoot)
    key = normalizeWindowsFilePath(keyPath)
  } catch {
    throw importFailed()
  }
  const keys = win32.join(root, 'keys')
  const name = win32.basename(key)
  if (!KEY_NAME.test(name) || win32.dirname(key).toLowerCase() !== keys.toLowerCase()) throw importFailed()
  return key
}

function cleanupOne(files: WindowsPersonalFiles, path: string, state: WindowsFileState | undefined): boolean {
  try {
    const current = files.fileState(path)
    if (current === undefined) return true
    if (!identity(state, current)) return false
    files.remove(path, state)
    return files.fileState(path) === undefined
  } catch {
    return false
  }
}

/** Convert one pending encrypted key in place to an empty passphrase. */
export async function unlockWindowsPrivateKey(credentialRoot: string, keyPath: string, passphrase: string, assertCurrent: () => void): Promise<void> {
  const pendingKey = validateKeyPath(credentialRoot, keyPath)
  const secretBytes = validatePassphrase(passphrase)
  let keyFiles: WindowsPersonalFiles | undefined
  let secretFiles: WindowsPersonalFiles | undefined
  let keyBefore: WindowsFileState | undefined
  let exeState: WindowsFileState | undefined
  let secretState: WindowsFileState | undefined
  let stagedExe = ''
  let stagedSecret = ''
  let failure: unknown
  try {
    keyFiles = openWindowsPersonalFiles(pendingKey)
    keyBefore = keyFiles.fileState(pendingKey)
    if (keyBefore === undefined) throw importFailed()

    const artifact = readWindowsAskpassArtifact()
    const id = randomBytes(16).toString('hex')
    const secrets = win32.join(normalizeWindowsFilePath(credentialRoot), 'secrets')
    stagedExe = win32.join(secrets, `.dsh-askpass-${id}.exe`)
    stagedSecret = win32.join(secrets, `.dsh-askpass-${id}.secret`)
    secretFiles = openWindowsPersonalFiles(stagedExe)
    secretFiles.writeBytes(stagedExe, artifact, false, null)
    exeState = secretFiles.fileState(stagedExe)
    if (exeState === undefined) throw importFailed()
    secretFiles.writeBytes(stagedSecret, secretBytes, false, null)
    secretBytes.fill(0)
    secretState = secretFiles.fileState(stagedSecret)
    if (secretState === undefined) throw importFailed()

    try {
      assertCurrent()
    } catch {
      throw importFailed()
    }
    const immediateKey = keyFiles.fileState(pendingKey)
    const immediateExe = secretFiles.fileState(stagedExe)
    const immediateSecret = secretFiles.fileState(stagedSecret)
    if (immediateKey === undefined || !sameWindowsPersonalFileState(keyBefore, immediateKey)
      || !identity(exeState, immediateExe) || !identity(secretState, immediateSecret)) throw importFailed()
    const exeProof = secretFiles.readOptionalBytes(stagedExe, 64 * 1024)
    if (exeProof === undefined || !exeProof.equals(artifact)) {
      exeProof?.fill(0)
      throw importFailed()
    }
    exeProof.fill(0)

    const code = await runKeygen(pendingKey, keyFiles.parent, stagedExe, stagedSecret)
    const keyAfter = keyFiles.fileState(pendingKey)
    const exeAfter = secretFiles.fileState(stagedExe)
    const secretAfter = secretFiles.fileState(stagedSecret)
    if (code !== 0 || secretAfter !== undefined || keyAfter === undefined || keyAfter.links !== 1 || exeState === undefined || exeAfter === undefined
      || !identity(keyBefore, keyAfter) || !sameWindowsPersonalFileState(exeState, exeAfter)) throw importFailed()
  } catch (error) {
    failure = error instanceof CredentialError ? error : importFailed()
  } finally {
    secretBytes.fill(0)
  }

  let cleanupFailed = false
  if (secretFiles !== undefined) {
    if (stagedSecret !== '' && !cleanupOne(secretFiles, stagedSecret, secretState)) cleanupFailed = true
    if (stagedExe !== '' && !cleanupOne(secretFiles, stagedExe, exeState)) cleanupFailed = true
  }
  try { secretFiles?.close() } catch { cleanupFailed = true }
  try { keyFiles?.close() } catch { cleanupFailed = true }
  if (cleanupFailed) throw cleanupRequired()
  if (failure !== undefined) throw failure
}
