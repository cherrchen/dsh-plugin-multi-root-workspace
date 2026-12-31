/** Candidate reconciliation. Stage exits and design coverage never sign product acceptance. */
import { computeMetafileDigest } from './lib/build-metafile.mjs'
import { currentDualManifest, verifyArtifactPair } from './lib/artifact-parity.mjs'
import { isDeepStrictEqual } from 'node:util'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { loadRegistry, validateAcceptance, validateStage6 } from './check-acceptance.mjs'
import { bindManagedSource, checkFormalCertification } from './check-formal-certification.mjs'
import { PLATFORMS, verifyS66Evidence, verifyAggregateUpload, aggregateSealedEvidence, candidateCheckout, assertManagedCandidate, originalShards } from './ci/verify-s66-evidence.mjs'
import { decisionAxesValidator, historyDigest, identityKey, independent, isGovernanceRun, MAX_EVIDENCE_BYTES, readBounded, sameIdentity, verifiedProductHistory, sha256 } from './lib/acceptance-evidence.mjs'
import { MANDATORY_CAPABILITIES } from './lib/capability-catalog.mjs'
import { planMatrix } from './ci/plan.mjs'
import { expandMatrix } from './lib/acceptance-matrix.mjs'
import { assertStage6Scope, stage6ProductTrace } from './lib/stage6-trace.mjs'
import { TUI_ADAPTATION_BASELINE, TUI_NPM_INTEGRITY_SHA512, TUI_PACKAGE_NAME, TUI_VERSION } from './lib/tui-provenance.mjs'
import { CERTIFICATION_ARTIFACTS, checkCertificationRegistry, gitIdentity, normalizeDualManifest,
  readDualArtifactManifest, readSealedDirectory, readValidatedCertificationRecords } from './lib/certification.mjs'
import { frozenAcceptanceDigest } from './lib/certification-profile.mjs'

const denominators = { '5f': [12, 26], 'stage-6': [246, 917], ci: [22, 66], release: [7, 21] }
const profile = 'dsh-0.2.2-rc.5'

// A non-empty reachable module is necessary, never sufficient. Side-effect
// imports and re-export barrels alone must not satisfy a production handoff.
export function authorityGraph(meta) {
  const required = ['authority/src/owner', 'authority/src/follower', 'adapters/src/ipc/transport',
    'adapters/src/sqlite/store', 'distribution/src/bootstrap'].map(id => 'packages/' + id + '.ts')
  required.push('src/production/installed-authority.ts', 'src/production/launcher.ts', 'src/production/installer.ts')
  if (!meta) return { status: 'NOT_RUN', missing: required }
  const facades = { registry: 'src/registry.ts', index: 'src/index.ts', 'authority-launcher': 'src/production/launcher.ts' }
  const roots = Object.keys(facades)
  if (meta.face !== 'host' || meta.schema !== 1 || roots.some(name => !meta.entries?.[name]?.file)) throw new Error('invalid host graph')
  if (typeof meta.digest !== 'string' || computeMetafileDigest(meta) !== meta.digest) throw new Error('invalid host graph digest')
  const paths = roots.map(name => {
    const fileName = meta.entries[name].file
    const entry = meta.chunks[fileName]
    if (fileName !== `lib/${name}.js` || entry?.isEntry !== true || entry.facadeModuleId !== facades[name]) {
      throw new Error('invalid host entry identity')
    }
    const reachable = new Set([fileName])
    for (const file of reachable) {
      const chunk = meta.chunks[file]
      if (!chunk) throw new Error('missing host chunk')
      for (const edge of [...chunk.imports, ...chunk.dynamicImports]) {
        if (Object.hasOwn(meta.chunks, edge)) reachable.add(edge)
      }
    }
    return reachable
  })
  const modules = required.map(id => {
    const chunks = meta.modules.filter(row => row.id === id && Number.isSafeInteger(row.renderedLength) &&
      row.renderedLength > 0 && Array.isArray(meta.chunks[row.chunk]?.moduleIds) &&
      meta.chunks[row.chunk].moduleIds.includes(id)).map(row => row.chunk)
    const absentFrom = roots.filter((_, i) => !chunks.some(file => paths[i].has(file)))
    return { id, chunks, absentFrom }
  })
  const missing = modules.filter(row => row.absentFrom.length).map(row => row.id)
  // A historical implementation in ANY shipped chunk is a leak, even if
  // neither the default patch nor the supervised launcher imports that chunk.
  const fixtures = [...new Set([
    ...meta.modules.map(row => row.id),
    ...Object.values(meta.chunks).flatMap(chunk => chunk.moduleIds ?? []),
  ].filter(id => id.startsWith('tests/')))]
  return { status: missing.length || fixtures.length ? 'FAIL' : 'PASS', digest: meta.digest, modules, missing, fixtures }
}

export function partition(cases) {
  const counts = {}
  for (const [stage, [expected, assertions]] of Object.entries(denominators)) {
    const rows = cases.filter(item => item.verification.implementation_stage === stage)
    const total = rows.reduce((sum, item) => sum + item.verification.assertions.length, 0)
    if (rows.length !== expected || total !== assertions) throw new Error('denominator drift: ' + stage)
    counts[stage] = { cases: rows.length, assertions: total }
  }
  if (cases.length !== 287 || new Set(cases.map(item => item.id)).size !== 287) throw new Error('case identity drift')
  return counts
}

export function assessRun(run, candidate, certification) {
  if (candidate.dirty || run.testedCommit !== candidate.commit || run.specCommit !== candidate.commit ||
      run.runtime.testedTree !== candidate.tree || run.fixture ||
      (run.verificationClass === 'shared-logic' && !isGovernanceRun(run))) return 'UNVERIFIED'
  if (run.runtime.artifactSha256 && !certification.artifactManifest?.artifacts.some(artifact =>
    artifact.name === run.runtime.variant && artifact.tarballSha256 === run.runtime.artifactSha256)) return 'UNVERIFIED'
  // Certification and product applicability are distinct. checkEvidence has
  // already verified the exact target even for non-profile regression cases.
  if (run.stage !== 'stage-6' && run.stage !== 'ci') return 'UNVERIFIED'
  if (run.assertionObjects.some(a => a.result === 'fail')) return 'FAIL'
  if (run.review.status !== 'accepted' || run.review.reviewer === run.entry) return 'UNVERIFIED'
  return 'PARTIAL' // One reviewed run does not establish the completeness of the required combinations.
}

const validText = value => typeof value === 'string' && value.trim() !== ''
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const governance = 'ACC-GOV-008'
const limitedHost = 'ACC-HOST-012'
const mixedDesktop = new Set(['ACC-HOST-002', 'ACC-HOST-014'])
const desktopBasis = 'no-official-linux-desktop-artifact'
const limitedAxes = {
  modes: ['native', 'enhanced'], hosts: ['desktop'], platforms: ['linux'],
  versions: ['dsh-0.2.2-rc.5'], artifacts: ['dsh-electron'], backends: ['bwrap', 'landlock', 'sqlite-wal', 'flock', 'unix-socket'],
}

// Every mutation has its own successful test and its own observed gate
// diagnostic. A green TAP footer or the name of a test file is insufficient.
const probes = new Map([
  ['positive', null],
  ['missing-case', /INV-OPS-008 .*has no acceptance case/u],
  ['missing-obligation', /invariants: 76 != frozen 77/u],
  ['denominator', /retain: 64 != frozen 63/u],
  ['reference', /unknown obligation reference INV-NOPE-999/u],
  ['path', /missing path: src\/does-not-exist\.ts/u],
  ['effect', /deny assertion must state the observable absence/u],
  ['target-status', /target_status "pending"/u],
  ['axes', /per-platform evidence requires exactly one platform/u],
  ['class', /level ci requires evidence class observation/u],
  ['trace', /stage-5f-trace\.md is stale/u],
])

const probeNames = new Map([
  ['positive', 'complete registry passes the acceptance gate'],
  ['missing-case', 'rejects a dropped case leaving an obligation uncovered'],
  ['missing-obligation', 'rejects a removed obligation and shrunken denominator'],
  ['denominator', 'rejects tampered frozen denominators'],
  ['reference', 'rejects a dangling obligation reference'],
  ['path', 'rejects a missing implementation path'],
  ['effect', 'rejects deny assertions without an observable absence'],
  ['target-status', 'rejects runtime evidence claims during Stage 5F'],
  ['axes', 'rejects cross-platform inference in per-platform evidence'],
  ['class', 'rejects a missing mandatory evidence class'],
  ['trace', 'rejects a stale traceability projection'],
])

