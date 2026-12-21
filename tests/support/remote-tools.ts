/**
 * The dedicated headless composition for G5: the real registry, sessions,
 * policy, prompt and tool pipeline, the explicit remote tools row, and one
 * in-memory deployment (build machine + device). No profile row mounts any of
 * this — the composition exists only under tests, which is what keeps the
 * remote experiment default-off in every shipped profile.
 */
import { savePersonalConfig } from '../../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../../src/remote/personal/windows-initiator-selection.ts'
import { parseDeploymentManifest } from '../../src/remote/manifest.ts'
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { SSH_SETTINGS_CHANNEL } from '../../src/remote/personal-contract.ts'
import { PANEL_CHANNEL } from '../../src/contract.ts'
import * as CommandModule from '../../src/command.ts'
import { mountRemoteTools as registerTools } from '../../src/remote/tools-registration.ts'
import type { RemoteExecDeployment } from '../../src/remote/exec.ts'
import { mountRegistryStack, type RegistryStack } from './registry-stack.ts'
import { executeTool, installToolExecutor } from './tool-executor.ts'
import { FakeManager, FakeRemote, fakeExecBackend, fakeManifest, FAKE_EXEC } from './fake-remote.ts'
import type { FixtureWorkspace } from './temp-workspace.ts'

import { SessionStore as Sessions, createTestSession } from './session.ts'
/** One mounted remote-tools world. */
export interface RemoteToolsWorld {
  readonly stack: RegistryStack
  readonly ctx: Context
  readonly session: ReturnType<Context['sessions']['create']>
  readonly agent: Agent
  readonly remotes: ReadonlyMap<string, FakeRemote>
  readonly manager: FakeManager
  call(name: 'remote_copy' | 'remote_bash', args: unknown, options?: { agent?: Agent; signal?: AbortSignal }): Promise<unknown>
  /** Call one panel endpoint through the registered channel handler. */
  panel(endpoint: string, payload: unknown, channel?: string): Promise<PanelAnswer>
  unmountTools(): Promise<void>
  dispose(): Promise<void>
}

/** A channel answer, as the host's RPC envelope carries it. */
export interface PanelAnswer {
  readonly ok: boolean
  readonly value?: unknown
  readonly error?: { readonly code?: string; readonly message?: string; readonly details?: unknown }
}

export interface RemoteToolsWorldOptions {
  /** Local root ids the deployment authorizes as copy peers; default `['primary']`. */
  readonly localRootIds?: readonly string[]
  /** Add a device exec block so a device-capable deployment can be exercised. */
  readonly deviceExec?: boolean
  /** Device binding actions; default `['read','write']`. */
  readonly deviceActions?: readonly ('read' | 'write' | 'exec')[]
  /** Mount the explicit-tools row; `false` leaves the composition tool-less. */
  readonly withTools?: boolean
  /** Exercise the row's own default SSH-adapter factory instead of injected backends. */
  readonly defaultBackends?: boolean
  /** Mount the command/panel row over a stub Connection; `panel()` then works. */
  readonly withPanel?: boolean
  readonly beforePanel?: (ctx: Context) => void
  /**
   * The registry's `remoteEnvironments` overlay. Default `{ enabled: true }`;
   * `{}` ships `manifestPath` WITHOUT `enabled` (the default-bundle shape, so
   * the live switch owns the plane), `{ enabled: false }` sets it explicitly.
   * `personalPath`/`credentialRoot` feed the personal-custody plane.
   */
  readonly remote?: { readonly enabled?: boolean; readonly personalPath?: string; readonly credentialRoot?: string }
  /** Per-environment extra files, keyed by environment and absolute path. */
  readonly seed?: Readonly<Record<string, Readonly<Record<string, string>> | undefined>>
  /** Opt the device binding into `directoryListing: 'stable-path'`. */
  readonly deviceListing?: boolean
  /** Opt the device binding into `filePreview: 'stable-path'` (implies listing). */
  readonly devicePreview?: boolean
  /** Opt the device binding into `fileSearch: 'stable-path'` (implies listing). */
  readonly deviceSearch?: boolean
  /** Opt the device binding into `fileDownload: 'stable-path'` (implies listing). */
  readonly deviceDownload?: boolean
  /** Opt the Helper-backed build binding into `directoryListing: 'stable-path'`. */
  readonly buildListing?: boolean
  /** Session sandbox policy mode; default `workspace-write`. */
  readonly policyMode?: 'read-only' | 'workspace-write'
}

