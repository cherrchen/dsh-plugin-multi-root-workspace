/**
 * pack:check — is the tarball `pnpm pack` produces actually installable?
 *
 * Reads the artifact store's tarball with the portable streaming reader and
 * asserts metadata, required members, exports, patch rows, every packed
 * JavaScript import graph and the packed declarations for a real consumer.
 *
 * @module scripts/check-pack
 */

import { isBuiltin } from 'node:module'
import { posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { verifyPackedTypes } from './check-packed-types.mjs'
import { ensureTarball, retainArtifact } from './lib/artifact-store.mjs'
import { streamingFileSha256 } from './lib/file-processing.mjs'
import { packTarball } from './lib/pack.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { importSpecifiers, staticOptionalPeerImports, staticSshImports } from './lib/static-ssh-imports.mjs'
import { openTarGz } from './lib/tar.mjs'

const PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'

/** Existing consumers import this helper from this module. */
export { packTarball }

/** Members every bundle must ship — the contract a smoke asserts indirectly. */
const REQUIRED = [
  'package/package.json', 'package/cordis.patch.yml', 'package/README.md',
  'package/README.en.md', 'package/CHANGELOG.md', 'package/CHANGELOG.en.md',
  'package/LICENSE', 'package/THIRD_PARTY_LICENSE', 'package/public/multi-root-mark.svg',
  'package/lib/index.js', 'package/lib/client.js', 'package/lib/windows-runner.js',
  'package/lib/authority-launcher.js',
  'package/lib/install-ssh-deps.js', 'package/lib/wsl-deployment.js', 'package/lib/wsl-bridge.js',
  'package/scripts/install-ssh-deps.mjs', 'package/scripts/initialize-wsl-bridge.mjs',
  'package/runtime/wsl-bridge/bootstrap.cjs', 'package/runtime/wsl-bridge/package.json',
  'package/runtime/wsl-bridge/package-lock.json', 'package/runtime/windows-askpass/Askpass.cs',
  'package/runtime/windows-askpass/askpass.exe', 'package/scripts/windows-broker/install.ps1',
  'package/scripts/windows-broker/service.cs', 'package/scripts/windows-broker/rights.cs',
]

/** Every `default`/`types` target `exports` advertises, recursively. */
function exportTargets(exportsField) {
  const targets = []
  const walk = value => {
    if (typeof value === 'string') { targets.push(value); return }
    if (value !== null && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) {
        if (key === 'default' || key === 'types' || typeof nested === 'object') walk(nested)
      }
    }
  }
  walk(exportsField)
  return targets
}

/** Resolve this package's patch rows to the member they load. */
function moduleTarget(name, pkg) {
  if (name !== PACKAGE_NAME && !name.startsWith(`${PACKAGE_NAME}/`)) return undefined
  const subpath = name === PACKAGE_NAME ? '.' : `.${name.slice(PACKAGE_NAME.length)}`
  const entry = pkg.exports?.[subpath] ?? (subpath === '.' ? pkg.main : undefined)
  const file = typeof entry === 'string' ? entry : entry?.default
  return file === undefined ? undefined : `package/${file.replace(/^\.\//, '')}`
}

