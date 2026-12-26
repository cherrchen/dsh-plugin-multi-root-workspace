/** Independent in-memory Adapter observations. Tests must record closure
 * before sending a frame. An empty ledger never confirms a request. */
import type { AdmissionDomain, Id, Seal } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { ClosureLookup, ClosurePeer, ClosureRecord } from '../../packages/authority/src/admission.ts'

export class AdapterClosures {
  readonly peers = new Map<Id, ClosurePeer>()
  readonly records: ClosureRecord[] = []
  read = (row: ClosureRecord): ClosureRecord | undefined => row

  readonly bind = (peer: ClosurePeer): ClosureLookup => {
    this.peers.set(peer.run, peer)
    return key => {
      const rows = this.records.filter(row => row.peer.channel === peer.channel && row.domain.scope === key.scope &&
        row.domain.version === key.version && (key.change === undefined ? row.proof.kind === 'retire'
          : row.proof.kind === 'blocked' && row.proof.barrier.change === key.change))
      return rows.length === 1 ? this.read(rows[0]!) : undefined
    }
  }

  close(run: Id, domain: AdmissionDomain, proof: ClosureRecord['proof']): Seal {
    const peer = this.peers.get(run)
    if (!peer) throw new Error('missing Adapter registration')
    const digest = (event: string) => sha256Hex(canonicalJson({ event, domain, peer, proof }))
    const seal = {
      binding: peer.binding, scope: domain.scope, version: domain.version,
      routes: domain.routes.filter(route => route.class === 'local').map(route => route.id),
      entryClosed: digest('closed'), copiesInvalidated: digest('withdrawn'), queueDisposition: digest('drained'),
    }
    this.records.push(structuredClone({
      peer, domain, proof, seal, entryClosed: true, copiesInvalidated: true, pendingWithdrawn: true, issuanceStopped: true,
    } as const))
    return seal
  }
}
