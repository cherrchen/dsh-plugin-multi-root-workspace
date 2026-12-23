/** WSL Bridge deployment substrate: pure command construction and synthetic installer ports, no WSL processes. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  initializeWslBridge,
  parseWslBridgePin,
  WSL_BRIDGE_RELEASE,
  wslBridgeLaunch,
  WslDeploymentError,
  WslRuntimeError,
} from '../src/remote/initiator/wsl-deployment.ts'
import { WslRuntimeError as DirectWslRuntimeError, type WslRuntimeFacts } from '../src/remote/initiator/wsl-runtime.ts'

const id = '0123456789abcdef0123456789abcdef'
const treeSha256 = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'
const facts: WslRuntimeFacts = {
  identity: Object.freeze({ kind: 'wsl', distribution: 'Ubuntu 24.04', user: 'ci' }),
  arch: 'x64',
  uid: 1000,
  home: '/home/ci',
  node: '/opt/node-v24.22.3/bin/node',
  version: 'v24.22.3',
  ssh: '/usr/bin/ssh',
  sshVersion: 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5',
  kernel: '5.15.167.4-microsoft-standard-WSL2',
}

describe('parseWslBridgePin', () => {
  it('accepts only a strict generation id and digest pair', () => {
    expect(parseWslBridgePin({ id, treeSha256 })).toEqual({ id, treeSha256 })
    for (const value of [
      undefined,
      {},
      { id, treeSha256, extra: true },
      { id: id.toUpperCase(), treeSha256 },
      { id: id.slice(1), treeSha256 },
      { id, treeSha256: treeSha256.toUpperCase() },
      { id, treeSha256: treeSha256.slice(1) },
    ]) {
      expect(() => parseWslBridgePin(value)).toThrow('WSL Bridge pin is malformed')
    }
  })
})

describe('wsl deployment error exports', () => {
  it('re-exports the fixed runtime probe error class for the CLI boundary', () => {
    expect(WslRuntimeError).toBe(DirectWslRuntimeError)
  })
})

describe('wslBridgeLaunch', () => {
  it('uses only the owning Bridge bootstrap when both built package names are present', () => {
    const parent = resolve('.engineering', 'tmp')
    mkdirSync(parent, { recursive: true })
    const scratch = mkdtempSync(join(parent, 'wsl-owner-'))
    const scoped = '@dsh-electron/dsh-plugin-multi-root-workspace'
    const alias = 'dsh-plugin-multi-root-workspace'
    try {
      for (const name of [scoped, alias]) {
        const root = join(scratch, 'node_modules', name)
        mkdirSync(join(root, 'runtime', 'wsl-bridge'), { recursive: true })
        cpSync('lib', join(root, 'lib'), {
          recursive: true, filter: file => file === 'lib' || file.endsWith('.js'),
        })
        writeFileSync(join(root, 'package.json'), JSON.stringify({
          name, type: 'module', exports: { './package.json': './package.json' },
        }))
        writeFileSync(join(root, 'runtime', 'wsl-bridge', 'bootstrap.cjs'), name)
      }
      const probe = (name: string) => spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { wslBridgeLaunch } from './node_modules/${name}/lib/wsl-deployment.js'
        try {
          const launch = wslBridgeLaunch(${JSON.stringify(facts)}, ${JSON.stringify({ id, treeSha256 })})
          process.stdout.write(launch.args[10])
        } catch (error) {
          process.stdout.write(error.code)
        }
      `], { cwd: scratch, encoding: 'utf8', env: { ...process.env, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } })
      for (const name of [scoped, alias]) expect(probe(name)).toMatchObject({ status: 0, stdout: name })
      unlinkSync(join(scratch, 'node_modules', alias, 'runtime', 'wsl-bridge', 'bootstrap.cjs'))
      expect(probe(alias)).toMatchObject({ status: 0, stdout: 'wsl-deployment-unavailable' })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('builds a System32 wsl argv that launches trusted bootstrap bytes in the exact distribution', () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    try {
      const command = wslBridgeLaunch(facts, { id, treeSha256 })
      expect(command.file).toBe('C:\\Windows\\System32\\wsl.exe')
      expect(command.args.slice(0, 10)).toEqual([
        '--distribution', 'Ubuntu 24.04', '--exec', '/usr/bin/env',
        '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH', facts.node, '-e',
      ])
      const bootstrap = command.args[10]!
      expect(bootstrap).toContain('.dsh-wsl-bridge')
      expect(bootstrap).not.toContain('C:\\\Users\\')
      expect(command.args[11]).toBe('--')
      expect(command.args[12]).toBe('launch')
      const payload = JSON.parse(command.args[13]!) as Record<string, unknown>
      expect(payload).toEqual({
        id, treeSha256, distribution: 'Ubuntu 24.04', user: 'ci', arch: 'x64', uid: 1000,
        home: '/home/ci', node: facts.node, version: 'v24.22.3', ssh: '/usr/bin/ssh',
      })
      expect(command.args).toHaveLength(14)
    } finally { vi.unstubAllEnvs() }
  })

  it('refuses malformed pins and runtime facts before constructing a launcher', () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    try {
      expect(() => wslBridgeLaunch(facts, { id, treeSha256: '0'.repeat(64) + 'x' })).toThrow('WSL Bridge pin is malformed')
      expect(() => wslBridgeLaunch({ ...facts, home: 'C:\\\home' }, { id, treeSha256 })).toThrow(WslDeploymentError)
      expect(() => wslBridgeLaunch({ ...facts, identity: Object.freeze({ kind: 'wsl', distribution: 'docker-desktop', user: 'ci' }) }, { id, treeSha256 })).toThrow(WslDeploymentError)
    } finally { vi.unstubAllEnvs() }
  })
})

describe.skipIf(process.platform !== 'win32')('initializeWslBridge', () => {
  const selection = {
    distribution: 'Ubuntu 24.04',
    node: '/opt/node-v24.22.3/bin/node',
    ssh: '/usr/bin/ssh',
    npmCli: '/opt/node-v24.22.3/lib/node_modules/npm/bin/npm-cli.js',
  }
  const bytes = { entry: 'export {}\n', packageJson: '{"name":"fixture"}\n', lockfile: '{"lockfileVersion":3}\n' }

  it('probes once, writes one bounded UTF-8 installer envelope and validates the strict receipt', async () => {
    const probe = vi.fn(async () => facts)
    let stdin = ''
    const run = vi.fn(async (file: string, args: readonly string[], input: Uint8Array) => {
      expect(file).toBe('C:\\Windows\\System32\\wsl.exe')
      expect(args.slice(0, 4)).toEqual(['--distribution', 'Ubuntu 24.04', '--exec', '/usr/bin/env'])
      expect(args.at(-2)).toBe('install')
      stdin = new TextDecoder().decode(input)
      return new TextEncoder().encode(`${JSON.stringify({ id, treeSha256 })}\n`)
    })
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    try {
      const pin = await initializeWslBridge(selection, {
        probe, run, bytes, randomId: () => id,
      })
      expect(pin).toEqual({ id, treeSha256 })
      expect(probe).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledTimes(1)
      const envelope = JSON.parse(stdin) as Record<string, unknown>
      expect(envelope).toEqual(bytes)
      const installPayload = JSON.parse((run.mock.calls[0]![1] as readonly string[]).at(-1)!) as Record<string, unknown>
      expect(installPayload).toMatchObject({
        id, distribution: 'Ubuntu 24.04', user: 'ci', uid: 1000, home: '/home/ci',
        node: selection.node, ssh: selection.ssh, npmCli: selection.npmCli,
      })
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps probe refusals unchanged and maps installer failure or malformed receipts to fixed deployment errors', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    try {
      const probeFailure = new Error('probe fixed')
      await expect(initializeWslBridge(selection, { probe: async () => { throw probeFailure }, run: async () => new Uint8Array(), bytes }))
        .rejects.toBe(probeFailure)
      for (const output of ['not json', JSON.stringify({ id: `ff${id.slice(2)}`, treeSha256 }), JSON.stringify({ id, treeSha256: 'bad' })]) {
        const error = await initializeWslBridge(selection, {
          probe: async () => facts,
          run: async () => new TextEncoder().encode(output),
          bytes,
          randomId: () => id,
        }).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(WslDeploymentError)
        expect((error as WslDeploymentError).code).toBe('wsl-deployment-invalid')
      }
      const failed = await initializeWslBridge(selection, {
        probe: async () => facts,
        run: async () => { throw new Error('raw SECRET installer text') },
        bytes,
        randomId: () => id,
      }).catch((caught: unknown) => caught)
      expect(failed).toBeInstanceOf(WslDeploymentError)
      expect((failed as Error).message).not.toContain('SECRET')
    } finally { vi.unstubAllEnvs() }
  })

  it('uses the selection captured before await and rejects an injected distribution mismatch', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    const mutable = { ...selection }
    try {
      const probe = vi.fn(async () => {
        mutable.distribution = 'Debian'
        mutable.node = '/other/node'
        mutable.ssh = '/other/ssh'
        mutable.npmCli = '/other/npm-cli.js'
        return facts
      })
      let installPayload: Record<string, unknown> | undefined
      const pin = await initializeWslBridge(mutable, {
        probe,
        run: async (_file, args) => {
          installPayload = JSON.parse(args.at(-1)!) as Record<string, unknown>
          return new TextEncoder().encode(JSON.stringify({ id, treeSha256 }))
        },
        bytes,
        randomId: () => id,
      })
      expect(pin).toEqual({ id, treeSha256 })
      expect(probe).toHaveBeenCalledWith({ distribution: 'Ubuntu 24.04', node: selection.node, ssh: selection.ssh })
      expect(installPayload).toMatchObject({ distribution: 'Ubuntu 24.04', npmCli: selection.npmCli })
      await expect(initializeWslBridge(selection, {
        probe: async () => ({ ...facts, identity: Object.freeze({ kind: 'wsl' as const, distribution: 'Debian', user: 'ci' }) }),
        run: async () => new Uint8Array(),
        bytes,
      })).rejects.toMatchObject({ code: 'wsl-deployment-invalid' })
    } finally { vi.unstubAllEnvs() }
  })
})

describe('wsl bridge runtime artifact', () => {
  it('pins exactly one Linux runtime release without CLI or root-tree dependency drift', () => {
    const manifest = JSON.parse(readFileSync('runtime/wsl-bridge/package.json', 'utf8')) as Record<string, unknown>
    expect(manifest).toMatchObject({
      name: 'dsh-wsl-bridge-runtime', version: '1.0.0', private: true, type: 'module',
    })
    const dependencies = manifest['dependencies'] as Record<string, string>
    expect(dependencies['@deepseek-ai/cordis']).toBe('4.2.0-alpha.1')
    for (const name of ['dsh-ssh', 'dsh-fs-ssh', 'dsh-sandbox-ssh', 'dsh-subprocess-ssh', 'dsh-session-projection', 'dsh-sandbox-policy']) {
      expect(dependencies[`@deepseek-ai/${name}`]).toBe(WSL_BRIDGE_RELEASE)
    }
    expect(dependencies['zod']).toBe('4.6.7')
    expect(dependencies['@deepseek-ai/dsh']).toBeUndefined()
    expect(dependencies['@deepseek-ai/dsh-subprocess-local']).toBeUndefined()
    expect(dependencies['node-pty']).toBeUndefined()
  })

  it('ships an npm v3 lock with integrity and registry URLs for every resolved package', () => {
    const lock = JSON.parse(readFileSync('runtime/wsl-bridge/package-lock.json', 'utf8')) as {
      lockfileVersion: number
      packages: Record<string, { version?: string, integrity?: string, resolved?: string }>
    }
    expect(lock.lockfileVersion).toBe(3)
    const resolved = Object.entries(lock.packages).filter(([path]) => path !== '')
    expect(resolved.length).toBeGreaterThan(0)
    for (const [path, entry] of resolved) {
      expect(entry.integrity, path).toMatch(/^sha512-/u)
      expect(entry.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//u)
    }
    expect(lock.packages['node_modules/@deepseek-ai/dsh']).toBeUndefined()
    expect(lock.packages['node_modules/node-pty']?.version).toBe('1.2.0-beta.15')
    for (const [path, entry] of resolved) {
      const name = path.split('node_modules/').pop()!
      if (name.startsWith('@deepseek-ai/dsh-')) expect(entry.version, path).toBe(WSL_BRIDGE_RELEASE)
      if (name === '@deepseek-ai/cordis') expect(entry.version, path).toBe('4.2.0-alpha.1')
    }
  })

  it('keeps the trusted bootstrap syntax-valid and free of destructive operations', () => {
    expect(spawnSync(process.execPath, ['--check', 'runtime/wsl-bridge/bootstrap.cjs'], { encoding: 'utf8' }).status).toBe(0)
    const source = readFileSync('runtime/wsl-bridge/bootstrap.cjs', 'utf8')
    expect(source).not.toMatch(/\brmSync|rm\s*\(|rmdirSync|unlinkSync/u)
    expect(source).toContain("'ci'")
    expect(source).toContain('--ignore-scripts')
  })
})
