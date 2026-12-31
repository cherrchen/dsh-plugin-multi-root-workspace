/**
 * Private supervised local Files and Skills reads for the installed
 * composition only. One AsyncLocalStorage slot narrows this exact
 * composition's Files or Skills gate to the certified dispatch for the
 * lifetime of a single read; it is not a public gate and no other callback
 * can reach either service through it.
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
  type ManagementView,
  type OriginRef,
  type Relative,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { pathRelation, type CapabilityId } from '@dsh-plugin-multi-root-workspace/domain'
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
import { parseSkillInvocation, type SkillInvocation, type SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import { dispatchCallId, inFileDispatch } from './managed-call-ids.ts'
import type { BindRemoteReads, SupervisedRemoteFiles } from './managed-remote-files.ts'
import { managedSkills, type SkillReview } from './managed-skills-batch.ts'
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

const remoteBindings = new WeakMap<FeatureComposition, BindRemoteReads>()

// The composition can deposit its private binding once. Only this module
// can retrieve it when the installed Host attaches its Files service.
export function registerRemoteReads(composition: FeatureComposition, bind: BindRemoteReads): void {
  if (!remoteBindings.has(composition)) remoteBindings.set(composition, bind)
}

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

export type SupervisedSkills = Readonly<{
  listCatalog(origin: OriginRef, budget: Budget): Promise<Result<SkillsCatalog>>
  getInvocation(origin: OriginRef, budget: Budget, name: string, audience?: 'user' | 'model'): Promise<Result<SkillInvocation>>
  consumeBatch(origin: OriginRef, budget: Budget, receipts: readonly SkillInvocation[], publish: (claim: () => boolean) => boolean): Promise<Result<void>>
}>

type Slot = { gate: FeatureGate; origin: OriginRef; run: FeatureGate['run']; service: 'files' | 'skills' }
const reads = new AsyncLocalStorage<Slot>()

const stale = () => fail<never>('stale-authorization', 'the supervised files dispatch is stale')

/** Wrap the real gate only for this composition's installed Files or Skills read. */
export function supervisedReadGate(gate: FeatureGate, service: 'files' | 'skills' = 'files'): FeatureGate {
  return {
    probe: origin => gate.probe(origin),
    run(request, budget, body) {
      const slot = reads.getStore()
      if (!slot || slot.gate !== gate) return gate.run(request, budget, body)
      if (slot.service !== service) return Promise.resolve(stale())
      if (request.origin !== slot.origin) return Promise.resolve(stale())
      return reads.exit(() => slot.run(request, budget, body))
    },
  }
}

export type ManagedFileSource = Readonly<{
  /** Private installed source only. Never accepted on an operation input. */
  workspaceBinding?: string
  directoryTurn?(phase: 'before' | 'read' | 'deliver', primary: string, member: string | undefined,
    path: string, incarnation: string | undefined, components: readonly string[], stamp: ManagementView['version'], withheld: readonly string[]): Promise<boolean>
  observeRemote?(): Readonly<{ primary: string; signal: AbortSignal; current(): boolean }> | undefined
  namespace: Hash
  policy: Hash
  limits: Hash
  current(): boolean
  management(budget: Budget): Promise<Result<ManagementView>>
}>

