import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DSH_BASELINE_VERSION } from './platform-lanes.mjs'
import { AUTO_REVIEW_CONTRACT_DATA } from '../lib/auto-review-development.mjs'

export function versionLanePolicy(policy, versionCount) {
  const lanes = Math.min(versionCount, policy.versionLaneConcurrency)
  return { lanes, testMaxWorkers: Math.max(1, Math.floor(policy.testMaxWorkers / lanes)) }
}

/**
 * The Node version one exact DSH release requires.
 *
 * DSH 0.2.0/0.2.1 run on the 22.19 baseline like 0.1.*; 0.2.2 raises the floor
 * to Node >= 24.9.0; from 0.2.3 the upstream engine floor is
 * `^24.22.3 || >=26.13.1` (the first Node releases whose bundled undici carries
 * the November 2026 security fixes), so every later line runs on 24.22.3.
 * @param version - one exact release from the canonical contract.
 * @returns the Node version that release is installed and verified on.
 */
export const nodeForRelease = version => {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(version)
  if (match === null) throw new Error(`not an exact release: ${version}`)
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (major === 0 && minor <= 1) return '22.19.0'
  if (major === 0 && minor === 2) {
    if (patch <= 1) return '22.19.0'
    if (patch === 2) return '24.9.0'
  }
  return '24.22.3'
}

export const REFACTOR_DSH = DSH_BASELINE_VERSION

// A PR is governed by its destination. A feature branch must never reduce
// the checks on a merge into main. Unknown events and tags default to full.
export function refactorLane(env = process.env) {
  const branch = env.GITHUB_EVENT_NAME === 'pull_request'
    ? env.GITHUB_BASE_REF
    : ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
      ? /^refs\/heads\/(.+)$/u.exec(env.GITHUB_REF ?? '')?.[1]
      : undefined
  return branch === 'develop' || Boolean(branch?.startsWith('feat/refactor-'))
}

export function coverageVersion(env = process.env) {
  return refactorLane(env) ? REFACTOR_DSH : JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).devDependencies['@deepseek-ai/dsh']
}

export function certificationProfile(env = process.env) {
  return refactorLane(env) ? 'dsh-0.2.2-rc.5' : 'full'
}

export function planMatrix(windows, refactor = false) {
  const list = fileURLToPath(new URL('../list-dsh-releases.mjs', import.meta.url))
  const releases = JSON.parse(execFileSync(process.execPath, [list], { encoding: 'utf8' }))
  for (const reviewRelease of AUTO_REVIEW_CONTRACT_DATA.releases) {
    if (!releases.includes(reviewRelease)) throw new Error(`The CI plan must include every joint Auto Review release: ${reviewRelease}`)
  }
  const images = ['ubuntu-latest', 'ubuntu-22.04', 'macos-latest']
  if (windows) images.push('windows-latest')

  if (refactor && !releases.includes(REFACTOR_DSH)) throw new Error('Refactor baseline outside support contract')
  const byNode = Map.groupBy(refactor ? [REFACTOR_DSH] : releases, nodeForRelease)
  const groups = []
  for (const [node, versions] of byNode) {
    for (let start = 0; start < versions.length; start += 4) {
      groups.push({ group: groups.length + 1, node, versions: versions.slice(start, start + 4) })
    }
  }
  return images.flatMap(os => groups.map(group => ({ os, ...group })))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const matrix = JSON.stringify({ include: planMatrix(process.env.DSH_WINDOWS_CI === '1', refactorLane()) })
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${matrix}\n`)
  else console.log(matrix)
}
