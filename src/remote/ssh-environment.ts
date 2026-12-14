/**
 * The SSH environment manager: turns a verified manifest environment into a
 * live `SshEnvironment` — host identity checked BEFORE any official class is
 * constructed, the official stack mounted inside an isolated Context, and one
 * connection per environment. A disposed or lost environment never blocks the
 * others; reopening produces a new generation rather than a reconnect.
 */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import { classifyInstallation, classifySshCapability, sshPackageVersion, sshPrivateCopy, type SshCapability } from '../compat/dsh-version.ts'
import { loadHostSshPackages } from '../compat/ssh-packages.ts'
import { SftpClient, type SftpVersion } from './sftp.ts'
import { verifyHelperEntry } from './personal/operations.ts'
import { clientPskPlan } from '../compat/ssh-stream-ciphers.ts'
import { environmentDigest, type DeploymentManifest, type RemoteEnvironment } from './manifest.ts'
import { sameInitiatorIdentity, type WindowsInitiatorIdentity } from './initiator/identity.ts'

/**
 * Mount the SessionData provider the `0.3.0` projection registry injects.
 *
 * The isolated Context below mounts `SessionProjectionRegistry` because
 * `SandboxPolicyService` injects it and `dsh-fs-ssh` injects the policy
 * service. From `0.3.0` that registry also requires `ctx.sessionData`, so a
 * stack without a provider stays inactive and the whole environment open hangs.
 * `PersistedSessionDataService` is the upstream provider that needs no
 * session-persistence backend: without one it keeps the data in memory, which
 * is all this permission/geometry seam needs. Releases before the session-data
 * split publish no such package and their registry activates alone, so a
 * resolution failure is the older generation, not a broken installation.
 * @param mount - the isolated context's plugin mounter.
 */
function hostPackageVersion(entry: string): string | undefined {
  // The resolved entry may be a package.json or a module inside the package;
  // walk up until the manifest is found.
  let directory = dirname(entry)
  for (;;) {
    try {
      return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')).version
    } catch {
      const parent = dirname(directory)
      if (parent === directory) return undefined
      directory = parent
    }
  }
}

function hostSessionDataEntry(): string | undefined {
  // Resolve from the Host's own @deepseek-ai/dsh copy: the provider is part of
  // the Host tree (dsh-base depends on it) and pnpm hoists that tree, so the
  // host anchor resolves it on every supported release without this package
  // declaring it as a peer — a peer whose exact-version union names releases
  // that predate the package would make an old Host install a mixed copy.
  let hostEntry: string
  let entry: string
  try {
    const hostRequire = createRequire(import.meta.url)
    hostEntry = hostRequire.resolve('@deepseek-ai/dsh/package.json')
    entry = createRequire(hostEntry).resolve('@deepseek-ai/dsh-session-data-persisted')
  } catch {
    return undefined
  }
  // A newer SSH package's peer edge can leave a copy of this package in the
  // virtual store of an older Host. Mounting it there would fail its own
  // imports against the old dsh-session and keep the isolated stack inactive;
  // only a provider from the same release as the Host is the generation this
  // stack belongs to. A different release means the old, provider-less
  // generation, exactly as if the package were absent.
  return hostPackageVersion(entry) === hostPackageVersion(hostEntry) ? entry : undefined
}

async function mountSessionDataProvider(mount: (plugin: unknown) => unknown): Promise<void> {
  const entry = hostSessionDataEntry()
  // Below the session-data split this package does not exist; the registry
  // there takes no provider and the environment opens as before.
  if (entry === undefined) return
  const module = await import(pathToFileURL(entry).href) as Record<string, unknown>
  const provider = module['PersistedSessionDataService']
  if (typeof provider !== 'function') {
    throw new SshEnvironmentError('helper-outdated', 'the installed DSH publishes @deepseek-ai/dsh-session-data-persisted without PersistedSessionDataService; reinstall a supported release')
  }
  await mount(provider)
}

export class SshEnvironmentError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'SshEnvironmentError'
  }
}

/** What `ssh -G <alias>` resolves this host to — the deployer's identity story. */
export interface SshHostIdentity {
  readonly user: string
  readonly hostname: string
  readonly knownHostsFiles: readonly string[]
  readonly globalKnownHostsFiles: readonly string[]
  readonly strictHostKeyChecking: string
  readonly forwardAgent: string
  readonly batchMode: string
  readonly updateHostKeys: string
  readonly port: string
  readonly hostKeyAlias: string | undefined
  readonly lookupHost: string
}

export interface SshEnvironment {
  readonly environmentId: string
  readonly generation: string
  readonly hello: Readonly<Record<string, unknown>>
  readonly fs: unknown
  readonly sandbox: { confine(argv: readonly string[], policy: unknown, signal?: AbortSignal): Promise<{ argv: readonly string[]; enforcement: string }> }
  readonly subprocess: { spawn(spec: unknown): { done: Promise<unknown>; waitForExit(signal?: AbortSignal): Promise<boolean>; terminate(): void; collected: unknown } }
  /**
   * Cheap local liveness check — throws when the underlying connection is
   * already closed or failed. A cached environment that throws here is a
   * corpse: it must never be handed out again.
   */
  assertAlive(): void
  dispose(): Promise<void>
}

/** One managed SFTP session — the G2 transfer endpoint's lifetime handle. */
export interface SftpEnvironment {
  readonly environmentId: string
  readonly generation: string
  readonly client: SftpClient
  readonly version: SftpVersion
  dispose(): Promise<void>
}

interface SshHelperConnectionConfig {
  readonly host: string
  readonly launch: { readonly kind: 'node-script'; readonly node: string }
  readonly helper: string
  readonly helperHash: string
  readonly workspace: string
}

export interface SshConnectionLifetime {
  /** Whether the opening still owns its generation slot. */
  current(): boolean
  /** The transport reports this generation lost; invalidate only that slot. */
  lost(): void
}

