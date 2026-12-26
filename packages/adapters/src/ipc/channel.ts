/**
 * Authenticated channel and frame pump for mrw-authority/2.
 *
 * The pump owns frame sequencing and MAC verification on one socket. It routes
 * decoded payloads to a replaceable handler: the transport installs handshake
 * handlers first and then swaps in the channel handler once keys are derived.
 * The channel owns request/reply correlation, bounded pending work, per-request
 * budgets, server dispatch and idempotent disposal.
 */

import { performance } from 'node:perf_hooks'
import type { Socket } from 'node:net'
import type { U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type Budget,
  type Channel,
  type ChannelPeer,
  type IncomingRequestHandler,
  type Reply,
  type Request,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  FRAME_MAC_BYTES,
  FrameReader,
  MAX_IN_FLIGHT_BYTES,
  MAX_TRACKED_REQUEST_IDS,
  ProtocolError,
  canonicalJson,
  decodeStrictJson,
  encodeFrame,
  outgoingReplyFrame,
  outgoingRequestFrame,
  parseReplyFrame,
  parseRequestFrame,
  verifyFrameMac,
  type DecodedFrame,
  type Direction,
} from './protocol.ts'

/** Final channel closure state. */
export type ChannelCloseReason = 'lost' | 'drained' | 'invalid'

/**
 * Installs a frame handler. The handler must perform its own MAC verification
 * while the pump has no receive key (the client hello bootstrap); afterwards
 * the pump verifies MACs before calling the handler.
 *
 * @param handler function invoked for each sequence-valid frame
 */
export type FrameHandler = (frame: DecodedFrame) => void

/**
 * Single-socket frame pump with directional sequence and MAC checks.
 */
export class FramePump {
  /** Local role; outgoing frames are MACed under this direction label. */
  readonly direction: Direction
  /** Resolves once the socket is closed and classified. */
  readonly closed: Promise<ChannelCloseReason>

  private readonly socket: Socket
  private readonly reader: FrameReader
  private readonly maxFrameBytes: number
  private readonly closedDeferred = Promise.withResolvers<ChannelCloseReason>()
  private handler: FrameHandler | undefined
  private sendKey: Buffer
  private receiveKey: Buffer | undefined
  private sendSeq = 0n
  private receiveSeq = 0n
  private invalidReason: string | undefined
  private graceful = false
  private finished = false
  private closeResolved = false
  private readonly peerDirection: Direction

  /**
   * @param socket attested and wrapped peer socket
   * @param direction local role
   * @param maxFrameBytes bound for the length field
   * @param initialSendKey key for outgoing frames before the handshake switches keys
   * @param initialReceiveKey key for incoming frames, or undefined for the client hello bootstrap
   */
  constructor(socket: Socket, direction: Direction, maxFrameBytes: number, initialSendKey: Buffer, initialReceiveKey: Buffer | undefined) {
    this.socket = socket
    this.direction = direction
    this.peerDirection = direction === 'client' ? 'server' : 'client'
    this.maxFrameBytes = maxFrameBytes
    this.reader = new FrameReader(maxFrameBytes)
    this.sendKey = initialSendKey
    this.receiveKey = initialReceiveKey
    this.closed = this.closedDeferred.promise
    socket.on('data', (chunk: Buffer) => { this.onData(chunk) })
    socket.on('error', () => { /* the following close event classifies the failure */ })
    socket.on('end', () => {
      if (!this.reader.isClean()) this.violate('the peer closed the connection with a truncated frame')
    })
    socket.on('finish', () => { this.finished = true })
    socket.on('close', () => { this.resolveClose() })
  }

  /**
   * Replaces the frame handler.
   *
   * @param handler new frame handler
   */
  setHandler(handler: FrameHandler): void {
    this.handler = handler
  }

  /**
   * Replaces the outgoing frame key.
   *
   * @param key term or directional session key
   */
  setSendKey(key: Buffer): void {
    this.sendKey = key
  }

  /**
   * Replaces the incoming verification key and enables pump-level MAC checks.
   *
   * @param key term or directional session key
   */
  setReceiveKey(key: Buffer): void {
    this.receiveKey = key
  }

