import { withdrawFile } from './watch.mjs'
import { previewChecks, refusedFiles } from './preview.mjs'
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Keep raw RPC ids, Session ids, requests and absolute paths in memory only.
export function observeDirectory(page, origin, managed, extra, out) {
  const requests = new Map()
  const pending = []
  const ids = new Set()
  let session
  let template
  page.on('request', request => {
    if (request.method() !== 'POST' || !['list', 'read', 'readBytes', 'stat'].some(name =>
      request.url() === origin + '/api/workspaceFiles/' + name)) return
    const msg = request.postDataJSON()
    const args = msg.payload?.args
    if (!session || request.url() !== origin + '/api/' + msg.method || args?.workspaceFileScopeId !== session ||
      typeof msg.rpcId !== 'string' || !msg.rpcId || ids.has(msg.rpcId)) return
    ids.add(msg.rpcId)
    const call = { action: msg.method.replace('/', '.'), sample: args.path === join(extra, 'sample-' + managed.mode + '.txt'), stage: out.step, session: true,
      primary: args.path === managed.dir, pathMatch: args.path === extra }
    if (call.primary && call.action === 'workspaceFiles.list') template = msg
    requests.set(request, { call, id: msg.rpcId })
    out.calls.push(call)
  })
  page.on('response', response => {
    const record = requests.get(response.request())
    if (!record) return
    const { call, id } = record
    requests.delete(response.request())
    call.status = response.status()
    pending.push(response.json().then(body => {
      call.correlated = body.rpcId === id
      call.ok = body.result?.ok
      const code = body.result?.error?.code
      if (['workspace-file/outside-workspace', 'gateway/internal'].includes(code)) call.code = code
    }).catch(() => { call.unreadable = true }))
  })
  return {
    bind(id) { session = id },
    async seen(stage, field) {
      const until = performance.now() + 4000
      do {
        await Promise.all(pending)
        if (out.calls.some(c => c.action === 'workspaceFiles.list' && c.stage === stage && c[field] &&
          c.status === 200 && c.correlated && c.ok === true)) return true
        await page.waitForTimeout(40)
      } while (performance.now() < until)
      return false
    },
    async repeat(path, allowed) {
      if (!template) return false
      const data = structuredClone(template)
      data.rpcId = crypto.randomUUID()
      data.payload.args.path = path
      const response = await page.request.post(origin + '/api/workspaceFiles/list', { data, maxRedirects: 0 })
      const body = await response.json()
      return response.status() === 200 && body.rpcId === data.rpcId &&
        (allowed ? body.result?.ok === true && Array.isArray(body.result.value.entries)
          : body.result?.ok === false && body.result.error.code === 'workspace-file/outside-workspace')
    },
  }
}

async function watch(service, wire, target) {
  const lifetime = new AbortController()
  const iterator = service.changes(wire, target, AbortSignal.any([lifetime.signal, AbortSignal.timeout(9000)]))[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done || first.value.kind !== 'ready') throw Error('watch not ready')
  return {
    async changed() {
      const next = await iterator.next()
      return !next.done && next.value.kind === 'change' && next.value.change.absolutePath === target
    },
    async closed() {
      const start = performance.now()
      const closed = await iterator.next().then(frame => frame.done, e => e.code === 'workspace-file/outside-workspace')
      return closed && performance.now() - start < 3000
    },
    abort() { lifetime.abort() },
  }
}

export async function controls(ctx, primary, extra, sessionId, out, revoke) {
  const wire = { sessionId, workspaceRoot: primary }
  const service = ctx.workspaceFiles
  const refusal = (request, path) => service.list(request, path, AbortSignal.timeout(4000))
    .then(() => false, e => e.code === 'workspace-file/outside-workspace')
  out.wrongOrigin = await refusal({ ...wire, workspaceRoot: extra }, extra)
  out.noSession = await refusal({ ...wire, sessionId: crypto.randomUUID() }, extra)
  const target = join(extra, 'watched')
  mkdirSync(target)
  const alias = join(extra, 'outside-link')
  symlinkSync(join(extra, '..'), alias)
  out.symlink = await refusal(wire, alias)
  const capped = join(extra, 'capped')
  mkdirSync(capped)
  for (let i = 0; i <= 2000; i++) writeFileSync(join(capped, String(i).padStart(4, '0')), 'x')
  const listing = await service.list(wire, capped, AbortSignal.timeout(10000))
  out.overCap = listing.path === 'capped' && listing.truncated && listing.entries.length === 2000 &&
    listing.entries.every((entry, index) => entry.name === String(index).padStart(4, '0') && entry.size === 1 && entry.type === 'file')
  const live = await watch(service, wire, target)
  try {
    writeFileSync(join(target, 'first.txt'), 'fixture')
    out.change = await live.changed()
    live.abort()
    out.cancelled = await live.closed()
  } finally { live.abort() }
  const replaced = await watch(service, wire, target)
  try {
    renameSync(target, target + '-prior')
    mkdirSync(target)
    writeFileSync(join(target, 'replacement.txt'), 'fixture')
    out.replaced = await replaced.closed()
  } finally { replaced.abort() }
  out.previewChecks = await previewChecks(service, wire, extra, out)
  if (revoke) {
    const revoked = await watch(service, wire, target)
    try {
      out.fileWithdrawal = await withdrawFile(service, wire, extra, async () => { out.removed = await revoke() })
      out.revoked = out.fileWithdrawal && await revoked.closed() && await refusal(wire, target) &&
        await refusedFiles(service, wire, join(extra, 'lines.txt'))
    } finally { revoked.abort() }
  }
}

export async function retirement(ctx, sessionId, primary) {
  const wire = { sessionId, workspaceRoot: primary }
  const service = ctx.workspaceFiles
  const list = service.list.bind(service)
  const old = { stat: service.stat.bind(service), read: service.read.bind(service), readBytes: service.readBytes.bind(service) }
  const feed = service.changes(wire, primary, AbortSignal.timeout(20000))[Symbol.asyncIterator]()
  const file = service.changes(wire, join(primary, 'primary.txt'), AbortSignal.timeout(20000))[Symbol.asyncIterator]()
  const open = await file.next()
  if (open.done || open.value.kind !== 'ready') throw Error('missing file retirement control')
  const fileDone = file.next().then(frame => frame.done, () => false)
  const ready = await feed.next()
  if (ready.done || ready.value.kind !== 'ready') throw Error('missing retirement control')
  const done = feed.next().then(frame => frame.done, () => false)
  return async () => {
    const stale = await list(wire, primary, AbortSignal.timeout(3000))
      .then(() => false, error => error.code === 'workspace-file/outside-workspace')
    const stopped = await Promise.race([Promise.all([done, fileDone]).then(items => items.every(Boolean)), new Promise(resolve => setTimeout(() => resolve(false), 1500).unref())])
    return stale && stopped && await refusedFiles(old, wire, join(primary, 'primary.txt'))
  }
}
