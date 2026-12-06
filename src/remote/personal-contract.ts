/**
 * Browser-safe wire shapes for the personal-mode SSH management endpoints
 * (ADR-0049 §2/§6). Separate from the roots and remotes contracts, same
 * PANEL_CHANNEL. Every request carries `sessionId`; the host derives the
 * primary root from the live session. Plugin settings use a separate channel
 * that exposes connection management without the workspace operations.
 *
 * No endpoint ever returns secret material: credential answers are metadata
 * views only, and `sshHostKeyScan` hands back a short-lived scan token whose
 * known_hosts line stays server-side.
 */
import { z } from 'zod'
import { sshDependencyViewSchema } from './ssh-diagnostics.ts'
import { isWslDistributionName, windowsInitiatorIdentitySchema } from './initiator/identity.ts'

export const SSH_SETTINGS_CHANNEL = '/multi-root-workspace-ssh-settings'

/** Personal endpoint names, relative to the panel channel. */
export const SSH_ENDPOINTS = [
  'sshState',
  'sshCredentialGenerate',
  'sshCredentialImport',
  'sshCredentialPassword',
  'sshCredentialRemove',
  'sshConfigAliases',
  'sshListDirectories',
  'sshHostKeyScan',
  'sshEnvironmentSave',
  'sshEnvironmentRemove',
  'sshEnvironmentTest',
  'sshHelperInstall',
  'sshAccessKeyInstall',
  'sshBindingSave',
  'sshBindingRemove',
  'sshConfigLink',
  'sshDependencyInstall',
] as const

export type SshEndpoint = (typeof SSH_ENDPOINTS)[number]

const sessionId = z.string().min(1)
// Same rule the personal config, the deployment manifest, and the broker
// protocol persist: 3–63 chars, lowercase slug — the wire must not accept
// an id the store would refuse.
const environmentId = z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/)
const label = z.string().min(1).max(128)
const revision = z.number().int().min(0)

const endpointDraft = z.object({
  hostname: z.string().min(1).max(253).refine(value => !/\s/.test(value) && !value.startsWith('-'), 'invalid hostname'),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1).max(64).refine(value => !/\s/.test(value) && !value.startsWith('-'), 'invalid user'),
})

const credentialDraft = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ssh-config'), alias: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/) }),
  z.object({ kind: z.literal('managed'), credentialId: z.string().min(1), accessKeyId: z.string().min(1).optional() }),
])

/** The environment draft the client sends — never a hostKey line, never secrets. */
export const environmentDraftSchema = z.object({
  environmentId,
  displayName: z.string().max(128).optional(),
  platform: z.enum(['linux', 'darwin']),
  endpoint: endpointDraft,
  credential: credentialDraft,
  // The draft carries the FULL exec stanza — the client materializes the
  // documented defaults and the host stores them verbatim (the same shape
  // `PersonalEnvironment.exec` validates on write).
  exec: z.object({
    shell: z.array(z.string().min(1)).min(1).max(8),
    env: z.record(z.string(), z.string()),
    maxTimeoutMs: z.number().int().min(1).max(3_600_000),
    stdoutLimit: z.number().int().min(1).max(16 * 1024 * 1024),
    stderrLimit: z.number().int().min(1).max(16 * 1024 * 1024),
    terminateGraceMs: z.number().int().min(0).max(60_000),
  }).strict().optional(),
  transfer: z.object({
    maxBytes: z.number().int().min(1), timeoutMs: z.number().int().min(1),
  }).optional(),
})


/** The stored Windows initiator choice; never a runtime path, pin, or secret. */
export const windowsInitiatorChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('windows-openssh') }).strict(),
  z.object({ kind: z.literal('wsl'), distribution: z.string().refine(isWslDistributionName) }).strict(),
])
export type WindowsInitiatorChoiceView = z.infer<typeof windowsInitiatorChoiceSchema>

