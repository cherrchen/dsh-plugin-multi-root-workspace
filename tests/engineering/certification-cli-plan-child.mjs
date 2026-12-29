// Isolated signal and protocol regression only. No certification or installation.
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCliPlanProbe } from '../../scripts/lib/certification-drivers/cli-plan.mjs'

process.channel.ref()
const [version, variant, candidate, primary] = process.argv.slice(2)
const probe = createCliPlanProbe(version, candidate)
void probe.planPending.then(ready => { if (ready) process.send('plan-pending') })
const session = { id: randomUUID(), header: { cwd: primary } }
const agent = { session }
const origin = { session: session.id, hostRun: randomUUID(), epoch: randomUUID() }
const view = { rows: [], key: { primarySpelling: primary }, version: { rev: '0', gen: '1', hostRun: origin.hostRun } }
const request = randomUUID()
const plan = { id: randomUUID(), digest: 'a'.repeat(64), summary: ['test'], version: view.version }
const intent = { kind: 'add', access: 'read-only', path: candidate }
const lookup = { request, digest: plan.digest, rev: '0', scope: 'b'.repeat(64) }
const review = new AbortController()
const trace = []
const success = text => ({ result: { kind: 'success', text } })
const error = text => ({ result: { kind: 'error', text } })
const ctx = {
  multiRootCompat: { supported: true, release: variant === 'mixed' ? '0.2.1' : version },
  get: () => new Map([[session.id, session]]),
  commands: {
    async execute(actor, line, _, signal) {
      if (actor !== agent || signal.aborted) throw new Error('wrong command binding')
      if (line === '/workspace-folders help') return success('/workspace-folders receipt <request>')
      if (line === '/add-dirs "' + candidate + '" --read-only') {
        trace.push('add')
        if (variant === 'no-plan') return error('/workspace-folders: cancelled')
        if (variant === 'no-review') return success('unexpected success')
        if (variant === 'early-marker') {
          writeFileSync(join(candidate, 'marker'), 'unexpected')
          return error('/workspace-folders: confirmation-required')
        }
        if (variant === 'swapped') lookup.request = randomUUID()
        const decision = await probe.confirmRoots({ plan, request, lookup, view, origin, intent, primary }, review.signal)
        if (decision !== null) throw new Error('unexpected confirmation')
        trace.push('settled')
        if (variant === 'accepted-lost') return success('added')
        if (variant === 'other-lost') return error('/workspace-folders: outcome-unknown ' + randomUUID())
        if (variant === 'both-lost') throw new Error('reply lost')
        if (variant.startsWith('changed-')) writeFileSync(join(candidate, 'marker'), 'unexpected')
        if (variant === 'changed-disconnect') ctx.multiRootCompat.supported = false
        if (variant.endsWith('-read')) host.authority.management = () => ({ ok: false })
        if (variant === 'lost') throw new Error('reply lost')
        if (variant === 'unknown') return error('/workspace-folders: outcome-unknown ' + request)
        if (variant === 'marker') writeFileSync(join(candidate, 'marker'), 'unexpected')
        if (variant === 'primary') writeFileSync(join(primary, 'marker'), 'unexpected')
        if (variant === 'revision') view.version.rev = '1'
        return error('/workspace-folders: cancelled')
      }
      if (line === '/workspace-folders cancel ' + plan.id) {
        trace.push('cancel')
        review.abort()
        if (variant === 'cancel-lost') throw new Error('cancel reply lost')
        if (variant === 'cancel-error') return error('not pending')
        return success('Cancellation requested.')
      }
      if (line === '/workspace-folders receipt ' + request) {
        trace.push('receipt')
        if (['accepted-lost', 'other-lost', 'both-lost', 'cancel-lost'].includes(variant)) throw new Error('lookup failed')
        if (variant === 'commit-read') return success('Request ' + request + ' committed at revision 1.')
        if (variant === 'committed') return success('Request ' + request + ' committed at revision 1.')
        if (variant === 'wrong') return error('outcome-unknown ' + randomUUID())
        return error('outcome-unknown ' + request)
      }
      throw new Error('unexpected command')
    },
  },
}
const host = { precheck: () => ({ ok: true }), authority: { management: () => ({ ok: true, value: view }) } }
let result
try {
  result = await probe.run(ctx, agent, host, () => ({ ok: true, value: origin }))
} catch (err) {
  if (err.message !== 'cli-plan-unavailable') throw err
  result = { outcome: 'unavailable' }
}
const expected = !['mixed', 'no-plan', 'no-review', 'early-marker', 'swapped'].includes(variant)
if (await probe.planPending !== expected) throw new Error('pending notification mismatch')
process.send({ result, trace, listeners: process.listenerCount('SIGINT') })
process.disconnect()
