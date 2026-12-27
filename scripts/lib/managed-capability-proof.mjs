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

// Only these operation witnesses have a verifier. A P is not an implicit M,
// and an approved denial code alone is not evidence of the operation.
const operationDenials = new Map([
  ['identity.root', 'identity-unverified'],
  ['host.confirm', 'confirmation-required'],
])

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value) && /[1-9a-f]/iu.test(value)
const bytes = (value, size) => typeof value === 'string' && value.length === size * 2 && /^[a-f0-9]+$/u.test(value)
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff
const empty = value => Array.isArray(value) && value.length === 0

// Rebuild the installed PhysicalAnchor from the observer's fresh platform
// sample, not the plugin's comparison result. Paths remain opaque digests.
// Each denial holds the directory fixed and removes a specific 18A premise.
function rootMeasurement(platform, allow, deny) {
  const { recorded, sample } = allow
  const negative = deny.sample
  if (!object(recorded) || !object(sample) || !object(negative) ||
    !hashes(allow, ['original', 'canonical']) || allow.original !== allow.from ||
    allow.directory !== allow.canonical || recorded.canonical !== allow.canonical ||
    recorded.platform !== platform || recorded.version !== '1' ||
    !isDeepStrictEqual(deny.recorded, recorded) || deny.original !== allow.original ||
    deny.from !== allow.original || deny.canonical !== allow.canonical ||
    deny.directory !== allow.directory || !empty(deny.published)) return false
  const { proofKind, format, method, volume, object: directory, reuse } = recorded
  if (platform === 'darwin') {
    const required = 0x00004000 | 0x00020000 // PATH_FROM_ID and 64BIT_OBJECT_IDS
    const { fileId, formatValid, formatCapabilities } = sample
    return proofKind === 'darwin.volume-uuid.fileid.path-from-id' && format === 'darwin-attrlist-v1' &&
      method === 'fgetattrlist-dir-fd+getattrlist-path+fstatfs' &&
      uuid(sample.uuid) && sample.uuid === sample.uuid.toLowerCase() && counter(fileId) &&
      uint32(formatValid) && uint32(formatCapabilities) && (formatValid & formatCapabilities & required) === required &&
      volume === digest('mrw-physical-v1|volume|darwin|' + sample.uuid) &&
      directory === digest('mrw-physical-v1|object|darwin|' + fileId) &&
      reuse === digest(['mrw-physical-v1', 'reuse', proofKind, format, method, '1', sample.uuid,
        fileId, 'path-from-id=true', 'object-id-64=true'].join('|')) &&
      uint32(negative.formatCapabilities) && (negative.formatCapabilities & required) !== required &&
      isDeepStrictEqual(negative, { ...sample, formatCapabilities: negative.formatCapabilities })
  }
  if (platform === 'linux') {
    // ext4 type 1, length 8. Retain the complete handle including the header.
    const { handle } = sample
    return proofKind === 'ext4-export' && format === 'file_handle' && method === 'name_to_handle_at' &&
      uuid(sample.uuid) && sample.uuid === sample.uuid.toLowerCase() && sample.mappings === 1 &&
      hash(sample.namespace) && sample.namespace === sample.currentNamespace &&
      bytes(handle, 16) && handle.startsWith('0800000001000000') && handle === sample.reopened &&
      volume === digest('ext4:' + sample.uuid) && directory === digest(handle) &&
      reuse === digest(sample.uuid + ':' + handle) && Number.isSafeInteger(negative.mappings) && negative.mappings > 1 &&
      isDeepStrictEqual(negative, { ...sample, mappings: negative.mappings })
  }
  if (platform === 'win32') {
    const { guid, fileId, journal, usn, lowest, next } = sample
    // NTFS pin passes the original path directly to sample(), which checks
    // the exact final spelling. Unlike POSIX, an alias is not accepted.
    return allow.original === allow.canonical && proofKind === 'ntfs-usn' &&
      format === 'FileIdInfo+USN_RECORD_V2' && method === 'DeviceIoControl' &&
      typeof guid === 'string' && /^Volume\{[a-f0-9-]{36}\}$/iu.test(guid) && uuid(guid.slice(7, -1)) &&
      bytes(fileId, 24) && /[1-9a-f]/u.test(fileId.slice(16)) && sample.reparse === false &&
      bytes(journal, 8) && journal !== '0000000000000000' && journal === sample.journalAfter &&
      sample.version === 2 && sample.fileRef === fileId.slice(16, 32) &&
      counter(usn) && (lowest === '0' || counter(lowest)) && counter(next) &&
      BigInt(lowest) <= BigInt(usn) && BigInt(usn) < BigInt(next) && BigInt(next) <= 9223372036854775807n &&
      volume === digest(guid + fileId.slice(0, 16)) && directory === digest(fileId) &&
      reuse === digest(journal + ':' + usn) && bytes(negative.journalAfter, 8) &&
      negative.journalAfter !== journal && isDeepStrictEqual(negative, { ...sample, journalAfter: negative.journalAfter })
  }
  return false
}