function verifyGovernanceLog(body) {
  const seen = new Set()
  const lines = body.trim().split(/\r?\n/u)
  let passed = 0
  let title
  for (const line of lines) {
    const passedTest = /^ok ([1-9]\d*) - (.+)$/u.exec(line)
    if (passedTest) {
      if (Number(passedTest[1]) !== ++passed) throw new Error('invalid GOV-008 test sequence')
      title = passedTest[2]
    }
    if (!line.startsWith('# {"caseId":"ACC-GOV-008"')) continue
    // Node's TAP reporter doubles backslashes in diagnostic comments.
    const { probe, errors } = JSON.parse(line.slice(2).replaceAll('\\\\', '\\'))
    const match = probes.get(probe)
    if (title !== probeNames.get(probe) || seen.has(probe) || match === undefined || !Array.isArray(errors) ||
      (match ? !errors.some(message => validText(message) && match.test(message)) : errors.length !== 0)) {
      throw new Error('invalid GOV-008 observation')
    }
    seen.add(probe)
    title = undefined
  }
  if (lines[0] !== 'TAP version 13' || seen.size !== probes.size ||
    !['1..' + passed, '# tests ' + passed, '# pass ' + passed, '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0']
      .every(expected => lines.filter(line => line === expected).length === 1) ||
    lines.some(line => /^(?:not ok |Bail out!|ok .*# (?:SKIP|TODO)|# (?:fail|cancelled|skipped|todo) [1-9])/iu.test(line))) {
    throw new Error('incomplete GOV-008 diagnostics')
  }
}

let plannedJobs
function requestedJobs() {
  plannedJobs ??= planMatrix(true, true).map(({ os, group, node }) => {
    const runner = os.startsWith('windows-') ? 'windows-2025' : os
    return ['verify (' + runner + ', group ' + group + ', Node ' + node + ')', runner]
  })
  return plannedJobs
}

function verifyGateReceipt(ci, candidate, data) {
  if (ci?.commit !== candidate.commit || ci?.tree !== candidate.tree ||
    ci.gate !== 'success' || typeof ci.runId !== 'string' || !/^[1-9][0-9]*$/u.test(ci.runId) ||
    !Number.isSafeInteger(ci.attempt) || ci.attempt < 1) throw new Error('invalid same-commit gate')
  const receipt = JSON.parse(data(ci.evidenceSha256))
  const jobs = receipt.jobs
  const url = 'https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/' + ci.runId
  if (String(receipt.databaseId) !== ci.runId || receipt.headSha !== candidate.commit ||
    receipt.attempt !== ci.attempt || receipt.workflowName !== 'CI' || receipt.conclusion !== 'success' ||
    receipt.headBranch !== 'develop' || receipt.event !== 'workflow_dispatch' || receipt.url !== url ||
    receipt.status !== 'completed' || !Array.isArray(jobs) ||
    jobs.some(job => !validText(job?.name) || job.conclusion !== 'success' || job.status !== 'completed') ||
    new Set(jobs.map(job => job.name)).size !== jobs.length) throw new Error('CI gate receipt mismatch')
  const detail = JSON.parse(data(ci.jobsSha256))
  const platforms = [['darwin', 'macos-latest'], ['linux', 'ubuntu-latest'], ['win32', 'windows-2025']]
  // The Windows version group is optional via DSH_WINDOWS_CI. The Windows
  // Authority, platform and s66 jobs are always required, regardless of it.
  const required = new Map([
    ['releases', 'ubuntu-latest'], ['gate', 'ubuntu-latest'], ['verify (Node 26.13.1, branch baseline)', 'ubuntu-latest'],
    ['authority / windows', 'windows-2025'], ['authority / posix (ubuntu-latest)', 'ubuntu-latest'],
    ['authority / posix (macos-latest)', 'macos-latest'],
    ...platforms.flatMap(([platform, os]) =>
      [['platform safety scaffold (' + platform + ')', os], ['s66 distribution certification (' + platform + ')', os]]),
    ...requestedJobs().filter(([name, os]) => os !== 'windows-2025' || jobs.some(job => job.name === name)),
  ])
  if (!Array.isArray(detail.jobs) || detail.total_count !== jobs.length || detail.jobs.length !== jobs.length ||
    jobs.length !== required.size || new Set(jobs.map(job => job.databaseId)).size !== jobs.length) {
    throw new Error('incomplete CI gate receipt')
  }
  for (const job of jobs) {
    const row = detail.jobs.find(item => item.id === job.databaseId)
    if (!required.has(job.name) || !Number.isSafeInteger(job.databaseId) || job.databaseId <= 0 ||
      !row || row.name !== job.name || String(row.run_id) !== ci.runId || row.run_attempt !== ci.attempt ||
      row.head_sha !== candidate.commit || row.status !== 'completed' || row.conclusion !== 'success' ||
      !Array.isArray(row.labels) || !row.labels.includes(required.get(job.name))) throw new Error('CI gate receipt job mismatch')
  }
  return detail.jobs
}

function validProductMedia(run, required = false) {
  const { variant, artifactSha256, nonArtifactReason } = run.runtime
  const named = CERTIFICATION_ARTIFACTS.includes(variant)
  if (required || named || run.verificationClass === 'artifact-runtime' || Object.hasOwn(run.runtime, 'artifactSha256')) {
    return named && validDigest(artifactSha256) && !Object.hasOwn(run.runtime, 'nonArtifactReason')
  }
  return validText(variant) && validText(nonArtifactReason)
}

// Check the actual platform receipts against both their own retained media
// manifest and the already verified, clean local pair. Paths in a relocated
// manifest are metadata only. They never select a file on the review host.
function pairIdentity(manifest, candidate) {
  const source = manifest?.provenance?.source
  const normalized = manifest?.provenance?.normalized
  if (source?.commit !== candidate.commit || source.tree !== candidate.tree ||
    source.complete !== true || source.dirty !== false || !validDigest(normalized?.coreDigest) ||
    ![manifest.buildKey, manifest.inputDigest, manifest.libDigest].every(validDigest) ||
    !Array.isArray(manifest.artifacts) || manifest.artifacts.length !== 2) throw new Error('invalid candidate pair for CI coverage')
  const artifacts = CERTIFICATION_ARTIFACTS.map((name, index) => {
    const row = manifest.artifacts.find(entry => entry.name === name)
    const packageDigest = index === 0 ? normalized.scopedDigest : normalized.aliasDigest
    if (!validText(row?.version) || !Number.isSafeInteger(row.bytes) || row.bytes < 1 ||
      !validDigest(row.tarballSha256) || !validDigest(packageDigest) ||
      row.coreDigest !== normalized.coreDigest || row.packageDigest !== packageDigest) {
      throw new Error('invalid candidate package for CI coverage')
    }
    return { name, version: row.version, bytes: row.bytes, tarballSha256: row.tarballSha256,
      coreDigest: row.coreDigest, packageDigest }
  })
  if (artifacts[0].tarballSha256 === artifacts[1].tarballSha256 || artifacts[0].packageDigest === artifacts[1].packageDigest) {
    throw new Error('ambiguous candidate pair for CI coverage')
  }
  return { buildKey: manifest.buildKey, inputDigest: manifest.inputDigest, libDigest: manifest.libDigest, artifacts }
}

function verifyCoverageReceipt(ci, candidate, certification, manifest, rows, data, directory) {
  const coverage = JSON.parse(data(ci.coverageSha256))
  const { formal, capability, shards, verdicts } = coverage
  const complete = row => row?.certified === 11 && row.targets === 11 && row.covered === 215 && row.requirements === 215
  if (coverage.schema !== 1 || coverage.sha !== candidate.commit || coverage.tree !== candidate.tree ||
    coverage.runId !== ci.runId || coverage.attempt !== ci.attempt || coverage.profile !== profile ||
    !complete(coverage) || !complete(formal) || formal.ok !== true || formal.capability !== true ||
    !isDeepStrictEqual(formal.errors, []) || capability?.ok !== true || !isDeepStrictEqual(capability.errors, []) ||
    !Number.isSafeInteger(formal.supported) || formal.supported < MANDATORY_CAPABILITIES.length ||
    !validDigest(capability.managedIndexSha256) ||
    formal.supported !== capability.counts?.SUPPORTED || capability.unverifiedSourceSupported !== 0 ||
    !MANDATORY_CAPABILITIES.every(id => capability.mandatory?.[id] === 'SUPPORTED') ||
    !['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression'].every(id => capability.gates?.[id]?.ok === true)) {
    throw new Error('invalid same-attempt CI coverage and capabilities')
  }
  if (!Array.isArray(verdicts) || verdicts.length !== 11 || certification?.verdicts?.length !== 11 ||
    !certification.verdicts.every(({ targetId, required }) => verdicts.some(row =>
      row.targetId === targetId && row.status === 'PASS' && row.certified === true &&
      row.required === required && row.covered === required && !row.missing?.length && !row.conflicts?.length))) {
    throw new Error('CI coverage target mismatch')
  }
  const local = pairIdentity(manifest, candidate)
  if (!Object.keys(local).every(key => isDeepStrictEqual(local[key], certification.artifactManifest?.[key]))) {
    throw new Error('CI platform pair differs from certification projection')
  }
  if (!Array.isArray(shards) || shards.length !== 3 || new Set(shards.map(row => row.metaSha256)).size !== 3 ||
    coverage.records !== shards.reduce((count, row) => count + row.records, 0)) throw new Error('invalid CI coverage shards')
  const byPlatform = new Map(shards.map(row => [row.platform, row]))
  for (const platform of ['darwin', 'linux', 'win32']) {
    const shard = byPlatform.get(platform)
    if (!shard || !Number.isSafeInteger(shard.records) || shard.records < 1 ||
      ![shard.arch, shard.osBuild, shard.node, shard.abi].every(validText) ||
      !/^\d+\.\d+\.\d+$/u.test(shard.node) || !/^[1-9]\d*$/u.test(shard.abi) ||
      !validDigest(shard.manifestSha256) || !validDigest(shard.registrySha256) || !validDigest(shard.metaSha256)) {
      throw new Error('missing CI platform identity')
    }
    const meta = JSON.parse(data(shard.metaSha256))
    if (meta.schema !== 1 || meta.sha !== candidate.commit || meta.tree !== candidate.tree ||
      meta.runId !== ci.runId || meta.attempt !== ci.attempt ||
      !['platform', 'arch', 'node', 'abi', 'osBuild', 'manifestSha256', 'registrySha256'].every(key => meta[key] === shard[key])) {
      throw new Error('CI platform metadata mismatch')
    }
    const raw = JSON.parse(data(shard.manifestSha256))
    const pair = normalizeDualManifest(directory, raw)
    const observed = pairIdentity(pair, candidate)
    if (raw.build?.platform !== 'linux' || !isDeepStrictEqual(observed, local) ||
      !Object.keys(observed).every(key => isDeepStrictEqual(observed[key], shard[key]))) throw new Error('CI platform pair mismatch')
  }
  for (const run of rows) {
    if (run.revokes || isGovernanceRun(run)) continue
    const shard = byPlatform.get(run.axes.platforms[0])
    if (!shard || run.runtime.cpuArch !== shard.arch || run.runtime.build !== shard.osBuild) {
      throw new Error('product platform CPU or OS build mismatch')
    }
    if (!validProductMedia(run)) throw new Error('product package identity mismatch')
    if (run.runtime.artifactSha256 !== undefined) {
      if (!shard.artifacts.some(pkg => pkg.name === run.runtime.variant && pkg.tarballSha256 === run.runtime.artifactSha256)) {
        throw new Error('product package differs from the CI platform pair')
      }
    }
  }
  return coverage
}

function originalDirectories(evidenceDirectory, coverage) {
  const directories = originalShards(evidenceDirectory)
  for (const [platform, dir] of directories) {
    const shard = coverage.shards.find(entry => entry.platform === platform)
    if (sha256(readBounded(join(dir, 's66-meta.json'))) !== shard?.metaSha256) {
      throw new Error('independent platform shard mismatch')
    }
  }
  return directories
}

export function assertRestoredPair(root, coverage) {
  const { sha, tree } = coverage
  const pair = pairIdentity(readDualArtifactManifest(root), { commit: sha, tree })
  if (!isDeepStrictEqual(coverage.shards.map(row => row.platform).sort(), PLATFORMS) ||
    coverage.shards.some(shard => !Object.keys(pair).every(key => isDeepStrictEqual(pair[key], shard[key])))) {
    throw new Error('restored dual artifacts differ from the shared CI pair')
  }
}

function verifyRestoredCertification(root, managedSource, directories, coverage) {
  const { sha, tree } = coverage
  assertRestoredPair(root, coverage)
  const pin = managedSource.inspectManagedEvidence()
  const local = checkFormalCertification(root, { profile, managedSource })
  if (!local.ok || local.testedCommit !== sha || local.testedTree !== tree ||
    local.capability.managedIndexSha256 !== pin.indexSha256 || local.certification.currentRecords !== coverage.records ||
    !isDeepStrictEqual(local.capability.counts, coverage.capability.counts) ||
    !isDeepStrictEqual(local.capability.observations, coverage.capability.observations)) {
    throw new Error('local managed certification does not match this candidate and coverage')
  }
  // The management index binds the observations it approved. Also check
  // every other certification record in the independently restored census.
  const restored = new Map(readValidatedCertificationRecords(root).map(row => [row.runId, row.digest]))
  for (const dir of directories.values()) {
    for (const record of readSealedDirectory(join(dir, 'certification'))) {
      if (restored.get(record.runId) !== record.digest) throw new Error('mismatched restored certification record')
      restored.delete(record.runId)
    }
  }
  if (restored.size) throw new Error('unmatched restored certification records')
  return local
}

// Called by the independent management process after sealing. The CI
// aggregate precedes the gate receipt. Only the later product review can
// consume that receipt, and it must name these exact aggregate bytes.
export async function certifyManagedStage6(root, management = {}, { runId, attempt, aggregate } = {}) {
  const managedSource = bindManagedSource(management)
  if (!managedSource) throw new Error('missing independent management source')
  root = candidateCheckout(root)
  const pin = managedSource.inspectManagedEvidence()
  if (pin.fixture === true || !independent(pin.authority) || !validDigest(pin.authorizationSha256) ||
    !validDigest(pin.indexSha256) || pin.indexSha256 === pin.authorizationSha256) {
    throw new Error('independent approval mismatch')
  }
  const originals = Object.hasOwn(management, 'evidenceDirectory') ? management.evidenceDirectory : undefined
  if (!validText(aggregate) || !validText(originals) || runId === undefined || attempt === undefined) {
    throw new Error('missing managed workflow inputs')
  }
  originalShards(originals)
  const evidenceDirectory = realpathSync.native(originals)
  const { testedCommit: sha, testedTree: tree, dirty } = gitIdentity(root)
  if (dirty) throw new Error('managed certification requires a clean candidate')
  const result = await verifyS66Evidence(evidenceDirectory, {
    root, sha, tree, runId, attempt, profile, aggregate, requireCertified: true, managedSource,
  })
  const coverage = result.aggregate
  if (!result.ok || coverage?.formal?.ok !== true || coverage.capability.managedIndexSha256 !== pin.indexSha256) {
    throw new Error('independent platform certification failed')
  }
  const directories = originalDirectories(evidenceDirectory, coverage)
  const formal = verifyRestoredCertification(root, managedSource, directories, coverage)
  if (process.env.GITHUB_ACTIONS === 'true' &&
    !await verifyAggregateUpload(aggregate, evidenceDirectory, { managedSource })) {
    throw new Error('managed aggregate does not match this CI attempt')
  }
  const coverageSha256 = sha256(JSON.stringify(coverage, null, 2) + '\n')
  if (sha256(readBounded(aggregate)) !== coverageSha256) throw new Error('managed aggregate changed')
  managedSource.inspectManagedEvidence()
  assertManagedCandidate(root, sha, tree)
  return Object.freeze({
    formal, coverageSha256,
    async reconcileProduct(file, digest) {
      assertManagedCandidate(root, sha, tree)
      managedSource.inspectManagedEvidence()
      const body = readBounded(file)
      if (sha256(body) !== digest || JSON.parse(body).ci?.coverageSha256 !== coverageSha256) {
        throw new Error('independent review does not bind this managed aggregate')
      }
      const product = await reconcile(root, file, digest, { managedSource, evidenceDirectory })
      assertManagedCandidate(root, sha, tree)
      return product
    },
  })
}

// A digest in the archive is a cross-check only. Each verifier reads the
// originals using the independent administrator's read ports. No CLI option
// or repository file can supply those ports.
export async function verifyManagedCoverage(root, candidate, checked, management = {}) {
  const source = bindManagedSource(management)
  if (!source) throw new Error('missing independent management source')
  root = candidateCheckout(root)
  const evidenceDirectory = management.evidenceDirectory
  const { coverage, review, executors, reviewers } = checked
  const { ci } = review
  const pin = source.inspectManagedEvidence()
  if (!independent(pin?.authority) || pin.fixture === true || executors.has(identityKey(pin.authority)) ||
    !validDigest(pin.authorizationSha256) || !validDigest(pin.indexSha256) ||
    [pin.indexSha256, ci.coverageSha256, ci.evidenceSha256, ci.jobsSha256, review.identitySha256,
      review.scopeSha256, review.historySha256].includes(pin.authorizationSha256) ||
    coverage.shards.some(shard => [shard.metaSha256, shard.registrySha256, shard.manifestSha256].includes(pin.authorizationSha256)) ||
    pin.indexSha256 !== coverage.capability.managedIndexSha256) throw new Error('independent approval mismatch')
  const { commit: sha, tree } = candidate
  const { runId, attempt } = ci
  const workflow = { sha, tree, runId, attempt, profile }
  if (candidate.dirty !== false || ci.commit !== sha || ci.tree !== tree ||
    Object.keys(workflow).some(key => workflow[key] !== coverage[key])) {
    throw new Error('managed coverage candidate or attempt mismatch')
  }
  const directories = originalDirectories(evidenceDirectory, coverage)
  // Compare every inspection made by both K2C readers to the same
  // externally supplied approval, including its authority and basis.
  const managedSource = {
    inspectManagedEvidence: source.inspectManagedEvidence,
    readManagedEvidence() {
      // Certification executors can be absent from the product-run roster.
      // Compare their identities against every review and the final signer.
      const bytes = source.readManagedEvidence()
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_EVIDENCE_BYTES || sha256(bytes) !== pin.indexSha256) {
        throw new Error('unbound management index')
      }
      const index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      if (index?.schema !== 1 || index.fixture === true || index.authority !== pin.authority || index.authorizationSha256 !== pin.authorizationSha256 ||
        index.testedCommit !== sha || index.testedTree !== tree ||
        !Array.isArray(index.runs) || !index.runs.length) throw new Error('mismatched management approval or candidate')
      for (const row of index.runs) {
        if (!independent(row?.executor, review.finalSigner, pin.authority) || reviewers.has(identityKey(row.executor))) {
          throw new Error('managed executor cannot review or sign evidence')
        }
      }
      return bytes
    },
  }
  managedSource.inspectManagedEvidence()
  managedSource.readManagedEvidence()
  managedSource.inspectManagedEvidence()
  assertManagedCandidate(root, sha, tree)
  const originals = await verifyS66Evidence(realpathSync.native(evidenceDirectory), { ...workflow, root })
  if (!originals.ok) throw new Error('independent platform evidence check failed')
  verifyRestoredCertification(root, managedSource, directories, coverage)
  const actual = await aggregateSealedEvidence(directories, sha, tree, { root, profile, runId, attempt, managedSource })
  if (actual.formal?.ok !== true || actual.capability?.managedIndexSha256 !== pin.indexSha256 ||
    !isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), coverage) ||
    !isDeepStrictEqual(managedSource.inspectManagedEvidence(), pin)) {
    throw new Error('independently recomputed managed coverage mismatch')
  }
  assertManagedCandidate(root, sha, tree)
  return pin.indexSha256
}

