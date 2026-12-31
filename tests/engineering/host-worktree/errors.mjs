import { truncateSync, mkdirSync, writeFileSync, openSync, writeSync, closeSync, symlinkSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'

const denied = 'workspace-file/outside-workspace'
const codes = new Set([denied, 'workspace-file/not-regular-file', 'workspace-file/not-found',
  'workspace-file/not-text', 'workspace-file/too-large', 'gateway/bad-request', 'not-a-file',
  'not-found', 'file-too-large', 'invalid-encoding', 'invalid-ref', 'invalid-content', 'resource-budget'])
const cap = 64 * 1024 * 1024
const signal = () => AbortSignal.timeout(10000)
async function observe(service, wire, path, method, input, expectedDetails) {
  try {
    const answer = await service[method](wire, path, ...method === 'stat' ? [] : [input], signal())
    if (method === 'readBytes' && answer.eof && answer.data.length === 0) return 'eof'
    if (method === 'read' && answer.text === 'ok') return 'page'
    return 'ok'
  } catch (error) {
    if (expectedDetails && (!isDeepStrictEqual(error.details, expectedDetails) ||
      error.message.includes(path) || error.cause !== undefined)) return 'disclosed'
    return codes.has(error.code) && !('value' in error) && !('data' in error && error.data instanceof Uint8Array)
      ? error.code : 'unknown'
  }
}

// A valid first page is followed by enough short lines to cross the strict
// local text ceiling. Never log the data, paths, errors or scope.
export async function fileErrors(upstream, service, wire, extra, managed, member, out) {
  const origin = managed.originOf(wire.sessionId)
  if (!origin.ok) return false
  const results = out.fileErrors = {}
  const boundaries = out.textBoundaries = {}
  let valid = true
  for (const [kind, root] of [['primary', wire.workspaceRoot], ['additional', extra]]) {
    const ref = kind === 'primary' ? 'primary' : { kind, rootId: member }
    const rows = results[kind] = {}
    const prefix = managed.mode + '-'
    const named = name => join(root, prefix + name)
    mkdirSync(named('folder'))
    writeFileSync(named('invalid'), Buffer.from([0xff, 0xfe, 0x61]))
    writeFileSync(named('nul'), 'a\0b')
    writeFileSync(named('small'), 'ok')
    const checks = boundaries[kind] = {}
    const budget = () => ({ signal: signal(), deadlineMonoMs: performance.now() + 10000 })
    const marked = '\uFEFF\uFEFFok界'
    writeFileSync(named('bom'), marked)
    const raw = await managed.files.read(origin.value, ref, [prefix + 'bom'], budget())
    checks.raw = raw.ok && raw.value.text === marked && raw.value.size === Buffer.byteLength(marked)
    for (const [key, backend] of [['stock', upstream], ['live', service]]) {
      const page = await backend.read(wire, named('bom'), {}, signal())
      const bytes = await backend.readBytes(wire, named('bom'), {}, signal())
      checks[key + 'Bom'] = page.text === marked.slice(1) && page.eof && page.bytes === Buffer.byteLength(marked)
      checks[key + 'Bytes'] = bytes.eof && Buffer.from(bytes.data).equals(Buffer.from(marked))
    }
    const handle = openSync(named('large'), 'wx')
    try {
      const block = Buffer.from('ok\n'.repeat(21845) + '\n')
      for (let i = 0; i < 1024; i++) if (writeSync(handle, block) !== block.length) throw Error('fixture')
      if (writeSync(handle, 'x') !== 1) throw Error('fixture')
    } finally { closeSync(handle) }
    symlinkSync(join(root, '..', 'unregistered-missing'), named('dangling'))
    async function compare(id, name, method, input, stock, live = stock) {
      const path = named(name)
      const range = input.range ?? { offset: 0, length: 2 }
      const port = await managed.files[method](origin.value, ref, [prefix + name],
        { signal: signal(), deadlineMonoMs: performance.now() + 10000 },
        ...method === 'readBytes' ? [range.offset ?? 0, range.length ?? 1] : [])
      const details = name === 'folder' ? { path: '', kind: 'directory' }
        : id === 'readLarge' || id === 'tail' ? { path: '', limit: cap }
          : id === 'readInvalid' || live === denied ? { path: '' } : undefined
      const pair = rows[id] = [await observe(upstream, wire, path, method, input),
        port.ok ? 'ok' : codes.has(port.error.code) ? port.error.code : 'unknown',
        await observe(service, wire, path, method, input, details)]
      const portCode = name === 'absent' ? 'not-found'
        : name === 'folder' && method !== 'stat' ? 'not-a-file'
          : ({ readInvalid: 'invalid-encoding', readLarge: 'file-too-large', unsafe: 'invalid-ref', tail: 'resource-budget' })[id] ?? 'ok'
      if (!isDeepStrictEqual(pair, [stock, portCode, live])) valid = false
    }
    for (const op of ['stat', 'read', 'readBytes']) {
      await compare(op + 'Missing', 'absent', op, {}, 'workspace-file/not-found', denied)
      await compare(op + 'Folder', 'folder', op, {}, 'workspace-file/not-regular-file')
      await compare(op + 'Invalid', 'invalid', op, {}, op === 'read' ? 'workspace-file/not-text' : 'ok')
      await compare(op + 'Large', 'large', op, { limit: 1 }, op === 'read' ? 'page' : op === 'stat' ? 'ok' : 'workspace-file/too-large',
        op === 'stat' ? 'ok' : 'workspace-file/too-large')
      if (await observe(service, wire, named('dangling'), op, {}) !== denied) valid = false
      for (const name of ['absent', 'folder', 'invalid', 'large']) {
        if (await observe(service, { ...wire, sessionId: crypto.randomUUID() }, named(name), op, {}, { path: '' }) !== denied) valid = false
      }
    }
    await compare('binary', 'nul', 'read', {}, 'workspace-file/not-text')
    await compare('past', 'small', 'readBytes', { range: { offset: 10, length: 1 } }, 'eof')
    await compare('unsafe', 'small', 'readBytes', { range: { offset: Number.MAX_SAFE_INTEGER, length: 1 } }, 'gateway/bad-request')
    await compare('over', 'small', 'readBytes', { range: { offset: 0, length: 2097153 } }, 'workspace-file/too-large')
    await compare('edge', 'large', 'readBytes', { range: { offset: cap - 1, length: 1 } }, 'ok')
    await compare('tail', 'large', 'readBytes', { range: { offset: cap, length: 1 } }, 'ok', 'workspace-file/too-large')
    truncateSync(named('large'), cap)
    for (const [key, backend] of [['stock', upstream], ['live', service]]) {
      const page = await backend.read(wire, named('large'), { limit: 1 }, signal())
      checks[key + 'AtCap'] = page.bytes === cap && page.text === 'ok' && page.lines === 1 && !page.eof
    }
    if (!Object.values(checks).every(Boolean)) valid = false
  }
  return valid
}
