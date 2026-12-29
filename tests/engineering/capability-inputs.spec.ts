import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { createCertificationRecord } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  canonicalJson,
  defaultDefinitions,
  digestReport,
  gateConsistency,
  gateEvidence,
  gateRegression,
  isId,
  loadReleaseTargets,
  matchesSealedVersions,
  stableId,
} from '../../scripts/lib/capability-catalog.mjs'
import {
  REPO_ROOT,
  SURFACES_FILE,
  deriveCapabilityInputs,
  loadCapabilityInputs,
  managedObservations,
  readCapabilitySurfaces,
  validateCapabilitySurfaces,
} from '../../scripts/lib/capability-inputs.mjs'
import { certificationFlagsDigest, normalizeDualManifest, recordArtifactMatchesManifest } from '../../scripts/lib/certification.mjs'
import { dualFixture } from '../support/certification-artifact.ts'
import { checkFormalCertification } from '../../scripts/check-formal-certification.mjs'

const COMMIT = '1'.repeat(40)
const TREE = '2'.repeat(40)
const HASH = (char: string) => char.repeat(64)
const RUN_ID = '00000000-0000-4000-8000-000000000001'
const SCOPED = '@dsh-electron/dsh-plugin-multi-root-workspace'
const ALIAS = 'dsh-plugin-multi-root-workspace'
const VERSION = '0.1.26'
const TARGETS = loadReleaseTargets()
const IDENTITY = { testedCommit: COMMIT, testedTree: TREE, dirty: false }
const SUPPORT_VERSIONS = ['0.2.2-rc.5', '0.2.3-alpha.4']
const MANIFEST = normalizeDualManifest('.', dualFixture(COMMIT, TREE, [
  { name: SCOPED, version: VERSION, sha256: HASH('a'), bytes: 4096, tarball: 'scoped.tgz' },
  { name: ALIAS, version: VERSION, sha256: HASH('d'), bytes: 4096, tarball: 'alias.tgz' },
], { lockfileSha256: HASH('e'), alias: HASH('8') }))
const FLAGS = certificationFlagsDigest(MANIFEST, { node: '24.22.3', abi: '137', platform: 'darwin', arch: 'arm64' })
const CASES = [
  { id: 'ACC-CORE-001', capabilities: ['identity.origin'] },
  { id: 'ACC-CORE-002', capabilities: ['identity.origin', 'composition.guard'] },
  { id: 'ACC-CORE-003', capabilities: ['grant.deny.full'] },
  { id: 'ACC-HOST-001', capabilities: [] },
  { id: 'ACC-HOST-010', capabilities: ['host.confirm', 'identity.origin'] },
]

function baseInput(overrides: Record<string, unknown> = {}) {
  const runId = typeof overrides.runId === 'string' ? overrides.runId : RUN_ID
  return {
    schema: 1,
    runId,
    targetId: 'CT-web-darwin-rc5',
    caseId: 'ACC-CORE-001',
    status: 'PASS',
    specCommit: COMMIT,
    testedCommit: COMMIT,
    testedTree: TREE,
    artifact: {
      name: SCOPED,
      version: VERSION,
      tarballSha256: HASH('a'),
      bytes: 4096,
      sourceCommit: COMMIT,
      sourceTree: TREE,
      coreDigest: HASH('b'),
      packageDigest: HASH('c'),
    },
    environment: {
      platform: 'darwin',
      arch: 'arm64',
      osBuild: '24.6.0',
      node: '24.22.3',
      abi: '137',
      host: 'web',
      mode: 'native',
      dshVersion: '0.2.2-rc.5',
      hostArtifact: 'dsh',
      backend: 'seatbelt',
    },
    build: {
      lockfileSha256: HASH('e'),
      compiler: 'typescript@6.0.3',
      flagsDigest: FLAGS,
      libDigest: HASH('0'),
      inputDigest: HASH('1'),
    },
    checks: [
      {
        id: 'allow-write',
        capabilities: ['identity.origin'],
        kind: 'allow',
        assertion: 'writes inside the granted root succeed',
        expected: 'allowed',
        actual: 'allowed',
        result: 'pass',
      },
      {
        id: 'deny-outside',
        capabilities: ['identity.origin'],
        kind: 'deny',
        assertion: 'writes outside every root fail with the fixed code',
        expected: 'sandbox-denied',
        actual: 'sandbox-denied',
        result: 'pass',
        denialCode: 'sandbox-denied',
        zeroSideEffect: true,
      },
    ],
    observation: 'synthetic sealed record for capability input mapping tests',
    archive: {
      path: `.engineering/certification/runs/${runId}.jsonl`,
      sha256: HASH('9'),
      bytes: 64,
    },
    time: '2026-12-21T00:00:00.000Z',
    sourceMapping: 'verified',
    ...overrides,
  }
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return createCertificationRecord(baseInput(overrides) as never)
}

function derive(records: unknown[], extra: Record<string, unknown> = {}) {
  return deriveCapabilityInputs({
    records,
    identity: IDENTITY,
    manifest: MANIFEST,
    targets: TARGETS,
    supportVersions: SUPPORT_VERSIONS,
    cases: CASES,
    ...extra,
  })
}

const backendCheck = { id: 'tui-dsh-backend', kind: 'artifact', assertion: 'declared DSH CLI',
  expected: 'backend version', actual: '0.2.2-rc.5', result: 'pass' }

function tuiRecord(backend = [backendCheck]) {
  const runId = '00000000-0000-4000-8000-000000000003'
  return createCertificationRecord(baseInput({
    runId,
    targetId: 'CT-tui-darwin-0202',
    checks: [...baseInput().checks, ...backend],
    caseId: 'ACC-CORE-001',
    artifact: {
      name: ALIAS,
      version: VERSION,
      tarballSha256: HASH('d'),
      bytes: 4096,
      sourceCommit: COMMIT,
      sourceTree: TREE,
      coreDigest: HASH('b'),
      packageDigest: HASH('8'),
    },
    environment: {
      platform: 'darwin',
      arch: 'arm64',
      osBuild: '24.6.0',
      node: '24.22.3',
      abi: '137',
      host: 'tui',
      mode: 'native',
      dshVersion: '0.20.2',
      hostArtifact: 'tui-npm',
      backend: 'seatbelt',
      tui: {
        name: '@deepseek-harness-tui/dsh-tui',
        version: '0.20.2',
        tarballSha256: HASH('8'),
        integrity: 'sha512-exact',
        sourcePin: 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0',
        source: 'SOURCE_MAPPING_UNVERIFIED',
      },
    },
    archive: {
      path: `.engineering/certification/runs/${runId}.jsonl`,
      sha256: HASH('9'),
      bytes: 64,
    },
    sourceMapping: 'SOURCE_MAPPING_UNVERIFIED',
  }) as never)
}


// In-memory verifier fixtures only. No deployment writer, authority or installed
// approval is created by these tests.
function pairedChecks(cap: string, code = 'sandbox-denied') {
  const id = cap.replaceAll('.', '-')
  return [
    { id: id + '-allow', kind: 'allow', assertion: 'positive ' + cap, expected: 'allowed', actual: 'allowed',
      result: 'pass', capabilities: [cap] },
    { id: id + '-deny', kind: 'deny', assertion: 'negative ' + cap, expected: code, actual: code,
      result: 'pass', capabilities: [cap], denialCode: code, zeroSideEffect: true },
  ]
}

const operationCodes: Record<string, string> = {
  'identity.root': 'identity-unverified',
  'host.confirm': 'confirmation-required',
}

