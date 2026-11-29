/**
 * Windows personal credential custody: metadata, private keys and passwords
 * live only inside the protected NTFS store. Metadata is an explicit allowlist;
 * private material is internal-only and callers must zero returned buffers.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import { z } from 'zod'
import { RegistryAuthorityLease, RegistryLeaseContendedError } from '../../registry-lease.ts'
import { windowsOpenSshExec } from '../initiator/windows-openssh-runtime.ts'
import { CredentialError, type CredentialView, type ExecFile } from './credentials.ts'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import { openWindowsPersonalFiles, type WindowsPersonalFiles } from './windows-config-file.ts'

const idSchema = z.string().regex(/^[0-9a-f]{12}$/u)
const metadataSchema = z.array(z.object({
  id: idSchema, label: z.string().min(1).max(128), kind: z.enum(['key', 'password']),
  createdAt: z.string(), publicKey: z.string().optional(), fingerprint: z.string().optional(),
  purpose: z.literal('access-key').optional(), environmentId: z.string().optional(),
}).strict()).refine(records => new Set(records.map(({ id }) => id)).size === records.length)
const KEY_LIMIT = 128 * 1024
const PASSWORD_LIMIT = 16 * 1024 // wire cap is in UTF-16 code units
const unsafe = (): CredentialError => new CredentialError('credential-root-unsafe', 'the Windows SSH credential store is not safely accessible')
const notFound = (): CredentialError => new CredentialError('credential-not-found', 'the SSH credential was not found')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

export type WindowsPrivateKeyUnlock = (keyPath: string, passphrase: string) => Promise<void>

interface PendingFile {
  readonly path: string
  readonly created?: WindowsFileState | undefined
}

/** Protected Windows credential store. Secret bytes never belong to the RPC surface. */
export class WindowsCredentialStore {
  constructor(readonly root: string, private readonly exec: ExecFile = windowsOpenSshExec, private readonly unlock?: WindowsPrivateKeyUnlock, initialize = true, private readonly beforeMutationPublish?: () => void) {
    try {
      this.root = normalizeWindowsFilePath(root)
      const rootFiles = openWindowsPersonalFiles(this.metadataPath, initialize)
      try {
        const keys = openWindowsPersonalFiles(this.keyPath('_'), initialize)
        try {
          openWindowsPersonalFiles(this.passwordPath('_'), initialize).close()
        } finally {
          keys.close()
        }
      } finally {
        rootFiles.close()
      }
    } catch (error) {
      if (error instanceof CredentialError) throw error
      throw unsafe()
    }
  }

  private get metadataPath(): string { return win32.join(this.root, 'credentials.json') }
  private keyPath(id: string): string { return win32.join(this.root, 'keys', id) }
  private passwordPath(id: string): string { return win32.join(this.root, 'secrets', id) }

  private checked<T>(operation: () => T): T {
    try {
      return operation()
    } catch (error) {
      if (error instanceof CredentialError) throw error
      throw unsafe()
    }
  }

  private records(files: WindowsPersonalFiles): CredentialView[] {
    const text = files.readOptional(this.metadataPath)
    if (text === undefined) return []
    try {
      return metadataSchema.parse(JSON.parse(text))
    } catch {
      throw new CredentialError('credential-store-invalid', 'the Windows SSH credential records are invalid')
    }
  }

  /** Metadata only; no secret paths, key bytes or password bytes. */
  list(): CredentialView[] {
    return this.checked(() => {
      const files = openWindowsPersonalFiles(this.metadataPath)
      try {
        return this.records(files)
      } finally {
        files.close()
      }
    })
  }

  /** Internal-only private key bytes; the caller must zero the returned buffer. Never expose over RPC. */
  readKey(id: string): Buffer | undefined {
    return this.readMaterial(id, 'key')
  }

  /** Internal-only password bytes; the caller must zero the returned buffer. Never expose over RPC. */
  readPassword(id: string): Buffer | undefined {
    return this.readMaterial(id, 'password')
  }

  private readMaterial(id: string, kind: 'key' | 'password'): Buffer | undefined {
    if (!idSchema.safeParse(id).success) return undefined
    return this.checked(() => {
      const root = openWindowsPersonalFiles(this.metadataPath)
      try {
        if (!this.records(root).some(record => record.id === id && record.kind === kind)) return undefined
        const path = kind === 'key' ? this.keyPath(id) : this.passwordPath(id)
        const files = openWindowsPersonalFiles(path)
        try {
          return files.readOptionalBytes(path, kind === 'key' ? KEY_LIMIT : PASSWORD_LIMIT)
        } finally {
          files.close()
        }
      } finally {
        root.close()
      }
    })
  }

