/**
 * Read-only verifier for the independently administered managed observations.
 * Only the isolated management process can attach the two read ports. No
 * archive field, CLI option, environment value or local file selects a pin.
 */
import { createHash } from 'node:crypto'
import { readBounded } from './acceptance-evidence.mjs'
import { isDeepStrictEqual } from 'node:util'
import { verifyCertificationRecord } from '../../packages/distribution/src/internal/certification.ts'

const MAX_INDEX = 8 * 1024 * 1024
const MAX_ARCHIVE = 16 * 1024 * 1024
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/u.test(value)
const actor = value => identifier(value) && !/^(?:self|fixture|runtime|plugin|model|unknown)$/iu.test(value)
const counter = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value) && BigInt(value) <= 18446744073709551615n
const hashes = (row, fields) => fields.every(key => hash(row?.[key]))
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = reason => { throw new Error('managed capability proof: ' + reason) }

/** Portable observations also require a capability-specific positive and negative. */
export function pairedCapabilityChecks(record, cap) {
  const checks = (Array.isArray(record.checks) ? record.checks : []).filter(check => check?.result === 'pass' &&
    Array.isArray(check.capabilities) && check.capabilities.length === 1 && check.capabilities[0] === cap)
  const allow = checks.filter(check => check.kind === 'allow' && typeof check.expected === 'string' &&
    check.expected.length > 0 && check.expected === check.actual)
  const deny = checks.filter(check => check.kind === 'deny' && check.zeroSideEffect === true &&
    identifier(check.denialCode) && check.actual === check.denialCode && check.expected === check.denialCode)
  if (allow.length && deny.length) return { allow, deny }
}

/** Recompute checks on the observer's measurements, never on the verdict text. */
function privateMedia(media, owner, context) {
  if (!hash(owner) || !media.every((row, index) => {
    if (!hash(row?.object) || row.owner !== owner || row.opened !== row.object || !hash(row.descriptor) ||
      (index !== 0 && row.links !== 1) || !Array.isArray(row.effective) || !row.effective.includes(owner)) return false
    if (context.platform === 'win32') {
      const system = context.system
      return hash(system) && system !== owner && row.mode === undefined && row.effective.every(id => id === owner || id === system) &&
        row.reparse === false && (index === 0 ? row.protected === true : row.inheritedFrom === media[0].object)
    }
    return row.mode === (index === 0 ? '0700' : '0600') && row.effective.length === 1
  })) return false
  return new Set(media.map(row => row.object)).size === media.length
}

function measured(cap, context, allow, deny) {
  if (!object(allow) || !object(deny) || !hash(deny.before) || deny.before !== deny.after) return false
  switch (cap) {
    case 'identity.origin':
      return hashes(allow, ['session', 'headerPrimary']) && allow.session === allow.boundSession &&
        allow.headerPrimary === allow.scopeKey && deny.boundSession === allow.session &&
        hash(deny.session) && deny.session !== allow.session
    case 'composition.guard':
      return hashes(allow, ['fs', 'sandbox', 'guard']) && allow.fs !== allow.sandbox &&
        allow.mode === context.mode && allow.fs === context.fs && allow.sandbox === context.sandbox &&
        allow.guard === context.guard && allow.fs === allow.liveFs && allow.sandbox === allow.liveSandbox &&
        deny.guard === allow.guard && hash(deny.fs) && deny.fs !== allow.fs && deny.sandbox === allow.sandbox
    case 'authority.live':
      return hashes(allow, ['owner', 'peer']) && allow.peer === allow.authenticatedPeer &&
        allow.owner === context.authorityOwner && allow.peer === context.peer &&
        allow.generation === context.generation && deny.owner === allow.owner && deny.generation === allow.generation &&
        hash(deny.peer) && deny.peer !== allow.peer
    case 'store.private': {
      const media = ['directory', 'database', 'wal', 'shm'].map(key => allow[key])
      return privateMedia(media, allow.owner, context) && hash(deny.subject) && deny.subject !== allow.owner &&
        deny.subject !== context.system && isDeepStrictEqual(deny.objects, media.map(row => row.object))
    }
    case 'admission.ordered':
      return hashes(allow, ['request', 'domain']) && allow.registration === context.registration &&
        counter(allow.sequence) && allow.sequence === allow.admittedAt && deny.domain === allow.domain &&
        deny.request === allow.request && counter(deny.changedAt) && counter(deny.sequence) &&
        BigInt(allow.sequence) < BigInt(deny.changedAt) && BigInt(deny.changedAt) < BigInt(deny.sequence)
    case 'dispatch.bound':
      return hashes(allow, ['entry', 'parent', 'child']) && allow.child !== allow.parent &&
        allow.childParent === allow.parent && allow.entry === allow.dispatchedBy &&
        deny.entry === allow.entry && deny.child === allow.child && hash(deny.childParent) &&
        deny.childParent !== allow.parent
    default:
      return false
  }
}

function verifyContext(context, record) {
  const { environment, artifact, build } = record
  if (!hashes(context, ['profile', 'hostRun', 'program', 'install', 'overlayDigest', 'exclusion', 'binding']) ||
    !['generation', 'registration', 'compositionEpoch', 'capabilityEpoch'].every(key => counter(context[key])) ||
    context.host !== environment.host || context.mode !== environment.mode || context.platform !== environment.platform ||
    context.osBuild !== environment.osBuild || context.backend !== environment.backend ||
    context.adapter !== build.inputDigest || context.targetId !== record.targetId ||
    context.caseId !== record.caseId || context.tarball !== artifact.tarballSha256 || context.core !== artifact.coreDigest ||
    context.provider !== artifact.packageDigest || context.runtime !== build.flagsDigest) fail('mismatched deployment or epoch')
}

