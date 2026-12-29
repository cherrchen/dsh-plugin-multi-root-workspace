/**
 * One negative trajectory for a private, isolated serveInstalledHost child.
 * No approval, installation, catalog or evidence port is created here. The
 * deployment retains its own lookupApproved index and owns Host retirement.
 */
import { isDeepStrictEqual } from 'node:util'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { resolveResourcePolicy } from '../resource-policy.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const hash = /^[0-9a-f]{64}$/u
const unavailable = () => { throw new Error('cli-plan-unavailable') }

// Abort the operation at its deadline. Give its handlers a bounded chance
// to unwind, without accepting a response delivered during cleanup.
async function timed(ms, invoke) {
  const { cleanupGraceMs } = resolveResourcePolicy()
  const deadlineMonoMs = performance.now() + ms
  const controller = new AbortController()
  let timer
  let grace
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      grace = setTimeout(() => reject(new Error('cli-plan-unavailable')), cleanupGraceMs)
    }, ms)
  })
  try {
    const result = await Promise.race([invoke(controller.signal, deadlineMonoMs), timeout])
    if (controller.signal.aborted || performance.now() >= deadlineMonoMs) unavailable()
    return result
  } finally {
    clearTimeout(timer)
    clearTimeout(grace)
  }
}

// Observe the primary and empty candidate directory entries without reading
// their contents. Even a removed marker can change the directory stamp.
function directoryStamp(path) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || realpathSync.native(path) !== path) unavailable()
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, readdirSync(path).sort()]
}

/** Query with a fresh budget, once. An absent record is still unknown. */
export async function queryCliRequest(commands, agent, request, rev) {
  if (typeof request !== 'string' || !uuid.test(request) || typeof rev !== 'string' ||
    !/^(?:0|[1-9]\d{0,19})$/u.test(rev) || BigInt(rev) >= 18446744073709551615n) unavailable()
  try {
    const result = (await timed(5000, signal => commands.execute(agent, '/workspace-folders receipt ' + request, [], signal)))?.result
    if (result?.kind === 'success' && result.text === 'Request ' + request + ' committed at revision ' + (BigInt(rev) + 1n) + '.') {
      return 'committed'
    }
    if (result?.kind === 'error' && result.text === 'outcome-unknown ' + request) return 'outcome-unknown'
    if (result?.kind === 'success' || result?.text?.startsWith('outcome-unknown ')) return 'mismatch'
  } catch { /* No replay on transport failure. */ }
  return 'unverified'
}

/**
 * Attach confirmRoots before the private launcher captures deployment methods.
 * Call run from that same deployment's start, with its actual Agent.
 * A true planPending tells the isolated terminal driver when to send Ctrl-C.
 * No plan data or approval channel is exposed to the terminal.
 */
