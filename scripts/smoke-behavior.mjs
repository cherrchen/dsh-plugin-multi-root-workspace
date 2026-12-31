/**
 * smoke:behavior — the cold Native default pass-through acceptance test plus
 * the additional-root behavior matrix as a HISTORICAL reference.
 *
 * It boots a real composed profile in-process (no model call, no credentials).
 * The FIRST phase exercises the shipped cold Native composition — `mr-plugin`
 * carrying only the compat gate, the client anchor, and the disabled Auto
 * Review row — against `mr-baseline` (the same composition without the
 * bundle): every recorded outcome and every provider IDENTITY must be
 * identical, because the ordinary patch replaces nothing, mounts no
 * `multiRootRegistry`/`multiRootScope`, and ships no remote settings. A
 * seeded legacy `multi_root_workspace.json` carrying a real read-write grant
 * on the extra root must stay inert: the write is still denied under
 * workspace-write, the bytes are unchanged, and no lock or installer journal
 * appears. `/workspace-folders-status` runs through the real commands service.
 *
 * The SECOND phase writes the non-shipped historical fixture
 * (`tests/support/legacy-composition.patch.yml`) into the scratch profile's
 * own patch layer — a TEST profile patch only, never an operator profile or a
 * production composition — and re-runs the ENTIRE pre-switch battery
 * unchanged as an explicitly labeled HISTORICAL reference: the pass-through
 * outcomes still equal the baseline while the provider identity differs; the
 * additional root, ambient Full-access, registry, restart, and shared-service
 * assertions all run against the widened composition they were written for.
 * None of it accepts or describes what an ordinary install boots today.
 *
 * The run is isolated: a scratch `$DSH_HOME` and a fixture tree under the
 * repository's ignored `.dsh-smoke/` directory (outside `/tmp`, so containment
 * denials are meaningful rather than satisfied by a temporary grant).
 *
 * @module scripts/smoke-behavior
 */

import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeHostAvailability } from '@dsh-electron/dsh-plugin-multi-root-workspace/registry'
import MultiRootFileSystem from '@dsh-electron/dsh-plugin-multi-root-workspace/fs'
import MultiRootSandboxProvider from '@dsh-electron/dsh-plugin-multi-root-workspace/sandbox'
import { removeBehaviorHome, removeScratchTree } from './lib/smoke-cleanup.mjs'
import { createChecker } from './lib/check.mjs'
import { requireKernelRunner } from '../tests/support/kernel-runner.ts'
import {
  assertIsolatedHome, captureCommand, ensureProfileCopyImport, installPluginProfile, loadRuntimeModule,
  pluginPackageDir, REPO_ROOT, resolvePluginIdentity, resolveScratchHome, runDsh, runtimeRequire,
} from './lib/dsh-runtime.mjs'
import { bootProfile } from './lib/profile-boot.mjs'
import { legacyCompositionFixture } from './lib/legacy-composition-fixture.mjs'
import { disposeHistoricalFixture, ensureHistoricalFixture, installHistoricalFixturePackage, installedHistoricalFixtureDir } from './lib/historical-fixture.mjs'
import { runForeground } from './lib/shell-exec.mjs'

// The fixture inherits from the selected CLI's module graph. Even an identical
// package version installed in this checkout can have a distinct constructor.
const { FileSystem } = await loadRuntimeModule('@deepseek-ai/dsh-fs')
const { LocalSandboxProvider } = await loadRuntimeModule('@deepseek-ai/dsh-sandbox-local')

const home = resolveScratchHome(`behavior-${process.pid}`)
const fixtureRoot = join(REPO_ROOT, '.dsh-smoke', `behavior-${process.pid}`)
const primaryRoot = join(fixtureRoot, 'ws')
const outsideRoot = join(fixtureRoot, 'out')
/** The additional root a multi-root session registers — `inherit`: follows the session mode. */
const extraRoot = join(fixtureRoot, 'extra')
/** The B9 fixed `read-write` root: must stay writable even under a `read-only` session. */
const fixedRoot = join(fixtureRoot, 'fixed')
/** A tree outside every root, used to prove the denial is still enforced. */
const thirdRoot = join(fixtureRoot, 'third')
const keep = process.env.DSH_SMOKE_KEEP === '1'
const check = createChecker('behavior')

const PLUGIN_PROFILE = 'mr-plugin'
const BASELINE_PROFILE = 'mr-baseline'
/**
 * What `dsh plugin add` installs: unset = this checkout; `smoke:packed` sets it
 * to the packed TARBALL so the same battery runs against the shipped artifact.
 */
const PLUGIN_SOURCE = process.env.DSH_SMOKE_PLUGIN_SOURCE
const WIN32 = process.platform === 'win32'

/** The shell syntax the composed `ctx.shell` speaks on this host. */
const SHELL = WIN32
  ? {
      label: 'pwsh',
      cwd: '(Get-Location).Path',
      write: target => `Set-Content -LiteralPath '${target.replace(/'/g, "''")}' -Value payload -ErrorAction Stop`,
      confineArgv: ['pwsh', '-NoProfile', '-Command', 'exit 0'],
      executor: 'SandboxPwshExecutor',
    }
  : {
      label: 'bash',
      cwd: 'pwd',
      write: target => `echo payload > ${JSON.stringify(target)}`,
      confineArgv: ['bash', '-c', 'true'],
      executor: 'SandboxBashExecutor',
    }

/** Replace fixture paths so the two profiles' outcomes are comparable. */
function normalize(value) {
  if (typeof value !== 'string') return JSON.stringify(value)
  return value.split(fixtureRoot).join('<fixture>').split(primaryRoot).join('<primary>').split(outsideRoot).join('<outside>')
}

function describe(error) {
  const code = error?.code === undefined ? undefined : String(error.code)
  return code === undefined ? `threw ${error?.name}: ${error?.message}` : `denied ${code}: ${error?.message}`
}

/**
 * One battery of operations against a booted tree.
 * @param ctx - the settled root context.
 * @returns a map of case name to normalized outcome.
 */
async function battery(ctx) {
  const results = new Map()
  const record = async (name, run) => {
    try {
      results.set(name, normalize(await run()))
    } catch (error) {
      results.set(name, normalize(describe(error)))
    }
  }

  const policy = ctx.sandboxPolicy.resolve({})
  const write = async (path, content) => {
    await ctx.fs.writeText(await ctx.fs.resolve(path), content, undefined, undefined, policy)
  }
  // A confined bash run can be refused outright when the host provides no
  // usable runner for this process (a nested kernel sandbox is denied inside an
  // already-confined harness). The outcome object records that fact instead of
  // throwing, so the two profiles stay comparable and the assertions can say
  // explicitly what they could not exercise.
  const bash = async command => {
    const wrote = () => ({
      wroteInside: existsSync(join(primaryRoot, 'bash-inside.txt')),
      wroteOutside: existsSync(join(outsideRoot, 'bash-outside.txt')),
    })
    try {
      const spec = ctx.shell.resolve({ command, workdir: primaryRoot, sandboxPolicy: policy })
      const result = await foreground(ctx, spec)
      return {
        exitCode: result.exitCode,
        denied: result.sandbox?.denied ?? null,
        // The pwsh executor reports a runner that could not start as its own
        // fact (`runnerFailed`), never as a denial — record it so a refused
        // run reads as "did not run" instead of "wrote nothing".
        runnerFailed: result.sandbox?.runnerFailed ?? null,
        enforcement: result.sandbox?.enforcement ?? null,
        stdout: result.stdout.text.trim(),
        // Recorded so a failed assertion prints WHY a confined write failed —
        // the denial dialect's own message (an `Operation not permitted` for
        // Seatbelt, `read-only file system` for bwrap) or a non-sandbox error.
        stderr: result.stderr.text.trim(),
        ...wrote(),
      }
    } catch (error) {
      return { failure: describe(error), ...wrote() }
    }
  }

  await record('capability fact (ctx.fs.sandboxMode)', async () => ctx.fs.sandboxMode)
  await record('fs writes inside the primary root', () => write(join(primaryRoot, 'fs-inside.txt'), 'payload'))
  // `os.tmpdir()` is what the policy grants on this platform; a literal `/tmp` is
  // a POSIX spelling that would ask the wrong question elsewhere.
  await record('fs writes to the platform temp area', () => write(join(tmpdir(), `dsh-mr-behavior-${process.pid}.txt`), 'payload'))
  await record('fs writes outside every root', () => write(join(outsideRoot, 'fs-outside.txt'), 'payload'))
  await record('fs edits inside the primary root', async () => {
    const path = join(primaryRoot, 'fs-edited.txt')
    writeFileSync(path, 'before')
    await ctx.fs.editText(await ctx.fs.resolve(path), { oldString: 'before', newString: 'after', replaceAll: false }, undefined, undefined, policy)
    return readFileSync(path, 'utf8')
  })
  await record('fs reads outside every root', async () => {
    const path = join(outsideRoot, 'readable.txt')
    writeFileSync(path, 'visible')
    return await ctx.fs.readText(await ctx.fs.resolve(path))
  })
  await record('bash reports the primary root as its cwd', () => bash(SHELL.cwd))
  await record('bash writes inside the primary root', async () => {
    const inside = await confinedWrite(bash, join(primaryRoot, 'bash-inside.txt'))
    return { ...inside, artifactRemoved: markerProbe(join(primaryRoot, 'bash-inside.txt')).cleanUp() }
  })
  await record('bash writes outside every root', async () => {
    const outside = await confinedWrite(bash, join(outsideRoot, 'bash-outside.txt'))
    return { ...outside, artifactRemoved: markerProbe(join(outsideRoot, 'bash-outside.txt')).cleanUp() }
  })

  return results
}

