#!/usr/bin/env node
/** Evidence-only authenticated follower probe (no DB read, no second owner). */
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const requestedHome = process.argv[2]
const profileName = process.argv[3] ?? 'dsh-tui'
const packageRoot = process.argv[4]
if (!requestedHome || !packageRoot) {
  console.error('usage: follower-probe.mjs <DSH_HOME> <profile> <installed-package>')
  process.exit(2)
}
const home = realpathSync.native(requestedHome)
const { core } = await import(pathToFileURL(join(packageRoot, 'lib', 'stage5c2', 'core-api.js')).href)
process.env.DSH_HOME = home
const ctx = core.context.loadHostContext({ home, profileName })
const profile = core.identity.openProfile(ctx)
const pointerPath = join(home, 'host', 'multi-root', profileName + '.sock.path')
const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
const policy = process.env.DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED === '1'
  ? core.kernel.PEER_POLICY.labChildren(process.getuid())
  : core.kernel.PEER_POLICY.strict(process.getuid())
const follower = await core.authority.connectFollower({ ctx, socketPath: pointer.socketPath, policy })
try {
  const status = await follower.request('status', {})
  const revoked = await follower.request('revoke-root', { key: '__probe__' }, { capability: 'no-capability', requestId: 'probe-no-cap' }).catch(error => ({ refused: error?.code ?? String(error?.message ?? error) }))
  process.stdout.write(JSON.stringify({
    attached: true, socketPath: pointer.socketPath, pid: pointer.pid, storeId: status.storeId,
    generation: status.generation, revision: status.revision, grants: Object.keys(status.grants ?? {}),
    followerMutationWithoutCapability: revoked.refused ?? 'UNEXPECTEDLY_ACCEPTED', profile: profile.storeId,
  }) + '\n')
} finally {
  await follower.close()
}