export function createCliPlanProbe(version, candidate) {
  if (!['0.2.2-rc.5', '0.2.3-alpha.4'].includes(version) || !isAbsolute(candidate) || /["\r\n\0]/u.test(candidate)) unavailable()
  let used = false
  let pending
  const ready = Promise.withResolvers()
  async function confirmRoots(review, signal) {
    const current = pending
    if (!current || current.addSignal.aborted || signal.aborted || ++current.reviews !== 1) return null
    const { plan, request, origin, intent, view, lookup } = review
    if (typeof plan.id !== 'string' || !uuid.test(plan.id) || typeof request !== 'string' || !uuid.test(request) ||
      request === plan.id || !hash.test(plan.digest) || !Array.isArray(plan.summary) || !plan.summary.length ||
      review.primary !== current.primary ||
      !isDeepStrictEqual(origin, current.origin) || !isDeepStrictEqual(view, current.view) ||
      !isDeepStrictEqual(plan.version, view.version) || intent.kind !== 'add' || intent.path !== candidate ||
      intent.access !== 'read-only' || lookup.request !== request || lookup.digest !== plan.digest ||
      lookup.rev !== view.version.rev || !hash.test(lookup.scope)) return null
    current.request = request
    current.plan = plan.id
    current.signal = signal
    // Yield back to changeInstalledRoot so its confirmation race is live.
    // Only a subsequent SIGINT while this callback is suspended may cancel.
    return new Promise(resolve => {
      const release = () => {
        signal.removeEventListener('abort', release)
        current.addSignal.removeEventListener('abort', release)
        resolve(null)
      }
      current.release = release
      signal.addEventListener('abort', release, { once: true })
      current.addSignal.addEventListener('abort', release, { once: true })
      setImmediate(() => {
        try {
          if (pending !== current || current.addSignal.aborted || signal.aborted ||
            !current.live() || process.listenerCount('SIGINT') !== 0) return release()
          process.once('SIGINT', current.interrupt)
          ready.resolve(true)
        } catch { release() }
      })
    })
  }

  async function run(ctx, agent, host, originOf) {
    if (used) unavailable()
    used = true
    try {
      if (!process.connected || process.listenerCount('SIGINT') !== 0) unavailable()
      return await observe(ctx, agent, host, originOf)
    } finally {
      ready.resolve(false)
    }
  }

  async function observe(ctx, agent, host, originOf) {
    const { session } = agent
    const commands = ctx.commands
    const origin = structuredClone(originOf(session.id))
    const authority = host.authority
    const live = () => {
      try {
        const fresh = originOf(session.id)
        return process.connected && fresh.ok && isDeepStrictEqual(fresh.value, origin.value) &&
          ctx.get('sessions')?.get(session.id) === session &&
          host.authority === authority && host.precheck().ok && ctx.multiRootCompat?.supported === true &&
          ctx.multiRootCompat.release === version
      } catch { return false }
    }
    if (!origin.ok || !live()) unavailable()
    const read = async () => {
      const view = await timed(5000, (signal, deadlineMonoMs) => authority.management(origin.value, { signal, deadlineMonoMs }))
      if (!view.ok || !live()) unavailable()
      return view.value
    }
    const view = structuredClone(await read())
    const primary = session.header.cwd
    if (view.key.primarySpelling !== primary || view.version.hostRun !== origin.value.hostRun ||
      view.rows.length || view.version.rev !== '0') unavailable()
    const before = directoryStamp(candidate)
    const workspace = directoryStamp(primary)
    if (before.at(-1).length) unavailable()
    const command = async (line, add) => (await timed(20_000, signal => {
      if (add) add.addSignal = signal
      return commands.execute(agent, line, [], signal)
    }))?.result
    const help = await command('/workspace-folders help')
    if (help?.kind !== 'success' || !help.text.includes('/workspace-folders receipt <request>') || !live()) unavailable()
    const current = { origin: origin.value, primary, view, live, reviews: 0 }
    pending = current
    const interrupt = () => {
      try {
        if (!current.plan || current.signal.aborted || current.addSignal.aborted || !live()) return
        current.cancel = command('/workspace-folders cancel ' + current.plan).catch(() => undefined)
      } catch { /* No cancellation claim if continuity was lost. */ }
    }
    current.interrupt = interrupt
    let result
    try {
      result = await command('/add-dirs "' + candidate + '" --read-only', current).catch(() => undefined)
    } finally {
      process.off('SIGINT', interrupt)
      pending = undefined
      current.release?.()
      ready.resolve(false)
    }
    const cancelled = await current.cancel
    // Check all independent observations. Loss of one never discards an
    // observed change, contradictory command reply, or durable receipt.
    const receipt = current.request && live()
      ? await queryCliRequest(commands, agent, current.request, view.version.rev) : 'unverified'
    const after = live() ? await read().catch(() => undefined) : undefined
    let incomplete = !after
    let changed = !!after && !isDeepStrictEqual(after, view)
    for (const [path, stamp] of [[candidate, before], [primary, workspace]]) {
      try {
        if (!isDeepStrictEqual(directoryStamp(path), stamp)) changed = true
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes(error.code) || error.message === 'cli-plan-unavailable') changed = true
        else incomplete = true
      }
    }
    if (!changed && incomplete) changed = null
    const interrupted = !!current.request && current.reviews === 1 && current.signal.aborted &&
      cancelled?.kind === 'success' && cancelled.text === 'Cancellation requested.'
    if (!current.request && !changed && result?.kind !== 'success') unavailable()
    const unknown = !result || (result.kind === 'error' && result.text === '/workspace-folders: outcome-unknown ' + current.request)
    const contradiction = !unknown && !(result.kind === 'error' && result.text === '/workspace-folders: cancelled')
    const outcome = changed || receipt === 'committed' || receipt === 'mismatch' || !interrupted || contradiction ? 'failed'
      : unknown || receipt === 'unverified' || incomplete ? 'outcome-unknown' : 'cancelled'
    return { version, outcome, interrupted, receipt, changed, ...(incomplete && { incomplete }) }
  }
  return Object.freeze({ confirmRoots, run, planPending: ready.promise })
}

/** Management-side check of a dedicated, initially empty Store. Use only
 * after the supervisor has closed the Host. No Store path comes from CLI
 * arguments and no missing database is created by this inspection. */
export async function inspectRetiredCliStore(database, run) {
  const { DatabaseSync } = await import('node:sqlite')
  if (typeof run !== 'string' || !uuid.test(run) || !lstatSync(database).isFile() ||
    realpathSync.native(database) !== database) unavailable()
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    db.exec('BEGIN')
    const phase = db.prepare('SELECT phase FROM host_run WHERE run=?').get(run)?.phase
    if (phase !== 'retired' || db.prepare("SELECT 1 FROM host_run WHERE phase!='retired'").get()) unavailable()
    const rev = db.prepare('SELECT rev FROM meta WHERE singleton=1').get()?.rev
    const counts = {}
    for (const table of ['commits', 'receipt', 'consumption', 'access_grant', 'member', 'root']) {
      counts[table] = db.prepare('SELECT count(*) AS n FROM ' + table).get().n
    }
    return { phase, rev, counts, changed: rev !== 0 || Object.values(counts).some(n => n !== 0) }
  } finally { db.close() }
}