function reviewAttachments(file) {
  const dir = join(dirname(file), 'blobs')
  return hash => {
    if (!validDigest(hash)) throw new Error('invalid review attachment digest')
    const path = join(dir, hash)
    if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) throw new Error('invalid review attachment')
    const data = readBounded(path)
    if (!data.trim() || sha256(data) !== hash) throw new Error('review attachment mismatch')
    return data
  }
}

function verifyIdentities(review, rows, scope, data, companions) {
  const identities = JSON.parse(data(review.identitySha256))
  const executions = identities.executions
  const executors = new Set()
  for (const row of rows) {
    for (const name of [row.executor, row.entry, row.runtime?.hostRun].filter(validText)) executors.add(identityKey(name))
  }
  for (const item of Object.values(review.cases ?? {})) {
    for (const slot of item.combinations ?? []) if (slot.executor) executors.add(identityKey(slot.executor))
  }
  for (const { executor, hostRun } of companions) {
    executors.add(identityKey(executor))
    executors.add(identityKey(hostRun))
  }
  const reviewers = new Set()
  const requireReviewer = reviewer => {
    if (!independent(reviewer)) throw new Error('missing independent review')
    const id = identityKey(reviewer)
    if (executors.has(id)) throw new Error('executor cannot review evidence')
    reviewers.add(id)
  }
  if (!rows.length || !Array.isArray(executions) || executions.length !== rows.length ||
    !validText(identities.source) || !isDeepStrictEqual(scope, identities.scope) ||
    identities.finalSigner !== review.finalSigner) throw new Error('missing independent identity inventory')
  for (const [index, run] of rows.entries()) {
    const receipt = executions[index]
    if (run.review.reviewer || ['accepted', 'revoked'].includes(run.review.status)) requireReviewer(run.review.reviewer)
    if (!independent(run.executor) || receipt?.runId !== run.runId || receipt.executor !== run.executor ||
      receipt.reviewer !== (run.review.reviewer ?? null) || receipt.recordSha256 !== run.recordSha256 ||
      !validText(receipt.provenance)) throw new Error('independent execution identity mismatch')
  }
  if (companions.length || identities.companions !== undefined) {
    const roster = identities.companions
    if (!Array.isArray(roster) || roster.length !== companions.length) throw new Error('missing companion roster')
    for (const actor of companions) {
      requireReviewer(actor.reviewer)
      const { provenance, ...entry } = roster.find(row => row.caseId === actor.caseId) ?? {}
      if (!validText(provenance) || !isDeepStrictEqual(entry, actor)) throw new Error('companion identity mismatch')
    }
  }
  const domainReviewers = new Set()
  const decisionsSha256 = sha256(JSON.stringify([review.hostGraphDigest, review.cases, review.obligations]))
  for (const domain of ['architecture', 'security', 'hosts', 'evidence']) {
    const receipt = review.reviews?.[domain]
    requireReviewer(receipt?.reviewer)
    const report = JSON.parse(data(receipt.reportSha256))
    const expected = { scope, domain, reviewer: receipt.reviewer, decisionsSha256, identitySha256: review.identitySha256, status: 'PASS' }
    const { finding, ...statement } = report
    if (receipt.status !== 'PASS' || !validText(finding) || !isDeepStrictEqual(expected, statement) ||
      domainReviewers.has(identityKey(receipt.reviewer))) throw new Error('missing independent review: ' + domain)
    domainReviewers.add(identityKey(receipt.reviewer))
  }
  if (review.cases?.[limitedHost]?.status === 'LIMITED') requireReviewer(review.cases[limitedHost].reviewer)
  for (const id of mixedDesktop) {
    for (const slot of review.cases?.[id]?.combinations ?? []) {
      if (slot.kind === 'excluded') requireReviewer(slot.reviewer)
    }
  }
  if (!independent(review.finalSigner) || executors.has(identityKey(review.finalSigner)) ||
    reviewers.has(identityKey(review.finalSigner)) || review.signature !== undefined) throw new Error('invalid final signer assignment')
  return { executors, reviewers }
}

