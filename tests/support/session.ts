/**
 * Test-facing session fixtures bound to the installed DSH generation.
 *
 * `0.2.3-alpha.4` moved `Session`/`SessionStore` out of `dsh-session`; this
 * module loads the matching generation once so specs keep one import site.
 * See `scripts/lib/session-fixture.mjs` for the generation probe.
 */
import { loadSessionFixtures } from '../../scripts/lib/session-fixture.mjs'

const fixtures = await loadSessionFixtures()

/** The `ctx.sessions` service plugin class for the installed generation. */
export const SessionStore = fixtures.SessionStore
/** `Session.create`-shaped detached-session constructor. */
export const detachedSession = fixtures.detachedSession
/** The store's unentered `prepare` (split enter/announce phases). */
export const prepareTestSession = fixtures.prepareTestSession
/** `ctx.sessions.create`-shaped entered+announced session constructor. */
export const createTestSession = fixtures.createTestSession
