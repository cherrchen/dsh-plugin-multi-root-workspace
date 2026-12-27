#!/usr/bin/env node
/** Require one real safety result per pinned platform lane; certification stays NOT_RUN. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ENTRY_COMMIT, ENTRY_SIGNATURE, FROZEN_COMMIT, matchesAttempt, planPlatformLanes, workflowAttempt } from './platform-lanes.mjs'

export function verifyPlatformEvidence(directory, sha, env = process.env) {
  const attempt = workflowAttempt(env, sha)
  const expected = new Map(planPlatformLanes(env).map(lane => [lane.id, lane]))
  const seen = new Set()
  for (const artifact of readdirSync(directory)) {
    const id = artifact.replace(/^ci-platform-/u, '')
    const lane = expected.get(id)
    if (lane === undefined || seen.has(id)) throw new Error(`Unexpected or duplicate platform artifact: ${artifact}`)
    seen.add(id)
    const lines = readFileSync(join(directory, artifact, 'platform-safety.jsonl'), 'utf8').trim().split('\n')
    if (lines.length !== 1) throw new Error(`Duplicate platform evidence: ${id}`)
    const record = JSON.parse(lines[0])
    if (record.schemaVersion !== 1 || record.complete !== true || record.status !== 'PASS' || record.sha !== sha || record.platform !== lane.platform) {
      throw new Error(`Missing, failed or mismatched platform safety evidence: ${id}`)
    }
    if (!matchesAttempt(record, attempt, lane.os)) throw new Error(`Mismatched platform workflow attempt or runner: ${id}`)
    if (record.mode !== lane.mode || record.backend !== lane.plannedBackend || record.plannedBackend !== lane.plannedBackend || record.entry !== ENTRY_COMMIT
      || record.entrySignature !== ENTRY_SIGNATURE || record.frozenCommit !== FROZEN_COMMIT || record.certification !== 'NOT_RUN') {
      throw new Error(`Mismatched platform lane identity: ${id}`)
    }
    for (const check of ['normal-child', 'timeout-cleanup', 'crash-point', 'refusal-probe']) {
      if (!record.checks?.includes(check)) throw new Error(`Missing platform safety check ${check}: ${id}`)
    }
  }
  for (const id of expected.keys()) if (!seen.has(id)) throw new Error(`Missing platform safety evidence: ${id}`)
  return seen.size
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory] = process.argv.slice(2)
  if (directory === undefined || !existsSync(directory)) throw new Error('Platform evidence directory is required')
  console.log(`Verified ${verifyPlatformEvidence(directory, process.env.GITHUB_SHA)} real platform safety results; certification NOT_RUN`)
}