export interface SshEnvironmentManagerOptions {
  readonly manifest: DeploymentManifest | undefined
  readonly logger: { debug(message: string): void; warn(message: string): void }
  readonly gate?: SshCapability
  readonly resolveGate?: () => SshCapability | undefined
  readonly allowUnattestedForTesting?: boolean
  /**
   * This process is the credential broker, running under the dedicated
   * account and owning the keys (ADR-0048). Custody is then the deployment's
   * attestation, not this process's manifest flag — the Host's
   * `attestBroker()` decides whether any model-facing tool may use it.
   */
  readonly custody?: 'broker' | 'personal'
  readonly exec?: (file: string, args: readonly string[], input?: string) => Promise<{ stdout: string; stderr: string }>
  readonly managedKnownHostsFile?: string | undefined
  readonly readFile?: (path: string) => string
  readonly connectionFactory?: (input: {
    readonly environment: RemoteEnvironment
    readonly config: SshHelperConnectionConfig
    readonly gate: Extract<SshCapability, { status: 'eligible' }>
    readonly lifetime: SshConnectionLifetime
  }) => ((ctx: Context) => void) | Promise<(ctx: Context) => void>
  readonly sftpFactory?: (environment: RemoteEnvironment, onLoss: () => void) => SftpClient
  readonly initiator?: WindowsInitiatorIdentity
  readonly verifyHelperArtifact?: (environment: RemoteEnvironment, gate: Extract<SshCapability, { status: 'eligible' }>) => void | Promise<void>
  readonly mapKnownHostsFile?: (file: string) => string | undefined
}

const defaultExec = (file: string, args: readonly string[], input?: string) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
  const child = execFile(file, [...args], { encoding: 'utf8', timeout: 10_000 }, (error, stdout, stderr) => {
    if (error !== null && stdout === '') reject(error)
    else resolve({ stdout: String(stdout), stderr: String(stderr) })
  })
  if (input !== undefined) child.stdin?.end(input)
})

/**
 * Parse `ssh -G` output into the fields the deployer must prove: the login,
 * the resolved hostname, every user known_hosts file, and the safety flags.
 */
export function parseSshConfig(stdout: string, options: {
  relaxed?: boolean
  managedKnownHostsFile?: string | undefined
  /** Strict Windows tokenization. Defaults are recognized only as complete observed raw fields. */
  windows?: boolean
} = {}): SshHostIdentity {
  const fields: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const match = /^(\S+)\s+(.*)$/.exec(line.trim())
    if (match !== null) fields[match[1]!.toLowerCase()] = match[2]!.trim()
  }
  if (fields.user === undefined || fields.hostname === undefined) {
    throw new SshEnvironmentError('host-identity-unverifiable', `ssh -G resolved no user/hostname`)
  }
  const posixFiles = (field: string | undefined): string[] =>
    (field ?? '').split(/\s+/).filter(file => file !== '' && file !== '/dev/null' && file.toLowerCase() !== 'none')
  const windowsCompleteField = (field: string): string => windowsCanonical(field)
  const windowsFiles = (field: string | undefined, defaultSets: readonly (readonly string[])[]): string[] => {
    if (field === undefined) return []
    // ssh -G removes filename quotes. The generated managed directive names
    // exactly one known path; preserve it only on a complete field match.
    if (options.managedKnownHostsFile !== undefined && field === options.managedKnownHostsFile) return [options.managedKnownHostsFile]
    // Windows spellings differ only in slash/case presentation. Compare the
    // complete field with the fixed default sequence; never infer a split
    // from whitespace inside an unknown value.
    for (const defaults of defaultSets) {
      if (windowsCompleteField(field) === windowsCompleteField(defaults.join(' '))) return [...defaults]
    }
    // Whitespace is the multi-file separator, but it can also be inside one
    // Windows path. Without an exact managed/default/raw mapping there is no
    // safe tokenization to guess.
    if (/\s/u.test(field)) {
      throw new SshEnvironmentError('host-identity-unverifiable', 'Windows ssh -G known_hosts files are ambiguous')
    }
    return field.toLowerCase() === 'none' ? [] : [field]
  }
  const home = process.env.USERPROFILE
  const userDefaults = options.windows === true && home !== undefined
    ? [`${home}/.ssh/known_hosts`, `${home}/.ssh/known_hosts2`] as const
    : undefined
  const backslash = String.fromCharCode(92)
  const globalDefaults = [`__PROGRAMDATA__${backslash}ssh/ssh_known_hosts`, `__PROGRAMDATA__${backslash}ssh/ssh_known_hosts2`] as const
  const programData = process.env.ProgramData ?? ('C:' + backslash + 'ProgramData')
  const expandedGlobalDefaults = [`${programData}${backslash}ssh/ssh_known_hosts`, `${programData}${backslash}ssh/ssh_known_hosts2`] as const
  const files = options.windows === true
    ? windowsFiles(fields.userknownhostsfile, userDefaults === undefined ? [] : [userDefaults])
    : fields.userknownhostsfile === options.managedKnownHostsFile && options.managedKnownHostsFile !== undefined
      ? [options.managedKnownHostsFile] : posixFiles(fields.userknownhostsfile)
  const globalFiles = options.windows === true
    ? windowsFiles(fields.globalknownhostsfile, [globalDefaults, expandedGlobalDefaults])
    : posixFiles(fields.globalknownhostsfile)
  const strict = (fields.stricthostkeychecking ?? '').toLowerCase()
  const batchMode = (fields.batchmode ?? '').toLowerCase()
  const forwardAgent = (fields.forwardagent ?? '').toLowerCase()
  // OpenSSH -G normalizes `UpdateHostKeys no` to `false` (and `yes` to
  // `true`, `ask` stays `ask`); accept both spellings of "never rewrite".
  const updateHostKeys = (fields.updatehostkeys ?? 'no').toLowerCase()
  // Personal custody (ADR-0049 §2): upstream already forces BatchMode /
  // StrictHostKeyChecking / ForwardAgent on its own command line, so the
  // user's config need not prove them. Account and host-key checks stay.
  if (options.relaxed !== true) {
    if (strict !== 'true' && strict !== 'yes') {
      throw new SshEnvironmentError('host-identity-unverifiable', `strictHostKeyChecking is "${fields.stricthostkeychecking ?? ''}", must be yes`)
    }
    if (batchMode !== 'yes') {
      throw new SshEnvironmentError('host-identity-unverifiable', `batchMode is "${fields.batchmode ?? ''}", must be yes`)
    }
    if (forwardAgent !== 'no') {
      throw new SshEnvironmentError('host-identity-unverifiable', `forwardAgent is "${fields.forwardagent ?? ''}", must be no`)
    }
    if (updateHostKeys !== 'no' && updateHostKeys !== 'false') {
      throw new SshEnvironmentError('host-identity-unverifiable', `updateHostKeys resolves "${fields.updatehostkeys ?? ''}", must be no`)
    }
  }
  if (options.windows === true) {
    const enforced = [
      ['knownhostscommand', 'none'], ['verifyhostkeydns', 'no'], ['permitlocalcommand', 'no'],
      ['remotecommand', 'none'], ['passwordauthentication', 'no'], ['kbdinteractiveauthentication', 'no'],
    ] as const
    for (const [name, expected] of enforced) {
      const actual = (fields[name] ?? '').toLowerCase()
      if (actual !== '' && actual !== expected && !(name === 'verifyhostkeydns' && actual === 'false')) {
        throw new SshEnvironmentError('host-identity-unverifiable', `Windows ssh -G resolved unsafe ${name}`)
      }
    }
  }
  const port = fields.port ?? '22'
  const hostKeyAlias = fields.hostkeyalias
  const lookupHost = hostKeyAlias ?? (port === '22' ? fields.hostname : `[${fields.hostname}]:${port}`)
  return {
    user: fields.user, hostname: fields.hostname, knownHostsFiles: files, globalKnownHostsFiles: globalFiles,
    strictHostKeyChecking: strict, forwardAgent, batchMode, updateHostKeys, port, hostKeyAlias, lookupHost,
  }
}