// Only the two mixed-platform cases have a per-mode unavailability
// decision. HOST-012 remains a separate whole-case RDR-01 limitation.
function missingDesktop(slot) {
  const mode = slot.axes?.modes?.[0]
  return limitedAxes.modes.includes(mode) && validDigest(slot.basisSha256) && independent(slot.reviewer) &&
    validText(slot.followUp?.owner) && validText(slot.followUp?.action) && isDeepStrictEqual(slot, {
      kind: 'excluded', basis: desktopBasis, targetId: 'CT-desktop-linux-rc5',
      axes: { ...limitedAxes, modes: [mode], backends: ['unix-socket'], architectures: ['host-platform-adapter'] },
      status: 'NOT_RUN', reviewer: slot.reviewer, followUp: slot.followUp, basisSha256: slot.basisSha256,
    })
}

// Companion observations are outside the supported CT axes. They belong
// to their own execution and reviewer, never to a fabricated product slot.
function readCompanions(review, rows, scope, data, receipts) {
  const actors = []
  const hostRuns = new Set(rows.map(row => row.runtime?.hostRun).filter(validText).map(name => identityKey(name.trim())))
  const originals = new Set(rows.map(row => row.evidenceSha256).filter(validDigest))
  for (const item of Object.values(review.cases ?? {})) {
    for (const slot of item.combinations ?? []) {
      for (const obs of slot.observations ?? []) {
        originals.add(obs.rawSha256)
        originals.add(obs.absenceSha256)
      }
    }
  }
  for (const [caseId, item] of Object.entries(review.cases ?? {})) {
    const expected = receipts[caseId]?.find(note => note.companion)?.companion
    if (!expected && item.companionSha256 === undefined) continue
    if (!expected || !validDigest(item.companionSha256)) throw new Error('unexpected or missing companion receipt')
    const evidence = JSON.parse(data(item.companionSha256))
    const { runId, hostRun, executor, reviewer, source, finding, observations, ...statement } = evidence
    const run = rows.find(row => row.runId === runId && row.caseId === caseId)
    const desktop = expected === 'desktop'
    if (!run || !item.combinations.some(slot => slot.kind === 'mandatory' && slot.runId === runId) ||
      ![source, finding, hostRun].every(validText) || hostRun !== hostRun.trim() ||
      hostRuns.has(identityKey(hostRun)) || !independent(executor, hostRun) ||
      (desktop && !['darwin', 'win32'].includes(run.axes.platforms[0])) ||
      !isDeepStrictEqual(statement, {
        scope, caseId, companion: expected, recordSha256: run.recordSha256,
        host: desktop ? 'desktop' : run.axes.hosts[0], version: desktop ? profile : expected,
        platform: run.axes.platforms[0], mode: run.axes.modes[0], variant: run.runtime.variant,
        artifactSha256: run.runtime.artifactSha256, cpuArch: run.runtime.cpuArch, osBuild: run.runtime.build,
        kind: desktop ? 'manual' : 'deny',
      })) throw new Error('invalid companion execution')
    const keys = desktop ? ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] : ['denial', 'absence']
    if (!observations || !isDeepStrictEqual(Object.keys(observations).sort(), keys.sort())) {
      throw new Error('incomplete companion observations')
    }
    for (const { rawSha256, actual } of Object.values(observations)) {
      if (originals.has(rawSha256) || !validText(actual)) throw new Error('invalid companion original')
      data(rawSha256)
    }
    // One continuous recording can cover all eight languages within a
    // single execution. Reserve its bytes before the next execution.
    for (const { rawSha256 } of Object.values(observations)) originals.add(rawSha256)
    hostRuns.add(identityKey(hostRun))
    actors.push({ caseId, hostRun, executor, reviewer, receiptSha256: item.companionSha256 })
  }
  return actors
}

