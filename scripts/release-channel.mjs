import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { releasePolicy } from './release-policy.mjs'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const ref = process.env.GITHUB_REF
const line = releasePolicy(version, ref?.startsWith('refs/tags/') ? ref.slice(10) : '')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const commit = git('rev-parse', '--verify', 'HEAD')
const expected = `${ref} v${version} commit ${commit}`
if (git('for-each-ref', '--format=%(refname) %(tag) %(*objecttype) %(*objectname)', ref) !== expected) {
  throw new Error('Expected an annotated release tag pointing directly at HEAD')
}
console.log(`branch=${line.branch}`)
console.log(`tag=${line.tag}`)
console.log(`prerelease=${line.prerelease}`)
