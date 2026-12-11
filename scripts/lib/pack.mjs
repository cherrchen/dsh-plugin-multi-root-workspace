/**
 * `pnpm pack` helper shared by the artifact store, pack checks and live tests.
 *
 * The tarball name is discovered from the destination listing, never parsed
 * from pnpm's human output. Windows `.cmd` shims are spawned through the pnpm
 * entry Node was started with.
 *
 * @module scripts/lib/pack
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * Run `pnpm pack` into `dir` and return the generated tarball's path.
 * @param dir - destination directory (created by pnpm if absent).
 * @param packageDir - package to pack; defaults to this repository.
 * @returns `{ dir, tarball }`.
 */
export function packTarball(dir = mkdtempSync(join(tmpdir(), 'dsh-pack-')), packageDir = REPO_ROOT) {
  // Node refuses to spawn Windows `.cmd` shims without a shell, so prefer the
  // package manager entry pnpm itself exported to this script run.
  const execPath = process.env.npm_execpath ?? ''
  // The artifact was already built; running lifecycle scripts here would build
  // the bundle a second time inside the same verification flow.
  const args = ['pack', '--config.ignore-scripts=true', '--pack-destination', dir]
  const options = { cwd: packageDir, encoding: 'utf8' }
  const packed = /\.[cm]?js$/u.test(execPath) ? spawnSync(process.execPath, [execPath, ...args], options)
    : execPath !== '' ? spawnSync(execPath, args, options)
      : spawnSync('pnpm', args, { ...options, shell: process.platform === 'win32' })
  if (packed.status !== 0) {
    throw new Error(`pnpm pack failed (exit ${String(packed.status)}${packed.error ? `, ${packed.error.message}` : ''}):\n${packed.stdout ?? ''}${packed.stderr ?? ''}`)
  }
  const tarball = readdirSync(dir).find(name => name.endsWith('.tgz'))
  if (tarball === undefined) throw new Error(`pnpm pack produced no .tgz in ${dir}:\n${packed.stdout}${packed.stderr}`)
  return { dir, tarball: join(dir, tarball) }
}

/**
 * SHA-256 of a file.
 * @param file - path.
 * @returns lowercase hex digest.
 */
export function fileSha256(file) {
  return new Promise((resolveDigest, reject) => {
    const hash = createHash('sha256')
    createReadStream(file)
      .on('error', reject)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolveDigest(hash.digest('hex')))
  })
}