const sshRemoteStatusSchema = z.object({ state: z.string(), reason: z.string().optional(), code: z.string().optional(), diagnostic: z.string().optional() }).strict()

/** The Settings-facing initiator projection: names and status only, never trusted paths or pins. */
export const sshInitiatorViewSchema = z.object({
  revision: z.number().int().min(0),
  selection: windowsInitiatorChoiceSchema.nullable(),
  effective: windowsInitiatorIdentitySchema.nullable(),
  status: sshRemoteStatusSchema,
  /** Installed user distributions ∪ exact trusted rows; never paths or pins. */
  wslDistributions: z.array(z.string()),
  /** Distribution names with a usable Bridge pin: trusted rows with a pin plus Host deployment records. */
  initializedDistributions: z.array(z.string()),
  selectionError: z.object({ code: z.string(), message: z.string(), diagnostic: z.string().optional() }).strict().optional(),
}).strict()
export type SshInitiatorView = z.infer<typeof sshInitiatorViewSchema>

export const sshInitiatorSelectRequestSchema = z.object({
  revision: z.number().int().min(0),
  choice: windowsInitiatorChoiceSchema.nullable(),
}).strict()
export type SshInitiatorSelectRequest = z.infer<typeof sshInitiatorSelectRequestSchema>

/** One explicit Host-side Bridge deployment; the runtime paths are user input, the pin is not. */
export const sshInitiatorInitializeRequestSchema = z.object({
  distribution: z.string().refine(isWslDistributionName),
  node: z.string().min(1).max(4096),
  ssh: z.string().min(1).max(4096),
  npm: z.string().min(1).max(4096),
}).strict()
export type SshInitiatorInitializeRequest = z.infer<typeof sshInitiatorInitializeRequestSchema>
/** The dependency-repair request is deliberately empty: package names, versions, argv, cwd, and profile are Host-derived. */
export const sshDependencyInstallRequestSchema = z.object({}).strict()
export type SshDependencyInstallRequestPayload = z.infer<typeof sshDependencyInstallRequestSchema>

export const sshDependencyInstallResultSchema = z.object({
  status: z.enum(['ready', 'restart-required']),
  dependencies: sshDependencyViewSchema,
}).strict()
export type SshDependencyInstallResultPayload = z.infer<typeof sshDependencyInstallResultSchema>