const windowsJob = 's66 distribution certification (win32)'
const tuiIntegrity = 'sha512-' + Buffer.from(TUI_NPM_INTEGRITY_SHA512, 'hex').toString('base64')

// Re-open the same JSONL transcript that the sealed product run and its
// envelope identify. A separate prose attachment cannot stand in for it.
function originalIdentities(run, digest, data) {
  if (!validDigest(digest) || digest !== run.evidenceSha256) throw new Error('unbound run receipt attachment')
  const body = data(digest)
  let events
  try { events = body.trimEnd().split('\n').map(line => JSON.parse(line)) } catch {
    throw new Error('invalid run receipt transcript')
  }
  if (events.length < 3 || events.some(row => !row || row.fixture === true || !sameIdentity(run, row) ||
    !independent(row.observer, run.entry, run.executor) || !validText(row.output) ||
    !validText(row.time) || !Number.isFinite(Date.parse(row.time)) || Date.parse(row.time) < Date.parse(run.time) ||
    Date.parse(row.time) > Date.parse(run.review.time))) throw new Error('mismatched run receipt transcript')
  return (expect, json = false) => {
    const matches = events.filter(row => row.kind === 'identity' && row.expect === expect)
    if (matches.length !== 1 || matches[0].result !== 'pass' || !validText(matches[0].actual)) {
      throw new Error('missing or ambiguous identity observation')
    }
    if (!json) return matches[0].actual
    try { return JSON.parse(matches[0].actual) } catch { throw new Error('invalid identity observation') }
  }
}

function verifyRunReceipt(slot, run, notes, scope, data, jobs, tuiTarballSha256) {
  const windows = notes?.find(note => note.runner)
  const tui = run.axes.hosts?.[0] === 'tui' && notes?.find(note => note.hostVersion)
  if (!windows && !tui && slot.receiptSha256 === undefined) return
  if (!(windows || tui) || !validDigest(slot.receiptSha256)) throw new Error('unexpected or missing run receipt')
  const { source, finding, rawSha256, ...statement } = JSON.parse(data(slot.receiptSha256))
  if (![source, finding].every(validText)) throw new Error('unobserved run receipt')
  const { caseId, runId, targetId, axes, executor, runtime, recordSha256 } = run
  const binding = { scope, caseId, runId, targetId, axes, executor, reviewer: run.review.reviewer,
    hostRun: runtime.hostRun, recordSha256 }
  const actual = originalIdentities(run, rawSha256, data)
  if (tui) {
    const pkg = actual('exact TUI npm tarball identity', true)
    if (pkg?.name !== TUI_PACKAGE_NAME || pkg.version !== TUI_VERSION || pkg.integrity !== tuiIntegrity ||
      pkg.sourcePin !== TUI_ADAPTATION_BASELINE || pkg.source !== 'verified' ||
      !validDigest(tuiTarballSha256) || pkg.tarballSha256 !== tuiTarballSha256 ||
      actual('TUI entry') !== 'bin/dsh-tui.js' || actual('DSH backend package version') !== tui.dshVersion.slice(4) ||
      axes.artifacts[0] !== 'tui-npm' || axes.versions[0] !== (targetId ? tui.hostVersion : tui.dshVersion) ||
      !isDeepStrictEqual(statement, {
        ...binding, hostVersion: tui.hostVersion, dshVersion: tui.dshVersion, packageName: TUI_PACKAGE_NAME,
        integrity: tuiIntegrity, entry: 'bin/dsh-tui.js',
        backend: { id: 'tui-dsh-backend', actual: tui.dshVersion.slice(4), result: 'pass' },
      })) throw new Error('invalid TUI npm entry or DSH backend receipt')
  } else {
    const job = jobs.find(row => row.name === windowsJob)
    const { system, lane, ...identity } = statement
    if (windows.runner !== 'windows-2025' || !job?.labels.includes(windows.runner) ||
      !isDeepStrictEqual(actual('Windows runner', true), {
        job: 's66', runId: scope.ciRunId, attempt: scope.ciAttempt, platform: 'win32',
        arch: runtime.cpuArch, osBuild: runtime.build, system,
      }) ||
      !isDeepStrictEqual(axes.platforms, ['win32']) || !/^Windows_NT 10\.0\.\d+$/u.test(runtime.build) ||
      !validText(system) || !/^(?:Microsoft )?Windows Server 2025(?: .*)?$/u.test(system) ||
      !isDeepStrictEqual(identity, {
        ...binding, runner: windows.runner, jobId: job.id, jobName: windowsJob,
        platform: 'win32', osBuild: runtime.build, cpuArch: runtime.cpuArch,
      })) throw new Error('invalid windows-2025 job or system receipt')
    if (caseId === 'ACC-PLAT-017') {
      const backend = axes.backends[0]
      const expected = backend === 'openssh' ? { name: 'B', entry: 'System32/OpenSSH/ssh.exe' }
        : backend === 'wsl-bridge' ? { name: 'C', wslVersion: 2 } : null
      const measured = actual('Windows initiator', true)
      if (!expected || !isDeepStrictEqual(lane, expected) || measured?.backend !== backend ||
        (backend === 'openssh' ? !isDeepStrictEqual(measured, { backend, entry: expected.entry })
          : !validText(measured.kernel) || !/^\d+\.\d+[\w.+-]*-microsoft-standard-WSL2$/iu.test(measured.kernel) ||
            !isDeepStrictEqual(measured, { backend, kernel: measured.kernel }))) throw new Error('invalid Windows initiator lane')
    } else if (lane !== undefined) throw new Error('unexpected Windows initiator lane')
  }
}

