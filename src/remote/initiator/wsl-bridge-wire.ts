/** Shared WSL Bridge stdio wire contracts. The transport is the official length-prefixed JSON codec only; SSH/credential semantics stay upstream. */
import { isIP } from 'node:net'
import { z } from 'zod'
import { WSL_BRIDGE_RELEASE } from './wsl-deployment.ts'
import { HELPER_INSTALL_FAILURE_CODES } from './management-helper-install.ts'
import { isRemoteNodePath, sshFailureDetailsSchema } from '../ssh-diagnostics.ts'
import { REMOTE_FILE_PREVIEW_LIMITS, REMOTE_FILES_DOWNLOAD_LIMITS, REMOTE_FILES_LIMITS, remoteFilesListing } from '../files-contract.ts'

export const BRIDGE_PROTOCOL = 1
export const BRIDGE_MAX_FRAME = 2 * 1024 * 1024
export const BRIDGE_MAX_REQUESTS = 32
export const BRIDGE_MAX_DATA = 128 * 1024

const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const token = z.string().uuid()
const normalizedPosixPath = (value: string): boolean => value === '/' || (value.startsWith('/') && !value.includes('\0') && !value.split('/').slice(1).some(part => part === '' || part === '.' || part === '..'))
const posixPath = z.string().min(1).max(4096).refine(normalizedPosixPath)
const filesPath = z.string().min(1).max(REMOTE_FILES_LIMITS.absolutePathBytes).refine(value => normalizedPosixPath(value) && Buffer.byteLength(value) <= REMOTE_FILES_LIMITS.absolutePathBytes)
const environmentId = z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/u)
const generation = z.string().min(1).max(128)
const hostKeyFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/u)
const managedKnownHostLine = z.string().min(1).max(16384).regex(/^[^\s]+ (?:ssh-|ecdsa-|sk-)[\w@.-]+ [A-Za-z0-9+/]+={0,2}$/u)
const validScanHost = (hostname: string): boolean => isIP(hostname) !== 0 || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname)

export const wslBridgeAckSchema = z.object({
  protocol: z.literal(1),
  release: z.literal(WSL_BRIDGE_RELEASE),
  nonce: z.string().uuid(),
  digest,
}).strict()

export const wslBridgeManifestParamsSchema = wslBridgeAckSchema.extend({
  manifest: z.string().max(1_900_000),
}).strict()

const base64 = (maximum: number) => z.string().max(maximum * 2).refine(value => {
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) return false
  const bytes = Buffer.from(value, 'base64')
  try {
    return bytes.length <= maximum && bytes.toString('base64') === value
  } finally {
    bytes.fill(0)
  }
})

const filesHandle = base64(256).refine(value => value.length > 0)

const personalManaged = z.object({
  key: base64(128 * 1024).refine(value => value.length > 0),
  knownHost: managedKnownHostLine,
}).strict()

const attrsSchema = z.object({
  flags: z.number().int().nonnegative(),
  size: z.number().int().nonnegative().optional(),
  uid: z.number().int().nonnegative().optional(),
  gid: z.number().int().nonnegative().optional(),
  permissions: z.number().int().nonnegative().optional(),
  atime: z.number().int().nonnegative().optional(),
  mtime: z.number().int().nonnegative().optional(),
}).strict()

const collectSchema = z.object({
  maxBytes: z.number().int().min(1).max(32 * 1024 * 1024),
  spill: z.object({ maxBytes: z.number().int().min(1).max(64 * 1024 * 1024) }).strict().optional(),
}).strict()
export const wslBridgeSpawnSpecSchema = z.object({
  argv: z.array(z.string().max(4096)).min(1).max(128).refine(argv => argv[0] !== undefined && argv[0].length > 0),
  cwd: posixPath,
  env: z.record(z.string(), z.string().nullable()).optional(),
  stdio: z.object({
    stdin: z.literal('ignore'),
    stdout: collectSchema,
    stderr: collectSchema,
  }).strict(),
  graceMs: z.number().int().min(0).max(60_000),
}).strict()

export const wslBridgeConfinePolicySchema = z.object({
  mode: z.enum(['read-only', 'workspace-write']),
  workspaceRoot: posixPath,
  sessionId: z.string().min(1).max(256),
}).strict()

const personalBrowseParams = z.object({
  environmentId,
  path: z.string().max(4096).refine(value => value === '' || (value.startsWith('/') && !value.includes('\0'))).optional(),
  managed: personalManaged.optional(),
}).strict()
const personalTestParams = personalBrowseParams.omit({ path: true })
const remoteNodePath = z.string().min(1).max(4096).refine(isRemoteNodePath)
const personalInstallHelperParams = personalBrowseParams.omit({ path: true }).extend({
  nodePath: z.string().max(4096).refine(isRemoteNodePath).optional(),
}).strict()
const personalInstallHelperRecord = z.object({
  nodePath: remoteNodePath,
  helperPath: remoteNodePath,
  sha256: digest,
  treeSha256: digest,
  integrity: z.literal(2),
  protocol: z.literal(3),
}).strict()
const personalInstallHelperDetails = sshFailureDetailsSchema.pick({
  stage: true, remediation: true, retryable: true, exitCode: true, remoteState: true,
}).strict()
const personalInstallHelperResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), helper: personalInstallHelperRecord }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(HELPER_INSTALL_FAILURE_CODES), details: personalInstallHelperDetails }).strict(),
])
const personalAccessKeyParams = z.object({
  environmentId,
  action: z.enum(['install', 'remove']),
  accessKey: z.object({
    id: z.string().regex(/^[0-9a-f]{12}$/u),
    publicKey: z.string().min(1).max(512),
  }).strict(),
  knownHost: managedKnownHostLine,
  auth: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('key'), key: personalManaged.shape.key }).strict(),
    z.object({ kind: z.literal('password'), secret: base64(4096).refine(value => value.length > 0) }).strict(),
  ]),
}).strict()

