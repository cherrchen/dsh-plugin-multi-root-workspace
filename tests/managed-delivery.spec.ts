import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { describe, expect, it, vi } from 'vitest'
import { installDeliveryCheck } from '../src/production/managed-delivery.ts'

describe('managed step delivery', () => {
  const selection = { provider: 'local', model: 'test' }
  it('preserves unrelated calls and restores the public method while a tracked call drains', async () => {
    const ctx = new Context()
    const controller = new AbortController()
    const session = {}
    const cancel = vi.fn(() => controller.abort())
    const agent = { id: 'a', session, cancel, inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
    const pending = Promise.withResolvers<object>()
    const rejection = new Error('adapter failure')
    const receiver = {}
    const config = { ...selection }
    const extra = () => undefined
    const original = vi.fn(function(this: object, input: object, signal?: AbortSignal, configure?: unknown) {
      expect(this).toBe(receiver)
      expect(input).toBe(config)
      if (configure) expect(configure).toBe(extra)
      if (!signal) return Promise.reject(rejection)
      return pending.promise
    })
    const llm = { prepareCall: original }
    const before = Object.getOwnPropertyDescriptor(llm, 'prepareCall')
    const prompt = { refreshContext: (assembly: object) => assembly }
    const beforeRefresh = Object.getOwnPropertyDescriptor(prompt, 'refreshContext')
    ctx.provide('systemPrompt', prompt as never)
    ctx.provide('llm', llm as never)
    ctx.provide('agents', { get: () => agent } as never)
    const check = vi.fn(async () => true)
    const rollback = vi.fn()
    const fiber = await ctx.inject(['agents'], scope => {
      const propose = installDeliveryCheck(scope)
      propose({ agent, selection, session: agent.session, turn: 1, step: 2, signal: controller.signal,
        inputs: [], check, current: () => true, rollback })
    })
    try {
      expect(llm.prepareCall).not.toBe(original)
      const invoke = (signal?: AbortSignal) => llm.prepareCall.call(receiver, config, signal, extra)
      await expect(invoke()).rejects.toBe(rejection)
      const emit = ctx.emit.bind(ctx) as unknown as (event: string, target: object, payload: unknown) => void
      emit('session/event', session, { type: 'step/start', data: { turn: 1, step: 2 } })
      expect(invoke(new AbortController().signal)).toBe(pending.promise)
      expect(invoke(controller.signal)).toBe(pending.promise)
      const tracked = llm.prepareCall.call(receiver, config, controller.signal)
      expect(tracked).not.toBe(pending.promise)
      await fiber.dispose()
      expect(Object.getOwnPropertyDescriptor(llm, 'prepareCall')).toEqual(before)
      expect(Object.getOwnPropertyDescriptor(prompt, 'refreshContext')).toEqual(beforeRefresh)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(rollback).toHaveBeenCalled()
      const response = {}
      pending.resolve(response)
      await expect(tracked).resolves.toBe(response)
      expect(check).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('does not let a previous signal cancel a later step or consume its check', async () => {
    const ctx = new Context()
    const session = {}
    const cancel = vi.fn()
    const agent = { session, status: 'running', cancel } as unknown as Agent
    const first = new AbortController()
    const next = new AbortController()
    const pending = Promise.withResolvers<object>()
    ctx.provide('systemPrompt', { refreshContext: (assembly: object) => assembly } as never)
    const error = new Error('adapter unavailable')
    const llm = { prepareCall: (_: object, signal: AbortSignal) =>
      signal === first.signal ? pending.promise : Promise.reject(error) }
    ctx.provide('llm', llm as never)
    ctx.provide('agents', { get: () => agent } as never)
    const emit = ctx.emit.bind(ctx) as unknown as (event: string, target: object, payload: unknown) => void
    const checks = [vi.fn(async () => false), vi.fn(async () => true)] as const
    try {
      let propose!: ReturnType<typeof installDeliveryCheck>
      await ctx.inject(['agents'], scope => { propose = installDeliveryCheck(scope) })
      const start = (signal: AbortSignal, step: 0 | 1) => {
        propose({ agent, selection, session: agent.session, turn: 1, step, signal, inputs: [],
          check: checks[step], current: () => true, rollback: vi.fn() })
        emit('session/event', session, { type: 'step/start', data: { turn: 1, step } })
        return llm.prepareCall({ ...selection }, signal)
      }
      const previous = start(first.signal, 0)
      first.abort()
      emit('session/event', session, { type: 'step/end' })
      await expect(start(next.signal, 1)).rejects.toBe(error)
      pending.resolve({})
      await previous
      expect(cancel).not.toHaveBeenCalled()
      expect(checks[0]).not.toHaveBeenCalled()
      expect(checks[1]).toHaveBeenCalledOnce()
      emit('session/event', session, { type: 'step/end' })
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['distinct', 'duplicate', 'shared', 'missing', 'legacy', 'conflict'])('binds only a proved refresh with %s calls', async scenario => {
    const ctx = new Context()
    const signal = new AbortController().signal
    const response = Promise.resolve({})
    const llm = { prepareCall: (_config: object, _signal: AbortSignal) => response }
    const prompt = { refreshContext: (assembly: object, _context: object) => assembly }
    ctx.provide('llm', llm as never)
    ctx.provide('systemPrompt', prompt as never)
    ctx.provide('agents', {} as never)
    const emit = ctx.emit.bind(ctx) as unknown as (event: string, target: object, payload: unknown) => void
    let propose!: ReturnType<typeof installDeliveryCheck>
    await ctx.inject(['agents'], scope => { propose = installDeliveryCheck(scope) })
    const start = () => {
      const cancel = vi.fn()
      const agent = { session: {}, cancel, inbox: { nextTurn: [], nextStep: [] } } as unknown as Agent
      const check = vi.fn(async () => true)
      const modelSelection = { ...selection }
      const release = vi.fn()
      propose({ agent, session: agent.session, selection: modelSelection, signal, turn: 2, step: 1,
        inputs: [], current: () => true, rollback: vi.fn(), check, release })
      emit('session/event', agent.session, { type: 'step/start', data: { turn: 2, step: 1 } })
      const request = { agent, scope: agent, session: agent.session, signal, modelSelection }
      return { cancel, check, release, request }
    }
    try {
      const a = start()
      const b = scenario === 'shared' ? start() : undefined
      expect(llm.prepareCall({ ...selection, model: 'other' }, signal)).toBe(response)
      expect(a.check).not.toHaveBeenCalled()
      if (scenario !== 'missing') await llm.prepareCall(selection, signal)
      if (scenario === 'duplicate') await llm.prepareCall(selection, signal)
      const assembly = {}
      expect(prompt.refreshContext(assembly, { ...a.request, modelSelection: { ...selection } })).toBe(assembly)
      expect(a.cancel).not.toHaveBeenCalled()
      const { session, ...legacy } = a.request
      const context = scenario === 'legacy' ? legacy : scenario === 'conflict' ? { ...legacy, session: { ...session } } : a.request
      expect(prompt.refreshContext(assembly, context)).toBe(assembly)
      expect(a.cancel).toHaveBeenCalledTimes(scenario === 'distinct' || scenario === 'legacy' ? 0 : 1)
      expect(a.check).toHaveBeenCalledTimes(b || scenario === 'missing' ? 0 : 1)
      if (b) {
        expect(b.cancel).not.toHaveBeenCalled()
        expect(b.check).not.toHaveBeenCalled()
        prompt.refreshContext(assembly, b.request)
        expect(b.cancel).toHaveBeenCalledOnce()
        emit('session/event', b.request.session, { type: 'step/end' })
      }
      emit('session/event', a.request.session, { type: 'user/message' })
      emit('session/event', a.request.session, { type: 'step/end' })
      expect(a.release).toHaveBeenCalledOnce()
    } finally { await ctx.fiber.dispose() }
  })
})
