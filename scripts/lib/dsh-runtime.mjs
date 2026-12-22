/**
 * Runtime discovery shared by the smoke scripts.
 *
 * Everything here is path-agnostic on purpose: the repository must not hardcode
 * where a dsh installation lives, and the documentation rules forbid absolute
 * machine paths. The CLI, its install anchor, and the profile home are all
 * resolved at run time from the pinned devDependencies or from environment
 * overrides.
 *
 * @module scripts/lib/dsh-runtime
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMap, isScalar, parseDocument } from 'yaml'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { runCommand } from './spawn-child.mjs'
import { openTarGz } from './tar.mjs'

const require = createRequire(import.meta.url)
const resourceCatalog = require('../../scripts/engineering/resource-policy.json')

/** Resolve one governed runtime profile without duplicating its catalog defaults. */
export function runtimeTimeout(resourceProfile = process.env.DSH_RESOURCE_PROFILE ?? 'smoke', env = process.env) {
  const override = process.env.DSH_SMOKE_TIMEOUT_MS
  if (override !== undefined && override !== '') {
    const timeoutMs = Number(override)
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`[dsh-runtime] invalid DSH_SMOKE_TIMEOUT_MS: ${override}`)
    return timeoutMs
  }
  const configured = resourceCatalog.profiles?.[resourceProfile]?.timeoutMs
  return configured ?? resolveResourcePolicy(env).timeoutMs
}

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))

/**
 * Absolute path of the `dsh` CLI entry to drive.
 *
 * Order: `DSH_CLI` override, then the `dsh` binary on PATH, then the pinned
 * devDependency copy. The devDependency copy is last but normally used — it is
 * the only one guaranteed to be the same version the lockfile pins.
 * @returns the CLI entry path.
 */
export function resolveDshCliPath() {
  const override = process.env.DSH_CLI
  if (override !== undefined && override !== '') {
    if (!existsSync(override)) throw new Error(`DSH_CLI points at a missing file: ${override}`)
    return override
  }
  return require.resolve('@deepseek-ai/dsh/lib/bin.js')
}

/**
 * A `require` rooted at the runtime the smoke is driving, so its own copies of
 * the dsh packages are the ones that resolve — not this repository's.
 * @returns the runtime-scoped require.
 */
export function runtimeRequire() {
  return createRequire(resolveDshCliPath())
}

/**
 * The dsh installation anchor: the path the runtime resolves bundles from.
 * @returns the anchor package.json path.
 */
export function resolveInstallAnchor() {
  return runtimeRequire().resolve('@deepseek-ai/dsh/package.json')
}

/**
 * The app-boot module of the runtime under test.
 *
 * Booting through the RUNTIME's own copy is what keeps an in-process smoke
 * faithful to the CLI it claims to exercise: a differently-versioned app-boot
 * from this repository could resolve or compose profiles differently.
 * @returns the app-boot module namespace.
 */
export async function loadAppBoot() {
  const entry = createRequire(resolveInstallAnchor()).resolve('@deepseek-ai/dsh-app-boot')
  return await import(pathToFileURL(entry).href)
}

/**
 * Import one module from the runtime under test.
 *
 * A smoke that drives an Agent uses the RUNTIME's own copies (message
 * constructors, event types) rather than this repository's: the objects it
 * builds must satisfy the very schemas the runtime validates them against.
 * @param name - the module specifier, resolved from the runtime installation.
 * @returns the module namespace.
 */
export async function loadRuntimeModule(name) {
  const entry = runtimeRequire().resolve(name)
  return await import(pathToFileURL(entry).href)
}

/**
 * The profile home a smoke run drives. Always isolated: a smoke must never touch
 * the operator's real `$DSH_HOME`.
 * @param label - short directory label for this smoke run.
 * @returns the scratch home directory (created by the caller via `dsh plugin add`).
 */
export function resolveScratchHome(label) {
  const root = process.env.DSH_SMOKE_HOME ?? join(tmpdir(), 'dsh-multi-root-smoke')
  return join(root, label)
}

/**
 * Refuse to run against a home that could be an operator's real harness home.
 * @param home - the home directory a smoke is about to use.
 */
export function assertIsolatedHome(home) {
  const overridden = process.env.DSH_SMOKE_HOME !== undefined || process.env.DSH_HOME !== undefined
  // The harness home is `$HOME/.dsh` — on Windows the home variable is
  // `USERPROFILE`, so both spellings are refused for the operator's real home.
  const userHome = process.env.HOME ?? process.env.USERPROFILE
  const realHome = userHome === undefined ? undefined : join(userHome, '.dsh')
  if (realHome !== undefined && resolve(home) === resolve(realHome) && !overridden) {
    throw new Error(`refusing to run a smoke against the real harness home (${home})`)
  }
}

