#!/usr/bin/env node
/**
 * Real packed dual behavior smoke: run `scripts/smoke-behavior.mjs` against the
 * latest retained dual-artifact tarballs (scoped and alias) sequentially.
 *
 * Each child installs the real tarball through `dsh plugin add` into an
 * isolated `DSH_SMOKE_HOME` outside the repository and boots the installed
 * bundle. The parent owns child homes and `.dsh-smoke/behavior-<pid>` fixtures
 * cleanup, captures bounded tails + SHA-256 digests of child output, and emits
 * one JSON summary with `--json`.
 *
 * pnpm derives its store index filename from the tarball path; paths under a
 * deep checkout can exceed the filesystem name limit (ENAMETOOLONG). Each real
 * tarball is copied byte-for-byte to a short OS-temp path, its digest verified
 * against the retained artifact, and that verified copy is passed via
 * `DSH_SMOKE_PLUGIN_SOURCE`.
 *
 * Usage: node scripts/smoke-packed-dual-behavior.mjs [--json] [--scoped <tgz>] [--alias <tgz>] [--help]
 */

import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { findLatestDualArtifacts, verifyArtifactPair } from './lib/artifact-parity.mjs'
import { fileSha256 } from './lib/pack.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { removeScratchTree } from './lib/smoke-cleanup.mjs'
import { runCommand } from './lib/spawn-child.mjs'
import { REPO_ROOT, resolveDshCliPath, resolvePluginIdentity } from './lib/dsh-runtime.mjs'

const USAGE = `Usage: node scripts/smoke-packed-dual-behavior.mjs [--json] [--scoped <tgz>] [--alias <tgz>] [--help]

Runs the real behavior battery (scripts/smoke-behavior.mjs) against both the
scoped and alias tarballs of the latest retained dual-artifact pair. Each child
installs the real tarball with dsh plugin add in an isolated scratch home
outside the repository. Child homes and .dsh-smoke fixtures are removed after
the child exits, including on failure (unless DSH_ENGINEERING_KEEP=1).

Options:
  --json          print one machine-readable JSON summary on stdout
  --scoped <tgz>  use this scoped tarball instead of the latest retained pair
  --alias <tgz>   use this alias tarball instead of the latest retained pair
  --help          show this help
`

const TAIL_CHARS = 4096

