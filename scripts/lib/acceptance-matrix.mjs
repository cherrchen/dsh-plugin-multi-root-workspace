import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gitTree, HISTORICAL_COMMIT } from './acceptance-migration.mjs'

const AXES = ['modes', 'hosts', 'platforms', 'versions', 'artifacts', 'backends', 'architectures']

function literal(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const declaration = source.match(new RegExp('export const ' + escaped + ' = ([\\s\\S]*?) as const', 'u'))?.[1]
  if (!declaration) throw new Error('missing literal ' + name)
  const expression = declaration.replace(/export const [A-Z_]+ = /gu, '')
  const parts = expression.match(/\[[^\]]*\]/gu)
  if (!parts) throw new Error('invalid literal ' + name)
  const values = parts.flatMap(part => [...part.matchAll(/'([^']+)'/gu)].map(match => match[1]))
  if (!values.length) throw new Error('empty literal ' + name)
  return [...new Set(values)]
}

export function loadSupportMatrix(root = process.cwd()) {
  gitTree(root, HISTORICAL_COMMIT)
  const dsh = readFileSync(join(root, 'src/compat/dsh-version.ts'), 'utf8')
  const review = readFileSync(join(root, 'src/compat/auto-review-contract.ts'), 'utf8')
  return {
    local: literal(dsh, 'SUPPORTED_DSH_RELEASES'),
    ssh: literal(dsh, 'SUPPORTED_SSH_RELEASES'),
    autoReviewLegacy: literal(review, 'AUTO_REVIEW_LEGACY_RELEASES'),
    autoReviewCurrent: literal(review, 'AUTO_REVIEW_CURRENT_RELEASES'),
    autoReview: [...new Set([...literal(review, 'AUTO_REVIEW_LEGACY_RELEASES'), ...literal(review, 'AUTO_REVIEW_CURRENT_RELEASES')])],
    opsPattern: /^0\.2\.\d+(?:[-+].*)?$/u,
  }
}

const OPS_RELEASE = /^0\.2\.\d+(?:[-+].*)?$/u

export function requiredCapabilities(item) {
  const refs = [...(item.deltas ?? []), ...(item.invariants ?? []), ...(item.requirements ?? []), ...(item.x_items ?? [])]
  const capabilities = new Set()
  for (const value of item.capabilities ?? []) {
    if (value === 'ssh' || value.startsWith('ssh.')) capabilities.add('ssh')
    else if (value === 'autoReview') capabilities.add('autoReview')
    else if (value === 'ops') capabilities.add('ops')
  }
  for (const ref of refs) {
    if (/REMOTE|SSH/u.test(ref)) capabilities.add('ssh')
    if (/REVIEW/u.test(ref)) capabilities.add('autoReview')
    if (/OPS/u.test(ref)) capabilities.add('ops')
  }
  return [...capabilities].sort()
}