/**
 * Run the `dsh` CLI with inherited stdio and a bounded timeout.
 * @param args - CLI arguments (for example `['plugin', '--profile', 'x', 'add', path]`).
 * @param env - extra environment for the child.
 * @returns the exit code.
 */
export async function runDsh(args, env = {}) {
  return (await dshCommand(args, env)).code
}

/**
 * Capture a bounded command's stdout and stderr under the shared supervisor.
 * Overflow is a failure, not silently truncated success.
 * @param command - executable.
 * @param args - argv.
 * @param options - runCommand options.
 * @returns captured output and exit code.
 */
export async function captureCommand(command, args, options = {}) {
  const policy = resolveResourcePolicy(options.env)
  const limit = policy.maxLogBytes
  let stdout = '', stderr = '', bytes = 0, overflow = false
  const result = await runCommand(command, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
    onSpawn(child) {
      for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
        stream.setEncoding('utf8')
        stream.on('data', chunk => {
          bytes += Buffer.byteLength(chunk)
          if (bytes > limit) {
            overflow = true
            child.kill('SIGTERM')
            return
          }
          if (key === 'stdout') stdout += chunk
          else stderr += chunk
        })
      }
      options.onSpawn?.(child)
    },
  })
  if (overflow) throw new Error(`[dsh-runtime] ${command} output exceeded ${limit} bytes`)
  return { stdout, stderr, code: result.code }
}

/** Run one `dsh` CLI invocation with supervised teardown and a bounded timeout. */
async function dshCommand(args, env, options = {}) {
  const timeoutMs = Number(process.env.DSH_SMOKE_TIMEOUT_MS ?? resolveResourcePolicy(env).timeoutMs)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`[dsh-runtime] invalid DSH_SMOKE_TIMEOUT_MS: ${timeoutMs}`)
  if (options.capture === true) {
    return captureCommand(process.execPath, [resolveDshCliPath(), ...args], { ...options, env: { ...process.env, ...env }, timeoutMs })
  }
  return runCommand(process.execPath, [resolveDshCliPath(), ...args], { ...options, env: { ...process.env, ...env }, timeoutMs })
}

/** Capture the `dsh` CLI's bounded stdout and stderr for one invocation. */
export async function captureDsh(args, env = {}, options = {}) {
  return await dshCommand(args, env, { ...options, capture: true })
}

/** Directory the plugin is loaded from (the bundle package root). */
export function pluginPackageDir() {
  return dirname(require.resolve('@dsh-electron/dsh-plugin-multi-root-workspace/package.json'))
}

/**
 * Validate and return a plugin package's `name`/`version` from a parsed manifest.
 * @param manifest - parsed `package.json` value.
 * @param source - human-readable source label for diagnostics.
 * @returns validated package identity.
 */
export function pluginIdentityFromManifest(manifest, source = 'package.json') {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`[dsh-runtime] ${source}: package manifest must be a JSON object`)
  }
  const { name, version } = manifest
  if (typeof name !== 'string' || name === '') {
    throw new Error(`[dsh-runtime] ${source}: package manifest has no string name`)
  }
  if (typeof version !== 'string' || version === '') {
    throw new Error(`[dsh-runtime] ${source}: package manifest has no string version`)
  }
  return { name, version }
}

/**
 * Resolve the package name/version an install source carries: a packed tarball's
 * `package/package.json` or a package directory's `package.json`. Recovery paths
 * (bundle activation and version exemptions) use this so an alias tarball is
 * handled by its own declared name instead of this repository's scoped name.
 * @param source - tarball path, package directory, or the checkout directory.
 * @returns the declared identity.
 */
