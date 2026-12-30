/**
 * Strict wire protocol for Owner/Follower control requests.
 *
 * The transport carries opaque Request/Reply bodies and authenticates the
 * channel; this module owns the versioned envelope and the closed operation
 * table. Every request and reply is validated against an exact field set,
 * canonical strings and canonical unsigned integers. Unknown operations,
 * unknown fields, malformed values and duplicate/regressing sequence or
 * request identifiers are rejected before any state is touched.
 */

import {
  isValidUuid, reservedRootBoundary, validateCanonicalPath, validateRelativeComponents, type RootClassificationReason,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  Admission,
  ExecutionProjection,
  ExecutionRow,
  Barrier,
  BarrierRequest,
  BlockedRequest,
  BoundSelection,
  Budget,
  Change,
  Denial,
  Env,
  Hash,
  HostRegistration,
  HostRetirement,
  HostRuntime,
  Id,
  Invocation,
  Key,
  ManagementRow,
  ManagementView,
  MemberView,
  Mode,
  Opaque,
  Origin,
  OriginRef,
  Plan,
  Platform,
  Receipt,
  RemoteGrantRecord,
  Relative,
  Reply,
  Request,
  ResumeRequest,
  Result,
  RootEdit,
  Seal,
  SshAdmission,
  Stamp,
  StoreId,
  Task,
  U64,
  View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  admissionSnapshotDigest, READ_ONLY_CALL_KINDS, remoteFilesIntent, sshBinding, sshCommandAction,
  type AdmissionRow, type SshContext, type SshEvidence,
} from './snapshot.ts'
import { verifyRemoteGrantRecord } from './remote-grant.ts'

/** Wire protocol version carried by every envelope. */
export const WIRE_VERSION = 2

/** Closed set of operations the Owner dispatches and the Follower may send. */
export const AUTHORITY_OPS = [
  'refresh',
  'list',
  'management',
  'worktree-reminders',
  'remote-grants',
  'plan',
  'confirm',
  'commit',
  'receipt',
  'admit',
  'execution',
  'ssh',
  'register',
  'retire',
  'barrier',
  'blocked',
  'resume',
  'cancel',
  'bind-origin',
  'unbind-origin',
  'bind-candidate',
  'bind-edit',
  'bind-selection',
  'bind-interaction',
] as const

/** One operation discriminant in the closed wire table. */
export type AuthorityOp = (typeof AUTHORITY_OPS)[number]

/** Upper bound of the remaining control-plane budget carried on the wire. */
export const MAX_CONTROL_REMAINING_MS = 4_000

const BASE_ENVELOPE_KEYS = [
  'v',
  'channel',
  'seq',
  'requestId',
  'op',
  'profile',
  'store',
  'bindingEpoch',
  'gen',
  'hostRun',
  'remainingMs',
] as const

/** Envelope fields shared by every request and reply in both directions. */
export type WireEnvelope = {
  v: 2
  channel: Id
  seq: U64
  requestId: Id
  op: AuthorityOp
  profile: Id
  store: StoreId
  bindingEpoch: U64
  gen: U64
  hostRun: Id
  remainingMs: number
}

/** Strict request union; each operation adds exactly its own fields. */
export type WireRequest = WireEnvelope &
  (
    | { op: 'refresh'; origin: OriginRef }
    | { op: 'list'; origin: OriginRef }
    | { op: 'worktree-reminders'; origin: OriginRef; reminder: ReminderRequest }
    | { op: 'management'; origin: OriginRef }
    | { op: 'remote-grants'; origin: OriginRef }
    | { op: 'plan'; origin: OriginRef | null; change: Change }
    | { op: 'confirm'; plan: Id; interaction: Opaque }
    | { op: 'commit'; plan: Id; token: Opaque; request: Id }
    | { op: 'receipt'; origin: OriginRef; request: Id }
    | { op: 'admit'; invocation: Invocation }
    | { op: 'execution'; invocation: Invocation }
    | { op: 'ssh'; invocation: Invocation }
    | { op: 'register'; registration: HostRegistration }
    | { op: 'retire'; retirement: HostRetirement }
    | { op: 'barrier'; barrier: BarrierRequest }
    | { op: 'blocked'; blocked: BlockedRequest }
    | { op: 'resume'; resume: ResumeRequest }
    | { op: 'cancel'; original: Id }
    | { op: 'bind-origin'; origin: Origin }
    | { op: 'unbind-origin'; origin: OriginRef }
    | { op: 'bind-candidate'; path: string }
    | { op: 'bind-edit'; edit: RootEdit }
    | { op: 'bind-selection'; selection: BoundSelection }
    | { op: 'bind-interaction'; plan: Id }
  )

/** Outcome of a request whose denial happened before, during or after commit. */
export type WireOutcome = 'none' | 'committed' | 'unknown'

/** Strict reply union: either a typed value or a structured denial. */
export type WireReply = WireEnvelope &
  (
    | { ok: true; revision: U64; value: WireValue }
    | { ok: false; revision: U64; error: Denial; outcome: WireOutcome }
  )

/** Value carried by a successful reply; operation determines its exact type. */
export type WireValue =
  | ReminderView
  | readonly RemoteGrantRecord[]
  | Admission
  | ExecutionProjection
  | SshEvidence
  | View
  | ManagementView
  | Plan
  | Opaque
  | Receipt
  | null
  | U64
  | 'cancelled'
  | 'barrier-accepted'
  | 'block-recorded'
  | 'unbound'

const CHANGE_KINDS = [
  'add',
  'remove',
  'revoke',
  'access',
  'alias',
  'alias-id',
  'skills',
  'order',
  'rebind',
  'fork',
  'migrate',
  'restore',
  'remote-bind',
] as const

const ACCESS_VALUES = ['inherit', 'read-only', 'read-write'] as const
const MODES = ['native', 'enhanced'] as const
const PLATFORMS = ['darwin', 'linux', 'win32'] as const
const DOMAIN_USES = ['grant', 'protect', 'both'] as const
const ROUTE_CLASSES = ['ordered', 'local'] as const
const ROOT_STATES = ['available', 'missing', 'redirected', 'invalid', 'withheld'] as const
const MEMBER_ACCESS = ['read', 'write'] as const
const DECISIONS = ['committed', 'aborted'] as const
const OUTCOMES = ['none', 'committed', 'unknown'] as const
const DENIAL_SCOPES = ['operation', 'root', 'tool', 'session', 'host'] as const

function reject<T>(message: string): Result<T> {
  return fail('peer-rejected', message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function own(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function exactKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(record)
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) return false
  }
  return required.every(key => own(record, key))
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return undefined
    }
  }
  return value
}

function isLosslessString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

function hashValue(value: unknown): value is Hash {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

function u64Value(value: unknown): value is U64 {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(value)
    && (value.length < 20 || (value.length === 20 && value <= '18446744073709551615'))
}

function text(value: unknown, label: string): Result<string> {
  const parsed = textValue(value)
  return parsed === undefined ? reject(label + ' must be a non-empty lossless string') : ok(parsed)
}

function id(value: unknown, label: string): Result<Id> {
  const parsed = text(value, label)
  return parsed.ok ? ok(parsed.value as Id) : parsed
}

function opaque(value: unknown, label: string): Result<Opaque> {
  const parsed = text(value, label)
  return parsed.ok ? ok(parsed.value as Opaque) : parsed
}

function hash(value: unknown, label: string): Result<Hash> {
  return hashValue(value) ? ok(value) : reject(label + ' must be a lowercase SHA-256 hash')
}

function u64(value: unknown, label: string): Result<U64> {
  return u64Value(value) ? ok(value) : reject(label + ' must be a canonical unsigned 64-bit integer')
}

function literal<T extends string>(value: unknown, allowed: readonly T[], label: string): Result<T> {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return ok(value as T)
  return reject(label + ' is not one of the allowed values')
}

function recordOf(value: unknown, label: string, required: readonly string[], optional: readonly string[] = []): Result<Record<string, unknown>> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  if (!exactKeys(value, required, optional)) return reject(label + ' has an invalid field set')
  return ok(value)
}

function listOf<T>(value: unknown, label: string, item: (entry: unknown, entryLabel: string) => Result<T>): Result<T[]> {
  if (!Array.isArray(value)) return reject(label + ' must be an array')
  const result: T[] = []
  for (let index = 0; index < value.length; index += 1) {
    const parsed = item(value[index], label + '[' + index + ']')
    if (!parsed.ok) return parsed
    result.push(parsed.value)
  }
  return ok(result)
}

function optionalOf<T>(value: unknown, label: string, parse: (entry: unknown, entryLabel: string) => Result<T>): Result<T | undefined> {
  return value === undefined ? ok(undefined) : parse(value, label)
}

function parseKey(value: unknown, label: string): Result<Key> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  const keys = recordOf(value, label, ['store', 'primarySpelling'])
  if (!keys.ok) return keys
  const store = text(keys.value.store, label + '.store')
  if (!store.ok) return store
  const spelling = text(keys.value.primarySpelling, label + '.primarySpelling')
  if (!spelling.ok) return spelling
  return ok({ store: store.value as StoreId, primarySpelling: spelling.value })
}

function parseOriginRef(value: unknown, label: string): Result<OriginRef> {
  const record = recordOf(value, label, ['session', 'epoch', 'hostRun'])
  if (!record.ok) return record
  const session = id(record.value.session, label + '.session')
  if (!session.ok) return session
  const epoch = id(record.value.epoch, label + '.epoch')
  if (!epoch.ok) return epoch
  const hostRun = id(record.value.hostRun, label + '.hostRun')
  if (!hostRun.ok) return hostRun
  return ok({ session: session.value, epoch: epoch.value, hostRun: hostRun.value })
}