const linkEnvironmentIds = z.array(environmentId).max(20).refine(ids => new Set(ids).size === ids.length)
const personalLinkStatusParams = z.object({ store: digest, digest, environmentIds: linkEnvironmentIds, toolEnvironmentId: environmentId.optional() }).strict().refine(value => value.toolEnvironmentId === undefined || value.environmentIds.includes(value.toolEnvironmentId))
const personalLinkPublishParams = z.object({
  store: digest,
  digest,
  targets: z.array(personalManaged.extend({ environmentId })).max(20).refine(targets =>
    new Set(targets.map(({ environmentId: id }) => id)).size === targets.length
    && targets.reduce((sum, target) => sum + Buffer.byteLength(target.key, 'base64') + Buffer.byteLength(target.knownHost), 0) <= 1024 * 1024),
}).strict()
const personalLinkReceipt = z.object({
  store: digest,
  digest,
  userConfigDigest: digest,
  backupName: z.string().regex(/^config\.dsh-backup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u).optional(),
  backupDigest: digest.optional(),
}).strict().refine(receipt => (receipt.backupName === undefined) === (receipt.backupDigest === undefined))

export const wslBridgeSchemas = {
  empty: z.object({}).strict(),
  closeResult: z.object({ closed: z.literal(true) }).strict(),
  hello: z.record(z.string(), z.unknown()),
  personalCapabilitiesResult: z.object({ version: z.literal(1) }).strict(),
  personalAliasesResult: z.object({ aliases: z.array(z.string().min(1).max(1_048_576)).max(524_288) }).strict(),
  personalIdentityParams: z.object({ alias: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u) }).strict(),
  personalIdentityResult: z.object({
    endpoint: z.object({
      hostname: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65535),
      user: z.string().min(1).max(64),
    }).strict(),
    fingerprint: hostKeyFingerprint,
  }).strict(),
  personalScanCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  personalScanParams: z.object({
    hostname: z.string().max(253).refine(validScanHost),
    port: z.number().int().min(1).max(65535),
  }).strict(),
  personalScanResult: z.object({
    keys: z.array(z.object({ type: z.string().min(1).max(128), fingerprint: hostKeyFingerprint, line: managedKnownHostLine }).strict()).min(1).max(16),
  }).strict(),
  personalBrowseParams,
  personalTestParams,
  personalTestCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  personalInstallHelperCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  personalInstallHelperParams,
  personalInstallHelperResult,
  personalAccessKeyCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  personalAccessKeyParams,
  personalLinkCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  personalLinkStatusParams,
  personalLinkPublishParams,
  personalLinkReceipt,
  personalLinkStatusResult: z.object({ linked: z.boolean(), stamp: digest.optional() }).strict(),
  personalTestResult: z.object({
    platform: z.enum(['linux', 'darwin', 'unsupported']),
    nodePath: z.string().max(4096).optional(),
    nodeVersion: z.string().max(256).optional(),
  }).strict(),
  personalBrowseResult: z.object({
    path: posixPath,
    parent: posixPath,
    entries: z.array(z.object({ name: z.string().min(1).max(4096), path: posixPath }).strict()).max(500),
  }).strict(),
  helperOpenParams: z.object({ environmentId, workspace: posixPath.optional(), expectedDigest: digest.optional() }).strict(),
  helperOpenResult: z.object({ token, generation, hello: z.record(z.string(), z.unknown()) }).strict(),
  helperTokenParams: z.object({ token }).strict(),
  helperHealthResult: z.object({ ok: z.literal(true) }).strict(),
  helperConfineParams: z.object({ token, argv: z.array(z.string().max(4096)).min(1).max(128).refine(argv => argv[0] !== undefined && argv[0].length > 0), policy: wslBridgeConfinePolicySchema }).strict(),
  helperConfineResult: z.object({ argv: z.array(z.string()), enforcement: z.string().max(64), ticket: token }).strict(),
  helperSpawnParams: z.object({ token, ticket: token, spec: wslBridgeSpawnSpecSchema }).strict(),
  helperSpawnResult: z.object({ process: token }).strict(),
  processStartedResult: z.object({ started: z.literal(true) }).strict(),
  processDoneResult: z.object({ exitCode: z.number().int().nullable(), signal: z.string().nullable() }).strict(),
  processOutputParams: z.object({ token, stream: z.enum(['stdout', 'stderr']), cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
  processOutputResult: z.object({ text: z.string().max(65_536), nextCursor: z.number().int().nonnegative(), done: z.boolean(), totalBytes: z.number().int().nonnegative(), lossy: z.boolean() }).strict(),
  processWaitParams: z.object({ token, timeoutMs: z.number().int().min(1).max(3_600_000) }).strict(),
  processWaitResult: z.object({ exited: z.boolean() }).strict(),
  sftpOpenParams: z.object({ environmentId, expectedDigest: digest.optional() }).strict(),
  sftpOpenResult: z.object({ token, generation, version: z.object({ version: z.number().int(), extensions: z.record(z.string(), z.string()) }).strict() }).strict(),
  sftpTokenParams: z.object({ token }).strict(),
  filesCapabilityResult: z.object({ version: z.literal(1) }).strict(),
  filesOpenParams: z.object({ token, environmentId, expectedDigest: digest }).strict(),
  filesPathParams: z.object({ token, path: filesPath }).strict(),
  filesPathResult: z.object({ path: filesPath }).strict(),
  filesListingResult: remoteFilesListing,
  filesHandleResult: z.object({ handle: filesHandle }).strict(),
  filesHandleParams: z.object({ token, handle: filesHandle }).strict(),
  filesReadParams: z.object({ token, handle: filesHandle, offset: z.number().int().min(0).max(REMOTE_FILES_DOWNLOAD_LIMITS.bytes), length: z.number().int().min(1).max(REMOTE_FILE_PREVIEW_LIMITS.blockBytes) }).strict(),
  filesReadResult: z.object({ data: base64(BRIDGE_MAX_DATA).refine(value => value.length > 0).nullable() }).strict(),
  sftpRealpathParams: z.object({ token, path: posixPath }).strict(),
  sftpRealpathResult: z.object({ path: posixPath }).strict(),
  sftpLstatParams: z.object({ token, path: posixPath }).strict(),
  sftpLstatResult: z.object({ attrs: attrsSchema }).strict(),
  sftpOpenFileParams: z.object({ token, path: posixPath, pflags: z.number().int().nonnegative().max(255), permissions: z.number().int().nonnegative().max(0o7777).optional() }).strict(),
  sftpOpenFileResult: z.object({ handle: base64(4096) }).strict(),
  sftpHandleParams: z.object({ token, handle: base64(4096) }).strict(),
  sftpReadParams: z.object({ token, handle: base64(4096), offset: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/u), length: z.number().int().min(0).max(BRIDGE_MAX_DATA) }).strict(),
  sftpReadResult: z.object({ data: base64(BRIDGE_MAX_DATA) }).strict(),
  sftpWriteParams: z.object({ token, handle: base64(4096), offset: z.string().regex(/^(?:0|[1-9][0-9]{0,18})$/u), data: base64(BRIDGE_MAX_DATA) }).strict(),
  sftpRemoveParams: z.object({ token, path: posixPath }).strict(),
  sftpHardlinkParams: z.object({ token, oldPath: posixPath, newPath: posixPath }).strict(),
  unitResult: z.object({ ok: z.literal(true) }).strict(),
} as const