  private async mutate<T>(edit: (files: WindowsPersonalFiles, records: CredentialView[]) => T | Promise<T>): Promise<T> {
    try {
      const files = openWindowsPersonalFiles(this.metadataPath)
      try {
        let lease: RegistryAuthorityLease
        try {
          lease = await RegistryAuthorityLease.acquire(win32.join(files.parent, 'credentials.json.lock'))
        } catch (error) {
          if (error instanceof RegistryLeaseContendedError) {
            throw new CredentialError('credential-store-busy', 'the Windows SSH credential store is being written by another process; retry')
          }
          throw error
        }
        try {
          return await edit(files, this.records(files))
        } finally {
          await lease.release()
        }
      } finally {
        files.close()
      }
    } catch (error) {
      if (error instanceof CredentialError) throw error
      throw unsafe()
    }
  }

  private newId(records: readonly CredentialView[]): string {
    for (;;) {
      const id = randomBytes(6).toString('hex')
      if (!records.some(record => record.id === id)) return id
    }
  }

  private assertPublicationCurrent(): void {
    try {
      this.beforeMutationPublish?.()
    } catch {
      throw new CredentialError('personal-config-conflict', 'the Windows SSH management store or initiator changed; reload and retry')
    }
  }

  private publish(files: WindowsPersonalFiles, records: CredentialView[], record: CredentialView, material: WindowsPersonalFiles, blobs: readonly [string, Buffer][]): CredentialView {
    const published: { path: string; state: WindowsFileState }[] = []
    let metadataAttempted = false
    try {
      this.assertPublicationCurrent()
      for (const [path, bytes] of blobs) {
        material.writeBytes(path, bytes, false)
        const state = material.fileState(path)
        if (state === undefined) throw cleanupRequired()
        published.push({ path, state })
      }
      this.assertPublicationCurrent()
      metadataAttempted = true
      files.write(this.metadataPath, [...records, record])
      return record
    } catch (error) {
      try {
        if (!metadataAttempted || !this.records(files).some(entry => entry.id === record.id)) {
          for (const { path, state } of published) material.remove(path, state)
        }
      } catch {
        throw cleanupRequired()
      }
      throw error
    }
  }

  private keyFailure(input: object | undefined): CredentialError {
    return input === undefined
      ? new CredentialError('credential-generation-failed', 'the SSH key could not be generated')
      : new CredentialError('credential-import-failed', 'the private key or passphrase was rejected')
  }

  private verifySameFile(files: WindowsPersonalFiles, path: string, created: WindowsFileState): void {
    const after = files.fileState(path)
    if (after === undefined || after.fileIndex !== created.fileIndex || after.volumeSerial !== created.volumeSerial) {
      throw new Error('the protected pending file identity changed')
    }
  }

  private cleanupPending(files: WindowsPersonalFiles, pending: readonly PendingFile[]): void {
    let failed = false
    for (const entry of pending) {
      try {
        const current = files.fileState(entry.path)
        if (current === undefined) continue
        if (entry.created === undefined || current.fileIndex !== entry.created.fileIndex || current.volumeSerial !== entry.created.volumeSerial) {
          throw new Error('the protected pending file identity is unknown')
        }
        files.remove(entry.path, entry.created)
        if (files.fileState(entry.path) !== undefined) throw new Error('the protected pending file remains after removal')
      } catch {
        failed = true
      }
    }
    if (failed) throw cleanupRequired()
  }

