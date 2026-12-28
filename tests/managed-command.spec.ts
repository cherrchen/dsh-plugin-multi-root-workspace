import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../src/command.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import * as changes from '../src/production/managed-change.ts'
import { createFixtureWorkspace } from './support/temp-workspace.ts'

afterEach(() => { vi.restoreAllMocks() })

/** Exercise the registered Native entry points with deterministic Authority replies. */
async function setup() {
  const fixture = createFixtureWorkspace('managed-command')
  const ctx = new Context()
  const sessionId = 's-1'
  const session = { id: sessionId, header: { cwd: fixture.workspace } }
  const path = join(fixture.base, 'additional')
  const id = '1ca05eed-d386-41d9-843e-5f8b3b0dcab7'
  const controller = { host: { precheck: () => ({ ok: true }) }, canOfferWrite: () => true, confirm: vi.fn() }
  const startup = { launch: { supervisedEntry: true }, management: controller, retired: false }
  vi.spyOn(installed, 'installedAuthority').mockReturnValue(startup as never)
  const origin = vi.spyOn(gate, 'rootOriginOf').mockReturnValue({ ok: true, value: { epoch: 1, hostRun: 'run' } } as never)
  const member = { id, state: 'available', access: 'read-write' }
  const row = { member, path, restoreRequired: false, addedAt: 1, storedAlias: 'docs', aliasId: 'alias', skillsEnabled: false }
  const view = { key: { primarySpelling: fixture.workspace }, rows: [row] }
  const read = vi.spyOn(gate, 'readInstalledRoots').mockResolvedValue({ ok: true, value: view } as never)
  const change = vi.spyOn(changes, 'changeInstalledRoot').mockResolvedValue({ ok: true, value: { request: id } } as never)
  const cancel = vi.spyOn(changes, 'cancelRootChange').mockReturnValue(true)
  const commands = new Map<string, CommandDefinition>()
  type Handler = (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>
  const handlers = new Map<string, Handler>()
  ctx.provide('commands', { register: (command: CommandDefinition) => commands.set(command.name, command) } as never)
  const live = { mode: 'workspace-write', cwd: fixture.workspace }
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: live.mode }) } as never)
  ctx.provide('workingDirectory' as never, { get: () => live.cwd } as never)
  const stat = vi.fn(async (_id: string) => undefined as object | undefined)
  ctx.provide('sessionPersistence' as never, { stat } as never)
  ctx.provide('sessions', { get: (key: string) => key === sessionId ? session : undefined } as never)
  ctx.provide('webServer', {} as never)
  ctx.provide('connection', { rpc: { handle: (key: string, handler: Handler) => {
    handlers.set(key, handler)
    return async () => { handlers.delete(key) }
  } } } as never)
  await ctx.plugin({ name: 'managed-test', apply })
  const run = async (rawInput: string, current = session) => commands.get('workspace-folders')!.handler({
    rawInput, agent: { session: current }, signal: new AbortController().signal,
  } as never)
  const panel = async (endpoint: string, fields = {}) => handlers.get(PANEL_CHANNEL)!(endpoint, { sessionId, ...fields })
  return { stat, live, run, panel, origin, read, change, cancel, id, path, view, startup, controller, handlers, ctx,
    dispose: async () => { await ctx.fiber.dispose(); fixture.dispose() } }
}

it('routes managed commands and panel mutations to the same projected member', async () => {
  const h = await setup()
  try {
    expect([...h.handlers.keys()]).toEqual([PANEL_CHANNEL])
    expect(await h.run('help')).toMatchObject({ kind: 'success' })
    expect(await h.run('list')).toMatchObject({ kind: 'success', text: expect.stringContaining(h.path) })
    expect(await h.panel('list')).toMatchObject({ ok: true, value: { roots: [
      { id: h.id, path: h.path, effectiveAccess: 'read-write', alias: 'docs' },
    ] } })
    expect(h.change).not.toHaveBeenCalled()
    for (const [command, kind] of [['access 1 read-only', 'access'], ['remove 1', 'remove'], ['revoke 1', 'revoke']] as const) {
      expect(await h.run(command)).toMatchObject({ kind: 'success' })
      expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind, member: h.id })
    }
    expect(await h.run('add "' + h.path + '" --read-only')).toMatchObject({ kind: 'success' })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'add', access: 'read-only' })
    expect(await h.panel('add', { path: h.path })).toMatchObject({ ok: true })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'add', access: 'read-write' })
    expect(await h.panel('setAccess', { id: h.id, access: 'inherit' })).toMatchObject({ ok: true })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'access', member: h.id, access: 'inherit' })
    expect(await h.panel('remove', { id: h.id })).toMatchObject({ ok: true })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'remove', member: h.id })
    expect(await h.run('cancel ' + h.id)).toMatchObject({ kind: 'success' })
    expect(h.cancel).toHaveBeenCalledTimes(1)
    expect(h.change).toHaveBeenCalledTimes(7)
  } finally { await h.dispose() }
})

