/**
 * Personal custody credential root (ADR-0049 §2): `<credentialRoot>` 0700,
 * `credentials.json` metadata 0600, `keys/<id>` 0600 + `keys/<id>.pub` 0644,
 * `secrets/<id>` 0600. No function ever returns private key or password
 * material — `list()` answers metadata only.
 */
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from '../../registry-lease.ts'

/** External command seam — every ssh-keygen call is injectable for tests. */
export type ExecFile = (file: string, args: readonly string[], options?: { input?: string; env?: Record<string, string>; timeoutMs?: number }) => Promise<{ stdout: string; stderr: string }>

export class CredentialError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'CredentialError'
  }
}

export interface CredentialView {
  readonly id: string
  readonly label: string
  readonly kind: 'key' | 'password'
  readonly publicKey?: string | undefined
  readonly fingerprint?: string | undefined
  readonly createdAt: string
  /** Set on auto-generated per-environment access keys; the UI groups them. */
  readonly purpose?: 'access-key' | undefined
  readonly environmentId?: string | undefined
}

interface CredentialRecord extends CredentialView {
  readonly secretFile?: string | undefined
}

const newId = (): string => randomBytes(6).toString('hex')

/**
 * Open (and create) the credential root. Refuses `credential-root-unsafe`
 * when it exists but is not owned by the current uid or is group/other
 * accessible.
 */
export class CredentialStore {
  constructor(readonly root: string, private readonly exec: ExecFile = defaultExec) {
    if (typeof process.getuid !== 'function') throw new CredentialError('credential-root-unsafe', 'credential protection checks require a POSIX host')
    const uid = process.getuid()
    if (existsSync(root)) {
      const info = lstatSync(root)
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077) !== 0) {
        throw new CredentialError('credential-root-unsafe', `the credential root "${root}" must be a real directory owned by the current user with mode 0700`)
      }
    } else {
      mkdirSync(root, { recursive: true, mode: 0o700 })
    }
    for (const sub of ['keys', 'secrets']) {
      const dir = join(root, sub)
      if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
    }
  }

  private recordsPath(): string { return join(this.root, 'credentials.json') }

  private records(): CredentialRecord[] {
    if (!existsSync(this.recordsPath())) return []
    const data = JSON.parse(readFileSync(this.recordsPath(), 'utf8')) as unknown
    return Array.isArray(data) ? data as CredentialRecord[] : []
  }

  private save(records: readonly CredentialRecord[]): void {
    writeFileSync(this.recordsPath(), JSON.stringify(records, null, 2), { mode: 0o600 })
  }

  /**
   * Serialize a read-modify-write of credentials.json through the same kernel
   * lease the personal config stores use (ADR-0007), so two Host processes
   * cannot lose each other's records.
   */
  private async mutateRecords(edit: (records: CredentialRecord[]) => CredentialRecord[]): Promise<void> {
    let lease: RegistryAuthorityLease
    try {
      lease = await RegistryAuthorityLease.acquire(`${this.recordsPath()}.lock`)
    } catch (error) {
      if (error instanceof RegistryLeaseContendedError) {
        throw new CredentialError('credential-store-busy', 'the credential store is being written by another process; retry')
      }
      throw error
    }
    try {
      this.save(edit(this.records()))
    } finally {
      await lease.release()
    }
  }

  /** Metadata only — never key or password bytes. */
  list(): CredentialView[] {
    return this.records().map(({ secretFile: _secret, ...view }) => view)
  }

  /** Generate an ed25519 keypair with an empty passphrase. */
  async generate(label: string, meta?: { purpose: 'access-key'; environmentId: string }): Promise<CredentialView> {
    const id = newId()
    const keyPath = join(this.root, 'keys', id)
    await this.exec('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `dsh-${id}`, '-f', keyPath], { timeoutMs: 30_000 })
    const publicKey = readFileSync(`${keyPath}.pub`, 'utf8').trim()
    const fingerprint = await this.fingerprintOf(keyPath)
    const record: CredentialRecord = { id, label, kind: 'key', publicKey, fingerprint, createdAt: new Date().toISOString(), ...(meta === undefined ? {} : meta) }
    await this.mutateRecords(records => [...records, record])
    return { id, label, kind: 'key', publicKey, fingerprint, createdAt: record.createdAt, ...(meta === undefined ? {} : meta) }
  }

  /**
   * Import private key material. An encrypted key requires `passphrase`,
   * which is stripped before storage; ssh-keygen reads it through an
   * SSH_ASKPASS helper, never from argv or error output.
   */
  async importKey(label: string, privateKey: string, passphrase?: string): Promise<CredentialView> {
    const id = newId()
    const keyPath = join(this.root, 'keys', id)
    writeFileSync(keyPath, privateKey, { mode: 0o600 })
    try {
      if (passphrase === undefined) {
        // Unencrypted: `ssh-keygen -y` both validates and derives the public key.
        const { stdout } = await this.exec('ssh-keygen', ['-y', '-f', keyPath], { timeoutMs: 30_000 })
        writeFileSync(`${keyPath}.pub`, `${stdout.trim()}\n`, { mode: 0o644 })
      } else {
        // `ssh-keygen -p` must read the OLD passphrase: feed it through an
        // askpass helper inside a private temp dir so it never sits in argv
        // (visible to local users via ps). SSH_ASKPASS_REQUIRE=force makes it
        // work without a tty; DISPLAY only has to be non-empty.
        const tempRoot = mkdtempSync(join(this.root, 'askpass-'))
        try {
          const secretFile = join(tempRoot, 'secret')
          writeFileSync(secretFile, passphrase, { mode: 0o600 })
          const askpass = join(tempRoot, 'askpass.sh')
          writeFileSync(askpass, '#!/bin/sh\nexec cat "$DSH_SSH_SECRET_FILE"\n', { mode: 0o700 })
          await this.exec('ssh-keygen', ['-p', '-N', '', '-f', keyPath], {
            env: {
              SSH_ASKPASS: askpass,
              SSH_ASKPASS_REQUIRE: 'force',
              DSH_SSH_SECRET_FILE: secretFile,
              DISPLAY: 'dsh-ssh',
            },
            timeoutMs: 30_000,
          })
        } finally {
          rmSync(tempRoot, { recursive: true, force: true })
        }
        const { stdout } = await this.exec('ssh-keygen', ['-y', '-f', keyPath], { timeoutMs: 30_000 })
        writeFileSync(`${keyPath}.pub`, `${stdout.trim()}\n`, { mode: 0o644 })
      }
    } catch {
      rmSync(keyPath, { force: true })
      rmSync(`${keyPath}.pub`, { force: true })
      throw new CredentialError('credential-import-failed', 'the private key could not be imported: the key material or passphrase was rejected')
    }
    const publicKey = readFileSync(`${keyPath}.pub`, 'utf8').trim()
    const fingerprint = await this.fingerprintOf(keyPath)
    const record: CredentialRecord = { id, label, kind: 'key', publicKey, fingerprint, createdAt: new Date().toISOString() }
    await this.mutateRecords(records => [...records, record])
    return { id, label, kind: 'key', publicKey, fingerprint, createdAt: record.createdAt }
  }

  /** Store a password (0600 under secrets/). */
  async savePassword(label: string, password: string): Promise<CredentialView> {
    const id = newId()
    const secretFile = join(this.root, 'secrets', id)
    writeFileSync(secretFile, password, { mode: 0o600 })
    const record: CredentialRecord = { id, label, kind: 'password', secretFile, createdAt: new Date().toISOString() }
    await this.mutateRecords(records => [...records, record])
    return { id, label, kind: 'password', createdAt: record.createdAt }
  }

  /** The secret file path — for the askpass helper env only, never to clients. */
  secretFileOf(id: string): string | undefined {
    return this.records().find(record => record.id === id)?.secretFile ?? undefined
  }

  keyPathOf(id: string): string { return join(this.root, 'keys', id) }

  /** Refuse `credential-in-use` while a personal environment references it. */
  async remove(id: string, inUse: (credentialId: string) => boolean): Promise<void> {
    if (inUse(id)) throw new CredentialError('credential-in-use', `credential ${id} is still referenced by a remote environment`)
    await this.mutateRecords(records => {
      const next = records.filter(record => record.id !== id)
      if (next.length === records.length) throw new CredentialError('credential-not-found', `no credential ${id}`)
      rmSync(join(this.root, 'keys', id), { force: true })
      rmSync(`${join(this.root, 'keys', id)}.pub`, { force: true })
      rmSync(join(this.root, 'secrets', id), { force: true })
      return next
    })
  }

  private async fingerprintOf(keyPath: string): Promise<string | undefined> {
    try {
      const { stdout } = await this.exec('ssh-keygen', ['-lf', keyPath], { timeoutMs: 30_000 })
      const match = /(SHA256:[A-Za-z0-9+/=]+)/.exec(stdout)
      return match?.[1]
    } catch {
      return undefined
    }
  }
}

