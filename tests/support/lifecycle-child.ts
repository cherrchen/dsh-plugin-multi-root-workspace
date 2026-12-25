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
await serveManagedChild(async input => {
  if (input.authorityAddress) {
    ensureWindowsUserOwner()
    const stack = await mountRegistryStack(join(base, 'legacy'), {}, {
      beforeGate: async ctx => { ctx.provide('profileContext', { dir: primary } as never) },
    })
    const installed = installedAuthority(stack.ctx)
    const authority = installed?.host
    if (!authority || !installed.identity || existsSync(stack.storeFile)) throw new Error('inherited attachment failed')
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
