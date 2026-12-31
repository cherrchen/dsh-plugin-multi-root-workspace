import { describe, expect, it } from 'vitest'
import { createLspRouter } from '../packages/features/src/context.ts'
import { createTestFeatureGate, denialCode, denied, featureOrigin, featureScope, must } from './support/feature-fixtures.ts'

const source = { filePath: '/repos/shared/a.ts' }
const snapshot = (epoch: string) => featureScope({ platform: 'linux', origin: featureOrigin({ epoch }), incarnation: 'scope-' + epoch,
  roots: [{ id: 'extra', path: '/repos/shared', incarnation: 'grant-' + epoch }] })

describe('LSP session and delivery lifecycle', () => {
  it('separates a replacement Session and HostRun and evicts obsolete bindings on fresh admission', async () => {
    const first = snapshot('one')
    const second = snapshot('two')
    const gate = createTestFeatureGate(first)
    const router = createLspRouter({ gate })
    must(await router.route({ ...source, origin: first.origin }))
    expect(router.bindings({ origin: second.origin })).toEqual([])
    expect(router.bindings({ origin: featureOrigin({ epoch: 'one', hostRun: 'different' }) })).toEqual([])
    expect(router.bindings({ sessionId: 'wrong', origin: first.origin })).toEqual([])
    gate.setScope(second)
    must(await router.route({ ...source, origin: second.origin }))
    expect(router.bindings()).toMatchObject([{ rootIncarnation: 'grant-two' }])
    expect(denialCode(await router.route({ ...source, origin: first.origin }))).toBe('session-stale')
    expect(router.bindings({ origin: second.origin })).toHaveLength(1)
    router.dispose()
  })

  it('drops known mappings when admission is withdrawn before routing starts', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    const router = createLspRouter({ gate, origin: scope.origin })
    must(await router.route(source))
    gate.state.revoke = true
    expect(denialCode(await router.route(source))).toBe('admission-denied')
    expect(router.bindings()).toEqual([])
    router.dispose()
  })

  it('does not publish a route refused after its callback', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    const router = createLspRouter({ origin: scope.origin, gate: {
      probe: gate.probe,
      async run(input, budget, callback) {
        const candidate = await gate.run(input, budget, callback)
        expect(candidate.ok).toBe(true)
        return denied('authority-changed')
      },
    } })
    expect(denialCode(await router.route(source))).toBe('authority-changed')
    expect(router.bindings()).toEqual([])
    router.dispose()
  })

  it('a late refused provider cannot erase a newer binding', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const router = createLspRouter({ gate, origin: scope.origin, query: async request => {
      if (request.filePath === source.filePath) {
        started.resolve()
        await resume.promise
        return denied('authority-changed')
      }
      return 'newer'
    } })
    try {
      const pending = router.query(source)
      await started.promise
      const other = { filePath: '/repos/shared/b.ts' }
      expect(must(await router.query(other)).result).toBe('newer')
      resume.resolve()
      expect(denialCode(await pending)).toBe('authority-changed')
      expect(router.bindings()).toMatchObject([{ absolutePath: other.filePath }])
    } finally { resume.resolve(); router.dispose() }
  })

  it('clears a tentative binding if the delivery gate refuses admission', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    gate.state.onAdmit = request => request.operation === 'lsp.query.deliver' ? denied('authority-unavailable') : undefined
    const router = createLspRouter({ gate, origin: scope.origin, query: async () => 'withheld' })
    expect(denialCode(await router.query(source))).toBe('authority-unavailable')
    expect(router.bindings()).toEqual([])
    router.dispose()
  })

  it('drops a result when a file alias moves to the primary during a query', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    const alias = '/repos/shared/link.ts'
    let target = source.filePath
    const router = createLspRouter({ gate, origin: scope.origin,
      canonicalizePath: async path => ({ ok: true, value: path === alias ? target : path }),
      query: async () => {
        target = scope.primaryRoot + '/other.ts'
        return 'obsolete'
      },
    })
    try {
      const result = await router.query({ filePath: alias })
      expect(denialCode(result)).toBe('lsp-stale-result')
      expect(router.bindings()).toEqual([])
    } finally { router.dispose() }
  })

  it('rejects a pending result across a mode change, then admits only the new scope', async () => {
    const before = snapshot('one')
    const after = featureScope({ ...before, mode: 'enhanced', incarnation: 'enhanced-scope' })
    const gate = createTestFeatureGate(before)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const router = createLspRouter({ gate, origin: before.origin, query: async () => {
      const mode = gate.state.scope.mode
      started.resolve()
      await release.promise
      return mode
    } })
    try {
      const pending = router.query(source)
      await started.promise
      gate.setScope(after)
      release.resolve()
      expect(denialCode(await pending)).toBe('lsp-stale-result')
      expect(router.bindings()).toEqual([])
      expect(must(await router.query(source)).result).toBe('enhanced')
      expect(router.bindings()).toMatchObject([{ scopeIncarnation: 'enhanced-scope' }])
    } finally { release.resolve(); router.dispose() }
    expect(router.bindings()).toEqual([])
    expect(denialCode(await router.query(source))).toBe('cancelled')
  })

  it('keeps concurrent queries for different files in one workspace independent', async () => {
    const scope = snapshot('one')
    const gate = createTestFeatureGate(scope)
    const router = createLspRouter({ gate, origin: scope.origin, query: async request => request.filePath })
    const second = { filePath: '/repos/shared/b.ts' }
    const results = await Promise.all([router.query(source), router.query(second)])
    expect(results.map(denialCode)).toEqual(['ok', 'ok'])
    expect(results.map(result => must(result).result)).toEqual([source.filePath, second.filePath])
    router.dispose()
  })
})