export type ManagedFileObservation = Readonly<{
  current(): Result<true>
  readonly rows: readonly ExecutionRow[]
  effectiveCwd: string
  review(expected?: ManagementView): Promise<Result<true>>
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
  remoteEpoch?: () => AbortSignal | undefined,
): SupervisedFiles & Readonly<{ mountFiles: boolean; skills: SupervisedSkills; remote?: SupervisedRemoteFiles }> {
  const files = composition.files
  const skillsFeature = composition.skills
  const skillsList = skillsFeature.listCatalog
  const skillsGet = skillsFeature.getInvocation
  const gate = composition.gate
  const binding = host.binding
  const resolver = host.capabilityResolver
  const filesNeed = dispatch.requirements.find(row => row.operation === 'files')
  const searchNeed = dispatch.requirements.find(row => row.operation === 'search')
  const skillsNeed = dispatch.requirements.find(row => row.operation === 'skills')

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
    const expected: FeatureAdmissionRequest & { kind: string } = {
      origin,
      operation: `files.local.${action}`,
      kind: action === 'readBytes' ? 'read' : action,
      ...(targets.length ? { targets } : {}),
    }
    const args = sha256Hex(canonicalJson({
      operation: expected.operation,
      root: selected.value,
      components: parts,
      ...(source.workspaceBinding ? { workspaceBinding: source.workspaceBinding } : {}),
      ...span,
      ...(needle === undefined ? {} : { query: needle }),
    }))
    const input = {
      origin, root: selected.value, components: parts, ...span,
      ...(needle === undefined ? {} : { query: needle }),
    }
    return deliver(origin, parent, source, need, targets, expected, args,
      () => composition.files === files && files[action] === method,
      budget => method.call(files, input as I, budget), undefined, undefined, parts)
  }

  const skill = async <T>(
    origin: OriginRef,
    parent: Budget,
    operation: 'skills.listCatalog' | 'skills.getInvocation' | 'skills.consumeBatch',
    name: string | undefined,
    invoke: (budget: Budget) => Promise<Result<T>>,
    review?: SkillReview,
  ): Promise<Result<T>> => {
    if (!origin || reads.getStore() !== undefined || activeOperationFrame() !== undefined ||
      inFileDispatch() || inOpsProjection()) {
      return stale()
    }
    if (!serving()) return stale()
    if (parent.signal.aborted) return fail('cancelled', 'the skills request was cancelled')
    if (!Number.isFinite(parent.deadlineMonoMs) || !(performance.now() < parent.deadlineMonoMs)) {
      return fail('timeout', 'the skills request deadline elapsed')
    }
    const parentSignal = parent.signal
    const parentDeadline = parent.deadlineMonoMs
    const parsed = typeof name === 'string' ? parseSkillInvocation(name) : undefined
    if (operation === 'skills.getInvocation' && (parsed?.kind !== 'additional' || name !== name?.trim())) {
      return fail('invalid-ref', 'the skill invocation name is invalid')
    }
    const alias = parsed?.kind === 'additional' ? parsed.aliasId : undefined
    const resolved = resolve(origin)
    if (!resolved.ok) return resolved
    const source = resolved.value
    if (!skillsNeed || !skillsNeed.all.includes('skills.route' as CapabilityId)) {
      return fail('capability-condition-unavailable', 'the installed Host has no skills route requirement')
    }
    const enabled = composition.settings().values.skillsGlobal !== false
    if (review?.consume && !enabled) return stale()
    const ready = host.precheck({ need: skillsNeed })
    if (!ready.ok) return ready
    const snapshot = await source.management(Object.freeze({ signal: parentSignal, deadlineMonoMs: parentDeadline }))
    if (!snapshot.ok) return snapshot
    const view = structuredClone(snapshot.value)
    if (!serving() || composition.disposed || !source.current() ||
      parent.signal !== parentSignal || parent.deadlineMonoMs !== parentDeadline ||
      parentSignal.aborted || performance.now() >= parentDeadline ||
      (composition.settings().values.skillsGlobal !== false) !== enabled ||
      host.binding !== binding || host.capabilityResolver !== resolver ||
      composition.skills !== skillsFeature || skillsFeature.listCatalog !== skillsList ||
      skillsFeature.getInvocation !== skillsGet) {
      return stale()
    }
    const targets: Relative[] = (enabled ? view.rows : [])
      .filter(row => row.member.state === 'available' && row.skillsEnabled === true &&
        typeof row.aliasId === 'string' &&
        view.rows.every(other => other === row || other.aliasId !== row.aliasId) &&
        (alias === undefined || row.aliasId === alias))
      .map(row => ({ member: row.member.id, components: [] as string[] }))
    const expected: FeatureAdmissionRequest & { kind: string } = { origin, operation, kind: 'read' }
    const args = sha256Hex(canonicalJson({
      operation,
      targets,
      version: view.version,
      ...(name === undefined ? {} : { name }),
    }))
    return deliver(origin, parent, source, skillsNeed, targets, expected, args,
      () => composition.skills === skillsFeature && skillsFeature.listCatalog === skillsList &&
        skillsFeature.getInvocation === skillsGet &&
        (composition.settings().values.skillsGlobal !== false) === enabled,
      invoke, view, review)
  }

  async function deliver<T>(
    origin: OriginRef,
    parent: Budget,
    source: ManagedFileSource,
    need: InstalledDispatch['requirements'][number],
    targets: Relative[],
    expected: FeatureAdmissionRequest & { kind: string },
    args: Hash,
    methodCurrent: () => boolean,
    invoke: (budget: Budget) => Promise<Result<T>>,
    view?: ManagementView,
    review?: SkillReview,
    parts?: readonly string[],
  ): Promise<Result<T>> {
    const parentSignal = parent.signal
    const parentDeadline = parent.deadlineMonoMs
    const deliverRequest = view === undefined ? undefined
      : { ...expected, operation: `${expected.operation}.deliver` }

    let turns = 0
    let open = true
    let busy = false
    let firstBudget: Budget | undefined
    let firstRequest: FeatureAdmissionRequest | undefined
    let firstIncarnation: Id | undefined
    const current = (): boolean => open && source.current() && serving() && !composition.disposed &&
      methodCurrent() && composition.gate === gate &&
      host.binding === binding && host.capabilityResolver === resolver &&
      parent.signal === parentSignal && parent.deadlineMonoMs === parentDeadline &&
      !parentSignal.aborted && performance.now() < parentDeadline &&
      dispatch.checkNeed(need)

    const run: FeatureGate['run'] = async <U>(
      request: FeatureAdmissionRequest,
      budget: Budget,
      body: (context: FeatureGateContext) => Promise<Result<U>>,
    ): Promise<Result<U>> => {
      if (busy || !current() || request.origin !== origin) return stale()
      if (view === undefined) {
        if (!isDeepStrictEqual(request, expected)) return stale()
        if (firstRequest === undefined) firstRequest = request
        if (request !== firstRequest) return stale()
      } else {
        const wanted = turns === 0 ? expected : deliverRequest
        if (!isDeepStrictEqual(request, wanted)) return stale()
        if (firstRequest === undefined) firstRequest = request
      }
      if (firstBudget === undefined) firstBudget = budget
      if (budget !== firstBudget || budget.deadlineMonoMs !== parentDeadline ||
        budget.signal.aborted || parentSignal.aborted || turns >= 2) return stale()
      turns += 1
      busy = true
      try {
        const call = dispatchCallId(host, request.operation as Id)
        if (!call.ok) return call
        const invocation: Invocation = {
          call: call.value,
          origin,
          tool: need.operation,
          kind: expected.kind === 'search' ? 'read' : expected.kind,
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
          if (view !== undefined) {
            if (!isDeepStrictEqual(view.version, stamp) || !isDeepStrictEqual(view.key, execution.key) ||
              view.rows.length !== observed.value.rows.length || stamp.incarnations.length !== view.rows.length ||
              view.rows.some((row, index) => {
                const original = observed.value.rows[index]
                return !original || row.member.id !== original.member || row.path !== original.canonical ||
                  row.incarnation !== original.incarnation || row.member.state !== original.state ||
                  row.member.access !== original.access || stamp.incarnations[index] !== row.incarnation
              })) return stale()
          }
          const before = observed.value.current()
          if (!before.ok) return before
          if (!current()) return stale()
          const incarnation = sha256Hex(canonicalJson({
            stamps: frame.admission.stamps,
            rows: observed.value.rows,
            policy: source.policy,
            limits: source.limits,
            ...(view === undefined ? {} : { view }),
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
          if (view !== undefined) {
            for (const row of execution.roots) {
              if (execution.protectedHome !== undefined &&
                pathRelation(row.path, execution.protectedHome, execution.platform) !== 'disjoint') return stale()
              for (const candidate of observed.value.rows) {
                if (candidate.boundary !== undefined &&
                  pathRelation(row.path, candidate.boundary, execution.platform) !== 'disjoint') return stale()
              }
            }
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
            roots: execution.roots.map(row => {
              const managed = view?.rows.find(candidate => candidate.member.id === row.id)
              return {
                id: row.id,
                path: row.path,
                access: row.access,
                effective: row.effective,
                ...(row.incarnation === undefined ? {} : { incarnation: row.incarnation }),
                ...(managed?.aliasId === undefined ? {} : { aliasId: managed.aliasId }),
                ...(view === undefined || managed === undefined ? {} : { skillsEnabled: managed.skillsEnabled }),
              }
            }),
            registered,
            writableRoots: [...execution.writableRoots],
            deniedRoots: [...execution.deniedRoots],
            activeTool: invocation.tool,
            ...(execution.protectedHome === undefined ? {} : { protectedHome: execution.protectedHome }),
            ...(execution.toolAccess === undefined ? {} : { toolAccess: execution.toolAccess }),
            ...(execution.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: execution.toolAccessInvalid }),
          }
          if (view !== undefined) {
            const reviewed = await observed.value.review(view)
            if (!reviewed.ok || !current() || !observed.value.current().ok ||
              activeOperationFrame()?.handle !== frame.handle) return stale()
          }
          if (review?.consume) {
            return review.consume(scope, () => current() && observed.value.current().ok &&
              activeOperationFrame()?.handle === frame.handle && host.enforcement.operation(handle)?.admission === frame.admission) as Result<U>
          }
          const context = { origin, admission: structuredClone(frame.admission), scope,
            ...(review ? { managedSkillReview: review } : {}) }
          const observer = Object.hasOwn(source, 'directoryTurn') ? source.directoryTurn : undefined
          const verify = async (phase: 'before' | 'read' | 'deliver') => {
            if (!observer || !['files.local.list', 'files.local.stat', 'files.local.read', 'files.local.readBytes'].includes(request.operation) ||
              targets.length > 1 || !current() || !observed.value.current().ok) return false
            const target = targets[0]
            const row = execution.roots.find(item => item.id === target?.member)
            if (target && !row) return false
            return observer(phase, execution.primaryRoot, target?.member, row?.path ?? execution.primaryRoot,
              row?.incarnation, parts ?? [], structuredClone(stamp),
              registered.filter(item => item.state !== 'available').map(item => item.path))
          }
          if (observer && turns === 1 && expected.kind === 'read' && !await verify('before')) return stale()
          const result = await body(context)
          if (!result.ok) return result
          if (observer && !await verify(turns === 1 ? 'read' : 'deliver')) return stale()
          const after = observed.value.current()
          if (!after.ok) return after
          return current() ? result : stale()
        }, { need })
      } finally {
        busy = false
      }
    }

    try {
      const budget = Object.freeze({ signal: parentSignal, deadlineMonoMs: parentDeadline })
      if (review?.consume) {
        return await run<T>(expected, budget, async () => stale())
      }
      const slot: Slot = { gate, origin, run, service: view === undefined ? 'files' : 'skills' }
      const result = await reads.run(slot, () => invoke(budget))
      return result.ok && (turns !== 2 || !current()) ? stale() : result
    } finally {
      open = false
    }
  }

  const remote = remoteBindings.get(composition)?.(
    () => serving() && !composition.disposed && host.binding === binding && host.capabilityResolver === resolver &&
      reads.getStore() === undefined && activeOperationFrame() === undefined && !inFileDispatch() && !inOpsProjection(),
    origin => {
      const source = resolve(origin)
      return source.ok ? source.value.current : undefined
    },
    remoteEpoch && (origin => {
      const epoch = remoteEpoch()
      if (!epoch || epoch.aborted) return
      const source = resolve(origin)
      const remote = source.ok && source.value.observeRemote?.()
      if (!remote) return
      const { primary, signal } = remote
      return { primary, session: signal, owner: epoch,
        current: () => remote.current() && remoteEpoch() === epoch && !epoch.aborted }
    }),
  )
  const bytes = bind('readBytes', files.readBytes)
  const found = bind('search', files.search)
  const skills = managedSkills(
    (origin, budget) => skill(origin, budget, 'skills.listCatalog', undefined,
      b => skillsList.call(skillsFeature, { origin, budget: b })),
    (origin, budget, name, review) => skill(origin, budget, 'skills.getInvocation', name,
      b => skillsGet.call(skillsFeature, { origin, budget: b, name }), review),
    (origin, budget, review) => skill(origin, budget, 'skills.consumeBatch', undefined,
      async () => stale(), review),
  )
  return Object.freeze({
    // Absence is a composition decision, never a retry after failed admission.
    mountFiles: filesNeed !== undefined,
    read: bind('read', files.read),
    list: bind('list', files.list),
    stat: bind('stat', files.stat),
    readBytes: (origin, root, components, budget, offset, length) =>
      bytes(origin, root, components, budget, { offset, length }),
    search: (origin, root, components, budget, query) =>
      found(origin, root, components, budget, undefined, query),
    skills,
    ...(remote ? { remote } : {}),
  } satisfies SupervisedFiles & Readonly<{ mountFiles: boolean; skills: SupervisedSkills; remote?: SupervisedRemoteFiles }>)
}
