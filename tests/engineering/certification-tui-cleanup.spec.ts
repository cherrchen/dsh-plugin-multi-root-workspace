import { describe, expect, it, vi } from 'vitest'
import {
  addedRootSignature,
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
    const full = [header, row, count].join('\n')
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
