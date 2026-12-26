/** Candidate reconciliation. Stage exits and design coverage never sign product acceptance. */
import { computeMetafileDigest } from './lib/build-metafile.mjs'
import { verifyArtifactPair } from './lib/artifact-parity.mjs'
import { isDeepStrictEqual } from 'node:util'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadRegistry, validateAcceptance, validateStage6 } from './check-acceptance.mjs'
import { decisionAxesValidator, readBounded, verifiedEvidenceRuns, sha256 } from './lib/acceptance-evidence.mjs'
import { expandMatrix } from './lib/acceptance-matrix.mjs'
import { CERTIFICATION_ARTIFACTS, checkCertificationRegistry, normalizeDualManifest } from './lib/certification.mjs'
import { frozenAcceptanceDigest } from './lib/certification-profile.mjs'

const denominators = { '5f': [12, 26], 'stage-6': [246, 917], ci: [22, 66], release: [7, 21] }
const profile = 'dsh-0.2.2-rc.5'

// A non-empty reachable module is necessary, never sufficient. Side-effect
// imports and re-export barrels alone must not satisfy a production handoff.
export function authorityGraph(meta) {
  const required = ['authority/src/owner', 'authority/src/follower', 'adapters/src/ipc/transport',
    'adapters/src/sqlite/store', 'distribution/src/bootstrap'].map(id => 'packages/' + id + '.ts')
  if (!meta) return { status: 'NOT_RUN', missing: required }
  if (meta.face !== 'host' || meta.schema !== 1 || !meta.entries.registry) throw new Error('invalid host graph')
  if (typeof meta.digest !== 'string' || computeMetafileDigest(meta) !== meta.digest) throw new Error('invalid host graph digest')
  const reachable = new Set([meta.entries.registry.file])
  for (const file of reachable) {
    const chunk = meta.chunks[file]
    if (!chunk) throw new Error('missing host chunk')
    for (const edge of [...chunk.imports, ...chunk.dynamicImports]) {
      if (Object.hasOwn(meta.chunks, edge)) reachable.add(edge)
    }
  }
  const modules = required.map(id => ({ id, chunks: meta.modules
    .filter(row => row.id === id && row.renderedLength > 0 && reachable.has(row.chunk))
    .map(row => row.chunk) }))
  const missing = modules.filter(row => !row.chunks.length).map(row => row.id)
  return { status: missing.length ? 'FAIL' : 'PASS', digest: meta.digest, modules, missing }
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
      run.runtime.testedTree !== candidate.tree || run.fixture || run.verificationClass === 'shared-logic') return 'UNVERIFIED'
  if (run.runtime.artifactSha256 && !certification.artifactManifest?.artifacts.some(artifact =>
    artifact.name === run.runtime.variant && artifact.tarballSha256 === run.runtime.artifactSha256)) return 'UNVERIFIED'
  // Certification and product applicability are distinct. checkEvidence has
  // already verified the exact target even for non-profile regression cases.
  if (run.stage !== 'stage-6' && run.stage !== 'ci') return 'UNVERIFIED'
  if (run.assertionObjects.some(a => a.result === 'fail')) return 'FAIL'
  if (run.review.status !== 'accepted' || run.review.reviewer === run.entry) return 'UNVERIFIED'
  return 'PARTIAL' // One reviewed run does not establish the completeness of the required combinations.
}

