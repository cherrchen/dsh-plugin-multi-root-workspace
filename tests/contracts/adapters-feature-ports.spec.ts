import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildOpenSshArgs,
  buildRemoteCommand,
  formatHostKey,
  parseKnownHostsCandidates,
  scanHostKeys,
  shellQuote,
  validateHostTarget,
} from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import { createNodeGitInventory } from '@dsh-plugin-multi-root-workspace/adapters/git'
import {
  createNodeAtomicJsonStore,
  createNodeLocalFilesPort,
  LOCAL_FS_ERROR_CODES,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(prefix = 'mrw-contract-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporary.push(directory)
  return directory
}

function keyLine(host: string, port: number, type = 'ssh-ed25519'): { line: string; fingerprint: string } {
  const blob = randomBytes(48).toString('base64')
  const fingerprint = `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/u, '')}`
  const lookup = port === 22 ? host : `[${host}]:${port}`
  return { line: `${lookup} ${type} ${blob}`, fingerprint }
}

describe('local filesystem feature port contract', () => {
  it('returns structured failures for invalid paths, missing paths and cancellation without throwing', async () => {
    const port = createNodeLocalFilesPort()
    const invalid = await port.canonicalize('relative/path')
    expect(invalid).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    const missing = await port.canonicalize(join(tmpdir(), 'mrw-contract-missing-' + process.pid))
    expect(missing).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.notFound } })
    const controller = new AbortController()
    controller.abort()
    const cancelled = await port.canonicalize(tmpdir(), controller.signal)
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    const search = await port.search({ root: tmpdir(), query: 'x', signal: controller.signal })
    expect(search).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    const negative = await port.read(tmpdir(), -1)
    expect(negative).toMatchObject({ ok: false })
    const file = join(tempDir(), 'file.txt')
    writeFileSync(file, 'ok')
    const listFile = await port.list(file)
    expect(listFile).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.notADirectory } })
  })

  it('rejects an invalid atomic store configuration without throwing', async () => {
    const store = createNodeAtomicJsonStore({ file: 'relative.json' })
    expect(await store.read()).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    expect(await store.write({ a: 1 })).toMatchObject({ ok: false, error: { code: LOCAL_FS_ERROR_CODES.invalidPath } })
    await expect(store.dispose()).resolves.toBeUndefined()
  })
})

describe('Git feature port contract', () => {
  it('rejects invalid input and cancellation as structured failures and treats non-Git directories as ordinary missing', async () => {
    const inventory = createNodeGitInventory()
    const invalid = await inventory.discover(null as never)
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    const missing = await inventory.discover(join(tmpdir(), 'mrw-contract-no-git-' + process.pid))
    expect(missing).toEqual({ ok: true, value: [] })
    const plain = tempDir()
    const inspection = await inventory.inspectLayout(plain)
    expect(inspection).toMatchObject({ active: false, reason: 'git-not-a-checkout' })
    expect(await inventory.discoverWorktrees(plain)).toEqual({ ok: true, value: [] })
    const controller = new AbortController()
    controller.abort()
    const cancelled = await inventory.discover(plain, { signal: controller.signal, deadlineMonoMs: performance.now() + 1000 })
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(await inventory.confirmMissing(join(plain, 'absent'))).toEqual({ ok: true, value: true })
    expect(await inventory.confirmMissing(plain)).toEqual({ ok: true, value: false })
  })
})

