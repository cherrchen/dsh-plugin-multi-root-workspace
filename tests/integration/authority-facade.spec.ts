import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startAuthorityTestHost, type AuthorityTestHost } from '../support/authority-host.ts'

/**
 * S6-2 integration: the application AuthorityFacade wired to the real Owner /
 * Follower composition root over a real SQLite store, platform kernel lease,
 * Darwin physical identity and authenticated Unix-socket transport.
 *
 * The harness process is Seatbelt-restricted in this repository's agent
 * environment, so these functional tests use the explicit allowRestricted
 * session mode; strict peer positive attestation is covered separately with
 * an honest NOT_RUN on restricted hosts.
 */

let base: string
const hosts: AuthorityTestHost[] = []
const cleanups: Array<() => void> = []

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(process.env.DSH_AUTHORITY_FIXTURE_ROOT ?? tmpdir(), 'mrw-facade-')))
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.dispose().catch(() => undefined)
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function layout() {
  const root = join(base, 'authority')
  const endpointDirectory = join(base, 'endpoints')
  mkdirSync(endpointDirectory, { recursive: true, mode: 0o700 })
  return { root, endpointDirectory }
}

async function ownerHost(primary: string, overrides: Partial<Parameters<typeof startAuthorityTestHost>[0]> = {}): Promise<AuthorityTestHost> {
  const paths = layout()
  const host = await startAuthorityTestHost({
    ...paths,
    primaryRoot: primary,
    platform: process.platform === 'linux' ? 'linux' : 'darwin',
    allowRestricted: true,
    ...overrides,
  })
  hosts.push(host)
  return host
}

async function followerHost(owner: AuthorityTestHost, primary: string, overrides: Partial<Parameters<typeof startAuthorityTestHost>[0]> = {}): Promise<AuthorityTestHost> {
  const paths = layout()
  const host = await startAuthorityTestHost({
    ...paths,
    primaryRoot: primary,
    platform: process.platform === 'linux' ? 'linux' : 'darwin',
    allowRestricted: true,
    store: owner.profile.store,
    profileId: owner.profile.id,
    anchor: owner.profile.anchor,
    bindingEpoch: owner.profile.bindingEpoch,
    ...overrides,
  })
  hosts.push(host)
  return host
}

function directory(name: string): string {
  const path = join(base, name)
  mkdirSync(path, { mode: 0o700, recursive: true })
  return path
}

function grantFor(view: { rows: readonly { id: string; access: string }[] }, id: string) {
  return view.rows.find(row => row.id === id)
}

