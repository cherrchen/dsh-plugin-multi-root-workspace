import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { renderRootsReport } from '../../src/command.ts'
import type { RootStatus } from '../../src/roots.ts'
import {
  addedRootSignature,
  tuiPtyPair,
  tuiReopenObservation,
  tuiCapabilityChecks,
  tuiDenialEvidence,
  screenDelta,
  commandReplyDelta,
  sendTuiCommand,
  renderTerminalScreen,
  selectTuiChecks,
  summarizeTuiChecks,
  tuiDenialObservation,
  tuiDenialSequence,
  SUPPORTED_CASES,
  pairedTranscriptEvents,
  archivePtyPair,
  evaluateCommandResponse,
  event,
  observedInitialList,
  observedCommandHelp,
  evaluateTuiCleanup,
  rootsReportSignature,
  requestTuiExit,
  tuiExitBlockingLayer,
} from '../../scripts/lib/certification-drivers/tui.mjs'

function fakeSession(options: {
  screen?: string | (() => string)
  beforeEscapeScreen?: string
  afterModalEscapeScreen?: string
  exitDuring?: 'escape' | 'command' | 'never'
  exitStatus?: number
} = {}) {
  let screen = options.screen ?? ''
  let transcript = ''
  let exits = 0
  const writes: string[] = []
  const session = {
    exited: false,
    exitStatus: undefined as number | undefined,
    screen: () => screen,
    transcript: '',
    waitFor: vi.fn(async (predicate, timeoutMs) => {
      if (session.exited) return predicate(session)
      if (options.exitDuring === 'escape' && writes.includes('\x1b')) {
        screen = options.beforeEscapeScreen ?? ''
        session.exited = true
        session.exitStatus = options.exitStatus ?? 0
        return predicate(session)
      }
      if (options.exitDuring === 'command' && writes.some(value => value.startsWith('/exit'))) {
        session.exited = true
        session.exitStatus = options.exitStatus ?? 0
        return predicate(session)
      }
      if (options.beforeEscapeScreen !== undefined && writes.includes('\x1b') && exits === 0) {
        exits += 1
        screen = options.beforeEscapeScreen
      }
      if (options.afterModalEscapeScreen !== undefined && exits === 1 && writes.filter(value => value === '\x1b').length >= 2) {
        exits += 1
        screen = options.afterModalEscapeScreen
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, Math.min(timeoutMs, 5))
      await promise
      return predicate(session)
    }),
    write: vi.fn((value: string) => {
      writes.push(value)
      transcript += value
      session.transcript = transcript
      return true
    }),
  }
  return {
    session,
    writes,
    get exited() { return session.exited },
    get exitStatus() { return session.exitStatus },
  }
}

const onboarding = 'Welcome to dsh-TUI\nStep 1 of 4\nAccounts and models'
const modal = 'Plugin settings\nWorkspace folders'

