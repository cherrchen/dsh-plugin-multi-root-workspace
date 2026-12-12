// @ts-nocheck
/**
 * Host-lifecycle provisioning for the embedded Stage 5C.2 Core.
 *
 * The DSH host owns the profile directory and `profileContext`; this module is
 * its lifecycle adapter. It materializes the trusted layout, the ProfileContext,
 * the identity index, the per-Profile identity state and the single authority
 * database exactly once. It never rebuilds an identity or an authority that is
 * present-but-invalid; those states fail closed and require explicit recovery.
 */
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { core } from './core-api.ts'

const PRIVATE_DIRS = ['profiles', 'identity', 'host', 'host/capabilities', 'host/confirmations', 'forks']

/** Validate the trusted host home; store subdirectories are created 0700. */
export function ensureHostLayout(home) {
  if (typeof home !== 'string' || home === '') throw new core.CoreError('host-context-missing', 'profileContext.home is required')
  let real
  try { real = realpathSync.native(home) } catch (error) {
    throw new core.CoreError('host-context-missing', 'DSH_HOME is not a readable directory', { cause: error?.code ?? null })
  }
  const info = statSync(real)
  if (!info.isDirectory()) throw new core.CoreError('host-context-missing', 'DSH_HOME is not a directory')
  if (typeof process.getuid === 'function' && Number(info.uid) !== process.getuid()) {
    throw new core.CoreError('home-not-trusted', 'DSH_HOME is owned by another user')
  }
  if ((Number(info.mode) & 0o022) !== 0) {
    throw new core.CoreError('home-not-trusted', 'DSH_HOME must not be group/world writable', { mode: (Number(info.mode) & 0o777).toString(8) })
  }
  for (const sub of PRIVATE_DIRS) mkdirSync(join(real, sub), { recursive: true, mode: 0o700 })
  const index = core.index.ensureIdentityIndex(real)
  index.close()
  return real
}

/**
 * Load or create the trusted ProfileContext, then the identity and authority
 * store. Existing-but-partial state is never silently rebuilt.
 */
export async function openOrProvisionProfile(profileContext) {
  const home = profileContext?.home
  const profileName = profileContext?.name
  const profileDir = profileContext?.dir
  if (typeof home !== 'string' || typeof profileName !== 'string' || typeof profileDir !== 'string') {
    throw new core.CoreError('context-missing', 'the DSH host did not expose a usable profileContext {home,name,dir}')
  }
  const trustedHome = ensureHostLayout(home)
  const contextFile = join(trustedHome, 'host', 'context-' + profileName + '.json')
  let ctx
  if (existsSync(contextFile)) {
    ctx = core.context.loadHostContext({ home: trustedHome, profileName })
  } else {
    if (!existsSync(profileDir)) throw new core.CoreError('context-missing', 'the host profile directory does not exist')
    ctx = core.context.createHostContext({ home: trustedHome, profileName, sessionId: undefined, hostId: undefined })
  }
  if (realpathSync.native(ctx.profileDir) !== realpathSync.native(profileDir)) {
    throw new core.CoreError('context-binding-mismatch', 'profileContext.dir is not the trusted host profile directory')
  }

  let profile
  try {
    profile = core.identity.openProfile(ctx)
  } catch (error) {
    if (error?.code !== 'identity-missing') throw error
    core.identity.initializeProfile(ctx)
    profile = core.identity.openProfile(ctx)
  }
  const authorityPaths = profile.paths
  if (!existsSync(authorityPaths.authorityDb)) {
    await core.authority.provisionAuthority(ctx)
  } else {
    // Opening the read-only projection proves schema/protocol/physical binding
    // before the live owner starts. A partial/corrupt store fails closed here.
    core.authority.projectionSnapshot(ctx)
  }
  return { ctx, profile, trustedHome }
}
