// Relocate the single CI build. Only local paths may change in its manifest.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { artifactBuildIssue, sharedStageFile } from '../lib/certification-artifact.mjs'

export function stagePair(source, root, sha, tree, env = process.env) {
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'))
  const { commit, tree: builtTree, dirty, complete } = manifest.provenance.source
  if (!sha || !tree || commit !== sha || tree !== builtTree || dirty !== false || complete !== true) {
    throw new Error('Shared artifacts do not match the clean checkout')
  }
  const stage = sharedStageFile(root, env)
  const issue = artifactBuildIssue(manifest.build, manifest.provenance.toolchain)
  if (issue) throw new Error(issue)
  if (stage && (sha !== env.GITHUB_SHA || manifest.build.platform !== 'linux')) throw new Error('Unexpected shared build')
  if (stage && existsSync(stage)) throw new Error('Shared pair already staged for this attempt')
  const key = manifest.build.key
  if (!/^[a-f0-9]{64}$/u.test(key) || manifest.packages.length !== 2) throw new Error('Invalid shared pair')
  const directory = resolve(root, '.engineering/artifacts/dual', key)
  const entries = {}
  const payloads = new Map()
  for (const kind of ['scoped', 'alias']) {
    const file = kind + '.tgz'
    const entry = manifest.packages.find(item => item.tarball === file)
    const bytes = readFileSync(join(source, file))
    if (entry?.bytes !== bytes.length || entry.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
      throw new Error('Invalid shared artifact: ' + file)
    }
    entry.path = join(directory, file)
    entries[kind] = entry
    payloads.set(entry.path, bytes)
  }
  // A local build, a previous attempt or an interrupted copy owns its key.
  // Claim the directory once and write only the bytes already checked above.
  mkdirSync(dirname(directory), { recursive: true })
  try {
    mkdirSync(directory)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('Shared pair directory already exists')
    throw error
  }
  for (const [path, bytes] of payloads) writeFileSync(path, bytes, { flag: 'wx' })
  const file = join(directory, 'manifest.json')
  const text = JSON.stringify(manifest, null, 2) + '\n'
  writeFileSync(file, text, { flag: 'wx' })
  // Preserve the local build.json. Only this CI attempt may select the staged pair.
  if (stage) {
    const manifestSha256 = createHash('sha256').update(text).digest('hex')
    writeFileSync(stage, JSON.stringify({ ...manifest.build, manifestSha256 }) + '\n', { flag: 'wx' })
  }
  return { ok: true, directory, manifest: file, ...entries }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rev = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim()
  if (rev('HEAD') !== process.env.GITHUB_SHA) throw new Error('Unexpected checkout')
  console.log(JSON.stringify(stagePair(process.argv[2], '.', process.env.GITHUB_SHA, rev('HEAD^{tree}'))))
}