function resolveMember(from, specifier, members) {
  const base = posix.join(posix.dirname(from), specifier)
  for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}/index.js`]) {
    if (members.has(candidate)) return candidate
  }
  return undefined
}

/**
 * Verify one packed artifact.
 * @param tarball - path to the `.tgz`.
 * @returns the number of checked members.
 * @throws when any contract fails.
 */
export async function verifyTarball(tarball) {
  const failures = []
  const assert = (ok, message) => { if (!ok) failures.push(message) }

  const members = await openTarGz(tarball, { maxArchiveBytes: 512 * 1024 * 1024 })
  const names = [...members.keys()].sort()
  console.log(`[pack:check] ${tarball}`)
  console.log(`[pack:check] ${names.length} members:`)
  for (const name of names) console.log(`  ${name}`)

  for (const required of REQUIRED) assert(members.has(required), `missing required member ${required}`)
  for (const name of names) {
    assert(!name.startsWith('package/lib/remote-broker.js') && !name.startsWith('package/scripts/ssh-broker/')
      && !name.startsWith('package/lib/types/remote/broker/'), `SSH broker artifact must stay out of the personal-only bundle: ${name}`)
  }

  const manifestEntry = members.has('package/package.json')
    ? await members.read('package/package.json', { maxBytes: 1024 * 1024 }) : undefined
  if (manifestEntry === undefined) throw new Error('[pack:check] no package/package.json — cannot continue')
  const pkg = JSON.parse(manifestEntry.toString('utf8'))
  const optionalPeers = new Set(Object.entries(pkg.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta?.optional === true)
    .map(([name]) => name))

  assert(typeof pkg.icon === 'string' && pkg.icon.startsWith('./') && !pkg.icon.split('/').includes('..'),
    `package.json icon ${String(pkg.icon)} must be a relative in-package path`)
  assert(typeof pkg.icon === 'string' && members.has(`package/${pkg.icon.slice(2)}`),
    `package.json icon ${String(pkg.icon)} is not in the tarball`)

  for (const target of exportTargets(pkg.exports)) {
    if (!target.startsWith('./')) continue
    if (target.includes('*')) {
      const pattern = new RegExp(`^package/${target.slice(2).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`)
      assert(names.some(name => pattern.test(name)), `exports target ${target} matches no packed member`)
      continue
    }
    assert(members.has(`package/${target.slice(2)}`), `exports target ${target} is not in the tarball`)
  }

  const patchEntry = members.has('package/cordis.patch.yml')
    ? await members.read('package/cordis.patch.yml', { maxBytes: 4 * 1024 * 1024 }) : undefined
  if (patchEntry !== undefined) {
    const patch = parse(patchEntry.toString('utf8'))
    const rows = [...(patch.insert ?? []), ...(patch.append ?? []), ...(patch.prepend ?? [])]
    for (const row of rows) {
      if (typeof row?.name !== 'string') continue
      const target = moduleTarget(row.name, pkg)
      if (target === undefined) {
        if (row.name === PACKAGE_NAME || row.name.startsWith(`${PACKAGE_NAME}/`)) {
          failures.push(`cordis.patch.yml row ${row.id ?? row.name} names ${row.name}, which has no resolvable exports entry`)
        }
        continue
      }
      assert(members.has(target), `cordis.patch.yml row ${row.id ?? row.name} resolves to missing ${target}`)
    }
  }

  const queue = names.filter(name => /^package\/lib\/[^/]+\.js$/u.test(name))
  const visited = new Set()
  while (queue.length > 0) {
    const name = queue.pop()
    if (visited.has(name)) continue
    visited.add(name)
    const source = (await members.read(name, { maxBytes: 32 * 1024 * 1024 })).toString('utf8')
    for (const specifier of staticSshImports(source)) {
      assert(false, `${name} statically imports ${specifier}: SSH peers must be host-anchored and loaded on demand`)
    }
    const autoReviewBundle = name === 'package/lib/auto-review-current.js' || name === 'package/lib/auto-review-legacy.js'
    if (!autoReviewBundle) {
      for (const specifier of staticOptionalPeerImports(source, optionalPeers)) {
        assert(false, `${name} statically imports optional peer ${specifier}: it must be loaded on demand`)
      }
    }
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith('.')) continue
      const resolved = resolveMember(name, specifier, members)
      assert(resolved !== undefined, `${name} imports ${specifier}, which is not in the tarball`)
      if (resolved !== undefined && resolved.endsWith('.js') && !visited.has(resolved)) queue.push(resolved)
    }
  }

  {
    const runnerQueue = ['package/lib/windows-runner.js']
    const runnerVisited = new Set()
    while (runnerQueue.length > 0) {
      const name = runnerQueue.pop()
      if (runnerVisited.has(name) || !members.has(name)) continue
      runnerVisited.add(name)
      for (const specifier of importSpecifiers((await members.read(name, { maxBytes: 32 * 1024 * 1024 })).toString('utf8'))) {
        if (specifier.startsWith('.')) {
          const resolved = resolveMember(name, specifier, members)
          assert(resolved !== undefined, `${name} imports ${specifier}, which is not in the tarball`)
          if (resolved !== undefined && resolved.endsWith('.js')) runnerQueue.push(resolved)
        } else {
          assert(isBuiltin(specifier), `${name} imports ${specifier}: the standalone Windows runner may import node builtins only`)
        }
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`[pack:check] FAIL ${failure}`)
    throw new Error(`[pack:check] ${failures.length} missing member(s)`)
  }
  console.log('[pack:check] the packed artifact is complete')
  return names.length
}

async function main() {
  const policy = resolveResourcePolicy()
  const artifact = await ensureTarball({ policy })
  const release = retainArtifact(artifact.key)
  try {
    console.log(`[pack:check] artifact ${artifact.key.slice(0, 12)} (${artifact.reused ? 'reused' : 'packed'}) sha256=${artifact.sha256.slice(0, 16)} size=${artifact.bytes}`)
    if (await streamingFileSha256(artifact.tarball, artifact.bytes) !== artifact.sha256) throw new Error('[pack:check] the artifact changed after packing')
    await verifyTarball(artifact.tarball)
    await verifyPackedTypes(artifact.tarball)
  } finally {
    release()
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[pack:check] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