  private async addKey(label: string, input?: { privateKey: string; passphrase?: string | undefined }, meta?: { purpose: 'access-key'; environmentId: string }): Promise<CredentialView> {
    return await this.mutate(async (files, records) => {
      const id = this.newId(records)
      const keys = openWindowsPersonalFiles(this.keyPath(id))
      let inputBytes: Buffer | undefined
      let finalBytes: Buffer | undefined
      let publicBytes: Buffer | undefined
      try {
        const pendingName = `.dsh-key-${randomUUID()}`
        const pending = win32.join(this.root, 'keys', pendingName)
        const pendingPublic = `${pending}.pub`
        const created = new Map<string, WindowsFileState>()
        let publicKey = ''
        let fingerprint = ''
        try {
          const createPending = (path: string, bytes: Buffer): void => {
            keys.writeBytes(path, bytes, false)
            const state = keys.fileState(path)
            if (state === undefined) throw this.keyFailure(input)
            created.set(path, state)
          }
          if (input === undefined) {
            createPending(pending, Buffer.alloc(0))
            createPending(pendingPublic, Buffer.alloc(0))
          } else {
            inputBytes = Buffer.from(input.privateKey, 'utf8')
            try {
              createPending(pending, inputBytes)
            } finally {
              inputBytes.fill(0)
            }
          }

          let encodedPublic = ''
          try {
            if (input === undefined) {
              await this.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', `dsh-${id}`, '-f', pending], { input: 'y\n', timeoutMs: 30_000 })
            } else if (input.passphrase !== undefined) {
              if (this.unlock === undefined) throw this.keyFailure(input)
              try {
                await this.unlock(pending, input.passphrase)
              } catch (error) {
                if (error instanceof CredentialError && error.code === 'credential-store-cleanup-required') throw error
                throw this.keyFailure(input)
              }
            }
            this.verifySameFile(keys, pending, created.get(pending)!)
            const derived = await this.exec('ssh-keygen', ['-y', '-f', pending], { timeoutMs: 30_000 })
            const trimmed = derived.stdout.trim()
            const match = /^(ssh-[\w@.-]+|ecdsa-[\w@.-]+|sk-[\w@.-]+) ([A-Za-z0-9+/]+={0,2})(?: .*)?$/u.exec(trimmed)
            const keyType = match?.[1]
            const keyBlob = match?.[2]
            if (match === null || keyType === undefined || keyBlob === undefined || trimmed.includes('\n') || trimmed.includes('\r')) throw new Error('unexpected public key format')
            encodedPublic = `${keyType} ${keyBlob}`
            fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(keyBlob, 'base64')).digest('base64').replace(/=+$/u, '')
          } catch (error) {
            if (error instanceof CredentialError) throw error
            throw this.keyFailure(input)
          }

          try {
            this.verifySameFile(keys, pending, created.get(pending)!)
            const proof = keys.readOptionalBytes(pending, KEY_LIMIT)
            if (proof === undefined || proof.length === 0) throw this.keyFailure(input)
            finalBytes = proof
            if (input === undefined) {
              this.verifySameFile(keys, pendingPublic, created.get(pendingPublic)!)
              const publicProof = keys.readOptionalBytes(pendingPublic, KEY_LIMIT)
              publicProof?.fill(0)
            }
          } catch (error) {
            if (error instanceof CredentialError) throw error
            throw this.keyFailure(input)
          }
          publicKey = input === undefined ? `${encodedPublic} dsh-${id}` : encodedPublic
        } finally {
          this.cleanupPending(keys, [
            { path: pending, created: created.get(pending) },
            { path: pendingPublic, created: created.get(pendingPublic) },
          ])
        }

        const record: CredentialView = {
          id, label, kind: 'key', createdAt: new Date().toISOString(), publicKey, fingerprint,
          ...(meta === undefined ? {} : meta),
        }
        publicBytes = Buffer.from(`${publicKey}\n`, 'utf8')
        return this.publish(files, records, record, keys, [
          [this.keyPath(id), finalBytes!],
          [`${this.keyPath(id)}.pub`, publicBytes],
        ])
      } finally {
        inputBytes?.fill(0)
        finalBytes?.fill(0)
        publicBytes?.fill(0)
        keys.close()
      }
    })
  }

  /** Generate an ed25519 keypair with an empty passphrase. */
  async generate(label: string, meta?: { purpose: 'access-key'; environmentId: string }): Promise<CredentialView> {
    return await this.addKey(label, undefined, meta)
  }

  /** Import private key material; encrypted input requires the narrow trusted unlock callback. */
  async importKey(label: string, privateKey: string, passphrase?: string): Promise<CredentialView> {
    return await this.addKey(label, { privateKey, passphrase })
  }

  /** Store a password inside the protected secrets child. */
  async savePassword(label: string, password: string): Promise<CredentialView> {
    return await this.mutate((files, records) => {
      const id = this.newId(records)
      const secrets = openWindowsPersonalFiles(this.passwordPath(id))
      const bytes = Buffer.from(password, 'utf8')
      try {
        return this.publish(files, records, { id, kind: 'password', label, createdAt: new Date().toISOString() }, secrets, [[this.passwordPath(id), bytes]])
      } finally {
        bytes.fill(0)
        secrets.close()
      }
    })
  }

  /** Remove local credential material after its metadata commit; never edits remote authorized_keys. */
  async remove(id: string, inUse: (id: string) => boolean): Promise<void> {
    if (!idSchema.safeParse(id).success) throw notFound()
    await this.mutate((files, records) => {
      if (inUse(id)) throw new CredentialError('credential-in-use', 'the SSH credential is still referenced by an environment')
      const record = records.find(entry => entry.id === id)
      if (record === undefined) throw notFound()
      const materialPath = record.kind === 'key' ? this.keyPath(id) : this.passwordPath(id)
      const material = openWindowsPersonalFiles(materialPath)
      try {
        const paths = record.kind === 'key' ? [this.keyPath(id), `${this.keyPath(id)}.pub`] : [this.passwordPath(id)]
        const existing = paths.map(path => ({ path, state: material.fileState(path) }))
        this.assertPublicationCurrent()
        files.write(this.metadataPath, records.filter(entry => entry.id !== id))
        let failed = false
        for (const { path, state } of existing) {
          if (state === undefined) continue
          try {
            material.remove(path, state)
            if (material.fileState(path) !== undefined) throw new Error('credential material remains')
          } catch {
            failed = true
          }
        }
        if (failed) throw cleanupRequired()
      } finally {
        material.close()
      }
    })
  }
}
