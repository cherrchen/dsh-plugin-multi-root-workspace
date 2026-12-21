#!/usr/bin/env node
/**
 * Verify the three-platform S6-6 candidate evidence bundle for one exact commit.
 *
 * Every platform artifact must carry the same GITHUB_SHA and Git tree, a PASS
 * explicit S6-6 stage exit, passing dual-artifact checks, and an honest
 * capability/certification report. A report that claims certification without
 * all 19 exact targets is rejected.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const PLATFORMS = Object.freeze(['darwin', 'linux', 'win32'])

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function findArtifactDirs(directory) {
  const root = resolve(directory)
  if (!existsSync(root)) throw new Error(`evidence directory is missing: ${root}`)
  const found = []
  const walk = (path, depth) => {
    if (depth > 3) return
    for (const entry of readdirSync(path)) {
      const child = join(path, entry)
      if (!statSync(child).isDirectory()) continue
      if (existsSync(join(child, 's66-meta.json'))) found.push(child)
      else walk(child, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

function requireEqual(actual, expected, label, errors) {
  if (actual !== expected) errors.push(`${label} mismatch: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`)
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function verifyPlatformArtifact(directory, expectedSha, expectedTree) {
  const errors = []
  const meta = readJson(join(directory, 's66-meta.json'))
  if (meta.schema !== 1) errors.push('s66-meta schema must be 1')
  if (!PLATFORMS.includes(meta.platform)) errors.push(`unknown meta platform ${String(meta.platform)}`)
  requireEqual(meta.sha, expectedSha, `${meta.platform} meta sha`, errors)
  requireEqual(meta.tree, expectedTree, `${meta.platform} meta tree`, errors)

  const stageFile = join(directory, 'stage-exit.json')
  if (!existsSync(stageFile)) errors.push(`${meta.platform}: missing stage-exit.json`)
  else {
    const report = readJson(stageFile)
    requireEqual(report.gate, 'acceptance:stage-exit', `${meta.platform} gate`, errors)
    requireEqual(report.mode, 'explicit-stage-exit', `${meta.platform} mode`, errors)
    requireEqual(report.stage, 'S6-6', `${meta.platform} stage`, errors)
    requireEqual(report.current, 'S6-6', `${meta.platform} current`, errors)
    requireEqual(report.status, 'PASS', `${meta.platform} stage status`, errors)
    requireEqual(report.certification, false, `${meta.platform} stage certification`, errors)
    if (!Array.isArray(report.errors) || report.errors.length > 0) errors.push(`${meta.platform}: stage exit carries errors`)
    if (report.due?.mappings?.total !== 41 || report.due?.mappings?.resolved !== 41 || report.due?.mappings?.pending !== 0) {
      errors.push(`${meta.platform}: S6-6 mappings must be 41/41 resolved`)
    }
    const shared = report.sharedLogic
    if (shared?.executed !== true || !(shared.assertions > 0) || shared.passed !== shared.assertions || shared.failed !== 0) {
      errors.push(`${meta.platform}: shared-logic assertions did not all pass`)
    }
    const runtime = report.runtimeObligations
    if (runtime?.executed !== true || !(runtime.obligations > 0) || runtime.passed !== runtime.obligations || runtime.failed !== 0
      || !(runtime.tests > 0) || runtime.passedTests !== runtime.tests || runtime.failedTests !== 0) {
      errors.push(`${meta.platform}: runtime obligations did not all pass`)
    }
    const native = report.nativeRegistration?.required
    for (const platform of PLATFORMS) if (!(native?.[platform] >= 1)) errors.push(`${meta.platform}: stage exit lacks native observation registration for ${platform}`)
    if (report.acceptanceEvidence?.certification !== false) errors.push(`${meta.platform}: stage exit must not claim product certification`)
  }

  const manifestFile = join(directory, 'dual-manifest.json')
  const artifactHashes = new Map()
  if (!existsSync(manifestFile)) errors.push(`${meta.platform}: missing dual-manifest.json`)
  else {
    const manifest = readJson(manifestFile)
    if (manifest.schema !== 1) errors.push(`${meta.platform}: dual manifest schema must be 1`)
    requireEqual(manifest.build?.platform, meta.platform, `${meta.platform} dual manifest platform`, errors)
    if (typeof manifest.build?.key !== 'string' || !/^[0-9a-f]{64}$/u.test(manifest.build.key)) errors.push(`${meta.platform}: dual manifest build key is invalid`)
    if (typeof manifest.build?.inputDigest !== 'string' || typeof manifest.build?.libDigest !== 'string') errors.push(`${meta.platform}: dual manifest build identity is incomplete`)
    const packages = Array.isArray(manifest.packages) ? manifest.packages : []
    if (packages.length !== 2) errors.push(`${meta.platform}: dual manifest must list exactly two packages`)
    for (const pkg of packages) {
      const file = join(directory, pkg.tarball ?? '')
      if (typeof pkg.tarball !== 'string' || !/^(scoped|alias)\.tgz$/u.test(pkg.tarball) || !existsSync(file)) {
        errors.push(`${meta.platform}: missing tarball ${String(pkg.tarball)}`)
        continue
      }
      const actualHash = sha256File(file)
      const actualBytes = statSync(file).size
      requireEqual(actualHash, pkg.sha256, `${meta.platform} ${pkg.name} tarball sha256`, errors)
      requireEqual(actualBytes, pkg.bytes, `${meta.platform} ${pkg.name} tarball bytes`, errors)
      artifactHashes.set(pkg.name, pkg.sha256)
    }
    const names = new Set(packages.map(pkg => pkg.name))
    for (const name of ['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace']) {
      if (!names.has(name)) errors.push(`${meta.platform}: dual manifest missing ${name}`)
    }
  }

  const certificationFile = join(directory, 'certification-report.json')
  if (!existsSync(certificationFile)) errors.push(`${meta.platform}: missing certification-report.json`)
  else {
    const report = readJson(certificationFile)
    requireEqual(report.testedCommit, expectedSha, `${meta.platform} certification commit`, errors)
    requireEqual(report.testedTree, expectedTree, `${meta.platform} certification tree`, errors)
    for (const artifact of report.artifacts ?? []) {
      if (artifactHashes.has(artifact.name) && artifactHashes.get(artifact.name) !== artifact.tarballSha256) {
        errors.push(`${meta.platform}: certification artifact ${artifact.name} digest differs from dual manifest`)
      }
    }
    if (!Array.isArray(report.artifactChecks) || report.artifactChecks.length < 2) errors.push(`${meta.platform}: missing artifact checks`)
    for (const check of report.artifactChecks ?? []) {
      if (check.result !== 'pass') errors.push(`${meta.platform}: artifact check ${check.id} is ${String(check.result)}`)
    }
    if (report.certification === true) {
      if (report.certified !== 19 || report.targets !== 19) errors.push(`${meta.platform}: certification=true requires 19/19 exact targets`)
    } else if (report.certification !== false) {
      errors.push(`${meta.platform}: certification must be a boolean`)
    }
    if (report.status !== 'PASS' && report.status !== 'NOT_RUN') errors.push(`${meta.platform}: artifact lane status ${String(report.status)} is not accepted`)
  }

  const capabilityFile = join(directory, 'capability-check.json')
  if (!existsSync(capabilityFile)) errors.push(`${meta.platform}: missing capability-check.json`)
  else {
    const report = readJson(capabilityFile)
    if (typeof report.ok !== 'boolean' || report.gates === null || typeof report.gates !== 'object') {
      errors.push(`${meta.platform}: invalid capability check report`)
    } else if (report.ok === false) {
      const supported = report.counts?.SUPPORTED ?? report.verdicts?.SUPPORTED ?? 0
      if (supported !== 0) errors.push(`${meta.platform}: failing capability gates cannot report SUPPORTED capabilities`)
    }
  }
  return { platform: meta.platform, ok: errors.length === 0, errors }
}

export function verifyS66Evidence(directory, options = {}) {
  const root = resolve(directory)
  if (!existsSync(root)) throw new Error(`evidence directory is missing: ${root}`)
  const sha = options.sha ?? process.env.GITHUB_SHA
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/u.test(sha)) throw new Error('GITHUB_SHA must be a full lowercase commit SHA')
  let tree = options.tree
  if (tree === undefined) {
    const result = spawnSync('git', ['rev-parse', '--verify', `${sha}^{tree}`], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`cannot resolve tree for ${sha}: ${result.stderr.trim()}`)
    tree = result.stdout.trim()
  }
  if (!/^[0-9a-f]{40}$/u.test(tree)) throw new Error('Git tree must be a full lowercase object id')
  const directories = findArtifactDirs(root)
  const seen = new Map()
  const errors = []
  for (const directory of directories) {
    const meta = readJson(join(directory, 's66-meta.json'))
    if (seen.has(meta.platform)) errors.push(`duplicate platform artifact for ${meta.platform}`)
    else seen.set(meta.platform, directory)
  }
  const results = []
  for (const platform of PLATFORMS) {
    const directory = seen.get(platform)
    if (directory === undefined) {
      errors.push(`missing platform artifact for ${platform}`)
      continue
    }
    const result = verifyPlatformArtifact(directory, sha, tree)
    results.push(result)
    errors.push(...result.errors)
  }
  for (const platform of seen.keys()) if (!PLATFORMS.includes(platform)) errors.push(`unexpected platform artifact ${platform}`)
  if (errors.length === 0) {
    const identities = PLATFORMS.map(platform => {
      const manifest = readJson(join(seen.get(platform), 'dual-manifest.json'))
      return {
        platform,
        inputDigest: manifest.build?.inputDigest,
        libDigest: manifest.build?.libDigest,
        normalizedDigest: manifest.normalized?.normalizedDigest,
        memberCount: manifest.normalized?.memberCount,
      }
    })
    for (const field of ['inputDigest', 'libDigest', 'normalizedDigest', 'memberCount']) {
      const values = new Set(identities.map(identity => identity[field]))
      if (values.size !== 1 || [...values][0] === undefined) {
        errors.push(`cross-platform ${field} mismatch: ${identities.map(identity => `${identity.platform}=${String(identity[field])}`).join(', ')}`)
      }
    }
  }
  return { schema: 1, sha, tree, platforms: [...seen.keys()].sort(), results, errors, ok: errors.length === 0 }
}

function currentTree(sha) {
  const result = spawnSync('git', ['rev-parse', '--verify', `${sha}^{tree}`], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`cannot resolve tree for ${sha}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

function main(args) {
  if (args[0] === '--write-meta') {
    const directory = args[1]
    const platform = args[2] ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux')
    if (!directory) throw new Error('--write-meta requires a directory')
    if (!existsSync(directory)) throw new Error(`meta directory is missing: ${directory}`)
    const sha = process.env.GITHUB_SHA
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/u.test(sha)) throw new Error('GITHUB_SHA is required to write S6-6 metadata')
    const meta = { schema: 1, sha, tree: currentTree(sha), platform, source: basename(directory), generatedAt: new Date().toISOString() }
    writeFileSync(join(directory, 's66-meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
    console.log(JSON.stringify(meta))
    return 0
  }
  const directory = args[0]
  if (!directory) throw new Error('usage: node scripts/ci/verify-s66-evidence.mjs [--write-meta <dir> <platform>] [<evidence-dir>]')
  const result = verifyS66Evidence(directory)
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) {
    for (const error of result.errors) console.error(`[ci:s66-evidence] ${error}`)
    return 1
  }
  console.log(`[ci:s66-evidence] verified all 3 platform S6-6 artifacts at ${result.sha} tree ${result.tree}`)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`[ci:s66-evidence] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
