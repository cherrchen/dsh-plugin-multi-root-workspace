/** Transfer a digest-pinned evidence directory without extracting caller paths. */
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkEvidence, MAX_INDEX_BYTES, readBounded, sha256 } from './lib/acceptance-evidence.mjs'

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

export function transfer({ root = process.cwd(), sources, destination, importing }) {
  if (!sources.length || sources.length > 64 || existsSync(destination)) throw new Error('expected sources and a fresh destination')
  const parent = join(destination, '..')
  mkdirSync(parent, { recursive: true })
  requireType(parent, true)
  const stage = mkdtempSync(join(parent, '.transfer-'))
  try {
    const output = join(stage, '.engineering/acceptance')
    mkdirSync(join(output, 'runs'), { recursive: true, mode: 0o700 })
    const merged = join(output, 'index.json')
    const prefix = '{"schema":1,"runs":['
    const suffix = ']}\n'
    writeFileSync(merged, prefix, { flag: 'wx', mode: 0o600 })
    let count = 0
    let total = Buffer.byteLength(prefix + suffix)
    for (const { path, digest } of sources) {
      const dir = importing ? path : join(path, '.engineering/acceptance')
      requireType(dir, true)
      requireType(join(dir, 'runs'), true)
      const index = take(join(dir, 'index.json'), MAX_INDEX_BYTES)
      if (importing && digest !== sha256(index)) throw new Error('index digest mismatch')
      const data = JSON.parse(index)
      if (data.schema !== 1 || !Array.isArray(data.runs) || !data.runs.length) throw new Error('invalid evidence index')
      for (const run of data.runs) {
        const row = (count ? ',' : '') + JSON.stringify(run)
        total += Buffer.byteLength(row)
        if (total > MAX_INDEX_BYTES) throw new Error('merged index exceeds limit')
        const id = run.runId
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('invalid evidence id')
        for (const [file, expected] of [[run.evidencePath, run.evidenceSha256], [run.envelopePath, run.envelopeSha256], ['.engineering/acceptance/runs/' + id + '-run.json', null]]) {
          if (typeof file !== 'string' || !/^\.engineering\/acceptance\/runs\/[a-zA-Z0-9_.-]+\.jsonl?$/u.test(file)) throw new Error('unsafe evidence path')
          const name = file.split('/').at(-1)
          const body = take(join(dir, 'runs', name))
          if (expected !== null && sha256(body) !== expected) throw new Error('member digest mismatch')
          writeFileSync(join(output, 'runs', name), body, { flag: 'wx', mode: 0o600 })
        }
        appendFileSync(merged, row)
        count++
      }
    }
    appendFileSync(merged, suffix)
    const indexSha256 = sha256(readBounded(merged, MAX_INDEX_BYTES))
    const result = checkEvidence({ root, evidenceRoot: stage })
    if (result.errors.length) throw new Error(result.errors[0].message)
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
    console.log(transfer({ sources: [{ path: process.cwd() }], destination: args[0] }))
  } else if (command === 'import' && args.length && args.length % 2 === 0) {
    const sources = []
    for (let i = 0; i < args.length; i += 2) sources.push({ path: args[i], digest: args[i + 1] })
    console.log(transfer({ sources, importing: true, destination: '.engineering/acceptance' }))
  } else throw new Error('expected export DIR or import DIR SHA256 [DIR SHA256 ...]')
}
