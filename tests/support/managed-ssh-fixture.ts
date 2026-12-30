/** Private SSH boundary, development only. The provider, lifecycle, Session,
 * installer observations and Authority transport are fixtures. No deployment
 * credentials or remote I/O. The Host facade itself is the production code. */
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { onTestFinished, vi } from 'vitest'
import { fail, ok, type Budget, type ExecutionProjection, type Invocation, type Origin, type RemoteGrantRecord, type Result, type SshAdmission } from '@dsh-plugin-multi-root-workspace/application/ports'
import * as bootstrap from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import * as installed from '../../src/production/installed-authority.ts'
import { productionIdentity } from '../../src/production/identity.ts'
import * as root from '../../src/production/root-gate.ts'
import { brandMultiRootProvider } from '../../src/providers.ts'
import { MultiRootScopeService } from '../../src/scope.ts'
import { asHash, asId, createTestAuthority, testBudget, testInvocation } from './execution-fixtures.ts'
import { asU64 } from './application-memory.ts'
import { createFixtureWorkspace } from './temp-workspace.ts'

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

type Request = { invocation: Invocation; budget: Budget; parent?: Request }
type Mode = 'native' | 'enhanced'
export async function fixture(mode: Mode, flags: { plain?: boolean; old?: boolean; missing?: boolean } = {}) {
  const work = createFixtureWorkspace('ssh-private')
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() } finally { work.dispose() }
  })
  const session = { id: 'session/原始', header: { cwd: work.workspace } }
  const policy = { mode: 'workspace-write', workspaceRoot: work.workspace }
  ctx.provide('sessions', { get: (id: string) => id === session.id ? session : undefined } as never)
  ctx.provide('sandboxPolicy', { resolve: () => policy } as never)
  await ctx.plugin(MultiRootScopeService, {})
  const identity = productionIdentity(ctx)
  const memory = createTestAuthority()
  const bound = vi.fn(async (_origin: Origin, _budget: Budget) => ok(asU64('1')))
  const capabilities = asHash('verified')
  const rows: RemoteGrantRecord[] = []
  const transport = {
    readRemoteGrants: vi.fn(async () => ok(rows)),
    generation: identity.generation,
    bindOrigin: bound,
    admitExecution: vi.fn(async (_invocation: Invocation, _budget: Budget): Promise<Result<ExecutionProjection>> =>
      fail('admission-denied', 'unexpected local request')),
    admit: vi.fn(memory.authority.admit),
    admitSsh: vi.fn(async function(this: unknown, invocation: Invocation, budget: Budget): Promise<Result<SshAdmission>> {
      if (this !== transport) return fail('peer-rejected', 'receiver changed')
      const result = await memory.authority.admit(invocation, budget)
      if (!result.ok) return result
      return ok({ admission: result.value, mode, capabilities })
    }),
  }
  const channel = {
    profile: identity.profile, generation: identity.generation, facade: transport, connected: true, businessReady: true,
    connection: 1, role: 'follower',
    captureConnection() {
      const original = this.connection
      return () => this.connection === original
    },
  }
  const providers = { fs: {}, sandbox: {} }
  if (!flags.plain) {
    brandMultiRootProvider(providers.fs, 'fs')
    brandMultiRootProvider(providers.sandbox, 'sandbox')
  }
  ctx.provide('fs', providers.fs as never)
  ctx.provide('sandbox', providers.sandbox as never)
  ctx.provide('multiRootProviders', {} as never)
  if (flags.old) Reflect.deleteProperty(transport, 'admitSsh')
  // An inert reference for simulated wiring, rejected by the real bootstrap.
  const reference = Object.freeze({ marker: 'fixture' })
  const registration = vi.fn(() => true)
  const startup = {
    host: channel, identity, policyCurrent: () => true, currentRegistration: registration,
    launch: { enhanced: mode === 'enhanced' ? {} : undefined, supervisedEntry: true, ticket: flags.missing ? undefined : reference },
  }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(current => current === ctx ? startup as never : undefined)
  const lifecycle = {
    hold: vi.fn(async () => ok(asU64('1'))),
    check: vi.fn((evidence?: SshAdmission): Result<true> => evidence && (evidence.mode !== mode || evidence.capabilities !== capabilities)
      ? fail('stale-composition', 'unrelated host') : ok(true)),
  }
  const control = root.createRootAuthorityFacade(ctx, lifecycle)
  const claimed = { authority: control, providers, binding: { role: 'follower', hostRun: identity.hostRun } }
  const host = claimed as unknown as bootstrap.ManagedHost
  const known = new WeakSet<Request>()
  const adapter = {
    resolve: vi.fn((source: Request) => known.has(source) ? ok(source) : fail<Request>('invalid-ref', 'unrecognized operation')),
    execute: vi.fn(async (_source: Request) => ok('completed')),
  }
  function request(): Request {
    const origin = must(root.rootOriginOf(ctx, session.id))
    const invocation: Invocation = {
      ...testInvocation({ origin, tool: 'remote_preview', kind: 'preview' }),
      env: { kind: 'ssh', environment: asId(randomUUID()), deployment: asId(randomUUID()), binding: asHash('remote') },
    }
    const source = { invocation, budget: testBudget(30_000) }
    known.add(source)
    return source
  }
  const attach = () => root.bindInstalledSsh(reference, host, adapter)
  return { rows, ctx, session, policy, identity, memory, transport, channel, startup, lifecycle, control, request,
    attach, adapter, reference, host, claimed, registration }
}