function manifestFile(fixture: FixtureWorkspace, options: RemoteToolsWorldOptions): string {
  const manifest = fakeManifest({
    deviceListing: options.deviceListing,
    devicePreview: options.devicePreview,
    deviceSearch: options.deviceSearch,
    deviceDownload: options.deviceDownload,
    buildListing: options.buildListing,
    primary: fixture.workspace,
    localRootIds: options.localRootIds ?? ['primary'],
    ...(options.deviceActions === undefined ? {} : { deviceActions: options.deviceActions }),
  })
  if (options.deviceExec === true) {
    const device = manifest.environments.find(environment => environment.environmentId === 'device')!
    ;(device as { transport: string }).transport = 'helper'
    ;(device as { helper: unknown }).helper = { sha256: 'd'.repeat(64), protocol: 1 }
    ;(device as { connection: unknown }).connection = { host: 'device-host', nodePath: '/opt/node', helperPath: '/opt/helper.js', workspace: '/srv/root' }
    ;(device as { exec?: RemoteExecDeployment }).exec = FAKE_EXEC
  }
  const path = join(fixture.base, 'deploy-g5.json')
  writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 })
  return path
}

/**
 * Exercise real personal storage, selection and admission on Windows. Use
 * the same in-memory remote endpoints as the deployment tests on POSIX.
 */
