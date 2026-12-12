#!/usr/bin/env node
/** Child for transaction-lane.mjs: pause inside a real Core mutation. */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

const [packageRoot, home, mode] = process.argv.slice(2)
const { core } = await import('file://' + join(packageRoot, 'lib', 'stage5c2', 'core-api.js'))
process.env.DSH_HOME = home
const ctx = core.context.loadHostContext({ home, profileName: 'p' })
const view = core.identity.openProfile(ctx)
const owner = await core.authority.openOwner(ctx, { ownerId: 'tx-child-' + mode, testHooksDir: process.env.R4_TEST_HOOKS_DIR })
if (mode === 'grant') {
  const key = process.env.TX_ROOT_KEY ?? 'commit-root'
  const root = process.env.TX_ROOT_PATH ?? join(home, 'commit-root')
  const access = process.env.TX_ACCESS ?? 'inherit'
  const requestId = process.env.TX_REQUEST_ID ?? 'tx-commit'
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let capability
  if (process.env.TX_CAPABILITY) {
    capability = { token: process.env.TX_CAPABILITY }
  } else {
    const planDigest = core.digestOf({ op: 'grant-root', args: { key, path: root, access } })
    capability = core.capability.issueCapability(home, {
      kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
      planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'tx-child',
    })
  }
  await owner.grantRoot({ key, path: root, access, capability, requestId })
  process.stdout.write('COMMITTED\n')
} else if (mode === 'migrate') {
  const legacyPath = join(home, 'multi_root_workspace.json')
  const preview = core.authority.previewLegacyMigration(legacyPath)
  const capability = core.capability.issueCapability(home, {
    kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['migrate-legacy-v1'],
    planDigest: preview.planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'tx-child',
  })
  await owner.migrateLegacyV1({ legacyPath, capability, requestId: 'tx-migrate' })
  process.stdout.write('MIGRATED\n')
} else {
  throw new Error('unknown mode ' + mode)
}