function verifyReceipts(review, rows, scope, data, receipts, jobs, root = process.cwd()) {
  // Read the frozen workflow value, never an environment override or a
  // receipt's own claim about which npm tarball was selected.
  const tuiTarballSha256 = rows.some(run => run.axes?.hosts?.[0] === 'tui')
    ? createRequire(import.meta.url)('yaml').parse(readBounded(join(root, '.github/workflows/ci.yml')))
      ?.jobs?.s66?.env?.DSH_CERT_TUI_SHA256 : undefined
  const byId = new Map(rows.map(run => [run.runId, run]))
  // B and C are independent executions. Compare claimed and sealed digests
  // together, even when a receipt tries to replace its original.
  const laneWitnesses = new Map()
  for (const slot of review.cases?.['ACC-PLAT-017']?.combinations ?? []) {
    if (slot.kind !== 'mandatory') continue
    const run = byId.get(slot.runId)
    if (!run || !validText(run.runtime.hostRun)) throw new Error('unbound Windows initiator lane')
    const backend = run.axes.backends[0]
    const claimed = validDigest(slot.receiptSha256) ? JSON.parse(data(slot.receiptSha256)).rawSha256 : undefined
    const originals = [claimed, run.evidenceSha256, ...(slot.observations ?? []).flatMap(row => [row.rawSha256, row.absenceSha256])]
    for (const key of [identityKey(run.runtime.hostRun.trim()), ...originals.filter(validDigest)]) {
      if (laneWitnesses.has(key) && laneWitnesses.get(key) !== backend) throw new Error('shared B/C observation')
      laneWitnesses.set(key, backend)
    }
  }
  for (const [id, item] of [...Object.entries(review.cases ?? {}), ...Object.entries(review.obligations ?? {})]) {
    if (item.evidenceSha256 !== undefined) data(item.evidenceSha256)
    for (const slot of item.combinations ?? []) {
      if (slot.kind !== 'mandatory') {
        if (slot.receiptSha256 !== undefined) throw new Error('unexpected unexecuted run receipt')
        const basis = data(slot.basisSha256)
        if (id === limitedHost && item.status === 'LIMITED') {
          const { source, finding, ...statement } = JSON.parse(basis)
          if (!validText(source) || !validText(finding) || !isDeepStrictEqual(statement, {
            scope, caseId: id, ruling: 'RDR-01', targetId: slot.targetId, axes: slot.axes, basis: slot.basis,
            reviewer: item.reviewer, followUp: item.followUp,
          })) throw new Error('invalid HOST-012 limitation receipt')
        } else if (mixedDesktop.has(id) || slot.basis === desktopBasis) {
          const { source, finding, ...statement } = JSON.parse(basis)
          if (!mixedDesktop.has(id) || !missingDesktop(slot) || !validText(source) || !validText(finding) ||
            !isDeepStrictEqual(statement, {
              scope, caseId: id, targetId: slot.targetId, axes: slot.axes, basis: slot.basis,
              reviewer: slot.reviewer, followUp: slot.followUp, status: 'NOT_RUN',
            })) throw new Error('invalid Linux Desktop exclusion receipt')
        }
        continue
      }
      const run = byId.get(slot.runId)
      if (!run || run.caseId !== id || slot.executor !== run.executor || slot.reviewer !== run.review.reviewer) {
        throw new Error('unbound execution or CI identity')
      }
      verifyRunReceipt(slot, run, receipts[id], scope, data, jobs, tuiTarballSha256)
      for (const obs of slot.observations ?? []) {
        const raw = data(obs.rawSha256)
        if (id === governance) verifyGovernanceLog(raw)
        if (obs.absenceSha256 !== undefined) data(obs.absenceSha256)
      }
    }
  }
}

// Only a digest supplied through a separate trusted channel can pin the
// review. The inventory attests externally verified identities and provenance,
// not signatures generated by this tool or by the executor.
export function readReview(file, digest, candidate, runs, certification, manifest) {
  const checked = verifyReview(file, digest, candidate,
    runs.map(run => ({ ...run, recordSha256: sha256(JSON.stringify(run)) })), historyDigest(runs), certification, manifest)
  if (checked && (candidate.spec !== undefined || candidate.obligationsSha256 !== undefined)) {
    throw new Error('formal review requires independent management through reconcile')
  }
  return checked?.review
}

// The external inventory is fixed before collection. Even if a reviewer
// and a decision both omit the same slot, the frozen projection still wins.
export function readStage6Inventory(body, root = process.cwd()) {
  const inventory = JSON.parse(body)
  assertStage6Scope(inventory, root)
  const trace = stage6ProductTrace(root)
  if (body !== JSON.stringify(trace.scope)) throw new Error('noncanonical Stage 6 inventory bytes')
  return trace
}

// Only isolated, non-candidate attachment inspections reuse the projection.
let attachmentReceipts

function verifyReview(file, digest, candidate, runs, historySha256, certification, manifest, cases, root) {
  if (!file && !digest) return
  const body = readBounded(file)
  if (sha256(body) !== digest) throw new Error('independent review digest mismatch')
  const review = JSON.parse(body)
  if (review.schema !== 1 || candidate.dirty || !isDeepStrictEqual(candidate, review.candidate) ||
    review.historySha256 !== historySha256) throw new Error('candidate or history mismatch')
  if (review.waivers?.length !== 0 || review.openIssues?.length !== 0) throw new Error('open issues or waivers')
  if (!Array.isArray(review.waivers) || !Array.isArray(review.openIssues)) throw new Error('missing issue inventory')
  const data = reviewAttachments(file)
  // readReview can also inspect individual attachments without a candidate
  // specification. Reconciliation always supplies the complete registry.
  const original = data(review.scopeSha256)
  const trace = cases || candidate.spec !== undefined || candidate.obligationsSha256 !== undefined
    ? readStage6Inventory(original, root) : undefined
  const inventory = trace?.scope ?? JSON.parse(original)
  const receipts = trace?.receipts ?? (attachmentReceipts ??= stage6ProductTrace().receipts)
  const jobs = verifyGateReceipt(review.ci, candidate, data)
  const scope = { candidate, historySha256, ciRunId: review.ci.runId, ciAttempt: review.ci.attempt,
    scopeSha256: review.scopeSha256, coverageSha256: review.ci.coverageSha256 }
  const ids = new Set(runs.filter(run => currentRun(run, candidate, review.ci)).map(run => run.runId))
  if (!ids.size) throw new Error('no evidence for this candidate and CI attempt')
  const rows = runs.filter(run => ids.has(run.revokes ?? run.runId))
  const coverage = verifyCoverageReceipt(review.ci, candidate, certification, manifest, rows, data, join(dirname(file), 'blobs'))
  const companions = readCompanions(review, rows, scope, data, receipts)
  const { executors, reviewers } = verifyIdentities(review, rows, scope, data, companions)
  verifyReceipts(review, rows, scope, data, receipts, jobs, root)
  const due = cases ?? Object.entries(inventory.cases ?? {}).map(([id, row]) => ({ id, evidence: { level: row.level } }))
  if (!verifyScope(inventory, due, review.cases, rows)) throw new Error('independent combination scope mismatch')
  return { review, receipts, coverage, executors, reviewers }
}

// The T inventory is independently reviewed before evidence collection.
// Compare the exact multiset of required slots, including named packages,
// not just the set of targets reached by some passing observation.
export function verifyScope(inventory, cases, decisions, runs) {
  if (inventory?.schema !== 1 || !inventory.cases || Array.isArray(inventory.cases) ||
    Object.keys(inventory.cases).length !== cases.length || !cases.length) return false
  const byId = new Map(runs.map(run => [run.runId, run]))
  for (const item of cases) {
    const required = inventory.cases[item.id]
    const decision = decisions?.[item.id]
    if (!required || !decision || required.level !== item.evidence.level || decision.level !== required.level ||
      !Array.isArray(required.combinations) || !required.combinations.length || !Array.isArray(decision.combinations) ||
      required.combinations.length !== decision.combinations.length) return false
    const remaining = [...required.combinations]
    for (const slot of decision.combinations) {
      const { kind, basis, targetId, axes, verificationClass, exclusionCode } = slot
      if (!validText(basis) || !['mandatory', 'optional', 'excluded'].includes(kind)) return false
      const actual = { kind, basis, targetId, axes }
      if (kind === 'mandatory') {
        const run = byId.get(slot.runId)
        if (run?.caseId !== item.id || !validText(run.runtime?.variant) || verificationClass !== run.verificationClass) return false
        Object.assign(actual, { verificationClass, variant: run.runtime.variant })
      } else if (exclusionCode !== undefined) actual.exclusionCode = exclusionCode
      const index = remaining.findIndex(entry => isDeepStrictEqual(actual, entry))
      if (index < 0) return false
      remaining.splice(index, 1)
    }
  }
  return true
}

export function limitedDecision(item, decision, records) {
  if (item.id !== limitedHost || item.evidence.level !== 'manual' || item.verification.assertions.length !== 3 ||
    decision?.level !== 'manual' || decision.status !== 'LIMITED' || decision.ruling !== 'RDR-01' ||
    !independent(decision.reviewer) || !validText(decision.followUp?.owner) || !validText(decision.followUp?.action) ||
    !isDeepStrictEqual(item.targets, ['CT-desktop-linux-rc5']) || !isDeepStrictEqual(item.applicability, limitedAxes) ||
    !Array.isArray(decision.combinations) || decision.combinations.length !== 1 ||
    records.some(row => row.caseId === limitedHost && row.currentCandidate !== false)) return false
  const [slot] = decision.combinations
  return validDigest(slot?.basisSha256) && isDeepStrictEqual(slot, {
    kind: 'excluded', targetId: 'CT-desktop-linux-rc5', axes: limitedAxes,
    basis: 'no-official-linux-desktop-artifact', basisSha256: slot.basisSha256,
  })
}

function verifyObservations(item, run, observations) {
  if (!Array.isArray(observations) || observations.length !== item.verification.assertions.length) return false
  for (const [i, assertion] of item.verification.assertions.entries()) {
    const actual = run.assertionObjects[i]
    const evidence = observations[i]
    if (evidence?.index !== i || actual.result !== 'pass' ||
      evidence.actualSha256 !== (actual.actual === undefined ? actual.actualSha256 : sha256(actual.actual)) ||
      !validDigest(evidence.rawSha256) || (assertion.kind === 'deny' && !validDigest(evidence.absenceSha256))) return false
  }
  return true
}