export async function mountTestDeployment(fixture: FixtureWorkspace, manifestPath: string,
  options: Parameters<typeof mountRegistryStack>[2]): Promise<RegistryStack> {
  const store = join(fixture.base, 'store')
  if (process.platform !== 'win32') {
    return mountRegistryStack(store, { remoteEnvironments: { enabled: true, manifestPath } },
      { ...options, allowUserOwnedRemoteManifestForTesting: true })
  }
  const personalPath = join(fixture.base, 'private', 'personal.json')
  const initiator = { kind: 'windows-openssh' } as const
  if (!existsSync(personalPath)) {
    const { manifest } = parseDeploymentManifest(readFileSync(manifestPath, 'utf8'), manifestPath, { windowsPrimary: true })
    await savePersonalConfig(personalPath, {
      schemaVersion: 2, revision: 1, bindings: [...manifest.bindings],
      environments: manifest.environments.map(env => ({
        environmentId: env.environmentId, displayName: env.displayName, platform: 'linux',
        endpoint: { hostname: env.connection.host, port: 22, user: env.account },
        credential: { kind: 'ssh-config', alias: env.connection.host }, hostKey: env.hostKey,
        helper: env.helper && { ...env.helper, nodePath: env.connection.nodePath!, helperPath: env.connection.helperPath! },
        exec: env.exec, transfer: env.transfer,
      })),
    }, 0, undefined, initiator)
    await saveWindowsInitiatorSelection(personalPath, 0, initiator)
  }
  const stack = await mountRegistryStack(store, {
    remoteEnvironments: { enabled: true, personalPath, credentialRoot: join(fixture.base, 'credentials') },
  }, {
    ...options,
    windowsOpenSshFactoryForTesting: () => {
      let eligible = false
      return { ...initiator, runtime: {
        get capability() { return { eligible } },
        async rebind(manifest: unknown) { eligible = manifest !== undefined },
        retireInitiator() { eligible = false },
        async disposeAll() { eligible = false },
      } as never }
    },
  })
  const deadline = performance.now() + 10_000
  while (stack.registry.remoteStatus.state !== 'ready') {
    if (performance.now() >= deadline) {
      await stack.dispose()
      throw new Error('Windows fixture admission timed out')
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  return stack
}

/**
 * Mount one headless composition.
 * @param fixture - the fixture workspace (its `base` holds the store and manifest).
 * @param options - deployment shape and seeding.
 */
export async function mountRemoteTools(fixture: FixtureWorkspace, options: RemoteToolsWorldOptions = {}): Promise<RemoteToolsWorld> {
  const manifestPath = manifestFile(fixture, options)
  const remotes = new Map<string, FakeRemote>([
    ['build', new FakeRemote('build')],
    ['device', new FakeRemote('device')],
  ])
  for (const environmentId of ['build', 'device']) {
    const remote = remotes.get(environmentId)!
    remote.directory('/srv/root')
    remote.directory('/srv/root/src')
    remote.directory('/srv/root/dist')
  }
  // Same path, different content per environment: the device already carries
  // different bytes at the same names, so a copy can never satisfy the wrong side.
  remotes.get('device')!.seed('/srv/root/src/a.txt', 'device-only content\n')
  for (const [environmentId, files] of Object.entries(options.seed ?? {})) {
    for (const [path, content] of Object.entries(files ?? {})) remotes.get(environmentId)?.seed(path, content)
  }
  const backends = new Map([['build', fakeExecBackend(remotes.get('build')!, FAKE_EXEC)]])
  if (options.deviceExec === true) backends.set('device', fakeExecBackend(remotes.get('device')!, FAKE_EXEC))

  const setup: NonNullable<Parameters<typeof mountRegistryStack>[2]> = {
    beforeGate: async ctx => {
      await ctx.plugin(Projections)
      await ctx.plugin(Sessions)
      await ctx.plugin(Policy, { mode: options.policyMode ?? 'workspace-write', workspaceRoot: fixture.workspace })
    },
  }
  const stack = options.remote === undefined
    ? await mountTestDeployment(fixture, manifestPath, setup)
    : await mountRegistryStack(join(fixture.base, 'store'), {
      remoteEnvironments: options.remote.personalPath === undefined ? { ...options.remote, manifestPath } : options.remote,
    }, { ...setup, allowUserOwnedRemoteManifestForTesting: true })
  await stack.ctx.plugin(SystemPrompt)
  await stack.ctx.plugin(Tools)
  stack.ctx.provide('permissionPresets', { names: [] } as never)
  if (stack.ctx.get('sandbox') === undefined) {
    stack.ctx.provide('sandbox', { confine: async (argv: readonly string[]) => ({ argv, enforcement: 'full' }) } as never)
  } else if (typeof stack.ctx.sandbox.confine !== 'function') {
    Object.assign(stack.ctx.sandbox, { confine: async (argv: readonly string[]) => ({ argv, enforcement: 'full' }) })
  }
  if (stack.ctx.get('subprocess') === undefined) {
    stack.ctx.provide('subprocess', {
      spawn: () => { throw new Error('remote-tools fixture has no subprocess.spawn') },
      spawnTerminal: () => { throw new Error('remote-tools fixture has no subprocess.spawnTerminal') },
    } as never)
  }
  await installToolExecutor(stack.ctx)
  const manager = new FakeManager(stack.registry.remoteManifest!, remotes, backends)
  const tools = options.withTools === false ? undefined : await stack.ctx.plugin({
    name: 'g5-remote-tools',
    inject: ['multiRootRegistry', 'multiRootCompat', 'multiRootProviders', 'tools'],
    apply: (ctx: Context) => registerTools(ctx, manager, options.defaultBackends === true ? undefined : id => backends.get(id)),
  })
  const handlers = new Map<string, (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<PanelAnswer>>()
  if (options.withPanel === true) {
    options.beforePanel?.(stack.ctx)
    stack.ctx.provide('commands', { register: () => () => {} } as never)
    stack.ctx.provide('webServer', {} as never)
    stack.ctx.provide('connection', {
      rpc: {
        handle: (channel: string, registered: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<PanelAnswer>) => {
          if (channel === PANEL_CHANNEL || channel === SSH_SETTINGS_CHANNEL) handlers.set(channel, registered)
          return async () => {}
        },
      },
    } as never)
    await stack.ctx.plugin(CommandModule, {})
  }
  const session = createTestSession(stack.ctx, SessionId(`g5-${basename(fixture.base)}`), { meta: { cwd: fixture.workspace } })
  const agent = { id: session.id, session } as Agent
  let sequence = 0
  return {
    stack, ctx: stack.ctx, session, agent, remotes, manager,
    call: async (name, args, callOptions = {}) => {
      const outcome = await executeTool(stack.ctx, {
        callId: `g5-${++sequence}`, name, args,
        agent: callOptions.agent ?? agent,
        signal: callOptions.signal ?? new AbortController().signal,
      }) as { isError: boolean; value?: unknown }
      // A failure keeps its full outcome (the tests assert the refusal); a
      // success unwraps to the tool's canonical value.
      return outcome.isError ? outcome : outcome.value
    },
    panel: async (endpoint, payload, channel = PANEL_CHANNEL) => {
      const panelHandler = handlers.get(channel)
      if (panelHandler === undefined) throw new Error('the composition mounted no panel channel')
      return await panelHandler(endpoint, payload, new AbortController().signal)
    },
    unmountTools: async () => { await tools?.dispose() },
    dispose: async () => { await stack.dispose() },
  }
}

/** Register one additional local root and give it the deployment's peer id. */
export async function registerLocalPeer(world: RemoteToolsWorld, path: string, aliasId: string): Promise<string> {
  const primary = world.session.header.cwd!
  const statuses = await world.stack.registry.add(primary, { path })
  const status = statuses.find(entry => entry.path === path) ?? statuses[statuses.length - 1]!
  const ordinal = statuses.indexOf(status) + 1
  await world.stack.registry.setAliasId(primary, { kind: 'entry', ordinal, id: status.id, path: status.path, addedAt: status.addedAt }, aliasId)
  return aliasId
}

/** Register one remote endpoint through the real verifier + owner commit. */
export async function registerRemote(world: RemoteToolsWorld, environmentId: string, rootId: string): Promise<void> {
  await world.stack.registry.addRemote(world.session.header.cwd!, { environmentId, rootId })
}