  /**
   * Encodes and writes one frame under the current outgoing key.
   *
   * @param payload canonical UTF-8 JSON payload
   */
  send(payload: Buffer): void {
    if (this.invalidReason !== undefined || this.graceful || this.closeResolved || this.socket.destroyed || this.socket.writableEnded) {
      throw new ProtocolError('authority-disconnected', 'the connection is closed')
    }
    if (payload.length + FRAME_MAC_BYTES > this.maxFrameBytes) {
      throw new ProtocolError('frame-too-large', 'frame payload exceeds the configured limit')
    }
    const seq = this.sendSeq + 1n
    const frame = encodeFrame(this.direction, this.sendKey, seq, payload)
    this.sendSeq = seq
    this.socket.write(frame)
  }

  /**
   * Fails the connection as a protocol violation and tears the socket down.
   *
   * @param reason bounded diagnostic reason
   */
  violate(reason: string): void {
    if (this.invalidReason !== undefined || this.closeResolved) return
    this.invalidReason = reason
    this.socket.destroy()
  }

  /**
   * Half-closes the connection after flushing queued writes. The close is
   * classified as drained only when our FIN was flushed before the socket closed.
   */
  endGracefully(): void {
    if (this.graceful || this.closeResolved) return
    this.graceful = true
    if (this.socket.destroyed || this.socket.writableEnded) {
      this.socket.destroy()
      return
    }
    this.socket.once('finish', () => {
      this.finished = true
      this.socket.destroy()
    })
    this.socket.end()
  }

  /** Destroys the socket without draining; the close is classified as lost. */
  destroy(): void {
    this.socket.destroy()
  }

  private onData(chunk: Buffer): void {
    if (this.invalidReason !== undefined || this.closeResolved) return
    let frames: DecodedFrame[]
    try {
      frames = this.reader.push(chunk)
    } catch (error) {
      this.violate(error instanceof Error ? error.message : 'invalid frame')
      return
    }
    for (const frame of frames) {
      if (this.invalidReason !== undefined || this.closeResolved) return
      const expected = this.receiveSeq + 1n
      if (frame.seq !== expected) {
        this.violate(frame.seq < expected ? 'duplicate frame sequence number' : 'frame sequence gap')
        return
      }
      if (this.receiveKey !== undefined && !verifyFrameMac(this.peerDirection, this.receiveKey, frame.seq, frame.payload, frame.mac)) {
        this.violate('frame MAC mismatch')
        return
      }
      this.receiveSeq = expected
      const handler = this.handler
      if (handler === undefined) {
        this.violate('frame arrived before a handler was installed')
        return
      }
      try {
        handler(frame)
      } catch (error) {
        this.violate(error instanceof Error ? error.message : 'frame handler failed')
        return
      }
    }
  }

  private resolveClose(): void {
    if (this.closeResolved) return
    this.closeResolved = true
    let reason: ChannelCloseReason
    if (this.invalidReason !== undefined) reason = 'invalid'
    else if (!this.reader.isClean()) reason = 'invalid'
    else if (this.graceful && this.finished) reason = 'drained'
    else reason = 'lost'
    this.closedDeferred.resolve(reason)
  }
}

type PendingRequest = {
  readonly id: string
  readonly bytes: number
  readonly resolve: (result: Result<Reply>) => void
  settled: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  abortCleanup: (() => void) | undefined
}

type ServerEntry = {
  readonly id: string
  readonly msg: Request
  readonly bytes: number
}

/** Options needed to construct an operational channel. */
export type NativeChannelOptions = {
  /** Pump already switched to the directional session keys. */
  readonly pump: FramePump
  readonly assertCleanup?: () => void
  /** Local role; server channels serve requests, client channels send them. */
  readonly role: Direction
  /** Generation attested by the handshake. */
  readonly generation: U64
  /** Authenticated peer identity; present on accepted channels. */
  readonly peer?: ChannelPeer
  /** Pending request bound for this channel. */
  readonly maxPending: number
  /** Maximum frame length accepted for outbound frames. */
  readonly maxFrameBytes: number
}

/**
 * One authenticated channel over a frame pump.
 */
export class NativeChannel implements Channel {
  readonly generation: U64
  readonly peer?: ChannelPeer
  readonly closed: Promise<ChannelCloseReason>