// The observer projects each exact path component to an opaque SHA-256.
// Recompute the ordered spelling, never a lowercase or display alias. Keep
// temporary descriptor, device and mount numbers out of PhysicalAnchor.
const projectedPath = parts => digest(JSON.stringify(parts))
const fdNumber = value => Number.isSafeInteger(value) && value >= 0
const fileType = (mode, kind) => uint32(mode) && (mode & 0o170000) === kind

function sameDirectory(named, held) {
  return fileType(named?.mode, 0o040000) && named.dev === held.dev && named.ino === held.ino
}

function darwinMount(live, sample, canonical) {
  const { held, parts, mount } = live
  if (live.fileIdFd !== held.fd || live.volumeFd !== held.fd ||
    live.pathFileId !== held.ino || sample.fileId !== held.ino ||
    !Array.isArray(parts) || !parts.every(hash) || projectedPath(parts) !== canonical ||
    mount?.fd !== held.fd || !identifier(mount.type) || !hash(mount.source) || mount.source === digest('') ||
    !Array.isArray(mount.point) || !mount.point.every(hash)) return false
  // An empty mount component list means '/'. For a non-prefix mount the
  // observer must also stat the path reached through the firmlink mapping.
  if (mount.point.every((name, i) => parts[i] === name)) return mount.mapped === undefined
  return sameDirectory(mount.mapped, held) &&
    mount.mapped.path === projectedPath([...mount.point, ...parts])
}

function linuxDevice(raw) {
  if (!counter(raw)) return undefined
  const value = BigInt(raw)
  const major = (value >> 8n & 4095n) | (value >> 32n & ~4095n)
  const minor = (value & 255n) | (value >> 12n & ~255n)
  return major + ':' + minor
}

function linuxMount(live, sample) {
  const { mounts, mount, held, fdMount, udev, block } = live
  if (!Array.isArray(mounts) || mounts.length !== 2 || !uint32(mounts[0]) || mounts[0] === 0 || mounts[0] > 0x7fffffff ||
    mounts[0] !== mounts[1] || mounts[0] !== mount?.id || fdMount?.id !== mount.id ||
    fdMount.fd !== held.fd || live.processNamespace !== sample.namespace ||
    mount.type !== 'ext4' || typeof mount.device !== 'string' || mount.device !== linuxDevice(held.dev) ||
    !fileType(block?.mode, 0o060000) || block.uuid !== sample.uuid || linuxDevice(block.rdev) !== mount.device) return false
  // The three metadata ancestors and every matching UUID row are inspected
  // without following links. Recompute the match count from distinct devices.
  const trusted = (uid, mode, kind) => uid === 0 && fileType(mode, kind) && (mode & 0o022) === 0
  return Array.isArray(udev?.dirs) && udev.dirs.length === 3 &&
    udev.dirs.every(row => Array.isArray(row) && row.length === 2 && trusted(row[0], row[1], 0o040000)) &&
    Array.isArray(udev.matches) && udev.matches.length === sample.mappings &&
    udev.matches.every(row => row?.uuid === sample.uuid && trusted(row.uid, row.mode, 0o100000) &&
      typeof row.device === 'string' && /^(?:0|[1-9]\d*):(?:0|[1-9]\d*)$/u.test(row.device)) &&
    new Set(udev.matches.map(row => row.device)).size === sample.mappings &&
    udev.matches.some(row => row.device === mount.device)
}