export function verifyCombinations(item, decision, runs, history, validAxes = decisionAxesValidator(process.cwd())) {
  if (item.id === limitedHost || decision?.status !== 'PASS' || decision.level !== item.evidence.level ||
    !Array.isArray(decision.combinations) || !decision.combinations.length) return false
  const shared = item.id === governance
  if (shared && (decision.level !== 'unit' || item.evidence.scope !== 'shared-logic' ||
    item.verification.assertions.length !== 2 || decision.combinations.length !== 1)) return false
  const exactHost = ['ACC-HOST-019', 'ACC-HOST-025'].includes(item.id)
  const missingModes = new Set(mixedDesktop.has(item.id) ? limitedAxes.modes : [])
  const witnesses = new Map()
  const matched = new Set()
  const declared = new Set(item.targets ?? [])
  const accounted = new Set()
  const assignments = new Map()
  const byId = new Map(runs.map(run => [run.runId, run]))
  const relevant = history.filter(row => row.currentCandidate !== false && row.status === 'PARTIAL')
  const current = new Set(relevant.map(row => row.runId))
  for (const slot of decision.combinations) {
    if (!validText(slot.basis) || (!shared && !validAxes(item, slot))) return false
    if (declared.size && !declared.has(slot.targetId)) return false
    const axes = shared ? [] : ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']
    if (!slot.axes || Object.keys(slot.axes).length !== axes.length || axes.some(key =>
      !Array.isArray(slot.axes[key]) || slot.axes[key].length !== 1 || !validText(slot.axes[key][0]))) return false
    const combination = JSON.stringify([slot.targetId, ...axes.map(key => slot.axes[key][0])])
    const variants = assignments.get(combination) ?? new Set()
    assignments.set(combination, variants)
    if (mixedDesktop.has(item.id) && (slot.targetId === 'CT-desktop-linux-rc5' || slot.kind !== 'mandatory')) {
      if (!missingDesktop(slot) || !missingModes.delete(slot.axes.modes[0])) return false
    } else if (slot.basis === desktopBasis) return false
    if (['excluded', 'optional'].includes(slot.kind)) {
      if (variants.size || slot.runId !== undefined || slot.observations !== undefined) return false
      variants.add('unexecuted')
      if (!exactHost) accounted.add(slot.targetId)
      continue
    }
    if (slot.kind !== 'mandatory' || matched.has(slot.runId)) return false
    const run = byId.get(slot.runId)
    if (!run || run.caseId !== item.id || run.review.status !== 'accepted' ||
      run.review.reviewer !== slot.reviewer || run.executor !== slot.executor ||
      !validProductMedia(run, item.evidence.level === 'packed' || item.evidence.requirements?.includes('artifact')) ||
      !independent(slot.executor) || !independent(slot.reviewer, slot.executor, run.entry, run.runtime.hostRun) ||
      run.targetId !== slot.targetId || !isDeepStrictEqual(run.axes, slot.axes) ||
      slot.verificationClass !== run.verificationClass || run.runtime.artifactSha256 !== slot.artifactSha256 ||
      !current.has(run.runId) || !verifyObservations(item, run, slot.observations)) return false
    if (shared ? !isGovernanceRun(run) : run.verificationClass === 'shared-logic') return false
    if (exactHost) {
      if (run.verificationClass !== 'host-runtime' || !validText(run.runtime.hostRun)) return false
      for (const witness of [identityKey(run.runtime.hostRun.trim()), run.evidenceSha256, ...slot.observations.flatMap(obs =>
        [obs.rawSha256, obs.absenceSha256].filter(validDigest))]) {
        if (witnesses.has(witness) && witnesses.get(witness) !== run.targetId) return false
        witnesses.set(witness, run.targetId)
      }
    }
    const variant = JSON.stringify([run.verificationClass, run.runtime.variant, run.runtime.artifactSha256 ?? null])
    if (variants.has('unexecuted') || variants.has(variant)) return false
    variants.add(variant)
    matched.add(run.runId)
    accounted.add(slot.targetId)
  }
  return !missingModes.size && matched.size > 0 && [...declared].every(id => accounted.has(id)) &&
    relevant.every(row => row.caseId !== item.id || matched.has(row.runId))
}

function currentRun(run, candidate, ci) {
  return run.testedCommit === candidate.commit && (!ci ||
    (run.runtime.ciRunId === ci.runId && run.runtime.ciAttempt === ci.attempt))
}

export function productHistory(runs, candidate, certification, ci) {
  const revoked = new Map(runs.filter(run => run.revokes).map(row => [row.revokes, row.runId]))
  const byId = new Map(runs.map(run => [run.runId, run]))
  return runs.map(row => {
    const run = row.revokes ? byId.get(row.revokes) : row
    const currentCandidate = currentRun(run, candidate, ci)
    const status = !currentCandidate || revoked.has(row.runId) || row.revokes
      ? 'UNVERIFIED' : assessRun(run, candidate, certification)
    return {
      caseId: run.caseId, runId: row.runId, retryOf: row.retryOf, correctionOf: row.correctionOf,
      revokedBy: revoked.get(row.runId), revokes: row.revokes, reason: row.reason, target: run.targetId, axes: run.axes,
      testedCommit: run.testedCommit, ciRunId: run.runtime.ciRunId, ciAttempt: run.runtime.ciAttempt,
      executor: row.executor, reviewer: row.review.reviewer, review: row.review.status,
      evidence: row.evidenceSha256 ?? row.reportSha256, currentCandidate, status,
    }
  })
}

// Only a reviewed same-combination retry can resolve its own ancestors.
// checkEvidence validates ordering and identities before this projection.
function openHistory(records) {
  records = records.filter(row => !row.revokes && row.currentCandidate !== false)
  const resolved = new Set()
  for (const row of [...records].reverse()) {
    if ((row.status === 'PARTIAL' || resolved.has(row.runId)) && row.retryOf) resolved.add(row.retryOf)
  }
  return records.filter(row => !resolved.has(row.runId))
}

export function outstandingHistory(records) {
  const open = openHistory(records)
  if (open.some(row => row.status === 'FAIL')) return 'FAIL'
  if (open.some(row => row.status === 'UNVERIFIED')) return 'UNVERIFIED'
  return undefined
}

// Retain individual observations even when a different assertion failed.
// Only a reviewed case can carry PASS. Superseded observations stay visible.
export function assertionReport(item, status, records, byId) {
  if (status === 'LIMITED') status = 'NOT_RUN'
  const open = new Set(openHistory(records).map(row => row.runId))
  return item.verification.assertions.map((assertion, index) => {
    const observations = records.filter(row => !row.revokes).map(row => {
      const actual = byId.get(row.runId).assertionObjects[index]
      return { runId: row.runId, result: actual.result, actualSha256: actual.actual === undefined ? actual.actualSha256 : sha256(actual.actual),
        current: open.has(row.runId), runStatus: row.status }
    })
    const current = observations.filter(row => row.current)
    const result = current.some(row => row.runStatus === 'FAIL' && row.result === 'fail') ? 'FAIL'
      : status === 'FAIL' ? current.some(row => row.runStatus === 'PARTIAL') ? 'PARTIAL' : 'UNVERIFIED'
        : status
    return { index, ...assertion, status: result, observations }
  })
}

// Bind the observed graph to the clean pair, including the archive bytes,
// source tree and build metafiles. This does not attest to process execution.
export async function candidatePair(root, candidate, graph) {
  const engineering = join(root, '.engineering')
  if (candidate.dirty || graph.status !== 'PASS') return { artifacts: { status: 'NOT_RUN' }, manifest: null }
  const select = () => currentDualManifest(root, process.env, file => Buffer.from(readBounded(file)))
  const active = select()
  if (!active) return { artifacts: { status: 'NOT_RUN' }, manifest: null }
  const { dir: pair, manifest } = active
  const { key } = manifest.build
  const source = manifest.provenance?.source
  if (!source || source.commit !== candidate.commit || source.tree !== candidate.tree ||
    source.complete !== true || source.dirty !== false || manifest.isolation?.ok !== true) return { artifacts: { status: 'UNVERIFIED' }, manifest: null }
  // Accept only the writer's unambiguous pair after checking the active key.
  if (['artifacts', 'outputs', 'key', 'buildKey', 'libDigest', 'inputDigest'].some(field => Object.hasOwn(manifest, field)) ||
    !Array.isArray(manifest.packages) || manifest.packages.length !== 2 ||
    !CERTIFICATION_ARTIFACTS.every((name, index) => manifest.packages.some(row =>
      row?.name === name && row.tarball === ['scoped.tgz', 'alias.tgz'][index] && /^[a-f0-9]{64}$/u.test(row.sha256))) ||
    !['libDigest', 'inputDigest'].every(field => validDigest(manifest.build[field]))) {
    throw new Error('ambiguous or mismatched candidate manifest')
  }
  const scoped = join(pair, 'scoped.tgz')
  const alias = join(pair, 'alias.tgz')
  if (![scoped, alias].every(file => lstatSync(file).isFile())) throw new Error('invalid package media')
  await verifyArtifactPair(scoped, alias, { root, manifest, requireManifest: true, requireMetafiles: true })
  const host = JSON.parse(readBounded(join(engineering, 'metafile', 'host.json')))
  if (authorityGraph(host).digest !== graph.digest) throw new Error('host graph changed during verification')
  if (!isDeepStrictEqual(active, select())) throw new Error('active candidate pair changed during verification')
  const verified = normalizeDualManifest(pair, manifest)
  return { manifest: verified, artifacts: { status: 'PASS', key, graph: graph.digest,
    archives: verified.artifacts.map(row => row.tarballSha256) } }
}