// Input to a read-only verifier. The approval is a test double, never an
// installed issuer. Values mirror the three current PhysicalIdentity adapters.
function rootSamples(platform: string, id: (name: string) => string, issue: string): [object, object] {
  const sha = (value: string) => createHash('sha256').update(value).digest('hex')
  const uuid = '01234567-89ab-4cde-a000-000000000001'
  const handle = '08000000010000007856341201000000'
  const guid = 'Volume{' + uuid + '}'
  const fileId = '010203040506070811121314151617180000000000000000'
  const journal = '0102030405060708'
  const raw = platform === 'darwin'
    ? { uuid, fileId: '42', formatValid: 0x24000, formatCapabilities: 0x24000 }
    : platform === 'linux'
      ? { uuid, namespace: id('mnt'), currentNamespace: id('mnt'), mappings: 1, handle, reopened: handle }
      : { guid, fileId, journal, journalAfter: journal, version: 2, fileRef: fileId.slice(16, 32),
        usn: '14', lowest: '0', next: '16', reparse: false }
  const proof = platform === 'darwin'
    ? { proofKind: 'darwin.volume-uuid.fileid.path-from-id', format: 'darwin-attrlist-v1',
      method: 'fgetattrlist-dir-fd+getattrlist-path+fstatfs', volume: sha('mrw-physical-v1|volume|darwin|' + uuid),
      object: sha('mrw-physical-v1|object|darwin|42'),
      reuse: sha('mrw-physical-v1|reuse|darwin.volume-uuid.fileid.path-from-id|darwin-attrlist-v1|' +
        'fgetattrlist-dir-fd+getattrlist-path+fstatfs|1|' + uuid + '|42|path-from-id=true|object-id-64=true') }
    : platform === 'linux'
      ? { proofKind: 'ext4-export', format: 'file_handle', method: 'name_to_handle_at',
        volume: sha('ext4:' + uuid), object: sha(handle), reuse: sha(uuid + ':' + handle) }
      : { proofKind: 'ntfs-usn', format: 'FileIdInfo+USN_RECORD_V2', method: 'DeviceIoControl',
        volume: sha(guid + fileId.slice(0, 16)), object: sha(fileId), reuse: sha(journal + ':14') }
  const weak = platform === 'darwin' ? { formatCapabilities: 0 } :
    platform === 'linux' ? { mappings: 2 } : { journalAfter: '1111111111111111' }
  const changed = platform === 'darwin' ? { fileId: '43' } :
    platform === 'linux' ? { currentNamespace: id('other-mnt') } : { reparse: true }
  // Observer supplies de-identified exact components. Their ordered array
  // binds both mount attribution and the pinned directory without raw paths.
  const parts = platform === 'win32' ? ['drive', 'parent', 'leaf'].map(id) : ['volume', 'leaf'].map(id)
  const canonical = issue === 'legacy' ? id('canonical') : sha(JSON.stringify(parts))
  const original = platform === 'win32' && issue !== 'noncanonical' ? canonical : id('spelling')
  function live(deny: boolean) {
    if (issue === 'legacy' || (issue === 'partial' && deny)) return {}
    if (platform === 'win32') {
      const walk = parts.map((name, index) => {
        const middle = index === 1
        const item = index === parts.length - 1 ? fileId : fileId.slice(0, 16) + String(index + 1).padStart(32, '0')
        return [index + 10, name, issue === 'case' && middle ? id('Parent') : name, issue === 'follow' && middle ? 0 : 0x2200000,
          issue === 'reparse-bit' && middle ? 0x410 : 0x10, issue === 'tag' && middle ? 4 : 0,
          issue === 'delete-pending' && middle ? 1 : 0, issue === 'not-directory' && middle ? 0 : 1,
          issue === 'volume-split' && middle ? 'a'.repeat(48) : item]
      })
      if (issue === 'omitted-parent') walk.splice(1, 1)
      return { live: { driveType: 3, fs: issue === 'not-ntfs' ? 'exFAT' : 'NTFS', walk,
        final: { path: canonical, idFd: 12, pathFd: issue === 'wrong-handle' ? 11 : 12, guidFd: 12, usnFd: 12,
          guid: issue === 'wrong-guid' ? 'other' : guid, journalDrive: parts[0] } } }
    }
    const fd = deny ? 8 : 7
    const dev = platform === 'linux' ? '2049' : issue === 'remount' && !deny ? '21' : '19'
    const stat = { dev, ino: '42', mode: 0o40700 }
    const shared = {
      from: issue === 'spelling-mismatch' ? id('other') : original, resolved: canonical,
      named: { ...stat, ino: issue === 'wrong-inode' ? '43' : '42' },
      held: { ...stat, fd, mode: issue === 'not-directory' ? 0o100600 : stat.mode },
      fdPath: { fd, path: issue === 'changed-path' ? id('other') : canonical },
    }
    if (platform === 'darwin') {
      const point = issue.startsWith('firmlink') ? [id('data')] : [id('volume')]
      const mapped = issue.startsWith('firmlink') ?
        { ...stat, dev: issue === 'firmlink-mismatch' ? '18' : dev, path: sha(JSON.stringify([...point, ...parts])) } : undefined
      return { live: { ...shared, parts, fileIdFd: fd, volumeFd: fd, pathFileId: issue === 'fileid' ? '44' : '42',
        mount: { fd: issue === 'mount-fd' ? fd + 1 : fd, type: 'apfs', source: id('device'),
          point: issue === 'wrong-mount' ? [id('elsewhere')] : point, mapped } } }
    }
    const entry = { uuid, device: '8:1', uid: 0, mode: 0o100644 }
    const dir = [0, 0o40755]
    return { live: { ...shared, processNamespace: issue === 'namespace' ? id('other') : id('mnt'),
      mounts: [17, issue === 'mount-drift' ? 18 : 17], fdMount: { fd, id: issue === 'mount-fd' ? 18 : 17 },
      mount: { id: 17, type: issue === 'overlay' ? 'overlay' : 'ext4', device: '8:1' },
      udev: { dirs: [dir, dir, dir],
        matches: [{ ...entry, uid: issue === 'untrusted' ? 99 : 0 },
          ...(deny && issue !== 'missing-duplicate' ? [{ ...entry, device: '8:2' }] : [])] },
      block: { uuid, mode: 0o60660, rdev: issue === 'block' ? '2050' : dev } } }
  }
  const recorded = { platform, ...proof, version: '1', canonical }
  const sample = { original, from: original, canonical, directory: canonical, recorded }
  return [
    { ...sample, ...live(false), from: issue === 'alias' ? id('alias') : original,
      canonical: issue === 'renamed' ? id('other') : canonical,
      recorded: { ...recorded, ...(issue === 'old-proof' && { method: 'dev-ino' }),
        ...(issue === 'weak-reuse' && { reuse: proof.object }), ...(issue === 'wrong-volume' && { volume: id('other') }) },
      sample: { ...raw, ...(issue === 'weak' && weak), ...(issue === 'changed' && changed) } },
    { ...sample, ...live(true), sample: { ...raw, ...(issue !== 'provable' && weak) },
      published: issue === 'published' ? [id('grant')] : [] },
  ]
}

