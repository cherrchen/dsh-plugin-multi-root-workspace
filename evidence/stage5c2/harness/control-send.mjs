#!/usr/bin/env node
/** Drop one control command and await its result file. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dir = process.argv[2]
const payload = JSON.parse(process.argv[3])
const id = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8)
mkdirSync(join(dir, 'commands'), { recursive: true })
mkdirSync(join(dir, 'results'), { recursive: true })
const target = join(dir, 'commands', 'cmd-' + id + '.json')
const tmp = target + '.tmp'
writeFileSync(tmp, JSON.stringify(payload))
renameSync(tmp, target)
const deadline = Date.now() + Number(process.env.STAGE5C2_CONTROL_TIMEOUT ?? 60000)
while (Date.now() < deadline) {
  const result = join(dir, 'results', 'result-' + id + '.json')
  if (existsSync(result)) { process.stdout.write(readFileSync(result, 'utf8')); process.exit(0) }
  await new Promise(r => setTimeout(r, 100))
}
process.stderr.write('control timeout: ' + JSON.stringify(payload) + '\n')
process.exit(5)