  private readonly pump: FramePump
  private readonly assertCleanup: (() => void) | undefined
  private readonly role: Direction
  private readonly maxPending: number
  private readonly maxFrameBytes: number
  private readonly closedDeferred = Promise.withResolvers<ChannelCloseReason>()
  private state: 'open' | 'closing' | 'closed' = 'open'
  private finalized = false
  private disposePromise: Promise<void> | undefined
  private readonly pending = new Map<string, PendingRequest>()
  private readonly abandoned = new Set<string>()
  private readonly completed = new Set<string>()
  private readonly seenRequestIds = new Set<string>()
  private readonly entries = new Map<string, ServerEntry>()
  private inboundQueue: ServerEntry[] = []
  private pendingBytes = 0
  private handler: IncomingRequestHandler | undefined
  private handlerInstalled = false
  private readonly handlerAbort = new AbortController()
  private readonly handlerBudget: Budget
  private readonly drainWaiters: Array<() => void> = []

  /**
   * @param options pump, role and handshake-attested identity
   */
  constructor(options: NativeChannelOptions) {
    this.pump = options.pump
    this.assertCleanup = options.assertCleanup
    this.role = options.role
    this.generation = options.generation
    if (options.peer !== undefined) this.peer = options.peer
    this.maxPending = options.maxPending
    this.maxFrameBytes = options.maxFrameBytes
    this.closed = this.closedDeferred.promise
    this.handlerBudget = { signal: this.handlerAbort.signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
    this.pump.setHandler(frame => { this.onFrame(frame) })
    void this.pump.closed.then(reason => { this.finalize(reason) })
  }

  /**
   * Sends one request and settles with its reply, or with a bounded failure.
   *
   * @param msg request message with a unique id within this channel
   * @param b request budget; timeout and cancellation settle only this request
   * @returns the correlated reply or a structured denial
   */
  async request(msg: Request, b: Budget): Promise<Result<Reply>> {
    const early = budgetFailure(b)
    if (early !== undefined) return early
    if (this.role !== 'client') return fail('invalid-request', 'request() is only available on attached channels')
    if (this.state !== 'open' || this.finalized) return fail('authority-disconnected', 'the authority connection is closed')
    let wire: ReturnType<typeof outgoingRequestFrame>
    try {
      wire = outgoingRequestFrame(msg)
    } catch (error) {
      return failureFromError(error, 'invalid-request')
    }
    const id = wire.request
    if (this.seenRequestIds.has(id) || this.pending.has(id)) {
      return fail('duplicate-request', 'request id ' + JSON.stringify(id) + ' was already used on this channel')
    }
    if (this.pending.size >= this.maxPending) {
      return fail('authority-busy', 'the channel reached its pending request limit of ' + String(this.maxPending))
    }
    let payload: Buffer
    try {
      payload = Buffer.from(canonicalJson(wire), 'utf8')
    } catch (error) {
      return failureFromError(error, 'invalid-request')
    }
    if (payload.length + FRAME_MAC_BYTES > this.maxFrameBytes) {
      return fail('frame-too-large', 'the request frame exceeds the configured ' + String(this.maxFrameBytes) + '-byte limit')
    }
    if (this.pendingBytes + payload.length > MAX_IN_FLIGHT_BYTES) {
      return fail('authority-busy', 'the channel reached its in-flight byte limit')
    }
    if (this.seenRequestIds.size >= MAX_TRACKED_REQUEST_IDS) {
      return fail('authority-busy', 'the channel reached its request id tracking limit')
    }
    const ready = budgetFailure(b)
    if (ready !== undefined) return ready
    this.seenRequestIds.add(id)
    const deferred = Promise.withResolvers<Result<Reply>>()
    const entry: PendingRequest = {
      id,
      bytes: payload.length,
      resolve: deferred.resolve,
      settled: false,
      timer: undefined,
      abortCleanup: undefined,
    }
    this.pending.set(id, entry)
    this.pendingBytes += payload.length
    try {
      this.pump.send(payload)
    } catch (error) {
      this.settlePending(entry, failureFromError(error, 'authority-disconnected'), 'disconnect')
      return deferred.promise
    }
    const remaining = b.deadlineMonoMs - performance.now()
    if (Number.isFinite(remaining)) {
      if (remaining <= 0) {
        this.settlePending(entry, fail('timeout', 'the request deadline elapsed before the reply arrived'), 'timeout')
        return deferred.promise
      }
      entry.timer = setTimeout(() => {
        this.settlePending(entry, fail('timeout', 'the request deadline elapsed before the reply arrived'), 'timeout')
      }, remaining)
    }
    if (b.signal.aborted) {
      this.settlePending(entry, fail('cancelled', 'the request was cancelled'), 'cancelled')
      return deferred.promise
    }
    const onAbort = (): void => {
      this.settlePending(entry, fail('cancelled', 'the request was cancelled'), 'cancelled')
    }
    b.signal.addEventListener('abort', onAbort, { once: true })
    entry.abortCleanup = () => { b.signal.removeEventListener('abort', onAbort) }
    return deferred.promise
  }

  /**
   * Installs the server request handler exactly once. Requests that arrived
   * before installation are dispatched in arrival order.
   *
   * @param handler incoming request handler
   */
  serve(handler: IncomingRequestHandler): void {
    if (this.role !== 'server') throw new Error('serve() is only available on accepted authority channels')
    if (this.handlerInstalled) throw new Error('a request handler is already installed on this authority channel')
    if (this.finalized || this.state !== 'open') throw new Error('cannot serve a closed authority channel')
    this.handler = handler
    this.handlerInstalled = true
    const queued = this.inboundQueue
    this.inboundQueue = []
    for (const entry of queued) {
      if (this.state !== 'open' || this.finalized) break
      this.dispatch(entry)
    }
  }

  /**
   * Stops accepting new work, drains in-flight requests and closes the
   * connection. Repeated calls return the same promise.
   *
   * @returns resolves after the socket is closed
   */
  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposePromise = this.drainAndClose().then(() => this.assertCleanup?.())
    return this.disposePromise
  }

