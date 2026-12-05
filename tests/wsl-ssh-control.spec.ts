/** WSL Bridge private Helper I/O — synthetic child with official peer frames, no network. */
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { openWslSshControl, wslSshSessionArgs } from '../src/remote/initiator/wsl-ssh-control.ts'
import { classifyInstallation, SUPPORTED_SSH_RELEASES } from '../src/compat/dsh-version.ts'

let protocol: typeof import('@deepseek-ai/dsh-ssh/protocol')
let schemas: typeof import('@deepseek-ai/dsh-ssh/schemas')

const DIGEST = 'a'.repeat(64)
const SSH = '/usr/bin/ssh'
const OPTIONS = {
  ssh: SSH, alias: 'dsh-w5-product', node: '/opt/node/bin/node', helper: '/home/w5product/.dsh-helper/0.2.3-alpha.2/helper-entry.mjs',
  digest: DIGEST, workspace: '/home/w5product/workspace', platform: 'linux' as const,
}
const HELLO = {
  protocol: 3, hash: DIGEST, kind: 'node-script', platform: 'linux',
  nodeVersion: 'v24.22.3', executable: '/opt/node/bin/node', root: '/home/w5product/.dsh-helper/0.2.3-alpha.2', workspace: '/home/w5product/workspace',
}

type FakeChild = EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

const makeChild = (): FakeChild => {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => { queueMicrotask(() => child.emit('close', 0, null)); return true })
  return child
}

const makeSession = (handler?: (method: string, params: unknown) => Promise<unknown>, onLoss?: () => void) => {
  const child = makeChild()
  const server = new protocol.SshRpcPeer(child.stdin, child.stdout, 64 * 1024 * 1024, 128, handler)
  const start = vi.fn((_file: string, _args: string[]) => child as never)
  const session = openWslSshControl(OPTIONS, protocol, schemas, start, onLoss)
  return { child, server, session, start }
}

describe.skipIf(!(SUPPORTED_SSH_RELEASES as readonly string[]).includes(classifyInstallation().release ?? ''))('openWslSshControl', () => {
  beforeAll(async () => {
    protocol = await import('@deepseek-ai/dsh-ssh/protocol')
    schemas = await import('@deepseek-ai/dsh-ssh/schemas')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('pins the guest ssh binary and never asks OpenSSH to forward or multiplex', async () => {
    const calls: string[] = []
    const { child, session, start } = makeSession(async method => {
      calls.push(method)
      return method === 'hello' ? { ...HELLO } : null
    })
    try {
      expect(start).toHaveBeenCalledExactlyOnceWith(SSH, expect.any(Array))
      const argv = start.mock.calls[0]![1] as string[]
      expect(argv.slice(0, 2)).toEqual(['-T', '-o'])
      for (const option of ['BatchMode=yes', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no',
        'StrictHostKeyChecking=yes', 'KnownHostsCommand=none', 'VerifyHostKeyDNS=no', 'ForwardAgent=no',
        'ClearAllForwardings=yes', 'UpdateHostKeys=no', 'PermitLocalCommand=no', 'RemoteCommand=none',
        'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no']) {
        expect(argv).toContain(option)
      }
      expect(argv).not.toContain('-L')
      expect(argv).not.toContain('-R')
      expect(argv).not.toContain('-M')
      expect(argv).not.toContain('-S')
      expect(argv[argv.length - 2]).toBe(OPTIONS.alias)
      expect(argv[argv.length - 1]).toContain("'/opt/node/bin/node'")
      expect(argv[argv.length - 1]).toContain(OPTIONS.helper)
      const hello = await session.ready
      expect(hello).toMatchObject({ hash: DIGEST, executable: OPTIONS.node, workspace: OPTIONS.workspace, platform: 'linux' })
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

  it('carries each stream on a dedicated direct relay command under the verified Helper root', async () => {
    const { child, session, start } = makeSession(async method => method === 'hello' ? { ...HELLO } : null)
    const relay = makeChild()
    start.mockImplementation(((_file: string, args: string[]) => {
      if (args.includes(OPTIONS.alias)) return relay as never
      return child as never
    }) as never)
    try {
      await session.ready
      const controller = new AbortController()
      const pending = session.connectStream({ path: `${HELLO.root}/stdout`, capability: 'c'.repeat(64) }, controller.signal)
      await expect.poll(() => start.mock.calls.length).toBe(2)
      // The relay exists before authentication; a caller abort or the fake
      // child's missing TLS peer settles it without a forwarding error.
      controller.abort(new Error('cancelled'))
      await expect(pending).rejects.toThrow(/cancelled|SSH stream authentication failed/u)
      const relayArgv = start.mock.calls[1]![1] as string[]
      expect(relayArgv).toContain('ClearAllForwardings=yes')
      expect(relayArgv).not.toContain('-L')
      const command = relayArgv[relayArgv.length - 1]!
      expect(command).toContain("'/opt/node/bin/node'")
      expect(command.endsWith("'/home/w5product/.dsh-helper/0.2.3-alpha.2/stdout'")).toBe(true)
      expect(relay.kill).toHaveBeenCalled()
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('refuses stream endpoints outside the Helper root or with a bad capability before spawning a relay', async () => {
    const { session, start } = makeSession(async method => method === 'hello' ? { ...HELLO } : null)
    try {
      await session.ready
      await expect(session.connectStream({ path: `${HELLO.root}/../x.sock`, capability: 'c'.repeat(64) })).rejects.toThrow('invalid stream path')
      await expect(session.connectStream({ path: '/other/x.sock', capability: 'c'.repeat(64) })).rejects.toThrow('invalid stream path')
      await expect(session.connectStream({ path: `${HELLO.root}/x.sock`, capability: 'not-hex' })).rejects.toThrow('invalid stream capability')
      expect(start).toHaveBeenCalledTimes(1)
    } finally {
      await session.dispose().catch(() => {})
    }
  })

  it('refuses a mismatched Helper identity before any user RPC', async () => {
    const calls: string[] = []
    const { session } = makeSession(async method => {
      calls.push(method)
      return method === 'hello' ? { ...HELLO, platform: 'darwin' } : null
    })
    try {
      await expect(session.ready).rejects.toThrow('WSL Bridge Helper identity mismatch')
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('WSL Bridge Helper')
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
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('WSL Bridge Helper disconnected; remote outcomes and cleanup are unknown')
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
      await expect(session.request('heartbeat', {}, z.null())).rejects.toThrow('WSL Bridge Helper disconnected; remote outcomes and cleanup are unknown')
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
      await expect(session.dispose()).rejects.toThrow('WSL Bridge Helper did not acknowledge close; remote cleanup is unknown')
      expect(onLoss).toHaveBeenCalled()
      expect(child.kill).toHaveBeenCalled()
    } finally {
      await session.dispose().catch(() => {})
    }
  }, 8_000)

  it('validates the managed alias before building any session argv', () => {
    expect(wslSshSessionArgs('dsh-abc_DEF-1')).toContain('dsh-abc_DEF-1')
    for (const alias of ['', '-dsh', 'a b', 'a\nb', 'a;b']) {
      expect(() => wslSshSessionArgs(alias)).toThrow('Invalid SSH alias')
    }
  })
})