// A digest supplied by the independent reviewer through a separate trusted
// channel pins the review. A hash found inside the archive is never trusted.
export function readReview(file, digest, candidate, runs) {
  if (!file && !digest) return
  const body = readBounded(file)
  if (sha256(body) !== digest) throw new Error('independent review digest mismatch')
  const review = JSON.parse(body)
  if (review.schema !== 1 || candidate.dirty || !isDeepStrictEqual(candidate, review.candidate)
    || review.historySha256 !== sha256(JSON.stringify(runs))) throw new Error('candidate or history mismatch')
  if (review.waivers?.length !== 0 || review.openIssues?.length !== 0) throw new Error('open issues or waivers')
  if (!Array.isArray(review.waivers) || !Array.isArray(review.openIssues)) throw new Error('missing issue inventory')
  const executors = new Set(runs.flatMap(run => [run.entry, run.runtime.hostRun]))
  for (const item of Object.values(review.cases ?? {})) {
    for (const slot of item.combinations ?? []) if (slot.executor) executors.add(slot.executor)
  }
  for (const run of runs) {
    if (run.review.status === 'accepted' && executors.has(run.review.reviewer)) throw new Error('executor cannot review evidence')
  }
  const checked = new Set()
  const dir = join(dirname(file), 'blobs')
  function verifyBlob(hash) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) throw new Error('invalid review attachment digest')
    if (checked.has(hash)) return
    const path = join(dir, hash)
    if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) throw new Error('invalid review attachment')
    const data = readBounded(path)
    if (!data.trim() || sha256(data) !== hash) throw new Error('review attachment mismatch')
    checked.add(hash)
  }
  for (const item of [...Object.values(review.cases ?? {}), ...Object.values(review.obligations ?? {})]) {
    if (item.evidenceSha256 !== undefined) verifyBlob(item.evidenceSha256)
    for (const slot of item.combinations ?? []) {
      if (slot.kind !== 'mandatory') verifyBlob(slot.basisSha256)
      for (const obs of slot.observations ?? []) {
        verifyBlob(obs.rawSha256)
        if (obs.absenceSha256 !== undefined) verifyBlob(obs.absenceSha256)
      }
    }
  }
  for (const domain of ['architecture', 'security', 'hosts', 'evidence']) {
    const receipt = review.reviews?.[domain]
    verifyBlob(receipt?.reportSha256)
    if (receipt?.status !== 'PASS' || typeof receipt.reviewer !== 'string' || !receipt.reviewer.trim()
      || receipt.reviewer !== receipt.reviewer.trim() || executors.has(receipt.reviewer) || ['fixture', 'self'].includes(receipt.reviewer.toLowerCase()) || !/^[a-f0-9]{64}$/u.test(receipt.reportSha256)) throw new Error('missing independent review: ' + domain)
  }
  if (review.ci?.commit !== candidate.commit || review.ci?.tree !== candidate.tree ||
    review.ci?.gate !== 'success' || !/^[1-9][0-9]+$/u.test(review.ci?.runId)) throw new Error('invalid same-commit gate')
  verifyBlob(review.ci.evidenceSha256)
  const ci = JSON.parse(readBounded(join(dir, review.ci.evidenceSha256)))
  if (String(ci.databaseId) !== String(review.ci.runId) || ci.headSha !== candidate.commit ||
      ci.workflowName !== 'CI' || ci.conclusion !== 'success' ||
      !Array.isArray(ci.jobs) || ci.jobs.filter(job => job.name === 'gate').length !== 1 ||
      ci.jobs.find(job => job.name === 'gate').conclusion !== 'success') throw new Error('CI gate receipt mismatch')
  return review
}

export function verifyCombinations(item, decision, runs, history, validAxes = decisionAxesValidator(process.cwd())) {
  if (decision?.status !== 'PASS') return false
  if (decision?.level !== item.evidence.level || !Array.isArray(decision.combinations) || !decision.combinations.length) return false
  const matched = new Set()
  const declared = new Set(item.targets ?? [])
  const accounted = new Set()
  const assignments = new Map()
  for (const slot of decision.combinations) {
    if (!slot.basis?.trim() || !validAxes(item, slot)) return false
    if (declared.size && !declared.has(slot.targetId)) return false
    const axes = ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']
    if (!slot.axes || Object.keys(slot.axes).length !== axes.length || axes.some(key =>
      !Array.isArray(slot.axes[key]) || slot.axes[key].length !== 1 ||
      typeof slot.axes[key][0] !== 'string' || !slot.axes[key][0].trim())) return false
    const combination = JSON.stringify([slot.targetId, ...axes.map(key => slot.axes[key][0])])
    const variants = assignments.get(combination) ?? new Set()
    assignments.set(combination, variants)
    accounted.add(slot.targetId)
    if (['excluded', 'optional'].includes(slot.kind)) {
      if (variants.size || slot.runId !== undefined || slot.observations !== undefined) return false
      variants.add('unexecuted')
      continue
    }
    if (slot.kind !== 'mandatory' || matched.has(slot.runId)) return false
    if ([slot.executor, slot.reviewer].some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) return false
    const run = runs.find(row => row.runId === slot.runId)
    if (!run || run.caseId !== item.id || run.review.reviewer !== slot.reviewer ||
      run.entry === slot.reviewer || slot.executor === slot.reviewer || !slot.executor?.trim() ||
      run.targetId !== slot.targetId || !isDeepStrictEqual(run.axes, slot.axes) ||
      slot.verificationClass !== run.verificationClass || run.runtime.artifactSha256 !== slot.artifactSha256 ||
      history.find(row => row.runId === slot.runId)?.status !== 'PARTIAL') return false
    const variant = JSON.stringify([run.verificationClass, run.runtime.variant, run.runtime.artifactSha256 ?? null])
    if (variants.has('unexecuted') || variants.has(variant)) return false
    variants.add(variant)
    if (!Array.isArray(slot.observations) || slot.observations.length !== item.verification.assertions.length) return false
    for (const [i, assertion] of item.verification.assertions.entries()) {
      const evidence = slot.observations[i]
      if (evidence?.index !== i || evidence.actualSha256 !== sha256(run.assertionObjects[i].actual)
        || !/^[a-f0-9]{64}$/u.test(evidence.rawSha256)
        || (assertion.kind === 'deny' && !/^[a-f0-9]{64}$/u.test(evidence.absenceSha256))) return false
    }
    matched.add(run.runId)
  }
  return matched.size > 0 && [...declared].every(id => accounted.has(id)) &&
    history.every(row => row.caseId !== item.id || row.status !== 'PARTIAL' || matched.has(row.runId))
}