function ntfsWalk(live, sample, canonical) {
  const { walk, final } = live
  if (live.driveType !== 3 || live.fs !== 'NTFS' || !Array.isArray(walk) || !walk.length || !object(final)) return false
  const parts = []
  const handles = new Set()
  for (const component of walk) {
    // Compact per-handle tuple, including the pinned drive root. Attribute
    // tag, delete-pending and directory bytes are separate observations.
    if (!Array.isArray(component) || component.length !== 9) return false
    const [fd, expected, actual, flags, attributes, tag, deleted, directory, fileId] = component
    if (!fdNumber(fd) || fd === 0 || handles.has(fd) || !hash(expected) || expected !== actual ||
      flags !== 0x2200000 || !uint32(attributes) || (attributes & 0x410) !== 0x10 ||
      tag !== 0 || deleted !== 0 || directory !== 1 || !bytes(fileId, 24) ||
      fileId.slice(0, 16) !== sample.fileId.slice(0, 16) || !/[1-9a-f]/u.test(fileId.slice(16))) return false
    handles.add(fd)
    parts.push(actual)
  }
  const last = walk.at(-1)
  return last[8] === sample.fileId && projectedPath(parts) === canonical && final.path === canonical &&
    final.guid === sample.guid && final.journalDrive === parts[0] &&
    [final.pathFd, final.idFd, final.guidFd, final.usnFd].every(fd => fd === last[0])
}

function currentDirectory(platform, facts) {
  const { live, sample, canonical } = facts
  if (!object(live)) return false
  if (platform === 'win32') return ntfsWalk(live, sample, canonical)
  const { held, fdPath } = live
  if (!fdNumber(held?.fd) || !fileType(held.mode, 0o040000) || !counter(held.ino) || !counter(held.dev) ||
    !sameDirectory(live.named, held) || live.from !== facts.original || live.resolved !== canonical ||
    fdPath?.fd !== held.fd || fdPath.path !== canonical) return false
  return platform === 'darwin' ? darwinMount(live, sample, canonical) :
    platform === 'linux' && linuxMount(live, sample)
}

function confirmationMeasurement(context, allow, deny, observedAt, used) {
  const { binding, interaction } = allow
  // The installed ConfirmRoots callback is distinct from migration,
  // supervisor and feature confirmations even within the same HostRun.
  if (allow.entry !== 'ConfirmRoots' || deny.entry !== allow.entry ||
    allow.program !== context.program || deny.program !== allow.program ||
    !hash(allow.installed) || allow.installed !== allow.invoked ||
    deny.installed !== allow.installed || deny.invoked !== null ||
    !hashes(binding, ['profile', 'store', 'target', 'planId', 'planDigest', 'nonce']) ||
    binding.operation !== 'add' || binding.profile !== context.profile || binding.generation !== context.generation ||
    binding.store !== allow.store || binding.target !== allow.target || binding.planId !== allow.planId ||
    binding.planDigest !== allow.presented || binding.planDigest !== allow.refetched ||
    !hashes(allow, ['actor', 'interaction']) || allow.input !== 'user' || allow.actor !== allow.confirmedBy ||
    interaction !== allow.issuedFor || binding.nonce === interaction ||
    !isDeepStrictEqual(allow.consumed, [binding]) || used.has(interaction) || used.has(binding.nonce) ||
    deny.planDigest !== binding.planDigest || deny.interaction !== null ||
    !['tool-approval', 'settings'].includes(deny.input) || !empty(deny.issued) || !empty(deny.commits)) return false

  const times = [allow.confirmedAt, allow.issuedAt, allow.consumedAt, binding.expiresAt]
  if (!times.every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value)) return false
  const [confirmed, issued, consumed, expires] = times.map(value => Date.parse(value))
  if (!(confirmed <= issued && issued <= consumed && consumed < expires && consumed <= observedAt)) return false
  used.add(interaction)
  used.add(binding.nonce)
  return true
}