export async function verifyProductArtifacts(root, candidate, graph) {
  return (await candidatePair(root, candidate, graph)).artifacts
}

export function obligationStatus(id, decision, linked) {
  if (!validDigest(decision?.evidenceSha256)) return 'UNVERIFIED'
  const due = linked.filter(row => row.stage !== 'release')
  if (decision.status === 'PASS' && due.every(row => row.status === 'PASS')) return 'PASS'
  if (['VOR-08', 'CD-A05'].includes(id) && decision.status === 'LIMITED' &&
    decision.ruling === 'RDR-01' && decision.limitedBy === limitedHost && due.some(row => row.id === limitedHost) &&
    due.every(row => row.status === (row.id === limitedHost ? 'LIMITED' : 'PASS'))) return 'LIMITED'
  return 'UNVERIFIED'
}

export async function reconcile(root = process.cwd(), file, digest, management = {}) {
  root = candidateCheckout(root)
  // Pin the external port before opening the candidate pair asynchronously.
  const managedSource = file && digest ? bindManagedSource(management) : undefined
  const evidenceDirectory = management.evidenceDirectory
  managedSource?.inspectManagedEvidence()
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const candidate = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    dirty: Boolean(git('status', '--porcelain', '--untracked-files=all')), spec: frozenAcceptanceDigest(root).digest,
    obligationsSha256: sha256(readFileSync(join(root, 'scripts/acceptance/obligations.json'))) }
  if (managedSource) assertManagedCandidate(root, candidate.commit, candidate.tree)
  const registry = loadRegistry(root)
  const { cases, obligations: { obligations } } = registry
  const counts = partition(cases)
  const matrix = expandMatrix({ ...registry, root })
  const errors = [...validateAcceptance({ ...registry, root }).errors, ...validateStage6({ root }), ...matrix.errors]
  if (errors.length) throw new Error(errors[0].message ?? errors[0])
  if (matrix.expansions.length !== 6150 || obligations.length !== 228) throw new Error('matrix or obligation denominator drift')
  const graphPath = join(root, '.engineering/metafile/host.json')
  const graph = authorityGraph(existsSync(graphPath) ? JSON.parse(readBounded(graphPath)) : null)
  const { artifacts, manifest } = await candidatePair(root, candidate, graph)
  const certification = checkCertificationRegistry(root, { profile, specCommit: candidate.commit, manifest })
  if (certification.targets !== 11 || certification.requirements !== 215) throw new Error('profile drift')
  const { runs, historySha256 } = verifiedProductHistory({ root })
  const checked = verifyReview(file, digest, candidate, runs, historySha256, certification, manifest,
    cases.filter(item => item.verification.implementation_stage === 'stage-6'), root)
  const review = checked?.review
  const managedIndexSha256 = checked
    ? await verifyManagedCoverage(root, candidate, checked, { managedSource, evidenceDirectory }) : null
  const receipts = checked?.receipts ?? stage6ProductTrace(root).receipts
  const history = productHistory(runs, candidate, certification, review?.ci)
  const validAxes = decisionAxesValidator(root)
  const byId = new Map(runs.map(run => [run.runId, run]))
  const detail = cases.map(item => {
    const stage = item.verification.implementation_stage
    const records = history.filter(run => run.caseId === item.id)
    const outstanding = outstandingHistory(records)
    const decision = review?.cases?.[item.id]
    const current = records.filter(row => row.currentCandidate)
    const status = outstanding ?? (stage === 'stage-6' && limitedDecision(item, decision, records) ? 'LIMITED'
      : stage === 'stage-6' && verifyCombinations(item, decision, runs, history, validAxes) ? 'PASS'
        : ['ci', '5f'].includes(stage) && decision?.status === 'PASS' && validDigest(decision.evidenceSha256) ? 'PASS'
          : current.some(run => run.status === 'PARTIAL') ? 'PARTIAL'
            : current.length || stage === '5f' ? 'UNVERIFIED' : 'NOT_RUN')
    const notes = receipts[item.id]
    return { id: item.id, stage, status, level: item.evidence.level, tests: item.evidence.tests,
      ...(notes?.length ? { receipts: notes.map(note => ({
        status: status === 'PASS' ? 'PASS' : current.length ? 'UNVERIFIED' : 'NOT_RUN', ...note,
      })) } : {}),
      applicability: item.applicability, preconditions: item.verification.preconditions,
      ...(status === 'LIMITED' ? { limitation: decision } : {}),
      ...(mixedDesktop.has(item.id) && status === 'PASS'
        ? { exclusions: decision.combinations.filter(slot => slot.kind === 'excluded') } : {}),
      ...(item.id === governance ? { governanceOnly: true } : {}),
      assertions: assertionReport(item, status, records, byId),
      refs: ['deltas', 'invariants', 'requirements', 'obligations', 'x_items'].flatMap(key => item[key] ?? []) }
  })
  const links = obligations.map(({ id, kind }) => {
    const linked = detail.filter(item => item.refs.includes(id))
    const decision = review?.obligations?.[id]
    return { id, kind, cases: linked.map(row => row.id), status: obligationStatus(id, decision, linked) }
  })
  const blockers = []
  if (artifacts.status !== 'PASS') blockers.push('candidate-artifact-provenance')
  if (graph.status !== 'PASS' || graph.digest !== review?.hostGraphDigest) blockers.push('authority-production-wiring')
  if (candidate.dirty) blockers.push('working-tree')
  if (!certification.certification) blockers.push('rc5-certification')
  if (!managedIndexSha256) blockers.push('independent-management-source')
  if (detail.some(item => item.stage === 'stage-6' && item.status === 'NOT_RUN')) blockers.push('missing-product-runs')
  if (!review) blockers.push('independent-combination-review', 'same-commit-ci-and-review-receipts')
  if (detail.some(row => row.stage !== 'release' && !['PASS', 'LIMITED'].includes(row.status))) blockers.push('incomplete-acceptance')
  if (links.some(row => !['PASS', 'LIMITED'].includes(row.status))) blockers.push('unverified-obligations')
  const failed = detail.some(item => ['stage-6', 'ci'].includes(item.stage) && item.status === 'FAIL')
  return { schema: 1, candidate, graph, artifacts, counts, status: failed ? 'FAIL' : blockers.length ? 'BLOCKED' : 'PASS', blockers,
    historySha256,
    certification: { profile, managedIndexSha256, certified: certification.certified, covered: certification.covered, targets: certification.verdicts },
    history, cases: detail, obligations: links, expansions: matrix.expansions }
}

// Preserve the public registry and design denominators. Runtime identities,
// narrative review material and local build inputs stay with the manager.
function publicProductReport(report) {
  const { graph, history, cases } = report
  return {
    ...report,
    graph: { status: graph.status, digest: graph.digest, missing: graph.missing, fixtureCount: graph.fixtures?.length },
    history: history.map(({ caseId, runId, evidence, currentCandidate, status }) =>
      ({ caseId, runSha256: sha256(runId), evidence, currentCandidate, status })),
    cases: cases.map(({ id, stage, status, level, refs, assertions }) => ({
      id, stage, status, level, refs,
      assertions: assertions.map(({ index, status, observations }) => ({
        index, status, observations: observations.map(({ runId, result, actualSha256, current, runStatus }) =>
          ({ runSha256: sha256(runId), result, actualSha256, current, runStatus })),
      })),
    })),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await reconcile(process.cwd(), process.argv[2], process.argv[3])
    console.log(JSON.stringify(publicProductReport(report)))
    if (report.status !== 'PASS') process.exitCode = 1
  } catch {
    console.error(JSON.stringify({ status: 'FAIL', error: 'product-reconciliation-failed' }))
    process.exitCode = 1
  }
}
