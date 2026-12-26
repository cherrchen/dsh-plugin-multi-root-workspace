/** Private installation evidence. Only a trusted inspection can pin the two digests.
 * The catalog reader supplies bytes, never a verdict or an enabled list. */
import { release, type } from 'node:os'
import { createHash } from 'node:crypto'
import { canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { validateCondition, type CapabilityId, type CapabilityNeed, type Hash, type Id, type Profile } from '@dsh-plugin-multi-root-workspace/domain'
import { evaluateSixGates, type CapabilityCatalog } from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import type { HostKind } from '../launcher.ts'

export type EvidencePin = Readonly<{ catalog: Hash; certification: Hash
  packageName: string; version: string; dsh: string; adapter: Hash; provider: Hash; runtime: Hash }>
type Selection = Readonly<{ mode?: 'native' | 'enhanced'; host: HostKind; coreDigest: Hash; artifact: Hash }>
export const mandatory = ['identity.origin', 'composition.guard', 'authority.live', 'store.private', 'admission.ordered', 'dispatch.bound'] as const
export type LaunchEvidence = Readonly<{
  context: Id
  digest: Hash
  release: string
  requirements: readonly CapabilityNeed[]
  catalog: CapabilityCatalog
}>
// Canonical records in capability-catalog.defaultRequirements. Optional
// effects must use their exact approved requirement if present.
const writeEffects = new Map([
  ['edit', 'e5edcdc71d58ce7bd273c5713c272a654820023388e16c065b633d25e36715d6'],
  ['apply_patch', 'c1c61f8708d5e881e77f41a37cedd14c03aedc38103f434ddff65325fdaa4de4'],
  ['delete', '4a91d235a29fec8428fd1fefc975f98dd670d2060b9854be7fd3a658eef3e079'],
  ['write.staging', '564233996af6c0fe393974a0abcf134b6ff752908712522a8e282212380a030b'],
  ['write.residue', 'f2582d59fef3f1bc00ce9b83abdd59e21e5c058443283af73a3529d6f66895d2'],
  ['write.exclusive', 'e680387ecffba60d4b8e20188e51cae3b2207f14466e0bda1f459ce2c949e2b9'],
])
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[0-9a-f]{64}$/u
const keys = (row: object, fields: string) => Object.keys(row).sort().join(' ') === fields
function reject(): never { throw new Error('capability-evidence-invalid') }

export function checkedPin(pin: EvidencePin): EvidencePin {
  if (!keys(pin, 'adapter catalog certification dsh packageName provider runtime version') ||
    ![pin.packageName, pin.version, pin.dsh].every(v => typeof v === 'string' && v.length > 0) ||
    ![pin.adapter, pin.provider, pin.runtime].every(v => typeof v === 'string' && digest.test(v)) || typeof pin.catalog !== 'string' || typeof pin.certification !== 'string' ||
    !digest.test(pin.catalog) || !digest.test(pin.certification)) reject()
  return Object.freeze({ ...pin })
}

// The installer checks the sealed reports, regression approvals and exact installed
// package before pinning. The inherited reader cannot silently select another row.
export function verifyLaunchEvidence(pin: EvidencePin, bytes: string | undefined, selection: Selection): LaunchEvidence {
  try {
    checkedPin(pin)
    if (typeof bytes !== 'string' || Buffer.byteLength(bytes) > 8 * 1024 * 1024 || hash(bytes) !== pin.catalog) reject()
    const raw = JSON.parse(bytes) as Omit<CapabilityCatalog, 'contexts'> & {
      contexts: Array<Record<string, string> & { id: Id }>; requirements: CapabilityNeed[]
    }
    if (JSON.stringify(JSON.parse(canonicalJson(raw)), null, 2) + '\n' !== bytes || !keys(raw, 'contexts definitions evidence requirements rules schema') ||
      raw.schema !== 1 || !Array.isArray(raw.requirements) || !Array.isArray(raw.contexts) || !Array.isArray(raw.evidence)) reject()
    const defined = new Set(raw.definitions.map(def => def.id))
    if (raw.requirements.length === 0 || new Set(raw.requirements.map(row => row.operation)).size !== raw.requirements.length) reject()
    for (const need of raw.requirements) {
      const pinned = writeEffects.get(need.operation)
      if (pinned && hash(canonicalJson(need)) !== pinned) reject()
      if (!keys(need, 'all contract denialScope extra operation') || !need.operation || !need.contract ||
        !['root', 'tool', 'session', 'operation', 'host'].includes(need.denialScope) ||
        !Array.isArray(need.all) || !Array.isArray(need.extra) || need.all.some(id => !defined.has(id)) ||
        need.extra.some(extra => !keys(extra, 'require when') || !validateCondition(extra.when).ok ||
          !Array.isArray(extra.require) || extra.require.some((id: CapabilityId) => !defined.has(id)))) reject()
    }
    // Pin the exact write obligations from capability-catalog.defaultRequirements.
    const write = raw.requirements.find(row => row.operation === 'write')
    if (!write || hash(canonicalJson(write)) !== '8045943f333df3c3e6150df3a2845e375d2efb5ad0ce59d444892e855f70dc7e') reject()
    const ids = raw.contexts.map(c => c.id)
    if (raw.definitions.some(def => !keys(def, 'guarantee id kind nativeProof owner platforms')) ||
      raw.evidence.some(row => !keys(row, 'caps cases contexts id negative report result revision scope')) ||
      raw.rules.some(row => !keys(row, row.replaces ? 'cap contexts id replaces verdict' : 'cap contexts id verdict'))) reject()
    if (new Set(ids).size !== ids.length || new Set(raw.evidence.map(row => row.id)).size !== raw.evidence.length) reject()
    const c = raw.contexts.find(row => hash(canonicalJson(row)) === pin.certification)
    if (!c || !keys(c, 'abi adapter arch core dsh host hostVersion id mode node os osBuild packageName provider runtime source tarball version') ||
      !Object.values(c).every(x => typeof x === 'string' && x.trim().length > 0) ||
      ![c.adapter, c.provider, c.runtime, c.core, c.tarball].every(v => digest.test(v!)) ||
      c.dsh !== pin.dsh || c.packageName !== pin.packageName || c.version !== pin.version ||
      c.adapter !== pin.adapter || c.provider !== pin.provider || c.runtime !== pin.runtime ||
      c.source !== 'verified' || !['native', 'enhanced'].includes(c.mode!) || c.mode !== (selection.mode ?? 'native') || c.host !== selection.host ||
      c.tarball !== selection.artifact || c.core !== selection.coreDigest ||
      c.os !== process.platform || c.arch !== process.arch || c.osBuild !== type() + ' ' + release() ||
      c.node !== process.versions.node || c.abi !== process.versions.modules || (c.host === 'tui'
        ? c.hostVersion !== '0.20.2' || !/^0\.2\.\d+(?:-[a-z]+\.\d+)?$/u.test(c.dsh!)
        : c.hostVersion !== c.dsh)) reject()
    const catalog: CapabilityCatalog = {
      schema: 1, contexts: ids, definitions: raw.definitions, rules: raw.rules, evidence: raw.evidence,
    }
    const all = mandatory.map(cap => cap as CapabilityId)
    for (const id of all) {
      const def = catalog.definitions.find(row => row.id === id)
      if (def?.kind !== 'mandatory' || !def.nativeProof || !def.platforms.some(os => os === process.platform)) reject()
      const rules = catalog.rules.filter(row => row.cap === id && row.contexts.includes(c.id))
      if (!rules.length || rules.some(row => row.verdict.status !== 'SUPPORTED' || !row.verdict.evidence.length ||
        row.verdict.evidence.some(ref => !raw.evidence!.some(record => record.id === ref &&
          (!def.nativeProof || record.scope === 'native'))))) reject()
    }
    const gates = evaluateSixGates({ catalog, context: c.id, facts: {}, need: {
      operation: 'startup', contract: 'TGT-CAPABILITY', all, extra: [], denialScope: 'host',
    } })
    if (!gates.ok || all.some(id => !gates.available.has(id))) reject()
    return Object.freeze({ catalog, requirements: raw.requirements, context: c.id, digest: pin.certification, release: c.dsh! })
  } catch { return reject() }
}

/** Optional overlay verification cannot supply or replace the Native proof. */
export function verifyInstalledModes(primary: EvidencePin, overlay: EvidencePin | undefined,
  bytes: string | undefined, selection: Selection) {
  verifyLaunchEvidence(primary, bytes, { ...selection, mode: 'native' })
  if (overlay === undefined) return
  verifyLaunchEvidence(overlay, bytes, { ...selection, mode: 'enhanced' })
  if (overlay.packageName !== primary.packageName || overlay.version !== primary.version ||
    overlay.dsh !== primary.dsh || overlay.certification === primary.certification) reject()
}

// Do not expose the mutable wire document to the Host. A copied ticket is inert.
type Ticket = Readonly<{ release: string; supervised(): boolean }>
type LaunchIdentity = { mode: 'native' | 'enhanced'; profile: Profile; hostKind: HostKind; install: Hash; artifact: Hash; config: Hash; connection: Hash }
const tickets = new WeakMap<Ticket, { authorize: () => Promise<void>; approved: boolean; identity: string; evidence: LaunchEvidence; claimed: boolean; host?: object }>()
export function issueEvidence(selection: LaunchIdentity, evidence: LaunchEvidence, authorize: () => Promise<void>, supervised: () => boolean): Ticket {
  const ticket = Object.freeze({ release: evidence.release, supervised })
  tickets.set(ticket, { authorize, approved: false, identity: canonicalJson(selection), evidence, claimed: false })
  return ticket
}
export function claimEvidence(ticket: Ticket, selection: LaunchIdentity) {
  const record = tickets.get(ticket)
  if (!record || record.claimed || record.identity !== canonicalJson(selection)) return undefined
  record.claimed = true
  return { ...record.evidence, approved: () => record.approved && ticket.supervised(), attach(host: object) { record.host = host } }
}
export function matchesEvidence(ticket: Ticket, host: object) {
  return tickets.get(ticket)?.host === host
}

export async function authorizeLaunch(ticket: Ticket, host: object) {
  const record = tickets.get(ticket)
  if (!record || record.host !== host || record.approved) reject()
  await record.authorize()
  record.approved = true
}
