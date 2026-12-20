/** Confine and spawn on one guest Helper generation. Tickets are single-use. */
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { fail, ok, type Budget, type Hash, type Id } from '@dsh-plugin-multi-root-workspace/application/ports'
import { normalizedAbsolutePath, PROBE_SCRIPT, type TrustedSshHelperSession, type TrustedSshHelperOutputListener } from './ssh-helper.ts'
import { check, row, timed, token, type GuestChannel, type GuestEndpoint } from './wsl-channel.ts'

export async function guestHelper(
  channel: GuestChannel, e: GuestEndpoint, expectedDigest: Hash, budget: Budget,
): Promise<TrustedSshHelperSession> {
  check(e.helper?.protocol === 3 && normalizedAbsolutePath(e.nodePath) && normalizedAbsolutePath(e.path))
  const node = e.nodePath
  const opened = await channel.call('helper.open', {
    environmentId: e.environmentId, workspace: e.path, expectedDigest,
  }, timed(budget), 'token generation hello')
  const id = token(opened.token)
  const generation = token(opened.generation)
  const hello = row(opened.hello)
  check(hello.workspace === e.path && hello.platform === e.platform && hello.protocol === 3)
  let disposed = false
  const current = () => !disposed && channel.live() ? generation : ''
  const confine = async (argv: readonly string[], mode: 'read-only' | 'workspace-write', signal: AbortSignal) => {
    check(current())
    const answer = await channel.call('helper.confine', {
      token: id, argv, policy: { mode, workspaceRoot: e.path, sessionId: e.origin.session },
    }, signal, 'ticket argv enforcement')
    check(answer.enforcement === 'full' && Array.isArray(answer.argv) && answer.argv.length > 0 && answer.argv.length <= 128
      && answer.argv.every(part => typeof part === 'string' && !part.includes('\0') && part.length <= 4096))
    return { ticket: token(answer.ticket), argv: Object.freeze(answer.argv as string[]) }
  }
  const start = async (proof: Awaited<ReturnType<typeof confine>>, cwd: string, signal: AbortSignal,
    env?: Readonly<Record<string, string>>, graceMs = 500) => {
    check(current())
    const collect = { maxBytes: 131072 }
    const answer = await channel.call('helper.spawn', {
      token: id, ticket: proof.ticket,
      spec: { argv: proof.argv, cwd, graceMs, ...(env ? { env } : {}), stdio: { stdin: 'ignore', stdout: collect, stderr: collect } },
    }, signal, 'process')
    return token(answer.process)
  }
  const control = async (process: string, op: 'terminate' | 'dispose') => {
    try { await channel.call('process.' + op, { token: process }, AbortSignal.timeout(3000), 'ok') }
    catch { channel.close() }
  }
  const collect = async (process: string, signal: AbortSignal, emit: TrustedSshHelperOutputListener) => {
    const result = await channel.call('process.done', { token: process }, signal, 'exitCode signal')
    const { exitCode, signal: killed } = result
    check((exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode)))
      && (killed === null || (typeof killed === 'string' && /^SIG[A-Z0-9]{1,16}$/u.test(killed))))
    for (const stream of ['stdout', 'stderr'] as const) {
      let cursor = 0
      let text = ''
      for (;;) {
        const part = await channel.call('process.output', { token: process, stream, cursor }, signal, 'text nextCursor done totalBytes lossy')
        check(typeof part.text === 'string' && part.text.length <= 65536 && part.nextCursor === cursor + part.text.length
          && typeof part.done === 'boolean' && (part.done || part.text.length > 0) && part.lossy === false
          && Number.isSafeInteger(part.totalBytes) && typeof part.totalBytes === 'number' && part.totalBytes >= 0)
        cursor += part.text.length
        check(cursor <= 131072)
        text += part.text
        if (part.done) break
      }
      if (text.length) emit(stream, Buffer.from(text))
    }
    return { exitCode, signal: killed }
  }
  const probe: TrustedSshHelperSession['probe'] = async (path, b) => {
    let process: string | undefined
    try {
      check(normalizedAbsolutePath(path) && (e.path === '/' || path === e.path || path.startsWith(e.path + '/')))
      const signal = timed(b)
      const proof = await confine([node, '-e', PROBE_SCRIPT, path], 'read-only', signal)
      process = await start(proof, e.path, signal)
      check((await channel.call('process.started', { token: process }, signal, 'started')).started === true)
      let stdout = ''
      const result = await collect(process, signal, (stream, data) => {
        check(stream === 'stdout' && data.byteLength < 32768)
        stdout = Buffer.from(data).toString('utf8')
      })
      const value = row(JSON.parse(stdout), 'dev ino isDirectory real')
      check(current() && result.exitCode === 0 && !result.signal && value.real === path && value.isDirectory === true
        && typeof value.dev === 'string' && typeof value.ino === 'string' && /^\d{1,20}$/u.test(value.dev) && /^\d{1,20}$/u.test(value.ino))
      return ok({ kind: 'object', value: `${value.dev}:${value.ino}` })
    } catch { return fail('endpoint-withheld', 'guest directory proof failed') }
    finally { if (process) await control(process, 'dispose') }
  }
  let ticket: Awaited<ReturnType<typeof confine>> | undefined
  return {
    generation, currentGeneration: current, protocol: 3, digest: e.helper.sha256, probe,
    async confine(argv, policy, signal) {
      check(policy.workspaceRoot === e.path && policy.sessionId === e.origin.session && current())
      ticket = undefined
      const proof = await confine(argv, policy.mode, AbortSignal.any([signal, AbortSignal.timeout(30000)]))
      ticket = proof
      return { argv: proof.argv, enforcement: 'full' }
    },
    async spawn(request, b) {
      const proof = ticket
      ticket = undefined
      const cwd = posix.join(e.path, request.cwdRelative)
      if (!proof || proof.argv !== request.argv || request.configVersion !== e.configVersion || request.environmentId !== e.environmentId
        || request.rootId !== e.rootId || !normalizedAbsolutePath(cwd)
        || (e.path !== '/' && cwd !== e.path && !cwd.startsWith(e.path + '/'))) return fail('admission-changed', 'guest ticket mismatch')
      try {
        const process = await start(proof, cwd, timed(b), request.env, request.graceMs)
        const listeners = new Set<TrustedSshHelperOutputListener>()
        const started = channel.call('process.started', { token: process }, timed(b), 'started')
          .then(value => { check(value.started === true); return ok(true as const) })
          .catch(() => fail('connection-lost', 'guest start acknowledgement lost'))
        const exited = started.then(async result => {
          check(result.ok)
          return ok(await collect(process, AbortSignal.timeout(request.timeoutMs + 60000), (stream, bytes) => {
            for (const emit of listeners) emit(stream, bytes)
          }))
        }).catch(() => fail('connection-lost', 'guest exit acknowledgement lost'))
        return ok({
          reconcileId: randomUUID() as Id, started, exited,
          onOutput(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
          terminate() { void control(process, 'terminate') },
          async waitForExit(timeoutMs) {
            try {
              return (await channel.call('process.wait', { token: process, timeoutMs }, AbortSignal.timeout(timeoutMs + 1000), 'exited')).exited === true
            } catch { return false }
          },
          async dispose() { listeners.clear(); await control(process, 'dispose') },
        })
      } catch { return fail('connection-lost', 'guest spawn acknowledgement lost') }
    },
    async dispose() {
      disposed = true
      ticket = undefined
      try { await channel.call('helper.dispose', { token: id }, AbortSignal.timeout(3000), 'ok') }
      catch { channel.close() }
    },
  }
}