function backendCapabilities(item) {
  const caps = new Set()
  const refs = [...(item.deltas ?? []), ...(item.invariants ?? []), ...(item.requirements ?? []), ...(item.x_items ?? [])]
  const remote = refs.some(ref => /REMOTE|SSH/u.test(ref)) || /remote|ssh|远端|远程/u.test(item.title)
  if (remote) {
    for (const backend of item.applicability?.backends ?? []) if (['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend)) caps.add('ssh')
    if ((item.applicability?.backends ?? []).includes('wsl-bridge')) caps.add('windows-wsl')
  }
  return [...caps]
}

export function expandMatrix({ root = process.cwd(), model, certification, cases, stage }) {
  const matrix = loadSupportMatrix(root)
  const issues = []
  const issue = message => issues.push(message)
  if (stage?.frozenDenominators?.cases !== cases.length) issue('case denominator drift')
  if (stage?.frozenDenominators?.certificationTargets !== certification.targets.length) issue('certification target denominator drift')
  if (new Set(model.axes.backends).size !== model.axes.backends.length) issue('duplicate backend axis')
  for (const backend of model.axes.backends) if (!/^[a-z][a-z0-9-]*$/.test(backend)) issue('unknown backend axis ' + backend)
  if (model.axes.versions.includes('support-matrix') === false) issue('missing support-matrix axis')
  for (const target of certification.targets) {
    if (!Array.isArray(target.backends) || target.backends.length === 0) issue(target.id + ': missing backends')
    else for (const backend of target.backends) {
      if (backend !== backend.trim() || !/^[a-z][a-z0-9-]*$/.test(backend)) issue(target.id + ': unknown backend ' + backend)
      else if (!model.axes.backends.includes(backend) && !model.axes.backends.some(value => value.trim() === backend)) issue(target.id + ': unknown backend ' + backend)
    }
  }
  const expanded = []
  const seen = new Set()
  const caseIds = new Set(cases.map(item => item.id))
  if (caseIds.size !== cases.length) issue('duplicate case ids')
  for (const item of cases) {
    const applicable = item.applicability ?? {}
    for (const [axis, values] of Object.entries(applicable)) {
      if (!AXES.includes(axis)) { issue(item.id + ': unknown applicability axis ' + axis); continue }
      if (!Array.isArray(values) || values.some(value => !(model.axes[axis] ?? []).includes(value))) issue(item.id + ': invalid applicability.' + axis)
    }
    if (applicable.architectures && !Array.isArray(applicable.architectures)) issue(item.id + ': invalid architecture axis')
    const caps = requiredCapabilities(item)
    const versionAxis = [...(applicable.versions ?? ['support-matrix']), ...(item.targets ?? []).map(id => certification.targets.find(target => target.id === id)?.dshVersion).filter(value => value?.startsWith('tui-'))]
    let versions = []
    if (versionAxis.includes('support-matrix')) versions = [...matrix.local, ...versionAxis.filter(value => value.startsWith('tui-')).map(value => 'tui:' + value)]
    else {
      for (const value of versionAxis) {
        if (value.startsWith('dsh-')) versions.push(value.slice(4))
        else if (value.startsWith('tui-')) versions.push('tui:' + value)
        else issue(item.id + ': unknown version axis ' + value)
      }
    }
    versions = [...new Set(versions)]
    for (const version of versions) {
      if (version.startsWith('tui:')) {
        const tuiVersion = version.slice(4)
        const targets = certification.targets.filter(target => item.targets?.includes(target.id) && (target.dshVersion === tuiVersion || target.dshVersion === version) && intersects(applicable.modes, target.modes) &&
          (!applicable.hosts || applicable.hosts.includes(target.host)) && (!applicable.platforms || applicable.platforms.includes(target.platform)) &&
          (!applicable.artifacts || applicable.artifacts.includes(target.artifact)) && (!applicable.backends || applicable.backends.some(backend => target.backends.includes(backend))))
        for (const target of targets) {
          const key = [item.id, target.id, version, caps.join(','), [...backendCapabilities(item)].sort().join(',')].join('|')
          if (seen.has(key)) issue(item.id + ': duplicate expansion ' + key)
          seen.add(key)
          expanded.push({ caseId: item.id, version, targetId: target.id, capabilities: caps, backendCapabilities: backendCapabilities(item), axes: applicable, status: 'NOT_RUN' })
        }
        continue
      }
      if (!matrix.local.includes(version)) { issue(item.id + ': unsupported exact version ' + version); continue }
      if (caps.includes('ssh') && !matrix.ssh.includes(version)) continue
      if (caps.includes('autoReview') && !matrix.autoReview.includes(version)) continue
      if (caps.includes('ops') && !OPS_RELEASE.test(version)) continue
      const targetUniverse = item.targets?.length ? certification.targets.filter(target => item.targets.includes(target.id)) : certification.targets
      const targets = targetUniverse.filter(target => (target.dshVersion === 'dsh-' + version || target.dshVersion === 'support-matrix') && intersects(applicable.modes, target.modes) &&
        (!caps.includes('ssh') || target.backends.some(backend => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend))) &&
        (!applicable.hosts || applicable.hosts.includes(target.host)) &&
        (!applicable.platforms || applicable.platforms.includes(target.platform)) &&
       (!applicable.artifacts || applicable.artifacts.includes(target.artifact)) &&
      (!applicable.backends || applicable.backends.some(backend => target.backends.includes(backend))) &&
      (!applicable.architectures || applicable.architectures.length > 0))
      if (!targets.length) {
        if (item.targets?.some(id => { const target = certification.targets.find(target => target.id === id); return target?.dshVersion === 'dsh-' + version || target?.dshVersion === 'support-matrix' })) issue(item.id + ': declared CT target has no exact-version expansion ' + version)
        continue
      }
      for (const target of targets) {
        if (backendCapabilities(item).includes('ssh') && !(item.applicability?.backends ?? []).some(value => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(value) && target.backends.includes(value))) issue(item.id + ': SSH inferred from non-SSH target ' + target.id)
        const key = [item.id, target.id, version, caps.join(','), [...backendCapabilities(item)].sort().join(',')].join('|')
        if (seen.has(key)) issue(item.id + ': duplicate expansion ' + key)
        seen.add(key)
        expanded.push({ caseId: item.id, version, targetId: target.id, capabilities: caps, backendCapabilities: backendCapabilities(item), axes: applicable, status: 'NOT_RUN' })
      }
    }
  }
  const noCt = cases.filter(item => !(item.targets ?? []).length)
  const excluded = cases.filter(item => (item.applicability?.versions ?? []).some(value => value !== 'support-matrix' && !value.startsWith('tui-')))
  const filteredCases = cases.map(item => ({ caseId: item.id, versions: [...new Set(expanded.filter(row => row.caseId === item.id).map(row => row.version))], capabilities: requiredCapabilities(item) }))
  return { errors: issues, summary: { status: 'NOT_RUN', certification: false, cases: cases.length, obligations: stage?.frozenDenominators?.obligations, certificationTargets: certification.targets.length, expansions: expanded.length, noCtRequired: noCt.map(item => item.id), exclusions: excluded.map(item => item.id), filteredCases, matrix }, expansions: expanded }
}

function intersects(left, right) {
  if (!left || !right) return true
  return left.some(value => right.includes(value))
}