describe('TUI cleanup exit lifecycle', () => {
  it.each([
    [onboarding, 'onboarding'],
    ['Welcome to dsh-TUI Step 1 of 4', 'onboarding'],
    [modal, 'modal'],
    ['deepseek-flash · max · workspace\n❯', undefined],
  ])('classifies the visible input owner for %j', (screen, expected) => {
    expect(tuiExitBlockingLayer(screen)).toBe(expected)
  })

  it('closes onboarding through Escape before the real /exit', async () => {
    const state = fakeSession({ screen: onboarding, beforeEscapeScreen: '', exitDuring: 'command' })
    await expect(requestTuiExit(state.session as never, 1000)).resolves.toBe(true)
    expect(state.writes[0]).toBe('\x1b')
    expect(state.writes).toContain('/exit\r')
    expect(state.exitStatus).toBe(0)
  })

  it('closes a modal through Escape before the real /exit', async () => {
    const state = fakeSession({ screen: modal, beforeEscapeScreen: '', exitDuring: 'command' })
    await expect(requestTuiExit(state.session as never, 1000)).resolves.toBe(true)
    expect(state.writes[0]).toBe('\x1b')
    expect(state.writes).toContain('/exit\r')
  })

  it('dismisses a nested onboarding picker one bounded layer at a time', async () => {
    vi.useFakeTimers()
    try {
      const state = fakeSession({ screen: onboarding, beforeEscapeScreen: modal, afterModalEscapeScreen: '', exitDuring: 'command' })
      const pending = requestTuiExit(state.session as never, 5000)
      await vi.runAllTimersAsync()
      await expect(pending).resolves.toBe(true)
      expect(state.writes.filter(value => value === '\x1b')).toHaveLength(2)
      expect(state.writes).toContain('/exit\r')
    } finally {
      vi.useRealTimers()
    }
  })

  it('submits /exit directly when no blocking layer is visible', async () => {
    const state = fakeSession({ exitDuring: 'command' })
    await expect(requestTuiExit(state.session as never, 1000)).resolves.toBe(true)
    expect(state.writes[0]).toBe('/exit\r')
    expect(state.writes).not.toContain('\x1b')
  })

  it('does not treat an Escape that leaves the blocker visible as success', async () => {
    vi.useFakeTimers()
    try {
      const state = fakeSession({ screen: onboarding, exitDuring: 'never' })
      const pending = requestTuiExit(state.session as never, 1200)
      await vi.runAllTimersAsync()
      await expect(pending).resolves.toBe(false)
      expect(state.writes.filter(value => value === '\x1b')).toHaveLength(3)
      expect(state.writes).toContain('/exit\r')
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves an exit that was already observed before the request', async () => {
    const state = fakeSession({ exitDuring: 'command', exitStatus: 15 })
    state.session.exited = true
    Object.assign(state.session, { exitStatus: 15 })
    await expect(requestTuiExit(state.session as never, 1000)).resolves.toBe(false)
    expect(state.writes).toEqual([])
  })

  it('observes a non-zero exit that arrives while waiting', async () => {
    const state = fakeSession({ exitDuring: 'command', exitStatus: 15 })
    expect(await requestTuiExit(state.session as never, 1000)).toBe(true)
    expect(evaluateTuiCleanup(true, state.exitStatus, [])).toBe(false)
  })

  it('accepts only observed status zero with no survivors', () => {
    expect(evaluateTuiCleanup(true, 0, [])).toBe(true)
    expect(evaluateTuiCleanup(false, 0, [])).toBe(false)
    expect(evaluateTuiCleanup(true, 1, [])).toBe(false)
    expect(evaluateTuiCleanup(true, 15, [])).toBe(false)
    expect(evaluateTuiCleanup(true, 0, [123])).toBe(false)
  })
})

describe('TUI denial baseline', () => {
  it('requires the latest list to include all counted roots', () => {
    const header = 'Workspace root (primary; access follows the current sandbox mode): /ws'
    const row = '1 /extra (read-only)'
    const count = '1 of 4 additional roots.'
    const full = [header, row, count, 'Writable additional roots: 0 of 1.'].join('\n')
    expect(rootsReportSignature([header, row, count].join('\n'))).toBeUndefined()
    expect(rootsReportSignature(full)).toBe(full)
    expect(addedRootSignature(full, '/extra')).toBe(full)
    expect(addedRootSignature(full, '/ext')).toBeUndefined()
    expect(addedRootSignature(full.replace('read-only', 'read-write'), '/extra')).toBeUndefined()
    expect(addedRootSignature(full + '\n' + header + '\n/workspace-folders add /extra', '/extra')).toBeUndefined()
    expect(rootsReportSignature(full.replace(row, row + '\nchanged alias'))).not.toBe(full)
    expect(rootsReportSignature([full, header, row].join('\n'))).toBeUndefined()
    expect(rootsReportSignature([header, count].join('\n'))).toBeUndefined()
    expect(rootsReportSignature(full.replace('/extra', '/other'))).not.toBe(full)
  })
})

it('pairs both complete PTYs with the persisted root and actual child exits', () => {
  const list = 'Workspace root (primary; access follows the current sandbox mode): /ws\n1 /extra (read-only)\n1 of 4 additional roots.\nWritable additional roots: 0 of 1.'
  const initial = { graceful: true, exitStatus: 0, survivors: [], transcript: '初', truncated: false }
  const reopen = { ...initial, ok: true, outputs: { list }, transcript: 'again' }
  const pair = (a = {}, b = {}) => tuiPtyPair({ ...initial, ...a }, { ...reopen, ...b }, list, '/extra')
  expect(pair()).toMatchObject({ complete: true, initial: { bytes: 3 }, reopen: { bytes: 5 } })
  for (const partial of [pair({ truncated: true }), pair({}, { truncated: true }), pair({}, { transcript: '' })]) {
    expect(tuiReopenObservation(partial, false, reopen, 'a'.repeat(64)).check.result).toBe('not-run')
  }
  expect(tuiReopenObservation(pair({ exitStatus: 1 }), false, reopen, 'a'.repeat(64)).check.result).toBe('fail')
  expect(tuiReopenObservation(pair({}, { survivors: [1] }), false, reopen, 'a'.repeat(64)).event.result).toBe('fail')
  for (const change of [{ exitStatus: undefined, closeCode: 0 }, { graceful: false }, { truncated: true },
    { survivors: [1] }, { exitStatus: 1 }, { transcript: '' }]) {
    expect(pair(change).complete).toBe(false)
    expect(pair({}, change).complete).toBe(false)
  }
  for (const other of ['/workspace-folders list', list.replace('/ws', '/foreign'), list.replace('/extra', '/other')]) {
    expect(pair({}, { outputs: { list: other } }).complete).toBe(false)
  }
})

it('reassembles a redacted PTY capture without splitting credentials across events', () => {
  const prefix = 'x'.repeat(1020)
  const session = { transcript: prefix + 'token="' + randomUUID() + '"\n/fixture/home ' + '字'.repeat(2800), truncated: false }
  const chunks = pairedTranscriptEvents(session, 'initial', {}, ['/fixture/home'])
  expect(chunks.map(item => item.output).join('')).toBe(prefix + '[REDACTED]\n<isolated> ' + '字'.repeat(2800))
  expect(chunks.map(item => JSON.parse(item.actual).index)).toEqual([0, 1, 2, 3])
  expect(pairedTranscriptEvents({ ...session, truncated: true }, 'initial', {}, [])).toEqual([])
})

it('redacts complete PTY assignments and ANSI-split paths before any segmentation', () => {
  const sample = randomUUID()
  const path = '/fiction/' + sample
  const values = ['token="' + sample + ' suffix"', "token='" + sample + "'", JSON.stringify({ password: sample }),
    'API_KEY=' + sample, 'api-key: "' + sample + '"', '/fic\x1b[31mtion/' + sample, 'to\x1b[0mken=' + sample]
  for (const value of values) {
    const result = pairedTranscriptEvents({ transcript: 'x'.repeat(1021) + value, truncated: false }, 'initial', {}, [path])
    expect(result.length > 0).toBe(true)
    expect(result.map(item => item.output).join('').includes(sample)).toBe(false)
  }
})

it('refuses ambiguous captures and never exports success or failure frame fragments', () => {
  const sample = randomUUID()
  for (const text of ['token="\\n' + sample, 'password:\n' + sample, 'API_KEY=' + sample + '\x1b[',
    '/fiction/\n' + sample, '\x1b]8;;' + sample, '\ufffd' + sample]) {
    expect(pairedTranscriptEvents({ transcript: text, truncated: false }, 'reopen', {}, ['/fiction/' + sample]).length).toBe(0)
  }
  const safe = { transcript: 'observed', truncated: false }
  const unsafe = { transcript: 'token="', truncated: false }
  expect(archivePtyPair(safe, unsafe, {}, []).length).toBe(0)
  expect(archivePtyPair(unsafe, safe, {}, []).length).toBe(0)
  expect(archivePtyPair(safe, safe, {}, []).map(e => JSON.parse(e.actual).phase)).toEqual(['initial', 'reopen'])
  for (const result of ['pass', 'fail', 'not-run']) {
    expect(event('dsh-tui-runtime', 'reopen', 'probe', 'observed', result, sample).output === '').toBe(true)
    for (const kind of ['launch', 'cleanup', 'command', 'pty-output']) {
      expect(event('dsh-tui-pty', kind, 'probe', 'observed', result, sample).output === '').toBe(true)
    }
    expect(event('dsh-tui-reopen', 'pty-output', 'probe', 'observed', result, sample).output === '').toBe(true)
  }
})

it('requires the primary and empty state together, never a command echo, marker or path alone', () => {
  const header = 'Workspace root (primary; access follows the current sandbox mode): /ws'
  const empty = 'No additional roots. Add one with /workspace-folders add <absolute path>.'
  const echo = '/workspace-folders list'
  expect(evaluateCommandResponse(echo)).toMatchObject({
    shapeOk: false, classification: { hasWorkspaceFolders: false, hasPluginMarker: false, hasHelp: false },
  })
  for (const value of [echo, '❯ ' + echo, 'multi-root /ws', header, empty, header + '-other\n' + empty,
    header + '\nRoot registry unavailable: unavailable', header + '\n' + empty + '\nWorkspace root: /other']) {
    expect(observedInitialList(value, '/ws')).toBe(false)
  }
  expect(observedInitialList([echo, header, empty].join('\n'), '/ws')).toBe(true)
  expect(observedCommandHelp('/workspace-folders help')).toBe(false)
  expect(observedCommandHelp('/workspace-folders — additional workspace roots of this session\n  /workspace-folders remove <n|path>')).toBe(true)
})

it('rejects the entire pair when any later assignment could continue on the next line', () => {
  const sample = randomUUID()
  const clean = { transcript: 'ordinary', truncated: false }
  for (const field of ['token="', "secret='", '"password":"', 'API_KEY=', 'to\x1b[31mken="', 'to\nken="',
    'token=part\\', 'password=part', 'session=first secret="']) {
    for (const prefix of ['', 'session=ordinary ', 'session="ordinary" ']) {
      const unsafe = { transcript: prefix + field + '\n' + sample, truncated: false }
      expect(archivePtyPair(clean, unsafe, {}, []).length).toBe(0)
      expect(archivePtyPair(unsafe, clean, {}, []).length).toBe(0)
    }
  }
})

it.each(['Native', 'Enhanced'])('binds the managed %s row, primary, permissions and count to both PTYs', mode => {
  const report = [
    'Workspace root: /ws',
    '  1 /extra (read-only, available) — ' + mode + ' write unavailable; Skills preference: off, alias-id: -',
    '1 of 4 additional roots. ' + mode + ' write checks the parent path and permissions for each file.',
  ].join('\n')
  const registered = addedRootSignature(report, '/extra', '/ws')
  expect(registered).toBeDefined()
  const session = { graceful: true, exitStatus: 0, survivors: [], transcript: 'ok', truncated: false }
  const pair = (list: string) => tuiPtyPair(session, { ...session, ok: true, outputs: { list } }, registered, '/extra')
  expect(pair(report).complete).toBe(true)
  for (const invalid of [report.replace('/ws', '/other'), report.replace('/extra', '/extra-next'),
    report.replace('1 of', '2 of'), report.replace('available)', 'missing)'), report.replace('read-only', 'read-write'),
    report.replace('write unavailable', 'write available'), report.replace(mode, 'Other'),
    report.replace('Skills preference: off, alias-id: -', ''), report.split('\n').slice(0, 2).join('\n')]) {
    expect(addedRootSignature(invalid, '/extra', '/ws')).toBeUndefined()
    expect(pair(invalid).complete).toBe(false)
  }
})

it('requires a fresh denial reread and two actual storage observations for dependent capabilities', () => {
  const registered = 'Workspace root (primary; access follows the current sandbox mode): /ws\n1 /extra (read-only)\n1 of 4 additional roots.\nWritable additional roots: 0 of 1.'
  const before = 'a'.repeat(64)
  const echo = '/workspace-folders list'
  const stale = registered + '\n/workspace-folders: not-absolute: denied\n' + echo
  const retained = stale.slice(0, stale.lastIndexOf('\n'))
  const delta = screenDelta(retained, stale)
  expect(delta).toBe(echo)
  expect(addedRootSignature(delta, '/extra', '/ws')).toBeUndefined()
  expect(tuiDenialEvidence(registered, delta, before, before).result).toBe('not-run')
  expect(tuiDenialEvidence(registered, screenDelta(retained, stale + '\n' + registered), before, before).result).toBe('pass')
  const status = (listObserved: boolean, reread: string, after: string | undefined, invalidObserved = true) => Object.fromEntries(tuiCapabilityChecks({
    listObserved, listClass: { hasWorkspaceFolders: true }, registered,
    invalidEvidence: tuiDenialEvidence(registered, reread, before, after),
    privateStore: true, invalidObserved, endpointDenied: true, extraArgDenied: true,
  }).map(item => [item.capabilities[0], item.result]))
  expect(status(observedInitialList(echo, '/ws'), registered, before)).toMatchObject({
    'identity.origin': 'not-run', 'authority.live': 'not-run',
  })
  for (const capability of ['authority.live', 'composition.guard', 'admission.ordered', 'dispatch.bound']) {
    for (const value of ['', echo, stale]) expect(status(true, value, before)[capability]).toBe('not-run')
    expect(status(true, registered, undefined)[capability]).toBe('not-run')
    expect(status(true, registered, before, false)[capability]).toBe('not-run')
    expect(status(true, registered.replace('/extra', '/different'), before)[capability]).toBe('fail')
    expect(status(true, registered, 'b'.repeat(64))[capability]).toBe('fail')
    expect(status(true, echo + '\n' + registered, before)[capability]).toBe('pass')
  }
})

describe('current TUI command and measured denial failures', () => {
  const list = '/workspace-folders list'
  const registered = 'Workspace root: /ws\n1 /extra (read-only, available) — Native write unavailable; Skills preference: off, alias-id: -\n1 of 4 additional roots. Native write checks the parent path and permissions for each file.'
  const digest = 'a'.repeat(64)
  const changed = 'b'.repeat(64)
  const atEnter = registered + '\n❯ ' + list
  const redraw = registered.split('\n').map(line => '  ' + line).join('\n')
  const fresh = commandReplyDelta(registered, atEnter, registered + '\n' + list + '\n' + redraw, list)
  const relative = tuiDenialObservation('relative-path', '/workspace-folders: not-absolute', registered, fresh, digest, digest)
  const endpoint = tuiDenialObservation('endpoint', '/workspace-folders: invalid-ref', registered, fresh, digest, changed)

  it('does not re-use an indented redraw, pre-Enter output, a stale echo or a report above the input', () => {
    expect(screenDelta(registered, redraw)).toBe('')
    expect(fresh).toBe(registered)
    for (const delta of [
      commandReplyDelta(registered, atEnter, redraw, list),
      commandReplyDelta(registered, atEnter, list + '\n' + redraw, list),
      commandReplyDelta('', list + '\n' + registered, list + '\n' + redraw, list),
      commandReplyDelta('', list, redraw + '\n' + list, list),
      commandReplyDelta(list, list, list + '\n' + redraw, list),
      commandReplyDelta('', '', registered, list),
      commandReplyDelta('', list, list + '\n❯ /workspace-folders add /extra\n' + registered, list),
    ]) {
      expect(addedRootSignature(delta, '/extra', '/ws')).toBeUndefined()
      expect(tuiDenialEvidence(registered, delta, digest, digest).result).toBe('not-run')
    }
  })

  it.each([
    ['Native', 54, '/abcdefg/additional', 164], ['Enhanced', 54, '/abcdefg/additional', 166],
    ['Native', 31, '/fixture-additional', 141], ['Enhanced', 29, '/fixture-additional', 141],
  ] as const)('joins 140-column %s wraps with root length %i only at a terminal boundary', (mode, length, suffix, width) => {
    const root = '/' + 'r'.repeat(length - 1)
    const extra = root + suffix
    const raw = registered.replaceAll('Native', mode).replace('1 /extra', '  1 ' + extra)
    const row = raw.split('\n')[1]!
    expect(row.length).toBe(width)
    const render = (text: string) => renderTerminalScreen(text.replaceAll('\n', '\r\n'), { cols: 140 })
    const wrapped = render(raw)
    if (width === 141) {
      expect(row[139]).toBe(' ')
      expect(wrapped.split('\n')[1]?.endsWith(' ')).toBe(true)
      expect(addedRootSignature(render(raw.replace('alias-id: -', 'alias-id:\n-')), extra, '/ws')).toBeUndefined()
    }
    const reply = commandReplyDelta('', '❯ ' + list, list + '\n' + wrapped, list)
    const signature = addedRootSignature(raw, extra, '/ws')
    expect(signature).toBeDefined()
    expect(addedRootSignature(reply, extra, '/ws')).toBe(signature)
    expect(tuiDenialEvidence(signature, wrapped, digest, digest).result).toBe('pass')
    expect(screenDelta(raw, wrapped)).toBe('')
    const session = { graceful: true, exitStatus: 0, survivors: [], transcript: 'ok', truncated: false }
    const paired = (output: string) => tuiPtyPair(session, { ...session, ok: true, outputs: { list: output } }, signature, extra)
    expect(paired(wrapped).complete).toBe(true)
    for (const bad of [raw.replace(row, row.slice(0, 118) + '\n' + row.slice(118)),
      wrapped.replace('\n' + row.slice(140), ''), wrapped.replace('alias-id:', 'alias:'), wrapped.replace('read-only', 'read-write'),
      wrapped.replace(extra, extra + 'x'), wrapped.replace('1 of', '2 of')]) {
      expect(addedRootSignature(bad, extra, '/ws')).toBeUndefined()
      expect(paired(bad).complete).toBe(false)
    }
  })

  it('recognizes managed codes and optional request UUIDs, never an echo or a diagnostic suffix', () => {
    const code = '/workspace-folders: confirmation-required'
    for (const value of [code, code + ' ' + randomUUID(), code + ': Host confirmation required']) {
      expect(evaluateCommandResponse(value)).toMatchObject({
        errorCode: 'confirmation-required', classification: { hasErrorCode: true, hasError: true },
      })
      expect(tuiDenialObservation('confirmation', value, registered, fresh, digest, digest).passed).toBe(true)
    }
    expect(evaluateCommandResponse('/workspace-folders: storage-unavailable').errorCode).toBe('storage-unavailable')
    for (const value of ['confirmation-required', 'error confirmation-required', code + ':', code + ' other',
      code + '\n/workspace-folders: storage-unavailable', '/workspace-folders confirm confirmation-required']) {
      expect(tuiDenialObservation('confirmation', value, registered, fresh, digest, digest).passed).toBe(false)
    }
  })

  it('keeps measured side effects across every case selection without adding unrelated requirements', () => {
    expect(relative.check).toMatchObject({ result: 'pass', zeroSideEffect: true })
    expect(endpoint.check).toMatchObject({ result: 'fail', denialCode: 'invalid-ref', zeroSideEffect: false })
    expect(endpoint.event.result).toBe('fail')
    expect(JSON.parse(endpoint.event.actual)).toMatchObject({ before: digest, after: changed, zeroSideEffect: false })
    for (const probe of ['relative-path', 'endpoint', 'extra-argument', 'confirmation']) {
      const failed = tuiDenialObservation(probe, '', registered, '', digest, changed)
      expect(failed.check).toMatchObject({ result: 'fail', zeroSideEffect: false })
      for (const id of SUPPORTED_CASES) {
        const checks = selectTuiChecks([failed.check], id)
        expect(checks).toContainEqual(failed.check)
        expect(summarizeTuiChecks({ checks }).status).toBe('fail')
      }
    }
    const control = ['tui-command-list', 'tui-command-help', 'tui-runtime-compat-reopen', 'tui-runtime-substitute-rejected']
      .map(id => ({ id, kind: 'allow', result: 'pass' }))
    const source = { id: 'tui-source-mapping-unverified', kind: 'deny', result: 'pass', denialCode: 'unverified', zeroSideEffect: true }
    const baseline = [...control, source]
    const unmeasured = tuiDenialObservation('endpoint', '', registered, '', digest, undefined)
    expect(unmeasured.check.result).toBe('not-run')
    expect(unmeasured.check).not.toHaveProperty('zeroSideEffect')
    const inputs = [...baseline, relative.check, unmeasured.check]
    const selected = selectTuiChecks(inputs, 'ACC-HOST-023')
    expect(selected).toEqual(baseline)
    expect(summarizeTuiChecks({ checks: selected }).status).toBe('pass')
    const actual = selectTuiChecks([...baseline, relative.check, endpoint.check], 'ACC-HOST-023')
    expect(actual).toEqual([...baseline, endpoint.check])
    expect(summarizeTuiChecks({ checks: actual })).toMatchObject({ status: 'fail' })
    expect(summarizeTuiChecks({ checks: selectTuiChecks([source], 'ACC-HOST-023') }).status).toBe('blocked')
  })
})

describe('TUI replies stay attached to their submitted command', () => {
  const list = '/workspace-folders list'
  const report = 'Workspace root: /ws\n1 /extra (read-only, available) — Native write unavailable; Skills preference: off, alias-id: -\n1 of 4 additional roots. Native write checks the parent path and permissions for each file.'
  const before = list + '\n' + report
  const entered = before + '\n❯ ' + list
  const stable = 'a'.repeat(64)
  const changed = 'b'.repeat(64)

  async function submit(previous: string, command: string, typed: string, after: string, expectError = false) {
    let screen = previous
    const writes: string[] = []
    const session = {
      bytes: 0, exited: false, screen: () => screen,
      write(value: string) {
        writes.push(value)
        screen = value === '\r' ? after : typed
        session.bytes += screen.length
      },
      waitFor: async () => true,
    }
    const pending = sendTuiCommand(session, command, { expectError })
    await vi.runAllTimersAsync()
    expect(writes).toEqual([command, '\r'])
    return pending
  }

  it('rejects a borrowed historical suffix but accepts the same report newly appended after Enter', async () => {
    vi.useFakeTimers()
    try {
      const old = await submit(before, list, entered, report + '\n' + before)
      expect(old).toBe('')
      expect(commandReplyDelta('❯\n' + report, list + '\n' + report, list + '\n' + report + '\n' + report, list)).toBe('')
      const again = await submit(before, list, entered, before + '\n' + list + '\n' + report)
      expect(again).toBe(report)
      expect(tuiDenialEvidence(report, old, stable, stable).result).toBe('not-run')
      expect(tuiDenialEvidence(report, again, stable, stable).result).toBe('pass')
      const session = { graceful: true, exitStatus: 0, survivors: [], transcript: 'ok', truncated: false }
      const pair = (output: string) => tuiPtyPair(session, { ...session, ok: true, outputs: { list: output } }, report, '/extra')
      expect(pair(old).complete).toBe(false)
      expect(pair(again).complete).toBe(true)
      expect(commandReplyDelta('❯\nfooter', '❯ ' + list + '\nfooter', list + '\n' + report + '\n❯\nfooter', list)).toBe(report)
    } finally { vi.useRealTimers() }
  })

  it.each([
    ['relative-path', '/workspace-folders add relative/not-absolute', 'not-absolute'],
    ['endpoint', '/workspace-folders unknown-endpoint', 'invalid-ref'],
    ['extra-argument', '/workspace-folders add /extra --read-only extra-arg', 'missing'],
    ['confirmation', '/workspace-folders confirm forged-plan-without-interaction', 'confirmation-required'],
  ])('requires a distinct, uninterleaved %s reply before accepting a denial', async (probe, command, code) => {
    vi.useFakeTimers()
    try {
      const error = '/workspace-folders: ' + code
      const prior = command + '\n' + error
      const typed = prior + '\n❯ ' + command
      const submitted = prior + '\n' + command
      const reread = await submit(before, list, entered, entered + '\n' + report)
      const observe = (output: string, digest = stable) => tuiDenialObservation(probe, output, report, reread, stable, digest)
      const good = await submit(prior, command, typed, submitted + '\n' + error, true)
      expect(observe(good).check).toMatchObject({ result: 'pass', zeroSideEffect: true, denialCode: code })
      for (const screen of [
        prior + '\n' + error, error + '\n' + prior, submitted,
        submitted + '\n/workspace-folders add relative/different\n' + error,
        submitted + '\n❯ /add-dirs /other\n' + error, submitted + '\n' + command + '\n' + error,
        submitted + '\n' + error + '\n/status',
      ]) {
        const output = await submit(prior, command, typed, screen, true)
        expect(output).toBe('')
        expect(observe(output).check.result).toBe('not-run')
        expect(observe(output).check).not.toHaveProperty('zeroSideEffect')
        expect(observe(output, changed).check).toMatchObject({ result: 'fail', zeroSideEffect: false })
      }
      for (const suffix of [': TypeError: sample', ': ReferenceError: sample', '\nRangeError: sample', '\n    at fn (example:1)']) {
        const output = await submit(prior, command, typed, submitted + '\n' + error + suffix, true)
        expect(evaluateCommandResponse(output, { latest: true })).toMatchObject({ shapeOk: false, isError: false })
        expect(observe(output).passed).toBe(false)
        expect(observe(output).check.result).toBe('fail')
      }
    } finally { vi.useRealTimers() }
  })

  it('recognizes literal help examples and the diagnostics heading without accepting an intervening input', () => {
    const help = '/workspace-folders help'
    const usage = '/workspace-folders — additional workspace roots of this session\n  /workspace-folders list\n  /workspace-folders remove <n|path>'
    const diag = '/workspace-folders isolate-profiles'
    const title = diag + ' — pnpm import isolation for the DSH home'
    expect(observedCommandHelp(commandReplyDelta('', help, help + '\n' + usage, help))).toBe(true)
    expect(commandReplyDelta('', diag, diag + '\n' + title, diag)).toBe(title)
    for (const command of [help, diag, '/status', '/settings', '/lang no-such-cert-locale', '/workspace-folders add /extra']) {
      expect(commandReplyDelta('', command, command + '\n/other\n' + title, command)).toBe('')
      expect(commandReplyDelta('', command, title, command)).toBe('')
    }
  })
})

describe.each(['ordinary', 'Native', 'Enhanced'])('%s adjacent denial reports', mode => {
  const stable = 'a'.repeat(64)
  const list = '/workspace-folders list'
  const ordinary = mode === 'ordinary'
  const message = '/workspace-folders: invalid-ref' + (ordinary ? ': unknown command' : '')
  const row: RootStatus = {
    id: 'fixture' as RootStatus['id'], path: '/extra', access: 'read-only',
    addedAt: '2026-12-31T00:00:00.000Z', state: 'available',
  }
  const count = (n: number) => n + ' of 4 additional roots. ' + mode + ' write checks the parent path and permissions for each file.'
  const empty = ordinary ? renderRootsReport('/ws', [], undefined, 4) : [
    'Workspace root: /ws', 'No additional roots. Use /workspace-folders add <absolute path>.', count(0),
  ].join('\n')
  const one = ordinary ? renderRootsReport('/ws', [row], undefined, 4) : [
    'Workspace root: /ws', '  1 /extra (read-only, available) — ' + mode + ' write unavailable; Skills preference: off, alias-id: -', count(1),
  ].join('\n')
  const other = one.replace('/extra', '/other')
  const truncated = empty.slice(0, -1)
  const reread = (report: string) => commandReplyDelta('', '❯ ' + list, list + '\n' + report, list)
  const observe = (previous: string, current: string) =>
    tuiDenialObservation('endpoint', message, previous, reread(current), stable, stable)

  it('compares empty, populated and changed reports and retains observed failures in every case', () => {
    expect(empty.split('\n')).toHaveLength(ordinary ? 2 : 3)
    expect(observedInitialList(empty, '/ws')).toBe(true)
    expect(addedRootSignature(empty, '/extra', '/ws')).toBeUndefined()
    expect(addedRootSignature(one, '/extra', '/ws')).toBeDefined()
    for (const unchanged of [empty, one]) {
      expect(observe(unchanged, unchanged).check).toMatchObject({ result: 'pass', zeroSideEffect: true })
    }
    for (const [previous, current] of [[one, empty], [empty, one], [one, other], [one, one.replace('read-only', 'read-write')]] as const) {
      const { check, event } = observe(previous, current)
      expect(check).toMatchObject({ result: 'fail', denialCode: 'invalid-ref', zeroSideEffect: false })
      expect(event.result).toBe('fail')
      const detail = JSON.parse(event.actual)
      expect(detail.before).toBe(detail.after)
      expect(detail.registered).not.toBe(detail.reread)
      expect(detail.zeroSideEffect).toBe(false)
      for (const id of SUPPORTED_CASES) {
        const checks = selectTuiChecks([check], id)
        expect(checks).toContainEqual(check)
        expect(summarizeTuiChecks({ checks }).status).toBe('fail')
      }
    }
  })

  it('compares stored rows across the configured limit in both directions and on reopen', () => {
    const atLimit = one.replace('1 of 4', '1 of 1')
    const over = ordinary ? renderRootsReport('/ws', [row, { ...row, path: '/other' }], undefined, 1)
      : [atLimit.split('\n')[0], atLimit.split('\n')[1], atLimit.split('\n')[1].replace('1 /extra', '2 /other'),
        count(2).replace('2 of 4', '2 of 1')].join('\n')
    const warning = 'Warning: the store exceeds the configured limit of 1; every stored root stays granted, only new adds are refused.'
    const second = { ok: true, graceful: true, exitStatus: 0, survivors: [], truncated: false, transcript: 'ok' }
    const registered = addedRootSignature(atLimit, '/extra', '/ws')
    const reopen = (list: string) => tuiPtyPair(second, { ...second, outputs: { list: reread(list) } }, registered, '/extra')
    expect(reopen(atLimit).complete).toBe(true)
    const pair = reopen(over)
    expect(pair).toMatchObject({ complete: false, persisted: false, report: { result: 'fail' } })
    const replay = tuiReopenObservation(pair, true, second, stable)
    expect(replay.event.result).toBe('fail')
    expect(replay.check.result).toBe('fail')
    const next = tuiDenialSequence(reread(atLimit))
    const endpoint = next('endpoint', message, reread(over), stable, stable)
    const back = next('extra-argument', '/workspace-folders: missing', reread(atLimit), stable, stable)
    for (const result of [endpoint, back]) {
      expect(result.check).toMatchObject({ result: 'fail', zeroSideEffect: false })
      expect(result.event.result).toBe('fail')
      const detail = JSON.parse(result.event.actual)
      expect(detail.before).toBe(detail.after)
      expect(detail.registered).not.toBe(detail.reread)
    }
    expect(endpoint.evidence.reread).toBe(back.evidence.registered)
    for (const id of SUPPORTED_CASES) {
      const checks = selectTuiChecks([endpoint.check, back.check], id)
      expect(checks).toEqual(expect.arrayContaining([endpoint.check, back.check]))
      expect(summarizeTuiChecks({ checks }).status).toBe('fail')
    }
    for (const valid of [atLimit, over, one.replace('1 of 4', '1 of 64'), over.replace('/other', '/changed')]) {
      expect(observe(valid, valid).check).toMatchObject({ result: 'pass', zeroSideEffect: true })
    }
    expect(observe(over, over.replace('/other', '/changed')).check.result).toBe('fail')
    const misplaced = ordinary ? over.replace(warning + '\n', '') : over.replace('2 of 1', warning + '\n2 of 1')
    for (const invalid of [over.slice(0, -1), over.split('\n').filter(line => !line.includes('/other')).join('\n'),
      misplaced, one.replace('1 of 4', '1 of 0'), one.replace('1 of 4', '1 of 65')]) {
      expect(reopen(invalid).report.result).toBe('not-run')
      const adjacent = tuiDenialSequence(atLimit)
      for (const reply of [invalid, atLimit]) {
        const missing = adjacent('endpoint', message, reread(reply), stable, stable)
        expect(missing.check.result).toBe('not-run')
        expect(missing.check).not.toHaveProperty('zeroSideEffect')
      }
    }
    if (ordinary) {
      const inspection = over.replace('every stored root stays granted, only new adds are refused.',
        'registered roots are shown for inspection only.').replace('Writable', 'Registered access only. Additional-root execution is unavailable.\nWritable')
      expect(observe(inspection, inspection).check.result).toBe('pass')
      expect(observe(over, inspection).check.result).toBe('fail')
      expect(rootsReportSignature(inspection.replace('registered roots are shown for inspection only.', 'every stored root stays granted, only new adds are refused.'))).toBeUndefined()
    }
  })

  it('never borrows the initial registration across an empty or incomplete reread', () => {
    const next = tuiDenialSequence(one)
    const call = (data: string) => next('endpoint', message, reread(data), stable, stable).check.result
    expect([one, empty, empty, one, truncated, other, other].map(call)).toEqual([
      'pass', 'fail', 'pass', 'fail', 'not-run', 'not-run', 'pass',
    ])
  })

  it('does not infer a change or a stable state from a partial, mixed or contradictory report', () => {
    const partial = one.split('\n').slice(0, 2).join('\n')
    const malformed = [
      truncated, partial, one.replace('1 of 4', '2 of 4'), one.replace('1 /extra', '2 /extra'),
      one.replace(' (read-only', ' (invalid-mode'), empty + '\n' + one, one + '\n' + empty,
      empty.split('\n')[0] + '\nRoot registry unavailable: no store',
      ordinary ? empty + '\n0 of 4 additional roots.' : empty.replace('0 of', '1 of'),
      ordinary ? one.replace('0 of 1.', '0 of 2.') : one.replace(mode, 'Other'),
    ]
    for (const incomplete of malformed) {
      expect(rootsReportSignature(incomplete)).toBeUndefined()
      for (const observation of [observe(one, incomplete), observe(incomplete, empty)]) {
        expect(observation.check.result).toBe('not-run')
        expect(observation.check).not.toHaveProperty('zeroSideEffect')
      }
      expect(tuiDenialEvidence(incomplete, empty, stable, 'b'.repeat(64)).result).toBe('fail')
    }
  })
})

describe('TUI execution and writable summary evidence', () => {
  const row: RootStatus = {
    id: 'fixture' as RootStatus['id'], path: '/extra', access: 'read-only',
    addedAt: '2026-12-31T00:00:00.000Z', state: 'available',
  }
  const stable = 'a'.repeat(64)
  const ordinary = renderRootsReport('/ws', [row], undefined, 4, 'read-only')
  const notice = 'Registered access only. Additional-root execution is unavailable.'
  const disabled = ordinary.replace('Writable additional', notice + '\nWritable additional')
  const conflict = ordinary.replace('0 of 1.', '1 of 1.')
  const code = '/workspace-folders: invalid-ref: unknown command'
  const session = { graceful: true, exitStatus: 0, survivors: [], transcript: 'ok', truncated: false }
  const reopen = (baseline: string, list: string, archived = true) => {
    const second = { ...session, ok: true, outputs: { list } }
    const pair = tuiPtyPair(session, second, addedRootSignature(baseline, '/extra', '/ws'), '/extra')
    return { pair, ...tuiReopenObservation(pair, archived, second, stable) }
  }
  const read = (text: string) => commandReplyDelta('', '❯ /workspace-folders list', '/workspace-folders list\n' + text, '/workspace-folders list')

  it('keeps every ordinary report field and propagates execution changes through adjacent denials and reopen', () => {
    const signature = addedRootSignature(ordinary, '/extra', '/ws')
    expect(signature).toBe(ordinary.replace('  1 /', '1 /'))
    expect(rootsReportSignature(disabled)).toContain(notice)
    expect(addedRootSignature(disabled, '/extra', '/ws')).toBeUndefined()
    expect(reopen(ordinary, ordinary).check.result).toBe('pass')
    expect(reopen(ordinary, ordinary, false).check.result).toBe('not-run')
    for (const changed of [disabled, conflict, ordinary.replace(' under the current mode', ''),
      ordinary.replace('1 of 4', '1 of 5'), ordinary.replace('/ws', '/other'),
      renderRootsReport('/ws', [{ ...row, alias: 'alias' }], undefined, 4, 'read-only'),
      renderRootsReport('/ws', [{ ...row, aliasId: 'fixture', skillsEnabled: true }], undefined, 4, 'read-only'),
      renderRootsReport('/ws', [{ ...row, state: 'missing', detail: 'missing' }], undefined, 4, 'read-only')]) {
      const observe = tuiDenialSequence(read(ordinary))
      const control = observe('relative-path', '/workspace-folders: not-absolute', read(ordinary), stable, stable)
      expect(control.check.result).toBe('pass')
      const changedRead = observe('endpoint', code, read(changed), stable, stable)
      expect(changedRead.check).toMatchObject({ result: 'fail', denialCode: 'invalid-ref', zeroSideEffect: false })
      expect(changedRead.event.result).toBe('fail')
      const detail = JSON.parse(changedRead.event.actual)
      expect(detail.registered).not.toBe(detail.reread)
      expect(detail.before).toBe(detail.after)
      expect(observe('extra-argument', '/workspace-folders: missing', read(ordinary), stable, stable).check.result).toBe('fail')
      const again = reopen(ordinary, read(changed))
      expect(again.pair).toMatchObject({ complete: false, persisted: false, report: { result: 'fail' } })
      expect(again.check.result).toBe('fail')
      expect(again.event.result).toBe('fail')
      expect(JSON.parse(again.event.actual).pair.report.reread).toBe(detail.reread)
      expect(reopen(ordinary, read(changed), false).check.result).toBe('fail')
      for (const id of SUPPORTED_CASES) {
        const checks = selectTuiChecks([control.check, changedRead.check], id)
        expect(checks).toContainEqual(changedRead.check)
        expect(summarizeTuiChecks({ checks }).status).toBe('fail')
      }
    }
  })

  it('validates writable totals from access, state, inherited mode and withheld count', () => {
    const inherited: RootStatus = { ...row, access: 'inherit' }
    const fixed: RootStatus = { ...row, path: '/fixed', access: 'read-write' }
    const gone: RootStatus = { ...fixed, path: '/gone', state: 'missing', detail: 'gone' }
    const rows = [row, inherited, { ...inherited, path: '/second' }, fixed, gone]
    const available = renderRootsReport('/ws', rows, undefined, 6)
    const limited = renderRootsReport('/ws', rows, undefined, 6, 'read-only')
    const overLimit = renderRootsReport('/ws', rows, undefined, 4)
    for (const real of [available, limited, overLimit, disabled]) expect(rootsReportSignature(real)).toBeDefined()
    for (const impossible of [conflict, disabled.replace('0 of 1.', '1 of 1.'),
      available.replace('3 of 5.', '1 of 5.'), limited.replace('1 of 5.', '2 of 5.'),
      limited.replace('1 of 5.', '0 of 5.'), limited.replace('1 root(s)', '2 root(s)'),
      overLimit.replace('only new adds are refused.', 'unknown')]) {
      expect(rootsReportSignature(impossible)).toBeUndefined()
      const repeated = tuiDenialObservation('endpoint', code, impossible, impossible, stable, stable)
      expect(repeated.check.result).toBe('not-run')
      expect(repeated.check).not.toHaveProperty('zeroSideEffect')
      expect(reopen(impossible, impossible).pair.complete).toBe(false)
    }
  })

  it('does not reconstruct clipped footers or silently discard duplicated or mixed fields', () => {
    const countOnly = ordinary.split('\n').slice(0, -1).join('\n')
    for (const partial of [countOnly, countOnly + '\n' + notice, ordinary.slice(0, -1),
      disabled.replace(notice, notice + '\n' + notice), ordinary + '\nWritable additional roots: 0 of 1.',
      ordinary.replace('0 of 1.', '0 of 2.'), ordinary + '\n' + notice]) {
      expect(rootsReportSignature(partial)).toBeUndefined()
      const observe = tuiDenialSequence(ordinary)
      for (const current of [partial, ordinary]) {
        const missing = observe('endpoint', code, current, stable, stable)
        expect(missing.check.result).toBe('not-run')
        expect(missing.check).not.toHaveProperty('zeroSideEffect')
      }
      expect(reopen(ordinary, partial).check.result).toBe('not-run')
      expect(reopen(ordinary, partial).pair.complete).toBe(false)
      expect(tuiDenialEvidence(ordinary, partial, stable, 'b'.repeat(64)).result).toBe('fail')
    }
  })

  it.each(['Native', 'Enhanced'])('retains all %s managed row and execution fields', mode => {
    const full = [
      'Workspace root: /ws',
      '  1 /extra (read-only, available) — ' + mode + ' write unavailable; Skills preference: off, alias-id: -',
      '1 of 4 additional roots. ' + mode + ' write checks the parent path and permissions for each file.',
    ].join('\n')
    expect(reopen(full, full).pair.complete).toBe(true)
    for (const other of [full.replace('write unavailable', 'write available'), full.replace('available)', 'missing)'),
      full.replace('off,', 'on,'), full.replace('alias-id: -', 'alias-id: fixture'),
      full.replaceAll(mode, mode === 'Native' ? 'Enhanced' : 'Native')]) {
      expect(tuiDenialObservation('endpoint', code, full, other, stable, stable).check.result).toBe('fail')
      expect(reopen(full, other).check.result).toBe('fail')
    }
    const contradiction = full.replace('write unavailable', 'write available')
    expect(rootsReportSignature(contradiction)).toBeUndefined()
    expect(tuiDenialEvidence(contradiction, contradiction, stable, stable).result).toBe('not-run')
  })
})
