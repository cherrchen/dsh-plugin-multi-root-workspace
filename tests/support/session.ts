/**
 * Test-facing session fixtures bound to the installed DSH generation.
 *
 * `0.2.3-alpha.4` moved `Session`/`SessionStore` out of `dsh-session`; this
 * module loads the matching generation once so specs keep one import site.
 * See `scripts/lib/session-fixture.mjs` for the generation probe.
 *
 * `0.3.0` moved Session state into `ctx.sessionData` and made the projection
 * registry inject that service, so every stack that mounts the registry (or
 * creates a Session) needs a data provider beside it. {@link mountSessionProjections}
 * supplies both; older supported hosts publish no session-data provider and it
 * degrades to the registry alone.
 */
import type { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { loadSessionFixtures } from '../../scripts/lib/session-fixture.mjs'

const fixtures = await loadSessionFixtures()

/** The `ctx.sessions` service plugin class for the installed generation. */
export const SessionStore = fixtures.SessionStore
/**
 * Synchronous detached-session constructor for stacks that already mounted the
 * data provider (a helper that cannot await). The owner must carry
 * `ctx.sessionData` from `0.3.0` on.
 */
export const detachedSessionReady = fixtures.detachedSession
/** `Session.create`-shaped detached-session constructor (owner-threaded, provider prepared). */
export async function detachedSession(
  ...args: Parameters<typeof fixtures.detachedSession>
): Promise<ReturnType<typeof fixtures.detachedSession>> {
  const owner = args[3] as Context | undefined
  if (owner === undefined) {
    throw new Error('detachedSession requires the owning Context from 0.3.0 on, so its data can bind ctx.sessionData')
  }
  await mountSessionDataProvider(owner)
  return fixtures.detachedSession(...args)
}
/** The store's unentered `prepare` (split enter/announce phases). */
export const prepareTestSession = fixtures.prepareTestSession
/** `ctx.sessions.create`-shaped entered+announced session constructor. */
export const createTestSession = fixtures.createTestSession

/**
 * Load the in-memory SessionData provider this generation's testkit publishes,
 * or `undefined` on releases before the session-data split.
 * @returns the provider plugin class, or undefined.
 */
async function sessionDataProvider(): Promise<unknown> {
  let api: Record<string, unknown>
  try {
    api = await import('@deepseek-ai/dsh-agent-loop-testkit') as Record<string, unknown>
  } catch (error: unknown) {
    // Releases before the split publish no such provider; their stacks have no
    // session-data service to mount. A testkit that resolves but cannot load is
    // a different failure and stays visible to the caller.
    void error
    return undefined
  }
  const provider = api['MemorySessionDataService']
  return typeof provider === 'function' ? provider : undefined
}

/**
 * Mount the SessionData provider this generation requires, when it has one.
 * @param ctx - the test stack's context.
 */
export async function mountSessionDataProvider(ctx: Context): Promise<void> {
  // A stack may ask for the provider more than once (a fixture creates a
  // Session before mounting the projection stack). The second mount would
  // conflict on the service key, so an existing provider answers instead.
  if (ctx.get('sessionData') !== undefined) return
  const provider = await sessionDataProvider()
  if (provider === undefined) return
  await ctx.plugin(provider as never)
}

/**
 * Mount the projection registry with the data provider its `0.3.0` generation
 * injects, in the order upstream requires (provider first).
 * @param ctx - the test stack's context.
 * @returns the registry's fiber, for the caller's disposal list.
 */
export async function mountSessionProjections(ctx: Context): Promise<Awaited<ReturnType<Context['plugin']>>> {
  await mountSessionDataProvider(ctx)
  return ctx.plugin(SessionProjectionRegistry)
}
