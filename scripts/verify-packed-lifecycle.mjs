#!/usr/bin/env node
/**
 * Verify the real packed plugin lifecycle for both scoped and alias dual
 * artifacts: install, derived patch upgrade, rollback, uninstall, reinstall,
 * corrupted-tarball failure + recovery, final remove, residue scan and scratch
 * cleanup. Each artifact runs independently in an isolated scratch home
 * outside the repository and operator home.
 *
 * Writes `.engineering/certification/packed-lifecycle/report.json` atomically
 * by default and prints the same JSON with `--json`.
 *
 * Usage: node scripts/verify-packed-lifecycle.mjs [--json] [--scoped <tgz>] [--alias <tgz>] [--report <file>] [--help]
 */

import { join, resolve } from 'node:path'
import { findLatestDualArtifacts, verifyArtifactPair } from './lib/artifact-parity.mjs'
import {
  runPackedPackageLifecycle, writeJsonAtomic,
} from './lib/packed-lifecycle.mjs'
import { REPO_ROOT } from './lib/dsh-runtime.mjs'

const DEFAULT_REPORT = join(REPO_ROOT, '.engineering', 'certification', 'packed-lifecycle', 'report.json')
const USAGE = `Usage: node scripts/verify-packed-lifecycle.mjs [--json] [--scoped <tgz>] [--alias <tgz>] [--report <file>] [--help]

Runs the real dsh plugin lifecycle for both retained dual tarballs in isolated
scratch homes: install real tarball, derived patch-version upgrade, rollback,
uninstall, reinstall, corrupted-tarball failure + recovery, final remove,
residue scan and cleanup. Writes the structured report atomically to
.engineering/certification/packed-lifecycle/report.json by default.

Options:
  --json          print the structured JSON report on stdout
  --scoped <tgz>  use this scoped tarball instead of the latest retained pair
  --alias <tgz>   use this alias tarball instead of the latest retained pair
  --report <file> write the report to this path instead of the default
  --help          show this help
`

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function parseArgs(argv) {
  const options = { json: false, help: false, scoped: undefined, alias: undefined, report: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--scoped' || arg === '--alias' || arg === '--report') {
      const value = argv[index + 1]
      if (value === undefined || value === '') throw new Error(`${arg} requires a value`)
      const key = arg === '--scoped' ? 'scoped' : arg === '--alias' ? 'alias' : 'report'
      options[key] = value
      index += 1
    } else if (arg.startsWith('--scoped=')) {
      options.scoped = arg.slice('--scoped='.length)
    } else if (arg.startsWith('--alias=')) {
      options.alias = arg.slice('--alias='.length)
    } else if (arg.startsWith('--report=')) {
      options.report = arg.slice('--report='.length)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`)
    }
  }
  return options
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

function summarizeForText(report, reportPath) {
  const lines = []
  for (const pkg of report.packages) {
    lines.push(`[lifecycle] ${pkg.ok ? 'PASS' : 'FAIL'} ${pkg.kind} ${pkg.name}@${pkg.version} tarball=${pkg.tarball} sha256=${pkg.sha256}`)
    for (const [name, step] of Object.entries(pkg.steps)) {
      const commands = Array.isArray(step.commands) && step.commands.length > 0
        ? ` commands=${step.commands.map(command => `${command.label}:exit=${String(command.exit)}`).join(' | ')}`
        : ''
      lines.push(`  - ${name}: ${step.ok ? 'ok' : 'FAIL'}${commands}`)
      if (!step.ok && step.error !== undefined) lines.push(`    error: ${step.error}`)
    }
    if (pkg.derived !== undefined) {
      lines.push(`  derived: ${pkg.derived.previousVersion} -> ${pkg.derived.nextVersion} sha256=${pkg.derived.sha256}`)
    }
    if (pkg.residue !== undefined) {
      lines.push(`  residue: ok=${String(pkg.residue.ok)} items=${pkg.residue.items.length} scanned=${pkg.residue.scannedEntries}`)
    }
    if (pkg.cleanup !== undefined) {
      lines.push(`  cleanup: removed=${String(pkg.cleanup.removed)} kept=${String(pkg.cleanup.kept)}${pkg.cleanup.error ? ` error=${pkg.cleanup.error}` : ''}`)
    }
  }
  for (const failure of report.failures) {
    lines.push(`[lifecycle] FAILURE ${failure.kind ?? 'setup'}${failure.step ? `/${failure.step}` : ''}: ${failure.message}`)
  }
  lines.push(`[lifecycle] report: ${reportPath}`)
  lines.push(`[lifecycle] ${report.ok ? 'PASS' : 'FAIL'}`)
  return lines.join('\n')
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[lifecycle] ${errorMessage(error)}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  const reportPath = options.report === undefined ? DEFAULT_REPORT : resolve(options.report)
  const keep = process.env.DSH_ENGINEERING_KEEP === '1'
  const report = {
    schema: 1,
    command: 'verify-packed-lifecycle',
    ok: false,
    generatedAt: new Date().toISOString(),
    reportFile: reportPath,
    source: undefined,
    packages: [],
    failures: [],
  }
  try {
    const { targets, source, manifest } = resolveTargets(options)
    report.source = source
    await verifyArtifactPair(targets[0].tarball, targets[1].tarball, {
      root: REPO_ROOT,
      requireManifest: true,
      ...(manifest === undefined ? {} : { manifest }),
    })
    for (const target of targets) {
      const packageResult = await runPackedPackageLifecycle({
        kind: target.kind,
        tarball: target.tarball,
        entry: target.entry,
        root: REPO_ROOT,
        keep,
      })
      report.packages.push(packageResult)
      for (const failure of packageResult.failures) {
        report.failures.push({
          kind: target.kind,
          name: packageResult.name,
          step: failure.step,
          message: failure.message,
        })
      }
    }
    report.ok = report.packages.length === targets.length
      && report.packages.every(pkg => pkg.ok)
      && report.failures.length === 0
  } catch (error) {
    report.failures.push({ kind: 'setup', step: 'setup', message: errorMessage(error) })
    report.ok = false
  }
  try {
    writeJsonAtomic(reportPath, report)
  } catch (error) {
    report.failures.push({ kind: 'report', step: 'writeReport', message: errorMessage(error) })
    report.ok = false
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    console.log(summarizeForText(report, reportPath))
  }
  process.exitCode = report.ok ? 0 : 1
}

await main()
