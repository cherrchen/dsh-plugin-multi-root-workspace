/** Functional service inputs only. The Host and all filesystem ports are synthetic. */
import { ok, type Budget, type OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { describe, expect, it, vi } from 'vitest'
import {
  createManagedFeatureGate, requireFeatureAdmission, type FeatureGateHost,
} from '../../packages/distribution/src/internal/feature-gate.ts'
import { createContextFeature, createLspRouter, createSkillsFeature, type ContextFsPort } from '../../packages/features/src/context.ts'
import { createFilesFeature, type LocalWatchFrame } from '../../packages/features/src/files.ts'
import type { FeatureAdmissionRequest, FeatureGate } from '../../packages/features/src/internal/contracts.ts'
import {
  createTestFeatureGate, denialCode, denied, featureBudget, featureOrigin, featureScope, must,
} from '../support/feature-fixtures.ts'

const origin = featureOrigin()
const header = { cwd: '/workspace/original' }
const member = { kind: 'additional', rootId: 'project' } as const
const root = '/repos/project'
const file = { origin, root: member, components: ['src', 'same.ts'] }

function scope(grant: string) {
  return featureScope({
    origin, platform: 'linux', primaryRoot: header.cwd, effectiveCwd: '/workspace/moved',
    // Hold the outer scope label fixed to isolate the member identity check.
    incarnation: 'session-scope',
    roots: [{
      id: member.rootId, path: root, incarnation: grant, aliasId: 'project', skillsEnabled: true,
      access: 'read-only', effective: 'read-only',
    }],
  })
}

// Pause before admission so the old callback has already returned. The
// wrapper deliberately has no scope hint or test gate state for Files to read.
function observe(inner: FeatureGate, pauseAt = -1) {
  const probes: OriginRef[] = []
  const runs: { request: FeatureAdmissionRequest; budget: Budget; done: Promise<string> }[] = []
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let active: string | undefined
  const gate: FeatureGate = {
    async probe(ref) {
      probes.push(ref)
      return await inner.probe(ref)
    },
    async run(request, budget, body) {
      const done = Promise.withResolvers<string>()
      const turn = runs.push({ request, budget, done: done.promise })
      if (turn === pauseAt) {
        entered.resolve()
        await release.promise
      }
      const result = await inner.run(request, budget, async context => {
        active = request.operation
        try {
          return await body(context)
        } finally {
          active = undefined
        }
      })
      done.resolve(denialCode(result))
      return result
    },
  }
  async function waiting(result: Promise<unknown>) {
    const first = await Promise.race([entered.promise.then(() => 'waiting'), result.then(() => 'returned')])
    expect(first).toBe('waiting')
    expect(active).toBeUndefined()
  }
  return { gate, probes, runs, active: () => active, waiting, release: release.resolve }
}

describe('ACC-CTX-015 and ACC-FILES-001 per-call service scope', () => {
  it('keeps a session-only probe and a writable display hint outside managed service admission', async () => {
    const unexpected = vi.fn(async () => denied('unexpected'))
    const host = {
      binding: { hostRun: origin.hostRun }, precheck: () => ok({ effective: 'native' }), runManaged: unexpected,
    } as unknown as FeatureGateHost
    requireFeatureAdmission(host)
    const managed = createManagedFeatureGate({
      host, rootsView: unexpected,
      sessions: () => [{ id: origin.session, epoch: origin.epoch, header, live: true }],
    })
    const direct = observe(managed)
    const local = { canonicalize: unexpected, read: unexpected }
    const files = createFilesFeature({ gate: direct.gate, local })
    const display = featureScope({ origin, primaryRoot: header.cwd, roots: [{ id: member.rootId, path: root }] })
    // A separate fake discovery port can supply a live origin. Its display
    // projection cannot become the execution scope of a managed run.
    const hint = observe({ run: managed.run, probe: async () => ok(display) })
    const hinted = createFilesFeature({ gate: hint.gate, local })
    const request = { sessionId: origin.session, root: member, components: file.components }
    try {
      expect(denialCode(await files.read(request))).toBe('session-stale')
      expect(direct.probes).toEqual([{ session: origin.session, epoch: '', hostRun: '' }])
      expect(direct.runs).toEqual([])
      expect(display.writableRoots).toEqual([root])
      expect(denialCode(await hinted.read(request))).toBe('capability-condition-unavailable')
      expect(hint.probes).toEqual(direct.probes)
      expect(hint.runs).toHaveLength(1)
      expect(hint.runs[0]?.request.origin).toBe(origin)
      expect(denialCode(await files.read(file))).toBe('capability-condition-unavailable')
      expect(direct.probes).toHaveLength(1)
      expect(unexpected).not.toHaveBeenCalled()
    } finally {
      await files.dispose()
      await hinted.dispose()
    }
  })

  it('rejects a late member read and keeps the primary path anchored at the original cwd', async () => {
    const live = createTestFeatureGate(scope('grant-a'))
    const t = observe(live, 2)
    const budget = featureBudget()
    const reads: string[] = []
    const files = createFilesFeature({
      gate: t.gate,
      local: {
        async canonicalize(path) { return path },
        async read(input) {
          reads.push(input.path)
          return { text: 'result-' + reads.length }
        },
      },
    })
    try {
      const pending = files.read(file, budget)
      await t.waiting(pending)
      live.setScope(scope('grant-b'))
      t.release()
      const stale = await pending
      expect(denialCode(stale)).toBe('root-unavailable')
      expect(stale).not.toHaveProperty('value')
      expect(must(await files.read(file, budget)).text).toBe('result-2')
      expect(must(await files.read({ ...file, root: 'primary' }, budget)).text).toBe('result-3')
      expect(reads).toEqual([root + '/src/same.ts', root + '/src/same.ts', header.cwd + '/src/same.ts'])
      expect(t.probes).toEqual([])
      expect(t.runs).toHaveLength(6)
      for (const [index, call] of t.runs.entries()) {
        expect(call.request.origin).toBe(origin)
        expect(call.request).toMatchObject({ operation: 'files.local.read', kind: 'read' })
        expect(call.budget.deadlineMonoMs).toBe(budget.deadlineMonoMs)
        if (index < 4) expect(call.request.targets).toEqual([{ member: member.rootId, components: file.components }])
        else expect(call.request.targets).toBeUndefined()
      }
    } finally {
      t.release()
      await files.dispose()
    }
  })

  it('revalidates each watch frame and drops one queued under the previous member grant', async () => {
    const live = createTestFeatureGate(scope('grant-a'))
    const t = observe(live, 4)
    const seen: string[] = []
    const disposed = vi.fn()
    let notify: (frame: LocalWatchFrame) => void = () => { throw new Error('watch did not start') }
    const files = createFilesFeature({
      gate: t.gate,
      local: {
        async canonicalize(path) { return path },
        async watch(_input, listener) {
          notify = listener
          return { dispose: disposed }
        },
      },
    })
    try {
      const handle = must(await files.watch({ origin, root: member, components: ['src'] }, frame => {
        seen.push(frame.kind)
      }, featureBudget()))
      notify({ kind: 'first' })
      expect(await t.runs[2]?.done).toBe('ok')
      notify({ kind: 'second' })
      await t.waiting(t.runs[3]!.done)
      live.setScope(scope('grant-b'))
      t.release()
      expect(await t.runs[3]?.done).toBe('root-unavailable')
      await handle.dispose()
      notify({ kind: 'disposed' })
      expect(seen).toEqual(['first'])
      expect(disposed).toHaveBeenCalledTimes(1)
      expect(t.runs.map(r => r.request.operation)).toEqual([
        'files.local.watch', 'files.local.watch', 'files.local.watch.frame', 'files.local.watch.frame',
      ])
      expect(t.runs.every(r => r.request.origin === origin && r.request.kind === 'list')).toBe(true)
    } finally {
      t.release()
      await files.dispose()
    }
  })

  it('replans a first pre-step when only the member grant changes at delivery', async () => {
    const live = createTestFeatureGate(scope('grant-a'))
    const t = observe(live, 2)
    const budget = featureBudget()
    const source = root + '/AGENTS.md'
    const reads: (string | undefined)[] = []
    const fs: ContextFsPort = {
      async canonicalize(path) { return path === root || path === source ? ok(path) : denied('not-found') },
      async stat(path) {
        if (path === root) return ok({ kind: 'directory' as const })
        return path === source ? ok({ kind: 'file' as const, size: 7 }) : denied('not-found')
      },
      async readText() {
        reads.push(t.active())
        return ok(reads.length === 1 ? 'old doc' : 'new doc')
      },
      async readDir() { return ok([]) },
    }
    const context = createContextFeature({ gate: t.gate, fs })
    try {
      const pending = context.prepareStep({ origin, budget })
      await t.waiting(pending)
      live.setScope(scope('grant-b'))
      t.release()
      const step = must(await pending)
      expect(step.messages).toMatchObject([{ kind: 'instruction', content: expect.stringContaining('new doc') }])
      expect(JSON.stringify(step)).not.toContain('old doc')
      expect(step.knownRoots).toMatchObject([{ rootId: member.rootId, rootIncarnation: 'grant-b' }])
      expect(step.revocations).toEqual([])
      expect(step.withdrawals).toEqual([])
      const prepare = 'context.instructions.prepare'
      const deliver = 'context.instructions.deliver'
      expect(reads).toEqual([prepare, prepare])
      expect(t.runs.map(r => r.request.operation)).toEqual([prepare, deliver, prepare, deliver])
      for (const call of t.runs) {
        expect(call.request.origin).toBe(origin)
        expect(call.request.kind).toBe('read')
        expect(call.budget).toBe(budget)
      }
      expect(t.probes).toEqual([])
    } finally {
      t.release()
      context.dispose()
    }
  })

  it('binds a relative LSP path to the admitted cwd while retaining the session origin', async () => {
    const initial = scope('grant-a')
    const live = createTestFeatureGate({ ...initial, effectiveCwd: root + '/src' })
    const t = observe(live, 2)
    const budget = featureBudget()
    const calls: (string | undefined)[] = []
    const lsp = createLspRouter({
      gate: t.gate, canonicalizePath: async path => ok(path),
      query: async () => {
        calls.push(t.active())
        return ok('hover-' + calls.length)
      },
    })
    const query = () => lsp.query({ origin, budget, filePath: 'same.ts', operation: 'hover' })
    try {
      const pending = query()
      await t.waiting(pending)
      live.setScope({ ...scope('grant-b'), effectiveCwd: root + '/src' })
      t.release()
      const stale = await pending
      expect(denialCode(stale)).toBe('lsp-stale-result')
      expect(stale).not.toHaveProperty('value')
      expect(lsp.bindings()).toEqual([])
      expect(must(await query())).toMatchObject({
        result: 'hover-2', route: {
          sessionOrigin: header.cwd, workspaceRoot: root, relativePath: 'src/same.ts', rootIncarnation: 'grant-b',
        },
      })
      expect(calls).toEqual(['lsp.query', 'lsp.query'])
      expect(t.runs.map(r => r.request.operation)).toEqual([
        'lsp.query', 'lsp.query.deliver', 'lsp.query', 'lsp.query.deliver',
      ])
      expect(t.runs.every(r => r.request.origin === origin && r.request.kind === 'read')).toBe(true)
    } finally {
      t.release()
      lsp.dispose()
    }
  })

  it.each(['observe', 'require-frame', 'revoke', 'cancel', 'cancel-after-read'] as const)('reads the invoked skill body within a live service frame (%s)', async mode => {
    const live = createTestFeatureGate(scope('grant-a'))
    const t = observe(live)
    const controller = new AbortController()
    const directory = root + '/.dsh/skills'
    const source = directory + '/review/SKILL.md'
    const headerText = '---\nname: review\ndescription: review changes\n---\n'
    const metadata: (string | undefined)[] = []
    const bodyFrames: (string | undefined)[] = []
    const fs: ContextFsPort = {
      async canonicalize(path) {
        if (mode === 'cancel' && path === source && metadata.length > 0) controller.abort()
        return [root, directory, source].includes(path) ? ok(path) : denied('not-found')
      },
      async stat(path) {
        if (path === root || path === directory) return ok({ kind: 'directory' as const })
        return path === source ? ok({ kind: 'file' as const }) : denied('not-found')
      },
      async readDir(path) {
        return path === directory ? ok([{ name: 'review', kind: 'directory' as const }]) : ok([])
      },
      async readHead() {
        metadata.push(t.active())
        return ok(headerText)
      },
      async readText() {
        bodyFrames.push(t.active())
        if (mode === 'revoke') live.setScope(scope('grant-b'))
        if (mode === 'cancel-after-read') {
          controller.abort()
          return ok('invalid')
        }
        if (mode === 'require-frame' && !t.active()) return denied('admission-required')
        return ok(headerText + 'synthetic body')
      },
    }
    const skills = createSkillsFeature({ gate: t.gate, fs })
    try {
      const result = await skills.getInvocation({
        origin, name: '/project:review', budget: featureBudget(), signal: controller.signal,
      })
      expect(metadata).toEqual(['skills.getInvocation'])
      if (mode === 'cancel') {
        expect(denialCode(result)).toBe('cancelled')
        expect(bodyFrames).toEqual([])
        return
      }
      if (mode === 'cancel-after-read') {
        expect(denialCode(result)).toBe('cancelled')
        expect(bodyFrames).toEqual(['skills.getInvocation'])
        return
      }
      if (mode === 'revoke') {
        expect(denialCode(result)).toBe('unknown-skill')
        expect(result).not.toHaveProperty('value')
        expect(bodyFrames).toEqual(['skills.getInvocation'])
        return
      }
      expect(bodyFrames).toEqual(['skills.getInvocation'])
      expect(result).toMatchObject({ ok: true, value: { rootIncarnation: 'grant-a' } })
      expect(t.runs.at(-1)?.request.operation).toBe('skills.getInvocation.deliver')
    } finally {
      skills.dispose()
    }
  })
})
