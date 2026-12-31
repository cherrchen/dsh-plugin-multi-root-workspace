import { fileErrors } from './errors.mjs'
import { Context } from '@deepseek-ai/cordis'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const allowed = ['workspace-file/outside-workspace', 'workspace-file/not-found', 'workspace-file/not-directory',
  'workspace-file/too-large', 'workspace-file/not-regular-file', 'resource-budget', 'gateway/internal']
const code = e => allowed.includes(e.code) ? e.code : 'other'

async function listing(service, wire, path) {
  try {
    const result = await service.list(wire, path, AbortSignal.timeout(12000))
    return result.truncated ? 'truncated-' + result.entries.length : 'listed'
  } catch (error) {
    if (error.code === 'workspace-file/too-large' && error.details?.limit !== 5000) return 'wrong-limit'
    return code(error)
  }
}
async function follow(service, wire, path, action) {
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(6000)])
  let acted = false
  const stream = service.changes(wire, path, signal)[Symbol.asyncIterator]()
  try {
    const first = await stream.next()
    if (first.value?.kind !== 'ready') return 'not-ready'
    const pending = stream.next().catch(error => ({ error }))

    await new Promise(resolve => setTimeout(resolve, 250))
    await action()
    acted = true
    const next = await pending
    if (signal.aborted) return 'timeout'
    if (next.error) return code(next.error)
    if (next.done) return 'closed'
    return next.value?.kind === 'change' && next.value.change.absolutePath === path && next.value.change.version
      ? 'change' : 'unexpected'
  } catch (error) { return signal.aborted ? 'timeout' : acted ? code(error) : 'not-ready' }
  finally { stop.abort(); await stream.return?.().catch(() => {}) }
}

async function files(service, wire, dir) {
  const file = join(dir, 'watch.txt')
  writeFileSync(file, 'original')
  const change = await follow(service, wire, file, () => appendFileSync(file, '-new'))
  const replace = await follow(service, wire, file, () => {
    writeFileSync(file + '.next', 'new-object')
    renameSync(file + '.next', file)
  })
  return { change, replace }
}

export async function watchChecks(ctx, sessionId, primary, extra, out, enabled, boundList, managed, member) {
  const wire = { sessionId, workspaceRoot: primary }
  const service = ctx.workspaceFiles
  const stock = new Context()
  try {
    await stock.plugin(LocalFileSystem, { cwd: primary })
    const upstream = new WorkspaceFiles(stock, WorkspaceFiles.Config({ search: {} }))
    out.originalPrimary = await listing(upstream, wire, primary)
    out.actualPrimary = await listing(service, wire, primary)
    if (!enabled) return out.originalPrimary === 'listed' && out.actualPrimary === 'listed'
    out.errorChecks = await fileErrors(upstream, service, wire, extra, managed, member, out)
    out.upstreamWatch = [await files(upstream, wire, primary), await files(upstream, wire, extra)]
    out.liveWatch = [await files(service, wire, primary), await files(service, wire, extra)]
    const sub = join(extra, 'bounded')
    const alias = join(extra, 'bounded-alias')
    mkdirSync(sub)
    symlinkSync(sub, alias)
    const compare = async target => [
      await listing(upstream, { sessionId, workspaceRoot: extra }, target),
      await listing(service, wire, target),
    ]
    const pairs = out.codes = {}
    pairs.alias = await compare(alias)
    pairs.missing = await compare(join(extra, 'missing'))
    pairs.file = await compare(join(extra, 'watch.txt'))
    for (let i = 0; i < 5000; ++i) writeFileSync(join(sub, String(i)), '')
    pairs.at = await compare(sub)
    out.portCodes = [await boundList()]
    writeFileSync(join(sub, 'overflow'), '')
    pairs.over = await compare(sub)
    out.portCodes.push(await boundList())
    const port = ctx.sessions.get(sessionId)
    return out.errorChecks && out.portCodes[0] === 5000 && out.portCodes[1] === 'resource-budget' &&
      port?.header.cwd === primary && out.upstreamWatch.every(item => item.change === 'change') &&
      out.liveWatch.every(item => item.change === 'change' && ['closed', 'workspace-file/outside-workspace'].includes(item.replace)) &&
      pairs.alias.every(value => value === 'listed') && pairs.missing.every(value => value === 'workspace-file/not-found') &&
      pairs.file.every(value => value === 'workspace-file/not-directory') && pairs.at.every(value => value === 'truncated-2000') &&
      pairs.over[0] === 'truncated-2000' && pairs.over[1] === 'workspace-file/too-large'
  } finally { await stock.fiber.dispose() }
}

export async function withdrawFile(service, wire, extra, revoke) {
  const response = await follow(service, wire, join(extra, 'watch.txt'), revoke)
  return response === 'closed' || response === 'workspace-file/outside-workspace'
}