function parseOrigin(value: unknown, label: string): Result<Origin> {
  const record = recordOf(value, label, ['session', 'epoch', 'hostRun', 'key', 'agent', 'cwd', 'policy'])
  if (!record.ok) return record
  const ref = parseOriginRef(
    { session: record.value.session, epoch: record.value.epoch, hostRun: record.value.hostRun },
    label,
  )
  if (!ref.ok) return ref
  const key = parseKey(record.value.key, label + '.key')
  if (!key.ok) return key
  const agent = id(record.value.agent, label + '.agent')
  if (!agent.ok) return agent
  const cwd = text(record.value.cwd, label + '.cwd')
  if (!cwd.ok) return cwd
  const policy = hash(record.value.policy, label + '.policy')
  if (!policy.ok) return policy
  return ok({
    ...ref.value,
    key: key.value,
    agent: agent.value,
    cwd: cwd.value,
    policy: policy.value,
  })
}

function parseStamp(value: unknown, label: string): Result<Stamp> {
  const record = recordOf(value, label, [
    'hostRun',
    'composition',
    'compositionEpoch',
    'capabilityEpoch',
    'registration',
    'gen',
    'rev',
    'incarnations',
  ])
  if (!record.ok) return record
  const hostRun = id(record.value.hostRun, label + '.hostRun')
  if (!hostRun.ok) return hostRun
  const composition = hash(record.value.composition, label + '.composition')
  if (!composition.ok) return composition
  const compositionEpoch = u64(record.value.compositionEpoch, label + '.compositionEpoch')
  if (!compositionEpoch.ok) return compositionEpoch
  const capabilityEpoch = u64(record.value.capabilityEpoch, label + '.capabilityEpoch')
  if (!capabilityEpoch.ok) return capabilityEpoch
  const registration = u64(record.value.registration, label + '.registration')
  if (!registration.ok) return registration
  const gen = u64(record.value.gen, label + '.gen')
  if (!gen.ok) return gen
  const rev = u64(record.value.rev, label + '.rev')
  if (!rev.ok) return rev
  const incarnations = listOf(record.value.incarnations, label + '.incarnations', id)
  if (!incarnations.ok) return incarnations
  return ok({
    hostRun: hostRun.value,
    composition: composition.value,
    compositionEpoch: compositionEpoch.value,
    capabilityEpoch: capabilityEpoch.value,
    registration: registration.value,
    gen: gen.value,
    rev: rev.value,
    incarnations: incarnations.value,
  })
}

function parseRelative(value: unknown, label: string): Result<Relative> {
  const record = recordOf(value, label, ['member', 'components'])
  if (!record.ok) return record
  const member = id(record.value.member, label + '.member')
  if (!member.ok) return member
  if (!Array.isArray(record.value.components)) return reject(label + '.components must be an array')
  const raw = record.value.components
  if (raw.length > 0) {
    const components = validateRelativeComponents(raw)
    if (!components.ok) return reject(label + '.components is not a safe relative path')
    return ok({ member: member.value, components: components.value })
  }
  return ok({ member: member.value, components: [] })
}

function parseEnv(value: unknown, label: string): Result<Env> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  if (value.kind === 'local') {
    const record = recordOf(value, label, ['kind', 'namespace'])
    if (!record.ok) return record
    const namespace = hash(record.value.namespace, label + '.namespace')
    if (!namespace.ok) return namespace
    return ok({ kind: 'local', namespace: namespace.value })
  }
  if (value.kind === 'ssh') {
    const record = recordOf(value, label, ['kind', 'environment', 'binding', 'deployment'])
    if (!record.ok) return record
    const environment = id(record.value.environment, label + '.environment')
    if (!environment.ok) return environment
    const binding = hash(record.value.binding, label + '.binding')
    if (!binding.ok) return binding
    const deployment = id(record.value.deployment, label + '.deployment')
    if (!deployment.ok) return deployment
    return ok({ kind: 'ssh', environment: environment.value, binding: binding.value, deployment: deployment.value })
  }
  return reject(label + '.kind must be local or ssh')
}

function parseInvocation(value: unknown, label: string): Result<Invocation> {
  const record = recordOf(value, label, ['call', 'origin', 'env', 'tool', 'kind', 'args', 'policy', 'limits', 'targets'], ['parent', 'approval'])
  if (!record.ok) return record
  const call = id(record.value.call, label + '.call')
  if (!call.ok) return call
  const parent = optionalOf(record.value.parent, label + '.parent', id)
  if (!parent.ok) return parent
  const origin = parseOriginRef(record.value.origin, label + '.origin')
  if (!origin.ok) return origin
  const executionEnvironment = parseEnv(record.value.env, label + '.env')
  if (!executionEnvironment.ok) return executionEnvironment
  const tool = text(record.value.tool, label + '.tool')
  if (!tool.ok) return tool
  const kind = text(record.value.kind, label + '.kind')
  if (!kind.ok) return kind
  const args = hash(record.value.args, label + '.args')
  if (!args.ok) return args
  const approval = optionalOf(record.value.approval, label + '.approval', id)
  if (!approval.ok) return approval
  const policy = hash(record.value.policy, label + '.policy')
  if (!policy.ok) return policy
  const limits = hash(record.value.limits, label + '.limits')
  if (!limits.ok) return limits
  const targets = listOf(record.value.targets, label + '.targets', parseRelative)
  if (!targets.ok) return targets
  return ok({
    call: call.value,
    ...(parent.value === undefined ? {} : { parent: parent.value }),
    origin: origin.value,
    env: executionEnvironment.value,
    tool: tool.value,
    kind: kind.value,
    args: args.value,
    ...(approval.value === undefined ? {} : { approval: approval.value }),
    policy: policy.value,
    limits: limits.value,
    targets: targets.value,
  })
}

function parseHostRuntime(value: unknown, label: string): Result<HostRuntime> {
  const record = recordOf(value, label, [
    'run',
    'processInstance',
    'install',
    'bindingEpoch',
    'composition',
    'compositionEpoch',
    'capabilityEpoch',
    'mode',
    'capabilities',
  ])
  if (!record.ok) return record
  const run = id(record.value.run, label + '.run')
  if (!run.ok) return run
  const processInstance = hash(record.value.processInstance, label + '.processInstance')
  if (!processInstance.ok) return processInstance
  const install = hash(record.value.install, label + '.install')
  if (!install.ok) return install
  const bindingEpoch = u64(record.value.bindingEpoch, label + '.bindingEpoch')
  if (!bindingEpoch.ok) return bindingEpoch
  const composition = hash(record.value.composition, label + '.composition')
  if (!composition.ok) return composition
  const compositionEpoch = u64(record.value.compositionEpoch, label + '.compositionEpoch')
  if (!compositionEpoch.ok) return compositionEpoch
  const capabilityEpoch = u64(record.value.capabilityEpoch, label + '.capabilityEpoch')
  if (!capabilityEpoch.ok) return capabilityEpoch
  const mode = literal(record.value.mode, MODES, label + '.mode')
  if (!mode.ok) return mode
  const capabilities = hash(record.value.capabilities, label + '.capabilities')
  if (!capabilities.ok) return capabilities
  return ok({
    run: run.value,
    processInstance: processInstance.value,
    install: install.value,
    bindingEpoch: bindingEpoch.value,
    composition: composition.value,
    compositionEpoch: compositionEpoch.value,
    capabilityEpoch: capabilityEpoch.value,
    mode: mode.value as Mode,
    capabilities: capabilities.value,
  })
}

function parseDomain(value: unknown, label: string): Result<HostRegistration['domains'][number]> {
  const record = recordOf(value, label, ['key', 'scope', 'version', 'use', 'routes'])
  if (!record.ok) return record
  const key = parseKey(record.value.key, label + '.key')
  if (!key.ok) return key
  const scope = hash(record.value.scope, label + '.scope')
  if (!scope.ok) return scope
  const version = u64(record.value.version, label + '.version')
  if (!version.ok) return version
  const use = literal(record.value.use, DOMAIN_USES, label + '.use')
  if (!use.ok) return use
  const routes = listOf(record.value.routes, label + '.routes', (entry, entryLabel) => {
    const route = recordOf(entry, entryLabel, ['id', 'class'])
    if (!route.ok) return route
    const routeId = id(route.value.id, entryLabel + '.id')
    if (!routeId.ok) return routeId
    const routeClass = literal(route.value.class, ROUTE_CLASSES, entryLabel + '.class')
    if (!routeClass.ok) return routeClass
    return ok({ id: routeId.value, class: routeClass.value as 'ordered' | 'local' })
  })
  if (!routes.ok) return routes
  return ok({ key: key.value, scope: scope.value, version: version.value, use: use.value, routes: routes.value })
}

function parseHostRegistration(value: unknown, label: string): Result<HostRegistration> {
  const record = recordOf(value, label, ['runtime', 'binding', 'version', 'domains'], ['sealed'])
  if (!record.ok) return record
  const runtime = parseHostRuntime(record.value.runtime, label + '.runtime')
  if (!runtime.ok) return runtime
  const binding = hash(record.value.binding, label + '.binding')
  if (!binding.ok) return binding
  const version = u64(record.value.version, label + '.version')
  if (!version.ok) return version
  const domains = listOf(record.value.domains, label + '.domains', parseDomain)
  if (!domains.ok) return domains
  const sealed = optionalOf(record.value.sealed, label + '.sealed', (entry, name) => listOf(entry, name, parseSeal))
  if (!sealed.ok) return sealed
  return ok({ runtime: runtime.value, binding: binding.value, version: version.value, domains: domains.value,
    ...(sealed.value === undefined ? {} : { sealed: sealed.value }) })
}