describe.runIf(process.platform === 'darwin' || (process.platform === 'linux' && process.env.DSH_EXT4_ACCEPTANCE === '1'))('S6-2 Authority facade over real adapters', () => {
  it('runs owner self-use and a follower through the same business entry', async () => {
    const primary = directory('primary')
    const root = directory('root-a')
    const owner = await ownerHost(primary)
    const follower = await followerHost(owner, primary)
    expect(owner.authorityHost.role).toBe('owner')
    expect(follower.authorityHost.role).toBe('follower')
    expect(follower.authorityHost.generation).toBe(owner.authorityHost.generation)

    for (const host of [owner, follower]) {
      expect((await host.register()).ok).toBe(true)
      expect((await host.bindOrigin()).ok).toBe(true)
    }

    const added = await owner.addRoot(root, 'read-write')
    expect(added.ok, added.ok ? '' : JSON.stringify(added.error)).toBe(true)
    if (!added.ok) throw new Error(added.error.message)
    const ownerView = await owner.list()
    const followerView = await follower.list()
    expect(ownerView.ok && followerView.ok).toBe(true)
    if (!ownerView.ok || !followerView.ok) throw new Error('view failed')
    const row = ownerView.value.rows[0]
    expect(row).toBeDefined()
    expect(row!.state).toBe('available')
    expect(followerView.value.version.gen).toBe(ownerView.value.version.gen)
    expect(followerView.value.version.rev).toBe(ownerView.value.version.rev)
    expect(followerView.value.rows.map(item => item.id)).toEqual(ownerView.value.rows.map(item => item.id))

    const followerAdded = await follower.addRoot(directory('root-b'), 'read-only')
    expect(followerAdded.ok).toBe(true)
    if (!followerAdded.ok) throw new Error(followerAdded.error.message)
    const after = await owner.list()
    expect(after.ok).toBe(true)
    if (after.ok) expect(after.value.rows).toHaveLength(2)

    const receipt = await owner.receipt(followerAdded.value.request)
    expect(receipt.ok).toBe(true)
    if (receipt.ok) expect(receipt.value).toEqual(followerAdded.value)
  })

  it('keeps independent grants for the same physical root across two WorkspaceKeys', async () => {
    const primaryA = directory('primary-a')
    const primaryB = directory('primary-b')
    const shared = directory('shared-root')
    const owner = await ownerHost(primaryA)
    const second = await followerHost(owner, primaryB)
    for (const host of [owner, second]) {
      expect((await host.register()).ok).toBe(true)
      expect((await host.bindOrigin()).ok).toBe(true)
    }
    const addedA = await owner.addRoot(shared, 'read-write')
    expect(addedA.ok, addedA.ok ? '' : JSON.stringify(addedA.error)).toBe(true)
    const addedB = await second.addRoot(shared, 'read-write')
    expect(addedB.ok).toBe(true)
    if (!addedA.ok || !addedB.ok) throw new Error('adds failed')

    const viewA = await owner.list()
    const viewB = await second.list()
    expect(viewA.ok && viewB.ok).toBe(true)
    if (!viewA.ok || !viewB.ok) throw new Error('views failed')
    const memberA = viewA.value.rows[0]!
    const memberB = viewB.value.rows[0]!
    expect(memberA.id).not.toBe(memberB.id)
    expect(memberA.alias).toBe(memberB.alias)

    const lowered = await owner.setAccess(memberA.id, 'read-only')
    expect(lowered.ok).toBe(true)
    const afterA = await owner.list()
    const afterB = await second.list()
    expect(afterA.ok && afterB.ok).toBe(true)
    if (!afterA.ok || !afterB.ok) throw new Error('views failed')
    expect(grantFor(afterA.value, memberA.id)?.access).toBe('read-only')
    expect(grantFor(afterB.value, memberB.id)?.access).toBe('read-write')
    expect(afterB.value.version.rev).toBe(afterA.value.version.rev)
  })

  it('confirms a plan once and returns the original receipt for a repeated request', async () => {
    const primary = directory('primary')
    const additional = directory('root-c')
    const owner = await ownerHost(primary)
    expect((await owner.register()).ok).toBe(true)
    expect((await owner.bindOrigin()).ok).toBe(true)

    const candidate = owner.references.candidates.bind(additional)
    const { addRootCommand } = await import('@dsh-plugin-multi-root-workspace/application/use-cases')
    const plan = await owner.propose(addRootCommand(candidate, 'read-only'))
    expect(plan.ok, plan.ok ? '' : JSON.stringify(plan.error)).toBe(true)
    if (!plan.ok) throw new Error(plan.error.message)

    const interaction = await owner.facade.bindInteraction(plan.value.id, owner.budget)
    expect(interaction.ok).toBe(true)
    if (!interaction.ok) throw new Error(interaction.error.message)
    const { approveRootPlan, submitRootPlan } = await import('@dsh-plugin-multi-root-workspace/application/use-cases')
    const token = await approveRootPlan(owner.deps, { planId: plan.value.id, interaction: interaction.value, budget: owner.budget })
    expect(token.ok).toBe(true)
    if (!token.ok) throw new Error(token.error.message)

    const request = '00000000-0000-4000-8000-00000000a001' as never
    const first = await submitRootPlan(owner.deps, { planId: plan.value.id, token: token.value, request, budget: owner.budget })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.error.message)

    // The plan token is consumed; submitting it again is refused without a write.
    const replay = await submitRootPlan(owner.deps, { planId: plan.value.id, token: token.value, request, budget: owner.budget })
    expect(replay.ok).toBe(false)

    // A fresh proposal for the same operation with a new request uses a new confirmation.
    const candidateTwo = owner.references.candidates.bind(directory('root-d'))
    const planTwo = await owner.propose(addRootCommand(candidateTwo, 'read-only'))
    expect(planTwo.ok).toBe(true)
    if (!planTwo.ok) throw new Error(planTwo.error.message)
    const interactionTwo = await owner.facade.bindInteraction(planTwo.value.id, owner.budget)
    expect(interactionTwo.ok).toBe(true)
    if (!interactionTwo.ok) throw new Error(interactionTwo.error.message)
    const tokenTwo = await approveRootPlan(owner.deps, { planId: planTwo.value.id, interaction: interactionTwo.value, budget: owner.budget })
    expect(tokenTwo.ok).toBe(true)
    if (!tokenTwo.ok) throw new Error(tokenTwo.error.message)
    const requestTwo = '00000000-0000-4000-8000-00000000a002' as never
    const second = await submitRootPlan(owner.deps, { planId: planTwo.value.id, token: tokenTwo.value, request: requestTwo, budget: owner.budget })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error(second.error.message)
    const receiptOne = await owner.receipt(request)
    const receiptTwo = await owner.receipt(requestTwo)
    expect(receiptOne.ok && receiptTwo.ok).toBe(true)
    if (receiptOne.ok && receiptTwo.ok) {
      expect(receiptOne.value?.rev).toBe(first.value.rev)
      expect(receiptTwo.value).toEqual(second.value)
    }
  })

  it('refuses a follower whose Profile is not bound to the Store', async () => {
    const primary = directory('primary')
    const owner = await ownerHost(primary)
    expect((await owner.register()).ok).toBe(true)
    const paths = layout()
    await expect(startAuthorityTestHost({
      ...paths,
      primaryRoot: primary,
      platform: process.platform === 'linux' ? 'linux' : 'darwin',
      allowRestricted: true,
      store: owner.profile.store,
      anchor: owner.profile.anchor,
      bindingEpoch: owner.profile.bindingEpoch,
    })).rejects.toThrow(/profile-mismatch|store-mismatch|peer-rejected|authority-changed/)
  })

  it('refresh never writes to the store', async () => {
    const primary = directory('primary')
    const additional = directory('root-e')
    const owner = await ownerHost(primary)
    expect((await owner.register()).ok).toBe(true)
    expect((await owner.bindOrigin()).ok).toBe(true)
    const spawned = await owner.addRoot(additional, 'read-write')
    expect(spawned.ok, spawned.ok ? '' : JSON.stringify(spawned.error)).toBe(true)
    const before = await owner.refresh()
    expect(before.ok).toBe(true)
    if (!before.ok) throw new Error(before.error.message)
    const database = join(base, 'authority', 'stores', 'store-' + (await import('@dsh-plugin-multi-root-workspace/application/use-cases')).sha256Hex(owner.profile.store), 'registry.sqlite')
    const first = readFileSync(database)
    const again = await owner.refresh()
    expect(again.ok).toBe(true)
    if (!again.ok) throw new Error('refresh failed')
    expect(again.value.version.rev).toBe(before.value.version.rev)
    expect(readFileSync(database).equals(first)).toBe(true)
    expect(again.value.rows[0]?.state).toBe('available')
  })
})
