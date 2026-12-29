/** Private translation at the installed Host. DSH lookups and confirmations
 * retain their exact strings. Only the selected connection gets UUIDs. */
import { randomUUID } from 'node:crypto'
import type { Session } from '@deepseek-ai/dsh-session'
import { fail, ok, type Id, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { observeAuthorityChannel, type AuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { isLosslessText, isValidUuid } from '@dsh-plugin-multi-root-workspace/domain'

type Binding = { raw: OriginRef; wire: OriginRef; live: () => boolean }
type Connection = {
  observe: ReturnType<typeof observeAuthorityChannel>
  current: () => boolean
  sessions: WeakMap<Session, Binding>
  originals: Map<Id, Binding>
  reserved: Map<string, 'original' | 'alias'>
}
const connections = new WeakMap<AuthorityHost, Connection>()

const stale = () => fail<never>('session-stale', 'the original Session identity is unavailable')

function start(host: AuthorityHost): Connection {
  const facade = host.facade
  const generation = host.generation
  const probe = observeAuthorityChannel(host)
  const connection: Connection = {
    observe(business) {
      const state = probe(business)
      if (state !== 'current') return state
      return connections.get(host) === connection && host.facade === facade &&
        host.generation === generation ? 'current' : 'replaced'
    },
    current: () => connection.observe() === 'current',
    sessions: new WeakMap(), originals: new Map(), reserved: new Map(),
  }
  connections.set(host, connection)
  return connection
}

/** Only a live DSH Session may allocate. Neither a proposal nor disposal
 * may establish a binding, including when the supplied name looks like a UUID. */
export function installedSessionRef(host: AuthorityHost, session: Session, raw: OriginRef,
  live: () => boolean): Result<OriginRef> {
  if (!raw.session || !isLosslessText(raw.session) || !live()) return stale()
  let table = connections.get(host)
  const state = table ? table.observe() : host.connected ? 'replaced' : 'unavailable'
  if (state === 'unavailable' || host.profile.run !== raw.hostRun) {
    return fail('authority-changed', 'the original HostRun is unavailable')
  }
  // The live lease was just checked. Recheck it after opening a new table,
  // never reuse that check across lookups or a channel change.
  if (!table || state !== 'current') {
    table = start(host)
    if (!table.current()) return fail('authority-changed', 'the installed connection changed')
  }
  const bound = table.sessions.get(session)
  if (bound) {
    return bound.raw.session === raw.session && bound.raw.epoch === raw.epoch &&
      bound.raw.hostRun === raw.hostRun && bound.live() ? ok(bound.wire) : stale()
  }
  if (table.originals.has(raw.session)) return stale()
  const original = isValidUuid(raw.session)
  const id = original ? raw.session : randomUUID() as Id
  // Reserve UUIDs for this connection even after disposal. A former alias
  // must never re-enter through an unrelated Session's literal UUID.
  const reserved = table.reserved.get(id.toLowerCase())
  if (reserved === 'alias' || (!original && reserved)) return stale()
  table.reserved.set(id.toLowerCase(), original ? 'original' : 'alias')
  const wire = Object.freeze({ ...raw, session: id })
  const binding = { raw, wire, live }
  table.sessions.set(session, binding)
  table.originals.set(raw.session, binding)
  return ok(wire)
}

/** Invalidate locally before notifying the original peer. An old callback
 * must not disconnect a replacement, even under the same HostRun. */
export function removeInstalledSession(host: AuthorityHost, session: Session, epoch: Id) {
  const table = connections.get(host)
  const bound = table?.sessions.get(session)
  if (!table || !bound || bound.raw.epoch !== epoch) return
  table.sessions.delete(session)
  table.originals.delete(bound.raw.session)
  if (table.current()) return { wire: bound.wire, current: table.current }
}

// Keep proposal provenance only on the DSH lookup result. Resolving a
// structural copy or re-reading an old ref never transfers this provenance.
type Source = Readonly<{
  host: AuthorityHost
  connected: () => boolean
  matches: (bound: Binding) => boolean
}>
const sources = new WeakMap<OriginRef, Source>()

export function sessionProposalSource(host: AuthorityHost, session: Session, raw: OriginRef): OriginRef {
  const connected = host.captureConnection()
  sources.set(raw, {
    host,
    connected,
    matches: bound => connected() && connections.get(host)?.sessions.get(session) === bound,
  })
  return Object.freeze(raw)
}

/** Only an OriginRef issued by sessionProposalSource on this exact Host and
 * connection is an original. A structural clone carries no source entry. */
export function isSessionSource(host: AuthorityHost, ref: OriginRef): boolean {
  const source = sources.get(ref)
  return source !== undefined && source.host === host && source.connected()
}

export function sessionProposalRef(host: AuthorityHost, original: OriginRef, business = false): Result<OriginRef> {
  const table = connections.get(host)
  const bound = table?.originals.get(original?.session)
  if (!table || !bound || bound.raw.epoch !== original.epoch || bound.raw.hostRun !== original.hostRun ||
    !sources.get(original)?.matches(bound) || !bound.live() || table.observe(business) !== 'current') return stale()
  return ok(bound.wire)
}

/** Preserve the original Host, facade and shared method identity across
 * management and retirement. Selection-only proposals have no DSH origin. */
export function installSessionProposals(host: AuthorityHost): void {
  const api = host.facade
  const propose = api.propose.bind(api)
  const installed: typeof api.propose = async (change, budget) => {
    if (!('origin' in change)) return propose(change, budget)
    const original = change.origin
    const input = structuredClone(change)
    const ref = sessionProposalRef(host, original)
    if (!ref.ok || host.facade !== api) return stale()
    return propose({ ...input, origin: ref.value }, budget)
  }
  api.propose = installed
  if (host.facade !== api || api.propose !== installed) throw new Error('the proposal port was not installed')
}
