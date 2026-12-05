/** Installed Linux WSL Bridge entry. It executes only after the trusted bootstrap validates the generation tree. */
import { execFile } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { basename, dirname, sep } from 'node:path'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SshEnvironmentError, SshEnvironmentManager } from '../ssh-environment.ts'
import { parseDeploymentManifest } from '../manifest.ts'
import { loadHostSshProtocol, requireHostSshArtifact } from '../../compat/ssh-packages.ts'
import { SSH_PEER_PACKAGES, type SshCapability } from '../../compat/dsh-version.ts'
import { SftpClient } from '../sftp.ts'
import { sameInitiatorIdentity } from './identity.ts'
import { serveWslBridge } from './wsl-bridge-server.ts'
import { createWslGuestPersonalManagement, trustedSibling, trustedSsh } from './wsl-personal-management.ts'
import { openWslSshControl, spawnGuestSsh } from './wsl-ssh-control.ts'
import { WSL_BRIDGE_HELPER_SHA256, WSL_BRIDGE_RELEASE } from './wsl-deployment.ts'

const fail = (): never => { throw new Error('wsl-bridge-launch-invalid') }

interface LaunchFacts {
  readonly distribution: string
  readonly user: string
  readonly home: string
  readonly ssh: string
}

function facts(): LaunchFacts {
  const encoded = process.argv[2]
  if (process.argv[1] !== 'launch' || typeof encoded !== 'string') fail()
  try {
    const value = JSON.parse(encoded as string) as Partial<LaunchFacts>
    if (typeof value.distribution !== 'string' || typeof value.user !== 'string' || typeof value.home !== 'string' || typeof value.ssh !== 'string') fail()
    return value as LaunchFacts
  } catch { return fail() }
}

function lockedLocations(root: string): Readonly<Record<string, { root: string; entry: string }>> {
  const require = createRequire(import.meta.url)
  const names = ['@deepseek-ai/cordis', ...SSH_PEER_PACKAGES]
  const locations: Record<string, { root: string; entry: string }> = {}
  for (const name of names) {
    const manifestPath = realpathSync(require.resolve(`${name}/package.json`))
    const packageRoot = dirname(manifestPath)
    const entry = realpathSync(require.resolve(name))
    const expected = name === '@deepseek-ai/cordis' ? '4.2.0-alpha.1' : WSL_BRIDGE_RELEASE
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string; version?: string }
    if (manifest.name !== name || manifest.version !== expected) fail()
    if (realpathSync(packageRoot) !== packageRoot || !packageRoot.startsWith(`${root}${sep}`) || !entry.startsWith(`${packageRoot}${sep}`)) fail()
    if (name !== '@deepseek-ai/cordis') locations[name] = { root: packageRoot, entry }
  }
  return locations
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail()
  const trusted = facts()
  const user = userInfo()
  if (process.env.WSL_DISTRO_NAME !== trusted.distribution || user.username !== trusted.user) fail()
  if (basename(trusted.ssh) !== 'ssh') fail()
  const home = realpathSync(user.homedir)
  if (home !== trusted.home) fail()
  process.chdir(home)
  process.env.HOME = home
  process.env.PATH = `${dirname(trusted.ssh)}:/usr/bin:/bin`
  delete process.env.SSH_ASKPASS
  delete process.env.DISPLAY
  delete process.env.NODE_OPTIONS
  delete process.env.NODE_PATH
  delete process.env.DSH_SSH_SECRET_FILE
  process.env.SSH_ASKPASS_REQUIRE = 'never'

  const generationRoot = dirname(realpathSync(fileURLToPath(import.meta.url)))
  const locations = lockedLocations(realpathSync(generationRoot))
  const gate: SshCapability = { status: 'eligible', release: WSL_BRIDGE_RELEASE, locations }
  const artifact = requireHostSshArtifact(gate)
  if (artifact.sha256 !== WSL_BRIDGE_HELPER_SHA256) fail()
  // Pin the exact guest OpenSSH tools: no PATH lookup may substitute them.
  const ssh = trustedSsh(trusted.ssh)
  const keygen = trustedSibling(ssh, 'ssh-keygen')
  const hostSsh = await loadHostSshProtocol(gate)
  const exec = async (file: string, args: readonly string[], input?: string): Promise<{ stdout: string; stderr: string }> => {
    const executable = file === 'ssh' ? ssh : file === 'ssh-keygen' ? keygen : file
    return await new Promise((resolve, reject) => {
      const child = execFile(executable, [...args], { encoding: 'utf8', timeout: 10_000 }, (error, stdout, stderr) => {
        if (error !== null && stdout === '') reject(error)
        else resolve({ stdout: String(stdout), stderr: String(stderr) })
      })
      if (input !== undefined) child.stdin?.end(input)
    })
  }
  const server = serveWslBridge(process.stdin, process.stdout, async raw => {
    const params = raw as { manifest: string; digest: string }
    const parsed = parseDeploymentManifest(params.manifest, '<wsl-bridge>', { personal: true, windowsPrimary: true })
    if (parsed.digest !== params.digest) fail()
    if (!sameInitiatorIdentity(parsed.manifest.personalInitiator, { kind: 'wsl', distribution: trusted.distribution, user: trusted.user })) fail()
    const initiator = parsed.manifest.personalInitiator
    if (initiator === undefined) fail()
    if (parsed.manifest.quotas !== undefined || parsed.manifest.revocations !== undefined) fail()
    if (parsed.manifest.environments.some(environment => environment.personalIdentity === undefined)) fail()
    return new SshEnvironmentManager({
      manifest: parsed.manifest,
      custody: 'personal',
      gate,
      initiator: initiator!,
      logger: { debug: () => {}, warn: () => {} },
      exec,
      sftpFactory: environment => SftpClient.connect(environment.connection.host, { ssh }),
      // The user-visible Link keeps `ClearAllForwardings yes`, `ControlMaster no`
      // and no multiplexing. Upstream POSIX Helper streams are created with
      // `ssh -O forward -L`, which that posture silently disables, so the guest
      // opens a private direct relay per stream instead. See wsl-ssh-control.ts.
      connectionFactory: ({ environment, config, lifetime }) => {
        if (!lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
        return (ctx: Context) => {
          if (!lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
          if (environment.platform !== 'linux' && environment.platform !== 'darwin') throw new SshEnvironmentError('platform-mismatch', 'the WSL Bridge supports only Linux and macOS Helpers')
          const control = openWslSshControl({
            ssh,
            alias: config.host,
            node: config.launch.node,
            helper: config.helper,
            digest: config.helperHash,
            workspace: config.workspace,
            platform: environment.platform,
          }, hostSsh.protocol, hostSsh.schemas, spawnGuestSsh, () => lifetime.lost())
          ctx.effect(() => () => control.dispose())
          ctx.provide('ssh', control as never)
        }
      },
      verifyHelperArtifact: environment => {
        if (environment.helper === null || environment.helper.sha256 !== artifact.sha256) throw new SshEnvironmentError('helper-hash-mismatch', 'the locked Helper hash does not match the reported entry')
        if (environment.helper.protocol !== 3) throw new SshEnvironmentError('helper-outdated', 'the locked Helper protocol does not match the reported entry')
      },
    })
  }, createWslGuestPersonalManagement({ home, ssh: trusted.ssh }, { requireNativeFs: true, helperArtifact: { ...artifact, release: WSL_BRIDGE_RELEASE } }))
  const shutdown = (): void => { void server.close().finally(() => { process.exit(0) }) }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

void main().catch(() => { process.exitCode = 1 })
