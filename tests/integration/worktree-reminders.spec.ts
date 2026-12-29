import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import * as owners from '@dsh-plugin-multi-root-workspace/authority/owner'
import * as ipc from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import type { Id, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { ownerReminderHandler } from '../../packages/distribution/src/internal/managed-worktrees.ts'
import { authorityFixtureDirectory, startAuthorityTestHost, type AuthorityTestHost } from '../support/authority-host.ts'
import { NODE_SOURCE_ARGS } from '../support/node-ts.ts'

// Exercise the native channel, lease, SQLite registration, Git proofs and queue.
// Only the supervisor witness and the synchronous sidecar consumer are fixtures.
it.each(['native', 'enhanced'])('shares reminders with a separate %s Follower process', async mode => {
  const base = authorityFixtureDirectory('owner')
  const primaryRoot = join(base, 'primary')
  const endpointDirectory = join(base, 'endpoints')
  const peers = new WeakMap<object, number>()
  const createTransport = ipc.createNativeTransport
  const createOwner = owners.createAuthorityOwner
  let owner!: owners.AuthorityOwner
  let host: Awaited<ReturnType<typeof startAuthorityTestHost>> | undefined
  try {
    mkdirSync(primaryRoot)
    mkdirSync(endpointDirectory, { mode: 0o700 })
    const git = (...args: string[]) => execFileSync('git', ['-C', primaryRoot, ...args], { stdio: 'pipe' })
    git('init', '-q')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'init')
    git('worktree', 'add', '-q', '-b', 'linked', join(base, 'linked'))
    vi.spyOn(ipc, 'createNativeTransport').mockImplementation(config => createTransport(config, (peer, pid, closed) => {
      peers.set(peer, pid)
      void closed.then(() => peers.delete(peer))
    }))
    vi.spyOn(owners, 'createAuthorityOwner').mockImplementation(options => {
      const profile = options.profile
      owner = createOwner({ ...options,
        orderedInstallation: () => ({ profile, gen: owner.generation, phase: 'serving',
          binding: sha256Hex('owner'), install: sha256Hex('mrw-s6-2-install:' + profile.anchor) }),
        managedPeer: peer => {
          const pid = peers.get(peer)
          return pid && pid !== process.pid ? { pid, binding: peer.binding, processInstance: peer.processInstance } : undefined
        },
      })
      return owner
    })
    const options = { root: join(base, 'authority'), endpointDirectory, primaryRoot, allowRestricted: false }
    host = await startAuthorityTestHost(options)
    let revision = 0
    let state: 'ignore' | 'reset' | 'snooze' = 'reset'
    let enabled = true
    let generation = 1
    const createHandler = (authority: AuthorityTestHost['authorityHost']) => ownerReminderHandler(authority, () => {
      const captured = generation
      return enabled ? () => enabled && captured === generation : undefined
    }, (original, view, candidates, request, held) => {
      if (original !== authority || view.rows.length || candidates.length !== request.candidates.length || !held()) return
      if (request.op !== 'read') {
        if (request.revision !== revision) return
        if (request.op === 'snooze' && request.mode !== 'until-new-worktree') return
        state = request.op
        revision++
      }
      const ids = candidates.map(candidate => String(candidate.id))
      return { revision, ignored: state === 'ignore' ? ids : [], snoozed: state === 'snooze' ? ids : [] }
    })
    const handler = createHandler(host.authorityHost)
    expect(owner.bindReminders(handler)).toBe(true)
    expect(owner.bindReminders(handler)).toBe(false)
    await promisify(execFile)(process.execPath, [...NODE_SOURCE_ARGS,
      fileURLToPath(new URL('../support/worktree-reminder-follower.ts', import.meta.url)),
      base, JSON.stringify(host.profile), mode], { timeout: 20000 })
    expect(revision).toBe(2)
    // The Owner binds its own session only after the original peer exited.
    const register = async (target: AuthorityTestHost) => {
      const { profile, budget, key } = target
      const zero = '0' as U64
      const one = '1' as U64
      const registered = await target.facade.register({
        runtime: { run: profile.run, processInstance: sha256Hex('owner-process'),
          install: sha256Hex('mrw-s6-2-install:' + profile.anchor), bindingEpoch: profile.bindingEpoch,
          composition: sha256Hex('owner'), compositionEpoch: one, capabilityEpoch: one,
          mode: 'native', capabilities: sha256Hex('capabilities') },
        binding: sha256Hex('owner'), version: zero, domains: [{ key, scope: sha256Hex(canonicalJson(key)),
          version: zero, use: 'grant', routes: [{ id: 'authority.execution' as Id, class: 'ordered' }] }],
      }, budget)
      expect(registered.ok).toBe(true)
      expect((await target.bindOrigin()).ok).toBe(true)
    }
    await register(host)
    const { profile, origin, budget } = host
    const read = { op: 'read', candidates: [] } as const
    const result = await owner.reminders(origin, budget, read)
    if (!result.ok) throw new Error(result.error.code)
    expect(result.value.revision).toBe(2)
    const reset = { op: 'reset', revision, epoch: result.value.epoch, candidates: [] } as const
    expect((await owner.reminders(origin, { ...budget, signal: AbortSignal.abort() }, reset)).ok).toBe(false)
    enabled = false
    expect((await owner.reminders(origin, budget, reset)).ok).toBe(false)
    generation++
    enabled = true
    expect((await owner.reminders(origin, budget, reset)).ok).toBe(false)
    const fresh = await owner.reminders(origin, budget, read)
    if (!fresh.ok) throw new Error(fresh.error.code)
    expect(fresh.value.epoch).not.toBe(result.value.epoch)
    expect(revision).toBe(2)
    expect((await owner.reminders(origin, budget, { ...reset, epoch: fresh.value.epoch })).ok).toBe(true)
    expect(revision).toBe(3)
    const term = owner.generation
    await host.dispose()
    expect((await owner.reminders(origin, budget, read)).ok).toBe(false)
    host = await startAuthorityTestHost({ ...options, store: profile.store, profileId: profile.id,
      anchor: profile.anchor, bindingEpoch: profile.bindingEpoch, sessionId: origin.session, sessionEpoch: origin.epoch })
    expect(owner.generation).not.toBe(term)
    await register(host)
    // A peer without the private callback must not synthesize an empty view.
    expect((await owner.reminders(host.origin, host.budget, read)).ok).toBe(false)
    expect(owner.bindReminders(createHandler(host.authorityHost))).toBe(true)
    const next = await owner.reminders(host.origin, host.budget, read)
    if (!next.ok) throw new Error(next.error.code)
    expect(next.value.epoch).not.toBe(fresh.value.epoch)
    expect((await owner.reminders(host.origin, host.budget, { ...reset, revision, epoch: fresh.value.epoch })).ok).toBe(false)
    expect(revision).toBe(3)
  } finally {
    vi.restoreAllMocks()
    await host?.dispose()
    rmSync(base, { recursive: true, force: true })
  }
}, 30000)
