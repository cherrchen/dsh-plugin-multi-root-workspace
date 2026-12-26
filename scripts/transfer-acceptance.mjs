/** Transfer a digest-pinned evidence directory without extracting caller paths. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkEvidence, evidenceIndexWriter, indexRuns, MAX_INDEX_BYTES, readBounded, requireIndexedCopies, sha256 } from './lib/acceptance-evidence.mjs'

function requireType(path, directory = false) {
  const stat = lstatSync(path)
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('unexpected evidence member type')
}

function take(file, limit) {
  requireType(file)
  const body = readBounded(file, limit)
  if (/(?:\/(?:Users|home)\/[^/\s]+\/|[A-Za-z]:\\+Users\\+|BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+\S+|gh[pousr]_\w{20,})/iu.test(body)) {
    throw new Error('redact sensitive data at collection before sealing')
  }
  return body
}

export function transfer({ root = process.cwd(), sources, destination, importing, ci }) {
  if (!sources.length || sources.length > 64 || existsSync(destination)) throw new Error('expected sources and a fresh destination')
  const parent = join(destination, '..')
  mkdirSync(parent, { recursive: true })
  requireType(parent, true)
  const stage = mkdtempSync(join(parent, '.transfer-'))
  try {
    const output = join(stage, '.engineering/acceptance')
    mkdirSync(join(output, 'runs'), { recursive: true, mode: 0o700 })
    const merged = join(output, 'index.json')
    const writer = evidenceIndexWriter(merged)
    let count = 0
    const snapshots = []
    let expectedCI = ci === undefined ? undefined : JSON.stringify([ci.commit, ci.runId, ci.attempt])
    for (const { path, digest } of sources) {
      const dir = importing ? path : join(path, '.engineering/acceptance')
      requireType(dir, true)
      requireType(join(dir, 'runs'), true)
      const sourceIndex = join(dir, 'index.json')
      const locked = () => existsSync(join(dir, '.record-lock'))
      if (locked()) throw new Error('locked evidence source')
      const index = take(sourceIndex, MAX_INDEX_BYTES)
      const sourceDigest = sha256(index)
      if (importing && digest !== sourceDigest) throw new Error('index digest mismatch')
      const before = count
      const copied = new Set()
      for (const run of indexRuns(dir, index, take)) {
        const id = run.runId
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('invalid evidence id')
        copied.add(id)
        const prefix = '.engineering/acceptance/runs/' + id
        const members = [[prefix + '-run.json', null]]
        if (run.revokes) members.push([prefix + '-revocation.json', run.reportSha256])
        else {
          const actual = JSON.stringify([run.testedCommit, run.runtime?.ciRunId, run.runtime?.ciAttempt])
          if (expectedCI === undefined) expectedCI = actual
          if (actual !== expectedCI) throw new Error('CI identity mismatch across sources or attempts')
          members.push([run.evidencePath, run.evidenceSha256], [run.envelopePath, run.envelopeSha256])
        }
        for (const [file, expected] of members) {
          if (typeof file !== 'string' || !/^\.engineering\/acceptance\/runs\/[a-zA-Z0-9_.-]+\.jsonl?$/u.test(file)) throw new Error('unsafe evidence path')
          const name = file.split('/').at(-1)
          const body = take(join(dir, 'runs', name))
          if (expected !== null && sha256(body) !== expected) throw new Error('member digest mismatch')
          writeFileSync(join(output, 'runs', name), body, { flag: 'wx', mode: 0o600 })
        }
        writer.append(run)
        count++
      }
      snapshots.push(() => {
        requireIndexedCopies(dir, copied)
        if (locked() || sha256(take(sourceIndex, MAX_INDEX_BYTES)) !== sourceDigest) throw new Error('source changed during transfer')
      })
      if (count === before) throw new Error('invalid evidence index')
    }
    const indexSha256 = writer.publish()
    if (indexSha256 !== sha256(readBounded(merged, MAX_INDEX_BYTES))) throw new Error('index changed during transfer')
    const result = checkEvidence({ root, evidenceRoot: stage })
    if (result.errors.length) throw new Error(result.errors[0].message)
    for (const verify of snapshots) verify()
    if (existsSync(destination)) throw new Error('destination appeared during transfer')
    renameSync(output, destination)
    return { runs: count, indexSha256 }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'export' && args.length === 1) {
    const ci = process.env.GITHUB_ACTIONS === 'true' ? {
      commit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    } : undefined
    console.log(transfer({ sources: [{ path: process.cwd() }], destination: args[0], ci }))
  } else if (command === 'import' && args.length && args.length % 2 === 0) {
    const sources = []
    for (let i = 0; i < args.length; i += 2) sources.push({ path: args[i], digest: args[i + 1] })
    console.log(transfer({ sources, importing: true, destination: '.engineering/acceptance' }))
  } else throw new Error('expected export DIR or import DIR SHA256 [DIR SHA256 ...]')
}