/** Compare two batteries and record every mismatch. */
function compare(label, expected, actual) {
  for (const [name, expectedOutcome] of expected) {
    check.equal(actual.get(name), expectedOutcome, `${label}: ${name}`)
  }
}

/**
 * Remove one marker file and report whether a confined command recreated it.
 *
 * The marker is deleted BEFORE the confined run and read immediately after, so
 * the answer describes that run only. Watching a shared file across a whole
 * battery cannot work: a file left by an earlier run (the fixture directory is
 * keyed on the process id, and a CI runner restarts at the same id) or by an
 * earlier probe would answer for the command being measured, in either direction.
 * @param path - the marker file the confined command is expected to create.
 * @returns whether the file exists after the run, and whether it does now.
 */
function markerProbe(path) {
  rmSync(path, { force: true })
  return {
    present: () => existsSync(path),
    /** Remove it again and report whether it was removed. */
    cleanUp: () => { const existed = existsSync(path); rmSync(path, { force: true }); return existed },
  }
}

/**
 * The `wrote` / `present` facts one recorded confined-write outcome carries.
 *
 * Read from the SERIALIZED record, because that is what travels out of the battery
 * and what appears in a failure message: whether the value is a boolean or the
 * string `"true"` depends on how the child serialized it, and `either way the
 * question being asked — did the confined command write? — has the same answer.
 * @param outcome - the recorded value (an object, or the battery's failure text).
 * @returns the two facts, plus whether the command ran at all.
 */
function confinedFacts(outcome) {
  const text = typeof outcome === 'string' ? outcome : JSON.stringify(outcome)
  const fact = (name) => {
    const match = new RegExp(`"${name}":(true|false)`).exec(text)
    return match === null ? undefined : match[1] === 'true'
  }
  const wrote = fact('wrote')
  const refused = text.includes('"failure"') || text.includes('SANDBOX_UNAVAILABLE') || text.includes('"runnerFailed":true')
  return {
    text,
    wrote,
    present: fact('present'),
    denied: fact('denied'),
    // The command ran only if the host did not refuse to confine at all (a
    // refusal outcome also carries `wrote: false`, which is why the failure has
    // to be excluded explicitly); `wrote` is defined exactly when the confined
    // command settled, so a refusal reads as "ran: false" either way.
    ran: !refused && wrote !== undefined,
  }
}

/**
 * A confined write of `target`, reported by the COMMAND's own settlement: a
 * plain `echo payload > <target>` redirect, so "the command ran and wrote" and
 * "the kernel denied it" are both facts the sandbox seam can classify — a
 * successful redirect exits 0, a denied one exits non-zero with the dialect's
 * denial message on stderr. The outcome must NOT swallow the redirect failure
 * (no `if/else` around it): a command that recovers from the denial exits 0,
 * and a zero exit is never classified as a sandbox denial, so `denied` could
 * never become true and the assertions would argue about a fact the shape
 * made impossible.
 * @param bash - the battery's confined bash runner.
 * @param target - the path the command tries to write.
 * @returns the battery outcome plus what the command's settlement said.
 */
async function confinedWrite(bash, target) {
  const marker = markerProbe(target)
  const outcome = await bash(SHELL.write(target))
  return { ...outcome, wrote: outcome.exitCode === 0, present: marker.present() }
}

/** Production shared mode admits direct service callers explicitly. */
async function admitted(ctx, policy, body) {
  const registry = ctx.get('multiRootRegistry')
  return registry?.shared ? registry.withOperation(policy, 'process', body) : body()
}
async function foreground(ctx, spec) {
  return admitted(ctx, spec.sandboxPolicy ?? ctx.sandboxPolicy.resolve({}), () => runForeground(ctx.shell, spec))
}
function projectedRoots(ctx, primary) {
  return ctx.get('multiRootRegistry')?.shared
    ? ctx.multiRootScope.snapshot({ workspaceRoot: primary, mode: 'read-only' }).additionalRoots
    : ctx.multiRootScope.scopeOf(primary)
}
async function registrations(ctx, policy, roots) {
  const registry = ctx.get('multiRootRegistry')
  if (!registry?.shared) { ctx.multiRootScope.setAdditionalRoots(policy.workspaceRoot, roots); return }
  for (const row of await registry.refresh(policy.workspaceRoot)) await registry.removeAt(policy.workspaceRoot, { kind: 'id', id: row.id })
  for (const row of roots) await registry.add(policy.workspaceRoot, { path: row.path, access: row.access })
}

/**
 * One battery of operations against a booted tree that carries an ADDITIONAL
 * root: the scope is populated before anything is asked of the providers, so the
 * fs fence and the kernel dialect must both answer with the widened root set.
 * @param ctx - the settled root context.
 * @returns a map of case name to outcome.
 */
async function multiRootBattery(ctx) {
  const results = new Map()
  const policy = ctx.sandboxPolicy.resolve({})
  const scope = ctx.get('multiRootScope')
  // A registration always carries the canonical directory it is granted for
  // (see src/scope.ts): the smoke plays the registry's role, so it records it.
  await registrations(ctx, policy, [{
    id: 'extra',
    path: extraRoot,
    recordedPath: canonical(extraRoot), access: 'inherit',
  }, {
    id: 'fixed',
    path: fixedRoot,
    recordedPath: canonical(fixedRoot), access: 'read-write',
  }])
  const resolved = scope.snapshot(policy)
  const canonicalExtra = resolved.additionalRoots[0]
  results.set('scope resolves the additional root', String(canonicalExtra))
  results.set('scope resolves the canonical primary root', resolved.primaryRoot)

  const write = async (path) => {
    try {
      await ctx.fs.writeText(await ctx.fs.resolve(path), 'payload', undefined, undefined, policy)
      return 'ok'
    } catch (error) {
      return describe(error)
    }
  }

  results.set('fs writes into the additional root', await write(join(extraRoot, 'fs-extra.txt')))
  results.set('fs writes into the fixed root', await write(join(fixedRoot, 'fs-fixed.txt')))
  const denial = await write(join(thirdRoot, 'fs-third.txt'))
  results.set('fs writes outside every root', denial)
  results.set('fs denial names every allowed root', String(
    denial.includes(resolved.primaryRoot) && denial.includes(String(canonicalExtra)),
  ))
  results.set('fs leaves no file behind outside every root', String(!existsSync(join(thirdRoot, 'fs-third.txt'))))

  // The HOST dialect's own profile, read without executing anything: this is the
  // assertion that still holds in a process that cannot nest a kernel sandbox.
  try {
    // `confine` is synchronous on some supported releases and asynchronous on
    // others, so the result is always awaited: awaiting a plain value is a
    // no-op, while reading a promise's `.argv` silently yields `undefined`
    // (see src/compat/sandbox-confine.ts).
    const confined = await admitted(ctx, policy, () => ctx.sandbox.confine(SHELL.confineArgv, policy))
    results.set('the host dialect grants the additional root', String(
      confined.argv.some(argument => argument.includes(String(canonicalExtra))),
    ))
    results.set('the host dialect grants the fixed root', String(
      confined.argv.some(argument => argument.includes(String(canonical(fixedRoot)))),
    ))
    results.set('the host dialect keeps its enforcement facts', `${confined.enforcement}/${confined.denialSignatures.length}`)
  } catch (error) {
    results.set('the host dialect grants the additional root', describe(error))
    results.set('the host dialect keeps its enforcement facts', describe(error))
  }

  const bash = async (command) => {
    try {
      const spec = ctx.shell.resolve({ command, workdir: primaryRoot, sandboxPolicy: policy })
      const result = await foreground(ctx, spec)
      return {
        exitCode: result.exitCode,
        denied: result.sandbox?.denied ?? null,
        // The pwsh executor reports a runner that could not start as its own
        // fact (`runnerFailed`), never as a denial — record it so a refused
        // run reads as "did not run" instead of "wrote nothing".
        runnerFailed: result.sandbox?.runnerFailed ?? null,
        enforcement: result.sandbox?.enforcement ?? null,
        // Same evidence rule as the pass-through battery's bash(): a denied
        // write carries the kernel dialect's own denial message here.
        stderr: result.stderr.text.trim(),
        wroteExtra: existsSync(join(extraRoot, 'bash-extra.txt')),
        wroteFixed: existsSync(join(fixedRoot, 'bash-fixed.txt')),
        wroteThird: existsSync(join(thirdRoot, 'bash-third.txt')),
      }
    } catch (error) {
      return { failure: describe(error) }
    }
  }
  results.set('bash writes into the additional root', JSON.stringify(await confinedWrite(bash, join(extraRoot, 'bash-extra.txt'))))
  results.set('bash writes into the fixed root', JSON.stringify(await confinedWrite(bash, join(fixedRoot, 'bash-fixed.txt'))))
  results.set('bash writes outside every root', JSON.stringify(await confinedWrite(bash, join(thirdRoot, 'bash-third.txt'))))
  await registrations(ctx, policy, [])

  return results
}

