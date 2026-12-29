import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import * as owners from '@dsh-plugin-multi-root-workspace/authority/owner'
import * as ipc from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { primaryKey } from '../../src/roots.ts'
import { bindManagedWorktreeTracker, consumeManagedReminders } from '../../src/production/managed-worktree-tracker.ts'
import { emptySidecar, sidecarPath, SIDECAR_DIRECTORY, writeSidecar } from '../../src/worktrees/sidecar.ts'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { ownerReminderHandler } from '../../packages/distribution/src/internal/managed-worktrees.ts'
import { authorityFixtureDirectory, startAuthorityTestHost } from '../support/authority-host.ts'
import { NODE_SOURCE_ARGS } from '../support/node-ts.ts'

// Exercise the native channel, lease, SQLite registration, Git proofs and queue.
// Installation, supervised peer evidence, registration and the pre-existing B mapping are fixtures.
it.each(['native', 'enhanced'])('persists reminders with a separate %s Follower process', async mode => {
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

    const medium = join(base, 'medium')
    mkdirSync(medium, { mode: 0o700 })
    const directory = join(medium, SIDECAR_DIRECTORY)
    const key = primaryKey(primaryRoot)
    const file = sidecarPath(directory, key)
    const raw = () => JSON.parse(readFileSync(file, 'utf8'))
    const profile = host.profile
    const run = async (phase: string) => promisify(execFile)(process.execPath, [...NODE_SOURCE_ARGS,
      fileURLToPath(new URL('../support/worktree-reminder-persistence-peer.ts', import.meta.url)),
      base, JSON.stringify(profile), mode, phase], { timeout: 20000 })
    const bind = (authority: NonNullable<typeof host>['authorityHost']) => {
      bindManagedWorktreeTracker(authority, medium)
      expect(owner.bindReminders(ownerReminderHandler(authority, () => () => true, consumeManagedReminders))).toBe(true)
    }
    bind(host.authorityHost)
    await run('first')
    expect(existsSync(directory)).toBe(false)

    // A pre-existing mapping alone must never grant a registry member.
    mkdirSync(directory, { mode: 0o700 })
    const at = new Date().toISOString()
    const mapping = {
      rootId: 'prior-member', adminId: 'linked', common: join(primaryRoot, '.git'), path: join(base, 'linked'),
      rootAddedAt: at, addedAt: at, mapRevision: 1, registryEpoch: String(owner.generation), registryRevision: 1,
    }
    writeSidecar(directory, key, { ...emptySidecar(key, primaryRoot), revision: 1, worktreeRoots: [mapping] })
    await run('write')
    const discovery = 'worktree\0' + mapping.path
    expect(raw()).toMatchObject({
      revision: 3, ignored: [{ key: discovery, path: mapping.path }],
      snoozes: [{ mode: 'until-new-worktree', keys: [discovery] }], worktreeRoots: [mapping],
    })
    const term = owner.generation
    await host.dispose()
    host = await startAuthorityTestHost({ ...options, store: profile.store, profileId: profile.id,
      anchor: profile.anchor, bindingEpoch: profile.bindingEpoch })
    expect(owner.generation).not.toBe(term)
    bind(host.authorityHost)
    await run('reset')
    expect(raw()).toMatchObject({ revision: 4, ignored: [], snoozes: [], worktreeRoots: [mapping] })
  } finally {
    vi.restoreAllMocks()
    await host?.dispose()
    rmSync(base, { recursive: true, force: true })
  }
}, 60000)