describe('SSH parser and argv contract', () => {
  it('validates host targets and rejects option injection, whitespace and invalid ports', () => {
    expect(validateHostTarget('127.0.0.1', 22)).toMatchObject({ ok: true, value: { lookup: '127.0.0.1' } })
    expect(validateHostTarget('::1', 22)).toMatchObject({ ok: true })
    expect(validateHostTarget('example.com', 2222)).toMatchObject({ ok: true, value: { lookup: '[example.com]:2222' } })
    for (const host of ['-oProxyCommand=bad', 'host name', 'user@host', 'host/path', 'host\nname', '[::1]']) {
      expect(validateHostTarget(host, 22).ok, host).toBe(false)
    }
    for (const port of [0, 65536, 22.5, Number.NaN]) {
      expect(validateHostTarget('example.com', port).ok, String(port)).toBe(false)
    }
  })

  it('parses matching known_hosts lines into type and SHA256 fingerprint only, rejecting malformed input and overflow', () => {
    const valid = keyLine('example.com', 2222)
    const parsed = parseKnownHostsCandidates(`# comment\n${valid.line}\n`, 'example.com', 2222)
    expect(parsed).toEqual({ ok: true, value: [{ type: 'ssh-ed25519', fingerprint: valid.fingerprint }] })
    expect(JSON.stringify(parsed)).not.toContain(valid.line.split(' ')[2]!)
    const other = keyLine('other.example', 2222)
    expect(parseKnownHostsCandidates(`${other.line}\n${valid.line}\n`, 'example.com', 2222)).toEqual({
      ok: true,
      value: [{ type: 'ssh-ed25519', fingerprint: valid.fingerprint }],
    })
    expect(parseKnownHostsCandidates('example.com ssh-ed25519 !!!not-base64', 'example.com', 22)).toMatchObject({
      ok: false,
      error: { code: 'invalid-content' },
    })
    expect(parseKnownHostsCandidates('@cert-authority example.com ssh-ed25519 AAAA', 'example.com', 22)).toMatchObject({
      ok: false,
      error: { code: 'invalid-content' },
    })
    const first = keyLine('example.com', 22)
    const second = keyLine('example.com', 22)
    expect(parseKnownHostsCandidates(`${first.line}\n${second.line}\n`, 'example.com', 22, 1)).toMatchObject({
      ok: false,
      error: { code: 'resource-budget' },
    })
  })

  it('builds strict OpenSSH argv and rejects injection or malformed credential references', () => {
    const base = tempDir()
    const configFile = join(base, 'ssh_config')
    const knownHosts = join(base, 'known_hosts')
    const identityFile = join(base, 'id_ed25519')
    const built = buildOpenSshArgs({
      host: 'example.com',
      port: 2222,
      user: 'alice',
      identityFile,
      knownHostsFile: knownHosts,
      configFile,
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const args = built.value
    expect(args.slice(0, 2)).toEqual(['-F', configFile])
    const quotedKnownHosts = /[\s"\\]/u.test(knownHosts)
      ? '"' + knownHosts.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
      : knownHosts
    expect(args).toEqual(expect.arrayContaining([
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${quotedKnownHosts}`,
      '-o', 'IdentitiesOnly=yes',
      '-i', identityFile,
      '-p', '2222',
      'alice@example.com',
    ]))
    expect(args.at(-1)).toBe('alice@example.com')
    expect(args.join(' ')).not.toContain('PRIVATE KEY')
    expect(buildOpenSshArgs({
      host: 'example.com',
      port: 22,
      knownHostsFile: knownHosts,
      configFile: 'relative_config',
    })).toMatchObject({ ok: false })
    expect(buildOpenSshArgs({
      host: 'example.com',
      port: 22,
      identityFile: '-----BEGIN OPENSSH PRIVATE KEY-----',
      knownHostsFile: knownHosts,
      configFile,
    })).toMatchObject({ ok: false })
    expect(buildOpenSshArgs({
      host: 'example.com',
      port: 22,
      user: 'alice\n-oProxyCommand=bad',
      knownHostsFile: knownHosts,
      configFile,
    })).toMatchObject({ ok: false })
  })

  it('quotes remote argv without shell interpolation and formats validated host key lines', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'")
    const command = buildRemoteCommand(['printf', '%s', "a b; rm -rf /"], '/srv/work')
    expect(command).toEqual({ ok: true, value: "cd '/srv/work' && exec 'printf' '%s' 'a b; rm -rf /'" })
    expect(buildRemoteCommand(['ok', 'bad\ncommand'])).toMatchObject({ ok: false })
    const formatted = formatHostKey({ host: 'example.com', port: 2222, type: 'ssh-ed25519', key: randomBytes(32).toString('base64') })
    expect(formatted.ok).toBe(true)
    if (formatted.ok) {
      expect(formatted.value.line.startsWith('[example.com]:2222 ssh-ed25519 ')).toBe(true)
      expect(formatted.value.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u)
    }
    expect(formatHostKey({ host: '-bad', port: 22, type: 'ssh-ed25519', key: 'AAAA' })).toMatchObject({ ok: false })
  })

  it('runs ssh-keyscan with fixed argv and bounded output through the injected runner', async () => {
    const valid = keyLine('example.com', 2222)
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const scanned = await scanHostKeys({
      host: 'example.com',
      port: 2222,
      runner: async (command, args) => {
        calls.push({ command, args })
        return { ok: true, value: { stdout: `${valid.line}\n`, exitCode: 0 } }
      },
    })
    expect(scanned).toEqual({ ok: true, value: [{ type: 'ssh-ed25519', fingerprint: valid.fingerprint }] })
    expect(calls).toEqual([{ command: 'ssh-keyscan', args: ['-T', '3', '-p', '2222', 'example.com'] }])
    let called = false
    const rejected = await scanHostKeys({
      host: '-oProxyCommand=bad',
      port: 22,
      runner: async () => {
        called = true
        return { ok: true, value: { stdout: '', exitCode: 0 } }
      },
    })
    expect(rejected.ok).toBe(false)
    expect(called).toBe(false)
    const failed = await scanHostKeys({
      host: 'example.com',
      port: 22,
      runner: async () => ({ ok: true, value: { stdout: 'raw stderr secret-line\n', exitCode: 1 } }),
    })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.message).not.toContain('secret-line')
    const overflow = await scanHostKeys({
      host: 'example.com',
      port: 22,
      runner: async () => ({ ok: true, value: { stdout: 'x'.repeat(70 * 1024), exitCode: 0 } }),
    })
    expect(overflow).toMatchObject({ ok: false, error: { code: 'resource-budget' } })
  })
})
