/** Windows OpenSSH Helper control transport — synthetic child with official peer frames, no network. */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { openWindowsOpenSshControl } from '../src/remote/initiator/windows-openssh-control.ts'
import { classifyInstallation, SUPPORTED_SSH_RELEASES } from '../src/compat/dsh-version.ts'

let protocol: typeof import('@deepseek-ai/dsh-ssh/protocol')
let schemas: typeof import('@deepseek-ai/dsh-ssh/schemas')

const DIGEST = 'a'.repeat(64)
const OPTIONS = {
  config: 'C:\\fixture\\config', alias: 'ci', node: '/usr/bin/node', helper: '/h.mjs',
  digest: DIGEST, workspace: '/srv/app', platform: 'linux' as const, fixture: true,
}
const HELLO = {
  protocol: 3, hash: DIGEST, kind: 'node-script', platform: 'linux',
  nodeVersion: 'v24.22.3', executable: '/usr/bin/node', root: '/h', workspace: '/srv/app',
}

type FakeChild = EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

const makeSession = (handler?: (method: string, params: unknown) => Promise<unknown>, onLoss?: () => void) => {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => { queueMicrotask(() => child.emit('close', 0, null)); return true })
  const server = new protocol.SshRpcPeer(child.stdin, child.stdout, 64 * 1024 * 1024, 128, handler)
  const start = vi.fn(() => child as never)
  const session = openWindowsOpenSshControl(OPTIONS, protocol, schemas, start, onLoss)
  return { child, server, session, start }
}

describe.skipIf(!(SUPPORTED_SSH_RELEASES as readonly string[]).includes(classifyInstallation().release ?? ''))('openWindowsOpenSshControl', () => {
  beforeAll(async () => {
    protocol = await import('@deepseek-ai/dsh-ssh/protocol')
    schemas = await import('@deepseek-ai/dsh-ssh/schemas')
  })
  beforeEach(() => { vi.stubEnv('SystemRoot', 'C:\\Windows') })
  afterEach(() => { vi.unstubAllEnvs() })

  it('runs hello, heartbeat and close over the official protocol on a dedicated control channel', async () => {
    const calls: string[] = []
    const { child, session, start } = makeSession(async method => {
      calls.push(method)
      return method === 'hello' ? { ...HELLO } : null
    })
    try {
      expect(start).toHaveBeenCalledExactlyOnceWith('C:\\Windows\\System32\\OpenSSH\\ssh.exe', expect.any(Array))
      const argv = start.mock.calls[0]![1] as string[]
      expect(argv.slice(0, 6)).toEqual(['-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityFile=none'])
      for (const option of ['ControlMaster=no', 'ControlPath=none', 'ControlPersist=no', 'BatchMode=yes', 'ClearAllForwardings=yes']) {
        expect(argv).toContain(option)
      }
      expect(argv[argv.indexOf('-F') + 1]).toBe('C:\\fixture\\config')
      expect(argv[argv.length - 2]).toBe('ci')
      const hello = await session.ready
      expect(hello).toMatchObject({ hash: DIGEST, executable: '/usr/bin/node', workspace: '/srv/app', platform: 'linux' })
      expect(await session.request('heartbeat', {}, z.null())).toBeNull()
      expect(calls).toEqual(['hello', 'heartbeat'])
      await session.dispose()
      await session.dispose()
      expect(calls).toEqual(['hello', 'heartbeat', 'close'])
      expect(child.kill).toHaveBeenCalled()
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('refuses stream endpoints outside the Helper root or with a bad capability before spawning a relay', async () => {
    const { session, start } = makeSession(async method => method === 'hello' ? { ...HELLO } : null)
    try {
      await session.ready
      await expect(session.connectStream({ path: '/h/../x.sock', capability: 'c'.repeat(64) })).rejects.toThrow('invalid stream path')
      await expect(session.connectStream({ path: '/other/x.sock', capability: 'c'.repeat(64) })).rejects.toThrow('invalid stream path')
      await expect(session.connectStream({ path: '/h/x.sock', capability: 'not-hex' })).rejects.toThrow('invalid stream capability')
      expect(start).toHaveBeenCalledTimes(1)
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('refuses a mismatched Helper identity before any user RPC', async () => {
    const calls: string[] = []
    const { session } = makeSession(async method => {
      calls.push(method)
      return method === 'hello' ? { ...HELLO, hash: 'b'.repeat(64) } : null
    })
    try {
      await expect(session.ready).rejects.toThrow('Windows SSH Helper identity mismatch')
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('Windows SSH Helper')
      expect(calls).toEqual(['hello'])
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('rejects pending and subsequent RPCs with a fixed error when the child closes', async () => {
    const entered = Promise.withResolvers<void>()
    const { child, session } = makeSession(async method => {
      if (method === 'hello') return { ...HELLO }
      entered.resolve()
      return new Promise(() => {})
    })
    try {
      await session.ready
      const pending = session.request('heartbeat', {}, z.null(), undefined, true)
      const settled = expect(pending).rejects.toThrow('SSH operation cancelled')
      await entered.promise
      child.emit('close', 1, null)
      await settled
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('Windows SSH Helper disconnected; remote outcomes and cleanup are unknown')
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('bounds a user request waiting on the handshake when its signal aborts', async () => {
    const { child, session } = makeSession(async () => new Promise(() => {}))
    try {
      const controller = new AbortController()
      const pending = session.request('heartbeat', {}, z.null(), controller.signal)
      const settled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      controller.abort()
      await settled
      child.emit('close', 1, null)
      await expect(session.dispose()).rejects.toThrow(/remote outcomes and cleanup are unknown/)
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('rejects a pre-aborted stream connect without spawning a relay', async () => {
    const { child, session, start } = makeSession(async () => new Promise(() => {}))
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(session.connectStream({ path: '/h/x.sock', capability: 'c'.repeat(64) }, controller.signal))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(start).toHaveBeenCalledTimes(1)
      child.emit('close', 1, null)
      await expect(session.dispose()).rejects.toThrow(/remote outcomes and cleanup are unknown/)
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('reports generation loss when stdout EOFs while the control child is still running', async () => {
    const onLoss = vi.fn()
    const { child, session } = makeSession(async method => method === 'hello' ? { ...HELLO } : null, onLoss)
    try {
      await session.ready
      child.stdout.end()
      await expect.poll(() => onLoss.mock.calls.length).toBe(1)
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('Windows SSH Helper disconnected; remote outcomes and cleanup are unknown')
      expect(child.kill).toHaveBeenCalled()
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('rejects a close that never acknowledges and still invalidates the generation locally', async () => {
    const onLoss = vi.fn()
    const { child, session } = makeSession(async method => {
      if (method === 'hello') return { ...HELLO }
      return new Promise(() => {})
    }, onLoss)
    try {
      await session.ready
      await expect(session.dispose()).rejects.toThrow('Windows SSH Helper did not acknowledge close; remote cleanup is unknown')
      expect(onLoss).toHaveBeenCalled()
      expect(child.kill).toHaveBeenCalled()
    } finally {
      await session.dispose().catch(() => {})
    }
  }, 8_000)

})