it('maps managed alias-id and skills edits from command and panel to opaque intents', async () => {
  const h = await setup()
  try {
    expect(await h.run('alias-id 1 docs-root')).toMatchObject({ kind: 'success' })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'alias-id', member: h.id, aliasId: 'docs-root' })
    expect(await h.run('skills 1 off')).toMatchObject({ kind: 'success' })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'skills', member: h.id, skillsEnabled: false })
    expect(await h.panel('setAliasId', { id: h.id, aliasId: 'new-root' })).toMatchObject({ ok: true })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'alias-id', member: h.id, aliasId: 'new-root' })
    expect(await h.panel('setSkillsEnabled', { id: h.id, skillsEnabled: true })).toMatchObject({ ok: true })
    expect(h.change.mock.calls.at(-1)?.[4]).toMatchObject({ kind: 'skills', member: h.id, skillsEnabled: true })
    expect(await h.run('alias-id 1 Bad_ID')).toMatchObject({ kind: 'error' })
    expect(await h.run('skills 1 maybe')).toMatchObject({ kind: 'error' })
    expect(await h.panel('setSkillsEnabled', { id: h.id })).toMatchObject({ ok: false })
    expect(await h.panel('setAliasId', { id: h.id, aliasId: 'next-root', skillsEnabled: true })).toMatchObject({ ok: false })
    expect(await h.panel('setAliasId', { id: 'unknown', aliasId: 'next-root' })).toMatchObject({ ok: false })
    expect(h.change).toHaveBeenCalledTimes(4)
    Reflect.deleteProperty(h.controller, 'confirm')
    expect(await h.run('alias-id 1 other-root')).toMatchObject({ kind: 'error' })
    expect(h.change).toHaveBeenCalledTimes(4)
  } finally { await h.dispose() }
})

