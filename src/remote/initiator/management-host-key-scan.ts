/** Fixed management-plane host-key scan parser shared by the Windows native and WSL guest backends. */
import { isIP } from 'node:net'
import type { ExecFile } from '../personal/credentials.ts'
import { RemoteOperationError, type ScannedHostKey } from '../personal/operations.ts'

const SCAN_OUTPUT_LIMIT = 128 * 1024
const LINE_LIMIT = 16_384
const KEY_LIMIT = 16
const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/u
const keyTypePattern = /^(?:ssh-|ecdsa-|sk-)[\w@.-]+$/u
const publicKeyPattern = /^[A-Za-z0-9+/]+={0,2}$/u

export const validManagementHost = (hostname: string): boolean =>
  isIP(hostname) !== 0 || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname)

const failure = (): RemoteOperationError =>
  new RemoteOperationError('host-key-scan-failed', 'OpenSSH could not obtain a usable SSH host key')

/**
 * Scan one validated target with fixed OpenSSH argv and return only confirmed
 * direct host-key lines. Raw stderr, argv and key input never enter errors.
 */
export async function scanManagementHostKeys(
  exec: ExecFile, hostname: string, port: number, signal: AbortSignal,
): Promise<readonly ScannedHostKey[]> {
  if (!validManagementHost(hostname) || !Number.isInteger(port) || port < 1 || port > 65535) throw failure()
  try {
    signal.throwIfAborted()
    const lookup = port === 22 ? hostname : `[${hostname}]:${port}`
    const wanted = lookup.toLowerCase()
    const { stdout } = await exec('ssh-keyscan', ['-T', '5', '-p', String(port), hostname], { timeoutMs: 15_000 })
    signal.throwIfAborted()
    if (stdout.length > SCAN_OUTPUT_LIMIT) throw failure()
    const candidates = new Map<string, string>()
    for (const rawLine of stdout.split(/\r?\n/u)) {
      const raw = rawLine.trim()
      if (raw === '' || raw.startsWith('#')) continue
      const parts = raw.split(/\s+/u)
      const [target, type, key] = parts
      if (parts.length !== 3 || target === undefined || type === undefined || key === undefined) continue
      if (target.toLowerCase() !== wanted) continue
      if (raw.length > LINE_LIMIT || !keyTypePattern.test(type) || !publicKeyPattern.test(key)) throw failure()
      const line = `${lookup} ${type} ${key}`
      candidates.set(`${lookup} ${type} ${key}`, line)
      if (candidates.size > KEY_LIMIT) throw failure()
    }
    if (candidates.size === 0) throw failure()
    const keys: ScannedHostKey[] = []
    for (const line of candidates.values()) {
      signal.throwIfAborted()
      const printed = await exec('ssh-keygen', ['-lf', '-'], { input: `${line}\n`, timeoutMs: 2_000 })
      signal.throwIfAborted()
      const fingerprint = printed.stdout.split(/\s+/u).find(part => fingerprintPattern.test(part))
      if (fingerprint === undefined) continue
      const type = line.split(/\s+/u)[1]
      if (type === undefined) throw failure()
      keys.push({ type, fingerprint, line })
    }
    if (keys.length === 0) throw failure()
    return keys
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof RemoteOperationError && error.code === 'host-key-scan-failed') throw error
    throw failure()
  }
}