function measured(cap, context, allow, deny, observedAt, used) {
  if (!object(allow) || !object(deny) || !hash(deny.before) || deny.before !== deny.after) return false
  if (operationDenials.has(cap) && [allow, deny].some(sample =>
    sample.hostRun !== context.hostRun || sample.mode !== context.mode)) return false
  switch (cap) {
    case 'identity.root':
      return rootMeasurement(context.platform, allow, deny)
    case 'host.confirm':
      return confirmationMeasurement(context, allow, deny, observedAt, used)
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

function markedFixture(value) {
  return value !== null && typeof value === 'object' &&
    (value.fixture === true || Object.values(value).some(markedFixture))
}

function readObservation(events, check, row, record) {
  const matching = events.filter(event => event.checkId === check.id)
  const event = matching[0]
  if (matching.length !== 1 || event.observer !== row.observer || !Number.isFinite(Date.parse(event.time)) ||
    event.result !== 'pass' || event.expect !== check.expected || event.actual !== check.actual ||
    typeof event.output !== 'string' || Buffer.byteLength(event.output) > 4096) fail('missing or mismatched independent observation')
  const observedAt = Date.parse(event.time)
  const output = JSON.parse(event.output)
  if (markedFixture(event) || markedFixture(output)) fail('fixture cannot supply independent observations')
  if (observedAt > Date.parse(record.time)) fail('observation after sealing')
  if (!isDeepStrictEqual(output.context, row.context)) fail('independent observations span different contexts')
  return { facts: output.facts, observedAt }
}

function verifyManagedRun(row, record, file, authority, mandatory, used) {
  verifyCertificationRecord(record)
  if (row.fixture === true || record.status !== 'PASS' || record.sourceMapping !== 'verified' ||
    row.recordDigest !== record.digest || row.archiveSha256 !== record.archive.sha256 ||
    ![row.observer, row.executor].every(actor) ||
    new Set([row.observer, row.executor, authority, row.context?.hostRun].map(value => value?.toLowerCase())).size !== 4 ||
    !object(row.denials) || !Object.keys(row.denials).length) fail('unbound or non-independent run')
  verifyContext(row.context, record)
  const events = eventsFor(file, record.archive)
  const caps = Object.keys(row.denials).sort()
  if (events.length !== caps.length * 2) fail('incomplete or ambiguous observations')
  if (caps.some(cap => operationDenials.has(cap))) {
    if (used.has(row.archiveSha256)) fail('reused operation archive')
    used.add(row.archiveSha256)
  }
  const available = []
  for (const cap of caps) {
    const checks = pairedCapabilityChecks(record, cap)
    const code = row.denials[cap]
    const operationCode = operationDenials.get(cap)
    if ((operationCode === undefined ? !mandatory.includes(cap) : operationCode !== code) ||
      checks?.allow.length !== 1 || checks.deny.length !== 1 || checks.deny[0].denialCode !== code ||
      checks.allow[0].actual === code) fail('missing positive or fixed-denial check for ' + cap)
    const allow = readObservation(events, checks.allow[0], row, record)
    const deny = readObservation(events, checks.deny[0], row, record)
    if (!measured(cap, row.context, allow.facts, deny.facts, allow.observedAt, used)) {
      fail('unsubstantiated observation for ' + cap)
    }
    if (cap === 'identity.root') {
      const observations = [allow.facts, deny.facts]
      // Older observations contain no current handle-to-path linkage.
      // Retain only their portable pair. A contradictory claim still fails.
      if (observations.every(facts => !Object.hasOwn(facts, 'live'))) continue
      if (!observations.every(facts => currentDirectory(row.context.platform, facts))) {
        fail('inconsistent directory observation')
      }
    }
    // A single ConfirmRoots add does not establish all confirmation entries.
    if (cap !== 'host.confirm') available.push(cap)
  }
  return Object.freeze(available)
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
  if (pin?.fixture === true || !actor(pin?.authority) || !hashes(pin, ['authorizationSha256', 'indexSha256']) ||
    pin.authorizationSha256 === pin.indexSha256) fail('no independent authorization')
  const bytes = source.readManagedEvidence()
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_INDEX || digest(bytes) !== pin.indexSha256) fail('approved index mismatch')
  const index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (index?.schema !== 1 || index.fixture === true || index.authority !== pin.authority || index.authorizationSha256 !== pin.authorizationSha256 ||
    index.testedCommit !== identity.testedCommit || index.testedTree !== identity.testedTree ||
    !Array.isArray(index.runs) || !index.runs.length) fail('wrong approval or candidate')
  const byId = new Map(records.map(record => [record.runId, record]))
  if (byId.size !== records.length) fail('duplicate record identity')
  const rows = new Map()
  const used = new Set()
  for (const row of index.runs) {
    const record = byId.get(row?.runId)
    if (!record || rows.has(row.runId) || record.testedCommit !== identity.testedCommit ||
      record.testedTree !== identity.testedTree) fail('unknown, stale or duplicate observation')
    if ([record.digest, record.archive?.sha256, record.artifact?.tarballSha256, record.artifact?.coreDigest,
      record.artifact?.packageDigest, record.build?.flagsDigest].includes(pin.authorizationSha256)) {
      fail('an observation or artifact digest cannot authorize its own use')
    }
    const caps = verifyManagedRun(row, record, archiveFile(record), pin.authority, mandatory, used)
    rows.set(row.runId, { record: structuredClone(record), caps })
  }
  if (!isDeepStrictEqual(source.inspectManagedEvidence(), pin)) fail('approval changed during verification')
  const proof = Object.freeze({ indexSha256: pin.indexSha256 })
  verified.set(proof, rows)
  return proof
}