function confirmationSamples(id: (name: string) => string, issue: string): [object, object] {
  const entry = { entry: issue === 'wrong-entry' ? 'ConfirmRestart' : 'ConfirmRoots',
    program: id(issue === 'wrong-program' ? 'other-program' : 'program'), installed: id('confirm-roots') }
  const binding = { profile: id('profile'), store: id('store'), generation: '7',
    operation: issue === 'other-operation' ? 'migrate' : 'add',
    target: id('target'), planId: id('plan'), planDigest: id('digest'), nonce: id('nonce'),
    expiresAt: '2026-12-21T00:00:10.000Z' }
  return [
    { ...entry, invoked: id(issue === 'unbound' ? 'other' : 'confirm-roots'),
      binding, store: id('store'), planId: id('plan'), target: id(issue === 'retargeted' ? 'other' : 'target'),
      actor: id('actor'), confirmedBy: id(issue === 'actor' ? 'other' : 'actor'),
      input: issue === 'automatic' ? 'settings' : 'user',
      presented: id(issue === 'undisplayed' ? 'other' : 'digest'), refetched: id(issue === 'drifted' ? 'other' : 'digest'),
      interaction: id('interaction'), issuedFor: id(issue === 'interaction' ? 'other' : 'interaction'),
      confirmedAt: '2026-12-20T23:59:54.000Z', issuedAt: '2026-12-20T23:59:55.000Z',
      consumedAt: issue === 'expired' ? binding.expiresAt : '2026-12-20T23:59:56.000Z',
      consumed: [{ ...binding, ...(issue === 'scope' && { target: id('other') }) },
        ...(issue === 'replay' ? [binding] : [])] },
    { ...entry, invoked: issue === 'bypassed' ? entry.installed : null,
      planDigest: binding.planDigest, interaction: null, input: 'tool-approval',
      issued: issue === 'credential' ? [id('nonce')] : [], commits: [] },
  ]
}

