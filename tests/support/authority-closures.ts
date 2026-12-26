/** Independent in-memory Adapter observations. Tests must record closure
 * before sending a frame. An empty ledger never confirms a request. */
import type { AdmissionDomain, Barrier, HostRunRecord, HostRuntime, Id, Seal, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { ClosureLookup, ClosurePeer, ClosureRecheck, ClosureRecord, RecoveryInventory, UnstartedClose } from '../../packages/authority/src/admission.ts'

export class AdapterClosures {
  readonly peers = new Map<Id, ClosurePeer>()
  readonly records: ClosureRecord[] = []
  readonly unstarted: UnstartedClose[] = []
  read = (row: ClosureRecord): ClosureRecord | undefined => row

  private readonly recoveries = new Map<Id, { binding: RecoveryInventory['peer']['binding']; facts: Omit<RecoveryInventory, 'peer'> }>()
  inspect = (row: RecoveryInventory): RecoveryInventory | undefined => row

  recover(binding: RecoveryInventory['peer']['binding'], previous: HostRunRecord, runtime: HostRuntime,
    currentRev: U64, settled: RecoveryInventory['settled'] = []) {
    this.recoveries.set(previous.run, structuredClone({
      binding, facts: { previous, runtime, currentRev, settled, previousEntriesClosed: true, copiesInvalidated: true,
        pendingWithdrawn: true, issuanceStopped: true, outcomesChecked: true, noOutstandingChanges: true },
    } as const))
  }

  readonly bind = (peer: ClosurePeer): ClosureLookup => {
    this.peers.set(peer.run, peer)
    const lookup: ClosureLookup = key => {
      const rows = this.records.filter(row => row.peer.channel === peer.channel && row.domain.scope === key.scope &&
        row.domain.version === key.version && (key.change === undefined ? row.proof.kind === 'retire'
          : row.proof.kind === 'blocked' && row.proof.barrier.change === key.change))
      const cancelled = this.unstarted.filter(row => row.peer.channel === peer.channel &&
        row.domain.scope === key.scope && row.domain.version === key.version && row.barrier.change === key.change)
      if (rows.length + cancelled.length !== 1) return undefined
      return cancelled[0] ?? this.read(rows[0]!)
    }
    lookup.inventory = () => {
      const record = this.recoveries.get(peer.run)
      return record?.binding === peer.binding ? this.inspect({ ...record.facts, peer }) : undefined
    }
    return lookup
  }

  cancelBeforeClose(run: Id, domain: AdmissionDomain, barrier: Barrier) {
    const peer = this.peers.get(run)
    if (!peer) throw new Error('missing Adapter registration')
    this.unstarted.push(structuredClone({ peer, domain, barrier, unchanged: true, noPendingClose: true } as const))
  }

  recheck(seal: Seal, recheck: ClosureRecheck) {
    const index = this.records.findIndex(row => row.seal.entryClosed === seal.entryClosed)
    if (index < 0) throw new Error('missing closure')
    this.records[index] = { ...this.records[index]!, recheck: structuredClone(recheck) }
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