export async function resolvePluginIdentity(source = pluginPackageDir()) {
  if (typeof source !== 'string' || source === '') {
    throw new Error('[dsh-runtime] plugin source must be a non-empty path')
  }
  const isFile = existsSync(source) && statSync(source).isFile()
  if (isFile || /\.[cm]?tgz$/iu.test(source) || source.endsWith('.tar.gz')) {
    const reader = await openTarGz(source)
    const manifestPath = reader.has('package/package.json')
      ? 'package/package.json'
      : reader.has('package.json') ? 'package.json' : undefined
    if (manifestPath === undefined) throw new Error(`[dsh-runtime] ${source}: tarball has no package.json`)
    const content = await reader.read(manifestPath, { maxBytes: 1024 * 1024 })
    let parsed
    try {
      parsed = JSON.parse(content.toString('utf8'))
    } catch (error) {
      throw new Error(`[dsh-runtime] ${source}: invalid ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return pluginIdentityFromManifest(parsed, `${source}:${manifestPath}`)
  }
  const manifestPath = join(source, 'package.json')
  if (!existsSync(manifestPath)) throw new Error(`[dsh-runtime] plugin source has no package.json: ${source}`)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`[dsh-runtime] ${manifestPath}: invalid package.json: ${error instanceof Error ? error.message : String(error)}`)
  }
  return pluginIdentityFromManifest(parsed, manifestPath)
}

/**
 * Mirrors `PROFILE_PNPM_WORKSPACE` written by `initProfile` in
 * `@deepseek-ai/dsh-app-boot` (a private upstream constant): when a profile
 * has no `pnpm-workspace.yaml` this is the file upstream would write.
 */
const PROFILE_PNPM_WORKSPACE = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n'

/**
 * Make a scratch profile import the store BY COPY before its first install.
 *
 * Why: `packageImportMethod` unset means pnpm imports the global store into
 * `profiles/<name>/node_modules` BY HARDLINK, and a deny ACE the plugin later
 * writes on `$DSH_HOME` then rewrites objects every other link shares — the
 * store itself and other projects. The C2 smoke asserts both halves: positive
 * profiles get the copy setting here, and a deliberately default-method
 * profile proves the ambient deny launch still refuses a hardlinked home.
 *
 * The existing-file path goes through the real `yaml` Document (this is a
 * devDependency — runtime plugin code never imports it) and only when the
 * top level is a genuine mapping with a scalar-or-absent key; anything else —
 * anchors, aliases, flow values, parse errors — is refused rather than
 * guessed, the same conservatism the shipped `isolate-profiles` applies.
 * @param home - the isolated `$DSH_HOME`.
 * @param profile - the profile directory name under `profiles/`.
 */
export function ensureProfileCopyImport(home, profile) {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  const yamlPath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(yamlPath)) {
    writeFileSync(yamlPath, `${PROFILE_PNPM_WORKSPACE}packageImportMethod: copy\n`)
    return
  }
  const document = parseDocument(readFileSync(yamlPath, 'utf8'))
  if (document.errors.length > 0) {
    throw new Error(`cannot extend ${yamlPath}: ${document.errors[0].message}`)
  }
  const contents = document.contents
  if (!isMap(contents)) {
    throw new Error(`cannot extend ${yamlPath}: the top level is not a plain mapping`)
  }
  const existing = contents.get('packageImportMethod', true)
  // An anchored or tagged node is refused too: rewriting it would silently
  // break any alias that names it — ambiguous input is never guessed at.
  const plain = existing === undefined || existing === null
    || (isScalar(existing) && existing.anchor === undefined && existing.tag === undefined)
  if (!plain) throw new Error(`cannot extend ${yamlPath}: packageImportMethod is not a plain scalar`)
  if (isScalar(existing) && existing.value === 'copy') return
  document.set('packageImportMethod', 'copy')
  writeFileSync(yamlPath, document.toString())
}

/**
 * pnpm's supply-chain recovery, confined to the scratch home.
 *
 * pnpm ≥10 refuses a dependency's build scripts unless the profile's
 * `pnpm-workspace.yaml` rules on them. Current sources carry no such
 * dependency — koffi is an optional peer supplied by the host — so the tarball
 * and path installs this smoke drives never reach this path. It stays as a
 * safety net for a source that still carries a native build script (plugin
 * versions ≤ `0.1.20`, or a future dependency); the documented recovery —
 * ruling the pending entries `true` and re-running the same add — is applied
 * ONLY here, inside a verified scratch home; nothing in the repository or the
 * operator's real home is touched. The first add's verbatim output is logged so
 * the docs can quote the exact prompt.
 * @returns the recovered outcome, or the original failure untouched.
 */
async function recoverBuildApproval(first, args, profile, home) {
  const output = `${first.stdout}\n${first.stderr}`
  const pendingFile = join(home, 'profiles', profile, 'pnpm-workspace.yaml')
  const ignored = [...output.matchAll(/Ignored build scripts: ([^\n]+)/g)]
    .flatMap(match => match[1].split(',').map(entry => entry.trim()))
  const hasPendingMarker = existsSync(pendingFile) && readFileSync(pendingFile, 'utf8').includes('set this to true or false')
  if (ignored.length === 0 && !hasPendingMarker) return first
  console.log(`[dsh-runtime] first \`dsh plugin add\` stopped at build approval (exit ${first.code}); verbatim output:`)
  process.stdout.write(first.stdout)
  process.stderr.write(first.stderr)
  // Approve ONLY `koffi` — the native dependency this repository names. Any
  // other ignored build script is a new finding, not something to approve.
  const unapproved = ignored.filter(entry => !/^koffi@/.test(entry))
  if (unapproved.length > 0) {
    console.log('[dsh-runtime] koffi approved; OTHER ignored build scripts were NOT approved:')
    for (const entry of unapproved) console.log(`  ${entry}`)
  }
  let yaml = existsSync(pendingFile) ? readFileSync(pendingFile, 'utf8') : 'packages:\n  - .\n'
  if (/^(\s*['"]?koffi['"]?\s*:\s*)set this to true or false\s*$/m.test(yaml)) {
    yaml = yaml.replace(/^(\s*['"]?koffi['"]?\s*:\s*)set this to true or false\s*$/m, '$1true')
  } else if (/^\s*allowBuilds:\s*$/m.test(yaml)) {
    yaml = yaml.replace(/^(\s*)allowBuilds:\s*$/m, '$1allowBuilds:\n$1  koffi: true')
  } else {
    yaml = `${yaml.trimEnd()}\n\nallowBuilds:\n  koffi: true\n`
  }
  writeFileSync(pendingFile, yaml)
  const stillPending = yaml.match(/^\s*['"]?(\S+?)['"]?\s*:\s*set this to true or false\s*$/gm)
  if (stillPending !== null) {
    console.log('[dsh-runtime] other pending allowBuilds entries were NOT approved:')
    for (const line of stillPending) console.log(`  ${line.trim()}`)
  }
  console.log('[dsh-runtime] applied the documented recovery: `koffi` allowBuild set to `true` in the scratch profile; re-running the same add')
  const second = await captureDsh(args, { DSH_HOME: home })
  if (second.code === 0) {
    console.log('[dsh-runtime] install succeeded after the allowBuilds recovery')
    return second
  }
  console.log(`[dsh-runtime] the add still failed after allowBuilds recovery (exit ${second.code}); verbatim output:`)
  process.stdout.write(second.stdout)
  process.stderr.write(second.stderr)
  return second
}

/**
 * Verify the package actually became a profile bundle, and force the
 * reconciler to look at it when a build-approval-interrupted first add left
 * the dependency half-registered.
 *
 * The plugin manager's reconcile pass only evaluates dependencies that are
 * NEW since before the run. A first `pnpm add` that fails at the
 * build-approval stage has still written the dependency and installed it, so
 * the recovered second add sees it as already present and skips activation —
 * the package sits in `dependencies` while `dsh.profile.bundles` keeps only
 * the template bundles. The supported way to make reconcile evaluate it is a
 * real `remove` + `add` cycle through the same `dsh plugin` command, still
 * inside the scratch home.
 * @param profile - the profile that was just installed into.
 * @param home - the isolated `$DSH_HOME`.
 * @param source - the original add source (reused verbatim).
 * @param args - the original CLI arguments (reused verbatim).
 * @returns 0 when the plugin is an active bundle, 1 otherwise.
 */
async function ensureBundleActivated(profile, home, source, args) {
  const manifestPath = join(home, 'profiles', profile, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const { name } = await resolvePluginIdentity(source)
  if ((manifest.dsh?.profile?.bundles ?? []).includes(name)) return 0
  console.log(`[dsh-runtime] ${name} was installed as a dependency but NOT activated in dsh.profile.bundles — ` +
    'the build-approval-interrupted first add left it already present, so the recovered add\'s reconcile skipped it; ' +
    're-registering through a real `remove` + `add` cycle')
  const removed = await runDsh(['plugin', '--profile', profile, 'remove', name], { DSH_HOME: home })
  if (removed !== 0) {
    console.error(`[dsh-runtime] \`dsh plugin remove ${name}\` failed (exit ${removed}) — cannot force bundle activation`)
    return removed
  }
  const readded = await runDsh(args, { DSH_HOME: home })
  if (readded !== 0) return readded
  const after = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if ((after.dsh?.profile?.bundles ?? []).includes(name)) {
    console.log('[dsh-runtime] bundle activation confirmed after remove + add')
    return 0
  }
  console.error(`[dsh-runtime] ${name} is STILL absent from dsh.profile.bundles after remove + add — ` +
    'the plugin manager did not recognize the package as a bundle')
  return 1
}

/**
 * Candidate-only exact installation exemption, confined to a disposable smoke home.
 * @param profile - the profile to install into.
 * @param home - the isolated `$DSH_HOME`.
 * @param source - what `dsh plugin add` installs: this package's directory, or a
 *   packed tarball path (`smoke:packed` proves the shipped artifact, not the
 *   checkout).
 */
export async function installPluginProfile(profile, home, source = pluginPackageDir()) {
  assertIsolatedHome(home)
  // The profile gets `packageImportMethod: copy` BEFORE the first install:
  // pnpm's default is hardlink import, and a hardlinked profile makes the
  // protected $DSH_HOME unsafe to deny (the C1 preflight would then refuse
  // every Full-access launch this smoke tries to exercise).
  ensureProfileCopyImport(home, profile)
  const args = ['plugin', '--profile', profile, 'add', source]
  // In warn mode the exemption is granted UP FRONT, not only on a rejected
  // first add: the first add can be stopped by an earlier gate (pnpm's build
  // approval) and then only reach the version check inside
  // `ensureBundleActivated`'s remove + add cycle — a path with no recovery of
  // its own. An unneeded grant is a harmless profile record; a runtime too
  // old to know `allow-version` answers nonzero and is ignored, because such
  // runtimes do not gate installs at all.
  if (process.env.DSH_MULTI_ROOT_COMPAT === 'warn') {
    const granted = await grantVersionExemption(profile, home, source)
    if (granted !== 0) {
      console.log(`[dsh-runtime] up-front allow-version grant exited ${granted}; ` +
        'continuing — the reactive grant below still covers a runtime that refuses it before the profile exists')
    }
  }
  let first = await captureDsh(args, { DSH_HOME: home })
  if (first.code === 0) {
    const output = `${first.stdout}\n${first.stderr}`
    // The shipped tarball must install without asking to approve koffi's build
    // script: koffi is a host-provided optional peer now. Other ignored build
    // scripts belong to the runtime or profile template, so they warn rather
    // than fail this smoke.
    const ignored = [...output.matchAll(/Ignored build scripts: ([^\n]+)/g)]
      .flatMap(match => match[1].split(',').map(entry => entry.trim()))
    const koffiIgnored = ignored.some(entry => /^koffi@/u.test(entry))
    const koffiPending = /^\s*['"]?koffi['"]?\s*:\s*set this to true or false\s*$/mu.test(output)
    if (koffiIgnored || koffiPending) {
      console.error('[dsh-runtime] the first `dsh plugin add` exited 0 but pnpm still asked to approve koffi\'s build script:')
      process.stdout.write(output)
      return 1
    }
    if (ignored.length > 0) {
      console.warn('[dsh-runtime] pnpm reported ignored build scripts for other packages (not koffi); continuing:')
      for (const entry of ignored) console.warn(`  ${entry}`)
    }
    console.log(`[dsh-runtime] first \`dsh plugin add ${source.endsWith('.tgz') ? '<tgz>' : source}\` exited 0 — no build-approval stop`)
    return 0
  }
  first = await recoverBuildApproval(first, args, profile, home)
  if (first.code === 0) return await ensureBundleActivated(profile, home, source, args)
  if (process.env.DSH_MULTI_ROOT_COMPAT !== 'warn' || !first.stderr.includes('allow-version')) {
    process.stderr.write(first.stderr)
    return first.code
  }
  const allowed = await grantVersionExemption(profile, home, source)
  if (allowed !== 0) return allowed
  const readded = await runDsh(args, { DSH_HOME: home })
  if (readded !== 0) return readded
  return await ensureBundleActivated(profile, home, source, args)
}

/**
 * Grant this package's exact-version install exemption on the smoke runtime.
 * @param profile - the profile to exempt the install in.
 * @param home - the isolated `$DSH_HOME`.
 * @returns the `dsh plugin allow-version` exit code.
 */
async function grantVersionExemption(profile, home, source) {
  const plugin = await resolvePluginIdentity(source)
  const runtime = runtimeRequire()('@deepseek-ai/dsh/package.json').version
  return await runDsh(['plugin', '--profile', profile, 'allow-version', `${plugin.name}@${plugin.version}`,
    '--dsh-version', runtime, '--accept-risk'], { DSH_HOME: home })
}