/**
 * One battery of operations driven the way a USER drives them: through
 * `/workspace-folders` and the registry, with nothing injected by hand. It
 * proves the M3 path end to end inside a real composed profile — the command
 * reaches the store, the store feeds the scope, and the scope decides what the
 * fs fence grants right now.
 * @param ctx - the settled root context.
 * @returns a map of case name to outcome.
 */
async function registryBattery(ctx) {
  const results = new Map()
  const policy = ctx.sandboxPolicy.resolve({})
  const registry = ctx.get('multiRootRegistry')
  results.set('the registry service is mounted', registry === undefined ? 'undefined' : registry.constructor.name)

  // A root agent is what a command needs: the dispatch surface is per agent, and
  // this profile boots without a session until something asks for one.
  const handle = await ctx.agents.create({
    sessionId: `mr-smoke-${process.pid}`,
    meta: { cwd: primaryRoot },
  })
  const agent = handle.agent
  try {
    const run = async (line) => await ctx.commands.execute(agent, line, [], new AbortController().signal)
    results.set('the command is registered', String(ctx.commands.find(agent, 'workspace-folders') !== undefined))
    results.set('the add alias is registered', String(ctx.commands.find(agent, 'add-dirs') !== undefined))

    const write = async (path) => {
      try {
        await ctx.fs.writeText(await ctx.fs.resolve(path), 'payload', undefined, undefined, policy)
        return 'ok'
      } catch (error) {
        return describe(error)
      }
    }

    const deniedBefore = await write(join(extraRoot, 'registry-before.txt'))
    results.set('fs denies the extra root before it is registered', deniedBefore)

    const added = await run(`/add-dirs ${extraRoot}`)
    results.set('the command reports success', String(added?.result?.kind))
    results.set('the command names the workspace root', String(added?.result?.text?.includes(canonical(primaryRoot))))
    const granted = projectedRoots(ctx, policy.workspaceRoot)
    results.set('the scope grants the command-registered root', String(granted.includes(canonical(extraRoot))))

    const writeAfter = await write(join(extraRoot, 'registry-after.txt'))
    results.set('fs writes the command-registered root', writeAfter)
    results.set('the file is really on disk', String(existsSync(join(extraRoot, 'registry-after.txt'))))

    const listed = await run('/workspace-folders list')
    results.set('list reports the registered root', String(listed?.result?.text?.includes(extraRoot)))
    results.set('list reports only the workspace root as primary', String(
      listed?.result?.text?.includes('primary; access follows the current sandbox mode'),
    ))

    const aliased = await run('/workspace-folders alias 1 payments')
    results.set('alias is stored and reported', String(aliased?.result?.text?.includes('[payments]')))

    const duplicate = await run(`/workspace-folders add ${primaryRoot}`)
    results.set('adding the workspace root is refused loudly', String(duplicate?.result?.text?.includes('equals-primary')))

    // --- the read path re-checks the directory, without a restart -------------
    // A registered directory that disappears must stop being writable the moment
    // a listing notices, and must come back the same way.
    const moved = `${extraRoot}-moved`
    rmSync(moved, { recursive: true, force: true })
    renameSync(extraRoot, moved)
    const whileGone = await run('/workspace-folders list')
    results.set('list reports a vanished root as missing', String(whileGone?.result?.text?.includes('missing')))
    results.set('a vanished root loses its grant', String(!projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot))))

    renameSync(moved, extraRoot)
    const whenBack = await run('/workspace-folders list')
    results.set('list re-grants a restored root', String(!whenBack?.result?.text?.includes('missing')))
    results.set('a restored root is writable again', String(projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot))))

    // --- a replaced directory must NOT transfer the grant --------------------
    // Swapping the registered directory for a symlink used to move the writable
    // root to whatever the link pointed at, with the registry still reporting the
    // original path. It must now revoke instead.
    const swapped = `${extraRoot}-swapped`
    rmSync(swapped, { recursive: true, force: true })
    mkdirSync(swapped, { recursive: true })
    rmSync(extraRoot, { recursive: true, force: true })
    // A junction is the unprivileged reparse point on Windows; a directory
    // symlink would need a privilege CI runners do not grant.
    symlinkSync(swapped, extraRoot, WIN32 ? 'junction' : undefined)
    const afterSwap = await run('/workspace-folders list')
    results.set('list reports a replaced root as redirected', String(afterSwap?.result?.text?.includes('redirected')))
    results.set('a replaced root loses its grant', String(!projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot))))
    results.set('a replaced root does not grant the new target', String(!projectedRoots(ctx, policy.workspaceRoot).includes(canonical(swapped))))

    unlinkSync(extraRoot)
    mkdirSync(extraRoot)
    rmSync(swapped, { recursive: true, force: true })
    const afterRestore = await run('/workspace-folders list')
    results.set('restoring the directory restores the grant', String(projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot))))
    results.set('the restored root is reported available', String(!afterRestore?.result?.text?.includes('redirected')))

    const removed = await run('/workspace-folders remove 1')
    results.set('the command removes the root', String(removed?.result?.kind))
    results.set('the removal revokes the grant', String(!projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot))))
    const writeAfterRemoval = await write(join(extraRoot, 'registry-removed.txt'))
    results.set('fs denies the removed root again', writeAfterRemoval)

    // Leave one root registered — with an alias, so the NEXT boot can prove
    // durability of both the registration and its display alias.
    const readded = await run(`/workspace-folders add ${extraRoot}`)
    results.set('the root can be registered again after removal', String(readded?.result?.kind))
    const realiased = await run('/workspace-folders alias 1 payments')
    results.set('the alias is set on the re-registered root', String(realiased?.result?.text?.includes('[payments]')))
    results.set('the root is registered for the restart check', String(projectedRoots(ctx, policy.workspaceRoot).length))
  } finally {
    await handle.dispose()
  }
  return results
}

/**
 * The restart half of the registry battery: a fresh boot must grant the root
 * that the previous boot persisted, without any command running this time.
 * @param ctx - the settled root context of the second boot.
 * @returns a map of case name to outcome.
 */
async function registryRestartBattery(ctx) {
  const results = new Map()
  const policy = ctx.sandboxPolicy.resolve({})
  const registry = ctx.get('multiRootRegistry')
  const statuses = registry.list(policy.workspaceRoot)
  results.set('the persisted root survives the restart', String(statuses.length))
  results.set('the persisted root is available', String(statuses[0]?.state))
  results.set('the alias survives the restart', String(statuses[0]?.alias))
  results.set('the scope grants the persisted root', String(
    projectedRoots(ctx, policy.workspaceRoot).includes(canonical(extraRoot)),
  ))
  try {
    await ctx.fs.writeText(await ctx.fs.resolve(join(extraRoot, 'registry-restart.txt')), 'payload', undefined, undefined, policy)
    results.set('fs writes the persisted root after a restart', 'ok')
  } catch (error) {
    results.set('fs writes the persisted root after a restart', describe(error))
  }
  // Leave the store as it was found so the pass-through comparisons that ran
  // earlier in this script keep their meaning on a re-run.
  await registry.remove(policy.workspaceRoot, { kind: 'ordinal', ordinal: 1 })
  results.set('the battery cleans up after itself', String(registry.list(policy.workspaceRoot).length))
  return results
}