const requestSchemas = {
  sshState: z.object({}).strict(),
  sshDependencyInstall: sshDependencyInstallRequestSchema,
  // Read-only helpers for setup: local Host aliases and the
  // remote directory picker. Neither answer carries file or secret bytes.
  sshConfigAliases: z.object({}).strict(),
  sshListDirectories: z.object({
    environmentId, path: z.string().max(4096).optional(),
  }).strict(),
  sshCredentialGenerate: z.object({ label }).strict(),
  sshCredentialImport: z.object({ label, privateKey: z.string().min(1).max(32_768), passphrase: z.string().max(1024).optional() }).strict(),
  sshCredentialPassword: z.object({ label, password: z.string().min(1).max(4096) }).strict(),
  sshCredentialRemove: z.object({ id: z.string().min(1) }).strict(),
  // An alias scan resolves `ssh -G <alias>` on the host instead of touching
  // the network: the answer carries the user's own known_hosts fingerprint
  // plus the resolved endpoint, which is exactly what `sshEnvironmentSave`
  // re-verifies for an ssh-config environment. Hostname may be omitted when
  // the alias names the target.
  sshHostKeyScan: z.object({
    hostname: z.string().min(1).max(253).optional(),
    port: z.number().int().min(1).max(65535),
    alias: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
  }).strict().refine(value => value.alias !== undefined || value.hostname !== undefined, { message: 'hostname or alias is required' }),
  sshEnvironmentSave: z.object({
    revision, intent: z.enum(['create', 'update']), environment: environmentDraftSchema,
    hostKeyToken: z.string().min(1).optional(), fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/=]+$/),
  }).strict(),
  sshEnvironmentRemove: z.object({ revision, environmentId }).strict(),
  sshEnvironmentTest: z.object({ environmentId }).strict(),
  sshHelperInstall: z.object({ revision, environmentId, nodePath: z.string().min(1).optional() }).strict(),
  sshAccessKeyInstall: z.object({ revision, environmentId }).strict(),
  sshBindingSave: z.object({
    revision,
    binding: z.object({
      environmentId,
      // Omit for creation. An explicit ID identifies an existing binding to edit.
      rootId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
      path: z.string().min(1).max(4096),
      // The operator's stable-SFTP-path browsing opt-in (ADR-0052): present
      // only where the editor's checkbox set it; host manifest validation
      // stays authoritative on the read dependency and runtime admission.
      directoryListing: z.literal('stable-path').optional(),
      // The stable-path file preview opt-in (ADR-0053): same assertion class
      // as directoryListing extended to the target file's name/object mapping.
      filePreview: z.literal('stable-path').optional(),
      // The stable-path workspace search opt-in (ADR-0054): same assertion
      // class extended to bounded traversal and in-root ignore-file reads.
      fileSearch: z.literal('stable-path').optional(),
      // The stable-path bounded-download opt-in (ADR-0054): same assertion
      // class extended to whole-file pull transfers incl. hard-link source
      // stability.
      fileDownload: z.literal('stable-path').optional(),
      actions: z.array(z.enum(['read', 'write', 'exec'])).min(1),
      transfers: z.array(z.object({
        direction: z.enum(['import', 'export']),
        peer: z.object({ environmentId: z.union([z.literal('local'), environmentId]), rootId: z.string() }),
      })).optional(),
    }).strict(),
  }).strict(),
  sshBindingRemove: z.object({ revision, environmentId, rootId: z.string().min(1) }).strict(),
  sshConfigLink: z.object({}).strict(),
} as const

type SshRequest = {
  [E in SshEndpoint]: E extends 'sshState' | 'sshConfigAliases' | 'sshConfigLink' | 'sshDependencyInstall'
    ? { endpoint: E }
    : { endpoint: E } & z.infer<(typeof requestSchemas)[E]>
}[SshEndpoint]
export type SshCall = SshRequest & { sessionId: string }
const SSH_SETTINGS_ENDPOINTS = [
  'sshState', 'sshConfigAliases', 'sshCredentialGenerate', 'sshCredentialImport', 'sshCredentialPassword',
  'sshCredentialRemove', 'sshHostKeyScan', 'sshEnvironmentSave', 'sshEnvironmentRemove', 'sshEnvironmentTest',
  'sshHelperInstall', 'sshAccessKeyInstall', 'sshConfigLink', 'sshDependencyInstall',
] as const satisfies readonly SshEndpoint[]
export type SshSettingsCall = Extract<SshRequest, { endpoint: typeof SSH_SETTINGS_ENDPOINTS[number] }>

/** One parsed request, mirroring the worktree contract's vocabulary. */
export type SshParsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

