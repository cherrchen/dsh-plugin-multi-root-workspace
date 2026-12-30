import { describe, expect, it } from 'vitest'
import { sha256Hex, canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  AUTHORITY_OPS, awaitWithBudget, checkBudget, encodeWireReply, encodeWireRequest, isAuthorityOp,
  narrowBudget, parsePlatformValue, parseWireReply, parseWireRequest, remainingMsForBudget, sshResult,
  validateReplyBinding, type AuthorityOp,
} from '../../packages/authority/src/protocol.ts'

const hash = 'a'.repeat(64)
const origin = { session: 's', epoch: 'e', hostRun: 'h' }
const key = { store: 'store', primarySpelling: '/primary' }
const envelope = {
  v: 2, channel: 'channel', seq: '1', requestId: 'wire-id', profile: 'profile', store: key.store,
  bindingEpoch: '1', gen: '3', hostRun: origin.hostRun, remainingMs: 4000,
}
const version = {
  hostRun: 'h', composition: hash, compositionEpoch: '2', capabilityEpoch: '1', registration: '1',
  gen: '3', rev: '8', incarnations: ['inc'],
}
const row = { id: 'member', alias: 'folder', access: 'inherit', state: 'available' }
const view = { key, version, rows: [row, { ...row, id: 'other', state: 'withheld', reason: 'offline' }] }
const receipt = { request: 'req', id: 'receipt', rev: '8', digest: hash }
const target = { member: 'member', components: ['docs', 'notes'] }
const invocation = {
  call: 'call', origin, env: { kind: 'local', namespace: hash }, tool: 'read', kind: 'file',
  args: hash, policy: hash, limits: hash, targets: [target],
}
const runtime = {
  run: 'h', processInstance: hash, install: hash, bindingEpoch: '1', composition: hash,
  compositionEpoch: '2', capabilityEpoch: '1', mode: 'native', capabilities: hash,
}
const domain = { key, scope: hash, version: '2', use: 'both', routes: [{ id: 'route', class: 'ordered' }] }
const seal = {
  scope: hash, version: '1', routes: ['route'], binding: hash, entryClosed: hash,
  copiesInvalidated: hash, queueDisposition: hash,
}
const registration = { runtime, binding: hash, version: '2', domains: [domain] }
const retirement = { version: '2', sealed: [seal], retirement: hash }
const barrier = { change: 'change', epoch: '1', scope: hash, base: '7', roster: hash, binding: hash }
const member = 'member'
const edits = [
  { kind: 'alias', member, alias: '📂' }, { kind: 'alias-id', member, aliasId: 'tag' },
  { kind: 'skills', member, skillsEnabled: true }, { kind: 'order', member, before: 'other' },
  { kind: 'order', member, before: null },
]
const changes = [
  { kind: 'add', origin, candidate: 'candidate', access: 'read-only' },
  { kind: 'access', origin, member, access: 'read-write' },
  ...['remove', 'revoke'].map(kind => ({ kind, origin, member })),
  ...['alias', 'alias-id', 'skills', 'order'].map(kind => ({ kind, origin, edit: 'edit' })),
  ...['restore', 'migrate', 'rebind', 'fork', 'remote-bind'].map(kind => ({ kind, selection: 'selection' })),
]

const localCall = { ...invocation, kind: 'read' }
const actor = { ...origin, key, agent: 'agent', policy: hash }
const bound = { ...actor, cwd: '/effective' }
const rows = [{ member, access: 'read-only', state: 'available', incarnation: 'inc',
  grantEpoch: '1', availabilityEpoch: '1', canonical: '/registered' }]
const rights = [{ target, access: 'read' }]
const snapshot = sha256Hex(canonicalJson({
  domain: 'multi-root-workspace.admission.v1', ...localCall, origin: actor, parent: null, approval: null,
  mode: 'native', capabilities: hash, stamps: [version], rows, rights, deny: [], gen: '3', rev: '8',
}))
const projection = {
  kind: 'execution', invocation: localCall, origin: bound, mode: 'native', capabilities: hash, rows,
  binding: sha256Hex(canonicalJson({ domain: 'execution-v1', snapshot, origin: bound, invocation: localCall })),
  admission: { call: 'call', stamps: [version], snapshot, rights, deny: [] },
}

const remote = { ...invocation, call: 'ABCDEF10-1234-4135-8432-FEDCBA987654', tool: 'remote_list', kind: 'list', targets: [],
  env: { kind: 'ssh', environment: 'env', deployment: 'deployment', binding: hash } }
const verification = {
  kind: 'ssh', binding: hash, rows,
  admission: { call: remote.call, stamps: [version], snapshot: hash, rights: [], deny: [] },
}

const candidate = { id: '11111111-1111-4111-8111-111111111111', proof: hash }
const reminderStamp = { revision: 0, epoch: hash }
const selection = { candidates: [candidate], ...reminderStamp }