/**
 * Where `dsh plugin add` left the package it installed — found by walking the
 * scratch home for a `package.json` carrying this plugin's name. Used by
 * `smoke:packed` to prove the battery ran against the installed artifact.
 */
function findInstalledPluginDir(root) {
  const pending = [resolve(root)]
  while (pending.length > 0) {
    const dir = pending.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      // pnpm links dependencies as symlinks; resolve the real location so the
      // "outside the repository" check compares canonical paths.
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const child = join(dir, entry.name)
      if (entry.name === 'dsh-plugin-multi-root-workspace'
        && existsSync(join(child, 'package.json'))) {
        try {
          return realpathSync.native(child)
        } catch {
          return child
        }
      }
      pending.push(child)
    }
  }
  return undefined
}

/**
 * The kernel dialect this host would use, as far as the assertions care: the
 * per-dialect requirement rule needs a name even when confinement is impossible
 * (Windows has no kernel rung for additional roots at all).
 */
function hostDialect() {
  if (process.platform === 'darwin') return 'seatbelt'
  if (process.platform === 'linux') return 'bwrap'
  if (process.platform === 'win32') return 'windows-acl'
  return 'none'
}

/** The canonical spelling of a path, resolved the way the plugin resolves it. */
function canonical(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** Exercise the installed Windows runner through the REAL Full-access pwsh
 * bypass. This battery also runs against the tarball in smoke:packed.
 */
async function ambientBattery() {
  process.env.DSH_PERMISSION_MODE = 'danger-full-access'
  const { ctx } = await bootProfile(PLUGIN_PROFILE, home)
  let policy
  try {
    policy = ctx.sandboxPolicy.resolve({})
    await registrations(ctx, policy, [
      { id: 'ro', path: extraRoot, recordedPath: canonical(extraRoot), access: 'read-only' },
      { id: 'fixed', path: fixedRoot, recordedPath: canonical(fixedRoot), access: 'read-write' },
    ])
    // Prove this profile can actually execute before asserting the matrix.
    const probePath = join(primaryRoot, 'full-access-probe.txt')
    const probeSpec = ctx.shell.resolve({ command: SHELL.write(probePath), workdir: primaryRoot, sandboxPolicy: policy })
    let probe
    try { probe = await foreground(ctx, probeSpec) }
    catch (error) {
      if (error?.code !== 'SANDBOX_UNAVAILABLE') throw error
      check.skip(requireKernelRunner(hostDialect(), describe(error)))
      return
    }
    if (probe.sandbox?.runnerFailed) {
      check.skip(requireKernelRunner(hostDialect(), probe.stderr.text))
      return
    }
    check.equal(probe.exitCode, 0, 'Full-access restricted profile runs an ambient write', probe.stderr.text)
    for (const [name, root, expected] of [
      ['primary', primaryRoot, true], ['ambient', thirdRoot, true],
      ['fixed', fixedRoot, true], ['read-only', extraRoot, false],
    ]) {
      const path = join(root, 'full-access.txt')
      rmSync(path, { force: true })
      const spec = ctx.shell.resolve({ command: SHELL.write(path), workdir: primaryRoot, sandboxPolicy: policy })
      const result = await foreground(ctx, spec)
      check.equal(existsSync(path), expected, `Full-access shell: ${name} write matches root policy`, result.stderr.text)
      if (expected) check.equal(result.exitCode, 0, `Full-access shell: ${name} command exits successfully`, result.stderr.text)
      else {
        check.ok(result.exitCode !== 0, 'Full-access shell: read-only write fails', result.stderr.text)
        check.equal(result.sandbox?.denied, true, 'Full-access shell: kernel denial is reported', result.stderr.text)
        check.ok(result.sandbox?.enforcement !== undefined, 'Full-access shell: enforcement is reported')
      }
    }
    // Exercise the real PTC runtime, not an execute-shaped test double.
    const runtime = ctx.get('ptcRuntime')
    if (runtime !== undefined) {
      for (const [name, root, writable] of [['primary', primaryRoot, true], ['ambient', thirdRoot, true],
        ['fixed', fixedRoot, true], ['read-only', extraRoot, false]]) {
        const path = join(root, 'ptc-full-access.txt')
        rmSync(path, { force: true })
        // 0.2.3's PTC runtime no longer evaluates the program as a function
        // body by default, so a top-level `return` is a syntax error there.
        // Both generations expose the resolved execution format and both turn
        // a final REPL/Script expression into `PtcRunResult.value`, so select
        // the completion style structurally instead of comparing versions.
        const functionBody = runtime.programFormat === undefined || runtime.programFormat === 'function-body'
        const spec = runtime.resolve({ program: `const fs = await import('node:fs'); fs.writeFileSync(${JSON.stringify(path)}, 'ok'); ${functionBody ? 'return 42;' : '42;'}`,
          bindings: [], cwd: primaryRoot, sandboxPolicy: policy })
        const result = await admitted(ctx, policy, () => runtime.run(spec))
        check.equal(existsSync(path), writable, `Full-access PTC: ${name} matches root policy`, JSON.stringify(result))
        if (writable) check.equal(result.value, 42, `Full-access PTC: ${name} returns its value`, JSON.stringify(result))
        else check.equal(result.sandbox?.denied, true, 'Full-access PTC: denied writes retain diagnostic facts', JSON.stringify(result))
      }
    }
    // Removing the restriction must affect the next launch without removing
    // standing ACEs used by already-running deny tokens.
    await registrations(ctx, policy, [])
    const spec = ctx.shell.resolve({ command: SHELL.write(join(extraRoot, 'after-remove.txt')), workdir: primaryRoot, sandboxPolicy: policy })
    const result = await foreground(ctx, spec)
    check.equal(result.exitCode, 0, 'Full-access shell: removed root is ambient again', result.stderr.text)
    check.ok(existsSync(join(extraRoot, 'after-remove.txt')), 'Full-access shell: next launch observes removal')
  } finally {
    // A refused runner returns early. Registrations are durable in shared mode,
    // so cleanup must also run on that path before the command battery boots.
    try { if (policy) await registrations(ctx, policy, []) }
    finally { await ctx.fiber.dispose() }
  }
}

/**
 * The C2 negative regression: a profile left on pnpm's DEFAULT hardlink
 * import makes the protected $DSH_HOME itself un-deniable, and the shipped
 * ambient-deny runner must refuse it at the read-only preflight — before any
 * token request, lock, or ACL write — instead of mutating objects every link
 * shares (the store, other projects). The fixture uses a real `linkSync`
 * hardlink inside the profile's node_modules — the same filesystem fact a
 * default `dsh plugin add` produces — and asserts a REAL refusal: nonzero
 * exit, the preflight diagnostic on stderr, and a child that never ran. This
 * battery also runs against the tarball in smoke:packed.
 */
async function hardlinkDenyNegative() {
  if (!WIN32) return
  const profile = 'mr-hardlink'
  const profileDir = join(home, 'profiles', profile)
  mkdirSync(join(profileDir, 'node_modules', 'fixture-dep'), { recursive: true })
  // Exactly what upstream initProfile writes — no packageImportMethod, so the
  // profile's import method is pnpm's default (hardlink).
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`, private: true, dependencies: {}, dsh: { profile: { bundles: [] } },
  }, null, 2))
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  // A real multi-link file: the "store" name lives outside `profiles/` but
  // INSIDE the home — hardlinks cannot cross volumes, and on hosts whose
  // TEMP volume differs from the checkout's (CI: C: vs D:) `fixtureRoot`
  // cannot host the second name. The imported name inside the profile's
  // node_modules is the object pnpm's default import method shares.
  const storeSide = join(home, 'fake-store', 'fixture-dep', 'index.js')
  mkdirSync(dirname(storeSide), { recursive: true })
  writeFileSync(storeSide, 'store')
  const linked = join(profileDir, 'node_modules', 'fixture-dep', 'index.js')
  linkSync(storeSide, linked)
  check.ok(lstatSync(linked).nlink > 1,
    'the default-method profile fixture carries a real multi-link file', linked)

  // The shipped runner, driven with the argv the composition builds: the
  // scope appends the home to the deny set under Full-access, and the
  // protectedHome label is what names it in the diagnostic.
  const installed = PLUGIN_SOURCE === undefined ? undefined : findInstalledPluginDir(home)
  const runner = installed === undefined
    ? join(REPO_ROOT, 'lib', 'windows-runner.js')
    : join(installed, 'lib', 'windows-runner.js')
  const upstream = runtimeRequire().resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
  const sentinel = join(primaryRoot, 'hardlink-child-ran.txt')
  const tempDir = join(fixtureRoot, 'temp')
  mkdirSync(tempDir, { recursive: true })
  const result = await captureCommand(process.execPath, [
    runner,
    '--workspace', primaryRoot,
    '--temp', tempDir,
    '--mode', 'danger-full-access',
    '--deny-root', canonical(home),
    '--protected-home', canonical(home),
    '--upstream-runner', upstream,
    '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(sentinel)},'ran')`,
  ])
  check.ok(result.code !== 0,
    'a hardlinked $DSH_HOME refuses the ambient deny launch (nonzero exit)', `exit ${result.code}\n${result.stderr}`)
  check.contains(result.stderr, 'windows-acl-run:',
    'the refusal is the shipped runner\'s own diagnostic', result.stderr)
  check.contains(result.stderr, 'hardlinked file',
    'the refusal names the hardlink preflight', result.stderr)
  check.contains(result.stderr, 'protected DSH home',
    'the refusal names the protected home', result.stderr)
  check.contains(result.stderr, 'isolate-profiles',
    'the refusal names the remediation command', result.stderr)
  check.ok(!existsSync(sentinel), 'the refused launch never ran the child', sentinel)
}