/** The ssh-keygen -F + -lf pipeline, broken out so tests feed fixture text. */
export async function hostKeyFingerprint(
  hostname: string, files: readonly string[],
  exec: NonNullable<SshEnvironmentManagerOptions['exec']>,
  options: { strict?: boolean } = {},
): Promise<{ keys: number; fingerprint: string | undefined }> {
  const keyLines: string[] = []
  for (const file of files) {
    const { stdout } = await exec('ssh-keygen', ['-F', hostname, '-f', file]).catch((error: unknown) => {
      if (options.strict === true) {
        const failure = error as { exitCode?: number; stderr?: string; stdout?: string; processStderr?: string }
        const stderr = failure.processStderr ?? failure.stderr
        if (failure.exitCode !== 1 || stderr !== '' || failure.stdout !== '') throw error
      }
      return { stdout: '', stderr: '' }
    })
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim()
      if (options.strict === true && trimmed.startsWith('@') && /\s(?:ssh-|sk-|ecdsa|rsa)/u.test(trimmed)) {
        throw new SshEnvironmentError('host-identity-unverifiable', 'Windows known_hosts must identify a direct host key')
      }
      if (trimmed !== '' && !trimmed.startsWith('#') && /\s(?:ssh-|sk-|ecdsa|rsa)/u.test(trimmed)) keyLines.push(trimmed)
    }
  }
  if (keyLines.length !== 1) return { keys: keyLines.length, fingerprint: undefined }
  const { stdout } = await exec('ssh-keygen', ['-lf', '-'], keyLines[0])
  const match = /SHA256:[A-Za-z0-9+/]{43}/u.exec(stdout)
  return { keys: 1, fingerprint: match?.[0] }
}

const windowsCanonical = (file: string): string => file.replaceAll('/', String.fromCharCode(92)).toLowerCase()

/** Options shared by saved-target verification and alias-only identity resolution. */
export interface SshIdentityOptions {
  readonly personalCustody: boolean
  readonly exec: NonNullable<SshEnvironmentManagerOptions['exec']>
  readonly managedKnownHostsFile?: string | undefined
  readonly readFile: (file: string) => string
  readonly mapKnownHostsFile?: (file: string) => string | undefined
}

