/**
 * pack:check — is the tarball `pnpm pack` produces actually installable?
 *
 * The release publishes exactly this archive, and every smoke asserts the
 * CHECKOUT works; a build that drops a shared chunk, a `cordis.patch.yml` row
 * whose module was never emitted, or an `exports` entry pointing at a missing
 * `types` file all ship broken while every test stays green. This check reads
 * the artifact produced by the artifact store (packing once per input digest),
 * reads the tarball PORTABLY (a gzip+tar reader in `scripts/lib/tar.mjs` — no
 * GNU `tar` dependency, so the same check runs on Windows CI), and asserts:
 *
 * - the metadata and entry files the bundle contract names are present;
 * - the declared plugin-manager icon is a relative in-package path that ships;
 * - every `default`/`types` file `package.json` `exports` advertises exists;
 * - every module a `cordis.patch.yml` row resolves inside THIS package exists;
 * - every relative `import`/`from` specifier in every packed `lib/*.js`
 *   resolves to a packed file (a missing shared chunk fails loudly);
 * - the packed declarations resolve for a real consumer
 *   (`scripts/check-packed-types.mjs`);
 * - the complete member list is printed for the log.
 *
 * @module scripts/check-pack
 */

import { isBuiltin } from 'node:module'
import { posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { verifyPackedTypes } from './check-packed-types.mjs'
import { ensureTarball } from './lib/artifact-store.mjs'
import { fileSha256, packTarball } from './lib/pack.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { importSpecifiers, staticOptionalPeerImports, staticSshImports } from './lib/static-ssh-imports.mjs'
import { readTarGz } from './lib/tar.mjs'

const PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'

/** Existing consumers import these helpers from this module. */
export { packTarball, readTarGz }

/** Members every bundle must ship — the contract a smoke asserts indirectly. */
const REQUIRED = [
  'package/package.json',
  'package/cordis.patch.yml',
  'package/README.md',
  'package/README.en.md',
  'package/CHANGELOG.md',
  'package/CHANGELOG.en.md',
  'package/LICENSE',
  'package/THIRD_PARTY_LICENSE',
  'package/public/multi-root-mark.svg',
  'package/lib/index.js',
  'package/lib/client.js',
  'package/lib/windows-runner.js',
  'package/lib/install-ssh-deps.js',
  'package/lib/wsl-deployment.js',
  'package/lib/wsl-bridge.js',
  'package/scripts/install-ssh-deps.mjs',
  'package/scripts/initialize-wsl-bridge.mjs',
  'package/runtime/wsl-bridge/bootstrap.cjs',
  'package/runtime/wsl-bridge/package.json',
  'package/runtime/wsl-bridge/package-lock.json',
  'package/runtime/windows-askpass/Askpass.cs',
  'package/runtime/windows-askpass/askpass.exe',
  'package/scripts/windows-broker/install.ps1',
  'package/scripts/windows-broker/service.cs',
  'package/scripts/windows-broker/rights.cs',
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

/**
 * Resolve a patch row's `name` to the file it loads inside THIS package —
 * the bare name reads `exports['.']`, a subpath reads `exports['./sub']`.
 * Other packages' rows are not this tarball's business.
 */
function moduleTarget(name, pkg) {
  if (name !== PACKAGE_NAME && !name.startsWith(`${PACKAGE_NAME}/`)) return undefined
  const subpath = name === PACKAGE_NAME ? '.' : `.${name.slice(PACKAGE_NAME.length)}`
  const entry = pkg.exports?.[subpath] ?? (subpath === '.' ? pkg.main : undefined)
  const file = typeof entry === 'string' ? entry : entry?.default
  return file === undefined ? undefined : `package/${file.replace(/^\.\//, '')}`
}

/** `a.js`, `a.json`, or `a/index.js`-style resolution inside the member set. */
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
export function verifyTarball(tarball) {
  const failures = []
  const assert = (ok, message) => { if (!ok) failures.push(message) }

  const members = readTarGz(tarball)
  const names = [...members.keys()].sort()
  console.log(`[pack:check] ${tarball}`)
  console.log(`[pack:check] ${names.length} members:`)
  for (const name of names) console.log(`  ${name}`)

  for (const required of REQUIRED) assert(members.has(required), `missing required member ${required}`)
  for (const name of names) {
    assert(!name.startsWith('package/lib/remote-broker.js') && !name.startsWith('package/scripts/ssh-broker/')
      && !name.startsWith('package/lib/types/remote/broker/'), `SSH broker artifact must stay out of the personal-only bundle: ${name}`)
  }

  const manifestEntry = members.get('package/package.json')
  if (manifestEntry === undefined) throw new Error('[pack:check] no package/package.json — cannot continue')
  const pkg = JSON.parse(manifestEntry.toString('utf8'))
  const optionalPeers = new Set(Object.entries(pkg.peerDependenciesMeta ?? {})
    .filter(([, meta]) => meta?.optional === true)
    .map(([name]) => name))

  // Plugin-manager artwork: DSH reads this relative path from the manifest
  // and embeds the file as a data URL. An absolute path, an escaped path or
  // a dropped file silently falls back to the default plugin glyph.
  assert(typeof pkg.icon === 'string' && pkg.icon.startsWith('./') && !pkg.icon.split('/').includes('..'),
    `package.json icon ${String(pkg.icon)} must be a relative in-package path`)
  assert(typeof pkg.icon === 'string' && members.has(`package/${pkg.icon.slice(2)}`),
    `package.json icon ${String(pkg.icon)} is not in the tarball`)

  for (const target of exportTargets(pkg.exports)) {
    if (!target.startsWith('./')) continue
    if (target.includes('*')) {
      // Subpath patterns (`./locale/*.json`) name a family: at least one
      // packed member must match, and `*` may span `/`.
      const pattern = new RegExp(`^package/${target.slice(2).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`)
      assert(names.some(name => pattern.test(name)), `exports target ${target} matches no packed member`)
      continue
    }
    assert(members.has(`package/${target.slice(2)}`), `exports target ${target} is not in the tarball`)
  }

  const patchEntry = members.get('package/cordis.patch.yml')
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

  // Follow the import graph from EVERY packed lib/*.js entry: a chunk the
  // bundler emitted but `files` dropped must fail here, not at the user's
  // first `dsh plugin add`.
  const queue = names.filter(name => /^package\/lib\/[^/]+\.js$/.test(name))
  const visited = new Set()
  while (queue.length > 0) {
    const name = queue.pop()
    if (visited.has(name)) continue
    visited.add(name)
    const source = members.get(name).toString('utf8')
    for (const specifier of staticSshImports(source)) {
      assert(false, `${name} statically imports ${specifier}: SSH peers must be host-anchored and loaded on demand`)
    }
    // The two Auto Review BUNDLE ENTRIES are opt-in, separate artifacts whose
    // frozen fork statically imports its reviewer peers. A shared chunk must
    // not inherit the exemption: only these exact entries may do it.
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

  // lib/windows-runner.js executes as a SEPARATE Node process: the host's
  // in-process plugin package resolution does not apply, so its whole static
  // module graph may import `node:` builtins only. It reaches the upstream
  // ACL package dynamically through `--upstream-runner`, never through a
  // static bare specifier (CI run 38131613042: ERR_MODULE_NOT_FOUND from the
  // installed tarball before main() could fail closed).
  {
    const runnerQueue = ['package/lib/windows-runner.js']
    const runnerVisited = new Set()
    while (runnerQueue.length > 0) {
      const name = runnerQueue.pop()
      if (runnerVisited.has(name) || !members.has(name)) continue
      runnerVisited.add(name)
      for (const specifier of importSpecifiers(members.get(name).toString('utf8'))) {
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
  console.log(`[pack:check] artifact ${artifact.key.slice(0, 12)} (${artifact.reused ? 'reused' : 'packed'}) sha256=${artifact.sha256.slice(0, 16)} size=${artifact.bytes}`)
  if (await fileSha256(artifact.tarball) !== artifact.sha256) throw new Error('[pack:check] the artifact changed after packing')
  verifyTarball(artifact.tarball)
  await verifyPackedTypes(artifact.tarball)
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[pack:check] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
