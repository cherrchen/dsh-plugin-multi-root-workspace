import { createWebHost } from '@dsh-plugin-multi-root-workspace/hosts/web'
import { describe, expect, it } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { HostContributionOptions, HostRequestContext, HostSession } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import {
  bindHostRequest,
  commandRequestToRootCommand,
  createCommandsHost,
  formatCommandOutput,
  isAbsoluteCandidate,
  parsePanelCall,
  parseToolAccessField,
  parseWorkspaceCommand,
  resolveLiveSession,
  sanitizeOutput,
} from '@dsh-plugin-multi-root-workspace/hosts/commands'
import {
  SETTINGS_FIELD_KEYS,
  applySettingsPatch,
  createInitialSettings,
  createSettingsView,
  parseSettingsView,
  validateSettingsField,
} from '@dsh-plugin-multi-root-workspace/hosts/settings'
import { editManagedSettings } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { asId, asOpaque, asU64 } from '../support/application-memory.ts'

const liveSession: HostSession = {
  id: asId('session-1'),
  epoch: asId('epoch-1'),
  header: { cwd: '/workspace' },
  live: true,
}

function port(overrides: Partial<HostContributionOptions['port']> = {}): HostContributionOptions['port'] {
  return {
    rootsView: async () => fail('invalid-arguments', 'not used'),
    lifecycleView: async () => fail('invalid-arguments', 'not used'),
    settingsView: async () => fail('invalid-arguments', 'not used'),
    ...overrides,
  }
}