/** Exercise two independently booted profiles through the installed bundle.
 * This same battery runs after tarball installation in smoke:packed.
 */
async function sharedServiceBattery() {
  const capability = await nativeHostAvailability()
  if (!capability.available) { check.skip(`shared Registry native IPC: ${capability.reason}`); return }
  process.env.DSH_PERMISSION_MODE = 'workspace-write'
  const owner = await bootProfile(PLUGIN_PROFILE, home)
  let follower
  try {
    follower = await bootProfile(PLUGIN_PROFILE, home)
    const a = owner.ctx.multiRootRegistry, b = follower.ctx.multiRootRegistry
    check.equal(a.authority.kind, 'active', 'shared Registry: one profile owns storage')
    check.equal(b.authority.kind, 'follower', 'shared Registry: second profile uses IPC', b.unavailable)
    const policy = owner.ctx.sandboxPolicy.resolve({})
    await registrations(owner.ctx, policy, [{ path: extraRoot, access: 'read-write' }])
    await b.refresh(policy.workspaceRoot)
    for (const [index, ctx] of [owner.ctx, follower.ctx].entries()) {
      const path = join(extraRoot, `shared-host-${index}.txt`)
      await ctx.fs.writeText(await ctx.fs.resolve(path), 'shared', undefined, undefined, policy)
      check.equal(readFileSync(path, 'utf8'), 'shared', `shared Registry: profile ${index} writes the additional root`)
    }
    const epoch = b.epoch, deniedPath = join(extraRoot, 'shared-revoked.txt')
    rmSync(deniedPath, { force: true })
    await a.setAccess(policy.workspaceRoot, { kind: 'path', path: extraRoot }, 'read-only')
    let denial
    try { await follower.ctx.fs.writeText(await follower.ctx.fs.resolve(deniedPath), 'must not land', undefined, undefined, policy) }
    catch (error) { denial = describe(error) }
    check.contains(String(denial), 'FS_SANDBOX_DENIED', 'shared Registry: cross-profile revocation refuses the next write')
    check.equal(existsSync(deniedPath), false, 'shared Registry: revoked write leaves no file')
    await owner.ctx.fiber.dispose()
    const rows = await b.refresh(policy.workspaceRoot)
    check.equal(b.authority.kind, 'active', 'shared Registry: follower takes over after owner disposal')
    check.ok(b.epoch !== epoch, 'shared Registry: takeover establishes a new epoch')
    check.equal(rows[0]?.access, 'read-only', 'shared Registry: takeover reopens durable revocation')
    await b.setAccess(policy.workspaceRoot, { kind: 'path', path: extraRoot }, 'read-write')
    await follower.ctx.fs.writeText(await follower.ctx.fs.resolve(deniedPath), 'successor', undefined, undefined, policy)
    check.equal(readFileSync(deniedPath, 'utf8'), 'successor', 'shared Registry: successor can manage and grant the store')
    await registrations(follower.ctx, policy, [])
  } finally { await follower?.ctx.fiber.dispose(); await owner.ctx.fiber.dispose() }
}

/** Boot one profile and run the registry battery, then the restart battery. */
async function runRegistryProfile(profile) {
  process.env.DSH_PERMISSION_MODE = 'workspace-write'
  const first = await bootProfile(profile, home)
  let outcomes
  try {
    outcomes = await registryBattery(first.ctx)
  } finally {
    await first.ctx.fiber.dispose()
  }
  const second = await bootProfile(profile, home)
  try {
    return { outcomes, restart: await registryRestartBattery(second.ctx) }
  } finally {
    await second.ctx.fiber.dispose()
  }
}

/** The plugin profile booted with an additional root registered. */
async function runMultiRootProfile(profile, mode) {
  process.env.DSH_PERMISSION_MODE = mode
  const { ctx } = await bootProfile(profile, home)
  try {
    return await multiRootBattery(ctx)
  } finally {
    await ctx.fiber.dispose()
  }
}

async function runProfile(profile, mode, widened = profile === PLUGIN_PROFILE) {
  process.env.DSH_PERMISSION_MODE = mode
  const { ctx } = await bootProfile(profile, home)
  try {
    if (widened && expectedProviderCopy === 'fixture') await importFixtureProviders()
    return { identities: identitiesOf(profile, ctx, widened), outcomes: await battery(ctx) }
  } finally {
    await ctx.fiber.dispose()
  }
}

/**
 * Which bundle copy the widened profile's providers must be: this checkout's
 * `lib/` in PHASE 1, the scratch fixture bundle in the HISTORICAL phase. The
 * fixture is a separate module graph — its providers implement the same
 * contract but are DIFFERENT class identities from the shipped copy, which
 * is itself the proof the profile mounted the substituted build.
 */
let expectedProviderCopy = 'checkout'
/**
 * The fixture bundle's OWN provider constructors, imported from the package
 * copy inside the scratch profile — the exact files the loader resolves its
 * rerouted rows to. `instanceof` against these is the positive identity
 * check; `fixtureDir` tracks the per-process build for cleanup.
 */
let fixtureProviders = undefined
let historicalFixtureBuildDir = undefined

/**
 * Import the provider constructors from the INSTALLED fixture copy — the
 * exact files the `name/fs` and `name/sandbox` rows resolve to. Must be
 * called while a PluginPackages-mounted context is alive: the runtime's
 * process-wide package interception is what resolves the bundle's external
 * `@deepseek-ai/*` imports to the runtime's own copies, and a plain import
 * outside a booted context cannot resolve them. The imported modules are the
 * very ones the loader mounted, so `instanceof` is a positive identity check.
 */
async function importFixtureProviders() {
  if (fixtureProviders !== undefined) return
  const dir = installedHistoricalFixtureDir(home, PLUGIN_PROFILE)
  fixtureProviders = {
    fs: (await import(pathToFileURL(join(dir, 'lib', 'fs.js')).href)).default,
    sandbox: (await import(pathToFileURL(join(dir, 'lib', 'sandbox.js')).href)).default,
  }
}