  private async drainAndClose(): Promise<void> {
    if (this.finalized) return
    this.state = 'closing'
    if (this.role === 'server') {
      for (const entry of this.inboundQueue) {
        if (this.entries.delete(entry.id)) this.pendingBytes -= entry.bytes
      }
      this.inboundQueue = []
      this.notifyDrainedIfIdle()
    }
    await this.waitForPendingEmpty()
    if (this.finalized) return
    this.pump.endGracefully()
    await this.pump.closed
    await this.closed
  }

  private onFrame(frame: DecodedFrame): void {
    if (this.finalized || this.state === 'closed') return
    let value: unknown
    try {
      value = decodeStrictJson(frame.payload)
    } catch (error) {
      this.pump.violate(error instanceof Error ? error.message : 'invalid frame payload')
      return
    }
    if (this.role === 'client') this.onReplyFrame(value)
    else this.onRequestFrame(value, frame.payload.length)
  }

  private onReplyFrame(value: unknown): void {
    let reply: Reply
    try {
      reply = parseReplyFrame(value)
    } catch (error) {
      this.pump.violate(error instanceof Error ? error.message : 'invalid reply frame')
      return
    }
    const id = reply.request
    const entry = this.pending.get(id)
    if (entry !== undefined) {
      this.completed.add(id)
      this.settlePending(entry, ok(reply), 'reply')
      return
    }
    if (this.abandoned.has(id)) {
      this.abandoned.delete(id)
      this.completed.add(id)
      return
    }
    if (this.completed.has(id)) {
      this.pump.violate('duplicate reply for request id ' + JSON.stringify(id))
      return
    }
    this.pump.violate('reply for an unknown request id ' + JSON.stringify(id))
  }

  private onRequestFrame(value: unknown, bytes: number): void {
    if (this.state !== 'open') return
    let msg: Request
    try {
      msg = parseRequestFrame(value)
    } catch (error) {
      this.pump.violate(error instanceof Error ? error.message : 'invalid request frame')
      return
    }
    const id = msg.id
    if (this.seenRequestIds.has(id) || this.entries.has(id)) {
      this.pump.violate('duplicate request id ' + JSON.stringify(id))
      return
    }
    if (this.entries.size >= this.maxPending) {
      this.pump.violate('the peer exceeded the pending request limit of ' + String(this.maxPending))
      return
    }
    if (this.pendingBytes + bytes > MAX_IN_FLIGHT_BYTES) {
      this.pump.violate('the peer exceeded the in-flight byte limit')
      return
    }
    if (this.seenRequestIds.size >= MAX_TRACKED_REQUEST_IDS) {
      this.pump.violate('the peer exceeded the request id tracking limit')
      return
    }
    this.seenRequestIds.add(id)
    const entry: ServerEntry = { id, msg, bytes }
    this.entries.set(id, entry)
    this.pendingBytes += bytes
    if (this.handler !== undefined) this.dispatch(entry)
    else this.inboundQueue.push(entry)
  }