function managedFixture(mode: string, caps: string[], issue = '', platform = 'darwin') {
  const sha = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
  const id = (value: string) => sha('fixture-' + value)
  const { environment, artifact, build } = baseInput()
  const caseId = caps.some(cap => operationCodes[cap]) ? 'ACC-HOST-010' : 'ACC-CORE-001'
  const target = TARGETS.find(row => row.id === 'CT-web-' + platform + '-rc5')
  const targetId = target.id
  environment.platform = platform
  environment.backend = target.backends[0]
  build.flagsDigest = certificationFlagsDigest(MANIFEST, environment)
  const context = {
    profile: id('profile'), hostRun: id('host-run'), program: id('program'), install: id('install'),
    overlayDigest: id('overlay'), exclusion: id('exclusion'), binding: id('binding'), generation: '7',
    registration: '5', compositionEpoch: '1', capabilityEpoch: '3', host: environment.host, platform: environment.platform, mode, targetId, caseId,
    tarball: artifact.tarballSha256, core: artifact.coreDigest, provider: artifact.packageDigest, runtime: build.flagsDigest,
    osBuild: environment.osBuild, backend: environment.backend, adapter: build.inputDigest,
    fs: id('fs'), sandbox: id('sandbox'), guard: id('guard'), authorityOwner: id('owner'), peer: id('peer'),
    ...(platform === 'win32' ? { system: id('system') } : {}),
  }
  const owner = id('owner')
  const media = (kind: string) => ({
    owner, object: id(kind), opened: id(kind), descriptor: id(kind + '-acl'),
    links: 1, effective: issue === 'acl' && kind === 'wal' ? [owner, id('foreign')] : [owner],
    ...(platform === 'win32' && issue !== 'mode' ? {
      protected: kind === 'directory', inheritedFrom: id('directory'), reparse: issue === 'reparse',
    } : { mode: kind === 'directory' ? '0700' : '0600' }),
  })
  const measurements: Record<string, [object, object]> = {
    'identity.origin': [
      { session: id('session'), boundSession: id('session'), headerPrimary: id('cwd'), scopeKey: id('cwd') },
      { session: id('foreign'), boundSession: id('session') },
    ],
    'composition.guard': [
      { mode, fs: id('fs'), sandbox: id('sandbox'), guard: id('guard'), liveFs: id('fs'), liveSandbox: id('sandbox') },
      { guard: id('guard'), fs: id('foreign'), sandbox: id('sandbox') },
    ],
    'authority.live': [
      { owner, peer: id('peer'), authenticatedPeer: id('peer'), generation: '7' },
      { owner, peer: id('foreign'), generation: '7' },
    ],
    'store.private': [
      { owner, directory: media('directory'), database: media('database'), wal: media('wal'), shm: media('shm') },
      { subject: id('foreign'), objects: ['directory', 'database', 'wal', 'shm'].map(id) },
    ],
    'admission.ordered': [
      { domain: id('scope'), request: id('request'), registration: '5', sequence: '17', admittedAt: '17' },
      { domain: id('scope'), request: id('request'), changedAt: '18', sequence: '19' },
    ],
    'dispatch.bound': [
      { entry: id('entry'), parent: id('parent'), child: id('child'), childParent: id('parent'), dispatchedBy: id('entry') },
      { entry: id('entry'), child: id('child'), childParent: id('foreign') },
    ],
  }
  measurements['identity.root'] = rootSamples(platform, id, issue)
  measurements['host.confirm'] = confirmationSamples(id, issue)
  measurements['fs.path'] = measurements['identity.root']
  const denial = (cap: string) => issue === 'wrong-code' ? 'sandbox-denied' : operationCodes[cap] ?? 'sandbox-denied'
  const checks = caps.flatMap(cap => pairedChecks(cap, denial(cap)))
  const observer = 'unit-observer'
  const events = checks.map(check => {
    const cap = check.capabilities[0]!
    const observed = issue === 'mandatory' ? 'identity.origin' : issue === 'exchanged' ?
      (cap === 'identity.root' ? 'host.confirm' : 'identity.root') : cap
    const [positive, negative] = measurements[observed]!
    const facts = check.kind === 'allow' ? (issue === cap ? {} : positive) :
      { ...negative, before: id('marker'), after: id(issue === 'effect' ? 'changed' : 'marker') }
    const measured = operationCodes[cap] ? {
      hostRun: id(issue === 'host-run' ? 'other-run' : 'host-run'), mode: issue === 'mode-switch' ? 'enhanced' : mode,
      ...(issue === 'facts-fixture' && { fixture: true }), ...(issue === 'generic' ? {} : facts),
    } : facts
    return {
      ...(issue === 'event-fixture' && { fixture: true }),
      observer, checkId: check.id, kind: 'managed-observation',
      time: issue === 'future' ? '2026-12-21T00:00:01.000Z' : '2026-12-21T00:00:00.000Z',
      expect: check.expected, actual: check.actual, result: 'pass',
      output: JSON.stringify({ ...(issue === 'output-fixture' && { fixture: true }),
        context: issue === 'epoch' && check.kind === 'deny' ? { ...context, compositionEpoch: '2' } : context,
        facts: measured }),
    }
  })
  if (caps.includes('identity.root')) {
    for (const event of events) assert.ok(Buffer.byteLength(event.output) <= 4096,
      platform + ' ' + issue + ' ' + event.checkId + ' ' + Buffer.byteLength(event.output))
  }
  if (issue === 'missing-event') events.pop()
  if (issue === 'duplicate-event') events.push(events[0]!)
  const body = events.map(event => JSON.stringify(event)).join('\n') + '\n'
  const record = makeRecord({
    targetId, caseId, build, environment: { ...environment, mode }, checks,
    archive: { ...baseInput().archive, bytes: Buffer.byteLength(body), sha256: sha(body) },
  })
  const authority = issue === 'self' ? observer : 'unit-administration'
  const authorizationSha256 = issue === 'reused' ? record.archive.sha256 : id('authorization')
  const row = {
    runId: record.runId, recordDigest: issue === 'record' ? id('wrong') : record.digest,
    archiveSha256: record.archive.sha256, observer, executor: issue === 'executor' ? observer : 'unit-executor',
    context: issue === 'package' ? { ...context, provider: HASH('7') } : context,
    denials: Object.fromEntries(caps.map(cap => [cap, issue === 'code' ? 'wrong' : denial(cap)])),
  }
  const records = [record]
  const runs = issue === 'duplicate-run' ? [row, row] : [row]
  const replayBody = issue === 'nonce-again' ? body.replaceAll('2026-12-21T00:00:00.000Z', '2026-12-20T23:59:59.000Z') : body
  if (issue === 'archive-again' || issue === 'nonce-again') {
    const runId = '00000000-0000-4000-8000-000000000002'
    const second = makeRecord({ runId, targetId, caseId, build, environment: { ...environment, mode }, checks,
      archive: { ...baseInput({ runId }).archive, bytes: Buffer.byteLength(replayBody), sha256: sha(replayBody) } })
    records.push(second)
    runs.push({ ...row, runId, recordDigest: second.digest, archiveSha256: second.archive.sha256 })
  }
  const index = Buffer.from(JSON.stringify({ ...IDENTITY, schema: 1, authority, authorizationSha256, runs }))
  let reads = 0
  const source = {
    inspectManagedEvidence() {
      reads++
      return { authority, authorizationSha256,
        indexSha256: issue === 'pin' || (issue === 'drift' && reads > 1) ? id('wrong') : sha(index) }
    },
    readManagedEvidence: () => index,
  }
  const directory = mkdtempSync(join(tmpdir(), 'managed-proof-'))
  try {
    const archive = join(directory, 'test.jsonl')
    writeFileSync(archive, issue === 'archive' ? body + '\n' : body)
    const replay = join(directory, 'replay.jsonl')
    if (records.length === 2) writeFileSync(replay, replayBody)
    return loadCapabilityInputs(REPO_ROOT, {
      records, identity: IDENTITY, manifest: MANIFEST, targets: TARGETS, cases: CASES,
      profile: 'dsh-0.2.2-rc.5', supportVersions: SUPPORT_VERSIONS,
      managedSource: issue === 'unattached' ? undefined : issue === 'serialized' ? JSON.parse(index.toString()) : source,
      archiveFile: (sealed: { runId: string }) => sealed.runId === record.runId ? archive : replay,
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('capability inputs: sealed-record derivation', () => {
  it('produces zero contexts/evidence and all missing targets when no sealed records exist', () => {
    const empty = derive([])
    assert.equal(empty.contexts.length, 0)
    assert.equal(empty.evidence.length, 0)
    assert.deepEqual(empty.expectedReports, {})
    assert.equal(empty.missingTargets.length, TARGETS.length)
    assert.equal(empty.missingTargets.length, 19)
    assert.equal(empty.links.length, 0)
    assert.deepEqual(empty.errors, [])

    const zeroCatalog = buildCatalog({ contexts: empty.contexts, evidence: empty.evidence })
    assert.equal(zeroCatalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
  })

  it('maps one sealed PASS record to an exact context and linked evidence digest', () => {
    const result = managedFixture('native', ['identity.origin'])
    const record = result.records[0]
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    const context = result.contexts[0]
    assert.ok(isId(context.id))
    assert.equal(context.mode, 'native')
    assert.equal(context.host, 'web')
    assert.equal(context.dsh, '0.2.2-rc.5')
    assert.equal(context.hostVersion, '0.2.2-rc.5')
    assert.equal(context.os, 'darwin')
    assert.equal(context.osBuild, '24.6.0')
    assert.equal(context.arch, 'arm64')
    assert.equal(context.node, '24.22.3')
    assert.equal(context.abi, '137')
    assert.equal(context.packageName, SCOPED)
    assert.equal(context.version, VERSION)
    assert.equal(context.tarball, HASH('a'))
    assert.equal(context.core, HASH('b'))
    assert.equal(context.adapter, HASH('1'))
    assert.equal(context.provider, HASH('c'))
    assert.equal(context.runtime, FLAGS)
    assert.equal(context.source, 'verified')
    assert.equal(context.id, stableId(`context|${canonicalJson({
      targetId: record.targetId,
      mode: record.environment.mode,
      host: record.environment.host,
      dsh: record.environment.dshVersion,
      hostVersion: record.environment.dshVersion,
      os: record.environment.platform,
      osBuild: record.environment.osBuild,
      arch: record.environment.arch,
      node: record.environment.node,
      abi: record.environment.abi,
      packageName: record.artifact.name,
      version: record.artifact.version,
      tarball: record.artifact.tarballSha256,
      core: record.artifact.coreDigest,
      adapter: record.build.inputDigest,
      provider: record.artifact.packageDigest,
      runtime: record.build.flagsDigest,
      source: record.sourceMapping,
    })}`))

    assert.equal(result.evidence.length, 1)
    const evidence = result.evidence[0]
    assert.deepEqual(evidence.caps, ['identity.origin'])
    assert.deepEqual(evidence.contexts, [context.id])
    assert.equal(evidence.revision, COMMIT)
    assert.equal(evidence.result, 'pass')
    assert.equal(evidence.scope, 'native')
    assert.equal(evidence.cases.length, 1)
    assert.equal(evidence.negative.length, 1)
    const report = result.expectedReports[evidence.id]
    assert.ok(report !== undefined)
    assert.equal(digestReport(report), evidence.report)
    assert.equal(report.testedCommit, COMMIT)
    assert.equal(report.specContext, 'stage-6')
    assert.equal(report.result, 'pass')
    assert.deepEqual(report.caps, ['identity.origin'])
    assert.equal(report.certification.runId, record.runId)
    assert.equal(report.certification.recordDigest, record.digest)
    assert.equal(report.certification.archiveSha256, record.archive.sha256)
    assert.equal(report.certification.targetId, record.targetId)
    assert.equal(result.links.length, 1)
    assert.equal(result.links[0].evidenceId, evidence.id)
    assert.equal(result.links[0].contextId, context.id)
    assert.deepEqual(result.records.map(item => item.runId), [record.runId])

    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    const rule = catalog.rules.find(item => item.cap === 'identity.origin')
    assert.ok(rule !== undefined)
    assert.equal(rule.verdict.status, 'SUPPORTED')
    assert.deepEqual(rule.verdict.evidence, [evidence.id])
    const partial = buildCatalog({ contexts: result.contexts, evidence: result.evidence, certifiedEvidenceIds: new Set() })
    assert.deepEqual(partial.evidence, result.evidence)
    assert.deepEqual(partial.contexts, result.contexts)
    const withheld = partial.rules.find(item => item.cap === 'identity.origin')
    assert.equal(withheld.verdict.status, 'UNVERIFIED')
    assert.match(withheld.verdict.gap, /target certification incomplete/u)
    const certified = buildCatalog({ contexts: result.contexts, evidence: result.evidence, certifiedEvidenceIds: new Set([evidence.id]) })
    assert.deepEqual(certified.rules, catalog.rules)
    const evidenceGate = gateEvidence(catalog, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      managedProof: result.managedProof,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(evidenceGate.ok, true, JSON.stringify(evidenceGate.issues))
  })


  it('keeps real-mode labels and tagged Host states distinct from managed product proof', () => {
    const state = { ...pairedChecks('identity.origin')[0], id: 'capability-identity-origin', kind: 'state' }
    const plain = pairedChecks('identity.origin').map(check => {
      const { capabilities: _tags, ...rest } = check
      return { ...rest, id: 'unrelated-' + rest.id }
    })
    for (const checks of [plain, [...plain, state], [...plain, state, pairedChecks('identity.origin')[0]],
      [...plain, pairedChecks('identity.origin')[0], pairedChecks('composition.guard')[1]]]) {
      const result = derive([makeRecord({ checks })])
      assert.equal(result.contexts.length, 1)
      assert.equal(result.records.length, 1)
      assert.equal(result.evidence.length, 0)
    }
    for (const mode of ['native', 'enhanced']) {
      const inputs = managedFixture(mode, [...MANDATORY_CAPABILITIES], 'unattached')
      assert.equal(inputs.evidence[0].scope, 'portable')
      const catalog = buildCatalog(inputs)
      assert.equal(catalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
      const rule = catalog.rules.find(rule => rule.cap === 'identity.origin')
      rule.verdict = { status: 'SUPPORTED', evidence: [inputs.evidence[0].id] }
      const options = { expectedReports: inputs.expectedReports, certificationRecords: inputs.records,
        requireCertificationLinks: true, targets: TARGETS }
      assert.match(JSON.stringify(gateEvidence(catalog, options).issues), /portable observations/u)
      catalog.evidence[0].scope = 'native'
      assert.match(JSON.stringify(gateEvidence(catalog, options).issues), /no independent managed proof/u)
    }
  })

  it('rejects a conflicting normalized key for either package even with matching shadow flags', () => {
    const record = makeRecord()
    const shadow = { ...MANIFEST, key: HASH('7') }
    const flagsDigest = certificationFlagsDigest({ key: shadow.key }, record.environment)
    assert.notEqual(flagsDigest, record.build.flagsDigest)
    assert.equal(certificationFlagsDigest(shadow, record.environment), record.build.flagsDigest)
    for (const entry of MANIFEST.artifacts) {
      const candidate = { ...record, artifact: { ...record.artifact, ...entry } }
      assert.equal(recordArtifactMatchesManifest(candidate, MANIFEST), true)
      assert.equal(recordArtifactMatchesManifest(candidate, shadow), false)
      assert.equal(recordArtifactMatchesManifest({ ...candidate, build: { ...record.build, flagsDigest } }, shadow), false)
    }
  })

  for (const source of ['allow', 'descriptive deny', 'second allow', 'first allow']) {
    it('rejects raw denial codes declared by ' + source + ' during derivation and link replay', () => {
      const [allow, deny] = pairedChecks('identity.origin')
      const code = 'session-denied'
      const extra = source === 'descriptive deny' ? [{
        ...deny, id: 'descriptive-denial', denialCode: code, expected: 'unknown session refused', actual: 'unknown session refused',
      }] : []
      const checksFor = (positive: typeof allow) => {
        const other = { ...allow, id: 'independent-allow' }
        if (source === 'first allow') return [positive, other, deny]
        if (source === 'second allow') return [other, positive, deny]
        return [positive, deny, ...extra]
      }
      const control = derive([makeRecord({ checks: checksFor(allow) })])
      const catalog = buildCatalog(control)
      const evidence = catalog.evidence[0]
      assert.equal(evidence.scope, 'portable')
      const options = { expectedReports: control.expectedReports, certificationRecords: control.records,
        requireCertificationLinks: true, targets: TARGETS }
      const valid = gateEvidence(catalog, options)
      assert.equal(valid.ok, true, JSON.stringify(valid.issues))

      const positive = { ...allow, expected: code, actual: code, ...(source === 'descriptive deny' ? {} : { denialCode: code }) }
      const record = makeRecord({ checks: checksFor(positive) })
      const result = derive([record])
      assert.deepEqual(result.errors, [])
      // Replay the previously accepted report shape independently of derivation.
      const original = control.expectedReports[evidence.id]
      const report = { ...original, checks: record.checks, sealedRecordDigest: record.digest,
        certification: { ...original.certification, recordDigest: record.digest } }
      evidence.report = digestReport(report)
      const replay = gateEvidence(catalog, { ...options, certificationRecords: [record], expectedReports: { [evidence.id]: report } })
      assert.deepEqual({ evidence: result.evidence.map(item => item.scope), accepted: replay.ok },
        { evidence: [], accepted: false })
      assert.match(JSON.stringify(replay.issues), /lack paired observations for identity.origin/u)
    })
  }

  it('keeps denial codes scoped to their declared capabilities', () => {
    const [allow, deny] = pairedChecks('identity.origin')
    const other = pairedChecks('composition.guard', 'session-denied')
    const mixed = derive([makeRecord({ checks: [{ ...allow, expected: 'session-denied', actual: 'session-denied' }, deny, ...other] })])
    const linked = gateEvidence(buildCatalog(mixed), { expectedReports: mixed.expectedReports,
      certificationRecords: mixed.records, requireCertificationLinks: true, targets: TARGETS })
    assert.equal(linked.ok, true, JSON.stringify(linked.issues))
    assert.deepEqual(mixed.evidence.map(item => item.caps), [['composition.guard', 'identity.origin']])
    const conflict = derive([makeRecord({ checks: [{ ...allow, denialCode: allow.actual }, deny, ...other] })])
    assert.deepEqual(conflict.evidence.map(item => item.caps), [['composition.guard']])
  })

  it('rejects a denial echoed as an allow and never joins checks across runs', () => {
    const [allow, deny] = pairedChecks('identity.origin')
    const echoed = { ...allow, expected: deny.actual, actual: deny.actual }
    const result = derive([makeRecord({ checks: [echoed, deny] })])
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.evidence, [])
    const runId = '00000000-0000-4000-8000-000000000002'
    const plain = pairedChecks('composition.guard').map(({ capabilities: _tags, ...check }) => check)
    const first = makeRecord({ checks: [...plain, allow] })
    const second = makeRecord({ checks: [...plain, deny], runId,
      archive: { path: `.engineering/certification/runs/${runId}.jsonl`, sha256: HASH('8'), bytes: 64 } })
    const split = derive([first, second])
    assert.deepEqual(split.errors, [])
    assert.equal(split.records.length, 2)
    assert.deepEqual(split.evidence, [])
    const ambiguous = derive([first, makeRecord()])
    assert.match(ambiguous.errors.join(' '), /duplicate certification run/u)
    assert.deepEqual(ambiguous.evidence, [])
  })

  it('checks six independent managed facts with matched positives and negatives in both modes', () => {
    for (const mode of ['native', 'enhanced']) {
      const inputs = managedFixture(mode, [...MANDATORY_CAPABILITIES])
      assert.deepEqual(inputs.errors, [])
      assert.equal(inputs.evidence[0].scope, 'native')
      const catalog = buildCatalog(inputs)
      assert.deepEqual(catalog.rules.filter(rule => rule.verdict.status === 'SUPPORTED').map(rule => rule.cap).sort(),
        [...MANDATORY_CAPABILITIES].sort())
      const options = { expectedReports: inputs.expectedReports, certificationRecords: inputs.records,
        requireCertificationLinks: true, targets: TARGETS, managedProof: inputs.managedProof }
      const gate = gateEvidence(catalog, options)
      assert.equal(gate.ok, true, JSON.stringify(gate.issues))
      const repeated = gateEvidence(catalog, { ...options, certificationRecords: [...inputs.records, ...inputs.records] })
      assert.match(JSON.stringify(repeated.issues), /duplicate certification run/u)
      assert.equal(gateEvidence(catalog, { ...options, managedProof: { ...inputs.managedProof } }).ok, false)
      const matrix = managedObservations(inputs, TARGETS)
      assert.equal(matrix.filter(row => row.status === 'OBSERVED').length, 1)
      assert.equal(matrix.some(row => row.mode !== mode && row.status !== 'NOT_RUN'), false)
    }
  })

  it('checks independently measured root and confirmation operations without changing mandatory coverage', () => {
    const operations = Object.keys(operationCodes)
    for (const mode of ['native', 'enhanced']) {
      for (const platform of ['darwin', 'linux', 'win32']) {
        const inputs = managedFixture(mode, operations, '', platform)
        assert.deepEqual(inputs.errors, [], mode + ' ' + platform + ' ' + JSON.stringify(inputs.errors))
        assert.ok(inputs.managedProof)
        assert.deepEqual(inputs.evidence.map(entry => entry.scope), ['native', 'portable'])
        assert.deepEqual(inputs.evidence[0].caps, ['identity.root'])
        assert.deepEqual(inputs.evidence[1].caps, ['host.confirm'])
        const matrix = managedObservations(inputs, TARGETS)
        assert.deepEqual(matrix.find(row => row.records === 1)?.missing, [...MANDATORY_CAPABILITIES])
        assert.ok(matrix.every(row => row.status !== 'OBSERVED'))
        const catalog = buildCatalog(inputs)
        const options = { expectedReports: inputs.expectedReports, certificationRecords: inputs.records,
          requireCertificationLinks: true, targets: TARGETS, managedProof: inputs.managedProof }
        assert.equal(gateEvidence(catalog, options).ok, true)
        assert.equal(gateEvidence(catalog, { ...options, managedProof: { ...inputs.managedProof } }).ok, false)
        const mixed = managedFixture(mode, [...MANDATORY_CAPABILITIES, ...operations], '', platform)
        assert.deepEqual(mixed.errors, [])
        assert.deepEqual(mixed.evidence[0].caps, [...MANDATORY_CAPABILITIES, 'identity.root'].sort())
        assert.deepEqual(mixed.evidence[1].caps, ['host.confirm'])
        assert.equal(managedObservations(mixed, TARGETS).filter(row => row.status === 'OBSERVED').length, 1)
        const confirmation = catalog.rules.find(rule => rule.cap === 'host.confirm')
        assert.equal(confirmation.verdict.status, 'UNVERIFIED')
        // A single add path cannot back a context-wide verdict, even if
        // an edited report claims to have managed scope.
        confirmation.verdict = { status: 'SUPPORTED', evidence: [inputs.evidence[1].id] }
        assert.match(JSON.stringify(gateEvidence(catalog, options).issues), /portable observations/u)
        catalog.evidence.find(item => item.id === inputs.evidence[1].id).scope = 'native'
        assert.match(JSON.stringify(gateEvidence(catalog, options).issues), /no independent managed proof for host.confirm/u)
      }
    }
  })

  it('binds root observations to the current path, directory handle and mount before promotion', () => {
    const posix = ['spelling-mismatch', 'wrong-inode', 'changed-path', 'not-directory', 'mount-fd']
    const failures = {
      darwin: [...posix, 'fileid', 'wrong-mount', 'firmlink-mismatch'],
      linux: [...posix, 'namespace', 'mount-drift', 'overlay', 'untrusted', 'block', 'missing-duplicate'],
      win32: ['case', 'follow', 'reparse-bit', 'tag', 'delete-pending', 'not-directory', 'volume-split',
        'omitted-parent', 'not-ntfs', 'wrong-handle', 'wrong-guid'],
    }
    for (const [platform, issues] of Object.entries(failures)) {
      const legacy = managedFixture('native', [...MANDATORY_CAPABILITIES, 'identity.root'], 'legacy', platform)
      assert.deepEqual(legacy.errors, [])
      assert.deepEqual(legacy.evidence[0].caps, [...MANDATORY_CAPABILITIES].sort())
      assert.equal(legacy.evidence[1].scope, 'portable')
      assert.equal(managedObservations(legacy, TARGETS).filter(row => row.status === 'OBSERVED').length, 1)
      assert.deepEqual(legacy.evidence[1].caps, ['identity.root'])
      assert.equal(buildCatalog(legacy).rules.find(rule => rule.cap === 'identity.root').verdict.status, 'UNVERIFIED')
      for (const issue of ['partial', ...issues]) {
        const inputs = managedFixture('native', ['identity.root'], issue, platform)
        assert.equal(inputs.managedProof, undefined, platform + ' ' + issue)
        assert.equal(inputs.evidence[0].scope, 'portable')
        assert.match(inputs.errors.join(' '), /inconsistent directory observation/u)
      }
    }
    for (const issue of ['firmlink', 'remount']) {
      const inputs = managedFixture('native', ['identity.root'], issue)
      assert.deepEqual(inputs.errors, [])
      assert.equal(inputs.evidence[0].scope, 'native')
    }
  })

  it('rejects weak, stale or redirected directory observations on each platform', () => {
    const noncanonical = managedFixture('native', ['identity.root'], 'noncanonical', 'win32')
    assert.equal(noncanonical.managedProof, undefined)
    assert.equal(noncanonical.evidence[0].scope, 'portable')
    for (const platform of ['darwin', 'linux', 'win32']) {
      for (const issue of ['alias', 'renamed', 'old-proof', 'weak-reuse', 'wrong-volume', 'weak', 'changed',
        'provable', 'published']) {
        const inputs = managedFixture('native', ['identity.root'], issue, platform)
        assert.equal(inputs.managedProof, undefined, platform + ' ' + issue)
        assert.equal(inputs.evidence[0].scope, 'portable')
      }
    }
  })

  it('rejects untrusted, unbound or replayed confirmation observations', () => {
    for (const issue of ['actor', 'retargeted', 'automatic', 'undisplayed', 'drifted', 'interaction', 'expired', 'scope', 'replay',
      'credential', 'wrong-entry', 'wrong-program', 'other-operation', 'unbound', 'bypassed', 'nonce-again']) {
      const inputs = managedFixture('enhanced', ['host.confirm'], issue)
      assert.equal(inputs.managedProof, undefined, issue)
      assert.equal(inputs.evidence[0].scope, 'portable')
    }
  })

  it('rejects fixture, mismatched, generic or substituted operation evidence', () => {
    for (const cap of Object.keys(operationCodes)) {
      for (const issue of ['unattached', 'event-fixture', 'output-fixture', 'facts-fixture', 'wrong-code', 'code',
        'epoch', 'future', 'host-run', 'mode-switch', 'effect', 'archive', 'archive-again', 'generic', 'mandatory', 'exchanged', cap]) {
        const inputs = managedFixture('native', [cap], issue)
        assert.equal(inputs.managedProof, undefined, cap + ' ' + issue)
        assert.equal(inputs.evidence[0].scope, 'portable')
        assert.ok(buildCatalog(inputs).rules.every(rule => rule.verdict.status !== 'SUPPORTED'), issue)
      }
    }
    const unknown = managedFixture('native', ['fs.path'])
    assert.equal(unknown.managedProof, undefined)
    assert.equal(unknown.evidence[0].scope, 'portable')
  })

  it('checks the effective private media owners and sidecars in the applicable platform dialect', () => {
    for (const platform of ['darwin', 'linux', 'win32']) {
      const caps = ['store.private']
      const inputs = managedFixture('native', caps, '', platform)
      assert.deepEqual(inputs.errors, [])
      assert.equal(inputs.evidence[0].scope, 'native')
      assert.equal(managedFixture('native', caps, 'acl', platform).managedProof, undefined)
    }
    for (const issue of ['mode', 'reparse']) {
      const inputs = managedFixture('native', ['store.private'], issue, 'win32')
      assert.equal(inputs.managedProof, undefined)
      assert.equal(inputs.evidence[0].scope, 'portable')
    }
  })

  it('refuses unauthenticated, stale, changed, cross-epoch, partial or contradictory managed inputs', () => {
    for (const issue of ['serialized', 'pin', 'reused', 'self', 'executor', 'record', 'package', 'drift', 'epoch', 'effect', 'archive',
      'code', 'missing-event', 'duplicate-event', 'duplicate-run', ...MANDATORY_CAPABILITIES]) {
      const inputs = managedFixture('native', [...MANDATORY_CAPABILITIES], issue)
      assert.ok(inputs.errors.some(message => message.includes('managed capability proof')), issue)
      assert.equal(inputs.managedProof, undefined)
      assert.equal(inputs.evidence[0].scope, 'portable')
      assert.ok(buildCatalog(inputs).rules.every(rule => rule.verdict.status !== 'SUPPORTED'), issue)
    }
  })

  it('merges multiple case records for the same exact environment into one context with separate evidence', () => {
    const first = makeRecord()
    const secondRunId = '00000000-0000-4000-8000-000000000002'
    const second = makeRecord({
      runId: secondRunId,
      caseId: 'ACC-CORE-002',
      checks: [...pairedChecks('identity.origin'), ...pairedChecks('composition.guard')],
      archive: {
        path: `.engineering/certification/runs/${secondRunId}.jsonl`,
        sha256: HASH('8'),
        bytes: 64,
      },
    })
    const result = derive([first, second])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    assert.equal(result.evidence.length, 2)
    assert.equal(result.links.length, 2)
    assert.ok(result.evidence.every(item => item.contexts[0] === result.contexts[0].id))
    assert.deepEqual(result.evidence.map(item => item.caps).sort(), [['composition.guard', 'identity.origin'], ['identity.origin']])
  })

  it('requires one exact backend observation and the selected profile baseline for TUI', () => {
    for (const checks of [[], [{ ...backendCheck, actual: '0.20.2' }], [{ ...backendCheck, actual: '0.2.3-alpha.4' }],
      [{ ...backendCheck, actual: '0.2.999' }], [{ ...backendCheck, kind: 'allow' }]]) {
      const result = derive([tuiRecord(checks)], { dshBaseline: '0.2.2-rc.5' })
      assert.equal(result.contexts.length, 0)
      assert.match(result.errors.join(' '), /TUI backend/u)
    }
    const record = tuiRecord()
    assert.equal(matchesSealedVersions({ dsh: '0.2.2-rc.5', hostVersion: '0.20.2' },
      { ...record, checks: [...record.checks, backendCheck] }), false)
  })

  it('resolves the backend baseline from the selected profile even with explicitly supplied targets', () => {
    const inputs = { records: [tuiRecord([{ ...backendCheck, actual: '0.2.3-alpha.4' }])],
      identity: IDENTITY, manifest: MANIFEST, targets: TARGETS, supportVersions: SUPPORT_VERSIONS, cases: CASES }
    const full = loadCapabilityInputs(REPO_ROOT, { ...inputs, profile: 'full' })
    assert.equal(full.contexts[0]?.dsh, '0.2.3-alpha.4')
    for (const selection of [{ profile: 'dsh-0.2.2-rc.5' }, { env: { DSH_CERT_MATRIX_PROFILE: 'dsh-0.2.2-rc.5' } }]) {
      const result = loadCapabilityInputs(REPO_ROOT, { ...inputs, ...selection })
      assert.equal(result.contexts.length, 0)
      assert.match(result.errors.join(' '), /TUI backend/u)
    }
  })

  it('keeps TUI SOURCE_MAPPING_UNVERIFIED contexts unverified and never produces SUPPORTED', () => {
    const record = tuiRecord()
    const result = derive([record])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    const context = result.contexts[0]
    assert.equal(context.host, 'tui')
    assert.equal(context.dsh, '0.2.2-rc.5')
    assert.equal(matchesSealedVersions(context, record), true)
    assert.equal(matchesSealedVersions({ ...context, dsh: context.hostVersion }, record), false)
    assert.equal(matchesSealedVersions({ ...context, hostVersion: context.dsh }, record), false)
    assert.equal(context.hostVersion, '0.20.2')
    assert.equal(context.provider, HASH('8'))
    assert.equal(matchesSealedVersions(context, {
      ...record, environment: { ...record.environment, dshVersion: 'dsh-0.20.2' },
    }), false)
    assert.equal(matchesSealedVersions(context, {
      ...record, environment: { ...record.environment, tui: { ...record.environment.tui, name: 'other-tui' } },
    }), false)

    assert.equal(context.source, 'SOURCE_MAPPING_UNVERIFIED')
    assert.equal(result.evidence.length, 1)
    const evidence = result.evidence[0]
    assert.equal(result.expectedReports[evidence.id].certification.runId, record.runId)

    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    assert.equal(catalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
    const rule = catalog.rules.find(item => item.cap === 'identity.origin')
    assert.ok(rule !== undefined)
    assert.equal(rule.verdict.status, 'UNVERIFIED')
    assert.match(rule.verdict.gap, /SOURCE_MAPPING_UNVERIFIED/u)

    const evidenceGate = gateEvidence(catalog, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(evidenceGate.ok, true, JSON.stringify(evidenceGate.issues))

    const promoted = structuredClone(catalog)
    const promotedRule = promoted.rules.find(item => item.cap === 'identity.origin')
    promotedRule.verdict = { status: 'SUPPORTED', evidence: [evidence.id] }
    const promotedGate = gateEvidence(promoted, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(promotedGate.ok, false)
    assert.ok(promotedGate.issues.some(issue => issue.reason.includes('unverified-source context')))
  })

  it('rejects unbound source, build, runtime, package, flags and edited Host observations', () => {
    const { artifact, build, environment } = baseInput()
    for (const record of [
      { ...makeRecord(), artifact: { ...artifact, sourceTree: '9'.repeat(40) } },
      makeRecord({ artifact: { ...artifact, bytes: 4097 } }),
      makeRecord({ artifact: { ...artifact, packageDigest: HASH('8') } }),
      makeRecord({ build: { ...build, flagsDigest: HASH('f') } }),
      makeRecord({ build: { ...build, inputDigest: HASH('7') } }),
      makeRecord({ environment: { ...environment, node: '24.20.1' } }),
      makeRecord({ environment: { ...environment, hostArtifact: 'other' } }),
      { ...makeRecord(), build: undefined },
      { ...makeRecord(), environment: { ...environment, osBuild: 'edited' } },
      { ...makeRecord(), digest: HASH('0') },
    ]) {
      const result = derive([record])
      assert.ok(result.errors.length > 0)
      assert.deepEqual(result.contexts, [])
      assert.deepEqual(result.evidence, [])
    }
    assert.equal(derive([makeRecord()], { manifest: { artifacts: MANIFEST.artifacts } }).contexts.length, 0)
    assert.equal(derive([makeRecord()], { identity: { testedCommit: COMMIT, testedTree: TREE } }).contexts.length, 0)
  })

  it('rejects blocked, failed, not-run, stale artifact, stale commit, and missing-manifest records', () => {
    const blocked = makeRecord({
      status: 'BLOCKED',
      checks: [{ id: 'blocked-host', kind: 'state', assertion: 'host unavailable', expected: 'available', actual: 'missing', result: 'not-run' }],
    })
    const blockedResult = derive([blocked])
    assert.equal(blockedResult.contexts.length, 0)
    assert.equal(blockedResult.evidence.length, 0)
    assert.ok(blockedResult.errors.some(message => message.includes('status BLOCKED')))

    const failed = makeRecord({
      status: 'FAIL',
      checks: [
        { id: 'allow-write', kind: 'allow', assertion: 'write', expected: 'allowed', actual: 'denied', result: 'fail' },
        { id: 'deny-outside', kind: 'deny', assertion: 'deny', expected: 'sandbox-denied', actual: 'allowed', result: 'fail' },
      ],
    })
    const failedResult = derive([failed])
    assert.equal(failedResult.contexts.length, 0)
    assert.ok(failedResult.errors.some(message => message.includes('status FAIL')))

    const notRun = makeRecord({
      status: 'NOT_RUN',
      checks: [{ id: 'not-run', kind: 'state', assertion: 'not executed', expected: 'available', actual: 'not-run', result: 'not-run' }],
    })
    const notRunResult = derive([notRun])
    assert.equal(notRunResult.contexts.length, 0)
    assert.ok(notRunResult.errors.some(message => message.includes('status NOT_RUN')))

    const record = makeRecord()
    const staleArtifactRecord = makeRecord({
      artifact: {
        ...baseInput().artifact,
        tarballSha256: HASH('7'),
      },
    })
    const staleArtifact = derive([staleArtifactRecord])
    assert.equal(staleArtifact.contexts.length, 0)
    assert.equal(staleArtifact.evidence.length, 0)
    assert.ok(staleArtifact.errors.some(message => message.includes('stale artifact identity')))

    const staleCommit = derive([record], { identity: { testedCommit: '3'.repeat(40), testedTree: TREE, dirty: false } })
    assert.equal(staleCommit.contexts.length, 0)
    assert.ok(staleCommit.errors.some(message => message.includes('stale commit/tree')))

    const noManifest = derive([record], { manifest: undefined })
    assert.equal(noManifest.contexts.length, 0)
    assert.equal(noManifest.evidence.length, 0)
    assert.ok(noManifest.errors.some(message => message.includes('no current dual-artifact manifest')))

    const dirty = derive([record], { identity: { ...IDENTITY, dirty: true } })
    assert.equal(dirty.contexts.length, 0)
    assert.ok(dirty.errors.some(message => message.includes('working tree is dirty')))
  })

  it('writes no contexts for records whose acceptance case has no active capabilities', () => {
    const record = makeRecord({ caseId: 'ACC-HOST-001',
      checks: baseInput().checks.map(({ capabilities: _caps, ...check }) => check) })
    const result = derive([record])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    assert.equal(result.evidence.length, 0)
    assert.deepEqual(result.expectedReports, {})
    assert.equal(result.missingTargets.length, TARGETS.length - 1)
  })
})

describe('capability surfaces, consistency and requirement closure', () => {
  it('declares mandatory capabilities SUPPORTED and remaining active capabilities UNVERIFIED in docs/UI', () => {
    const path = join(REPO_ROOT, SURFACES_FILE)
    assert.equal(existsSync(path), true)
    const surfaces = readCapabilitySurfaces(REPO_ROOT)
    assert.deepEqual(validateCapabilitySurfaces(surfaces), [])
    assert.equal(Object.keys(surfaces.docs).length, ACTIVE_CAPABILITIES.length)
    assert.equal(Object.keys(surfaces.ui).length, ACTIVE_CAPABILITIES.length)
    for (const cap of ACTIVE_CAPABILITIES) {
      const expected = MANDATORY_CAPABILITIES.includes(cap) ? 'SUPPORTED' : 'UNVERIFIED'
      assert.equal(surfaces.docs[cap], expected)
      assert.equal(surfaces.ui[cap], expected)
    }
    assert.deepEqual(surfaces.knownUnsupported, [
      'grant.fixed.readonly',
      'grant.deny.full',
      'grant.cap.unbound',
      'home.protect.full',
      'process.confine.extra',
    ])
    const missing = structuredClone(surfaces)
    delete missing.docs['files.local']
    assert.ok(validateCapabilitySurfaces(missing).some(message => message.includes('missing capability "files.local"')))
    const badStatus = structuredClone(surfaces)
    badStatus.ui['files.local'] = 'SUPPORTED'
    badStatus.docs['files.local'] = 'SUPPORTED'
    assert.equal(validateCapabilitySurfaces(badStatus).length, 0)
    const unknownUnsupported = structuredClone(surfaces)
    unknownUnsupported.knownUnsupported.push('not.a.cap')
    assert.ok(validateCapabilitySurfaces(unknownUnsupported).some(message => message.includes('not an active capability')))
  })

  it('rejects docs/UI drift and knownUnsupported overrides without evidence', () => {
    const surfaces = readCapabilitySurfaces(REPO_ROOT)
    const zeroCatalog = buildCatalog({ contexts: [] })
    const unverifiedSurfaces = {
      docs: Object.fromEntries(Object.keys(surfaces.docs).map(cap => [cap, 'UNVERIFIED'])),
      ui: Object.fromEntries(Object.keys(surfaces.ui).map(cap => [cap, 'UNVERIFIED'])),
    }
    assert.equal(gateConsistency(zeroCatalog, {
      docs: unverifiedSurfaces.docs,
      ui: unverifiedSurfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    }).ok, true)
    assert.equal(gateConsistency(zeroCatalog, {
      docs: surfaces.docs,
      ui: surfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    }).ok, false)

    const drift = gateConsistency(zeroCatalog, {
      docs: { ...unverifiedSurfaces.docs, 'files.local': 'SUPPORTED' },
      ui: unverifiedSurfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    })
    assert.ok(drift.issues.some(issue => issue.reason.includes('docs status')))

    const result = derive([makeRecord()])
    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    const evidenceId = result.evidence[0].id
    const rule = catalog.rules.find(item => item.cap === 'grant.deny.full')
    assert.ok(rule !== undefined)
    rule.verdict = { status: 'SUPPORTED', evidence: [evidenceId] }
    const overridden = gateConsistency(catalog, {
      docs: { ...surfaces.docs, 'grant.deny.full': 'SUPPORTED' },
      ui: { ...surfaces.ui, 'grant.deny.full': 'SUPPORTED' },
      knownUnsupported: surfaces.knownUnsupported,
    })
    assert.ok(overridden.issues.some(issue => issue.reason.includes('known UNSUPPORTED')))
  })

  it('invalidates dependent rules through the requirement closure', () => {
    const context = derive([makeRecord()]).contexts[0]
    const contextId = context.id
    const definitions = defaultDefinitions().filter(definition => ['ssh.control', 'ssh.exec'].includes(definition.id))
    const evidenceId = stableId('closure-evidence')
    const catalog = {
      schema: 1,
      contexts: [context],
      definitions,
      requirements: [{
        operation: 'remote_bash',
        contract: 'TGT-REMOTE',
        all: ['ssh.control', 'ssh.exec'],
        extra: [],
        denialScope: 'host',
      }],
      evidence: [],
      rules: [
        { id: stableId('closure-control'), contexts: [contextId], cap: 'ssh.control', verdict: { status: 'SUPPORTED', evidence: [evidenceId] } },
        { id: stableId('closure-exec'), contexts: [contextId], cap: 'ssh.exec', verdict: { status: 'SUPPORTED', evidence: [evidenceId] } },
      ],
    }
    const regression = gateRegression(catalog, {
      baseline: {
        [`${contextId}:ssh.control`]: 'UNVERIFIED',
        [`${contextId}:ssh.exec`]: 'SUPPORTED',
      },
    })
    assert.equal(regression.ok, false)
    assert.ok(regression.issues.some(issue => issue.reason.includes('dependency closure invalidation') && issue.reason.includes('ssh.exec')))
  })
})

describe('formal certification gate', () => {
  it('rejects the current uncertified repository without writing', () => {
    const catalogPath = join(REPO_ROOT, '.engineering/certification/capability-registry.json')
    const beforeExists = existsSync(catalogPath)
    const before = beforeExists ? readFileSync(catalogPath, 'utf8') : undefined
    const result = checkFormalCertification(REPO_ROOT)
    assert.equal(result.ok, false)
    assert.equal(result.certification.certification, false)
    if (result.certification.manifestPresent) {
      assert.ok(result.certification.missing.length > 0)
    } else {
      assert.ok(result.errors.some(error => /dual-artifact manifest is missing/u.test(error)))
    }
    assert.equal(result.capability.ok, false)
    assert.ok(result.errors.length > 0)
    assert.equal(existsSync(catalogPath), beforeExists)
    if (beforeExists) assert.equal(readFileSync(catalogPath, 'utf8'), before)
  })
})
