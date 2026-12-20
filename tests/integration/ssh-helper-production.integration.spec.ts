import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { createTrustedSshHelperPort, formatHostKey, normalizedAbsolutePath } from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import { ok, type Budget, type Hash } from '@dsh-plugin-multi-root-workspace/application/ports'
import { classifyInstallation, SUPPORTED_SSH_RELEASES } from '../../src/compat/dsh-version.ts'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run()
})

function tempDir(prefix = 'mrw-helper-'): string {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function budget(ms = 15_000): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + ms }
}

function installedSshPackage(): { path: string; sha256: Hash; version: string } | undefined {
  try {
    const root = join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-ssh')
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
    if (manifest.name !== '@deepseek-ai/dsh-ssh' || typeof manifest.version !== 'string' || manifest.version.length === 0) {
      return undefined
    }
    const path = realpathSync.native(join(root, 'lib', 'helper.js'))
    const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex') as Hash
    return { path, sha256, version: manifest.version }
  } catch {
    return undefined
  }
}

const sshRelease = classifyInstallation().release
const installedSsh = installedSshPackage()
const sshTestAvailable = sshRelease !== undefined
  && (SUPPORTED_SSH_RELEASES as readonly string[]).includes(sshRelease)
  && installedSsh !== undefined

const localSshScript = String.raw`
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const command = args[args.length - 1]
const result = spawnSync('/bin/sh', ['-c', command], { stdio: 'inherit', env: process.env })
process.exit(typeof result.status === 'number' ? result.status : 1)
`

describe.skipIf(process.platform === 'win32' || !sshTestAvailable)('production trusted SSH helper session', () => {
  function fixture() {
    const base = tempDir()
    const workspace = join(base, 'workspace')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'note.txt'), 'inside')
    const configFile = join(base, 'ssh_config')
    writeFileSync(configFile, '')
    const host = formatHostKey({ host: '127.0.0.1', port: 22, type: 'ssh-ed25519', key: randomBytes(32).toString('base64') })
    if (!host.ok) throw new Error(host.error.code)
    const knownHostsFile = join(base, 'known_hosts')
    writeFileSync(knownHostsFile, host.value.line + '\n')
    const script = join(base, 'ssh-shim.cjs')
    writeFileSync(script, localSshScript)
    const artifact = installedSsh!
    const endpoint = {
      origin: { session: 'session-helper' },
      environmentId: 'env-a',
      rootId: 'root-a',
      connectionId: 'conn-1',
      host: '127.0.0.1',
      port: 22,
      path: workspace,
      hostKey: host.value.fingerprint,
      configVersion: 'cfg-1',
      helper: { sha256: artifact.sha256, protocol: 3, integrity: 2 as const, treeSha256: 'b'.repeat(64) as Hash },
      platform: process.platform as 'linux' | 'darwin',
      nodePath: realpathSync.native(process.execPath),
      helperPath: artifact.path,
    }
    const open = createTrustedSshHelperPort({
      sshBinary: process.execPath,
      sshPrefixArgs: [script],
      configFile,
      knownHostsFile,
      expectedRelease: artifact.version,
    })
    return { base, workspace, endpoint, open, hostKey: host.value.fingerprint, artifact }
  }

  it('verifies hello identity, confines, probes and spawns a real helper process with output capture', async () => {
    const f = fixture()
    if (!normalizedAbsolutePath(f.endpoint.path)) throw new Error('bad test path')
    const opened = await f.open(f.endpoint, budget(30_000))
    expect(opened.ok, opened.ok ? '' : opened.error.message).toBe(true)
    if (!opened.ok) return
    const session = opened.value
    try {
      expect(session.protocol).toBe(3)
      expect(session.digest).toBe(f.artifact.sha256)
      expect(session.currentGeneration()).toBe(session.generation)
      const probed = await session.probe(f.workspace, budget(20_000))
      expect(probed.ok, probed.ok ? '' : probed.error.message).toBe(true)
      if (probed.ok) expect(probed.value.kind).toBe('object')
      if (probed.ok) expect(probed.value.value).toMatch(/^[0-9]+:[0-9]+$/u)

      const spawned = await session.spawn({
        callId: 'call-1' as never,
        environmentId: f.endpoint.environmentId,
        rootId: f.endpoint.rootId,
        argv: [realpathSync.native(process.execPath), '-e', "process.stdout.write('helper-out'); process.stderr.write('helper-err')"],
        cwdRelative: '',
        timeoutMs: 5_000,
        policy: '0'.repeat(64) as Hash,
        configVersion: 'cfg-1',
        env: {},
        graceMs: 300,
      }, budget(20_000))
      expect(spawned.ok, spawned.ok ? '' : spawned.error.message).toBe(true)
      if (!spawned.ok) return
      const handle = spawned.value
      const output = { stdout: '', stderr: '' }
      const detach = handle.onOutput((stream, chunk) => {
        output[stream] += Buffer.from(chunk).toString('utf8')
      })
      try {
        expect(await handle.started).toEqual(ok(true))
        const exit = await handle.exited
        expect(exit.ok).toBe(true)
        if (exit.ok) {
          expect(exit.value.exitCode).toBe(0)
          expect(exit.value.signal).toBeNull()
        }
        expect(output.stdout).toBe('helper-out')
        expect(output.stderr).toBe('helper-err')
      } finally {
        detach()
        await handle.dispose()
      }

      const outside = await session.probe(join(f.base, 'other'), budget(5_000))
      expect(outside.ok).toBe(false)
      if (!outside.ok) expect(['invalid-path', 'endpoint-withheld']).toContain(outside.error.code)
    } finally {
      await session.dispose()
    }
    expect(session.currentGeneration()).toBe('stale')
  }, 60_000)

  it('rejects a helper digest mismatch before exposing a session', async () => {
    const f = fixture()
    const tampered = {
      ...f.endpoint,
      helper: { ...f.endpoint.helper, sha256: 'a'.repeat(64) as Hash },
    }
    const opened = await f.open(tampered, budget(20_000))
    expect(opened.ok).toBe(false)
    if (!opened.ok) expect(opened.error.code).toBe('endpoint-withheld')
  }, 45_000)

  it('rejects a non-v3 helper protocol and malformed helper launch coordinates', async () => {
    const f = fixture()
    const wrongProtocol = await f.open({ ...f.endpoint, helper: { ...f.endpoint.helper, protocol: 1 } }, budget(5_000))
    expect(wrongProtocol.ok).toBe(false)
    if (!wrongProtocol.ok) expect(wrongProtocol.error.code).toBe('endpoint-withheld')
    const badNode = await f.open({ ...f.endpoint, nodePath: 'node' }, budget(5_000))
    expect(badNode.ok).toBe(false)
    if (!badNode.ok) expect(badNode.error.code).toBe('invalid-config')
  })
})