export type WslBridgeAck = z.infer<typeof wslBridgeAckSchema>
export type WslBridgeSpawnSpec = z.infer<typeof wslBridgeSpawnSpecSchema>
export type WslPersonalBrowse = z.infer<typeof wslBridgeSchemas.personalBrowseParams>
export type WslPersonalIdentity = z.infer<typeof wslBridgeSchemas.personalIdentityResult>
export type WslPersonalTest = z.infer<typeof wslBridgeSchemas.personalTestParams>
export type WslPersonalInstallHelper = z.infer<typeof wslBridgeSchemas.personalInstallHelperParams>
export type WslPersonalAccessKey = z.infer<typeof wslBridgeSchemas.personalAccessKeyParams>
export type WslPersonalLinkPublish = z.infer<typeof wslBridgeSchemas.personalLinkPublishParams>
export type WslPersonalLinkStatus = z.infer<typeof wslBridgeSchemas.personalLinkStatusParams>

export const wslBridgeProtocolError = (): Error => new Error('wsl-bridge-protocol-invalid')

export function encodeWslBridgeError(error: unknown): Error {
  const code = (error as { code?: unknown })?.code
  if (error instanceof Error && error.name === 'SftpStatusError' && typeof (error as { code?: unknown }).code === 'number') {
    return Object.assign(new Error('SFTP status failure'), { code: `sftp-status:${String((error as unknown as { code: number }).code)}` })
  }
  if (error instanceof Error && error.name === 'SftpInvalidContent') return Object.assign(new Error('invalid-content'), { code: 'sftp-invalid-content' })
  if (error instanceof Error && error.name === 'SftpConnectionLost') {
    return Object.assign(new Error('SFTP connection lost'), { code: 'sftp-connection-lost' })
  }
  const stable = typeof code === 'string' && /^[a-z0-9][a-z0-9:_-]{1,127}$/u.test(code) ? code : 'wsl-bridge-operation-failed'
  return Object.assign(new Error('WSL Bridge operation failed'), { code: stable })
}