describe('hosts panel and commands', () => {
  it('discards direct view responses after Session replacement or disposal', async () => {
    let session = liveSession
    const host = createWebHost({
      run: asId('run-1'), kernelTrusted: true, sessions: () => [session],
      port: port({ settingsView: async () => ok(createSettingsView(createInitialSettings())) }),
    })
    const reads = [host.status(session.id), host.settings(session.id), host.refresh(session.id), host.roots(session.id)]
    session = { ...session, epoch: asId('epoch-2') }
    for (const result of await Promise.all(reads)) expect(result).toMatchObject({ ok: false, error: { code: 'session-stale' } })
    const late = host.settings(session.id)
    await host.dispose()
    expect(await late).toMatchObject({ ok: false, error: { code: 'host-disposed' } })
  })

  it('parses panel calls and resolves only one live Session identity', () => {
    const parsed = parsePanelCall({ endpoint: 'list', sessionId: 'session-1', requestSeq: 2 })
    expect(parsed).toEqual(ok({ endpoint: 'list', sessionId: 'session-1', requestSeq: 2 }))
    expect(parsePanelCall({ endpoint: 'status', sessionId: 'session-1' })).toMatchObject({ ok: true, value: { requestSeq: 0 } })
    for (const raw of [
      null,
      [],
      { endpoint: 'list', sessionId: 'session-1', primaryRoot: '/forged' },
      { endpoint: 'list', sessionId: 'session-1', effectiveCwd: '/forged' },
      { endpoint: 'unknown', sessionId: 'session-1' },
      { endpoint: 'list', sessionId: '' },
      { endpoint: 'list', sessionId: 'session-1', requestSeq: -1 },
      { endpoint: 'list', sessionId: 'session-1', requestSeq: 1.5 },
      { endpoint: 'list', sessionId: 'session-1', interaction: 7 },
      { endpoint: 'list', sessionId: 'session-1', extra: true },
    ]) {
      expect(parsePanelCall(raw).ok, JSON.stringify(raw)).toBe(false)
    }
    expect(parsePanelCall({ endpoint: 'confirm', sessionId: 'session-1', interaction: 'local-token' }).ok).toBe(true)

    expect(resolveLiveSession([], liveSession.id).ok).toBe(false)
    const duplicate = resolveLiveSession([liveSession, { ...liveSession, epoch: asId('epoch-2') }], liveSession.id)
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.error.code).toBe('session-stale')
    expect(resolveLiveSession([{ ...liveSession, live: false }], liveSession.id).ok).toBe(false)
    expect(resolveLiveSession([{ ...liveSession, header: { cwd: '' } }], liveSession.id).ok).toBe(false)
    expect(resolveLiveSession([liveSession], liveSession.id)).toEqual(ok(liveSession))

    expect(bindHostRequest(asId('run-1'), liveSession, 3)).toEqual(ok({
      run: asId('run-1'),
      session: liveSession,
      sessionEpoch: asId('epoch-1'),
      primaryRoot: '/workspace',
      requestSeq: 3,
      incarnation: asId('epoch-1'),
    }))
    expect(bindHostRequest(asId('run-1'), { ...liveSession, header: { cwd: '' } }, 0).ok).toBe(false)
  })

  it('parses management commands and formats sanitized output', () => {
    expect(isAbsoluteCandidate('/tmp/extra')).toBe(true)
    expect(isAbsoluteCandidate('C:\\Users\\test')).toBe(true)
    expect(isAbsoluteCandidate('relative/path')).toBe(false)

    const commands = [
      { name: '/workspace-folders', subcommand: 'list', args: [] },
      { name: '/add-dirs', args: ['/tmp/extra', 'read-write'] },
      { name: '/workspace-folders', subcommand: 'add', args: ['/tmp/extra'] },
      { name: '/workspace-folders', subcommand: 'remove', args: ['m-1'] },
      { name: '/workspace-folders', subcommand: 'revoke', args: ['m-1'] },
      { name: '/workspace-folders', subcommand: 'access', args: ['m-1', 'read-only'] },
      { name: '/workspace-folders', subcommand: 'alias', args: ['m-1', 'alias'] },
      { name: '/workspace-folders', subcommand: 'alias-id', args: ['m-1', 'alias-id'] },
      { name: '/workspace-folders', subcommand: 'skills', args: ['m-1', 'on'] },
      { name: '/workspace-folders', subcommand: 'sort', args: ['m-1', 'm-2'] },
      { name: '/workspace-folders', subcommand: 'sort', args: ['m-1'] },
      { name: '/workspace-folders', subcommand: 'restore', args: ['selection'] },
      { name: '/workspace-folders', subcommand: 'reveal', args: ['m-1'] },
      { name: '/workspace-folders', subcommand: 'confirm', args: ['p-1'] },
      { name: '/workspace-folders', subcommand: 'cancel', args: ['p-1'] },
    ]
    const parsed = commands.map(command => parseWorkspaceCommand(command))
    expect(parsed.every(result => result.ok)).toBe(true)
    for (const raw of [
      null,
      { name: '/add-dirs', args: ['/tmp/extra'], confirm: true },
      { name: '/add-dirs', args: ['/tmp/extra'], autoConfirm: true },
      { name: '/add-dirs', args: ['/tmp/extra'], fromModel: true },
      { name: '/add-dirs', args: ['/tmp/extra'], pipe: true },
      { name: '/add-dirs', args: ['/tmp/extra'], extra: true },
      { name: '/unknown', args: [] },
      { name: '/workspace-folders', subcommand: 'unknown' },
      { name: '/workspace-folders', args: 'not-array' },
      { name: '/workspace-folders', args: [1] },
      { name: '/workspace-folders', args: ['list', 'extra'] },
      { name: '/add-dirs', args: ['relative'] },
      { name: '/add-dirs', args: ['/tmp/extra', 'bad-access'] },
      { name: '/workspace-folders', subcommand: 'remove', args: [] },
      { name: '/workspace-folders', subcommand: 'access', args: ['m-1', 'bad'] },
      { name: '/workspace-folders', subcommand: 'alias', args: ['m-1'] },
      { name: '/workspace-folders', subcommand: 'skills', args: ['m-1', 'maybe'] },
      { name: '/workspace-folders', subcommand: 'sort', args: ['m-1', 'm-2', 'm-3'] },
      { name: '/workspace-folders', subcommand: 'restore', args: [] },
    ]) {
      expect(parseWorkspaceCommand(raw).ok, JSON.stringify(raw)).toBe(false)
    }

    const selection = asOpaque('selection')
    const binder = (path: string) => asOpaque('candidate:' + path)
    expect(commandRequestToRootCommand({ kind: 'add', path: '/tmp/extra', access: 'read-write' }, binder).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'add', path: '/tmp/extra', access: 'read-write' }).ok).toBe(false)
    expect(commandRequestToRootCommand({ kind: 'remove', member: asId('m-1') }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'revoke', member: asId('m-1') }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'access', member: asId('m-1'), access: 'read-only' }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'alias', member: asId('m-1'), alias: 'x' }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'alias-id', member: asId('m-1'), aliasId: 'y' }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'skills', member: asId('m-1'), skillsEnabled: true }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'order', member: asId('m-1'), before: null }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'restore', selection }).ok).toBe(true)
    expect(commandRequestToRootCommand({ kind: 'list' }).ok).toBe(false)
    expect(commandRequestToRootCommand({ kind: 'reveal', member: asId('m-1') }).ok).toBe(false)

    expect(formatCommandOutput(ok(['one', 'two']))).toBe('one\ntwo')
    expect(formatCommandOutput(ok([]))).toContain('No additional roots are registered')
    expect(formatCommandOutput(ok(null))).toContain('No additional roots are registered')
    expect(formatCommandOutput(ok({ id: 'x' }))).toBe('{"id":"x"}')
    expect(formatCommandOutput(fail('invalid-arguments', 'bad line\nnext'))).toBe('error invalid-arguments: bad line next')
    expect(sanitizeOutput('open /Users/alice/private and /home/bob/data')).not.toContain('alice')
    expect(sanitizeOutput('open /Users/alice/private and /home/bob/data')).toContain('$DSH_HOME')
    const repetitive = sanitizeOutput('x'.repeat(700))
    expect(repetitive).toHaveLength(512)
    expect(parseToolAccessField({ bash: 'read-only', write: 'read-only' })).toMatchObject({ ok: true, value: { invalid: false, cappedTools: ['bash', 'write'] } })
    expect(parseToolAccessField({ bash: 'write' })).toMatchObject({ ok: true, value: { invalid: true } })
  })

  it('enforces trusted kernel and session binding for command execution', async () => {
    let executed: HostRequestContext | undefined
    const options: Omit<Parameters<typeof createCommandsHost>[0], 'kind'> = {
      kernelTrusted: true,
      run: asId('run-1'),
      sessions: () => [liveSession],
      port: port(),
      execute: async (context, command) => {
        executed = context
        return ok(command.kind === 'list' ? 'listed' : fail('invalid-arguments', 'not this command'))
      },
    }
    const host = createCommandsHost(options)
    const result = await host.execute({ name: '/workspace-folders', subcommand: 'list', args: [], sessionId: 'session-1' })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.output).toBe('listed')
      expect(result.value.context.session.id).toBe(liveSession.id)
    }
    expect(executed?.primaryRoot).toBe('/workspace')
    const failed = await host.execute({ name: '/workspace-folders', subcommand: 'list', args: [], sessionId: 'missing' })
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.code).toBe('invalid-session')
    const throwing = createCommandsHost({ ...options, execute: async () => { throw new Error('boom') } })
    const caught = await throwing.execute({ name: '/workspace-folders', subcommand: 'list', args: [], sessionId: 'session-1' })
    expect(caught.ok).toBe(false)
    if (!caught.ok) expect(caught.error.code).toBe('host-request-failed')
    const untrusted = createCommandsHost({ ...options, kernelTrusted: false })
    const denied = await untrusted.execute({ name: '/workspace-folders', subcommand: 'list', args: [], sessionId: 'session-1' })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('kernel-untrusted')
    await host.dispose()
    const disposed = await host.execute({ name: '/workspace-folders', subcommand: 'list', args: [], sessionId: 'session-1' })
    expect(disposed.ok).toBe(false)
    if (!disposed.ok) expect(disposed.error.code).toBe('host-disposed')
  })

  it('validates settings views, CAS patches and restart requirements', () => {
    expect(SETTINGS_FIELD_KEYS).toEqual(expect.arrayContaining(['mode', 'toolAccess', 'maxAdditionalRoots', 'effectiveMode']))
    const initial = createInitialSettings()
    expect(initial.desiredMode).toBe('native')
    const view = createSettingsView(initial)
    expect(parseSettingsView(view).ok).toBe(true)
    expect(view.fields.find(field => field.key === 'mode')).toMatchObject({ value: 'native', editable: true, requiresRestart: true })
    expect(view.fields.find(field => field.key === 'effectiveMode')).toBeUndefined()
    for (const bad of [
      null,
      { kind: 'wrong', version: '1', desiredMode: 'native', fields: [] },
      { kind: 'settings', version: '1', desiredMode: 'native', fields: [], extra: true },
      { kind: 'settings', version: '1', desiredMode: 'native', fields: 'bad' },
      { kind: 'settings', version: '1', desiredMode: 'native', fields: [{ key: 'x', editable: true, requiresRestart: true }] },
    ]) {
      expect(parseSettingsView(bad).ok, JSON.stringify(bad)).toBe(false)
    }

    const conflict = applySettingsPatch(initial, { baseVersion: asU64('99'), values: { mode: 'enhanced' } })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('SETTINGS_CONFLICT')
    for (const patch of [
      null,
      { baseVersion: '1', values: {}, extra: true },
      { baseVersion: '', values: {} },
      { baseVersion: '1', values: 'bad' },
      { baseVersion: '1', values: { unknown: true } },
      { baseVersion: '1', values: { effectiveMode: 'native' } },
      { baseVersion: '1', values: { mode: 'other' } },
      { baseVersion: '1', values: { toolAccess: { bash: 'write' } } },
      { baseVersion: '1', values: { maxAdditionalRoots: 0 } },
      { baseVersion: '1', values: { backgroundRecovery: 'yes' } },
    ]) {
      expect(applySettingsPatch(initial, patch).ok, JSON.stringify(patch)).toBe(false)
    }
    const changedMode = applySettingsPatch(initial, { baseVersion: asU64('1'), values: { mode: 'enhanced' } })
    expect(changedMode.ok).toBe(true)
    if (changedMode.ok) {
      expect(changedMode.value.requiresRestart).toBe(true)
      expect(changedMode.value.state.desiredMode).toBe('enhanced')
      expect(changedMode.value.state.version).toBe(asU64('2'))
      const sameMode = applySettingsPatch(changedMode.value.state, {
        baseVersion: changedMode.value.state.version,
        values: { toolAccess: { bash: 'read-only' }, maxAdditionalRoots: 4 },
      })
      expect(sameMode.ok).toBe(true)
      if (sameMode.ok) {
        expect(sameMode.value.requiresRestart).toBe(false)
        expect(sameMode.value.view.fields.find(field => field.key === 'mode')?.value).toBe('enhanced')
      }
    }
    const effective = createInitialSettings({ desiredMode: 'enhanced', effectiveMode: 'native', version: asU64('3') })
    expect(createSettingsView(effective).fields.find(field => field.key === 'effectiveMode')).toMatchObject({
      value: 'native',
      editable: false,
      requiresRestart: false,
    })

    expect(validateSettingsField('mode', 'enhanced').ok).toBe(true)
    expect(validateSettingsField('mode', 'invalid').ok).toBe(false)
    expect(validateSettingsField('toolAccess', { bash: 'read-only' }).ok).toBe(true)
    expect(validateSettingsField('toolAccess', { bash: 'write' }).ok).toBe(false)
    expect(validateSettingsField('maxAdditionalRoots', 4).ok).toBe(true)
    expect(validateSettingsField('maxAdditionalRoots', 65).ok).toBe(false)
    expect(validateSettingsField('protectedHome', '/home').ok).toBe(true)
    expect(validateSettingsField('protectedHome', 3).ok).toBe(false)
    expect(validateSettingsField('unknown', true).ok).toBe(false)

    const edited = editManagedSettings(initial, 'toolAccess', { bash: 'read-only' })
    expect(edited.ok).toBe(true)
    if (edited.ok) expect(edited.value.version).toBe(asU64('2'))
    expect(editManagedSettings(initial, 'mode', 'enhanced').ok).toBe(true)
    expect(editManagedSettings(initial, 'mode', 'invalid').ok).toBe(false)
    expect(editManagedSettings(initial, '', undefined).ok).toBe(false)
  })
})