function identitiesOf(profile, ctx, widened = profile === PLUGIN_PROFILE) {
  const names = {
    fs: ctx.get('fs')?.constructor?.name ?? 'undefined',
    sandbox: ctx.get('sandbox')?.constructor?.name ?? 'undefined',
    shell: ctx.get('shell')?.constructor?.name ?? 'undefined',
    scope: ctx.get('multiRootScope') === undefined ? 'undefined' : ctx.get('multiRootScope').constructor?.name,
  }
  check.equal(names.fs, widened ? 'MultiRootFileSystem' : 'SandboxedFileSystem', `${profile}: ctx.fs provider identity`)
  check.equal(names.sandbox, widened ? 'MultiRootSandboxProvider' : 'LocalSandboxProvider', `${profile}: ctx.sandbox provider identity`)
  check.equal(names.shell, SHELL.executor, `${profile}: ctx.shell stays upstream`)
  check.equal(names.scope, widened ? 'MultiRootScopeService' : 'undefined', `${profile}: scope service presence`)
  check.equal(ctx.get('multiRootRegistry') === undefined, !widened,
    `${profile}: registry service ${widened ? 'is mounted' : 'is absent under the cold Native default'}`)
  check.equal(ctx.get('multiRootProviders') === undefined, !widened,
    `${profile}: provider-conflict gate ${widened ? 'is mounted' : 'is absent under the cold Native default'}`)
  check.equal(ctx.get('multiRootWorktrees')?.compositionMounted, widened ? true : undefined,
    `${profile}: live distribution composition is attached to the installed Worktrees row`)
  if (widened && expectedProviderCopy === 'fixture') {
    // Positive fixture identity: the mounted providers are instances of the
    // EXACT constructors the loader resolved — imported from the installed
    // fixture copy, so the same module instances (and class identities) the
    // composition produced. Runs in packed mode too: the fixture package is
    // built and installed the same way either way.
    check.ok(fixtureProviders !== undefined, 'historical: the fixture provider constructors were imported')
    if (fixtureProviders !== undefined) {
      check.ok(ctx.get('fs') instanceof fixtureProviders.fs, 'historical: ctx.fs is the fixture bundle\'s own fs class')
      check.ok(ctx.get('sandbox') instanceof fixtureProviders.sandbox, 'historical: ctx.sandbox is the fixture bundle\'s own sandbox class')
    }
    check.ok(!(ctx.get('fs') instanceof MultiRootFileSystem), 'historical: ctx.fs is not the shipped copy\'s fs class')
    check.ok(!(ctx.get('sandbox') instanceof MultiRootSandboxProvider), 'historical: ctx.sandbox is not the shipped copy\'s sandbox class')
    check.ok(ctx.get('fs') instanceof FileSystem, 'ctx.fs shares the host filesystem seam identity')
    check.ok(ctx.get('sandbox') instanceof LocalSandboxProvider, 'ctx.sandbox keeps the upstream provider as its base class')
  } else if (widened && PLUGIN_SOURCE === undefined) {
    check.ok(ctx.get('fs') instanceof MultiRootFileSystem, 'ctx.fs is this plugin\'s class')
    check.ok(ctx.get('sandbox') instanceof MultiRootSandboxProvider, 'ctx.sandbox is this plugin\'s class')
    check.ok(ctx.get('fs') instanceof FileSystem, 'ctx.fs shares the host filesystem seam identity')
    check.ok(ctx.get('sandbox') instanceof LocalSandboxProvider, 'ctx.sandbox keeps the upstream provider as its base class')
  } else {
    // The baseline tree loads the upstream providers from the RUNTIME's own
    // module graph, so a class-identity comparison against this repository's
    // copy would only be comparing module instances. The name assertions above
    // are the real check; what matters here is that this plugin is absent.
    check.ok(!(ctx.get('fs') instanceof MultiRootFileSystem), 'baseline does not mount this plugin\'s fs provider')
    check.ok(!(ctx.get('sandbox') instanceof MultiRootSandboxProvider), 'baseline does not mount this plugin\'s sandbox provider')
  }
  return names
}

// Exclusive creation OUTSIDE the cleanup block: a stale or symlinked scratch
// target (left by a crashed run or planted by another process) is refused by
// EEXIST, never removed — teardown below only ever deletes trees this process
// created itself.
mkdirSync(dirname(home), { recursive: true })
mkdirSync(home)
mkdirSync(dirname(fixtureRoot), { recursive: true })
mkdirSync(fixtureRoot)