// Independent positive fixtures for each legal request body and successful reply.
const examples: Record<AuthorityOp, [object[], unknown[]]> = {
  'worktree-reminders': [[
    { op: 'read', candidates: [candidate] }, { op: 'ignore', ...selection },
    { op: 'reset', ...reminderStamp, candidates: [] },
    ...['7d', '30d', 'until-new-worktree'].map(mode => ({ op: 'snooze', mode, ...selection })),
  ].map(reminder => ({ origin, reminder })), [{ ...reminderStamp, ignored: [candidate.id], snoozed: [] }]],
  refresh: [[{ origin }], [view]],
  list: [[{ origin }], [view]],
  management: [[{ origin }], [{ kind: 'management', key, version, rows: [{
    member: row, incarnation: 'inc', path: '/registered', addedAt: '2026-12-25T00:00:00.000Z',
    skillsEnabled: false, restoreRequired: false, storedAlias: 'folder', aliasId: 'docs',
  }] }]],
  'remote-grants': [[{ origin }], [[{ key, environmentId: 'env', rootId: 'root', digest: hash, incarnation: 'inc', target: '/srv', actions: ['read'], state: 'registered' }]]],
  plan: [changes.map(change => ({ origin: 'selection' in change ? null : origin, change })),
    [{ id: 'plan', version, digest: hash, summary: ['confirm'] }]],
  confirm: [[{ plan: 'plan', interaction: 'interaction' }], ['approval']],
  commit: [[{ plan: 'plan', token: 'approval', request: 'req' }], [receipt]],
  receipt: [[{ origin, request: 'req' }], [null, receipt]],
  execution: [[{ invocation: localCall }], [projection]],
  ssh: [[{ invocation: remote }], [verification]],
  admit: [[{ invocation }, { invocation: {
    ...invocation, parent: 'prior', approval: 'approval', targets: [{ member, components: [] }],
    env: { kind: 'ssh', environment: 'environment', binding: hash, deployment: 'deployment' },
  } }], [{ call: 'call', stamps: [version], snapshot: hash, rights: [{ target, access: 'read' }], deny: [hash] }]],
  register: [[{ registration }, { registration: { ...registration, sealed: [seal] } }], ['2']],
  retire: [[{ retirement }, { retirement: { ...retirement, keys: [key] } }], ['3']],
  barrier: [[{ barrier: { ...barrier, keys: [key] } }], ['barrier-accepted']],
  blocked: [[{ blocked: { ...barrier, sealed: [seal] } }], ['block-recorded']],
  resume: [[{ resume: { ...barrier, revision: '8', decision: 'committed' } }], ['8']],
  cancel: [[{ original: 'wire-id' }], ['cancelled']],
  'bind-origin': [[{ origin: { ...origin, key, agent: 'agent', cwd: '/primary/📂', policy: hash } }], ['1']],
  'unbind-origin': [[{ origin }], ['unbound']],
  'bind-candidate': [[{ path: '/candidate' }], ['candidate']],
  'bind-edit': [edits.map(edit => ({ edit })), ['edit']],
  'bind-selection': [[{ selection: { kind: 'restore', members: [{ member, access: 'inherit' }] } },
    { selection: { kind: 'migrate', op: 'import', sourceDigest: hash } }], ['selection']],
  'bind-interaction': [[{ plan: 'plan' }], ['interaction']],
}

// Corrupt exactly one field at a time so an invalid outer envelope cannot
// conceal acceptance of malformed inner records, list entries or optional fields.
function* malformed(value: unknown, path = 'body'): Generator<[string, unknown]> {
  if (Array.isArray(value)) {
    yield [path, {}]
    for (const [index, item] of value.entries()) {
      for (const [name, replacement] of malformed(item, path + '[' + index + ']')) {
        yield [name, value.map((entry: unknown, i) => i === index ? replacement : entry)]
      }
    }
  } else if (value && typeof value === 'object') {
    yield [path, false]
    yield [path + '.extra', { ...value, extra: true }]
    for (const [field, item] of Object.entries(value)) {
      for (const [name, replacement] of malformed(item, path + '.' + field)) {
        yield [name, { ...value, [field]: replacement }]
      }
    }
  } else {
    yield [path, { invalid: true }]
  }
}

function checkCodec<T>(parse: (body: unknown) => Result<T>, body: object): T {
  const decoded = parse(body)
  expect(decoded).toStrictEqual(ok(body))
  if (!decoded.ok) throw new Error(decoded.error.message)
  for (const [path, broken] of malformed(body)) {
    expect(parse(broken), path).toMatchObject({ ok: false, error: { code: 'peer-rejected' } })
  }
  return decoded.value
}