it('keeps the supervised Skills panel on the managed port only', async () => {
  const h = await setup()
  try {
    const ordinary = { listSession: vi.fn(), previewSession: vi.fn(), changes: vi.fn() }
    h.ctx.provide('multiRootSkills', ordinary as never)
    expect(await h.panel('skillsList')).toMatchObject({ ok: false })
    expect(ordinary.listSession).not.toHaveBeenCalled()
    expect(await h.panel('skillsPreview')).toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
    expect(await h.panel('skillsChanges', { name: 'a:b' })).toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
    expect(ordinary.previewSession).not.toHaveBeenCalled()
    expect(ordinary.changes).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

it('distinguishes a persisted inactive Session before any managed panel read or proposal', async () => {
  const h = await setup()
  try {
    h.origin.mockReturnValue({ ok: false } as never)
    h.stat.mockResolvedValueOnce({ id: 'inactive' })
    expect(await h.panel('remove', { sessionId: 'inactive', id: h.id })).toMatchObject({ error: { code: 'session-not-live' } })
    expect(await h.panel('list', { sessionId: 'absent' })).toMatchObject({ error: { code: 'session-not-found' } })
    expect(await h.panel('list')).toMatchObject({ error: { code: 'session-not-found' } })
    expect(h.stat.mock.calls.map(args => args[0])).toEqual(['inactive', 'absent'])
    expect(h.read).not.toHaveBeenCalled()
    expect(h.change).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

it('refuses stale sessions, missing proof, invalid inputs and retired management before submission', async () => {
  const h = await setup()
  try {
    expect(await h.run('list', { id: 's-1', header: { cwd: h.path } })).toMatchObject({ kind: 'error' })
    expect(await h.panel('list', { sessionId: '' })).toMatchObject({ ok: false, error: { code: 'invalid-arguments' } })
    expect(await h.run('confirm ' + h.id)).toMatchObject({ kind: 'error' })
    h.cancel.mockReturnValueOnce(false)
    expect(await h.run('cancel ' + h.id)).toMatchObject({ kind: 'error' })
    expect(await h.run('alias 1 name')).toMatchObject({ kind: 'error' })
    expect(await h.run('add relative')).toMatchObject({ kind: 'error' })
    expect(await h.panel('add', { path: h.path, alias: 'name' })).toMatchObject({ ok: false })
    h.origin.mockReturnValueOnce({ ok: false } as never)
    expect(await h.panel('list')).toMatchObject({ error: { code: 'session-not-found' } })
    h.read.mockResolvedValueOnce({ ok: false, error: { code: 'storage-unavailable' } } as never)
    expect(await h.panel('list')).toMatchObject({ error: { code: 'storage-unavailable' } })
    Reflect.deleteProperty(h.controller, 'confirm')
    expect(await h.panel('remove', { id: h.id })).toMatchObject({ error: { code: 'confirmation-required' } })
    h.startup.retired = true
    expect(await h.panel('list')).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(h.change).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

it('keeps committed and uncertain change outcomes distinct without replay', async () => {
  const h = await setup()
  try {
    const unknown = { ok: false, error: { code: 'outcome-unknown', correlation: h.id } }
    h.change.mockResolvedValueOnce(unknown as never)
    expect(await h.run('remove 1')).toMatchObject({ kind: 'error', text: expect.stringContaining('outcome-unknown ' + h.id) })
    h.change.mockResolvedValueOnce(unknown as never)
    expect(await h.panel('remove', { id: h.id })).toMatchObject({ error: { code: 'outcome-unknown', details: { correlation: h.id } } })
    const failRefresh = () => h.read.mockResolvedValueOnce({ ok: true, value: h.view } as never)
      .mockResolvedValueOnce({ ok: false, error: { code: 'storage-unavailable' } } as never)
    failRefresh()
    expect(await h.run('remove 1')).toMatchObject({ kind: 'error', text: expect.stringContaining('Change committed') })
    failRefresh()
    expect(await h.panel('remove', { id: h.id })).toMatchObject({
      error: { code: 'storage-unavailable', details: { committed: true, correlation: h.id } },
    })
    failRefresh()
    expect(await h.panel('list')).toMatchObject({ ok: false })
    expect(h.change).toHaveBeenCalledTimes(4)
  } finally { await h.dispose() }
})

it('displays withheld and capped rows without advertising write and handles an empty projection', async () => {
  const h = await setup()
  try {
    h.controller.canOfferWrite = () => false
    expect(await h.panel('list')).toMatchObject({ value: { roots: [{ effectiveAccess: 'unavailable' }] } })
    h.view.rows[0]!.member = { ...h.view.rows[0]!.member, ...{ state: 'withheld', reason: 'missing' } }
    expect(await h.panel('list')).toMatchObject({ value: { roots: [{ state: 'invalid', detail: 'missing' }] } })
    h.view.rows.length = 0
    expect(await h.run('list')).toMatchObject({ text: expect.stringContaining('No additional roots') })
  } finally { await h.dispose() }
})

it.each(['retirement', 'session replacement', 'lost authority'] as const)(
  'withholds the final projection on %s during refresh', async reason => {
    const h = await setup()
    try {
      h.controller.canOfferWrite = () => {
        if (reason === 'retirement') h.startup.retired = true
        if (reason === 'session replacement') h.origin.mockReturnValue({ ok: true, value: { epoch: 2, hostRun: 'run' } } as never)
        if (reason === 'lost authority') h.controller.host.precheck = () => ({ ok: false })
        return true
      }
      const result = await h.panel('list')
      expect(result).toMatchObject({ ok: false, error: {
        code: reason === 'session replacement' ? 'session-not-found' : 'authority-unavailable',
      } })
      expect(result).not.toHaveProperty('value')
      expect(h.change).not.toHaveBeenCalled()
    } finally { await h.dispose() }
  },
)

it('preserves a committed request when the controller retires during publication', async () => {
  const h = await setup()
  try {
    h.controller.canOfferWrite = () => { h.startup.retired = true; return false }
    expect(await h.panel('remove', { id: h.id })).toMatchObject({
      ok: false, error: { code: 'storage-unavailable', details: { committed: true, correlation: h.id } },
    })
    expect(h.change).toHaveBeenCalledTimes(1)
  } finally { await h.dispose() }
})

it('projects the current mode and effective directory after the last management read', async () => {
  const h = await setup()
  try {
    h.read.mockResolvedValueOnce({ ok: true, value: h.view } as never).mockImplementationOnce(async () => {
      h.live.mode = 'read-only'
      h.live.cwd = h.path
      return { ok: true, value: h.view } as never
    })
    h.controller.canOfferWrite = () => h.live.mode === 'workspace-write'
    expect(await h.panel('list')).toMatchObject({ ok: true, value: {
      primaryRoot: h.view.key.primarySpelling, mode: 'read-only', effectiveCwd: h.path,
      roots: [{ effectiveAccess: 'unavailable' }],
    } })
  } finally { await h.dispose() }
})

it('withholds prior-term writes across command and panel until an explicit restore', async () => {
  const h = await setup()
  try {
    h.view.rows[0]!.restoreRequired = true
    expect(await h.run('list')).toMatchObject({ text: expect.stringContaining('Native write unavailable') })
    expect(await h.panel('list')).toMatchObject({ value: { roots: [{ effectiveAccess: 'unavailable' }] } })
    expect(h.change).not.toHaveBeenCalled()
    expect(await h.run('restore 1')).toMatchObject({ kind: 'success' })
    expect(h.change.mock.calls.at(-1)?.[4]).toEqual({ kind: 'restore', member: h.id })
    h.view.rows.length = 0
    expect(await h.run('list')).toMatchObject({ text: expect.stringContaining('/workspace-folders add') })
  } finally { await h.dispose() }
})