function parseArgs(argv) {
  const options = { json: false, help: false, scoped: undefined, alias: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--scoped' || arg === '--alias') {
      const value = argv[index + 1]
      if (value === undefined || value === '') throw new Error(`${arg} requires a tarball path`)
      options[arg === '--scoped' ? 'scoped' : 'alias'] = value
      index += 1
    } else if (arg.startsWith('--scoped=')) {
      options.scoped = arg.slice('--scoped='.length)
    } else if (arg.startsWith('--alias=')) {
      options.alias = arg.slice('--alias='.length)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  return options
}

function tailText(text, limit = TAIL_CHARS) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(-limit)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function resolveTargets(options) {
  const needsPair = options.scoped === undefined || options.alias === undefined
  const pair = needsPair ? findLatestDualArtifacts({ root: REPO_ROOT }) : undefined
  const scopedPath = options.scoped ?? pair?.scopedTarball
  const aliasPath = options.alias ?? pair?.aliasTarball
  if (scopedPath === undefined || aliasPath === undefined) {
    throw new Error(
      'no retained dual artifacts found under .engineering/artifacts/dual (or incomplete pair); '
      + 'run `node scripts/build-artifacts.mjs` first or pass --scoped <tgz> --alias <tgz>',
    )
  }
  const scopedEntry = options.scoped === undefined ? pair?.scoped : undefined
  const aliasEntry = options.alias === undefined ? pair?.alias : undefined
  const mode = options.scoped !== undefined && options.alias !== undefined
    ? 'explicit'
    : options.scoped !== undefined || options.alias !== undefined ? 'mixed' : 'latest'
  return {
    targets: [
      { kind: 'scoped', tarball: resolve(scopedPath), entry: scopedEntry },
      { kind: 'alias', tarball: resolve(aliasPath), entry: aliasEntry },
    ],
    manifest: pair?.manifest,
    source: {
      mode,
      pairDirectory: pair?.dir,
      manifestFile: pair?.manifestFile,
      build: pair?.build,
      normalized: pair?.normalized,
      explicit: {
        ...(options.scoped === undefined ? {} : { scoped: resolve(options.scoped) }),
        ...(options.alias === undefined ? {} : { alias: resolve(options.alias) }),
      },
    },
  }
}

async function runBehaviorTarget({ kind, tarball, entry }, keep) {
  const outcome = {
    kind,
    name: entry?.name,
    version: entry?.version,
    tarball: resolve(tarball),
    stagedTarball: undefined,
    sha256: null,
    bytes: null,
    exit: null,
    seconds: null,
    outputSha256: null,
    stdoutSha256: null,
    stderrSha256: null,
    stdoutTail: '',
    stderrTail: '',
    ok: false,
    error: undefined,
    cleanup: { removed: false, kept: keep },
  }
  let scratchRoot
  let childPid
  const cleanupErrors = []
  try {
    const source = resolve(tarball)
    if (!existsSync(source)) throw new Error(`tarball does not exist: ${source}`)
    const sourceSha = await fileSha256(source)
    outcome.sha256 = sourceSha
    outcome.bytes = statSync(source).size

    scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-pb-'))
    const staged = join(scratchRoot, `${kind}.tgz`)
    copyFileSync(source, staged)
    outcome.stagedTarball = staged
    const stagedSha = await fileSha256(staged)
    if (stagedSha !== sourceSha) throw new Error(`staged tarball digest mismatch: ${stagedSha} != ${sourceSha}`)
    const identity = await resolvePluginIdentity(staged)
    outcome.name = identity.name
    outcome.version = identity.version
    if (entry !== undefined && entry !== null) {
      if (typeof entry.name === 'string' && entry.name !== identity.name) {
        throw new Error(`manifest package name ${entry.name} != tarball package name ${identity.name}`)
      }
      if (typeof entry.version === 'string' && entry.version !== identity.version) {
        throw new Error(`manifest package version ${entry.version} != tarball package version ${identity.version}`)
      }
      if (typeof entry.sha256 === 'string' && entry.sha256 !== sourceSha) {
        throw new Error(`manifest sha256 ${entry.sha256} != tarball sha256 ${sourceSha}`)
      }
      if (Number.isFinite(entry.bytes) && entry.bytes !== outcome.bytes) {
        throw new Error(`manifest bytes ${entry.bytes} != tarball bytes ${outcome.bytes}`)
      }
    }

    const homeRoot = join(scratchRoot, 'h')
    const childHome = join(scratchRoot, 'home')
    mkdirSync(homeRoot, { recursive: true })
    mkdirSync(childHome, { recursive: true })
    const childEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith('DSH_')) childEnv[key] = value
    }
    Object.assign(childEnv, {
      DSH_CLI: resolveDshCliPath(),
      HOME: childHome,
      USERPROFILE: childHome,
      npm_config_cache: join(scratchRoot, 'npm-cache'),
      npm_config_store_dir: join(scratchRoot, 'pnpm-store'),
      pnpm_config_store_dir: join(scratchRoot, 'pnpm-store'),
      XDG_CACHE_HOME: join(scratchRoot, 'xdg-cache'),
      XDG_CONFIG_HOME: join(scratchRoot, 'xdg-config'),
      XDG_DATA_HOME: join(scratchRoot, 'xdg-data'),
    })
    const timeoutMs = resolveResourcePolicy().timeoutMs
    const started = process.hrtime.bigint()
    const stdoutHash = createHash('sha256')
    const stderrHash = createHash('sha256')
    const outputHash = createHash('sha256')
    let stdoutTail = ''
    let stderrTail = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let runResult
    let runError
    try {
      runResult = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'smoke-behavior.mjs')], {
        cwd: REPO_ROOT,
        env: {
          ...childEnv,
          DSH_SMOKE_PLUGIN_SOURCE: staged,
          DSH_SMOKE_HOME: homeRoot,
          DSH_SMOKE_DEFER_HOME_CLEANUP: '1',
          DSH_SMOKE_KEEP: keep ? '1' : '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutMs,
        onSpawn(child) {
          childPid = child.pid
          const attach = (stream, label) => {
            stream.on('data', chunk => {
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              outputHash.update(buffer)
              if (label === 'stdout') {
                stdoutHash.update(buffer)
                stdoutBytes += buffer.length
                stdoutTail = tailText(stdoutTail + buffer.toString('utf8'))
              } else {
                stderrHash.update(buffer)
                stderrBytes += buffer.length
                stderrTail = tailText(stderrTail + buffer.toString('utf8'))
              }
            })
          }
          attach(child.stdout, 'stdout')
          attach(child.stderr, 'stderr')
        },
      })
    } catch (error) {
      runError = error
    }
    outcome.seconds = Number((Number(process.hrtime.bigint() - started) / 1e9).toFixed(3))
    outcome.outputSha256 = outputHash.digest('hex')
    outcome.stdoutSha256 = stdoutHash.digest('hex')
    outcome.stderrSha256 = stderrHash.digest('hex')
    outcome.stdoutTail = stdoutTail
    outcome.stderrTail = stderrTail
    outcome.stdoutBytes = stdoutBytes
    outcome.stderrBytes = stderrBytes
    outcome.exit = runResult?.code ?? null
    if (runError !== undefined) {
      outcome.error = errorMessage(runError)
    } else if (outcome.exit !== 0) {
      outcome.error = `smoke-behavior exited ${String(outcome.exit)}`
    } else {
      outcome.ok = true
    }
  } catch (error) {
    outcome.error = errorMessage(error)
  } finally {
    if (scratchRoot !== undefined) {
      outcome.cleanup.scratchRoot = scratchRoot
      if (keep) {
        outcome.cleanup.note = 'DSH_ENGINEERING_KEEP=1; scratch tree retained'
        outcome.cleanup.kept = true
      } else {
        try {
          await removeScratchTree(scratchRoot)
          outcome.cleanup.removed = !existsSync(scratchRoot)
          if (!outcome.cleanup.removed) cleanupErrors.push(`scratch root still exists: ${scratchRoot}`)
        } catch (error) {
          cleanupErrors.push(`scratch cleanup failed: ${errorMessage(error)}`)
        }
      }
    }
    if (childPid !== undefined) {
      const fixtureRoot = join(REPO_ROOT, '.dsh-smoke', `behavior-${childPid}`)
      outcome.cleanup.fixtureRoot = fixtureRoot
      if (keep) {
        outcome.cleanup.fixtureKept = existsSync(fixtureRoot)
      } else if (existsSync(fixtureRoot)) {
        try {
          await removeScratchTree(fixtureRoot)
          outcome.cleanup.fixtureRemoved = !existsSync(fixtureRoot)
          if (!outcome.cleanup.fixtureRemoved) cleanupErrors.push(`fixture root still exists: ${fixtureRoot}`)
        } catch (error) {
          cleanupErrors.push(`fixture cleanup failed: ${errorMessage(error)}`)
        }
      } else {
        outcome.cleanup.fixtureRemoved = true
      }
    }
    if (cleanupErrors.length > 0) {
      outcome.ok = false
      const cleanupMessage = cleanupErrors.join('; ')
      outcome.error = outcome.error === undefined ? cleanupMessage : `${outcome.error}; ${cleanupMessage}`
    }
  }
  return outcome
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[smoke:packed:dual:behavior] ${errorMessage(error)}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  const keep = process.env.DSH_ENGINEERING_KEEP === '1'
  const result = {
    ok: false,
    command: 'smoke-packed-dual-behavior',
    generatedAt: new Date().toISOString(),
    source: undefined,
    packages: [],
    failures: [],
    cleanup: { kept: keep },
  }
  try {
    const { targets, source, manifest } = resolveTargets(options)
    result.source = source
    await verifyArtifactPair(targets[0].tarball, targets[1].tarball, {
      root: REPO_ROOT,
      requireManifest: true,
      ...(manifest === undefined ? {} : { manifest }),
    })
    for (const target of targets) {
      const outcome = await runBehaviorTarget(target, keep)
      result.packages.push(outcome)
      if (!outcome.ok) {
        result.failures.push({
          kind: outcome.kind,
          name: outcome.name,
          message: outcome.error ?? 'packed behavior smoke failed',
        })
      }
    }
    result.ok = result.packages.length === targets.length
      && result.packages.every(pkg => pkg.ok)
      && result.failures.length === 0
  } catch (error) {
    result.failures.push({ kind: 'setup', name: undefined, message: errorMessage(error) })
    result.ok = false
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    for (const pkg of result.packages) {
      const status = pkg.ok ? 'PASS' : 'FAIL'
      console.log(`[smoke:packed:dual:behavior] ${status} ${pkg.kind} ${pkg.name ?? '<unknown>'}@${pkg.version ?? '?'} exit=${String(pkg.exit)} ${pkg.seconds ?? '?'}s sha256=${pkg.sha256 ?? '?'}`)
      if (!pkg.ok) {
        if (pkg.stdoutTail) console.error(`--- ${pkg.kind} stdout tail ---\n${pkg.stdoutTail}`)
        if (pkg.stderrTail) console.error(`--- ${pkg.kind} stderr tail ---\n${pkg.stderrTail}`)
      }
    }
    for (const failure of result.failures) {
      if (result.packages.some(pkg => pkg.kind === failure.kind && (pkg.error ?? 'packed behavior smoke failed') === failure.message)) continue
      console.error(`[smoke:packed:dual:behavior] ${failure.kind}: ${failure.message}`)
    }
    console.log(`[smoke:packed:dual:behavior] ${result.ok ? 'PASS' : 'FAIL'}`)
  }
  process.exitCode = result.ok ? 0 : 1
}

await main()
