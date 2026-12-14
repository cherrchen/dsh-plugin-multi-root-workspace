/**
 * Session-fixture compatibility shim shared by tests and smoke scripts.
 *
 * DSH `0.2.3-alpha.4` split session storage out of `@deepseek-ai/dsh-session`:
 * the `Session` class and the `SessionStore` service moved to
 * `@deepseek-ai/dsh-session-store`, session data backends to
 * `@deepseek-ai/dsh-session-data` / `-persisted`, and `dsh-session` keeps only
 * types, validators and id brands. Every earlier supported release keeps the
 * combined module, so fixtures probe the installed generation once and hand
 * callers the same three operations either way.
 *
 * `load` defaults to a plain dynamic `import()`; runtime smokes that drive a
 * DIFFERENT host tree pass their own module loader (e.g. `dsh-runtime.mjs`'s
 * `loadRuntimeModule`) so the fixture binds the host's copy, not the
 * development one.
 *
 * @module scripts/lib/session-fixture
 */

/**
 * Load the session fixtures for whichever DSH generation `load` resolves.
 * @param load - module loader; defaults to `import()`.
 * @returns `SessionStore` (the plugin class), `detachedSession` (a
 *   `Session.create`-shaped constructor for unentered sessions),
 *   `prepareTestSession` (the store's unentered `prepare`),
 *   `createTestSession` (the `ctx.sessions.create` contract), and
 *   `hasSplitSessionData` (whether the resolved generation split session
 *   storage out of `dsh-session`).
 */
export async function loadSessionFixtures(load = name => import(name)) {
  const api = await load('@deepseek-ai/dsh-session')
  if (typeof api.Session?.create === 'function' && typeof api.default === 'function') {
    return {
      SessionStore: api.default,
      detachedSession: (id, seed, header) => api.Session.create(id, seed, header),
      prepareTestSession: (sessions, id, options) => sessions.prepare(id, options),
      createTestSession: (ctx, id, options) => ctx.sessions.create(id, options),
      hasSplitSessionData: false,
    }
  }
  const { default: SessionStore, Session } = await load('@deepseek-ai/dsh-session-store')
  const { ArraySessionData, ReadonlyArraySessionData } = await load('@deepseek-ai/dsh-session-data')
  // The split releases differ in how array data reaches its service: through
  // `0.2.3-alpha.4` the constructor takes the log alone, while `0.3.0` binds
  // the data to the live `sessionData` service it receives as a second
  // argument. The generation is probed from the base class's constructor arity
  // (the derived writable class declares none) instead of a release string, and
  // the service is read from whichever owner the caller passes (a `Context` or
  // the mounted `sessions` service).
  const bindsSessionData = ReadonlyArraySessionData.length >= 2
  const sessionDataOf = owner => owner?.sessionData ?? owner?.ctx?.sessionData
  const dataOf = (owner, id, header, seed, inheritedEventCount, seedMode = 'snapshot') => {
    const log = api.checkSessionLog(id, header, seed, inheritedEventCount, seedMode)
    if (!bindsSessionData) return new ArraySessionData(log)
    const service = sessionDataOf(owner)
    if (service === undefined) {
      throw new Error('this DSH release binds session data to ctx.sessionData; mount a sessionData provider before creating test sessions')
    }
    return new ArraySessionData(log, service)
  }
  const prepare = (sessions, id, options) => {
    const restoring = options?.eventState !== undefined
    const header = restoring ? options.meta : api.buildSessionHeader(id, options?.meta)
    const data = dataOf(sessions, id, header, options?.seed, options?.inheritedEventCount, options?.eventState)
    return sessions.prepare(data, { mode: restoring ? 'restore' : 'create' })
  }
  return {
    SessionStore,
    detachedSession: (id, seed, header, owner) => Session.fromData(dataOf(owner, id, header, seed), { mode: 'create' }),
    prepareTestSession: prepare,
    createTestSession(ctx, id, options) {
      const session = prepare(ctx.sessions, id, options)
      ctx.effect(function* () {
        yield ctx.sessions.enter(session)
        ctx.sessions.announce(session)
      }, 'test session publication')
      return session
    },
    hasSplitSessionData: true,
  }
}
