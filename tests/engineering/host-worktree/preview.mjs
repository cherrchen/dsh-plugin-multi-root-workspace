import { lateRelated, relatedPassed } from './late-related.mjs'
import { join } from 'node:path'
import { writeFileSync, symlinkSync, renameSync } from 'node:fs'

const signal = () => AbortSignal.timeout(10000)
const refuses = (promise, code = 'workspace-file/outside-workspace') =>
  promise.then(() => false, error => error.code === code && !('value' in error))

export async function refusedFiles(service, wire, path) {
  return await refuses(service.stat(wire, path, signal())) &&
    await refuses(service.read(wire, path, {}, signal())) &&
    await refuses(service.readBytes(wire, path, { range: { offset: 0, length: 1 } }, signal()))
}

// Replace a nonempty regular file atomically while the real admission and
// delivery run. Never leave a missing path that could stand in for a change.
async function replaceDuring(path, operation) {
  let replacements = 0
  const timer = setInterval(() => {
    writeFileSync(path + '.next', 'replacement-' + (++replacements))
    renameSync(path + '.next', path)
  }, 2)
  try { return await refuses(operation()) && replacements > 1 } finally { clearInterval(timer) }
}

export async function previewChecks(service, wire, extra, out) {
  const checks = out.fileChecks = {}
  out.latePrimary = await lateRelated(service, wire, wire.workspaceRoot)
  out.lateExtra = await lateRelated(service, wire, extra)
  checks.latePrimary = relatedPassed(out.latePrimary)
  checks.lateExtra = relatedPassed(out.lateExtra)
  const primary = join(wire.workspaceRoot, 'primary.txt')
  const file = join(extra, 'lines.txt')
  const base = join(extra, 'base.txt')
  const alias = join(extra, 'file-link')
  const text = 'zero\none\ntwo'
  writeFileSync(primary, text)
  writeFileSync(file, text)
  writeFileSync(base, 'base')
  symlinkSync(primary, alias)
  const info = await service.stat(wire, file, signal())
  checks.stat = info.absolutePath === file && info.bytes === text.length
  const page = await service.read(wire, file, { offset: 2, limit: 1 }, signal())
  checks.page = page.offset === 2 && page.lines === 1 && !page.eof && page.text === 'one' && page.version === info.version
  const first = await service.read(wire, 'primary.txt', {}, signal())
  checks.primary = first.text === text && first.absolutePath === primary
  const all = await service.readBytes(wire, file, {}, signal())
  checks.all = all.offset === 0 && all.eof && Buffer.from(all.data).toString() === text
  const range = { offset: 5, length: 3 }
  const part = await service.readBytes(wire, 'lines.txt', { baseFile: base, range }, signal())
  checks.base = part.absolutePath === file && part.offset === 5 && !part.eof && Buffer.from(part.data).toString() === 'one'
  const past = await service.readBytes(wire, file, { range: { offset: 30, length: 2 } }, signal())
  checks.eof = past.offset === 30 && past.eof && past.data.length === 0
  checks.pageCap = await refuses(service.read(wire, file, { limit: 5001 }, signal()), 'gateway/bad-request')
  checks.byteCap = await refuses(service.readBytes(wire, file, { range: { length: 2097153 } }, signal()), 'workspace-file/too-large')
  checks.invalid = await refuses(service.readBytes(wire, file, { range: { offset: -1 } }, signal()), 'gateway/bad-request')
  checks.outside = await refusedFiles(service, wire, join(extra, '..', 'native.json'))
  checks.session = await refusedFiles(service, { ...wire, sessionId: crypto.randomUUID() }, file)
  checks.origin = await refusedFiles(service, { ...wire, workspaceRoot: extra }, file)
  checks.alias = await refusedFiles(service, wire, alias)
  checks.baseDenied = await refuses(service.readBytes(wire, 'lines.txt', { baseFile: alias, range }, signal()))
  checks.targetDenied = await refuses(service.readBytes(wire, 'file-link', { baseFile: base, range }, signal()))
  checks.crossRoot = await refuses(service.readBytes(wire, '../primary/primary.txt', { baseFile: base, range }, signal()))
  checks.swap = await replaceDuring(file, () => service.read(wire, file, {}, signal()))
  checks.swapBase = await replaceDuring(base, () => service.readBytes(wire, 'lines.txt', { baseFile: base, range }, signal()))
  checks.swapTarget = await replaceDuring(file, () => service.readBytes(wire, 'lines.txt', { baseFile: base, range }, signal()))
  return Object.values(checks).every(Boolean)
}
