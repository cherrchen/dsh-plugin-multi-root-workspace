/**
 * Private supervised local Files read for the installed composition only.
 * One AsyncLocalStorage slot narrows this exact composition's Files gate to
 * the certified dispatch for the lifetime of a single read; it is not a
 * public gate and no other callback can reach the service through it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import {
  fail,
  type Budget,
  type ExecutionRow,
  type Hash,
  type Id,
  type Invocation,
  type OriginRef,
  type Relative,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { CapabilityId } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  normalizeRootRef,
  parseFileRelativeComponents,
  type LocalByteContent,
  type LocalListing,
  type LocalSearchResult,
  type LocalStat,
  type LocalTextContent,
} from '@dsh-plugin-multi-root-workspace/features/files'
import { dispatchCallId, inFileDispatch } from './managed-call-ids.ts'
import { inOpsProjection } from './managed-ops.ts'
import type { InstalledDispatch } from './managed-dispatch.ts'
import type { ManagedHost } from '../bootstrap.ts'
import type { FeatureComposition } from './feature-composition.ts'
import type {
  FeatureAdmissionRequest,
  FeatureGate,
  FeatureGateContext,
  FeatureRegisteredRoot,
  FeatureScope,
} from './feature-gate.ts'

type Root = 'primary' | Readonly<{ kind: 'additional'; rootId: string }>
type Endpoint<T> = (
  origin: OriginRef,
  root: Root,
  components: readonly string[],
  budget: Budget,
) => Promise<Result<T>>

export type SupervisedFiles = Readonly<{
  read: Endpoint<LocalTextContent>
  list: Endpoint<LocalListing>
  stat: Endpoint<LocalStat>
  readBytes: (
    origin: OriginRef,
    root: Root,
    components: readonly string[],
    budget: Budget,
    offset: number,
    length: number,
  ) => Promise<Result<LocalByteContent>>
  search: (
    origin: OriginRef,
    root: Root,
    components: readonly string[],
    budget: Budget,
    query: string,
  ) => Promise<Result<LocalSearchResult>>
}>

type Slot = { gate: FeatureGate; origin: OriginRef; run: FeatureGate['run'] }
const reads = new AsyncLocalStorage<Slot>()

const stale = () => fail<never>('stale-authorization', 'the supervised files dispatch is stale')

/** Wrap the real gate only for this composition's installed Files feature. */
export function filesOnlyGate(gate: FeatureGate): FeatureGate {
  return {
    probe: origin => gate.probe(origin),
    run(request, budget, body) {
      const slot = reads.getStore()
      if (!slot || slot.gate !== gate) return gate.run(request, budget, body)
      if (request.origin !== slot.origin) return Promise.resolve(stale())
      return reads.exit(() => slot.run(request, budget, body))
    },
  }
}

export type ManagedFileSource = Readonly<{
  namespace: Hash
  policy: Hash
  limits: Hash
  current(): boolean
}>

export type ManagedFileObservation = Readonly<{
  current(): Result<true>
  readonly rows: readonly ExecutionRow[]
  effectiveCwd: string
}>

/** One supervised local operation = one slot, at most two dispatch turns. The
 * original OriginRef and the real composition methods are captured before
 * the first await; a missing installed `files` requirement merely refuses
 * the operation, it never removes the attachment. */