function parseRequest(endpoint: SshEndpoint, payload: unknown): SshParsed<SshRequest> {
  const parsed = requestSchemas[endpoint].safeParse(payload)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, message: `the ${endpoint} request is invalid: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim() }
  }
  return { ok: true, value: { endpoint, ...parsed.data } as SshRequest }
}

export function parseSshCall(endpoint: SshEndpoint, payload: unknown): SshParsed<SshCall> {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, message: 'an SSH request must be an object' }
  }
  const { sessionId: id, ...request } = payload as Record<string, unknown>
  const parsedSession = sessionId.safeParse(id)
  if (!parsedSession.success) return { ok: false, message: 'the SSH request requires a sessionId' }
  const parsed = parseRequest(endpoint, request)
  return parsed.ok ? { ok: true, value: { ...parsed.value, sessionId: parsedSession.data } } : parsed
}

/** Settings may only manage the globally stored connection and its credentials. */
export function parseSshSettingsCall(endpoint: string, payload: unknown): SshParsed<SshSettingsCall> {
  if (!(SSH_SETTINGS_ENDPOINTS as readonly string[]).includes(endpoint)) {
    return { ok: false, message: 'unknown SSH settings endpoint' }
  }
  return parseRequest(endpoint as SshEndpoint, payload) as SshParsed<SshSettingsCall>
}

export const sshSettingsViewSchema = z.strictObject({
  dependencies: sshDependencyViewSchema.optional(),
  custodyMode: z.enum(['personal', 'team', 'hardened']),
  status: sshRemoteStatusSchema,
  initiator: sshInitiatorViewSchema.optional(),
  connections: z.array(z.strictObject({
    environmentId: z.string(),
    platform: z.string(),
    // SSH URI authority, without a trailing slash or path.
    target: z.string(),
    displayName: z.string().optional(),
  })),
})
export type SshSettingsView = z.infer<typeof sshSettingsViewSchema>

/** What the panel sees of one credential — never key or password bytes. */
export interface CredentialPublicView {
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

/** What the panel sees of one personal environment (mirrors the file shape). */
export interface SshEnvironmentView {
  readonly environmentId: string
  readonly displayName?: string | undefined
  readonly platform: 'linux' | 'darwin'
  readonly endpoint: { readonly hostname: string; readonly port: number; readonly user: string }
  readonly credential:
    | { readonly kind: 'ssh-config'; readonly alias: string }
    | { readonly kind: 'managed'; readonly credentialId: string; readonly accessKeyId?: string | undefined }
  readonly hostKey: string
  readonly helper: {
    readonly nodePath: string
    readonly helperPath: string
    readonly sha256: string
    readonly protocol: number
  } | null
  readonly exec?: {
    readonly shell: readonly string[]
    readonly env: Record<string, string>
    readonly maxTimeoutMs: number
    readonly stdoutLimit: number
    readonly stderrLimit: number
    readonly terminateGraceMs: number
  } | undefined
  readonly transfer?: { readonly maxBytes: number; readonly timeoutMs: number } | undefined
}

/** What the panel sees of one personal binding for its primary. */
export interface SshBindingView {
  readonly environmentId: string
  readonly rootId: string
  readonly path: string
  /** The stable-SFTP-path browsing opt-in; absent means unsupported and draws no rows. */
  readonly directoryListing?: 'stable-path' | undefined
  /** The stable-path file preview opt-in; absent means read-only browsing only. */
  readonly filePreview?: 'stable-path' | undefined
  /** The stable-path workspace search opt-in; absent means no Host-side search. */
  readonly fileSearch?: 'stable-path' | undefined
  /** The stable-path bounded-download opt-in; absent means no save/download rows. */
  readonly fileDownload?: 'stable-path' | undefined
  readonly actions: readonly ('read' | 'write' | 'exec')[]
  readonly transfers?: readonly {
    readonly direction: 'import' | 'export'
    readonly peer: { readonly environmentId: string; readonly rootId: string }
  }[] | undefined
}

export type SshBindingDraft = Omit<SshBindingView, 'rootId'> & { readonly rootId?: string }

/** The Host aliases the Add form may suggest from the user's ~/.ssh/config. */
export interface SshAliasesView {
  readonly aliases: readonly string[]
}

/** One selectable remote directory (names only; never file contents). */
export interface RemoteDirectoryEntry {
  readonly name: string
  readonly path: string
}

/** One read-only remote directory page. */
export interface RemoteDirectoryListing {
  readonly path: string
  readonly parent: string
  readonly entries: readonly RemoteDirectoryEntry[]
}

const environmentViewSchema = z.object({
  environmentId: z.string(),
  displayName: z.string().optional(),
  platform: z.enum(['linux', 'darwin']),
  endpoint: z.object({ hostname: z.string(), port: z.number().int(), user: z.string() }),
  credential: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('ssh-config'), alias: z.string() }),
    z.object({ kind: z.literal('managed'), credentialId: z.string(), accessKeyId: z.string().optional() }),
  ]),
  hostKey: z.string(),
  helper: z.object({ nodePath: z.string(), helperPath: z.string(), sha256: z.string(), protocol: z.number() }).nullable(),
  exec: z.object({
    shell: z.array(z.string()), env: z.record(z.string(), z.string()),
    maxTimeoutMs: z.number(), stdoutLimit: z.number(), stderrLimit: z.number(), terminateGraceMs: z.number(),
  }).optional(),
  transfer: z.object({ maxBytes: z.number(), timeoutMs: z.number() }).optional(),
})

const bindingViewSchema = z.object({
  environmentId: z.string(), rootId: z.string(), path: z.string(),
  directoryListing: z.literal('stable-path').optional(),
  filePreview: z.literal('stable-path').optional(),
  fileSearch: z.literal('stable-path').optional(),
  fileDownload: z.literal('stable-path').optional(),
  actions: z.array(z.enum(['read', 'write', 'exec'])),
  transfers: z.array(z.object({
    direction: z.enum(['import', 'export']),
    peer: z.object({ environmentId: z.string(), rootId: z.string() }),
  })).optional(),
})

/** The personal-mode section state every mutation answers. */
export interface SshStateView {
  readonly mode: 'personal'
  readonly enabled: boolean
  /** Whether ~/.ssh/config includes the managed ssh_config. */
  readonly linked: boolean
  /** The personal config revision for CAS writes. */
  readonly revision: number
  readonly environments: readonly SshEnvironmentView[]
  readonly credentials: readonly CredentialPublicView[]
  /** Bindings for THIS session's primary root only. */
  readonly bindings: readonly SshBindingView[]
}

const sshStateSchema = z.object({
  mode: z.literal('personal'),
  enabled: z.boolean(),
  linked: z.boolean(),
  revision: z.number().int().min(0),
  environments: z.array(environmentViewSchema),
  credentials: z.array(z.object({
    id: z.string(), label: z.string(), kind: z.enum(['key', 'password']),
    publicKey: z.string().optional(), fingerprint: z.string().optional(), createdAt: z.string(),
    purpose: z.literal('access-key').optional(), environmentId: z.string().optional(),
  })),
  bindings: z.array(bindingViewSchema),
})

const hostKeySchema = z.object({ type: z.string(), fingerprint: z.string() })
const sshScanResultSchema = z.object({
  token: z.string(),
  keys: z.array(hostKeySchema),
  // Set on alias scans: the `ssh -G` resolved endpoint the fingerprint was
  // proven against, so the form can show the real target.
  endpoint: z.object({ hostname: z.string(), port: z.number().int(), user: z.string() }).optional(),
})
const connectionTestSchema = z.object({
  platform: z.string(), nodePath: z.string().optional(), nodeVersion: z.string().optional(),
})
const sshAliasesViewSchema = z.object({ aliases: z.array(z.string()) })
const remoteDirectoryListingSchema = z.object({
  path: z.string(),
  parent: z.string(),
  entries: z.array(z.object({ name: z.string(), path: z.string() })),
})

/**
 * Validate one endpoint answer when it arrives.
 * @param endpoint - the endpoint name.
 * @param value - the raw endpoint value.
 * @returns the answer, or the reason it is not one.
 */
export function parseSshAnswer(endpoint: SshEndpoint, value: unknown): SshParsed<unknown> {
  const schema = endpoint === 'sshDependencyInstall' ? sshDependencyInstallResultSchema
    : endpoint === 'sshHostKeyScan' ? sshScanResultSchema
      : endpoint === 'sshEnvironmentTest' ? connectionTestSchema
      : endpoint === 'sshConfigAliases' ? sshAliasesViewSchema
        : endpoint === 'sshListDirectories' ? remoteDirectoryListingSchema
          : sshStateSchema
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, message: `the ${endpoint} answer is invalid: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim() }
  }
  return { ok: true, value: parsed.data }
}
