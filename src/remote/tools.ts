/**
 * Personal SSH tools, behind the default-off experimental switch.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote-tools
 */
import { join } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '../compat.ts'
import type {} from '../providers.ts'
import { configValue, volatileField } from '../compat/skills.ts'
import { captureSshProfile, inspectSshProfile } from '../compat/ssh-profile.ts'
import { installRemoteSettings, readRemoteSettingsValue, type RemoteSettingsValue } from '../compat/remote-settings.ts'
import { mountRemoteTools } from './tools-registration.ts'
import { bindSshInitiatorRebind, type SshInitiatorRuntime } from './initiator/contract.ts'

export interface Config {
  readonly enabled?: boolean
  /** Legacy profile fields. They are read only to keep broker configurations disabled. */
  readonly mode?: unknown
  readonly team?: unknown
  readonly broker?: unknown
}

export const Config = z.object({
  enabled: volatileField(z.boolean().default(false)).description('SSH 远端环境（实验性）：默认关闭。个人模式使用本机 SSH 凭据，远端调用经过 Registry 准入。'),
  mode: z.any().hidden(),
  team: z.any().hidden(),
  broker: z.any().hidden(),
})

export const inject = ['multiRootCompat', 'multiRootProviders', 'multiRootRegistry', 'tools', 'sandboxPolicy', 'sessions']

export function apply(ctx: Context, config: Config = {}): void {
  captureSshProfile(ctx)
  const registry = ctx.multiRootRegistry
  const currentWindowsRuntime = (): SshInitiatorRuntime | undefined => registry.remoteWslInitiatorRuntime ?? registry.remoteWindowsOpenSshInitiatorRuntime
  let child: { readonly fiber: Fiber; readonly initiator: typeof registry.remoteInitiator; readonly runtime: SshInitiatorRuntime | undefined } | undefined
  let closed = false
  let chain: Promise<void> = Promise.resolve()

  const mode = configValue(config.mode)
  const hasLegacyBroker = configValue(config.team) !== undefined || configValue(config.broker) !== undefined
  const configuredMode = mode === undefined && hasLegacyBroker ? 'legacy-broker' : mode

  const resolveGate = () => inspectSshProfile(ctx).gate
  const mount = (
    scope: Context, gate: NonNullable<ReturnType<typeof resolveGate>>,
    initiator: typeof registry.remoteInitiator, windowsRuntime: SshInitiatorRuntime | undefined,
  ): void => {
    if (windowsRuntime !== undefined) {
      // The Registry has already bound this exact slot and owns its retirement.
      if (!closed && registry.remoteEnabled && registry.remoteStatus.state === 'ready'
        && registry.remoteInitiator === initiator && currentWindowsRuntime() === windowsRuntime) mountRemoteTools(scope, windowsRuntime)
      return
    }
    void scope.effect(async function* () {
      // POSIX remains exactly the undefined-initiator/non-Windows backend;
      // a Windows identity is never handed to the POSIX factory.
      if (initiator !== undefined || process.platform === 'win32') return
      const credentialRoot = registry.remoteCredentialRoot
      const managerOptions = {
        manifest: registry.remoteManifest, logger: scope.logger, custody: 'personal' as const, gate, resolveGate,
        managedKnownHostsFile: credentialRoot === undefined ? undefined : join(credentialRoot, 'known_hosts'),
      }
      const { createPosixInitiator } = await import('./initiator/posix.ts')
      if (closed || registry.remoteInitiator !== initiator) return
      const runtime = createPosixInitiator(managerOptions).runtime
      yield () => runtime.disposeAll()
      const rebind = bindSshInitiatorRebind(runtime, registry, initiator)
      const rebindFailed = () => { scope.logger.warn('multi-root remote tools: initiator manifest rebind failed') }
      scope.effect(() => registry.onRemoteChange(() => {
        try { void rebind()?.catch(rebindFailed) } catch { rebindFailed() }
      }))
      const initial = rebind()
      if (initial !== undefined) await initial
      mountRemoteTools(scope, runtime)
    })
  }

  const unmount = async (current: NonNullable<typeof child> | undefined): Promise<void> => {
    if (current === undefined || child !== current) return
    child = undefined
    await current.fiber.dispose()
    await current.fiber.await()
  }

  const sync = async (): Promise<void> => {
    if (closed) return
    const current = configValue(settings.read()) as RemoteSettingsValue | undefined
    const enabled = readRemoteSettingsValue(current, configuredMode, message => ctx.logger.warn(message))
    if (enabled) {
      await registry.configureRemote({ enabled: true, mode: 'personal' })
      if (closed) return
      if (!registry.remoteEnabled) { await unmount(child); return }
      if (child !== undefined && (child.initiator !== registry.remoteInitiator || child.runtime !== currentWindowsRuntime())) {
        // Dispose only the captured child, then reconcile against live facts again.
        await unmount(child)
      }
      if (closed || !registry.remoteEnabled || child !== undefined || registry.remoteStatus.state !== 'ready') return
      const initiator = registry.remoteInitiator
      const runtime = currentWindowsRuntime()
      if (process.platform === 'win32' ? runtime === undefined : initiator !== undefined) return
      const gate = resolveGate()
      if (gate !== undefined) child = { initiator, runtime, fiber: ctx.plugin(scope => mount(scope, gate, initiator, runtime)).ctx.fiber }
      return
    }
    try {
      await unmount(child)
    } finally {
      await registry.configureRemote({ enabled: false, mode: 'personal' })
    }
  }

  const changed = (): void => {
    chain = chain.then(sync).catch(error => {
      ctx.logger.warn(`multi-root remote tools: live switch sync failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const configuredEnabled = configValue(config.enabled)
  const initialEnabled = typeof configuredEnabled === 'boolean' ? configuredEnabled : registry.remoteEnabled
  const settings = installRemoteSettings(ctx, () => configValue(config.enabled) ?? initialEnabled, changed)
  const unsubscribe = registry.onRemoteChange(changed)
  ctx.effect(() => () => {
    closed = true
    unsubscribe()
    settings.fiber.dispose()
    return unmount(child).finally(() => registry.configureRemote({ enabled: false, mode: 'personal' }))
  })
  changed()
}