export function managedFiles(
  host: ManagedHost,
  composition: FeatureComposition,
  dispatch: InstalledDispatch,
  serving: () => boolean,
  resolve: (ref: OriginRef) => Result<ManagedFileSource>,
  observe: (frame: OperationView, budget: Budget) => Result<ManagedFileObservation>,
): SupervisedFiles {
  const files = composition.files
  const gate = composition.gate
  const binding = host.binding
  const resolver = host.capabilityResolver
  const filesNeed = dispatch.requirements.find(row => row.operation === 'files')
  const searchNeed = dispatch.requirements.find(row => row.operation === 'search')

  const bind = <T, I>(
    action: 'read' | 'readBytes' | 'list' | 'stat' | 'search',
    method: (input: I, budget: Budget) => Promise<Result<T>>,
  ) => async (
    origin: OriginRef,
    root: Root,
    components: readonly string[],
    parent: Budget,
    range?: Readonly<{ offset: number; length: number }>,
    query?: string,
  ): Promise<Result<T>> => {
    if (!origin || reads.getStore() !== undefined || activeOperationFrame() !== undefined ||
      inFileDispatch() || inOpsProjection()) {
      return stale()
    }
    if (!serving()) return stale()
    if (parent.signal.aborted) return fail('cancelled', 'the file read was cancelled')
    if (!Number.isFinite(parent.deadlineMonoMs) || !(performance.now() < parent.deadlineMonoMs)) {
      return fail('timeout', 'the file read deadline elapsed')
    }
    const parentSignal = parent.signal
    const parentDeadline = parent.deadlineMonoMs
    const need = action === 'search' ? searchNeed : filesNeed
    if (!need || !need.all.includes('files.local' as CapabilityId)) {
      return fail('capability-condition-unavailable', 'the installed Host has no local files requirement')
    }
    if ((action === 'readBytes') !== (range !== undefined) ||
      (action === 'search') !== (query !== undefined)) return stale()
    if (action === 'search' && (typeof query !== 'string' || query.trim().length === 0)) {
      return fail('invalid-ref', 'the search query is invalid')
    }
    const needle = action === 'search' ? query!.trim() : undefined
    if (range !== undefined &&
      (!Number.isSafeInteger(range.offset) || !Number.isSafeInteger(range.length) ||
        range.offset < 0 || range.length < 0 || !Number.isSafeInteger(range.offset + range.length))) {
      return fail('invalid-ref', 'the byte range is invalid')
    }
    const span = range === undefined ? undefined : { offset: range.offset, length: range.length }
    const selected = normalizeRootRef(root)
    if (!selected.ok) return selected
    if (selected.value !== 'primary' && selected.value.kind === 'remote') {
      return fail('invalid-ref', 'a remote root is not a local file operation')
    }
    if (!Array.isArray(components) ||
      ((action === 'read' || action === 'readBytes') && components.length === 0)) {
      return fail('invalid-ref', 'the file components must be a nonempty array')
    }
    const parsed = parseFileRelativeComponents(components)
    if (!parsed.ok) return parsed
    if (process.platform === 'win32' && parsed.value.some(part => part.includes(':'))) {
      return fail('invalid-ref', 'relative paths must not contain a drive separator')
    }
    const parts = [...parsed.value]
    const resolved = resolve(origin)
    if (!resolved.ok) return resolved
    const source = resolved.value

    const member = selected.value === 'primary' ? undefined : selected.value.rootId as Id
    const targets: Relative[] = member === undefined ? [] : [{ member, components: parts }]
    const expected = {
      origin,
      operation: `files.local.${action}`,
      kind: action === 'readBytes' ? 'read' : action,
      ...(targets.length ? { targets } : {}),
    }
    const args = sha256Hex(canonicalJson({
      operation: expected.operation,
      root: selected.value,
      components: parts,
      ...span,
      ...(needle === undefined ? {} : { query: needle }),
    }))

    let turns = 0
    let open = true
    let busy = false
    let firstBudget: Budget | undefined
    let firstRequest: FeatureAdmissionRequest | undefined
    let firstIncarnation: Id | undefined
    const current = (): boolean => open && source.current() && serving() && !composition.disposed &&
      composition.files === files && files[action] === method && composition.gate === gate &&
      host.binding === binding && host.capabilityResolver === resolver &&
      parent.signal === parentSignal && parent.deadlineMonoMs === parentDeadline &&
      !parentSignal.aborted && performance.now() < parentDeadline &&
      host.precheck({ need }).ok

    const run: FeatureGate['run'] = async <U>(
      request: FeatureAdmissionRequest,
      budget: Budget,
      body: (context: FeatureGateContext) => Promise<Result<U>>,
    ): Promise<Result<U>> => {
      if (busy || !current() || request.origin !== origin || !isDeepStrictEqual(request, expected)) return stale()
      if (firstRequest === undefined) firstRequest = request
      if (request !== firstRequest) return stale()
      if (firstBudget === undefined) firstBudget = budget
      if (budget !== firstBudget || budget.deadlineMonoMs !== parentDeadline ||
        budget.signal.aborted || parentSignal.aborted || turns >= 2) return stale()
      turns += 1
      busy = true
      try {
        const call = dispatchCallId(host, expected.operation as Id)
        if (!call.ok) return call
        const invocation: Invocation = {
          call: call.value,
          origin,
          tool: need.operation,
          kind: action === 'search' ? 'read' : expected.kind,
          env: { kind: 'local', namespace: source.namespace },
          policy: source.policy,
          limits: source.limits,
          args,
          targets,
        }
        return await dispatch.run<U>(invocation, budget, async handle => {
          const frame = host.enforcement.operation(handle)
          if (!frame || activeOperationFrame()?.handle !== frame.handle || frame.invocation !== invocation ||
            frame.admission.call !== invocation.call ||
            !isDeepStrictEqual(
              frame.admission.rights,
              targets.map(target => ({ target, access: 'read' as const })),
            )) return stale()
          const observed = observe(frame, budget)
          if (!observed.ok) return observed
          if (!current() || activeOperationFrame()?.handle !== frame.handle) return stale()
          const granted = new Set(frame.admission.rights.map(right => right.target.member))
          const execution = frame.scope
          if (execution.writableRoots.length !== 0 || execution.activeTool !== invocation.tool ||
            execution.roots.length !== granted.size ||
            execution.roots.some(row => !granted.has(row.id))) return stale()
          for (const row of execution.roots) {
            const observedRow = observed.value.rows.find(candidate => candidate.member === row.id)
            if (!observedRow || observedRow.state !== 'available' || observedRow.canonical !== row.path ||
              observedRow.incarnation !== row.incarnation) return stale()
          }
          const own = frame.admission.stamps.filter(stamp => stamp.hostRun === origin.hostRun)
          if (own.length !== 1) return stale()
          const stamp = own[0]!
          const before = observed.value.current()
          if (!before.ok) return before
          if (!current()) return stale()
          const incarnation = sha256Hex(canonicalJson({
            stamps: frame.admission.stamps,
            rows: observed.value.rows,
            policy: source.policy,
            limits: source.limits,
          })) as unknown as Id
          if (firstIncarnation === undefined) firstIncarnation = incarnation
          if (incarnation !== firstIncarnation) return stale()
          const registered: FeatureRegisteredRoot[] = []
          for (const row of observed.value.rows) {
            registered.push({
              id: row.member,
              path: row.canonical,
              state: granted.has(row.member) ? row.state : 'withheld',
              access: row.access,
              ...(row.reason === undefined ? {} : { reason: row.reason }),
              incarnation: row.incarnation,
            })
            if (row.boundary !== undefined) {
              registered.push({ id: row.member, path: row.boundary, state: 'withheld' })
            }
          }
          if (execution.protectedHome !== undefined) {
            registered.push({
              id: sha256Hex(canonicalJson(['protectedHome', execution.protectedHome])) as unknown as Id,
              path: execution.protectedHome,
              state: 'withheld',
            })
          }
          const scope: FeatureScope = {
            origin,
            session: origin.session,
            sessionEpoch: origin.epoch,
            hostRun: origin.hostRun,
            key: { ...execution.key },
            primaryRoot: execution.primaryRoot,
            effectiveCwd: observed.value.effectiveCwd,
            platform: execution.platform,
            mode: execution.mode,
            sessionMode: execution.sessionMode,
            authority: execution.authority,
            revision: stamp.rev,
            incarnation,
            roots: execution.roots.map(row => ({
              id: row.id,
              path: row.path,
              access: row.access,
              effective: row.effective,
              ...(row.incarnation === undefined ? {} : { incarnation: row.incarnation }),
            })),
            registered,
            writableRoots: [...execution.writableRoots],
            deniedRoots: [...execution.deniedRoots],
            activeTool: invocation.tool,
            ...(execution.protectedHome === undefined ? {} : { protectedHome: execution.protectedHome }),
            ...(execution.toolAccess === undefined ? {} : { toolAccess: execution.toolAccess }),
            ...(execution.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: execution.toolAccessInvalid }),
          }
          const result = await body({ origin, admission: structuredClone(frame.admission), scope })
          if (!result.ok) return result
          const after = observed.value.current()
          if (!after.ok) return after
          return current() ? result : stale()
        }, { need })
      } finally {
        busy = false
      }
    }

    try {
      const input = {
        origin, root: selected.value, components: parts, ...span,
        ...(needle === undefined ? {} : { query: needle }),
      }
      const budget = Object.freeze({ signal: parentSignal, deadlineMonoMs: parentDeadline })
      const result = await reads.run({ gate, origin, run }, () => method.call(files, input as I, budget))
      return result.ok && (turns !== 2 || !current()) ? stale() : result
    } finally {
      open = false
    }
  }

  const bytes = bind('readBytes', files.readBytes)
  const found = bind('search', files.search)
  return Object.freeze({
    read: bind('read', files.read),
    list: bind('list', files.list),
    stat: bind('stat', files.stat),
    readBytes: (origin, root, components, budget, offset, length) =>
      bytes(origin, root, components, budget, { offset, length }),
    search: (origin, root, components, budget, query) =>
      found(origin, root, components, budget, undefined, query),
  } satisfies SupervisedFiles)
}
