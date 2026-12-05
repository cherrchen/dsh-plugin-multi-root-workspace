/** One-shot encrypted Windows private-key conversion through the pinned
 * package Askpass artifact. The passphrase never reaches argv, stdout, stderr,
 * logs, or errors. */
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { CredentialError } from '../personal/credentials.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { withWindowsOneShotAskpass } from './windows-one-shot-askpass.ts'
import { windowsOpenSshCommands } from './windows-openssh.ts'

const KEY_NAME = /^\.dsh-key-[a-f0-9-]{36}$/u
const TIMEOUT_MS = 20_000

const importFailed = (): CredentialError => new CredentialError('credential-import-failed', 'the private key or passphrase was rejected')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

const identity = (state: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'> | undefined, other: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'> | undefined): boolean =>
  state !== undefined && other !== undefined && state.volumeSerial === other.volumeSerial && state.fileIndex === other.fileIndex

async function runKeygen(keyPath: string, cwd: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    let settled = false
    const child = spawn(windowsOpenSshCommands().keygen, ['-p', '-f', keyPath, '-N', ''], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      cwd,
      env,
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

/** Convert one pending encrypted key in place to an empty passphrase. */
export async function unlockWindowsPrivateKey(credentialRoot: string, keyPath: string, passphrase: string, assertCurrent: () => void): Promise<void> {
  const pendingKey = validateKeyPath(credentialRoot, keyPath)
  const secretBytes = validatePassphrase(passphrase)
  let keyFiles: WindowsPersonalFiles | undefined
  let failure: unknown
  try {
    keyFiles = openWindowsPersonalFiles(pendingKey)
    const keyBefore = keyFiles.fileState(pendingKey)
    if (keyBefore === undefined) throw importFailed()
    const proveKey = (): void => {
      try {
        assertCurrent()
      } catch {
        throw importFailed()
      }
      const current = keyFiles?.fileState(pendingKey)
      if (current === undefined || keyBefore === undefined || !sameWindowsPersonalFileState(keyBefore, current)) throw importFailed()
    }
    await withWindowsOneShotAskpass(credentialRoot, secretBytes, proveKey, async stage => {
      const code = await runKeygen(pendingKey, keyFiles!.parent, stage.env)
      if (code !== 0) throw importFailed()
      try {
        stage.assertConsumed()
      } catch {
        throw importFailed()
      }
      const keyAfter = keyFiles?.fileState(pendingKey)
      if (keyAfter === undefined || keyAfter.links !== 1 || keyBefore === undefined || !identity(keyBefore, keyAfter)) throw importFailed()
    })
  } catch (error) {
    failure = error instanceof CredentialError ? error : importFailed()
  } finally {
    secretBytes.fill(0)
  }
  try {
    keyFiles?.close()
  } catch {
    throw cleanupRequired()
  }
  if (failure !== undefined) throw failure
}
