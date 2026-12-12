/**
 * Verifiable source-snapshot identity for resource evidence.
 *
 * A measured run is only evidence for the tree that produced it. The commit
 * alone cannot identify a dirty worktree and a worktree digest alone cannot
 * survive a rebase, so both are recorded: `commit`/`tree` for clean checkouts
 * and `sourceDigest` for the exact tracked-diff and untracked-file snapshot.
 * A measurement whose source changed while it ran is marked unstable instead
 * of being silently accepted.
 *
 * @module scripts/lib/source-identity
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'

const READ_CHUNK_BYTES = 1024 * 1024
const MAX_DIFF_BYTES = 256 * 1024 * 1024

function gitText(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

function gitTrimmed(root, args) {
  const value = gitText(root, args)
  return value === null ? null : value.trim()
}

/** Hash a file with bounded memory, independent of its size. */
export function hashFile(file) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
  const descriptor = openSync(file, 'r')
  try {
    let read = 0
    while ((read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read))
  } finally {
    closeSync(descriptor)
  }
  return hash.digest('hex')
}

/**
 * Resolve the source snapshot identity for a repository root.
 *
 * @param root - repository root.
 * @returns `{version, commit, tree, dirty, complete, sourceDigest}`; `sourceDigest`
 *   is `null` when the snapshot cannot be verified (not a git checkout, the diff
 *   exceeds the bound, or an untracked file disappeared).
 */
export function sourceIdentity(root) {
  const commit = gitTrimmed(root, ['rev-parse', 'HEAD'])
  const tree = gitTrimmed(root, ['rev-parse', 'HEAD^{tree}'])
  let diff
  try {
    diff = execFileSync('git', ['diff', 'HEAD', '--binary', '--no-color', '--no-ext-diff'], {
      cwd: root,
      maxBuffer: MAX_DIFF_BYTES,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    diff = null
  }
  const untrackedRaw = gitText(root, ['ls-files', '--others', '--exclude-standard', '-z'])
  const untracked = untrackedRaw === null ? null : untrackedRaw.split('\0').filter(Boolean).sort()
  const complete = typeof commit === 'string' && /^[a-f0-9]{40}$/u.test(commit)
    && typeof tree === 'string' && /^[a-f0-9]{40}$/u.test(tree)
    && diff !== null && untracked !== null
  if (!complete) return { version: 1, commit: commit ?? '', tree: tree ?? '', dirty: false, complete: false, sourceDigest: null }

  const hash = createHash('sha256')
  hash.update(`snapshot-v1\0${commit}\0${tree}\0`)
  hash.update('diff\0')
  hash.update(diff)
  try {
    for (const path of untracked) {
      hash.update('\0untracked\0')
      hash.update(path)
      hash.update('\0')
      hash.update(hashFile(join(root, path)))
    }
  } catch {
    return { version: 1, commit, tree, dirty: diff.length > 0 || untracked.length > 0, complete: false, sourceDigest: null }
  }
  return {
    version: 1,
    commit,
    tree,
    dirty: diff.length > 0 || untracked.length > 0,
    complete: true,
    sourceDigest: hash.digest('hex'),
  }
}

/**
 * Read the dependency/compiler identity of a checkout.
 * @param root - repository root.
 * @returns lockfile and compiler digests; missing inputs are `null`.
 */
export function toolchainIdentity(root) {
  let lockfileSha256 = null
  try {
    lockfileSha256 = hashFile(join(root, 'pnpm-lock.yaml'))
  } catch {
    lockfileSha256 = null
  }
  let compiler = null
  try {
    compiler = JSON.parse(readFileSync(join(root, 'node_modules/typescript/package.json'), 'utf8')).version
  } catch {
    compiler = null
  }
  return { lockfileSha256, compiler }
}