  private dispatch(entry: ServerEntry): void {
    void this.runHandler(entry)
  }

  private async runHandler(entry: ServerEntry): Promise<void> {
    const handler = this.handler
    if (handler === undefined) return
    let result: Result<Reply>
    try {
      result = await handler(entry.msg, this.handlerBudget)
    } catch {
      if (!this.finalized) this.pump.violate('the request handler threw instead of returning a result')
      return
    }
    if (this.finalized || this.entries.get(entry.id) !== entry) return
    if (!result.ok) {
      this.pump.violate('the request handler returned a denial without a protocol reply')
      return
    }
    let payload: Buffer
    try {
      const wire = outgoingReplyFrame(result.value)
      if (wire.request !== entry.id) throw new ProtocolError('invalid-reply', 'reply request id does not match the request id')
      payload = Buffer.from(canonicalJson(wire), 'utf8')
    } catch (error) {
      this.pump.violate(error instanceof Error ? error.message : 'the request handler produced an invalid reply')
      return
    }
    if (payload.length + FRAME_MAC_BYTES > this.maxFrameBytes) {
      this.pump.violate('the reply exceeds the configured frame limit')
      return
    }
    this.entries.delete(entry.id)
    this.pendingBytes -= entry.bytes
    this.notifyDrainedIfIdle()
    try {
      this.pump.send(payload)
    } catch (error) {
      this.pump.violate(error instanceof Error ? error.message : 'cannot send the reply')
    }
  }

  private settlePending(entry: PendingRequest, result: Result<Reply>, outcome: 'reply' | 'timeout' | 'cancelled' | 'disconnect'): void {
    if (entry.settled) return
    entry.settled = true
    this.pending.delete(entry.id)
    this.pendingBytes -= entry.bytes
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    entry.timer = undefined
    entry.abortCleanup?.()
    entry.abortCleanup = undefined
    if (outcome === 'timeout' || outcome === 'cancelled') this.abandoned.add(entry.id)
    else if (outcome === 'reply') this.completed.add(entry.id)
    this.notifyDrainedIfIdle()
    entry.resolve(result)
  }

  private finalize(reason: ChannelCloseReason): void {
    if (this.finalized) return
    this.finalized = true
    this.state = 'closed'
    if (this.role === 'server') {
      this.entries.clear()
      this.inboundQueue = []
      this.pendingBytes = 0
    }
    const pendingEntries = [...this.pending.values()]
    for (const entry of pendingEntries) {
      this.settlePending(entry, fail('authority-disconnected', 'the authority connection closed before a reply arrived'), 'disconnect')
    }
    this.handlerAbort.abort()
    this.closedDeferred.resolve(reason)
    this.notifyDrainedIfIdle()
  }

  private waitForPendingEmpty(): Promise<void> {
    if (this.pendingCount() === 0) return Promise.resolve()
    return new Promise(resolve => { this.drainWaiters.push(resolve) })
  }

  private pendingCount(): number {
    return this.role === 'client' ? this.pending.size : this.entries.size
  }

  private notifyDrainedIfIdle(): void {
    if (this.pendingCount() !== 0 || this.drainWaiters.length === 0) return
    const waiters = this.drainWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }
}

function budgetFailure(b: Budget): Result<never> | undefined {
  if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (!(performance.now() < b.deadlineMonoMs)) return fail('timeout', 'the operation deadline has elapsed')
  return undefined
}

function failureFromError(error: unknown, fallback: string): Result<never> {
  if (error instanceof ProtocolError) {
    if (error.code === 'frame-too-large' || error.code === 'invalid-request' || error.code === 'duplicate-request') {
      return fail(error.code, error.message)
    }
    return fail(fallback, error.message)
  }
  return fail(fallback, error instanceof Error ? error.message : 'operation failed')
}
