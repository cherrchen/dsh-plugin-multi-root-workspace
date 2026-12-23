// Relocate the single CI build. Only local paths may change in its manifest.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export function stagePair(source, root, sha, tree) {
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'))
  const { commit, tree: builtTree, dirty, complete } = manifest.provenance.source
  if (!sha || !tree || commit !== sha || tree !== builtTree || dirty !== false || complete !== true) {
    throw new Error('Shared artifacts do not match the clean checkout')
  }
  const key = manifest.build.key
  if (!/^[a-f0-9]{64}$/u.test(key) || manifest.packages.length !== 2) throw new Error('Invalid shared pair')
  const directory = resolve(root, '.engineering/artifacts/dual', key)
  const entries = {}
  for (const kind of ['scoped', 'alias']) {
    const file = kind + '.tgz'
    const entry = manifest.packages.find(item => item.tarball === file)
    const bytes = readFileSync(join(source, file))
    if (entry?.bytes !== bytes.length || entry.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
      throw new Error('Invalid shared artifact: ' + file)
    }
    entry.path = join(directory, file)
    entries[kind] = entry
  }
  mkdirSync(directory, { recursive: true })
  for (const entry of manifest.packages) copyFileSync(join(source, entry.tarball), entry.path)
  const file = join(directory, 'manifest.json')
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n')
  return { ok: true, directory, manifest: file, ...entries }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rev = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim()
  if (rev('HEAD') !== process.env.GITHUB_SHA) throw new Error('Unexpected checkout')
  console.log(JSON.stringify(stagePair(process.argv[2], '.', process.env.GITHUB_SHA, rev('HEAD^{tree}'))))
}