// Only a reviewed same-combination retry can resolve its own ancestors.
// checkEvidence validates ordering and identities before this projection.
function openHistory(records) {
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
  const open = new Set(openHistory(records).map(row => row.runId))
  return item.verification.assertions.map((assertion, index) => {
    const observations = records.map(row => {
      const actual = byId.get(row.runId).assertionObjects[index]
      return { runId: row.runId, result: actual.result, actualSha256: sha256(actual.actual),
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
  const build = join(engineering, 'build.json')
  if (!existsSync(build) || candidate.dirty || graph.status !== 'PASS') return { artifacts: { status: 'NOT_RUN' }, manifest: null }
  const current = JSON.parse(readBounded(build))
  const { key } = current
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/u.test(key)) throw new Error('invalid build key')
  const pair = join(engineering, 'artifacts', 'dual', key)
  const path = join(pair, 'manifest.json')
  if (!existsSync(path)) return { artifacts: { status: 'NOT_RUN' }, manifest: null }
  const manifest = JSON.parse(readBounded(path))
  const source = manifest.provenance?.source
  if (manifest.build?.key !== key || !source || source.commit !== candidate.commit || source.tree !== candidate.tree ||
    source.complete !== true || source.dirty !== false || manifest.isolation?.ok !== true) return { artifacts: { status: 'UNVERIFIED' }, manifest: null }
  // Accept only the writer's unambiguous pair. The generic reader also
  // handles older shapes whose alternate keys could shadow verified data.
  if (['artifacts', 'outputs', 'key', 'buildKey', 'libDigest', 'inputDigest'].some(field => Object.hasOwn(manifest, field)) ||
    !Array.isArray(manifest.packages) || manifest.packages.length !== 2 ||
    !CERTIFICATION_ARTIFACTS.every((name, index) => manifest.packages.some(row =>
      row?.name === name && row.tarball === ['scoped.tgz', 'alias.tgz'][index] && /^[a-f0-9]{64}$/u.test(row.sha256))) ||
    !['libDigest', 'inputDigest'].every(field => /^[a-f0-9]{64}$/u.test(current[field]) &&
      current[field] === manifest.build[field])) throw new Error('ambiguous or mismatched candidate manifest')
  const scoped = join(pair, 'scoped.tgz')
  const alias = join(pair, 'alias.tgz')
  if (![scoped, alias].every(file => lstatSync(file).isFile())) throw new Error('invalid package media')
  await verifyArtifactPair(scoped, alias, { root, manifest, requireManifest: true, requireMetafiles: true })
  const host = JSON.parse(readBounded(join(engineering, 'metafile', 'host.json')))
  if (authorityGraph(host).digest !== graph.digest) throw new Error('host graph changed during verification')
  const verified = normalizeDualManifest(pair, manifest)
  return { manifest: verified, artifacts: { status: 'PASS', key, graph: graph.digest,
    archives: verified.artifacts.map(row => row.tarballSha256) } }
}

export async function verifyProductArtifacts(root, candidate, graph) {
  return (await candidatePair(root, candidate, graph)).artifacts
}

export async function reconcile(root = process.cwd(), file, digest) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
  const candidate = { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    dirty: Boolean(git('status', '--porcelain', '--untracked-files=all')), spec: frozenAcceptanceDigest(root).digest,
    obligationsSha256: sha256(readFileSync(join(root, 'scripts/acceptance/obligations.json'))) }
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
  const runs = verifiedEvidenceRuns({ root })
  const review = readReview(file, digest, candidate, runs)
  const history = runs.map(run => ({
    caseId: run.caseId, runId: run.runId, retryOf: run.retryOf, target: run.targetId, axes: run.axes,
    review: run.review.status, evidence: run.evidenceSha256, status: assessRun(run, candidate, certification),
  }))
  const validAxes = decisionAxesValidator(root)
  const byId = new Map(runs.map(run => [run.runId, run]))
  const detail = cases.map(item => {
    const stage = item.verification.implementation_stage
    const records = history.filter(run => run.caseId === item.id)
    const outstanding = outstandingHistory(records)
    const status = outstanding ?? (review && stage === 'stage-6' && verifyCombinations(item, review.cases?.[item.id], runs, history, validAxes) ? 'PASS'
      : review && ['ci', '5f'].includes(stage) && review.cases?.[item.id]?.status === 'PASS'
        && /^[a-f0-9]{64}$/u.test(review.cases[item.id].evidenceSha256) ? 'PASS'
      : records.some(run => run.status === 'PARTIAL') ? 'PARTIAL'
        : records.length || stage === '5f' ? 'UNVERIFIED' : 'NOT_RUN')
    return { id: item.id, stage, status, level: item.evidence.level, tests: item.evidence.tests,
      applicability: item.applicability, preconditions: item.verification.preconditions,
      assertions: assertionReport(item, status, records, byId),
      refs: ['deltas', 'invariants', 'requirements', 'obligations', 'x_items'].flatMap(key => item[key] ?? []) }
  })
  const links = obligations.map(({ id, kind }) => ({
    id, kind, cases: detail.filter(item => item.refs.includes(id)).map(item => item.id),
    status: review?.obligations?.[id]?.status === 'PASS' && /^[a-f0-9]{64}$/u.test(review.obligations[id].evidenceSha256)
      && detail.filter(row => row.refs.includes(id) && row.stage !== 'release').every(row => row.status === 'PASS') ? 'PASS' : 'UNVERIFIED',
  }))
  const blockers = []
  if (artifacts.status !== 'PASS') blockers.push('candidate-artifact-provenance')
  if (graph.status !== 'PASS' || graph.digest !== review?.hostGraphDigest) blockers.push('authority-production-wiring')
  if (candidate.dirty) blockers.push('working-tree')
  if (!certification.certification) blockers.push('rc5-certification')
  if (detail.some(item => item.stage === 'stage-6' && item.status === 'NOT_RUN')) blockers.push('missing-product-runs')
  if (!review) blockers.push('independent-combination-review', 'same-commit-ci-and-review-receipts')
  if (detail.some(row => row.stage !== 'release' && row.status !== 'PASS')) blockers.push('incomplete-acceptance')
  if (links.some(row => row.status !== 'PASS')) blockers.push('unverified-obligations')
  const failed = detail.some(item => ['stage-6', 'ci'].includes(item.stage) && item.status === 'FAIL')
  return { schema: 1, candidate, graph, artifacts, counts, status: failed ? 'FAIL' : blockers.length ? 'BLOCKED' : 'PASS', blockers,
    historySha256: sha256(JSON.stringify(runs)),
    certification: { profile, certified: certification.certified, covered: certification.covered, targets: certification.verdicts },
    history, cases: detail, obligations: links, expansions: matrix.expansions }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await reconcile(process.cwd(), process.argv[2], process.argv[3])
    console.log(JSON.stringify(report))
    if (report.status !== 'PASS') process.exitCode = 1
  } catch (error) {
    console.error(JSON.stringify({ status: 'FAIL', error: error.message }))
    process.exitCode = 1
  }
}
