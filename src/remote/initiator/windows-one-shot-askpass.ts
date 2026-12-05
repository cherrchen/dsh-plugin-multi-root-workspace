/** Protected one-shot staging for the pinned package Askpass artifact. The
 * secret itself never reaches argv; only the protected sibling path is in env. */
import { isUtf8 } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { CredentialError } from '../personal/credentials.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { readWindowsAskpassArtifact } from './windows-askpass-artifact.ts'
import { windowsOpenSshEnv } from './windows-openssh.ts'

const invalidSecret = (): CredentialError => new CredentialError('credential-kind-mismatch', 'the SSH login secret cannot be used by the one-shot Askpass transport')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

function askpassEnv(): NodeJS.ProcessEnv {
  const environment = windowsOpenSshEnv()
  for (const key of Object.keys(environment)) {
    const lower = key.toLowerCase()
    if (lower === 'devpath' || lower.startsWith('complus_') || lower.startsWith('coreclr_') || lower.startsWith('cor_') || lower.startsWith('dotnet_') || lower.startsWith('appdomain_manager_')) {
      delete environment[key]
    }
  }
  if (typeof process.env.SystemRoot === 'string' && process.env.SystemRoot.trim() !== '') environment.SystemRoot = process.env.SystemRoot
  if (typeof process.env.ProgramData === 'string' && process.env.ProgramData.trim() !== '') environment.ProgramData = process.env.ProgramData
  environment.LC_ALL = 'C'
  environment.SSH_ASKPASS_REQUIRE = 'force'
  environment.DISPLAY = 'dsh'
  return environment
}

function validateSecret(secret: Buffer): void {
  if (secret.length < 1 || secret.length > 4096 || !isUtf8(secret) || secret.includes(0) || secret.includes(10) || secret.includes(13)) throw invalidSecret()
}

function cleanupOne(files: WindowsPersonalFiles, path: string, state: WindowsFileState | undefined): boolean {
  try {
    const current = files.fileState(path)
    if (current === undefined) return true
    if (state === undefined || !sameWindowsPersonalFileState(state, current)) return false
    files.remove(path, state)
    return files.fileState(path) === undefined
  } catch {
    return false
  }
}

export interface WindowsOneShotAskpassStage {
  readonly env: NodeJS.ProcessEnv
  assertConsumed(): void
}

/** Stage exactly one protected secret for one fixed Askpass consumer. The
 * caller retains ownership of `secret` and must zero it. */
export async function withWindowsOneShotAskpass<T>(
  root: string,
  secret: Buffer,
  assertCurrent: () => void,
  use: (stage: WindowsOneShotAskpassStage) => Promise<T>,
): Promise<T> {
  validateSecret(secret)
  const credentialRoot = normalizeWindowsFilePath(root)
  const artifact = readWindowsAskpassArtifact()
  const id = randomBytes(16).toString('hex')
  const secrets = win32.join(credentialRoot, 'secrets')
  const exePath = win32.join(secrets, `.dsh-askpass-${id}.exe`)
  const secretPath = win32.join(secrets, `.dsh-askpass-${id}.secret`)
  const files = openWindowsPersonalFiles(exePath)
  let exeState: WindowsFileState | undefined
  let secretState: WindowsFileState | undefined
  let failure: unknown
  let completed = false
  let value: T | undefined
  try {
    files.writeBytes(exePath, artifact, false, null)
    exeState = files.fileState(exePath)
    if (exeState === undefined) throw invalidSecret()
    files.writeBytes(secretPath, secret, false, null)
    secretState = files.fileState(secretPath)
    if (secretState === undefined) throw invalidSecret()

    const prove = (): void => {
      assertCurrent()
      const currentExe = files.fileState(exePath)
      const currentSecret = files.fileState(secretPath)
      if (currentExe === undefined || currentSecret === undefined || exeState === undefined || secretState === undefined
        || !sameWindowsPersonalFileState(exeState, currentExe) || !sameWindowsPersonalFileState(secretState, currentSecret)) throw invalidSecret()
      const exeProof = files.readOptionalBytes(exePath, 64 * 1024)
      if (exeProof === undefined) throw invalidSecret()
      try {
        if (!exeProof.equals(artifact)) throw invalidSecret()
      } finally {
        exeProof.fill(0)
      }
      const secretProof = files.readOptionalBytes(secretPath, 4097)
      if (secretProof === undefined) throw invalidSecret()
      try {
        if (!secretProof.equals(secret)) throw invalidSecret()
      } finally {
        secretProof.fill(0)
      }
      const afterExe = files.fileState(exePath)
      const afterSecret = files.fileState(secretPath)
      if (afterExe === undefined || afterSecret === undefined || exeState === undefined || secretState === undefined
        || !sameWindowsPersonalFileState(exeState, afterExe) || !sameWindowsPersonalFileState(secretState, afterSecret)) throw invalidSecret()
    }
    prove()
    const env = askpassEnv()
    env.SSH_ASKPASS = exePath
    env.DSH_SSH_SECRET_FILE = secretPath
    const assertConsumed = (): void => {
      if (files.fileState(secretPath) !== undefined) throw invalidSecret()
      const currentExe = files.fileState(exePath)
      if (currentExe === undefined || exeState === undefined || !sameWindowsPersonalFileState(exeState, currentExe)) throw invalidSecret()
    }
    value = await use({ env, assertConsumed })
    completed = true
  } catch (error) {
    failure = error
  }

  let cleanupFailed = false
  if (!cleanupOne(files, secretPath, secretState)) cleanupFailed = true
  if (!cleanupOne(files, exePath, exeState)) cleanupFailed = true
  artifact.fill(0)
  try { files.close() } catch { cleanupFailed = true }
  if (cleanupFailed) throw cleanupRequired()
  if (!completed) throw failure
  return value as T
}