it.each(['timeout', 'direct', 'after', 'success'])('keeps a later successful diagnostic when the earlier query settles (%s)', async failure => {
  const scope = snapshot('one')
  const gate = createTestFeatureGate(scope)
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
  const router = createLspRouter({ origin: scope.origin, gate: {
    probe: gate.probe,
    async run(request, current, callback) {
      if (request.operation === 'lsp.query.deliver' && current === budget) {
        if (failure === 'direct') return denied('admission-denied')
        if (failure === 'after') {
          const result = await gate.run(request, current, callback)
          if (result.ok) return denied('authority-changed')
          return result
        }
      }
      return await gate.run(request, current, callback)
    },
  }, query: async request => {
    if (request.filePath === source.filePath) {
      started.resolve()
      await resume.promise
    }
    return request.filePath
  } })
  try {
    const pending = router.query({ ...source, budget })
    await started.promise
    const other = { filePath: '/repos/shared/b.ts' }
    expect(must(await router.query(other)).result).toBe(other.filePath)
    if (failure === 'timeout') budget.deadlineMonoMs = 0
    resume.resolve()
    expect(denialCode(await pending)).toBe(failure === 'timeout' ? 'timeout' : failure === 'direct' ? 'admission-denied' : failure === 'success' ? 'ok' : 'authority-changed')
    expect(router.bindings()).toMatchObject([{ absolutePath: other.filePath }])
  } finally { resume.resolve(); router.dispose() }
})

it.each(['revision', 'member', 'mode', 'denied', 'timeout', 'cancelled'])('vetoes %s at the last observation', async change => {
  const scope = snapshot('one')
  const gate = createTestFeatureGate(scope)
  const controller = new AbortController()
  const budget = { signal: controller.signal, deadlineMonoMs: performance.now() + 30_000 }
  let dispatched = false
  const router = createLspRouter({ origin: scope.origin, query: async () => { dispatched = true; return 'obsolete' }, gate: {
    run: gate.run,
    async probe(origin) {
      if (!dispatched) return await gate.probe(origin)
      if (change === 'revision') gate.setScope(featureScope({ ...scope, revision: '2' }))
      if (change === 'mode') gate.setScope({ ...scope, mode: 'enhanced' })
      if (change === 'member') gate.setScope(featureScope({ ...scope,
        roots: [{ id: 'extra', path: '/repos/shared', incarnation: 'another' }] }))
      if (change === 'denied') gate.state.revoke = true
      if (change === 'timeout') budget.deadlineMonoMs = 0
      if (change === 'cancelled') controller.abort()
      return await gate.probe(origin)
    },
  } })
  try {
    const result = await router.query({ ...source, budget })
    expect(dispatched).toBe(true)
    const code = change === 'denied' ? 'admission-denied' : change === 'cancelled' || change === 'timeout' ? change : 'lsp-stale-result'
    expect(denialCode(result)).toBe(code)
    expect(router.bindings()).toEqual([])
    expect(gate.state.admissions.map(request => request.operation)).toEqual(['lsp.query', 'lsp.query.deliver'])
  } finally { router.dispose() }
})

