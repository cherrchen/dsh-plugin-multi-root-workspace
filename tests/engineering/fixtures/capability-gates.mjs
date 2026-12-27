/**
 * Isolated inputs for the explicit --input CLI only. They have no sealed
 * run, trusted management provider or authority to certify a real target.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTIVE_CAPABILITIES, MANDATORY_CAPABILITIES, buildCatalog, digestReport, stableId } from '../../../scripts/lib/capability-catalog.mjs'

export function gateExample() {
  const context = stableId('gate-test-context')
  const evidenceId = stableId('gate-test-evidence')
  const allow = stableId('gate-test-allow')
  const deny = stableId('gate-test-deny')
  const revision = '1'.repeat(40)
  const caps = [...MANDATORY_CAPABILITIES, 'files.local', 'skills.route']
  const artifact = {
    tarball: 'a'.repeat(64), core: 'b'.repeat(64), adapter: 'c'.repeat(64),
    provider: 'd'.repeat(64), runtime: 'e'.repeat(64),
  }
  const machine = {
    id: context, host: 'web', mode: 'native', os: 'linux', osBuild: 'fixture', arch: 'x64',
    dsh: '0.2.2-rc.5', hostVersion: '0.2.2-rc.5', node: '24.9.0', abi: '137',
    packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: '0.1.0',
    source: 'verified', ...artifact,
  }
  const report = {
    testedCommit: revision, specContext: 'stage-6', contexts: [context], caps, artifact,
    host: machine.host, os: machine.os, mode: machine.mode, result: 'pass',
    cases: [{ id: allow, result: 'pass' }],
    negative: [{ id: deny, result: 'pass', code: 'capability-missing', observedAbsent: true }],
    markers: [{ name: 'no-write-marker', ok: true }],
  }
  const evidence = {
    id: evidenceId, report: digestReport(report), revision, contexts: [context], caps,
    scope: 'native', cases: [allow], negative: [deny], result: 'pass',
  }
  const catalog = buildCatalog({ contexts: [machine], evidence: [evidence] })
  const conditional = catalog.rules.find(rule => rule.cap === 'skills.route')
  conditional.verdict = {
    status: 'CONDITIONAL', evidence: [evidenceId],
    when: { fact: 'dispatch.known', equals: true }, otherwise: 'dispatch unknown',
  }
  const statuses = Object.fromEntries(ACTIVE_CAPABILITIES.map(cap => [
    cap, cap === 'skills.route' ? 'CONDITIONAL' : caps.includes(cap) ? 'SUPPORTED' : 'UNVERIFIED',
  ]))
  const input = {
    targets: [{ id: 'CT-web-linux-rc5', platform: 'linux', host: 'web', dshVersion: 'dsh-0.2.2-rc.5', artifact: 'dsh', modes: ['native'], backends: [] }],
    entries: ['skills', 'files'], callGraph: { files: ['files.local'], skills: ['skills.route'] },
    docs: { ...statuses }, ui: { ...statuses }, runtime: { [context]: { ...statuses } },
    facts: { 'dispatch.known': true }, expectedReports: { [evidenceId]: report },
  }
  return { catalog, input, context, evidence, report, conditional }
}

// Each context owns its rules and proof. Only the first dispatch promise changes.
export function dependencyExample() {
  const example = gateExample()
  const { context, catalog, report, evidence, input } = example
  const second = stableId('second-context')
  const id = stableId('second-evidence')
  const otherReport = { ...structuredClone(report), contexts: [second] }
  catalog.contexts.push({ ...catalog.contexts[0], id: second, osBuild: 'fixture-2' })
  catalog.evidence.push({ ...structuredClone(evidence), id, contexts: [second], report: digestReport(otherReport) })
  for (const source of [...catalog.rules]) {
    const rule = structuredClone(source)
    rule.id = stableId('second-' + source.id)
    rule.contexts = [second]
    if (rule.verdict.evidence) rule.verdict.evidence = [id]
    catalog.rules.push(rule)
  }
  input.runtime[second] = { ...input.runtime[context] }
  input.expectedReports[id] = otherReport
  const baseline = Object.fromEntries(Object.entries(input.runtime).flatMap(([key, entries]) =>
    Object.entries(entries).map(([cap, status]) => [key + ':' + cap, status])))
  baseline[context + ':dispatch.bound'] = 'UNVERIFIED'
  const approvedChanges = [{ key: context + ':dispatch.bound', change: 'widening', decision: 'fixture-origin' }]
  Object.assign(input, { baseline, approvedChanges, dependencyGraph: { 'files.local': ['dispatch.bound'] } })
  return { ...example, second, baseline, approvedChanges }
}

// Keep the other assertions separate, so only files.local changes its evidence reference.
export function relabeledExample() {
  const example = gateExample()
  const { catalog, report, evidence, input, context } = example
  const localReport = { ...structuredClone(report), caps: ['files.local'] }
  report.caps = report.caps.filter(cap => cap !== 'files.local')
  evidence.caps = [...report.caps]
  evidence.report = digestReport(report)
  const proof = {
    ...structuredClone(evidence), id: stableId('old-local'), caps: localReport.caps, report: digestReport(localReport),
  }
  catalog.evidence.push(proof)
  const rule = catalog.rules.find(item => item.cap === 'files.local')
  rule.verdict.evidence = [proof.id]
  const baseline = structuredClone(catalog)
  proof.id = stableId('new-local')
  rule.verdict.evidence = [proof.id]
  input.expectedReports[proof.id] = localReport
  const approvedChanges = [
    { key: context + ':files.local', change: 'evidence', decision: 'fixture-reference' },
    { key: evidence.id, change: 'reuse', decision: 'fixture-other' },
  ]
  Object.assign(input, { baseline, approvedChanges })
  return { ...example, proof, baseline, approvedChanges }
}

export function runGateCommand(example, { command = 'check', raw = JSON.stringify(example.catalog), missing = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'capability-gates-'))
  try {
    const catalog = join(root, 'catalog.json')
    const input = join(root, 'input.json')
    if (!missing) writeFileSync(catalog, raw)
    writeFileSync(input, JSON.stringify(example.input))
    const result = spawnSync(process.execPath, [
      'scripts/check-capabilities.mjs', command, '--catalog', catalog, '--input', input, '--json',
    ], { encoding: 'utf8', timeout: 20_000 })
    if (result.error) throw result.error
    if (result.signal || !result.stdout) throw new Error('Capability check terminated without a JSON result')
    return { exit: result.status, result: JSON.parse(result.stdout) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
