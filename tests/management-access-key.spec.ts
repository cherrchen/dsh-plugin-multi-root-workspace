/** Backend-independent fixed authorized_keys editor: mocked trusted exec only, no network. */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { editManagementAccessKey, validateManagementAccessKey } from '../src/remote/initiator/management-access-key.ts'
import { ManifestError } from '../src/remote/manifest.ts'
import { CredentialError } from '../src/remote/personal/credentials.ts'

const sshString = (text: string | Buffer): Buffer => {
  const bytes = typeof text === 'string' ? Buffer.from(text) : text
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}
const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, 7))]).toString('base64')
const id = '0123456789ab'
const accessKey = { id, publicKey: `ssh-ed25519 ${blob} dsh-${id}` }

describe('management access-key editor', () => {
  it('validates the exact own ed25519 line and rejects malformed input before exec', async () => {
    expect(() => validateManagementAccessKey(accessKey.publicKey, id)).not.toThrow()
    for (const line of [
      `ssh-ed25519 ${blob} other-comment`,
      `ssh-ed25519 ${blob} dsh-${id} extra`,
      `ssh-rsa ${blob} dsh-${id}`,
      `ssh-ed25519 AAAA dsh-${id}`,
      `ssh-ed25519 ${blob}== dsh-${id}`,
      ` ssh-ed25519 ${blob} dsh-${id}`,
      `ssh-ed25519 ${blob} dsh-${id}\n`,
    ]) expect(() => validateManagementAccessKey(line, id)).toThrowError(/credential-generation-failed|access key/)
    for (const badId of ['0123456789a', '0123456789abc', '0123456789AB', '0123456789ag']) {
      expect(() => validateManagementAccessKey(accessKey.publicKey.replace(id, badId), badId)).toThrowError(/credential-generation-failed|access key/)
    }
    expect(() => validateManagementAccessKey(`${accessKey.publicKey}${'x'.repeat(512)}`, id)).toThrowError(/credential-generation-failed|access key/)

    const exec = vi.fn(async () => ({ stdout: 'dsh-access-key-ok\n', stderr: '' }))
    await expect(editManagementAccessKey(exec, ['-T', 'alias'], { ...accessKey, publicKey: 'bad' }, 'install')).rejects.toMatchObject({ code: 'credential-generation-failed' })
    expect(exec).not.toHaveBeenCalled()
  })

  it('uses one static locking script, exact-line stdin, fixed ACK, and no retry on malformed ACK', async () => {
    const calls: { args: readonly string[]; input?: string; env?: Record<string, string>; timeoutMs?: number }[] = []
    const exec = vi.fn(async (_file: string, args: readonly string[], options?: { input?: string; env?: Record<string, string>; timeoutMs?: number }) => {
      calls.push({ args, input: options?.input, env: options?.env, timeoutMs: options?.timeoutMs })
      return { stdout: 'dsh-access-key-ok\n', stderr: '' }
    })
    await editManagementAccessKey(exec, ['-T', '-F', 'pinned-config', 'dsh-dev'], accessKey, 'install')
    expect(exec).toHaveBeenCalledTimes(1)
    expect(calls[0]?.args.slice(0, 4)).toEqual(['-T', '-F', 'pinned-config', 'dsh-dev'])
    const script = calls[0]?.args[4] ?? ''
    expect(script).toContain('.dsh-authorized-keys.lock')
    expect(script).toContain('ENVIRON["DSH_EDIT_KEY"]')
    expect(script).toContain('grep -Fxq -- "$key"')
    expect(script).toContain('dsh-access-key-ok')
    expect(script).not.toContain(accessKey.publicKey)
    expect(calls[0]?.input).toBe(`${accessKey.publicKey}\n`)
    expect(calls[0]?.env).toEqual({ LC_ALL: 'C' })
    expect(calls[0]?.timeoutMs).toBe(30_000)

    const failing = vi.fn(async () => ({ stdout: 'unexpected\n', stderr: '' }))
    await expect(editManagementAccessKey(failing, ['alias'], accessKey, 'remove')).rejects.toMatchObject({ code: 'access-key-reconcile-required' })
    expect(failing).toHaveBeenCalledTimes(1)

    const killed = vi.fn(async () => { throw new Error('deadline exceeded') })
    await expect(editManagementAccessKey(killed, ['alias'], accessKey, 'install')).rejects.toMatchObject({ code: 'access-key-reconcile-required' })
    expect(killed).toHaveBeenCalledTimes(1)

    const localProof = vi.fn(async () => { throw new CredentialError('credential-generation-failed', 'local proof failed') })
    await expect(editManagementAccessKey(localProof, ['alias'], accessKey, 'install')).rejects.toMatchObject({ code: 'credential-generation-failed' })
    expect(localProof).toHaveBeenCalledTimes(1)
    const localConflict = vi.fn(async () => { throw new ManifestError('personal-config-conflict', 'local authority changed') })
    await expect(editManagementAccessKey(localConflict, ['alias'], accessKey, 'install')).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(localConflict).toHaveBeenCalledTimes(1)

    const invalidArgv = vi.fn(async () => ({ stdout: 'dsh-access-key-ok\n', stderr: '' }))
    await expect(editManagementAccessKey(invalidArgv, ['alias', 'bad\narg'], accessKey, 'install')).rejects.toMatchObject({ code: 'credential-generation-failed' })
    expect(invalidArgv).not.toHaveBeenCalled()
  })

  it.runIf(process.platform === 'linux')('preserves unrelated exact lines and is idempotent in an isolated POSIX home', async () => {
    const capture = async (action: 'install' | 'remove'): Promise<string> => {
      let script = ''
      await editManagementAccessKey(async (_file, args) => {
        script = args.at(-1) ?? ''
        return { stdout: 'dsh-access-key-ok\n', stderr: '' }
      }, ['alias'], accessKey, action)
      return script
    }
    const run = (script: string, home: string) => spawnSync('sh', ['-c', script], {
      env: { HOME: home, LC_ALL: 'C', PATH: '/usr/bin:/bin' },
      input: `${accessKey.publicKey}\n`,
      encoding: 'utf8',
    })
    const root = mkdtempSync(join(tmpdir(), 'dsh-access-editor-'))
    try {
      const home = join(root, 'home')
      mkdirSync(join(home, '.ssh'), { recursive: true, mode: 0o700 })
      const authorizedKeys = join(home, '.ssh', 'authorized_keys')
      const nearPrefix = `ssh-ed25519 ${blob} dsh-${id}x`
      writeFileSync(authorizedKeys, `other-before\n${nearPrefix}\nother-after\n`, { mode: 0o600 })

      const install = run(await capture('install'), home)
      expect(install.status).toBe(0)
      expect(install.stdout).toBe('dsh-access-key-ok\n')
      expect(install.stderr).toBe('')
      expect(readFileSync(authorizedKeys, 'utf8')).toBe(`other-before\n${nearPrefix}\nother-after\n${accessKey.publicKey}\n`)

      const reinstall = run(await capture('install'), home)
      expect(reinstall.status).toBe(0)
      expect(readFileSync(authorizedKeys, 'utf8').split('\n').filter(line => line === accessKey.publicKey)).toHaveLength(1)

      const remove = run(await capture('remove'), home)
      expect(remove.status).toBe(0)
      expect(readFileSync(authorizedKeys, 'utf8')).toBe(`other-before\n${nearPrefix}\nother-after\n`)

      writeFileSync(authorizedKeys, `unterminated\n${accessKey.publicKey}`, { mode: 0o600 })
      const refused = run(await capture('remove'), home)
      expect(refused.status).not.toBe(0)
      expect(refused.stdout).not.toBe('dsh-access-key-ok\n')
      expect(readFileSync(authorizedKeys, 'utf8')).toBe(`unterminated\n${accessKey.publicKey}`)

      writeFileSync(authorizedKeys, `other1\n${accessKey.publicKey}\n`, { mode: 0o600 })
      chmodSync(authorizedKeys, 0)
      const unreadable = run(await capture('remove'), home)
      expect(unreadable.status).not.toBe(0)
      expect(unreadable.stdout).not.toBe('dsh-access-key-ok\n')
      chmodSync(authorizedKeys, 0o700)
      const executable = run(await capture('remove'), home)
      expect(executable.status).not.toBe(0)
      expect(executable.stdout).not.toBe('dsh-access-key-ok\n')
      chmodSync(authorizedKeys, 0o600)
      rmSync(authorizedKeys)
      const linkTarget = join(root, 'authorized-keys-target')
      writeFileSync(linkTarget, 'other1\n', { mode: 0o600 })
      symlinkSync(linkTarget, authorizedKeys)
      const linked = run(await capture('install'), home)
      expect(linked.status).not.toBe(0)
      expect(linked.stdout).not.toBe('dsh-access-key-ok\n')
      expect(readFileSync(linkTarget, 'utf8')).toBe('other1\n')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