function parseSeal(value: unknown, label: string): Result<Seal> {
  const record = recordOf(value, label, [
    'scope',
    'version',
    'routes',
    'binding',
    'entryClosed',
    'copiesInvalidated',
    'queueDisposition',
  ])
  if (!record.ok) return record
  const scope = hash(record.value.scope, label + '.scope')
  if (!scope.ok) return scope
  const version = u64(record.value.version, label + '.version')
  if (!version.ok) return version
  const routes = listOf(record.value.routes, label + '.routes', id)
  if (!routes.ok) return routes
  const binding = hash(record.value.binding, label + '.binding')
  if (!binding.ok) return binding
  const entryClosed = hash(record.value.entryClosed, label + '.entryClosed')
  if (!entryClosed.ok) return entryClosed
  const copiesInvalidated = hash(record.value.copiesInvalidated, label + '.copiesInvalidated')
  if (!copiesInvalidated.ok) return copiesInvalidated
  const queueDisposition = hash(record.value.queueDisposition, label + '.queueDisposition')
  if (!queueDisposition.ok) return queueDisposition
  return ok({
    scope: scope.value,
    version: version.value,
    routes: routes.value,
    binding: binding.value,
    entryClosed: entryClosed.value,
    copiesInvalidated: copiesInvalidated.value,
    queueDisposition: queueDisposition.value,
  })
}

function parseHostRetirement(value: unknown, label: string): Result<HostRetirement> {
  const record = recordOf(value, label, ['version', 'sealed', 'retirement'], ['keys'])
  if (!record.ok) return record
  const version = u64(record.value.version, label + '.version')
  if (!version.ok) return version
  const sealed = listOf(record.value.sealed, label + '.sealed', parseSeal)
  if (!sealed.ok) return sealed
  const retirement = hash(record.value.retirement, label + '.retirement')
  if (!retirement.ok) return retirement
  const keys = optionalOf(record.value.keys, label + '.keys', (entry, name) => listOf(entry, name, parseKey))
  if (!keys.ok) return keys
  return ok({ version: version.value, sealed: sealed.value, retirement: retirement.value,
    ...(keys.value === undefined ? {} : { keys: keys.value }) })
}

function parseBarrier(value: unknown, label: string): Result<Barrier> {
  const record = recordOf(value, label, ['change', 'epoch', 'scope', 'base', 'roster', 'binding'])
  if (!record.ok) return record
  const change = id(record.value.change, label + '.change')
  if (!change.ok) return change
  const epoch = u64(record.value.epoch, label + '.epoch')
  if (!epoch.ok) return epoch
  const scope = hash(record.value.scope, label + '.scope')
  if (!scope.ok) return scope
  const base = u64(record.value.base, label + '.base')
  if (!base.ok) return base
  const roster = hash(record.value.roster, label + '.roster')
  if (!roster.ok) return roster
  const binding = hash(record.value.binding, label + '.binding')
  if (!binding.ok) return binding
  return ok({
    change: change.value,
    epoch: epoch.value,
    scope: scope.value,
    base: base.value,
    roster: roster.value,
    binding: binding.value,
  })
}

function parseBarrierRequest(value: unknown, label: string): Result<BarrierRequest> {
  const record = recordOf(value, label, ['change', 'epoch', 'scope', 'base', 'roster', 'binding', 'keys'])
  if (!record.ok) return record
  const barrier = parseBarrier(
    {
      change: record.value.change,
      epoch: record.value.epoch,
      scope: record.value.scope,
      base: record.value.base,
      roster: record.value.roster,
      binding: record.value.binding,
    },
    label,
  )
  if (!barrier.ok) return barrier
  const keys = listOf(record.value.keys, label + '.keys', parseKey)
  if (!keys.ok) return keys
  return ok({ ...barrier.value, keys: keys.value })
}

function parseBlockedRequest(value: unknown, label: string): Result<BlockedRequest> {
  const record = recordOf(value, label, ['change', 'epoch', 'scope', 'base', 'roster', 'binding', 'sealed'])
  if (!record.ok) return record
  const barrier = parseBarrier(
    {
      change: record.value.change,
      epoch: record.value.epoch,
      scope: record.value.scope,
      base: record.value.base,
      roster: record.value.roster,
      binding: record.value.binding,
    },
    label,
  )
  if (!barrier.ok) return barrier
  const sealed = listOf(record.value.sealed, label + '.sealed', parseSeal)
  if (!sealed.ok) return sealed
  return ok({ ...barrier.value, sealed: sealed.value })
}

function parseResumeRequest(value: unknown, label: string): Result<ResumeRequest> {
  const record = recordOf(value, label, ['change', 'epoch', 'scope', 'base', 'roster', 'binding', 'revision', 'decision'])
  if (!record.ok) return record
  const barrier = parseBarrier(
    {
      change: record.value.change,
      epoch: record.value.epoch,
      scope: record.value.scope,
      base: record.value.base,
      roster: record.value.roster,
      binding: record.value.binding,
    },
    label,
  )
  if (!barrier.ok) return barrier
  const revision = u64(record.value.revision, label + '.revision')
  if (!revision.ok) return revision
  const decision = literal(record.value.decision, DECISIONS, label + '.decision')
  if (!decision.ok) return decision
  return ok({ ...barrier.value, revision: revision.value, decision: decision.value })
}

