#!/usr/bin/env node
/**
 * Verify the exact TUI 0.20.2 npm provenance once per CI shard and write the
 * compact attestation output consumed by the TUI certification driver.
 *
 * Uses npm's own signature/attestation verifier (`npm audit signatures`) in a
 * disposable directory. The TUI package's optional vendor dependencies are
 * omitted because npm cannot resolve their private `workspace:*` specifiers;
 * the TUI package itself, its registry signature and its SLSA attestation are
 * still verified by npm. Missing network or a failed verification exits
 * non-zero and never produces a verified provenance file.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { captureCommand } from '../lib/dsh-runtime.mjs'
import {
  TUI_PACKAGE_NAME,
  TUI_VERSION,
  verifyTuiProvenance,
} from '../lib/tui-provenance.mjs'

const USAGE = 'usage: node scripts/ci/verify-tui-provenance.mjs [--out <file>] [--json]'

function parseArgs(argv) {
  const options = { out: undefined, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      options.out = argv[++index]
      if (options.out === undefined || options.out.trim() === '') throw new Error('--out requires a path')
    } else if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  return options
}

function resolveNpmInvocation() {
  if (process.platform !== 'win32') return { command: 'npm', prefix: [] }
  const nodeDir = dirname(process.execPath)
  const candidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const cli = candidates.find(candidate => existsSync(candidate))
  return cli === undefined ? { command: 'npm.cmd', prefix: [] } : { command: process.execPath, prefix: [cli] }
}

async function run(invocation, args, cwd, timeoutMs = 180_000) {
  const env = { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' }
  try {
    const result = await captureCommand(invocation.command, [...invocation.prefix, ...args], { cwd, env, timeoutMs })
    return { status: result.code, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { status: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error), error }
  }
}

function boundedErrorOutput(text) {
  const value = String(text ?? '').trim()
  if (value.length <= 800) return value
  return `${value.slice(0, 400)} … ${value.slice(-400)}`
}

export async function verifyTuiProvenanceWithNpm(options = {}) {
  const npm = typeof options.npm === 'string'
    ? { command: options.npm, prefix: [] }
    : options.npm ?? resolveNpmInvocation()
  const root = mkdtempSync(join(tmpdir(), 'dsh-tui-provenance-'))
  try {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'dsh-tui-provenance-check',
      private: true,
      dependencies: { [TUI_PACKAGE_NAME]: TUI_VERSION },
    }, null, 2)}\n`)
    const install = await run(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional'], root)
    if (install.error !== undefined || install.status !== 0) {
      return { ok: false, reasons: [`npm install failed: ${install.error?.message ?? boundedErrorOutput(install.stderr)}`] }
    }
    const audit = await run(npm, ['audit', 'signatures', '--omit=optional', '--json', '--include-attestations'], root)
    if (audit.error !== undefined || audit.status !== 0) {
      return { ok: false, reasons: [`npm audit signatures failed: ${audit.error?.message ?? `${boundedErrorOutput(audit.stderr)} ${boundedErrorOutput(audit.stdout)}`}`] }
    }
    let parsed
    try { parsed = JSON.parse(audit.stdout) } catch (error) {
      return { ok: false, reasons: [`npm audit signatures emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`] }
    }
    const verification = verifyTuiProvenance(parsed)
    if (!verification.ok) return verification
    const entry = parsed.verified.find(item => item?.name === TUI_PACKAGE_NAME && item?.version === TUI_VERSION)
    const compact = {
      schema: 1,
      source: 'npm audit signatures --omit=optional --json --include-attestations',
      verified: [entry],
      invalid: Array.isArray(parsed.invalid) ? parsed.invalid : [],
      missing: Array.isArray(parsed.missing) ? parsed.missing : [],
    }
    return { ok: true, reasons: [], provenance: verification.provenance, output: compact }
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* best-effort temporary cleanup */ }
  }
}

export async function main(argv = process.argv.slice(2)) {
  let options
  try { options = parseArgs(argv) } catch (error) {
    console.error(`[tui-provenance] ${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const result = await verifyTuiProvenanceWithNpm()
  if (!result.ok) {
    if (options.json) console.log(JSON.stringify(result, null, 2))
    else console.error(`[tui-provenance] verification failed: ${result.reasons.join('; ')}`)
    return 1
  }
  if (options.out !== undefined) {
    writeFileSync(resolve(options.out), `${JSON.stringify(result.output, null, 2)}\n`)
  }
  if (options.json) console.log(JSON.stringify({ ok: true, provenance: result.provenance, ...(options.out === undefined ? {} : { out: resolve(options.out) }) }, null, 2))
  else console.log(`[tui-provenance] verified ${TUI_PACKAGE_NAME}@${TUI_VERSION} source=${result.provenance.sourceRef} commit=${result.provenance.sourceCommit}${options.out === undefined ? '' : ` out=${resolve(options.out)}`}`)
  return 0
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => { process.exitCode = code }).catch(error => {
    console.error(`[tui-provenance] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
