/** Private supervisor control. A stopped child can ask its original parent
 * to drain its live registration. Only that parent owns both process handles
 * and can announce the child's actual exit to the still-serving Owner. */
import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Hash, Id } from '@dsh-plugin-multi-root-workspace/domain'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { ManagedExitCommand } from '@dsh-plugin-multi-root-workspace/authority/owner'
import type { issueEvidence } from './launch-evidence.ts'

type Identity = ReturnType<typeof issueEvidence>
type Control = (command: ManagedExitCommand) => Promise<boolean>
type Drain = Pick<ManagedExitCommand, 'binding' | 'gen' | 'version' | 'roster'>
type Address = { instance: Hash; route: Hash }
type Question = { drain: Drain } | { command: ManagedExitCommand }
type Packet = { route: Hash; correlation: string } & (Question | { received: boolean })
type Send = (message: Packet, callback: (error: Error | null) => void) => void
type ChildPort = { instance: Hash; ask(input: Drain): Promise<boolean>; accept?: Control }
const ports = new WeakMap<Identity, ChildPort>()

function request(events: EventEmitter, send: Send, route: Hash, question: Question): Promise<boolean> {
  return new Promise(resolve => {
    const correlation = randomUUID()
    const finish = (success: boolean) => {
      clearTimeout(timeout)
      events.off('message', answer)
      events.off('disconnect', lost)
      resolve(success)
    }
    const answer = (message: Packet) => {
      if (message?.route === route && message.correlation === correlation && 'received' in message) {
        finish(message.received === true)
      }
    }
    const lost = () => finish(false)
    const timeout = setTimeout(lost, 12000)
    events.once('disconnect', lost)
    events.on('message', answer)
    try { send({ route, correlation, ...question }, error => { if (error) lost() }) } catch { lost() }
  })
}

export function childExitPort(ticket: Identity): ChildPort | undefined {
  return ports.get(ticket)
}

export function receiveExitControl(ticket: Identity, address: Address): () => void {
  const { route, instance } = address
  const port: ChildPort = {
    instance,
    ask: drain => request(process, (payload, done) => process.send!(payload, done), route, { drain }),
  }
  const accept = async (message: Packet) => {
    if (message?.route !== route || !('command' in message) || !process.connected || !port.accept) return
    let received = false
    try { received = ticket.supervised() && await port.accept(message.command) } catch { /* Missing observation. */ }
    try { process.send!({ route, correlation: message.correlation, received }, () => {}) } catch { /* Parent lost. */ }
  }
  ports.set(ticket, port)
  process.on('message', accept)
  return () => {
    process.off('message', accept)
    ports.delete(ticket)
  }
}

type ServingOwner = {
  scope: Hash
  run: Id
  current(): boolean
  send: Control
}

// Deliberately process-local. Another launch manager's PID or activation row
// cannot supply the missing ChildProcess or authorize a replacement Owner.
const owners = new Set<ServingOwner>()

export function observeChildExit(input: {
  child: ChildProcess
  run: Id
  scope: Hash
  install: Hash
  current(): boolean
  stopping(): boolean
}) {
  const { child, run, scope, install } = input
  const instance = sha256Hex(randomUUID())
  const route = sha256Hex(randomUUID())
  const endpoint: ServingOwner = {
    scope, run,
    current: () => child.connected && !child.killed && child.exitCode === null && child.signalCode === null &&
      !input.stopping() && input.current(),
    send: command => request(child, (payload, done) => child.send(payload, done), route, { command }),
  }
  let follower = false
  let owner: ServingOwner | undefined
  let claimed = false
  let draining: ManagedExitCommand | undefined
  const endorse = async (message: Packet): Promise<boolean> => {
    if (!('drain' in message) || claimed || !follower || !owner || !owners.has(owner) ||
      !owner.current() || !input.stopping() || !input.current() || !child.pid || !child.connected ||
      child.killed || child.exitCode !== null || child.signalCode !== null) {
      return false
    }
    claimed = true
    const { binding, gen, version, roster } = message.drain
    const command: ManagedExitCommand = { phase: 'drain', id: randomUUID() as Id,
      owner: owner.run, run, pid: child.pid, instance, install, binding, gen, version, roster }
    if (version !== '0' && !await owner.send(command)) return false
    if (!owner.current() || !input.current() || !child.connected) return false
    draining = command
    return true
  }
  const receive = async (message: Packet) => {
    if (message?.route !== route || !('drain' in message)) return
    let received = false
    try { received = await endorse(message) } catch { /* Lost evidence. */ }
    try { child.send({ route, correlation: message.correlation, received }, () => {}) } catch { /* Child lost. */ }
  }
  child.on('message', receive)
  return {
    address: { instance, route },
    serving(isFollower: boolean) {
      follower = isFollower
      if (!follower) {
        owners.add(endpoint)
        return
      }
      const matching = [...owners].filter(item => item.scope === scope && item.current())
      if (matching.length === 1) owner = matching[0]
    },
    async closed(clean: boolean) {
      owners.delete(endpoint)
      child.off('message', receive)
      if (!clean || !follower) return clean
      // Called only by the holder of this exact ChildProcess after close.
      if (!draining || !owner || !owners.has(owner) || !owner.current() || !input.stopping() || !input.current() ||
        child.connected || child.killed || child.exitCode !== 0 || child.signalCode !== null) return false
      const command = draining
      draining = undefined
      const received = await owner.send({ ...command, phase: command.version === '0' ? 'empty' : 'exited' })
      return received && owners.has(owner) && owner.current() && input.current()
    },
  }
}
