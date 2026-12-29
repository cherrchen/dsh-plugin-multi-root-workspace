/** Test-only extraction of one named member of the current verified pair. */
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ProfileReservation } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { openInstalledSupervisor } from '../../src/production/launcher.ts'

export async function bootMedia(label: string, cleanups: Array<() => void>) {
  if (label !== 'scoped' && label !== 'alias') throw new Error('unknown boot package')
  const library = (name: string) => import(pathToFileURL(join(process.cwd(), 'scripts/lib', name + '.mjs')).href)
  const { findLatestDualArtifacts } = await library('artifact-parity')
  const { MAX_ARCHIVE_BYTES } = await library('certification-artifact')
  const { openTarGz } = await library('tar')
  const { manageInstalledProfile, verifyInstalledDistribution, launcher } = await library('managed-installation')
  const pair = findLatestDualArtifacts()
  if (!pair) throw new Error('current dual packages required')
  const { name, version, sha256 } = pair[label]
  const tarball = realpathSync.native(pair[label + 'Tarball'])
  const tmp = join(process.cwd(), '.engineering', 'tmp')
  mkdirSync(tmp, { recursive: true })
  const root = realpathSync.native(mkdtempSync(join(tmp, 'boot-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  await reader.extractTo(root, { maxBytes: MAX_ARCHIVE_BYTES })
  // The bounded extractor writes bytes without applying the package modes.
  for (const file of reader.members.values()) {
    if (file.type === '0') chmodSync(join(root, file.name), file.mode & 0o777)
  }
  const directory = join(root, 'node_modules', name)
  mkdirSync(dirname(directory), { recursive: true })
  renameSync(join(root, 'package'), directory)
  const verified = await verifyInstalledDistribution({
    directory, tarball, artifact: sha256, evidencePin: { packageName: name, version },
  })
  const expected = createHash('sha256').update(await reader.read('package/' + launcher)).digest('hex')
  const url = pathToFileURL(join(directory, launcher)).href
  if (verified.entry !== url || !verified.current()) throw new Error('boot media changed')
  // Use the same verified package for both ends of the management handoff.
  // Restart confirmation needs an interactive terminal and stays in the
  // separate direct supervisor scenario.
  function open(options: Parameters<typeof openInstalledSupervisor>[0], plan: ProfileReservation): ReturnType<typeof openInstalledSupervisor> {
    const { host, dir, root, legacyRoot, endpointDirectory, maxAdditionalRoots, config, health,
      entry, args, execArgv, readVerifiedCatalog, desiredEnhancedVersion, budget } = options
    return manageInstalledProfile({
      inspect: () => ({
        ...options.inspect(plan), directory, tarball, host, dir, root, legacyRoot, endpointDirectory,
        maxAdditionalRoots, config, health, entry, args, execArgv,
      }),
      readVerifiedCatalog,
      desiredEnhancedVersion,
    }, { kind: 'open' }, budget)
  }
  return { name, version, sha256, url, expected, current: verified.current, open }
}
