/**
 * Host-local operation frame storage. The frame is created only after an
 * Authority admission succeeded and is invalidated in the `finally` of the
 * original call. Async descendants inherit the storage object, but the active
 * bit is flipped off before the call ends, so no detached continuation can
 * obtain a live scope or remembered profile.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Admission, Invocation, Opaque } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { ExecutionScope } from './scope.ts'

export type ProfileMint = Readonly<{ argv: readonly string[]; capped: boolean }>

export type OperationFrame = {
  readonly handle: Opaque
  active: boolean
  readonly invocation: Invocation
  readonly admission: Admission
  readonly scope: ExecutionScope
  readonly startedAtMonoMs: number
  readonly deadlineMonoMs: number
  readonly profiles: ProfileMint[]
  denyPrefix: readonly string[] | undefined
  readonly resumed: boolean
}

const storage = new AsyncLocalStorage<OperationFrame>()
const frames = new Map<string, OperationFrame>()
const MAX_PROFILES = 128

export function createFrame(input: {
  handle: Opaque
  invocation: Invocation
  admission: Admission
  scope: ExecutionScope
  startedAtMonoMs: number
  deadlineMonoMs: number
}): OperationFrame {
  const frame: OperationFrame = {
    handle: input.handle,
    active: true,
    invocation: input.invocation,
    admission: input.admission,
    scope: input.scope,
    startedAtMonoMs: input.startedAtMonoMs,
    deadlineMonoMs: input.deadlineMonoMs,
    profiles: [],
    denyPrefix: undefined,
    resumed: false,
  }
  frames.set(input.handle, frame)
  return frame
}

export function expireFrame(frame: OperationFrame): void {
  frame.active = false
  frames.delete(frame.handle)
}

export function activeFrameFor(handle: Opaque): OperationFrame | undefined {
  const frame = frames.get(handle)
  return frame?.active === true ? frame : undefined
}

export function currentFrame(): OperationFrame | undefined {
  const frame = storage.getStore()
  return frame?.active === true ? frame : undefined
}

export function enclosingFrame(): OperationFrame | undefined {
  return storage.getStore()
}

export function runInFrame<T>(frame: OperationFrame, body: () => T): T {
  return storage.run(frame, body)
}

export function rememberProfile(argv: readonly string[], capped: boolean): void {
  const frame = currentFrame()
  if (frame === undefined) return
  if (frame.profiles.length >= MAX_PROFILES) throw new Error('too many confined profiles in one operation')
  frame.profiles.push({ argv: [...argv], capped })
}

export function setDenyPrefix(prefix: readonly string[] | undefined): void {
  const frame = currentFrame()
  if (frame === undefined) return
  frame.denyPrefix = prefix
}

export function framePermitsProfile(argv: readonly string[]): boolean {
  const frame = currentFrame()
  if (frame === undefined || !frame.active) return false
  if (frame.denyPrefix !== undefined && frame.denyPrefix.length > 0) {
    if (frame.denyPrefix.length <= argv.length && frame.denyPrefix.every((segment, index) => argv[index] === segment)) return true
  }
  return frame.profiles.some(profile =>
    profile.argv.length <= argv.length && profile.argv.every((segment, index) => argv[index] === segment))
}

export function hasActiveFrame(): boolean {
  return currentFrame() !== undefined
}

export function frameCount(): number {
  return frames.size
}
