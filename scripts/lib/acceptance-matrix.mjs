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
  return readSupportVersions(root)
}

export function readSupportVersions(root) {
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
const text = value => typeof value === 'string' && value.trim() !== ''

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

export function validateTargetExclusions(item) {
  const errors = []
  if (item.applicability?.exclusions === undefined) return errors
  if (!Array.isArray(item.applicability.exclusions)) return [item.id + ': applicability.exclusions must be an array']
  const seen = new Set()
  for (const exclusion of item.applicability.exclusions) {
    if (!object(exclusion) || !(item.targets ?? []).includes(exclusion.target) || !Array.isArray(exclusion.versions) || !exclusion.versions.length || new Set(exclusion.versions).size !== exclusion.versions.length || !text(exclusion.reason) || !text(exclusion.code)) errors.push(item.id + ': invalid target exclusion')
    if (!object(exclusion) || !Array.isArray(exclusion.versions)) continue
    for (const version of exclusion.versions) {
      if (!(item.applicability.versions ?? ['support-matrix']).includes(version)) errors.push(item.id + ': exclusion version is outside applicability: ' + version)
      const key = exclusion.target + '\0' + version
      if (seen.has(key)) errors.push(item.id + ': duplicate target exclusion ' + key)
      seen.add(key)
    }
  }
  return errors
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function expandMatrix({ root = process.cwd(), model, certification, cases, stage, matrix = loadSupportMatrix(root) }) {
  const issues = []
  const issue = message => issues.push(message)
  if (stage?.frozenDenominators && stage.frozenDenominators.cases !== cases.length) issue('case denominator drift')
  if (stage?.frozenDenominators && stage.frozenDenominators.certificationTargets !== certification.targets.length) issue('certification target denominator drift')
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
  const targetExclusions = []
  const expanded = []
  const seen = new Set()
  const caseIds = new Set(cases.map(item => item.id))
  if (caseIds.size !== cases.length) issue('duplicate case ids')
  for (const item of cases) {
    const applicable = item.applicability ?? {}
    for (const [axis, values] of Object.entries(applicable)) {
      if (axis === 'exclusions') continue
      if (!AXES.includes(axis)) { issue(item.id + ': unknown applicability axis ' + axis); continue }
      if (!Array.isArray(values) || values.some(value => !(model.axes[axis] ?? []).includes(value))) issue(item.id + ': invalid applicability.' + axis)
    }
    for (const error of validateTargetExclusions(item)) issue(error)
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
        if (!item.targets?.length) {
          const key = [item.id, 'null', version, caps.join(','), [...backendCapabilities(item)].sort().join(',')].join('|')
          if (seen.has(key)) issue(item.id + ': duplicate expansion ' + key)
          seen.add(key)
          expanded.push({ caseId: item.id, version, targetId: null, capabilities: caps, backendCapabilities: backendCapabilities(item), axes: applicable, status: 'NOT_RUN' })
          continue
        }
        const targets = certification.targets.filter(target => item.targets?.includes(target.id) && (target.dshVersion === tuiVersion || target.dshVersion === version) && intersects(applicable.modes, target.modes) &&
          (!caps.includes('ssh') || target.backends.some(backend => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend))) &&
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
      if (!item.targets?.length) {
        expanded.push({ caseId: item.id, version, targetId: null, capabilities: caps, backendCapabilities: backendCapabilities(item), axes: applicable, status: 'NOT_RUN' })
        continue
      }
      const targetUniverse = certification.targets.filter(target => item.targets.includes(target.id))
      const targets = targetUniverse.filter(target => (target.dshVersion === 'dsh-' + version || target.dshVersion === 'support-matrix') && intersects(applicable.modes, target.modes) &&
        (!caps.includes('ssh') || target.backends.some(backend => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend))) &&
        (!applicable.hosts || applicable.hosts.includes(target.host)) &&
        (!applicable.platforms || applicable.platforms.includes(target.platform)) &&
       (!applicable.artifacts || applicable.artifacts.includes(target.artifact)) &&
      (!applicable.backends || applicable.backends.some(backend => target.backends.includes(backend))) &&
      (!applicable.architectures || applicable.architectures.length > 0))
      if (!targets.length) continue
      for (const target of targets) {
        if (backendCapabilities(item).includes('ssh') && !(item.applicability?.backends ?? []).some(value => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(value) && target.backends.includes(value))) issue(item.id + ': SSH inferred from non-SSH target ' + target.id)
        const key = [item.id, target.id, version, caps.join(','), [...backendCapabilities(item)].sort().join(',')].join('|')
        if (seen.has(key)) issue(item.id + ': duplicate expansion ' + key)
        seen.add(key)
        expanded.push({ caseId: item.id, version, targetId: target.id, capabilities: caps, backendCapabilities: backendCapabilities(item), axes: applicable, status: 'NOT_RUN' })
      }
    }
  }
  const targetExclusionKeys = new Set()
  for (const item of cases) {
    const declared = (item.targets ?? []).map(id => ({ id, target: certification.targets.find(target => target.id === id) })).filter(row => row.target)
    for (const exclusion of item.applicability?.exclusions ?? []) {
      if (!object(exclusion) || !Array.isArray(exclusion.versions)) continue
      const key = [item.id, exclusion.target, ...exclusion.versions].join('\0')
      if (targetExclusionKeys.has(key)) issue(item.id + ': duplicate target exclusion')
      targetExclusionKeys.add(key)
      const excludedTarget = declared.find(row => row.id === exclusion.target)
      if (!excludedTarget) issue(item.id + ': exclusion target is not declared')
      if (exclusion.versions.some(version => version !== excludedTarget?.target.dshVersion && version !== excludedTarget?.target.dshVersion.replace(/^dsh-/u, '') && !(excludedTarget?.target.dshVersion === 'support-matrix' && version === 'support-matrix'))) issue(item.id + ': exclusion has unknown exact version')
      if (exclusion.code !== 'frozen-target-no-ssh-backend') issue(item.id + ': unknown exclusion code ' + exclusion.code)
      else if (!requiredCapabilities(item).includes('ssh') || excludedTarget?.target.backends.some(backend => ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend))) issue(item.id + ': forged SSH exclusion basis')
      targetExclusions.push({ caseId: item.id, target: exclusion.target, versions: exclusion.versions, code: exclusion.code, reason: exclusion.reason })
    }
    for (const { id, target } of declared) {
      const canonicalVersion = target.dshVersion === 'support-matrix' ? 'support-matrix' : target.dshVersion.startsWith('tui-') ? 'tui:' + target.dshVersion : target.dshVersion.replace(/^dsh-/u, '')
      const atCanonicalVersion = target.dshVersion === 'support-matrix' ? expanded.some(row => row.caseId === item.id && row.targetId === id) : expanded.some(row => row.caseId === item.id && row.targetId === id && row.version === canonicalVersion)
      if (atCanonicalVersion) {
        if ((item.applicability?.exclusions ?? []).some(exclusion => exclusion.target === id)) issue(item.id + ': exclusion cannot replace available target expansion ' + id)
        continue
      }
      const excluded = (item.applicability?.exclusions ?? []).some(exclusion => exclusion.target === id && exclusion.versions.some(version => version === target.dshVersion || version === target.dshVersion.replace(/^dsh-/u, '') || target.dshVersion === 'support-matrix' && version === 'support-matrix'))
      if (!excluded) issue(item.id + ': declared target ' + id + ' has no expansion at ' + canonicalVersion + ' and no explicit exclusion')
    }
  }
  const noCt = cases.filter(item => !(item.targets ?? []).length)
  const excluded = cases.filter(item => (item.applicability?.versions ?? []).some(value => value !== 'support-matrix' && !value.startsWith('tui-')))
  const filteredCases = cases.map(item => ({ caseId: item.id, versions: [...new Set(expanded.filter(row => row.caseId === item.id).map(row => row.version))], capabilities: requiredCapabilities(item) }))
  return { errors: issues, summary: { status: 'NOT_RUN', certification: false, cases: cases.length, obligations: stage?.frozenDenominators?.obligations, certificationTargets: certification.targets.length, expansions: expanded.length, noCtRequired: noCt.map(item => item.id), exclusions: excluded.map(item => item.id), targetExclusions, filteredCases, matrix }, expansions: expanded }
}

function intersects(left, right) {
  if (!left || !right) return true
  return left.some(value => right.includes(value))
}