function parseRootEdit(value: unknown, label: string): Result<RootEdit> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  switch (value.kind) {
    case 'alias': {
      const record = recordOf(value, label, ['kind', 'member', 'alias'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      if (typeof record.value.alias !== 'string' || !isLosslessString(record.value.alias)) {
        return reject(label + '.alias must be a lossless string')
      }
      return ok({ kind: 'alias', member: member.value, alias: record.value.alias })
    }
    case 'alias-id': {
      const record = recordOf(value, label, ['kind', 'member', 'aliasId'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      const aliasId = text(record.value.aliasId, label + '.aliasId')
      if (!aliasId.ok) return aliasId
      return ok({ kind: 'alias-id', member: member.value, aliasId: aliasId.value })
    }
    case 'skills': {
      const record = recordOf(value, label, ['kind', 'member', 'skillsEnabled'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      if (typeof record.value.skillsEnabled !== 'boolean') return reject(label + '.skillsEnabled must be a boolean')
      return ok({ kind: 'skills', member: member.value, skillsEnabled: record.value.skillsEnabled })
    }
    case 'order': {
      const record = recordOf(value, label, ['kind', 'member', 'before'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      if (record.value.before === null) return ok({ kind: 'order', member: member.value, before: null })
      const before = id(record.value.before, label + '.before')
      if (!before.ok) return before
      return ok({ kind: 'order', member: member.value, before: before.value })
    }
    default:
      return reject(label + '.kind is not a known root edit kind')
  }
}

function parseRemoteGrant(value: unknown, label: string): Result<RemoteGrantRecord> {
  const fields = recordOf(value, label, ['key', 'environmentId', 'rootId', 'digest', 'incarnation', 'target', 'actions', 'state'])
  if (!fields.ok) return fields
  const row = fields.value
  const key = parseKey(row.key, label + '.key')
  if (!key.ok) return key
  const environmentId = id(row.environmentId, label + '.environmentId')
  if (!environmentId.ok) return environmentId
  const rootId = id(row.rootId, label + '.rootId')
  if (!rootId.ok) return rootId
  const incarnation = id(row.incarnation, label + '.incarnation')
  if (!incarnation.ok) return incarnation
  const digest = hash(row.digest, label + '.digest')
  if (!digest.ok) return digest
  const target = text(row.target, label + '.target')
  if (!target.ok) return target
  if (!target.value || target.value.length > 16384) return reject('invalid remote target')
  const state = literal(row.state, ['registered', 'withheld', 'revoked'] as const, label + '.state')
  if (!state.ok) return state
  const actions = listOf(row.actions, label + '.actions', (entry, name) => literal(entry, ['read', 'write', 'exec'] as const, name))
  if (!actions.ok) return actions
  if (!actions.value.length || new Set(actions.value).size !== actions.value.length) return reject('invalid remote actions')
  const record: RemoteGrantRecord = {
    key: key.value,
    environmentId: environmentId.value,
    rootId: rootId.value,
    incarnation: incarnation.value,
    digest: digest.value,
    target: target.value,
    state: state.value,
    actions: actions.value,
  }
  if (target.value.startsWith('binding-v1:')) {
    const verified = verifyRemoteGrantRecord(record)
    if (!verified.ok) return reject(label + ': ' + verified.error.message)
  }
  return ok(record)
}

export function parseSelection(value: unknown, label: string): Result<BoundSelection> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  if (value.kind === 'remote-bind') {
    const fields = recordOf(value, label, ['kind', 'origin', 'expected', 'record'])
    if (!fields.ok) return fields
    const origin = parseOriginRef(value.origin, label + '.origin')
    if (!origin.ok) return origin
    const record = parseRemoteGrant(value.record, label + '.record')
    if (!record.ok) return record
    const verified = verifyRemoteGrantRecord(record.value)
    if (!verified.ok) return reject(label + '.record: ' + verified.error.message)
    const expected = value.expected === null ? ok(null) : hash(value.expected, label + '.expected')
    if (!expected.ok) return expected
    return ok({ kind: 'remote-bind', origin: origin.value, record: record.value, expected: expected.value })
  }
  if (value.kind === 'restore') {
    const record = recordOf(value, label, ['kind', 'members'])
    if (!record.ok) return record
    const members = listOf(record.value.members, label + '.members', (entry, entryLabel) => {
      const item = recordOf(entry, entryLabel, ['member', 'access'])
      if (!item.ok) return item
      const member = id(item.value.member, entryLabel + '.member')
      if (!member.ok) return member
      const access = literal(item.value.access, ACCESS_VALUES, entryLabel + '.access')
      if (!access.ok) return access
      return ok({ member: member.value, access: access.value as Access })
    })
    if (!members.ok) return members
    return ok({ kind: 'restore', members: members.value })
  }
  if (value.kind === 'migrate') {
    const record = recordOf(value, label, ['kind', 'op', 'sourceDigest'])
    if (!record.ok) return record
    const op = id(record.value.op, label + '.op')
    if (!op.ok) return op
    const sourceDigest = hash(record.value.sourceDigest, label + '.sourceDigest')
    if (!sourceDigest.ok) return sourceDigest
    return ok({ kind: 'migrate', op: op.value, sourceDigest: sourceDigest.value })
  }
  return reject(label + '.kind must be restore, remote-bind or migrate')
}

function parseChange(value: unknown, label: string): Result<Change> {
  if (!isRecord(value)) return reject(label + ' must be a JSON object')
  const kind = literal(value.kind, CHANGE_KINDS, label + '.kind')
  if (!kind.ok) return kind
  switch (kind.value) {
    case 'add': {
      const record = recordOf(value, label, ['kind', 'candidate', 'access', 'origin'])
      if (!record.ok) return record
      const candidate = opaque(record.value.candidate, label + '.candidate')
      if (!candidate.ok) return candidate
      const access = literal(record.value.access, ACCESS_VALUES, label + '.access')
      if (!access.ok) return access
      const origin = parseOriginRef(record.value.origin, label + '.origin')
      if (!origin.ok) return origin
      return ok({ kind: 'add', candidate: candidate.value, access: access.value as Access, origin: origin.value })
    }
    case 'remove':
    case 'revoke': {
      const record = recordOf(value, label, ['kind', 'member', 'origin'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      const origin = parseOriginRef(record.value.origin, label + '.origin')
      if (!origin.ok) return origin
      return ok({ kind: kind.value, member: member.value, origin: origin.value })
    }
    case 'access': {
      const record = recordOf(value, label, ['kind', 'member', 'access', 'origin'])
      if (!record.ok) return record
      const member = id(record.value.member, label + '.member')
      if (!member.ok) return member
      const access = literal(record.value.access, ACCESS_VALUES, label + '.access')
      if (!access.ok) return access
      const origin = parseOriginRef(record.value.origin, label + '.origin')
      if (!origin.ok) return origin
      return ok({ kind: 'access', member: member.value, access: access.value as Access, origin: origin.value })
    }
    case 'alias':
    case 'alias-id':
    case 'skills':
    case 'order': {
      const record = recordOf(value, label, ['kind', 'edit', 'origin'])
      if (!record.ok) return record
      const edit = opaque(record.value.edit, label + '.edit')
      if (!edit.ok) return edit
      const origin = parseOriginRef(record.value.origin, label + '.origin')
      if (!origin.ok) return origin
      return ok({ kind: kind.value, edit: edit.value, origin: origin.value })
    }
    default: {
      const record = recordOf(value, label, ['kind', 'selection'])
      if (!record.ok) return record
      const selection = opaque(record.value.selection, label + '.selection')
      if (!selection.ok) return selection
      return ok({ kind: kind.value, selection: selection.value })
    }
  }
}

function parseMemberView(value: unknown, label: string): Result<MemberView> {
  const record = recordOf(value, label, ['id', 'alias', 'access', 'state'], ['reason'])
  if (!record.ok) return record
  const memberId = id(record.value.id, label + '.id')
  if (!memberId.ok) return memberId
  const alias = text(record.value.alias, label + '.alias')
  if (!alias.ok) return alias
  const access = literal(record.value.access, ACCESS_VALUES, label + '.access')
  if (!access.ok) return access
  const state = literal(record.value.state, ROOT_STATES, label + '.state')
  if (!state.ok) return state
  const reason = optionalOf(record.value.reason, label + '.reason', text)
  if (!reason.ok) return reason
  if (state.value === 'withheld') {
    if (reason.value === undefined) return reject(label + '.reason is required for a withheld member')
    return ok({ id: memberId.value, alias: alias.value, access: access.value as Access, state: 'withheld', reason: reason.value })
  }
  return ok({
    id: memberId.value,
    alias: alias.value,
    access: access.value as Access,
    state: state.value as 'available' | 'missing' | 'redirected' | 'invalid',
    ...(reason.value === undefined ? {} : { reason: reason.value }),
  })
}

function parseView(value: unknown, label: string): Result<View> {
  const record = recordOf(value, label, ['key', 'version', 'rows'])
  if (!record.ok) return record
  const key = parseKey(record.value.key, label + '.key')
  if (!key.ok) return key
  const version = parseStamp(record.value.version, label + '.version')
  if (!version.ok) return version
  const rows = listOf(record.value.rows, label + '.rows', parseMemberView)
  if (!rows.ok) return rows
  return ok({ key: key.value, version: version.value, rows: rows.value })
}

type ReminderCandidate = Readonly<{ id: string; proof: string }>
type ReminderStamp = Readonly<{ revision: number; epoch: string }>
export type ReminderRequest = Readonly<{ candidates: readonly ReminderCandidate[] }> & (
  | { readonly op: 'read' }
  | (ReminderStamp & { readonly op: 'ignore' | 'reset' })
  | (ReminderStamp & { readonly op: 'snooze'; readonly mode: '7d' | '30d' | 'until-new-worktree' })
)
export type ReminderView = ReminderStamp & Readonly<{ ignored: readonly string[]; snoozed: readonly string[] }>

function candidateId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)
}

function reminderStamp(value: Record<string, unknown>): Result<ReminderStamp> {
  const { revision, epoch } = value
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !hashValue(epoch)) {
    return reject('invalid reminder stamp')
  }
  return ok({ revision, epoch })
}

export function parseReminderRequest(value: unknown): Result<ReminderRequest> {
  if (!isRecord(value)) return reject('invalid reminder')
  const { op } = value
  const keys = ['op', 'candidates']
  if (op !== 'read') keys.push('revision', 'epoch')
  if (op === 'snooze') keys.push('mode')
  if (!exactKeys(value, keys, []) || !Array.isArray(value.candidates)) return reject('invalid reminder fields')
  const candidates: ReminderCandidate[] = []
  const ids = new Set<string>()
  for (const item of value.candidates) {
    if (!isRecord(item) || !exactKeys(item, ['id', 'proof'], []) || !candidateId(item.id) ||
      !hashValue(item.proof) || ids.has(item.id)) return reject('invalid reminder candidate')
    ids.add(item.id)
    candidates.push({ id: item.id, proof: item.proof })
  }
  if (op === 'read') return ok({ op, candidates })
  const stamp = reminderStamp(value)
  if (!stamp.ok) return stamp
  if ((op === 'reset') !== (ids.size === 0)) return reject('invalid reminder selection')
  if (op === 'ignore' || op === 'reset') return ok({ op, candidates, ...stamp.value })
  const { mode } = value
  if (op !== 'snooze' || (mode !== '7d' && mode !== '30d' && mode !== 'until-new-worktree')) {
    return reject('invalid reminder operation')
  }
  return ok({ op, candidates, mode, ...stamp.value })
}

export function parseReminderView(value: unknown): Result<ReminderView> {
  const record = recordOf(value, 'reminders', ['revision', 'epoch', 'ignored', 'snoozed'])
  if (!record.ok) return record
  const stamp = reminderStamp(record.value)
  if (!stamp.ok) return stamp
  const { ignored, snoozed } = record.value
  if (!Array.isArray(ignored) || !Array.isArray(snoozed) ||
    ![ignored, snoozed].every(ids => ids.every(candidateId) && new Set(ids).size === ids.length)) {
    return reject('invalid reminder projection')
  }
  return ok({ ...stamp.value, ignored: [...ignored], snoozed: [...snoozed] })
}

export function matchesReminder(request: ReminderRequest, view: ReminderView): boolean {
  const ids = new Set(request.candidates.map(candidate => candidate.id))
  return (request.op === 'read' || (view.epoch === request.epoch && view.revision === request.revision + 1)) &&
    [...view.ignored, ...view.snoozed].every(id => ids.has(id))
}

function parseManagementRow(value: unknown, label: string): Result<ManagementRow> {
  const row = recordOf(value, label, ['member', 'incarnation', 'path', 'skillsEnabled', 'addedAt', 'restoreRequired'], ['storedAlias', 'aliasId'])
  if (!row.ok) return row
  const member = parseMemberView(row.value.member, label + '.member')
  if (!member.ok) return member
  const incarnation = id(row.value.incarnation, label + '.incarnation')
  if (!incarnation.ok) return incarnation
  const path = text(row.value.path, label + '.path')
  if (!path.ok) return path
  if (!validateCanonicalPath(path.value, 'linux').ok && !validateCanonicalPath(path.value, 'win32').ok) return reject(label + '.path is invalid')
  const added = text(row.value.addedAt, label + '.addedAt')
  if (!added.ok) return added
  if (!Number.isFinite(Date.parse(added.value))) return reject(label + '.addedAt is invalid')
  const alias = optionalOf(row.value.storedAlias, label + '.storedAlias', text)
  if (!alias.ok) return alias
  if (alias.value !== undefined && alias.value !== member.value.alias) return reject(label + '.storedAlias mismatch')
  const aliasId = optionalOf(row.value.aliasId, label + '.aliasId', text)
  if (!aliasId.ok) return aliasId
  if (typeof row.value.restoreRequired !== 'boolean' || (row.value.restoreRequired && member.value.access === 'read-only')) {
    return reject(label + '.restoreRequired is invalid')
  }
  if (typeof row.value.skillsEnabled !== 'boolean') return reject(label + '.skillsEnabled is invalid')
  return ok({
    member: member.value, incarnation: incarnation.value, path: path.value, addedAt: added.value,
    restoreRequired: row.value.restoreRequired, skillsEnabled: row.value.skillsEnabled,
    ...(alias.value === undefined ? {} : { storedAlias: alias.value }),
    ...(aliasId.value === undefined ? {} : { aliasId: aliasId.value }),
  })
}

/** Decode the same closed projection on the self connection and across IPC. */
export function parseManagementView(value: unknown): Result<ManagementView> {
  const record = recordOf(value, 'management', ['kind', 'key', 'version', 'rows'])
  if (!record.ok) return record
  if (record.value.kind !== 'management') return reject('invalid management kind')
  const key = parseKey(record.value.key, 'management.key')
  if (!key.ok) return key
  const version = parseStamp(record.value.version, 'management.version')
  if (!version.ok) return version
  const rows = listOf(record.value.rows, 'management.rows', parseManagementRow)
  if (!rows.ok) return rows
  if (new Set(rows.value.map(row => row.member.id)).size !== rows.value.length ||
    rows.value.length !== version.value.incarnations.length ||
    rows.value.some((row, index) => row.incarnation !== version.value.incarnations[index])) {
    return reject('management membership does not match stamp')
  }
  return ok({ kind: 'management', key: key.value, version: version.value, rows: rows.value })
}

function parsePlan(value: unknown, label: string): Result<Plan> {
  const record = recordOf(value, label, ['id', 'digest', 'version', 'summary'])
  if (!record.ok) return record
  const planId = id(record.value.id, label + '.id')
  if (!planId.ok) return planId
  const digest = hash(record.value.digest, label + '.digest')
  if (!digest.ok) return digest
  const version = parseStamp(record.value.version, label + '.version')
  if (!version.ok) return version
  const summary = listOf(record.value.summary, label + '.summary', text)
  if (!summary.ok) return summary
  if (summary.value.length === 0) return reject(label + '.summary must not be empty')
  return ok({ id: planId.value, digest: digest.value, version: version.value, summary: summary.value })
}

function parseReceipt(value: unknown, label: string): Result<Receipt> {
  const record = recordOf(value, label, ['request', 'id', 'rev', 'digest'])
  if (!record.ok) return record
  const request = id(record.value.request, label + '.request')
  if (!request.ok) return request
  const receiptId = id(record.value.id, label + '.id')
  if (!receiptId.ok) return receiptId
  const rev = u64(record.value.rev, label + '.rev')
  if (!rev.ok) return rev
  const digest = hash(record.value.digest, label + '.digest')
  if (!digest.ok) return digest
  return ok({ request: request.value, id: receiptId.value, rev: rev.value, digest: digest.value })
}

function parseAdmission(value: unknown, label: string): Result<Admission> {
  const record = recordOf(value, label, ['call', 'stamps', 'snapshot', 'rights', 'deny'])
  if (!record.ok) return record
  const call = id(record.value.call, label + '.call')
  if (!call.ok) return call
  const stamps = listOf(record.value.stamps, label + '.stamps', parseStamp)
  if (!stamps.ok) return stamps
  const snapshot = hash(record.value.snapshot, label + '.snapshot')
  if (!snapshot.ok) return snapshot
  const rights = listOf(record.value.rights, label + '.rights', (entry, entryLabel) => {
    const item = recordOf(entry, entryLabel, ['target', 'access'])
    if (!item.ok) return item
    const target = parseRelative(item.value.target, entryLabel + '.target')
    if (!target.ok) return target
    const access = literal(item.value.access, MEMBER_ACCESS, entryLabel + '.access')
    if (!access.ok) return access
    return ok({ target: target.value, access: access.value as 'read' | 'write' })
  })
  if (!rights.ok) return rights
  const deny = listOf(record.value.deny, label + '.deny', hash)
  if (!deny.ok) return deny
  return ok({ call: call.value, stamps: stamps.value, snapshot: snapshot.value, rights: rights.value, deny: deny.value })
}

function parseExecutionRow(value: unknown, label: string): Result<ExecutionRow> {
  const item = recordOf(value, label, ['member', 'access', 'state', 'incarnation', 'grantEpoch', 'availabilityEpoch', 'canonical'], ['reason', 'boundary'])
  if (!item.ok) return item
  const raw = item.value
  const member = id(raw.member, label + '.member')
  const access = literal(raw.access, ACCESS_VALUES, label + '.access')
  const state = literal(raw.state, ROOT_STATES, label + '.state')
  const reason = optionalOf(raw.reason, label + '.reason', text)
  const incarnation = id(raw.incarnation, label + '.incarnation')
  const grantEpoch = u64(raw.grantEpoch, label + '.grantEpoch')
  const availabilityEpoch = u64(raw.availabilityEpoch, label + '.availabilityEpoch')
  const canonical = text(raw.canonical, label + '.canonical')
  const boundary = optionalOf(raw.boundary, label + '.boundary', text)
  if (!member.ok || !access.ok || !state.ok || !reason.ok || !incarnation.ok || !grantEpoch.ok ||
    !availabilityEpoch.ok || !canonical.ok || !boundary.ok) return reject(label + ' invalid execution row')
  for (const path of [canonical.value, boundary.value]) {
    if (path && !validateCanonicalPath(path, 'linux').ok && !validateCanonicalPath(path, 'win32').ok) return reject(label + ' invalid boundary')
  }
  if (state.value === 'available' && (reason.value || boundary.value)) return reject(label + ' available row has a denial')
  return ok({
    member: member.value, access: access.value, state: state.value, incarnation: incarnation.value,
    grantEpoch: grantEpoch.value, availabilityEpoch: availabilityEpoch.value, canonical: canonical.value,
    ...(reason.value ? { reason: reason.value } : {}), ...(boundary.value ? { boundary: boundary.value } : {}),
  })
}

/** Reconstruct the original public snapshot without adding paths to Admission. */
export function parseExecutionProjection(value: unknown): Result<ExecutionProjection> {
  const item = recordOf(value, 'execution', ['kind', 'binding', 'admission', 'origin', 'invocation', 'mode', 'capabilities', 'rows'])
  if (!item.ok) return item
  const raw = item.value
  const adm = parseAdmission(raw.admission, 'execution.admission')
  const inv = parseInvocation(raw.invocation, 'execution.invocation')
  const bound = parseOrigin(raw.origin, 'execution.origin')
  const mode = literal(raw.mode, MODES, 'execution.mode')
  const capabilities = hash(raw.capabilities, 'execution.capabilities')
  const rows = listOf(raw.rows, 'execution.rows', parseExecutionRow)
  if (raw.kind !== 'execution' || !adm.ok || !inv.ok || !bound.ok || !mode.ok || !capabilities.ok || !rows.ok) {
    return reject('invalid execution projection')
  }
  const admission = adm.value
  const invocation = inv.value
  const origin = bound.value
  const { stamps, rights, deny } = admission
  const stamp = stamps.find(s => s.hostRun === origin.hostRun)
  if (!stamp || invocation.env.kind !== 'local' || invocation.call !== admission.call ||
    invocation.origin.session !== origin.session || invocation.origin.hostRun !== origin.hostRun ||
    invocation.origin.epoch !== origin.epoch || rights.length !== invocation.targets.length ||
    new Set(rows.value.map(row => row.member)).size !== rows.value.length ||
    stamps.some(s => s.rev !== stamp.rev || s.gen !== stamp.gen || s.incarnations.length !== rows.value.length ||
      rows.value.some((row, i) => row.incarnation !== s.incarnations[i]))) return reject('execution binding mismatch')
  const read = READ_ONLY_CALL_KINDS.includes(invocation.kind)
  for (const [i, right] of rights.entries()) {
    const row = rows.value.find(r => r.member === right.target.member)
    if (!row || row.state !== 'available' || right.access !== (read ? 'read' : 'write') ||
      (!read && row.access === 'read-only') || canonicalJson(right.target) !== canonicalJson(invocation.targets[i])) {
      return reject('execution rights mismatch')
    }
  }
  const boundaries = rows.value.filter(row => row.boundary).map(row => sha256Hex(canonicalJson({
    member: row.member, key: origin.key, boundary: row.boundary, state: row.state, reason: row.reason ?? null,
  })))
  if (canonicalJson(boundaries) !== canonicalJson(deny)) return reject('execution deny mismatch')
  const snapshot = admissionSnapshotDigest({
    invocation, origin, key: origin.key, mode: mode.value, capabilities: capabilities.value,
    stamps, rights, deny, gen: stamp.gen, rev: stamp.rev, rows: rows.value.map(row => {
      const copy = { ...row }
      delete copy.boundary
      return copy
    }),
  })
  if (snapshot !== admission.snapshot) return reject('execution snapshot mismatch')
  const binding = sha256Hex(canonicalJson({ domain: 'execution-v1', snapshot, origin, invocation }))
  if (raw.binding !== binding) return reject('execution context mismatch')
  return ok({ kind: 'execution', binding, invocation, origin, admission, mode: mode.value, capabilities: capabilities.value, rows: rows.value })
}

// A private observation failure must not carry a path, invocation or local
// diagnostic back to business code. Keep operational outcomes distinguishable.
export async function sshResult<T>(run: () => Task<T>): Task<T> {
  const message = 'the original SSH admission could not be verified'
  try {
    const result = await run()
    if (result.ok) return result
    const code = result.error.code
    if ([
      'admission-denied', 'authority-changed', 'authority-unavailable', 'binding-stale', 'cancelled',
      'capability-unsupported', 'capability-unsupported-on-host', 'closing-required', 'invalid-ref', 'lease-lost', 'outcome-unknown',
      'peer-rejected', 'profile-mismatch', 'queue-overflow', 'registration-changed', 'registration-required',
      'replay-rejected', 'session-stale', 'store-corrupt', 'store-mismatch', 'store-quarantined',
      'store-unavailable', 'timeout',
    ].includes(code)) return fail(code, message)
  } catch { /* do not expose local diagnostics */ }
  return fail('authority-unavailable', message)
}

/** Parse a caller snapshot before queuing it, including the self connection. */
export function parseSshInvocation(value: unknown): Result<Invocation> {
  const parsed = parseInvocation(value, 'ssh.invocation')
  if (!parsed.ok) return parsed
  const { call, parent, env: invocationEnv, tool, kind, targets } = parsed.value
  if (!isValidUuid(call) || (parent !== undefined && !isValidUuid(parent)) || invocationEnv.kind !== 'ssh' || targets.length ||
    (remoteFilesIntent(tool)?.kind !== kind && !sshCommandAction(tool, kind))) return reject('invalid SSH intent')
  return parsed
}

const reasons: Record<ExecutionRow['state'], readonly RootClassificationReason[]> = {
  available: [],
  redirected: ['redirected'],
  missing: ['missing', 'not-a-directory'],
  withheld: ['identity-unverified', 'legacy-unconfirmed', 'protected-path', 'primary-overlap', 'membership-conflict'],
  invalid: ['protected-path', 'primary-overlap', 'missing-grant', 'ambiguous-grant', 'invalid-path', 'duplicate-id',
    'invalid-binding', 'not-absolute', 'unsupported-path'],
}

/** A valid aggregate reserves its recorded grant, never a redirect target. */
function sshBoundary(row: AdmissionRow, key: Key, position: number): string | undefined {
  if (row.state === 'available') return
  return reservedRootBoundary({
    key, id: row.member, position, state: row.state, reason: row.reason as RootClassificationReason,
    denyBoundary: row.canonical,
  })
}

function parseSshEvidence(value: unknown): Result<SshEvidence> {
  const item = recordOf(value, 'ssh', ['kind', 'binding', 'admission', 'rows'])
  if (!item.ok) return item
  const raw = item.value
  const binding = hash(raw.binding, 'ssh.binding')
  const adm = parseAdmission(raw.admission, 'ssh.admission')
  const rows = listOf<AdmissionRow>(raw.rows, 'ssh.rows', (input, label) => {
    const row = parseExecutionRow(input, label)
    if (!row.ok) return row
    const { state, reason } = row.value
    if (Object.hasOwn(input as object, 'boundary') ||
      (state !== 'available' && !reasons[state].some(r => r === reason))) return reject('invalid SSH classification')
    return row
  })
  if (raw.kind !== 'ssh' || !binding.ok || !adm.ok || !rows.ok) return reject('invalid SSH verification')
  const { stamps, rights } = adm.value
  if (!isValidUuid(adm.value.call) || rights.length || !stamps.length ||
    new Set(rows.value.map(row => row.member)).size !== rows.value.length ||
    new Set(rows.value.map(row => row.incarnation)).size !== rows.value.length ||
    stamps.some((stamp, i) => stamp.registration === '0' || (i > 0 && stamps[i - 1]!.hostRun >= stamp.hostRun) ||
      stamp.gen !== stamps[0]!.gen || stamp.rev !== stamps[0]!.rev || stamp.incarnations.length !== rows.value.length ||
      rows.value.some((row, index) => row.incarnation !== stamp.incarnations[index]))) {
    return reject('invalid SSH registration or rights')
  }
  return ok({ kind: 'ssh', binding: binding.value, admission: adm.value, rows: rows.value })
}

/** No display lookup. Recompute from this exact pending call, live binding and
 * acknowledged domain. A parsed message alone is never an admission. */
export function verifySshEvidence(evidence: SshEvidence, context: SshContext): Result<SshAdmission> {
  const { origin, invocation, gen, runtime, domain, profile } = context
  const { admission, rows } = evidence
  const { call, stamps, rights, deny } = admission
  const stamp = stamps.find(s => s.hostRun === origin.hostRun)
  if (!stamp || rights.length || !parseSshInvocation(invocation).ok || invocation.call !== call ||
    invocation.origin.session !== origin.session ||
    invocation.origin.epoch !== origin.epoch || invocation.origin.hostRun !== origin.hostRun ||
    origin.hostRun !== profile.run || origin.key.store !== profile.store || runtime.run !== profile.run ||
    runtime.bindingEpoch !== profile.bindingEpoch || canonicalJson(domain.key) !== canonicalJson(origin.key) ||
    stamp.gen !== gen || stamp.registration !== domain.version || stamp.composition !== runtime.composition ||
    stamp.compositionEpoch !== runtime.compositionEpoch || stamp.capabilityEpoch !== runtime.capabilityEpoch) {
    return reject('SSH context changed')
  }
  const boundaries: Hash[] = []
  for (const [i, row] of rows.entries()) {
    const boundary = sshBoundary(row, origin.key, i)
    if (boundary !== undefined) boundaries.push(sha256Hex(canonicalJson({
      member: row.member, key: origin.key, boundary, state: row.state, reason: row.reason ?? null,
    })))
  }
  if (canonicalJson(boundaries) !== canonicalJson(deny)) return reject('SSH deny mismatch')
  const { mode, capabilities } = runtime
  const snapshot = admissionSnapshotDigest({
    invocation, origin, key: origin.key, mode, capabilities, stamps, rights, deny, gen, rev: stamp.rev, rows,
  })
  if (snapshot !== admission.snapshot || evidence.binding !== sshBinding(context, snapshot)) return reject('SSH snapshot mismatch')
  return ok({ admission, mode, capabilities })
}

/** Never omit a boundary unless it is exactly reconstructible from the row. */
export function buildSshEvidence(
  context: SshContext, admission: Admission, classified: readonly ExecutionRow[],
): Result<SshEvidence> {
  const rows: AdmissionRow[] = []
  for (const [i, { boundary, ...row }] of classified.entries()) {
    if (boundary !== sshBoundary(row, context.origin.key, i)) return reject('unverifiable SSH boundary')
    rows.push(row)
  }
  const value = parseSshEvidence({ kind: 'ssh', binding: sshBinding(context, admission.snapshot), admission, rows })
  if (!value.ok) return value
  const verified = verifySshEvidence(value.value, context)
  return verified.ok ? value : verified
}

function parseDenial(value: unknown, label: string): Result<Denial> {
  const record = recordOf(
    value,
    label,
    ['code', 'message'],
    ['contract', 'missing', 'scope', 'remedy', 'requiredMode', 'correlation'],
  )
  if (!record.ok) return record
  const code = text(record.value.code, label + '.code')
  if (!code.ok) return code
  const message = text(record.value.message, label + '.message')
  if (!message.ok) return message
  const contract = optionalOf(record.value.contract, label + '.contract', text)
  if (!contract.ok) return contract
  const missing = optionalOf(record.value.missing, label + '.missing', (entry, entryLabel) => listOf(entry, entryLabel, text))
  if (!missing.ok) return missing
  const scope = optionalOf(record.value.scope, label + '.scope', (entry, entryLabel) => literal(entry, DENIAL_SCOPES, entryLabel))
  if (!scope.ok) return scope
  const remedy = optionalOf(record.value.remedy, label + '.remedy', text)
  if (!remedy.ok) return remedy
  const requiredMode = optionalOf(record.value.requiredMode, label + '.requiredMode', (entry, entryLabel) => literal(entry, ['enhanced'] as const, entryLabel))
  if (!requiredMode.ok) return requiredMode
  const correlation = optionalOf(record.value.correlation, label + '.correlation', id)
  if (!correlation.ok) return correlation
  return ok({
    code: code.value,
    message: message.value,
    ...(contract.value === undefined ? {} : { contract: contract.value }),
    ...(missing.value === undefined ? {} : { missing: missing.value }),
    ...(scope.value === undefined ? {} : { scope: scope.value }),
    ...(remedy.value === undefined ? {} : { remedy: remedy.value }),
    ...(requiredMode.value === undefined ? {} : { requiredMode: requiredMode.value }),
    ...(correlation.value === undefined ? {} : { correlation: correlation.value }),
  })
}

const OP_FIELDS: Readonly<Record<AuthorityOp, readonly string[]>> = {
  refresh: ['origin'],
  list: ['origin'],
  'worktree-reminders': ['origin', 'reminder'],
  management: ['origin'],
  'remote-grants': ['origin'],
  plan: ['origin', 'change'],
  confirm: ['plan', 'interaction'],
  commit: ['plan', 'token', 'request'],
  receipt: ['origin', 'request'],
  admit: ['invocation'],
  execution: ['invocation'],
  ssh: ['invocation'],
  register: ['registration'],
  retire: ['retirement'],
  barrier: ['barrier'],
  blocked: ['blocked'],
  resume: ['resume'],
  cancel: ['original'],
  'bind-origin': ['origin'],
  'unbind-origin': ['origin'],
  'bind-candidate': ['path'],
  'bind-edit': ['edit'],
  'bind-selection': ['selection'],
  'bind-interaction': ['plan'],
}

const OP_VALUES: Readonly<Record<AuthorityOp, 'reminders' | 'ssh' | 'execution' | 'management' | 'remote-grants' | 'view' | 'plan' | 'opaque' | 'receipt' | 'receipt-or-null' | 'admission' | 'u64' | 'cancelled' | 'barrier-accepted' | 'block-recorded' | 'unbound'>> = {
  refresh: 'view',
  list: 'view',
  'worktree-reminders': 'reminders',
  management: 'management',
  'remote-grants': 'remote-grants',
  plan: 'plan',
  confirm: 'opaque',
  commit: 'receipt',
  receipt: 'receipt-or-null',
  admit: 'admission',
  execution: 'execution',
  ssh: 'ssh',
  register: 'u64',
  retire: 'u64',
  barrier: 'barrier-accepted',
  blocked: 'block-recorded',
  resume: 'u64',
  cancel: 'cancelled',
  'bind-origin': 'u64',
  'unbind-origin': 'unbound',
  'bind-candidate': 'opaque',
  'bind-edit': 'opaque',
  'bind-selection': 'opaque',
  'bind-interaction': 'opaque',
}

function parseEnvelope(raw: Record<string, unknown>, op: AuthorityOp, reply: boolean): Result<WireEnvelope> {
  if (raw.v !== WIRE_VERSION) return reject('wire envelope version must be ' + String(WIRE_VERSION))
  const channel = id(raw.channel, 'channel')
  if (!channel.ok) return channel
  const seq = u64(raw.seq, 'seq')
  if (!seq.ok) return seq
  if (seq.value === '0') return reject('seq must start at 1')
  const requestId = id(raw.requestId, 'requestId')
  if (!requestId.ok) return requestId
  const profile = id(raw.profile, 'profile')
  if (!profile.ok) return profile
  const store = text(raw.store, 'store')
  if (!store.ok) return store
  const bindingEpoch = u64(raw.bindingEpoch, 'bindingEpoch')
  if (!bindingEpoch.ok) return bindingEpoch
  const gen = u64(raw.gen, 'gen')
  if (!gen.ok) return gen
  const hostRun = id(raw.hostRun, 'hostRun')
  if (!hostRun.ok) return hostRun
  const remaining = raw.remainingMs
  if (typeof remaining !== 'number' || !Number.isInteger(remaining)) {
    return reject('remainingMs must be an integer')
  }
  if (reply) {
    if (remaining < 0 || remaining > MAX_CONTROL_REMAINING_MS) {
      return reject('reply remainingMs must be between 0 and ' + String(MAX_CONTROL_REMAINING_MS))
    }
  } else if (remaining <= 0 || remaining > MAX_CONTROL_REMAINING_MS) {
    return reject('request remainingMs must be between 1 and ' + String(MAX_CONTROL_REMAINING_MS))
  }
  return ok({
    v: WIRE_VERSION,
    channel: channel.value,
    seq: seq.value,
    requestId: requestId.value,
    op,
    profile: profile.value,
    store: store.value as StoreId,
    bindingEpoch: bindingEpoch.value,
    gen: gen.value,
    hostRun: hostRun.value,
    remainingMs: remaining,
  })
}

function parseOpFields(raw: Record<string, unknown>, op: AuthorityOp): Result<Omit<WireRequest, keyof WireEnvelope>> {
  switch (op) {
    case 'worktree-reminders': {
      const origin = parseOriginRef(raw.origin, 'origin')
      if (!origin.ok) return origin
      const reminder = parseReminderRequest(raw.reminder)
      if (!reminder.ok) return reminder
      return ok({ op, origin: origin.value, reminder: reminder.value })
    }
    case 'refresh':
    case 'remote-grants':
    case 'management':
    case 'list': {
      const origin = parseOriginRef(raw.origin, 'origin')
      if (!origin.ok) return origin
      return ok({ op, origin: origin.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'plan': {
      let origin: OriginRef | null = null
      if (raw.origin !== null) {
        const parsed = parseOriginRef(raw.origin, 'origin')
        if (!parsed.ok) return parsed
        origin = parsed.value
      }
      const change = parseChange(raw.change, 'change')
      if (!change.ok) return change
      return ok({ op, origin, change: change.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'confirm': {
      const plan = id(raw.plan, 'plan')
      if (!plan.ok) return plan
      const interaction = opaque(raw.interaction, 'interaction')
      if (!interaction.ok) return interaction
      return ok({ op, plan: plan.value, interaction: interaction.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'commit': {
      const plan = id(raw.plan, 'plan')
      if (!plan.ok) return plan
      const token = opaque(raw.token, 'token')
      if (!token.ok) return token
      const request = id(raw.request, 'request')
      if (!request.ok) return request
      return ok({ op, plan: plan.value, token: token.value, request: request.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'receipt': {
      const origin = parseOriginRef(raw.origin, 'origin')
      if (!origin.ok) return origin
      const request = id(raw.request, 'request')
      if (!request.ok) return request
      return ok({ op, origin: origin.value, request: request.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'execution':
    case 'ssh':
    case 'admit': {
      const invocation = op === 'ssh' ? parseSshInvocation(raw.invocation) : parseInvocation(raw.invocation, 'invocation')
      if (!invocation.ok) return invocation
      if (op === 'execution' && invocation.value.env.kind !== 'local') return reject('execution requires local invocation')
      return ok({ op, invocation: invocation.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'register': {
      const registration = parseHostRegistration(raw.registration, 'registration')
      if (!registration.ok) return registration
      return ok({ op, registration: registration.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'retire': {
      const retirement = parseHostRetirement(raw.retirement, 'retirement')
      if (!retirement.ok) return retirement
      return ok({ op, retirement: retirement.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'barrier': {
      const barrier = parseBarrierRequest(raw.barrier, 'barrier')
      if (!barrier.ok) return barrier
      return ok({ op, barrier: barrier.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'blocked': {
      const blocked = parseBlockedRequest(raw.blocked, 'blocked')
      if (!blocked.ok) return blocked
      return ok({ op, blocked: blocked.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'resume': {
      const resume = parseResumeRequest(raw.resume, 'resume')
      if (!resume.ok) return resume
      return ok({ op, resume: resume.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'cancel': {
      const original = id(raw.original, 'original')
      if (!original.ok) return original
      return ok({ op, original: original.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'bind-origin': {
      const origin = parseOrigin(raw.origin, 'origin')
      if (!origin.ok) return origin
      return ok({ op, origin: origin.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'unbind-origin': {
      const origin = parseOriginRef(raw.origin, 'origin')
      if (!origin.ok) return origin
      return ok({ op, origin: origin.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'bind-candidate': {
      const path = text(raw.path, 'path')
      if (!path.ok) return path
      return ok({ op, path: path.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'bind-edit': {
      const edit = parseRootEdit(raw.edit, 'edit')
      if (!edit.ok) return edit
      return ok({ op, edit: edit.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'bind-selection': {
      const selection = parseSelection(raw.selection, 'selection')
      if (!selection.ok) return selection
      return ok({ op, selection: selection.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
    case 'bind-interaction': {
      const plan = id(raw.plan, 'plan')
      if (!plan.ok) return plan
      return ok({ op, plan: plan.value } as Omit<WireRequest, keyof WireEnvelope>)
    }
  }
}

/**
 * Validate and decode one wire request body.
 * @param raw decoded JSON value of the request body.
 * @returns the strict request, or a `peer-rejected` denial naming the first invalid field.
 */
export function parseWireRequest(raw: unknown): Result<WireRequest> {
  if (!isRecord(raw)) return reject('wire request body must be a JSON object')
  if (typeof raw.op !== 'string' || !(AUTHORITY_OPS as readonly string[]).includes(raw.op)) {
    return reject('wire request op is not in the closed operation table')
  }
  const op = raw.op as AuthorityOp
  if (!exactKeys(raw, [...BASE_ENVELOPE_KEYS, ...OP_FIELDS[op]])) {
    return reject('wire request for ' + op + ' has an invalid field set')
  }
  const envelope = parseEnvelope(raw, op, false)
  if (!envelope.ok) return envelope
  if (envelope.value.requestId !== raw.requestId) return reject('requestId mismatch')
  const fields = parseOpFields(raw, op)
  if (!fields.ok) return fields
  return ok({ ...envelope.value, ...fields.value } as WireRequest)
}

/**
 * Validate and decode one wire reply body, including the operation-specific value.
 * @param raw decoded JSON value of the reply body.
 * @returns the strict reply, or a `peer-rejected` denial naming the first invalid field.
 */
export function parseWireReply(raw: unknown): Result<WireReply> {
  if (!isRecord(raw)) return reject('wire reply body must be a JSON object')
  if (typeof raw.op !== 'string' || !(AUTHORITY_OPS as readonly string[]).includes(raw.op)) {
    return reject('wire reply op is not in the closed operation table')
  }
  const op = raw.op as AuthorityOp
  if (raw.ok === true) {
    if (!exactKeys(raw, [...BASE_ENVELOPE_KEYS, 'ok', 'revision', 'value'])) {
      return reject('wire reply for ' + op + ' has an invalid field set')
    }
  } else if (raw.ok === false) {
    if (!exactKeys(raw, [...BASE_ENVELOPE_KEYS, 'ok', 'revision', 'error', 'outcome'])) {
      return reject('wire reply for ' + op + ' has an invalid field set')
    }
  } else {
    return reject('wire reply ok must be a boolean')
  }
  const envelope = parseEnvelope(raw, op, true)
  if (!envelope.ok) return envelope
  const revision = u64(raw.revision, 'revision')
  if (!revision.ok) return revision
  if (raw.ok === false) {
    const error = parseDenial(raw.error, 'error')
    if (!error.ok) return error
    const outcome = literal(raw.outcome, OUTCOMES, 'outcome')
    if (!outcome.ok) return outcome
    return ok({ ...envelope.value, ok: false, revision: revision.value, error: error.value, outcome: outcome.value })
  }
  if (op === 'ssh') {
    const proof = parseSshEvidence(raw.value)
    if (!proof.ok) return proof
    const { stamps } = proof.value.admission
    if (!stamps.some(stamp => stamp.hostRun === envelope.value.hostRun) ||
      stamps.some(stamp => stamp.gen !== envelope.value.gen || stamp.rev !== revision.value)) {
      return reject('SSH stamp differs from reply')
    }
    return ok({ ...envelope.value, ok: true, revision: revision.value, value: proof.value })
  }
  if (op === 'execution') {
    const projection = parseExecutionProjection(raw.value)
    if (!projection.ok) return projection
    const { admission, origin } = projection.value
    if (origin.key.store !== envelope.value.store || origin.hostRun !== envelope.value.hostRun ||
      admission.stamps.some(stamp => stamp.gen !== envelope.value.gen || stamp.rev !== revision.value)) {
      return reject('execution stamp differs from reply')
    }
    return ok({ ...envelope.value, ok: true, revision: revision.value, value: projection.value })
  }
  if (op === 'management') {
    const projection = parseManagementView(raw.value)
    if (!projection.ok) return projection
    const { version, key } = projection.value
    if (version.rev !== revision.value || version.gen !== envelope.value.gen ||
      key.store !== envelope.value.store || version.hostRun !== envelope.value.hostRun) {
      return reject('management stamp differs from reply')
    }
    return ok({ ...envelope.value, ok: true, revision: revision.value, value: projection.value })
  }
  const value = parseReplyValue(raw.value, op)
  if (!value.ok) return value
  return ok({ ...envelope.value, ok: true, revision: revision.value, value: value.value })
}

function parseReplyValue(value: unknown, op: AuthorityOp): Result<WireValue> {
  switch (OP_VALUES[op]) {
    case 'remote-grants': return listOf(value, 'value', parseRemoteGrant)
    case 'execution': return parseExecutionProjection(value)
    case 'ssh': return parseSshEvidence(value)
    case 'reminders': return parseReminderView(value)
    case 'management': return parseManagementView(value)
    case 'view':
      return parseView(value, 'value')
    case 'plan':
      return parsePlan(value, 'value')
    case 'opaque':
      return opaque(value, 'value')
    case 'receipt':
      return parseReceipt(value, 'value')
    case 'receipt-or-null':
      return value === null ? ok(null) : parseReceipt(value, 'value')
    case 'admission':
      return parseAdmission(value, 'value')
    case 'u64':
      return u64(value, 'value')
    case 'cancelled':
      return value === 'cancelled' ? ok('cancelled') : reject('value must be "cancelled"')
    case 'barrier-accepted':
      return value === 'barrier-accepted' ? ok('barrier-accepted') : reject('value must be "barrier-accepted"')
    case 'block-recorded':
      return value === 'block-recorded' ? ok('block-recorded') : reject('value must be "block-recorded"')
    case 'unbound':
      return value === 'unbound' ? ok('unbound') : reject('value must be "unbound"')
  }
}

/**
 * Wrap a validated wire request into the transport's opaque request envelope.
 * @param request validated wire request.
 * @returns transport request whose kind is the operation and whose body is the request.
 */
export function encodeWireRequest(request: WireRequest): Request {
  return { id: request.requestId, kind: request.op, body: request }
}

/**
 * Wrap a validated wire reply into the transport's opaque reply envelope.
 * @param reply validated wire reply.
 * @returns transport reply echoing the request id and carrying the reply as body.
 */
export function encodeWireReply(reply: WireReply): Reply {
  return { request: reply.requestId, body: reply }
}

/** Expected peer-side binding of one reply. */
export type ReplyExpectation = {
  requestId: Id
  op: AuthorityOp
  gen: U64
  profile: Id
  store: StoreId
  bindingEpoch: U64
  hostRun: Id
}

/**
 * Verify that a parsed reply belongs to the pending request and current term.
 * @param reply parsed reply body.
 * @param expected request id, operation and Owner identity the reply must bind.
 * @returns `ok(true)` when every coordinate matches; otherwise a typed denial.
 */
export function validateReplyBinding(reply: WireReply, expected: ReplyExpectation): Result<true> {
  if (reply.requestId !== expected.requestId) return fail('peer-rejected', 'reply request id does not match the pending request')
  if (reply.op !== expected.op) return fail('peer-rejected', 'reply operation does not match the pending request')
  if (reply.profile !== expected.profile) return fail('profile-mismatch', 'the reply belongs to a different Profile')
  if (reply.store !== expected.store) return fail('store-mismatch', 'the reply belongs to a different Store')
  if (reply.bindingEpoch !== expected.bindingEpoch) return fail('binding-stale', 'the reply belongs to an older Profile binding epoch')
  if (reply.gen !== expected.gen) return fail('authority-changed', 'the reply belongs to a different Authority generation')
  if (reply.hostRun !== expected.hostRun) return fail('session-stale', 'the reply belongs to a different Host run')
  return ok(true)
}

/**
 * Compute the remaining control budget to put on a request envelope.
 * @param b caller budget with a finite monotonic deadline.
 * @param nowMonoMs monotonic clock; defaults to `performance.now()`.
 * @returns remaining milliseconds clipped to the control-plane cap.
 */
export function remainingMsForBudget(b: Budget, nowMonoMs: number = performance.now()): Result<number> {
  if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  const remaining = Math.floor(b.deadlineMonoMs - nowMonoMs)
  if (!Number.isFinite(remaining) || remaining <= 0) return fail('timeout', 'the operation deadline has elapsed')
  return ok(Math.min(remaining, MAX_CONTROL_REMAINING_MS))
}

/**
 * Narrow a handler budget with the remaining budget attested by the wire.
 * @param b transport handler budget (may have an infinite deadline).
 * @param remainingMs remaining budget carried by the request, already bounded.
 * @param nowMonoMs monotonic clock; defaults to `performance.now()`.
 * @returns a budget whose deadline is the earlier of both limits.
 */
export function narrowBudget(b: Budget, remainingMs: number, nowMonoMs: number = performance.now()): Budget {
  return { signal: b.signal, deadlineMonoMs: Math.min(b.deadlineMonoMs, nowMonoMs + remainingMs) }
}

/**
 * Check a budget without performing a step, returning the standard denial codes.
 * @param b budget to inspect.
 * @param nowMonoMs monotonic clock; defaults to `performance.now()`.
 * @returns `ok(true)` while the budget is live.
 */
export function checkBudget(b: Budget, nowMonoMs: number = performance.now()): Result<true> {
  if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (!(nowMonoMs < b.deadlineMonoMs)) return fail('timeout', 'the operation deadline has elapsed')
  return ok(true)
}

/** Parse a platform name from a wire value. */
export function parsePlatformValue(value: unknown, label: string): Result<Platform> {
  return literal(value, PLATFORMS, label)
}

/** Operation type guard against the closed wire table. */
export function isAuthorityOp(value: unknown): value is AuthorityOp {
  return typeof value === 'string' && (AUTHORITY_OPS as readonly string[]).includes(value)
}

/**
 * Await one transport request inside the caller's budget.
 * @param task transport request promise.
 * @param b caller budget bounding the wait.
 * @returns the reply or a timeout/cancelled denial when the budget ends first.
 */
export async function awaitWithBudget<T>(task: Task<T>, b: Budget, nowMonoMs: () => number = () => performance.now()): Task<T> {
  const ready = checkBudget(b, nowMonoMs())
  if (!ready.ok) return ready
  return new Promise<Result<T>>(resolve => {
    let settled = false
    const finish = (value: Result<T>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      b.signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => {
      finish(fail('cancelled', 'the operation was cancelled'))
    }
    const timer = setTimeout(() => {
      finish(fail('timeout', 'the operation deadline has elapsed'))
    }, Math.max(1, Math.floor(b.deadlineMonoMs - nowMonoMs())))
    b.signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      value => {
        finish(value)
      },
      (error: unknown) => {
        finish(fail('authority-unavailable', error instanceof Error ? error.message : 'the transport request failed'))
      },
    )
  })
}
