/**
 * Stage 5C.2 embedded Core: provisioning, plan-bound capabilities and the
 * single live authority. This is the regression seam the live host lanes use;
 * it deliberately spends no PTY/DSH process.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { core } from '../src/stage5c2/core-api.ts'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function provisionedProfile () {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-stage5c2-')))
  homes.push(home)
  chmodSync(home, 0o700)
  process.env.DSH_HOME = home
  for (const directory of ['profiles', 'identity', 'host']) mkdirSync(join(home, directory), { recursive: true, mode: 0o700 })
  core.index.ensureIdentityIndex(home).close()
  const profileDir = join(home, 'profiles', 'p')
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const ctx = core.context.createHostContext({ home, profileName: 'p' })
  core.identity.initializeProfile(ctx)
  await core.authority.provisionAuthority(ctx)
  const view = core.identity.openProfile(ctx)
  const root = join(home, 'root')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return { home, ctx, view, root: realpathSync.native(root) }
}

async function grant (owner, home, view, key, path, access) {
  const planDigest = core.digestOf({ op: 'grant-root', args: { key, path, access } })
  const capability = core.capability.issueCapability(home, {
    kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
    planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'test',
  })
  return await owner.grantRoot({ key, path, access, capability, requestId: 'grant-' + key })
}

describe('stage 5C.2 embedded core', () => {
  it('provisions identity and one authority, and refuses a second live owner', async () => {
    const { ctx, view } = await provisionedProfile()
    const first = await core.authority.openOwner(ctx, { ownerId: 'test-first' })
    await expect(core.authority.openOwner(ctx, { ownerId: 'test-second' })).rejects.toMatchObject({ code: 'owner-active' })
    expect((await first.status()).storeId).toBe(view.storeId)
    await first.dispose({ reason: 'test' })
  })

  it('requires a 64-hex plan digest for a mutation capability', async () => {
    const { home, view } = await provisionedProfile()
    expect(() => core.capability.issueCapability(home, {
      kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
      planDigest: '', oneShot: true, ttlMs: 60_000, issuedBy: 'test',
    })).toThrow(expect.objectContaining({ code: 'capability-invalid' }))
  })

  it('refuses a capability bound to a different plan and does not burn it', async () => {
    const { home, ctx, view, root } = await provisionedProfile()
    const owner = await core.authority.openOwner(ctx, { ownerId: 'test-plan' })
    const readOnlyPlan = core.digestOf({ op: 'grant-root', args: { key: 'root', path: root, access: 'read-only' } })
    const capability = core.capability.issueCapability(home, {
      kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
      planDigest: readOnlyPlan, oneShot: true, ttlMs: 60_000, issuedBy: 'test',
    })
    await expect(owner.grantRoot({ key: 'root', path: root, access: 'read-write', capability, requestId: 'wrong-plan' }))
      .rejects.toMatchObject({ code: 'capability-scope-mismatch' })
    const status = await owner.status()
    expect(status.revision).toBe(0)
    expect(status.grants).toEqual({})
    await owner.dispose({ reason: 'test' })
  })

  it('stores inherit/read-only/read-write and resolves inherit per session mode', async () => {
    const { home, ctx, view, root } = await provisionedProfile()
    const owner = await core.authority.openOwner(ctx, { ownerId: 'test-three-state' })
    await grant(owner, home, view, 'inherit-root', root, 'inherit')
    await grant(owner, home, view, 'read-only-root', root, 'read-only')
    await grant(owner, home, view, 'read-write-root', root, 'read-write')
    const status = await owner.status()
    expect(status.grants['inherit-root'].access).toBe('inherit')
    expect(status.grants['read-only-root'].access).toBe('read-only')
    expect(status.grants['read-write-root'].access).toBe('read-write')
    await expect(owner.admit({ root: 'inherit-root', sessionMode: 'workspace-write' }))
      .resolves.toMatchObject({ access: 'inherit', effectiveAccess: 'read-write' })
    await expect(owner.admit({ root: 'inherit-root', sessionMode: 'read-only' }))
      .resolves.toMatchObject({ access: 'inherit', effectiveAccess: 'read-only' })
    await expect(owner.admit({ root: 'read-only-root', sessionMode: 'workspace-write' }))
      .resolves.toMatchObject({ access: 'read-only', effectiveAccess: 'read-only' })
    await expect(owner.admit({ root: 'read-write-root', sessionMode: 'read-only' }))
      .resolves.toMatchObject({ access: 'read-write', effectiveAccess: 'read-write' })
    await expect(owner.grantRoot({ key: 'bad', path: root, access: 'widened', capability: 'x', requestId: 'bad' }))
      .rejects.toMatchObject({ code: 'invalid-argument' })
    await owner.dispose({ reason: 'test' })
  })

  it('preserves the three legacy grant fields without widening', async () => {
    const { home } = await provisionedProfile()
    const ro = join(home, 'legacy-ro'); const rw = join(home, 'legacy-rw'); const inherit = join(home, 'legacy-inherit')
    for (const path of [ro, rw, inherit]) mkdirSync(path, { recursive: true, mode: 0o700 })
    const legacyPath = join(home, 'multi_root_workspace.json')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(legacyPath, JSON.stringify({ tables: { roots: { '/primary': { roots: [
      { id: 'ro', readOnlyRecordedPath: ro },
      { id: 'rw', readWriteRecordedPath: rw },
      { id: 'inherit', recordedPath: inherit },
    ] } } } }))
    const preview = core.authority.previewLegacyMigration(legacyPath)
    const access = Object.fromEntries(preview.entries.map(entry => [entry.path.split('/').pop(), entry.access]))
    expect(access).toEqual({ 'legacy-ro': 'read-only', 'legacy-rw': 'read-write', 'legacy-inherit': 'inherit' })
  })

  it('commits a correctly bound grant and reports a live admission', async () => {
    const { home, ctx, view, root } = await provisionedProfile()
    const owner = await core.authority.openOwner(ctx, { ownerId: 'test-grant' })
    const planDigest = core.digestOf({ op: 'grant-root', args: { key: 'root', path: root, access: 'read-write' } })
    const capability = core.capability.issueCapability(home, {
      kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
      planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'test',
    })
    const granted = await owner.grantRoot({ key: 'root', path: root, access: 'read-write', capability, requestId: 'grant-1' })
    expect(granted).toMatchObject({ ok: true, revision: 1 })
    await expect(owner.admit({ root: 'root' })).resolves.toMatchObject({ ok: true, allowed: true, access: 'read-write' })
    await owner.dispose({ reason: 'test' })
  })
})