import { execFile } from 'node:child_process'

/** Process facts retained for callers that can safely classify their own output. */
export class CommandExecutionError extends Error {
  readonly #stderr: string

  constructor(
    readonly exitCode: number | undefined,
    readonly systemCode: string | undefined,
    readonly timedOut: boolean,
    stderr: string,
    cause: unknown,
    readonly stdout?: string,
  ) {
    super(exitCode === undefined ? 'External command failed' : `External command failed (exit ${exitCode})`, { cause })
    this.name = 'CommandExecutionError'
    this.#stderr = stderr
  }

  get stderr(): string { return this.#stderr }
}

/** The real command seam: execFile, captured stdio, 30 s default timeout. */
export const defaultExec: ExecFile = (file, args, options) => new Promise((resolve, reject) => {
  const child = execFile(file, [...args], {
    env: options?.env === undefined ? process.env : { ...process.env, ...options.env },
    timeout: options?.timeoutMs ?? 30_000,
    maxBuffer: 16 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error !== null) {
      reject(new CommandExecutionError(
        typeof error.code === 'number' ? error.code : undefined,
        typeof error.code === 'string' ? error.code : undefined,
        error.killed === true && error.signal === 'SIGTERM',
        stderr.slice(0, 4096),
        error,
      ))
    } else resolve({ stdout, stderr })
  })
  child.stdin?.on('error', () => { /* The exit callback reports the command failure. */ })
  try {
    child.stdin?.end(options?.input)
  } catch (error) {
    reject(error)
  }
})
