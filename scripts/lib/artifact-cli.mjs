/**
 * JSON stdout isolation for artifact CLIs.
 *
 * Artifact builds spawn child stages with inherited stdio. In `--json` mode
 * the CLI re-executes itself as a child whose stdout is discarded, writes the
 * JSON document to a scratch result file, and lets the parent print only that
 * document on stdout. Diagnostics and build logs stay on stderr (or are
 * discarded) so stdout stays parseable.
 *
 * @module scripts/lib/artifact-cli
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Whether this process is the internal JSON child. */
export function runningAsJsonChild() {
  return process.env.DSH_ARTIFACT_JSON_CHILD === '1'
    && typeof process.env.DSH_ARTIFACT_JSON_RESULT === 'string'
    && process.env.DSH_ARTIFACT_JSON_RESULT !== ''
}

/**
 * Emit one JSON document: to the result file in the internal child, otherwise
 * directly on stdout.
 * @param payload - JSON-serializable result.
 */
export function emitJson(payload) {
  const text = `${JSON.stringify(payload, null, 2)}\n`
  if (runningAsJsonChild()) {
    const resultFile = process.env.DSH_ARTIFACT_JSON_RESULT
    mkdirSync(dirname(resultFile), { recursive: true })
    writeFileSync(resultFile, text)
    return
  }
  process.stdout.write(text)
}

/**
 * Run the same script as a JSON child with stdout discarded and return its
 * exit code after printing the child's JSON result to stdout.
 * @param scriptUrl - `import.meta.url` of the caller.
 * @param args - caller argv.
 * @returns the child exit code.
 */
export function runJsonChild(scriptUrl, args) {
  const resultFile = join(
    REPO_ROOT, '.engineering', 'tmp',
    `artifact-json-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  )
  mkdirSync(dirname(resultFile), { recursive: true })
  try {
    const child = spawnSync(process.execPath, [fileURLToPath(scriptUrl), ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DSH_ARTIFACT_JSON_CHILD: '1',
        DSH_ARTIFACT_JSON_RESULT: resultFile,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    const text = existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : ''
    if (text.trim() !== '') {
      process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
    } else {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        error: child.error instanceof Error
          ? child.error.message
          : `JSON child exited ${String(child.status)} without producing a result`,
        exitCode: child.status,
      }, null, 2)}\n`)
    }
    return child.status ?? 1
  } finally {
    rmSync(resultFile, { force: true })
  }
}
