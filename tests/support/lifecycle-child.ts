import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionStore } from './session.ts'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { getProductionRuntime } from '../../src/production/runtime.ts'
import { Context, symbols } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { serveManagedChild } from '@dsh-plugin-multi-root-workspace/distribution/launcher'
import { createManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createCommandsHost } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { ensureWindowsUserOwner } from './windows.ts'
import { installedAuthority } from '../../src/production/installed-authority.ts'
import { mountRegistryStack } from './registry-stack.ts'
import { mountDshNativeWorld, startLifecycleAuthority } from './lifecycle-fixtures.ts'

const base = process.argv[2]!
const primary = join(base, 'primary')
if (process.argv[3] === 'native-fixture') {
  ensureWindowsUserOwner()
  const { serveInheritedNative } = await import('../../src/production/launcher.ts')
  const { inheritedNativeFixture } = await import('./inherited-native.ts')
  if (process.argv[5]?.endsWith('-mode')) {
    const { serveInheritedHost } = await import('../../src/production/launcher.ts')
    const { inheritedEnhancedFixture } = await import('./inherited-enhanced.ts')
    await serveInheritedHost(mode => mode === 'enhanced' && process.argv[5] !== 'mixed-mode'
      ? inheritedEnhancedFixture(base) : inheritedNativeFixture(base))
  } else await serveInheritedNative(descriptor => inheritedNativeFixture(base,
    process.argv[5] === 'native-worktree' ? descriptor : undefined))
} else await serveManagedChild(async input => {
  if (input.authorityAddress) {
    ensureWindowsUserOwner()
    const stack = await mountRegistryStack(join(base, 'legacy'), {}, {
      beforeGate: async ctx => {
        await ctx.plugin(SessionProjectionRegistry)
        await ctx.plugin(SessionStore)
        await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: primary })
        await ctx.plugin(MultiRootFileSystem, { cwd: primary })
        await ctx.plugin(MultiRootSandboxProvider, {})
        ctx.provide('profileContext', { dir: primary } as never)
      },
    })
    const installed = installedAuthority(stack.ctx)
    const authority = installed?.host
    if (!authority || !installed.identity || existsSync(stack.storeFile)) throw new Error('inherited attachment failed')
    // The Registry composition has no real tool guard, including when the
    // trusted installation supplied a verified catalog.
    const runtime = await getProductionRuntime(stack.ctx)
    if (!runtime.ok || runtime.value.identity !== installed.identity) throw new Error('wrong production identity')
    const state = runtime.value.managedHost.currentState()
    if (state.ready || state.refusal?.code !== 'capability-missing') throw new Error('unexpected production readiness')
    if (input.evidencePin) {
      if (state.verified.context !== input.evidencePin.certification || state.verified.enabled.length ||
        !runtime.value.managedHost.capabilityResolver || 'catalogBytes' in input) throw new Error('wrong inherited catalog')
      const ticket = installed.launch.ticket
      if (!ticket) throw new Error('missing ticket')
      const world = await mountDshNativeWorld(primary)
      try {
        for (const attempted of [ticket, { ...ticket }]) {
          const replay = createManagedHost({
            ...input, ticket: attempted, hostKind: input.host, budget: installed.launch.budget,
            authority: authority.facade, providers: world, config: installed.identity.config, connection: installed.identity.connection,
          })
          if (replay.ok || replay.error.code !== 'invalid-composition') throw new Error('replayed evidence')
        }
      } finally { await world.dispose() }
      writeFileSync(join(base, input.profile.run + '.evidence'), state.verified.context)
      return { host: runtime.value.managedHost, async release() { await stack.dispose() } }
    }
    const world = await mountDshNativeWorld(primary)
    const result = createManagedHost({
      ...input, hostKind: input.host, budget: installed.launch.budget, authority: authority.facade,
      providers: world, config: installed.identity.config, connection: installed.identity.connection,
    })
    if (!result.ok) throw new Error(result.error.code)
    writeFileSync(join(base, input.profile.run + '.cli'), authority.role + ':' + authority.generation)
    return { host: result.value, async release() { await world.dispose(); await stack.dispose() } }
  }
  const auth = await startLifecycleAuthority({
    root: join(base, 'child-store'), endpointDirectory: join(base, 'ipc'),
    primaryRoot: primary, store: input.profile.store, profileId: input.profile.id, run: input.profile.run,
    anchor: input.profile.anchor, fakePhysicalPaths: [primary],
  })
  if (!(await auth.bindOrigin()).ok || !(await auth.register()).ok) throw new Error('registration failed')
  const world = input.mode === 'native' ? await mountDshNativeWorld(primary) : undefined
  const build = () => createManagedHost({
    ...input, hostKind: input.host, budget: auth.budget, authority: auth.facade,
    ...(world ? { providers: world } : {
      enhanced: {
        sandboxBase: argv => ({ argv }),
        resolveInvocation: () => fail('invalid-ref', 'no file invocation in this CLI session'),
      },
    }),
  })
  const result = build()
  if (input.mode === 'enhanced' && build().ok) throw new Error('replayed boot')
  if (!result.ok) throw new Error(result.error.code)
  const host = result.value
  const ctx = world?.ctx ?? new Context()
  const release = world ? [] : [
    ctx.provide('fs', host.providers.fs as never),
    ctx.provide('sandbox', host.providers.sandbox as never),
  ]
  const unwrap = (service: object) => Reflect.get(service, symbols.original) ?? service
  if (unwrap(ctx.fs) !== host.providers.fs || unwrap(ctx.sandbox) !== host.providers.sandbox) throw new Error('wrong live pair')
  const cli = host.host('cli', {
    kernelTrusted: true,
    sessions: () => [{ id: auth.origin.session, epoch: auth.origin.epoch, header: world?.session.header ?? { cwd: primary }, live: true }],
    execute: async (_, command) => {
      if (command.kind !== 'list') return fail('invalid-arguments', 'expected list')
      const list = await auth.list()
      return list.ok ? ok(list.value.rows) : list
    },
  }) as ReturnType<typeof createCommandsHost>
  const response = await cli.execute({ name: '/workspace-folders', subcommand: 'list', sessionId: auth.origin.session })
  if (!response.ok || !response.value.output.includes('/add-dirs')) throw new Error('command dispatch failed')
  writeFileSync(join(base, input.profile.run + '.cli'), response.value.output)
  return {
    host,
    async release() {
      for (const remove of release.reverse()) remove()
      await world?.dispose()
      await auth.dispose()
      if (!cli.isDisposed() || existsSync(join(base, 'fail-cleanup'))) throw new Error('cleanup failed')
    },
  }
})
