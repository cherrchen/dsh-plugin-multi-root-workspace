#!/usr/bin/env node
/**
 * S6-6 exact Host certification executor.
 *
 * Always prints exactly one JSON object on stdout. Exit 0 for PASS, BLOCKED
 * and NOT_RUN; exit 1 only for FAIL or unexpected errors. Missing real Host,
 * artifact, runtime or precondition always reports BLOCKED and never PASS.
 */

import { pathToFileURL } from 'node:url'
import {
  CERTIFICATION_EXECUTION_SCHEMA,
  certifyUsage,
  parseCertifyArgs,
  redactText,
  runCertifyHost,
} from './lib/certification-execution.mjs'

function failureReport(message, parsed) {
  const reason = redactText(message)
  return {
    schema: CERTIFICATION_EXECUTION_SCHEMA,
    targetId: parsed?.targetId ?? null,
    host: null,
    platform: null,
    status: 'FAIL',
    reasons: [reason],
    preflight: { ok: false, reasons: [reason], details: {} },
    records: [],
    executions: [],
    coverage: null,
    certified: false,
  }
}

export async function main(args = process.argv.slice(2), root) {
  let parsed
  try {
    parsed = parseCertifyArgs(args)
  } catch (error) {
    return { report: failureReport(error instanceof Error ? error.message : String(error)), exitCode: 1 }
  }
  if (parsed.help === true) {
    return {
      report: {
        schema: CERTIFICATION_EXECUTION_SCHEMA,
        targetId: null,
        host: null,
        platform: null,
        status: 'NOT_RUN',
        reasons: ['help requested'],
        help: certifyUsage(),
        preflight: { ok: false, reasons: [], details: {} },
        records: [],
        executions: [],
        coverage: null,
        certified: false,
      },
      exitCode: 0,
    }
  }
  try {
    const report = await runCertifyHost({ ...parsed, ...(root === undefined ? {} : { root }) })
    return { report, exitCode: report.status === 'FAIL' ? 1 : 0 }
  } catch (error) {
    return { report: failureReport(error instanceof Error ? error.message : String(error), parsed), exitCode: 1 }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { report, exitCode } = await main()
  process.stdout.write(`${JSON.stringify(report)}\n`)
  process.exitCode = exitCode
}
