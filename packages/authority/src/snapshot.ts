import type { RootState } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access, Admission, AdmissionDomain, Hash, HostRuntime, Id, Invocation, Key, Mode, Origin, Profile,
  Relative, Stamp, U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'

/** Call kinds that request read rights only; every other kind requires write. */
export const READ_ONLY_CALL_KINDS: readonly string[] = ['read', 'list', 'stat', 'metadata']

/** Normalized view of one current root used by the admission snapshot. */
export type AdmissionRow = {
  member: Id
  access: Access
  state: RootState
  reason?: string
  incarnation: Id
  grantEpoch: U64
  availabilityEpoch: U64
  canonical: string
}

/** Input to the deterministic policy snapshot digest. */
export type AdmissionSnapshotInput = {
  invocation: Invocation
  origin: Origin
  key: Key
  mode: Mode
  capabilities: Hash
  stamps: readonly Stamp[]
  rows: readonly AdmissionRow[]
  rights: readonly { target: Relative; access: 'read' | 'write' }[]
  deny: readonly Hash[]
  gen: U64
  rev: U64
}

/**
 * Compute the deterministic policy snapshot digest carried by an Admission.
 * @param input invocation, origin, stamps, row view, rights, deny list and revision.
 * @returns lowercase SHA-256 snapshot digest.
 */
export function admissionSnapshotDigest(input: AdmissionSnapshotInput): Hash {
  return sha256Hex(canonicalJson({
    domain: 'multi-root-workspace.admission.v1',
    call: input.invocation.call,
    parent: input.invocation.parent ?? null,
    origin: {
      session: input.origin.session,
      epoch: input.origin.epoch,
      hostRun: input.origin.hostRun,
      key: { store: input.key.store, primarySpelling: input.key.primarySpelling },
      agent: input.origin.agent,
      policy: input.origin.policy,
    },
    env: input.invocation.env,
    tool: input.invocation.tool,
    kind: input.invocation.kind,
    args: input.invocation.args,
    approval: input.invocation.approval ?? null,
    policy: input.invocation.policy,
    limits: input.invocation.limits,
    targets: input.invocation.targets.map(target => ({ member: target.member, components: [...target.components] })),
    mode: input.mode,
    capabilities: input.capabilities,
    stamps: input.stamps,
    rows: input.rows,
    rights: input.rights.map(right => ({ target: { member: right.target.member, components: [...right.target.components] }, access: right.access })),
    deny: input.deny,
    gen: input.gen,
    rev: input.rev,
  }))
}

/** Witness bound to the original pending operation. Never taken from the reply. */
export type SshContext = {
  invocation: Invocation
  origin: Origin
  originVersion: U64
  profile: Profile
  gen: U64
  channel: Id
  requestId: Id
  domain: AdmissionDomain
  binding: Hash
  runtime: HostRuntime
}

/** Rows stay inside the authenticated control channel. The registration and
 * the request are already present at both endpoints and are never echoed. */
export type SshEvidence = {
  kind: 'ssh'
  binding: Hash
  admission: Admission
  rows: readonly AdmissionRow[]
}

export function sshBinding(context: SshContext, snapshot: Hash): Hash {
  return sha256Hex(canonicalJson({ domain: 'ssh-verification-v1', context, snapshot }))
}

export function sshCommandAction(tool: string, kind: string) {
  return tool === 'remote_bash' && kind === 'execute' ? 'exec'
    : tool === 'remote_copy' && kind === 'transfer' ? 'write'
      : tool === 'remote_copy' && kind === 'read' ? 'read' : undefined
}

/** Only the registered read action can satisfy a Files intent. Endpoint checks stay with the Host. */
export function remoteFilesIntent(tool: string) {
  switch (tool) {
    case 'remote_list': return { kind: 'list', assertion: 'directoryListing' } as const
    case 'remote_search': return { kind: 'search', assertion: 'fileSearch' } as const
    case 'remote_preview': return { kind: 'preview', assertion: 'filePreview' } as const
    case 'remote_download': return { kind: 'read', assertion: 'fileDownload' } as const
  }
}