function eventsFor(file, archive) {
  const body = readBounded(file, MAX_ARCHIVE)
  if (Buffer.byteLength(body) !== archive.bytes || digest(body) !== archive.sha256) fail('observation archive digest mismatch')
  const lines = body.trimEnd().split('\n')
  return lines.map(line => JSON.parse(line)).filter(event => event.kind === 'managed-observation')
}

function readObservation(events, check, row) {
  const matching = events.filter(event => event.checkId === check.id)
  const event = matching[0]
  if (matching.length !== 1 || event.observer !== row.observer || !Number.isFinite(Date.parse(event.time)) ||
    event.result !== 'pass' || event.expect !== check.expected || event.actual !== check.actual ||
    typeof event.output !== 'string' || Buffer.byteLength(event.output) > 4096) fail('missing or mismatched independent observation')
  const { context, facts } = JSON.parse(event.output)
  if (!isDeepStrictEqual(context, row.context)) fail('independent observations span different contexts')
  return facts
}

function verifyManagedRun(row, record, file, authority, mandatory) {
  verifyCertificationRecord(record)
  if (record.status !== 'PASS' || record.sourceMapping !== 'verified' ||
    row.recordDigest !== record.digest || row.archiveSha256 !== record.archive.sha256 ||
    ![row.observer, row.executor].every(actor) ||
    new Set([row.observer, row.executor, authority, row.context?.hostRun].map(value => value?.toLowerCase())).size !== 4 ||
    !object(row.denials) || !Object.keys(row.denials).length) fail('unbound or non-independent run')
  verifyContext(row.context, record)
  const events = eventsFor(file, record.archive)
  const caps = Object.keys(row.denials).sort()
  if (events.length !== caps.length * 2) fail('incomplete or ambiguous observations')
  for (const cap of caps) {
    const checks = pairedCapabilityChecks(record, cap)
    const code = row.denials[cap]
    if (!mandatory.includes(cap) || checks?.allow.length !== 1 || checks.deny.length !== 1 ||
      checks.deny[0].denialCode !== code) fail('missing positive or fixed-denial check for ' + cap)
    const allow = readObservation(events, checks.allow[0], row)
    const deny = readObservation(events, checks.deny[0], row)
    if (!measured(cap, row.context, allow, deny)) fail('unsubstantiated observation for ' + cap)
  }
  return Object.freeze(caps)
}

// Keep the verified bindings out of serializable inputs and archived reports.
const verified = new WeakMap()
export function managedCapabilities(proof, record) {
  const row = verified.get(proof)?.get(record.runId)
  return row && isDeepStrictEqual(row.record, record) ? row.caps : []
}

/**
 * The authorization, independent administrator identity and approved index
 * digest arrive out of band. The index pins exact already-sealed originals.
 * There is deliberately no issuer or signing path here.
 */
export function readManagedCapabilityProof({ source, identity, records, archiveFile, mandatory }) {
  if (source === undefined) return undefined
  if (typeof source?.inspectManagedEvidence !== 'function' || typeof source.readManagedEvidence !== 'function' ||
    identity?.dirty !== false) fail('independent management source unavailable')
  const pin = structuredClone(source.inspectManagedEvidence())
  if (!actor(pin?.authority) || !hashes(pin, ['authorizationSha256', 'indexSha256']) ||
    pin.authorizationSha256 === pin.indexSha256) fail('no independent authorization')
  const bytes = source.readManagedEvidence()
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_INDEX || digest(bytes) !== pin.indexSha256) fail('approved index mismatch')
  const index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (index?.schema !== 1 || index.authority !== pin.authority || index.authorizationSha256 !== pin.authorizationSha256 ||
    index.testedCommit !== identity.testedCommit || index.testedTree !== identity.testedTree ||
    !Array.isArray(index.runs) || !index.runs.length) fail('wrong approval or candidate')
  const byId = new Map(records.map(record => [record.runId, record]))
  if (byId.size !== records.length) fail('duplicate record identity')
  const rows = new Map()
  for (const row of index.runs) {
    const record = byId.get(row?.runId)
    if (!record || rows.has(row.runId) || record.testedCommit !== identity.testedCommit ||
      record.testedTree !== identity.testedTree) fail('unknown, stale or duplicate observation')
    if ([record.digest, record.archive?.sha256, record.artifact?.tarballSha256, record.artifact?.coreDigest,
      record.artifact?.packageDigest, record.build?.flagsDigest].includes(pin.authorizationSha256)) {
      fail('an observation or artifact digest cannot authorize its own use')
    }
    const caps = verifyManagedRun(row, record, archiveFile(record), pin.authority, mandatory)
    rows.set(row.runId, { record: structuredClone(record), caps })
  }
  if (!isDeepStrictEqual(source.inspectManagedEvidence(), pin)) fail('approval changed during verification')
  const proof = Object.freeze({ indexSha256: pin.indexSha256 })
  verified.set(proof, rows)
  return proof
}