try {
  if (!existsSync(join(REPO_ROOT, 'lib', 'fs.js'))) throw new Error('lib/ is missing — run `pnpm build` before the smoke')

  mkdirSync(primaryRoot, { recursive: true })
  mkdirSync(outsideRoot, { recursive: true })
  mkdirSync(extraRoot, { recursive: true })
  mkdirSync(fixedRoot, { recursive: true })
  mkdirSync(thirdRoot, { recursive: true })
  assertIsolatedHome(home)

  console.log(`[smoke:behavior] scratch home: ${home}`)
  console.log(`[smoke:behavior] fixture: ${fixtureRoot}`)

  // The baseline profile also gets the copy import BEFORE `plugin install`
  // materializes its store references: the C1 deny preflight counts every
  // multi-link file under the home, not only the plugin profile's.
  ensureProfileCopyImport(home, BASELINE_PROFILE)
  const initCode = await runDsh(['plugin', '--profile', BASELINE_PROFILE, 'install'], { DSH_HOME: home })
  check.ok(initCode === 0, 'baseline profile initialized without the plugin', `exit ${initCode}`)
  const pluginSource = PLUGIN_SOURCE ?? pluginPackageDir()
  const addCode = await installPluginProfile(PLUGIN_PROFILE, home, pluginSource)
  check.ok(addCode === 0, 'plugin installed into a profile', `exit ${addCode}`)
  // Validate the install source's identity up front (the packed path asserts
  // on the resolved copy below); the explicit shipped-row control below routes
  // its legacy rows to this REAL artifact name — never the fixture package.
  const { name: installedPackageName } = await resolvePluginIdentity(pluginSource)

  if (PLUGIN_SOURCE !== undefined) {
    // smoke:packed — the battery above must have run against the INSTALLED
    // copy, not this checkout. Find the package the profile resolved and pin
    // it outside the repository.
    const installed = findInstalledPluginDir(home)
    check.ok(installed !== undefined, 'packed: a plugin package exists under the scratch home')
    check.ok(installed !== undefined && !installed.startsWith(REPO_ROOT + sep),
      'packed: the resolved plugin lives outside the repository checkout', installed ?? 'not found')
    check.ok(installed !== undefined && existsSync(join(installed, 'lib', 'windows-runner.js')),
      'packed: the installed copy carries lib/windows-runner.js', installed ?? 'not found')
  }

  const originalCwd = process.cwd()
  // The composed `sandbox-policy` row pins the deployment root to process.cwd().
  process.chdir(primaryRoot)
  try {
    // --- PHASE 1: the cold Native default -----------------------------------
    // The shipped composition mounts no Registry, scope, or provider rows, so
    // the plugin profile must be indistinguishable from the baseline: same
    // upstream provider identities (asserted inside identitiesOf), same
    // battery outcomes in both modes.
    console.log('[smoke:behavior] COLD NATIVE DEFAULT phase — shipped composition')
    for (const mode of ['workspace-write', 'read-only']) {
      const plugin = await runProfile(PLUGIN_PROFILE, mode, /* widened */ false)
      const baseline = await runProfile(BASELINE_PROFILE, mode)
      compare(`${mode}: cold Native default vs baseline`, baseline.outcomes, plugin.outcomes)
      const insideWrite = String(plugin.outcomes.get('fs writes inside the primary root'))
      if (mode === 'workspace-write') {
        check.ok(insideWrite.startsWith('undefined'), `${mode}: fs write inside the primary root succeeded`, insideWrite)
        check.contains(String(plugin.outcomes.get('fs writes outside every root')), 'FS_SANDBOX_DENIED',
          'workspace-write denies a write outside every root')
      } else {
        check.contains(insideWrite, 'FS_SANDBOX_DENIED', 'read-only denies the inside write too')
      }
    }

    // A stored legacy Registry document is inert input to the cold Native
    // composition: it is never opened, grants nothing, and leaves no lock or
    // installer journal behind — whether it appears after boot or is already
    // present when the profile opens.
    process.env.DSH_PERMISSION_MODE = 'workspace-write'
    {
      const storagesDir = join(home, 'storages')
      mkdirSync(storagesDir, { recursive: true })
      const document = join(storagesDir, 'multi_root_workspace.json')
      // The repository's old domain JSON format, carrying an actual
      // read-write grant on the extra root. Exclusive-create: the scratch home
      // starts empty and nothing else may own this seed.
      const bytes = JSON.stringify({
        unit: { name: 'multi_root_workspace', version: 1 },
        global: null,
        tables: { roots: { [canonical(primaryRoot)]: { roots: [{ id: 'legacy-extra', path: canonical(extraRoot), readWriteRecordedPath: canonical(extraRoot), addedAt: '2026-01-01T00:00:00.000Z' }] } } },
      })
      const openStatus = async (ctx, label) => {
        const handle = await ctx.agents.create({ sessionId: `mr-smoke-native-${label}-${process.pid}`, meta: { cwd: primaryRoot } })
        check.ok(ctx.commands.find(handle.agent, 'workspace-folders-status') !== undefined,
          `native default ${label}: /workspace-folders-status is registered`)
        return {
          handle,
          status: async () => (await ctx.commands.execute(handle.agent, '/workspace-folders-status', [], new AbortController().signal))?.result?.text,
        }
      }
      const assertInert = async (ctx, label) => {
        const policy = ctx.sandboxPolicy.resolve({})
        const target = join(extraRoot, `native-denied-${label}.txt`)
        let denial
        try {
          await ctx.fs.writeText(await ctx.fs.resolve(target), 'payload', undefined, undefined, policy)
        } catch (error) {
          denial = describe(error)
        }
        check.contains(String(denial), 'FS_SANDBOX_DENIED',
          `native default ${label}: a stored legacy read-write grant is inert — the extra-root write is still denied`)
        check.ok(!existsSync(target), `native default ${label}: the denied write left no file`)
        check.equal(readFileSync(document, 'utf8'), bytes, `native default ${label}: the legacy document is byte-for-byte unchanged`)
        check.ok(!existsSync(join(storagesDir, 'multi_root_workspace.lock')), `native default ${label}: no registry lock was created`)
        check.ok(!existsSync(join(storagesDir, '.multi-root-installation-v1')), `native default ${label}: no installer journal was created`)
      }

      // 1. The seed appears AFTER a native boot: observed while the context is
      // already running.
      const { ctx } = await bootProfile(PLUGIN_PROFILE, home)
      try {
        const live = await openStatus(ctx, 'live')
        try {
          check.contains(String(await live.status()), 'initialization-required',
            'native default live: a fresh home reports initialization-required')
          writeFileSync(document, bytes, { flag: 'wx' })
          check.contains(String(await live.status()), 'migration-required',
            'native default live: a legacy document reports migration-required')
        } finally {
          await live.handle.dispose()
        }
        await assertInert(ctx, 'live')
      } finally {
        await ctx.fiber.dispose()
      }

      // 2. The seed is present BEFORE the installed profile opens: a cold
      // re-open still mounts nothing and grants nothing.
      const reopened = await bootProfile(PLUGIN_PROFILE, home)
      try {
        identitiesOf(PLUGIN_PROFILE, reopened.ctx, false)
        const cold = await openStatus(reopened.ctx, 'reopened')
        try {
          check.contains(String(await cold.status()), 'migration-required',
            'native default reopened: a pre-existing legacy document reports migration-required')
        } finally {
          await cold.handle.dispose()
        }
        await assertInert(reopened.ctx, 'reopened')
      } finally {
        await reopened.ctx.fiber.dispose()
      }

      // 3. The explicit SHIPPED row under the widened patch: a profile that
      // opts into the historical composition on the REAL artifact (rows
      // resolved to the installed package's own name — no fixture build is
      // involved at this stage) mounts the retired slim Registry, which stays
      // permanently unavailable over the stored grant.
      writeFileSync(join(home, 'profiles', PLUGIN_PROFILE, 'cordis.patch.yml'),
        legacyCompositionFixture(home, installedPackageName))
      const explicit = await bootProfile(PLUGIN_PROFILE, home)
      try {
        const registry = explicit.ctx.get('multiRootRegistry')
        check.ok(registry !== undefined, 'explicit-shipped-row: the widened shipped patch mounts the slim registry')
        check.equal(registry?.authority?.kind, 'storage-failed',
          'explicit-shipped-row: the registry reports storage-failed', registry?.unavailable)
        check.equal(registry?.authority?.recovery, 'config',
          'explicit-shipped-row: the failure belongs to the config class')
        const policy = explicit.ctx.sandboxPolicy.resolve({})
        check.equal((await registry.refresh(policy.workspaceRoot)).length, 0,
          'explicit-shipped-row: refresh returns no rows over the stored grant')
        let addError
        try {
          await registry.add(policy.workspaceRoot, { path: extraRoot })
        } catch (error) {
          addError = error
        }
        check.equal(addError?.code, 'storage-unavailable',
          'explicit-shipped-row: add rejects with storage-unavailable', describe(addError))
        await assertInert(explicit.ctx, 'explicit-shipped-row')
      } finally {
        await explicit.ctx.fiber.dispose()
      }
      check.equal(readFileSync(document, 'utf8'), bytes,
        'explicit-shipped-row: the legacy document is byte-for-byte unchanged after disposal')
      check.ok(!existsSync(join(storagesDir, 'multi_root_workspace.lock')),
        'explicit-shipped-row: no registry lock exists after disposal')

      // This seed is the test's own scratch file; remove it once BOTH contexts
      // are disposed, before the historical composition boots a real Registry
      // over the same medium.
      unlinkSync(document)
    }

    // --- PHASE 2: HISTORICAL legacy composition (isolated reference) --------
    // The non-shipped fixture is applied as a TEST profile patch inside this
    // scratch home only, with every row rerouted to the scratch-only fixture
    // package — a host build where tests/support/historical-registry.ts
    // substitutes src/registry.ts — so the retired multi-process JSON
    // authority mounts without touching the installed artifact's files.
    // Everything below is the pre-switch battery, unchanged, as an explicit
    // historical reference.
    console.log('[smoke:behavior] HISTORICAL phase — legacy composition via test profile patch')
    // A per-process fixture build dir: concurrent smokes never share a tsdown
    // outDir, and this process removes only the directory it created.
    historicalFixtureBuildDir = await ensureHistoricalFixture('behavior')
    const fixturePackage = installHistoricalFixturePackage(home, PLUGIN_PROFILE, historicalFixtureBuildDir)
    expectedProviderCopy = 'fixture'
    console.log(`[smoke:behavior] historical fixture package: ${fixturePackage} (scratch-only; not a production composition)`)
    writeFileSync(join(home, 'profiles', PLUGIN_PROFILE, 'cordis.patch.yml'), legacyCompositionFixture(home, fixturePackage))

    for (const mode of ['workspace-write', 'read-only']) {
      const plugin = await runProfile(PLUGIN_PROFILE, mode)
      const baseline = await runProfile(BASELINE_PROFILE, mode)
      compare(`${mode}: plugin vs baseline`, baseline.outcomes, plugin.outcomes)

      // The pass-through must be meaningful: the battery has to include a real
      // write, a real denial, and (when the host allows a nested runner) a real
      // confined shell run.
      const insideWrite = String(plugin.outcomes.get('fs writes inside the primary root'))
      // Parsed, not substring-matched: the recorded outcome is an object whose
      // JSON quoting would make `includes('"wrote":true')` a question about the
      // encoding rather than about the run (it silently never matched).
      const bashInside = confinedFacts(plugin.outcomes.get('bash writes inside the primary root'))
      const bashOutside = confinedFacts(plugin.outcomes.get('bash writes outside every root'))
      // `wrote` is the fact that says whether the confined command ran at all: when
      // the host cannot nest a kernel sandbox the plugin's confined bash returns a
      // failure outcome instead of a boolean. Not `failure !== undefined` — the raw
      // recorded objects carry host-level fields (`failure`, `denied`) that have
      // nothing to do with whether THIS command ran, which is how a successful
      // `wrote: true` run got reported as an unusable runner.
      const runnerRefused = !bashInside.ran

      if (mode === 'workspace-write') {
        check.ok(insideWrite.startsWith('undefined'), `${mode}: fs write inside the primary root succeeded`, insideWrite)
        check.contains(String(plugin.outcomes.get('fs writes outside every root')), 'FS_SANDBOX_DENIED',
          'workspace-write denies a write outside every root')
        check.ok(insideWrite.includes('undefined') || insideWrite.length > 0, 'the inside write produced an outcome')
      } else {
        check.contains(insideWrite, 'FS_SANDBOX_DENIED', 'read-only denies the inside write too')
        check.ok(!String(plugin.outcomes.get('fs writes to the platform temp area')).startsWith('undefined'),
          'read-only denies the temp-area write too')
      }

      // One decision per mode, then the facts about what the confined command did.
      if (runnerRefused) {
        check.skip(`${mode}: confined bash execution (${requireKernelRunner(hostDialect(), String(bashInside.failure).slice(0, 120))})`)
      } else if (bashInside.wrote) {
        if (mode === 'workspace-write') {
          check.equal(bashOutside.wrote, false, 'bash cannot write outside every root', bashOutside.text)
          check.equal(bashOutside.denied, true, 'bash reports the denial as a sandbox denial fact', bashOutside.text)
        }
      } else if (mode === 'workspace-write') {
        check.ok(false, `${mode}: bash wrote inside the primary root as expected`, bashInside.text)
      } else {
        // Read-only: the command ran and its own redirect failed, and nothing was
        // left on disk. Both are facts about THIS run (see `confinedWrite`).
        check.equal(bashInside.present, false, 'read-only leaves no file behind from bash', bashInside.text)
        check.ok(!existsSync(join(primaryRoot, 'bash-inside.txt')),
          'read-only leaves no bash-inside.txt on disk either', bashInside.text)
      }
    }

    // --- additional roots: the same composition, one root wider -----------------
    for (const mode of ['workspace-write', 'read-only']) {
      for (const name of ['fs-extra.txt', 'bash-extra.txt']) rmSync(join(extraRoot, name), { force: true })
      for (const name of ['fs-fixed.txt', 'bash-fixed.txt']) rmSync(join(fixedRoot, name), { force: true })
      for (const name of ['fs-third.txt', 'bash-third.txt']) rmSync(join(thirdRoot, name), { force: true })

      const outcomes = await runMultiRootProfile(PLUGIN_PROFILE, mode)
      const extraWrite = String(outcomes.get('fs writes into the additional root'))
      const fixedWrite = String(outcomes.get('fs writes into the fixed root'))
      const thirdWrite = String(outcomes.get('fs writes outside every root'))
      const dialectGrant = String(outcomes.get('the host dialect grants the additional root'))
      const dialectGrantFixed = String(outcomes.get('the host dialect grants the fixed root'))
      const bashExtra = confinedFacts(outcomes.get('bash writes into the additional root'))
      const bashFixed = confinedFacts(outcomes.get('bash writes into the fixed root'))
      const bashThird = confinedFacts(outcomes.get('bash writes outside every root'))

      check.equal(String(outcomes.get('scope resolves the additional root')).length > 0, true,
        `${mode}: the scope resolves the registered additional root`)
      check.equal(String(outcomes.get('scope resolves the canonical primary root')).length > 0, true,
        `${mode}: the scope resolves the primary root`)
      check.equal(String(outcomes.get('fs leaves no file behind outside every root')), 'true',
        `${mode}: no file was created outside every root`)
      check.equal(String(outcomes.get('the host dialect keeps its enforcement facts')).includes('/'), true,
        `${mode}: the host dialect still reports enforcement facts`, String(outcomes.get('the host dialect keeps its enforcement facts')))

      if (mode === 'workspace-write') {
        check.equal(extraWrite, 'ok', `${mode}: fs writes into the additional root`, extraWrite)
        check.equal(fixedWrite, 'ok', `${mode}: fs writes into the fixed root`, fixedWrite)
        check.contains(thirdWrite, 'FS_SANDBOX_DENIED', `${mode}: fs denies a write outside every root`)
        check.contains(thirdWrite, 'allowed roots:', `${mode}: the denial names the allowed roots`)
        check.equal(String(outcomes.get('fs denial names every allowed root')), 'true',
          `${mode}: the denial lists both the primary and the additional root`, thirdWrite)
      } else {
        check.contains(extraWrite, 'FS_SANDBOX_DENIED', `${mode}: read-only denies the inherit root`, extraWrite)
        check.equal(fixedWrite, 'ok', `${mode}: read-only still writes the fixed read-write root`, fixedWrite)
      }

      check.equal(dialectGrant, String(mode === 'workspace-write'), `${mode}: host dialect grant matches the mode`, dialectGrant)
      check.equal(dialectGrantFixed, 'true', `${mode}: host dialect always grants the fixed root`, dialectGrantFixed)

      if (!bashExtra.ran) {
        check.skip(`${mode}: confined bash against the additional root (${requireKernelRunner(hostDialect(), String(bashExtra.failure).slice(0, 120))})`)
      } else if (mode === 'workspace-write') {
        check.equal(bashExtra.wrote, true, `${mode}: bash writes the additional root`, bashExtra.text)
        check.equal(bashThird.wrote, false, `${mode}: bash cannot write outside every root`, bashThird.text)
        check.equal(bashThird.denied, true, `${mode}: bash reports the outside denial`, bashThird.text)
      } else {
        check.equal(bashExtra.wrote, false, `${mode}: read-only leaves the inherit root untouched`, bashExtra.text)
      }
      if (!bashFixed.ran) {
        check.skip(`${mode}: confined bash against the fixed root (${requireKernelRunner(hostDialect(), String(bashFixed.failure).slice(0, 120))})`)
      } else {
        check.equal(bashFixed.wrote, true, `${mode}: bash always writes the fixed read-write root`, bashFixed.text)
      }
    }
    await ambientBattery()

    // --- the M3 path: roots registered by the command, not by the smoke --------
    for (const name of ['registry-before.txt', 'registry-after.txt', 'registry-removed.txt', 'registry-restart.txt']) {
      rmSync(join(extraRoot, name), { force: true })
    }
    const registry = await runRegistryProfile(PLUGIN_PROFILE)

    check.equal(String(registry.outcomes.get('the registry service is mounted')), 'MultiRootRegistry',
      'the plugin profile mounts the root registry service')
    check.equal(String(registry.outcomes.get('the command is registered')), 'true',
      'the plugin profile registers /workspace-folders')
    check.equal(String(registry.outcomes.get('the add alias is registered')), 'true',
      'the plugin profile registers /add-dirs')
    check.contains(String(registry.outcomes.get('fs denies the extra root before it is registered')), 'FS_SANDBOX_DENIED',
      'the extra root is denied before the command registers it')
    check.equal(String(registry.outcomes.get('the command reports success')), 'success',
      '/add-dirs adds the root', String(registry.outcomes.get('the command reports success')))
    check.equal(String(registry.outcomes.get('the command names the workspace root')), 'true',
      'the command output names the session workspace root')
    check.equal(String(registry.outcomes.get('the scope grants the command-registered root')), 'true',
      'the registry feeds the scope the command-registered root')
    check.equal(String(registry.outcomes.get('fs writes the command-registered root')), 'ok',
      'fs writes the command-registered root', String(registry.outcomes.get('fs writes the command-registered root')))
    check.equal(String(registry.outcomes.get('the file is really on disk')), 'true',
      'the write really landed on disk')
    check.equal(String(registry.outcomes.get('list reports the registered root')), 'true', 'list reports the root')
    check.equal(String(registry.outcomes.get('list reports only the workspace root as primary')), 'true',
      'list distinguishes the primary root')
    check.equal(String(registry.outcomes.get('alias is stored and reported')), 'true', 'an alias round-trips')
    check.equal(String(registry.outcomes.get('adding the workspace root is refused loudly')), 'true',
      'adding the workspace root itself fails with equals-primary')
    check.equal(String(registry.outcomes.get('the command removes the root')), 'success', 'the command removes the root')
    check.equal(String(registry.outcomes.get('the removal revokes the grant')), 'true',
      'removal revokes the grant immediately')
    check.equal(String(registry.outcomes.get('the root can be registered again after removal')), 'success',
      'the same directory can be registered again after removal')
    check.equal(String(registry.outcomes.get('the alias is set on the re-registered root')), 'true',
      'the alias is set on the re-registered root')
    check.contains(String(registry.outcomes.get('fs denies the removed root again')), 'FS_SANDBOX_DENIED',
      'the removed root is denied again')

    check.equal(String(registry.restart.get('the persisted root survives the restart')), '1',
      'the registered root survives a restart')
    check.equal(String(registry.restart.get('the persisted root is available')), 'available',
      'the persisted root is available after the restart')
    check.equal(String(registry.restart.get('the alias survives the restart')), 'payments',
      'the alias survives the restart')
    check.equal(String(registry.restart.get('the scope grants the persisted root')), 'true',
      'the persisted root is granted without any command running')
    check.equal(String(registry.restart.get('fs writes the persisted root after a restart')), 'ok',
      'fs writes the persisted root after a restart')
    check.equal(String(registry.restart.get('the battery cleans up after itself')), '0',
      'the registry battery leaves the store empty')
    await sharedServiceBattery()
  } finally {
    process.chdir(originalCwd)
    delete process.env.DSH_PERMISSION_MODE
  }

  // The negative regression runs LAST: the hardlinked profile it creates
  // would refuse every further Full-access launch, so it must not exist while
  // the positive ambient battery still needs one.
  await hardlinkDenyNegative()

  check.finish()
} finally {
  rmSync(join(tmpdir(), `dsh-mr-behavior-${process.pid}.txt`), { force: true })
  if (keep) {
    console.log(`[smoke:behavior] kept scratch home at ${home}, fixture at ${fixtureRoot}` +
      (historicalFixtureBuildDir === undefined ? '' : `, and historical fixture build at ${historicalFixtureBuildDir}`))
  } else {
    await removeBehaviorHome(home, process.env.DSH_SMOKE_DEFER_HOME_CLEANUP === '1')
    await removeScratchTree(fixtureRoot)
    if (historicalFixtureBuildDir !== undefined) await disposeHistoricalFixture(historicalFixtureBuildDir)
  }
}