export async function resolveSshHostIdentity(
  host: string,
  options: SshIdentityOptions,
  environment?: RemoteEnvironment,
): Promise<{ identity: SshHostIdentity; fingerprint: string | undefined }> {
  let stdout: string
  try {
    stdout = (await options.exec('ssh', ['-G', host])).stdout
  } catch (error) {
    throw new SshEnvironmentError('host-identity-unverifiable', `ssh -G ${host} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const identity = parseSshConfig(stdout, {
    relaxed: options.personalCustody,
    managedKnownHostsFile: options.managedKnownHostsFile,
    windows: options.mapKnownHostsFile !== undefined,
  })
  // A managed `dsh-*` alias that resolves to itself means the Include link
  // is absent (ADR-0049 §2): refuse with the actionable code.
  if (environment !== undefined && options.personalCustody && host.startsWith('dsh-') && identity.hostname === host) {
    throw new SshEnvironmentError('ssh-config-not-linked', `managed alias "${host}" is not linked into ~/.ssh/config`)
  }
  if (environment?.personalIdentity !== undefined && (identity.hostname !== environment.personalIdentity.hostname
    || Number(identity.port) !== environment.personalIdentity.port)) {
    throw new SshEnvironmentError('host-identity-unverifiable', 'the resolved SSH hostname or port differs from the saved target')
  }
  if (environment !== undefined && identity.user !== environment.account) {
    throw new SshEnvironmentError('account-mismatch', `manifest account "${environment.account}" but ssh resolves user "${identity.user}"`)
  }
  const files: string[] = []
  const seen = new Set<string>()
  for (const source of [...identity.knownHostsFiles, ...identity.globalKnownHostsFiles]) {
    const mapped = options.mapKnownHostsFile === undefined ? source : options.mapKnownHostsFile(source)
    if (mapped === undefined) throw new SshEnvironmentError('host-identity-unverifiable', 'a Windows known_hosts source cannot be mapped locally')
    if (options.mapKnownHostsFile !== undefined && mapped === source && source.includes('__PROGRAMDATA__')) {
      throw new SshEnvironmentError('host-identity-unverifiable', 'a Windows known_hosts source cannot be mapped locally')
    }
    const key = options.mapKnownHostsFile === undefined ? source : windowsCanonical(mapped)
    if (options.mapKnownHostsFile !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    try {
      options.readFile(mapped)
      files.push(mapped)
    } catch (error) {
      if (options.mapKnownHostsFile !== undefined) {
        const code = (error as NodeJS.ErrnoException).code
        const home = process.env.USERPROFILE
        const programData = process.env.ProgramData ?? ('C:' + String.fromCharCode(92) + 'ProgramData')
        const implicitDefaults = new Set([
          ...(home === undefined ? [] : [home + '/.ssh/known_hosts', home + '/.ssh/known_hosts2']),
          programData + String.fromCharCode(92) + 'ssh/ssh_known_hosts',
          programData + String.fromCharCode(92) + 'ssh/ssh_known_hosts2',
        ].map(file => windowsCanonical(file)))
        if ((code !== 'ENOENT' && code !== 'ENOTDIR') || !implicitDefaults.has(windowsCanonical(mapped))) {
          throw new SshEnvironmentError('host-identity-unverifiable', 'a configured known_hosts source is unreadable')
        }
      }
    }
  }
  const { keys, fingerprint } = await hostKeyFingerprint(identity.lookupHost, files, options.exec, { strict: options.mapKnownHostsFile !== undefined })
  if (keys !== 1) throw new SshEnvironmentError('host-identity-unverifiable', `host "${host}" resolves ${keys} known_hosts keys, exactly one required`)
  if (environment !== undefined && fingerprint !== environment.hostKey) {
    throw new SshEnvironmentError('host-key-mismatch', `manifest hostKey "${environment.hostKey}" but known_hosts verifies "${fingerprint ?? 'none'}"`)
  }
  return { identity, fingerprint }
}

/**
 * Host identity binding shared by the POSIX manager and the Windows runtime:
 * `ssh -G` resolves the alias the deployer named; the account and host key
 * must be the ones the manifest declares. POSIX call shape and diagnostics are
 * unchanged; `mapKnownHostsFile` opts into the Windows path mapping and its
 * stricter unreadable-source handling.
 */
export async function verifySshHostIdentity(
  environment: RemoteEnvironment,
  options: SshIdentityOptions,
): Promise<SshHostIdentity> {
  return (await resolveSshHostIdentity(environment.connection.host, options, environment)).identity
}

const UNAVAILABLE_MANIFEST: DeploymentManifest = { schemaVersion: 1, configVersion: 'unavailable', environments: [], bindings: [] }

export class SshEnvironmentManager {
  private manifest: DeploymentManifest
  private readonly logger: SshEnvironmentManagerOptions['logger']
  private readonly startupGate: SshCapability
  private readonly resolveGate: SshEnvironmentManagerOptions['resolveGate']

  private get gate(): SshCapability {
    if (this.resolveGate === undefined) return this.startupGate
    return this.resolveGate() ?? { status: 'absent', reason: 'identity-mismatch', detail: 'Host SSH dependencies changed', packages: [] }
  }
  private readonly allowUnattested: boolean
  private readonly brokerCustody: boolean
  private readonly managedKnownHostsFile: string | undefined
  private readonly personalCustody: boolean
  private readonly exec: NonNullable<SshEnvironmentManagerOptions['exec']>
  private readonly readFile: (path: string) => string
  private readonly connectionFactory: SshEnvironmentManagerOptions['connectionFactory']
  private readonly sftpFactory: SshEnvironmentManagerOptions['sftpFactory']
  private readonly verifyHelperArtifact: SshEnvironmentManagerOptions['verifyHelperArtifact']
  private readonly mapKnownHostsFile: SshEnvironmentManagerOptions['mapKnownHostsFile']
  private readonly initiator: WindowsInitiatorIdentity | undefined
  private readonly openings = new Map<string, Promise<SshEnvironment>>()
  private readonly resolved = new Map<string, SshEnvironment>()
  private readonly sftpOpenings = new Map<string, Promise<SftpEnvironment>>()
  private readonly sftpResolved = new Map<string, SftpEnvironment>()
  private readonly transferSessions = new Map<AbortController, { readonly environmentId: string; readonly settled: Promise<void> }>()
  private readonly directorySessions = new Map<AbortController, { readonly environmentId: string; readonly settled: Promise<void> }>()
  private readonly helperDisposals = new Map<string, { readonly opening: Promise<SshEnvironment> | undefined; readonly disposal: Promise<void> }>()
  private readonly sftpDisposals = new Map<string, { readonly opening: Promise<SftpEnvironment> | undefined; readonly disposal: Promise<void> }>()
  private readonly cleanups = new Set<Promise<void>>()
  private closed = false
  private initiatorRetired = false
  private disposal: Promise<void> | undefined

  constructor(options: SshEnvironmentManagerOptions) {
    this.manifest = options.manifest ?? UNAVAILABLE_MANIFEST
    this.logger = options.logger
    this.resolveGate = options.resolveGate
    this.startupGate = options.gate ?? classifySshCapability({
      platform: process.platform, local: classifyInstallation(),
      readVersion: sshPackageVersion, privateCopy: sshPrivateCopy,
    })
    this.allowUnattested = options.allowUnattestedForTesting === true || options.custody === 'personal'
    this.brokerCustody = options.custody === 'broker'
    this.managedKnownHostsFile = options.managedKnownHostsFile
    this.personalCustody = options.custody === 'personal'
    this.exec = options.exec ?? defaultExec
    this.readFile = options.readFile ?? (path => readFileSync(path, 'utf8'))
    this.connectionFactory = options.connectionFactory
    this.sftpFactory = options.sftpFactory
    this.verifyHelperArtifact = options.verifyHelperArtifact
    this.mapKnownHostsFile = options.mapKnownHostsFile
    this.initiator = options.initiator === undefined ? undefined : Object.freeze({ ...options.initiator })
    this.retireMismatchedInitiator(options.manifest)
  }

  private retireMismatchedInitiator(manifest: DeploymentManifest | undefined): boolean {
    if (manifest === undefined || sameInitiatorIdentity(this.initiator, manifest.personalInitiator)) return false
    this.retireInitiator()
    return true
  }

  /**
   * Permanently retire this backend: the initiator generation it was built
   * for is gone, so every connection closes and no new work is admitted —
   * a later manifest, even an identical one, never revives it.
   */
  retireInitiator(): void {
    if (this.initiatorRetired) return
    this.initiatorRetired = true
    this.manifest = UNAVAILABLE_MANIFEST
    void this.disposeAll().catch(() => {})
  }

  /** Rebind personal facts while retaining unchanged connections and Root helpers. */
  rebind(manifest: DeploymentManifest | undefined): void {
    if (this.closed || this.retireMismatchedInitiator(manifest)) return
    const previous = this.manifest
    const next = manifest ?? UNAVAILABLE_MANIFEST
    if (previous === next) return
    this.manifest = next
    const identities = new Map(next.environments.map(environment => [environment.environmentId, environmentDigest(environment)]))
    const changed = new Set(previous.environments
      .filter(environment => identities.get(environment.environmentId) !== environmentDigest(environment))
      .map(environment => environment.environmentId))
    const scopes = new Set(next.bindings.map(binding => this.helperKey(binding.environmentId, binding.path)))
    for (const key of this.openings.keys()) {
      const [id] = JSON.parse(key) as [string, string]
      if (changed.has(id) || !scopes.has(key)) void this.disposeHelper(key, true).catch(() => {})
    }
    for (const id of changed) this.markSftpStale(id)
    for (const sessions of [this.transferSessions, this.directorySessions]) {
      for (const [session, record] of sessions) if (changed.has(record.environmentId)) session.abort()
    }
  }

  /** The current verified deployment manifest. */
  get deployment(): DeploymentManifest { return this.manifest }

  get capability(): { readonly eligible: boolean; readonly reason?: string } {
    if (this.initiatorRetired) return { eligible: false, reason: 'initiator-mismatch' }
    if (this.closed) return { eligible: false, reason: 'remote-unavailable' }
    const gate = this.gate
    return gate.status === 'eligible' ? { eligible: true } : { eligible: false, reason: gate.reason }
  }

  private assertOpen(): void {
    if (this.initiatorRetired) throw new SshEnvironmentError('initiator-mismatch', 'the SSH runtime belongs to another initiator')
    if (this.closed) throw new SshEnvironmentError('remote-unavailable', 'the SSH environment manager is closed')
  }

  private requireGate(): Extract<SshCapability, { status: 'eligible' }> {
    const gate = this.gate
    if (gate.status !== 'eligible') {
      throw new SshEnvironmentError(`ssh-capability-absent:${gate.reason}`, 'SSH capability is not eligible on this host')
    }
    return gate
  }

  private helperKey(environmentId: string, workspace?: string): string {
    return this.personalCustody ? JSON.stringify([environmentId, workspace]) : environmentId
  }

  /** The live generation of a deployment connection or personal Root helper. */
  generationOf(environmentId: string, workspace?: string): string {
    if (this.closed) return 'stale'
    return this.resolved.get(this.helperKey(environmentId, workspace))?.generation ?? 'stale'
  }

  private requireEnvironmentDigest(environmentId: string, expected: string | undefined): void {
    if (expected === undefined) return
    const environment = this.manifest.environments.find(entry => entry.environmentId === environmentId)
    if (environment === undefined || environmentDigest(environment) !== expected) {
      throw new SshEnvironmentError('binding-changed', 'the connection changed after admission')
    }
  }

  private requireInitiator(environment: RemoteEnvironment): void {
    if (!sameInitiatorIdentity(this.initiator, environment.personalIdentity?.initiator)) {
      throw new SshEnvironmentError('initiator-mismatch', 'the SSH environment belongs to another initiator')
    }
  }

  /** Open or reuse the Helper under its deployment or personal Root scope. */
  async open(environmentId: string, workspace?: string, expectedDigest?: string): Promise<SshEnvironment> {
    this.assertOpen()
    this.requireEnvironmentDigest(environmentId, expectedDigest)
    const key = this.helperKey(environmentId, workspace)
    const existing = this.openings.get(key)
    if (existing !== undefined) {
      this.requireGate()
      const env = await existing
      this.assertOpen()
      if (this.openings.get(key) !== existing) throw new SshEnvironmentError('remote-unavailable', 'the Helper generation was superseded')
      try {
        env.assertAlive()
        return env
      } catch {
        if (this.openings.get(key) !== existing) return await this.open(environmentId, workspace, expectedDigest)
        this.markStale(environmentId, workspace, env.generation)
      }
    }
    const slot: { promise?: Promise<SshEnvironment> } = {}
    const ownsSlot = () => !this.closed && slot.promise !== undefined && this.openings.get(key) === slot.promise
    const promise = this.openFresh(environmentId, workspace, {
      current: ownsSlot,
      lost: () => { if (ownsSlot() && this.resolved.has(key)) void this.disposeHelper(key).catch(() => {}) },
    })
    slot.promise = promise
    this.openings.set(key, promise)
    try {
      const env = await promise
      if (this.closed) {
        await env.dispose().catch(() => {})
        throw new SshEnvironmentError('remote-unavailable', 'the SSH environment manager is closed')
      }
      if (this.openings.get(key) !== promise) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening was superseded')
      try {
        if (this.initiator?.kind === 'windows-openssh') env.assertAlive()
      } catch {
        await env.dispose().catch(() => {})
        throw new SshEnvironmentError('remote-unavailable', 'the Helper connection closed before publication')
      }
      this.resolved.set(key, env)
      return env
    } catch (error) {
      if (this.openings.get(key) === promise) this.openings.delete(key)
      throw error
    }
  }

  /** Mark only the affected Helper as lost. */
  markStale(environmentId: string, workspace?: string, generation?: string): void {
    if (generation !== undefined && this.generationOf(environmentId, workspace) !== generation) return
    void this.disposeHelper(this.helperKey(environmentId, workspace)).catch(() => {})
  }

  private disposeHelper(key: string, allowRevocation = false): Promise<void> {
    const opening = this.openings.get(key)
    const existing = this.helperDisposals.get(key)
    // A new generation can take the same key while the previous cleanup is
    // still running; compare the opening, not the key, so both are released.
    if (existing !== undefined && existing.opening === opening) return existing.disposal
    this.openings.delete(key)
    this.resolved.delete(key)
    const disposal = (async () => {
      if (opening === undefined) return
      const env = await opening.catch(() => undefined)
      if (env === undefined) return
      // The admission monitor can terminate work using the old handle before
      // the transport closes. A new call cannot obtain this generation.
      if (allowRevocation) await new Promise<void>(resolve => setTimeout(resolve, 1_000).unref())
      await env.dispose()
    })().catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      this.logger.warn(`multi-root remote: Helper ${key} cleanup failed: ${detail}`)
      throw error
    }).finally(() => { this.cleanups.delete(disposal) })
    const record = { opening, disposal }
    this.helperDisposals.set(key, record)
    this.cleanups.add(disposal)
    void disposal.catch(() => {})
    return disposal
  }

  async dispose(environmentId: string, workspace?: string): Promise<void> {
    await this.disposeHelper(this.helperKey(environmentId, workspace))
  }

  /**
   * Stop accepting SSH work, settle every in-flight transfer and opening, and
   * tear down each Helper and SFTP session independently. A failed resource is
   * logged and never prevents the remaining resources from being released.
   * Repeated and concurrent calls share one disposal.
   * @returns completion after every resource has been attempted.
   */
  disposeAll(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.closed = true
    const disposal = this.disposeAllOnce()
    this.disposal = disposal
    return disposal
  }

  private async disposeAllOnce(): Promise<void> {
    await this.settleTransfers()
    await this.settleResources('Helper', [...new Set([...this.openings.keys(), ...this.resolved.keys()])],
      key => this.disposeHelper(key))
    await this.settleResources('SFTP session', [...new Set([...this.sftpOpenings.keys(), ...this.sftpResolved.keys()])],
      id => this.disposeSftp(id))
    // A transfer can admit a new SFTP generation while its abort is in flight;
    // settle those again after their abort listeners have run.
    await this.settleTransfers()
    await this.settleResources('SFTP session', [...new Set([...this.sftpOpenings.keys(), ...this.sftpResolved.keys()])],
      id => this.disposeSftp(id))
    // A key can be reused by a new generation while the previous cleanup is
    // still running; wait for every cleanup that was started, not only the
    // generation currently registered under the key.
    await this.settleCleanups()
  }

  private async settleCleanups(): Promise<void> {
    while (this.cleanups.size > 0) {
      await Promise.allSettled([...this.cleanups])
    }
  }

  private async settleTransfers(): Promise<void> {
    const sessions = [...this.transferSessions.entries(), ...this.directorySessions.entries()]
    for (const [session] of sessions) session.abort()
    await Promise.allSettled(sessions.map(([, record]) => record.settled))
  }

  private async settleResources(
    kind: string,
    keys: readonly string[],
    dispose: (key: string) => Promise<void>,
  ): Promise<void> {
    const results = await Promise.allSettled(keys.map(key => dispose(key)))
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        const detail = result.reason instanceof Error ? result.reason.message : String(result.reason)
        this.logger.warn(`multi-root remote: ${kind} ${keys[index]} cleanup failed: ${detail}`)
      }
    }
  }

  /** The live SFTP generation — a sentinel when none is open. */
  sftpGenerationOf(environmentId: string): string {
    if (this.closed) return 'stale'
    return this.sftpResolved.get(environmentId)?.generation ?? 'stale'
  }

  /** Open (or join the in-flight open of) one environment's SFTP session. */
  async openSftp(environmentId: string, signal?: AbortSignal, expectedDigest?: string): Promise<SftpEnvironment> {
    this.assertOpen()
    signal?.throwIfAborted()
    this.requireEnvironmentDigest(environmentId, expectedDigest)
    let opening = this.sftpOpenings.get(environmentId)
    if (opening !== undefined) this.requireGate()
    if (opening === undefined) {
      const ownsSlot = () => this.sftpOpenings.get(environmentId) === pending
      const pending: Promise<SftpEnvironment> = this.openSftpFresh(environmentId, () => {
        if (ownsSlot()) this.markSftpStale(environmentId)
      }).then(async env => {
        if (this.closed || !ownsSlot()) {
          await env.dispose().catch(() => {})
          throw new SshEnvironmentError('remote-unavailable', this.closed
            ? 'the SSH environment manager is closed' : 'the SFTP opening was superseded')
        }
        this.sftpResolved.set(environmentId, env)
        return env
      }).catch(error => {
        if (ownsSlot()) this.sftpOpenings.delete(environmentId)
        throw error
      })
      opening = pending
      this.sftpOpenings.set(environmentId, opening)
    }
    const current = opening
    const resolveCurrent = async (promise: Promise<SftpEnvironment>): Promise<SftpEnvironment> => {
      const env = await promise
      this.assertOpen()
      if (this.sftpOpenings.get(environmentId) !== current) throw new SshEnvironmentError('remote-unavailable', 'the SFTP opening was superseded')
      return env
    }
    if (signal === undefined) return await resolveCurrent(opening)
    const aborted = Promise.withResolvers<never>()
    const abort = () => aborted.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try { return await resolveCurrent(Promise.race([opening, aborted.promise])) }
    finally { signal.removeEventListener('abort', abort) }
  }

  markSftpStale(environmentId: string): void {
    void this.disposeSftp(environmentId).catch(() => {})
  }

  disposeSftp(environmentId: string): Promise<void> {
    const opening = this.sftpOpenings.get(environmentId)
    const existing = this.sftpDisposals.get(environmentId)
    // The same environment can open a new SFTP generation while the previous
    // cleanup is in flight; both openings must be released.
    if (existing !== undefined && existing.opening === opening) return existing.disposal
    this.sftpOpenings.delete(environmentId)
    this.sftpResolved.delete(environmentId)
    const disposal = (async () => {
      if (opening === undefined) return
      const env = await opening.catch(() => undefined)
      await env?.dispose()
    })().catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      this.logger.warn(`multi-root remote: SFTP session ${environmentId} cleanup failed: ${detail}`)
      throw error
    }).finally(() => { this.cleanups.delete(disposal) })
    const record = { opening, disposal }
    this.sftpDisposals.set(environmentId, record)
    this.cleanups.add(disposal)
    void disposal.catch(() => {})
    return disposal
  }

  /** A copy owns its SFTP channel; interrupted requests cannot close a sibling's. */
  async openTransferSftp(environmentId: string, signal: AbortSignal, expectedDigest?: string): Promise<SftpEnvironment & { live(): boolean }> {
    return await this.openOwnedSftp(environmentId, signal, expectedDigest, this.transferSessions, 'transfer', 32)
  }

  /**
   * A directory listing owns its SFTP channel (ADR-0052 P3): the same
   * ownership machinery as a copy, on an independent session map and safety
   * cap, so a cancelled or stale browse closes only its own channel and can
   * never starve or close a copy's.
   */
  async openFilesSftp(environmentId: string, signal: AbortSignal, expectedDigest: string): Promise<SftpEnvironment & { live(): boolean }> {
    return await this.openOwnedSftp(environmentId, signal, expectedDigest, this.directorySessions, 'files', 8)
  }

  private async openOwnedSftp(
    environmentId: string,
    signal: AbortSignal,
    expectedDigest: string | undefined,
    sessions: Map<AbortController, { readonly environmentId: string; readonly settled: Promise<void> }>,
    purpose: 'transfer' | 'files',
    cap: number,
  ): Promise<SftpEnvironment & { live(): boolean }> {
    this.assertOpen()
    signal.throwIfAborted()
    this.requireEnvironmentDigest(environmentId, expectedDigest)
    if (sessions.size >= cap) throw new SshEnvironmentError(`${purpose}-unavailable`, 'too many active SFTP endpoints')
    const session = new AbortController()
    const settled = Promise.withResolvers<void>()
    const record = { environmentId, settled: settled.promise }
    sessions.set(session, record)
    const disown = () => { sessions.delete(session) }
    const openingSignal = AbortSignal.any([session.signal, signal])
    let disposal: Promise<void> | undefined
    try {
      const env = await this.openSftpFresh(environmentId, disown, openingSignal, purpose, expectedDigest)
      const dispose = (): Promise<void> => disposal ??= (async () => {
        session.signal.removeEventListener('abort', close)
        disown()
        try {
          await env.dispose()
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          this.logger.warn(`multi-root remote: ${purpose} ${environmentId} cleanup failed: ${detail}`)
          throw error
        } finally { settled.resolve() }
      })()
      const close = (): void => { void dispose().catch(() => {}) }
      session.signal.addEventListener('abort', close, { once: true })
      if (this.closed || openingSignal.aborted) {
        await dispose()
        if (this.closed) throw new SshEnvironmentError('remote-unavailable', 'the SSH environment manager is closed')
        openingSignal.throwIfAborted()
      }
      return { ...env, live: () => !this.closed && sessions.has(session), dispose }
    } catch (error) {
      disown()
      settled.resolve()
      throw error
    }
  }

  /** Same ordered refusals as open(), then the SFTP handshake + publish extensions. */
  private async openSftpFresh(
    environmentId: string,
    onLoss: () => void,
    signal?: AbortSignal,
    purpose: 'transfer' | 'files' = 'transfer',
    expectedDigest?: string,
  ): Promise<SftpEnvironment> {
    this.assertOpen()
    const environment = this.manifest.environments.find(entry => entry.environmentId === environmentId)
    if (environment === undefined) throw new SshEnvironmentError('unknown-environment', `no manifest environment "${environmentId}"`)
    this.requireGate()
    this.requireInitiator(environment)
    // The SFTP session is the transfer adapter, not the environment's exec
    // transport: a helper environment that declares `transfer` uses the same
    // alias's SFTP subsystem, and a device may be SFTP-only.
    if (environment.credentialIsolation !== 'attested' && !this.allowUnattested && !this.brokerCustody) {
      throw new SshEnvironmentError('credential-isolation-unattested', `environment "${environmentId}" is declared unattested; connections require an attested deployment`)
    }
    if (purpose === 'transfer' && environment.transfer === undefined) {
      throw new SshEnvironmentError('transfer-unavailable', `environment "${environmentId}" declares no transfer block`)
    }
    await this.verifyHostIdentity(environment)
    signal?.throwIfAborted()
    // Host verification is async: a personal rebind may have landed while it
    // ran, so a browse re-pins the digest before spawning any transport.
    if (purpose === 'files') this.requireEnvironmentDigest(environmentId, expectedDigest)
    const client = this.sftpFactory?.(environment, onLoss) ?? SftpClient.connect(environment.connection.host, { onLoss })
    const cancel = () => client.dispose()
    signal?.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(cancel, 15_000)
    timeout.unref()
    try {
      const version = await client.init()
      if (purpose === 'transfer'
        && (version.extensions['hardlink@openssh.com'] === undefined || version.extensions['fsync@openssh.com'] === undefined)) {
        client.dispose()
        throw new SshEnvironmentError('publish-unsupported', `environment "${environmentId}" lacks hardlink/fsync extensions`)
      }
      if (purpose === 'files' && version.version !== 3) {
        client.dispose()
        throw new SshEnvironmentError('capability-unsupported', `environment "${environmentId}" negotiated SFTP v${version.version}`)
      }
      if (this.closed) {
        client.dispose()
        throw new SshEnvironmentError('remote-unavailable', 'the SSH environment manager is closed')
      }
      this.logger.debug(`[sftp-env] ${environmentId} ready extensions ${Object.keys(version.extensions).join(',')}`)
      let disposal: Promise<void> | undefined
      return { environmentId, generation: randomUUID(), client, version, dispose: () => disposal ??= Promise.resolve(client.dispose()) }
    } catch (error) {
      client.dispose()
      throw error
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel) }
  }

  /** The full ordered admission: gate → transport → isolation → identity → load → mount. */
  private async openFresh(environmentId: string, bindingPath: string | undefined, lifetime: SshConnectionLifetime): Promise<SshEnvironment> {
    this.assertOpen()
    const environment = this.manifest.environments.find(entry => entry.environmentId === environmentId)
    if (environment === undefined) throw new SshEnvironmentError('unknown-environment', `no manifest environment "${environmentId}"`)
    this.requireGate()
    this.requireInitiator(environment)
    if (environment.transport !== 'helper') throw new SshEnvironmentError('transport-not-helper', `environment "${environmentId}" uses transport "${environment.transport}"`)
    // A helper installed before full-artifact integrity has no entry point to
    // verify its file set: refuse rather than trust the single-file digest.
    if (this.personalCustody && (environment.helper!.integrity !== 2 || environment.helper!.treeSha256 === undefined)) {
      throw new SshEnvironmentError('helper-outdated', 'the recorded Helper predates Host-pinned integrity; reinstall the Helper')
    }
    if (environment.credentialIsolation !== 'attested' && !this.allowUnattested && !this.brokerCustody) {
      throw new SshEnvironmentError('credential-isolation-unattested', `environment "${environmentId}" is declared unattested; connections require an attested deployment`)
    }
    const workspace = this.personalCustody ? bindingPath : environment.connection.workspace
    if (workspace === undefined || (this.personalCustody
      && !this.manifest.bindings.some(binding => binding.environmentId === environmentId && binding.path === workspace))) {
      throw new SshEnvironmentError('workspace-invalid', 'the Helper requires a declared remote Root')
    }
    const identity = await this.verifyHostIdentity(environment)
    const connection = environment.connection
    let launchEntry = connection.helperPath!
    if (this.personalCustody) {
      if (this.initiator?.kind === 'windows-openssh' && !lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
      if (this.verifyHelperArtifact !== undefined) await this.verifyHelperArtifact(environment, this.requireGate())
      if (this.initiator?.kind === 'windows-openssh' && !lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
      const verified = await verifyHelperEntry(this.exec, connection.host, connection.nodePath!, connection.helperPath!, environment.helper!.treeSha256!)
      const psk = clientPskPlan()
      if (psk.kind === 'fallback' && !verified.current) {
        throw new SshEnvironmentError('helper-outdated', 'the recorded Helper has no BoringSSL stream entry; reinstall the Helper')
      }
      // BoringSSL needs the additive stream-TLS entry; a plain-Node Host keeps
      // the recorded entry so the OpenSSL-to-OpenSSL path is byte-identical.
      if (psk.kind === 'fallback') launchEntry = verified.currentPath
    }
    const gate = this.requireGate()
    if (this.initiator?.kind === 'windows-openssh' && !lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
    const modules = await loadHostSshPackages(gate) as Record<string, Record<string, unknown> & { default?: Record<string, unknown> }>
    const exported = (pkg: string, name: string) => modules[pkg]![name] ?? modules[pkg]!.default?.[name]
    const config: SshHelperConnectionConfig = {
      host: connection.host,
      launch: { kind: 'node-script', node: connection.nodePath! },
      helper: launchEntry, helperHash: environment.helper!.sha256,
      workspace,
    }
    const custom = this.connectionFactory?.({ environment, config, gate, lifetime })
    const ssh = custom === undefined ? exported('@deepseek-ai/dsh-ssh', 'SshConnection') : await custom
    if (this.initiator?.kind === 'windows-openssh' && !lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Helper opening no longer owns its generation')
    const ctx = new Context()
    const mount = ctx.plugin.bind(ctx) as (plugin: unknown, config?: unknown) => { dispose(): Promise<void> }
    await mountSessionDataProvider(mount)
    const fibers = [
      mount(SessionProjectionRegistry),
      mount(SandboxPolicyService, { mode: 'read-only', workspaceRoot: workspace }),
      mount(ssh, config),
      mount(exported('@deepseek-ai/dsh-fs-ssh', 'SshFileSystem')),
      mount(exported('@deepseek-ai/dsh-subprocess-ssh', 'SshSubprocessRuntime')),
      mount(exported('@deepseek-ai/dsh-sandbox-ssh', 'SshSandboxProvider')),
    ]
    try {
      await Promise.all(fibers)
      const services = ctx as unknown as {
        ssh: { ready: Promise<Record<string, unknown>>; assertOpen(): void }
        fs: unknown
        sandbox: unknown
        subprocess: unknown
      }
      const hello = await services.ssh.ready
      if (hello.platform !== environment.platform) {
        throw new SshEnvironmentError('platform-mismatch', `environment "${environmentId}" declares "${environment.platform}" but reports "${String(hello.platform)}"`)
      }
      if (this.closed) throw new SshEnvironmentError('remote-unavailable', 'the SSH environment manager is closed')
      this.logger.debug(`[ssh-env] ${environmentId} ready as ${identity.user}@${identity.hostname} protocol ${String(hello.protocol)}`)
      let disposal: Promise<void> | undefined
      const env: SshEnvironment = {
        environmentId, generation: randomUUID(),
        hello: { platform: hello.platform, workspace: hello.workspace, executable: hello.executable, protocol: hello.protocol },
        fs: services.fs, sandbox: services.sandbox as SshEnvironment['sandbox'], subprocess: services.subprocess as SshEnvironment['subprocess'],
        assertAlive: () => services.ssh.assertOpen(),
        dispose: () => disposal ??= this.disposeFibers(environmentId, fibers),
      }
      return env
    } catch (error) {
      await this.disposeFibers(environmentId, fibers)
      throw error
    }
  }

  /** Release one environment's fibers in reverse mount order, independently. */
  private async disposeFibers(environmentId: string, fibers: readonly { dispose(): Promise<void> }[]): Promise<void> {
    for (const fiber of [...fibers].reverse()) {
      try { await fiber.dispose() } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        this.logger.warn(`multi-root remote: environment ${environmentId} teardown failed: ${detail}`)
      }
    }
  }

  /**
   * Host identity binding: `ssh -G` resolves the alias the deployer named; the
   * account and host key must be the ones the manifest declares — a resolved
   * identity that drifts from the manifest is a refusal, never a hint.
   */
  private async verifyHostIdentity(environment: RemoteEnvironment): Promise<SshHostIdentity> {
    return await verifySshHostIdentity(environment, {
      personalCustody: this.personalCustody,
      exec: this.exec,
      managedKnownHostsFile: this.managedKnownHostsFile,
      readFile: this.readFile,
      ...(this.mapKnownHostsFile === undefined ? {} : { mapKnownHostsFile: this.mapKnownHostsFile }),
    })
  }
}