it('does not let a delayed probe erase the newly admitted incarnation', async () => {
  const scope = snapshot('one')
  const replacement = featureScope({ ...scope, revision: '2', incarnation: 'replacement',
    roots: [{ id: 'extra', path: '/repos/shared', incarnation: 'grant-two' }] })
  const gate = createTestFeatureGate(scope)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let delayed = true
  let dispatched = false
  const router = createLspRouter({ origin: scope.origin, query: async request => { dispatched = true; return request.filePath },
    gate: {
      run: gate.run,
      async probe(origin) {
        const result = await gate.probe(origin)
        if (dispatched && delayed) {
          delayed = false
          entered.resolve()
          await resume.promise
        }
        return result
      },
    },
  })
  try {
    const pending = router.query(source)
    await entered.promise
    gate.setScope(replacement)
    must(await router.query({ filePath: '/repos/shared/b.ts' }))
    resume.resolve()
    expect(denialCode(await pending)).toBe('lsp-stale-result')
    expect(router.bindings()).toMatchObject([{ absolutePath: '/repos/shared/b.ts', rootIncarnation: 'grant-two' }])
  } finally { resume.resolve(); router.dispose() }
})

it.each(['success', 'refusal'])('keeps a successful mapping visible throughout a later %s', async result => {
  const scope = snapshot('one')
  const gate = createTestFeatureGate(scope)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const router = createLspRouter({ origin: scope.origin, gate, query: async request => {
    if (request.filePath === source.filePath) {
      entered.resolve()
      await resume.promise
      if (result === 'refusal') return denied('timeout')
    }
    return request.filePath
  } })
  try {
    const other = '/repos/shared/b.ts'
    must(await router.query({ filePath: other }))
    const pending = router.query(source)
    await entered.promise
    expect(router.bindings()).toMatchObject([{ absolutePath: other }])
    resume.resolve()
    expect(denialCode(await pending)).toBe(result === 'success' ? 'ok' : 'timeout')
    expect(router.bindings()).toMatchObject([{ absolutePath: result === 'success' ? source.filePath : other }])
  } finally { resume.resolve(); router.dispose() }
})

it.each(['route', 'query'] as const)('expires a %s during resolution before publication or dispatch', async operation => {
  const scope = snapshot('one')
  const budget = Object.freeze({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 })
  let expired = false
  let calls = 0
  const router = createLspRouter({ gate: createTestFeatureGate(scope), origin: scope.origin,
    nowMonoMs: () => expired ? budget.deadlineMonoMs : performance.now(),
    canonicalizePath: async path => {
      if (path === source.filePath) expired = true
      return { ok: true, value: path }
    },
    query: async () => { calls++; return 'obsolete' },
  })
  try {
    const other = '/repos/shared/b.ts'
    must(await router.route({ filePath: other }))
    expect(denialCode(await router[operation]({ ...source, budget }))).toBe('timeout')
    expect(calls).toBe(0)
    expect(router.bindings()).toMatchObject([{ absolutePath: other }])
  } finally { router.dispose() }
})

it.each(['route', 'query'] as const)('invalidates a hidden %s candidate while its confirmation is returning', async operation => {
  const scope = snapshot('one')
  const gate = createTestFeatureGate(scope)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let routes = 0
  let calls = 0
  const pause = async () => { entered.resolve(); await release.promise }
  const router = createLspRouter({ origin: scope.origin, query: async () => { calls++; return 'obsolete' },
    gate: {
      async run(request, budget, callback) {
        const result = await gate.run(request, budget, callback)
        if (operation === 'route' && ++routes === 2) await pause()
        return result
      },
      async probe(origin) {
        const result = await gate.probe(origin)
        if (operation === 'query') await pause()
        return result
      },
    } })
  try {
    const pending = router[operation](source)
    await Promise.race([entered.promise, pending.then(() => { throw new Error('missing confirmation') })])
    expect(router.bindings()).toEqual([])
    gate.setScope(featureScope({ ...scope, revision: '2', incarnation: 'replacement',
      roots: [{ id: 'new', path: '/repos/shared', incarnation: 'grant-new' }] }))
    must(await router.route({ filePath: '/repos/shared/b.ts' }))
    release.resolve()
    expect(denialCode(await pending)).toBe('lsp-stale-result')
    expect(calls).toBe(0)
    expect(router.bindings()).toMatchObject([{ absolutePath: '/repos/shared/b.ts', rootIncarnation: 'grant-new' }])
  } finally { release.resolve(); router.dispose() }
})