describe('Authority v2 typed request and reply contract', () => {
  it.each(AUTHORITY_OPS)('round trips %s and rejects invalid fields throughout the message', op => {
    expect(isAuthorityOp(op)).toBe(true)
    const [requests, values] = examples[op]
    for (const fields of requests) {
      const body = { ...envelope, op, ...fields }
      const request = checkCodec(parseWireRequest, body)
      expect(encodeWireRequest(request)).toStrictEqual({ id: envelope.requestId, kind: op, body })
    }
    for (const value of values) {
      const body = { ...envelope, op, ok: true, revision: '8', remainingMs: 0, value }
      const reply = checkCodec(parseWireReply, body)
      expect(encodeWireReply(reply)).toStrictEqual({ request: envelope.requestId, body })
    }
  })

  it('rejects paths, incomplete or duplicate proofs and mismatched reminder fields', () => {
    for (const reminder of [
      { op: 'read', ...selection }, { op: 'read', candidates: [{ ...candidate, path: '/private' }] },
      { op: 'read', candidates: [{ id: candidate.id }] }, { op: 'read', candidates: [candidate, candidate] },
      { op: 'ignore', ...selection, mode: '7d' }, { op: 'reset', ...selection },
      { op: 'ignore', ...selection, revision: -1 }, { op: 'ignore', ...selection, epoch: '' },
      { op: 'snooze', ...selection }, { op: 'snooze', ...selection, mode: 'forever' },
      { op: 'add', ...selection }, { op: 'cleanup', ...selection },
    ]) expect(parseWireRequest({ ...envelope, op: 'worktree-reminders', origin, reminder }).ok).toBe(false)
  })

  it('keeps private SSH verification separate from local execution and public admission', () => {
    const request = { ...envelope, op: 'ssh', invocation: remote }
    const reply = { ...envelope, op: 'ssh', ok: true, revision: '8', value: verification }
    expect(parseWireRequest(request)).toEqual(ok(request))
    expect(parseWireReply(reply)).toEqual(ok(reply))
    for (const invocation of [localCall, { ...remote, call: 'unmapped' }, { ...remote, parent: 'unmapped' },
      { ...remote, targets: [target] }, { ...remote, tool: 'unknown' }, { ...remote, kind: 'read' }]) {
      expect(parseWireRequest({ ...request, invocation }).ok).toBe(false)
    }
    for (const value of [projection, verification.admission, { ...verification, rows: [] },
      { ...verification, origin: bound }, { ...verification, rows: [{ ...rows[0], boundary: '/registered' }] },
      ...[{ rights }, { stamps: [] }, { stamps: [version, version] }, { stamps: [{ ...version, hostRun: 'another' }] }]
        .map(change => ({ ...verification, admission: { ...verification.admission, ...change } }))]) {
      expect(parseWireReply({ ...reply, value }).ok).toBe(false)
    }
    for (const field of [{ op: 'execution' }, { op: 'admit' }, { gen: '4' }, { revision: '9' }]) {
      expect(parseWireReply({ ...reply, ...field }).ok).toBe(false)
    }
  })

  it('binds management metadata to its operation, store, generation, revision, run and ordered incarnations', () => {
    const item = { member: row, incarnation: 'inc', path: '/registered', addedAt: '2026-12-25T00:00:00.000Z', skillsEnabled: false, restoreRequired: false }
    const value = { kind: 'management', key, version, rows: [item] }
    const reply = { ...envelope, op: 'management', ok: true, revision: '8', value }
    expect(parseWireReply(reply).ok).toBe(true)
    for (const patch of [{ op: 'list' }, { value: view }, { gen: '4' }, { revision: '9' }, { hostRun: 'other' }, { store: 'another' },
      { value: { ...value, rows: [] } }, { value: { ...value, rows: [item, item], version: { ...version, incarnations: ['inc', 'inc'] } } },
      ...[{ restoreRequired: undefined }, { restoreRequired: 'false' }, { path: '../escape' }, { incarnation: 'old' }, { storedAlias: 'wrong' }, { authorized: true }].map(change =>
        ({ value: { ...value, rows: [{ ...item, ...change }] } }))]) {
      expect(parseWireReply({ ...reply, ...patch })).toMatchObject({ ok: false, error: { code: 'peer-rejected' } })
    }
  })

  it('keeps denial details and checks every reply binding separately', () => {
    const minimal = { code: 'denied', message: 'cannot proceed' }
    const error = { ...minimal, contract: 'authority', missing: ['proof'], scope: 'session',
      remedy: 'refresh', requiredMode: 'enhanced', correlation: 'request' }
    const body = { ...envelope, op: 'commit', ok: false, revision: '8', error, outcome: 'unknown' }
    const reply = checkCodec(parseWireReply, body)
    checkCodec(parseWireReply, { ...body, error: minimal })
    expect(validateReplyBinding(reply, reply)).toEqual(ok(true))
    for (const [field, code] of Object.entries({
      requestId: 'peer-rejected', op: 'peer-rejected', profile: 'profile-mismatch', store: 'store-mismatch',
      bindingEpoch: 'binding-stale', gen: 'authority-changed', hostRun: 'session-stale',
    })) {
      expect(validateReplyBinding(reply, { ...reply, [field]: field === 'op' ? 'receipt' : '9' }))
        .toMatchObject({ ok: false, error: { code } })
    }
  })

  it('rejects noncanonical numbers, invalid Unicode, unsafe targets and incomplete results', () => {
    const list = { ...envelope, op: 'list', origin }
    expect(parseWireRequest({ ...list, seq: '18446744073709551615' }).ok).toBe(true)
    for (const seq of ['0', '-1', '01', '1.0', '18446744073709551616', '100000000000000000000']) {
      expect(parseWireRequest({ ...list, seq }).ok).toBe(false)
    }
    for (const remainingMs of [0, -1, 4001, 0.5]) expect(parseWireRequest({ ...list, remainingMs }).ok).toBe(false)
    for (const invalid of ['\ud800', '\udc00']) {
      expect(parseWireRequest({ ...list, requestId: invalid }).ok).toBe(false)
      expect(parseWireRequest({ ...envelope, op: 'bind-edit', edit: { kind: 'alias', member, alias: invalid } }).ok).toBe(false)
    }
    for (const components of [['..'], ['a/b'], [''], ['.']]) {
      expect(parseWireRequest({ ...envelope, op: 'admit', invocation: { ...invocation, targets: [{ member, components }] } }).ok).toBe(false)
    }
    const success = { ...envelope, op: 'list', ok: true, revision: '1', value: view }
    expect(parseWireReply({ ...success, remainingMs: -1 }).ok).toBe(false)
    expect(parseWireReply({ ...success, value: { ...view, rows: [{ ...row, state: 'withheld' }] } }).ok).toBe(false)
    expect(parseWireReply({ ...success, op: 'plan', value: { id: 'plan', digest: hash, version, summary: [] } }).ok).toBe(false)
    expect(isAuthorityOp('unknown')).toBe(false)
    expect(parsePlatformValue('other', 'platform').ok).toBe(false)
    for (const os of ['linux', 'darwin', 'win32']) expect(parsePlatformValue(os, 'platform')).toEqual(ok(os))
  })

  it('clips control budgets and distinguishes cancellation, expiry and failed transport', async () => {
    const controller = new AbortController()
    const budget = { signal: controller.signal, deadlineMonoMs: 9000 }
    const task = Promise.resolve(ok(42))
    expect(remainingMsForBudget(budget, 0)).toEqual(ok(4000))
    expect(remainingMsForBudget(budget, 8999.5)).toMatchObject({ error: { code: 'timeout' } })
    expect(narrowBudget(budget, 3, 10).deadlineMonoMs).toBe(13)
    expect(checkBudget(budget, 9000)).toMatchObject({ error: { code: 'timeout' } })
    expect(await awaitWithBudget(task, budget, () => 1)).toEqual(ok(42))
    for (const error of [new Error('lost'), 'closed']) {
      expect(await awaitWithBudget(Promise.reject(error), budget, () => 1)).toMatchObject({ error: { code: 'authority-unavailable' } })
    }
    const pending = Promise.withResolvers<Result<number>>()
    expect(await awaitWithBudget(pending.promise, budget, () => 8999)).toMatchObject({ error: { code: 'timeout' } })
    const cancelled = awaitWithBudget(pending.promise, budget, () => 0)
    controller.abort()
    pending.resolve(ok(1))
    expect(await cancelled).toMatchObject({ error: { code: 'cancelled' } })
    expect(remainingMsForBudget(budget)).toMatchObject({ error: { code: 'cancelled' } })
    expect(await awaitWithBudget(task, budget)).toMatchObject({ error: { code: 'cancelled' } })
  })

  it('keeps a host-capability refusal distinguishable without exposing private diagnostics', async () => {
    expect(await sshResult(() => Promise.resolve(ok(3)))).toEqual(ok(3))
    for (const code of ['capability-unsupported-on-host', 'session-stale', 'peer-rejected'] as const) {
      expect(await sshResult(() => Promise.resolve(fail(code, 'private diagnostic')))).toMatchObject({
        error: { code, message: 'the original SSH admission could not be verified' },
      })
    }
    for (const code of ['capability-missing', 'capability-gate-failed'] as const) {
      expect(await sshResult(() => Promise.resolve(fail(code, 'private diagnostic'))))
        .toMatchObject({ error: { code: 'authority-unavailable' } })
    }
    expect(await sshResult(() => Promise.reject(new Error('private diagnostic'))))
      .toMatchObject({ error: { code: 'authority-unavailable' } })
  })
})
