/**
 * Focused production wiring checks for the root sandbox provider: confine,
 * restrictedExecution and clampedExecution delegate to the package Enhanced
 * sandbox implementation while preserving the installed sync/async shape,
 * root mint ledger calls, and host SandboxUnavailableError wording.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { canonicalPath, SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'
import type { ConfinedArgv, SandboxMode, SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { MultiRootSandboxProvider } from '../src/sandbox.ts'
import { MultiRootScopeService } from '../src/scope.ts'
import { mountCompat } from './support/compat.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

let fixture: FixtureWorkspace
const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []

beforeEach(() => {
  fixture = createFixtureWorkspace('production-sandbox')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (fibers.length > 0) await fibers.pop()?.dispose()
  fixture.dispose()
})

type ChainInternals = { chain: Array<'seatbelt' | 'landlock'>; landlockLauncher?: string }

async function mountProvider(base: (argv: readonly string[], policy: SandboxPolicy) => ConfinedArgv, internals: ChainInternals) {
  const ctx = new Context()
  ctx.provide('sandboxPolicy', {} as never)
  fibers.push(await ctx.plugin(MultiRootScopeService))
  await mountCompat(ctx)
  fibers.push(await ctx.plugin(MultiRootSandboxProvider, {}))
  const provider = ctx.sandbox as MultiRootSandboxProvider
  provider.internals = { ...internals }
  vi.spyOn(LocalSandboxProvider.prototype, 'confine')
    .mockImplementation(base as unknown as typeof LocalSandboxProvider.prototype.confine)
  return { ctx, provider }
}

function seatbeltBase(argv: readonly string[], policy: SandboxPolicy): ConfinedArgv {
  const profile = policy.mode === 'read-only'
    ? '(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))'
    : `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath "${policy.workspaceRoot}"))`
  return {
    argv: ['sandbox-exec', '-p', profile, '--', ...argv],
    enforcement: 'full',
    denialSignatures: ['operation not permitted'],
    runnerFailureRules: [],
  }
}

describe('production sandbox execution delegation', () => {
  it('preserves synchronous confine, restricted and clamped shapes while minting through root scope', async () => {
    const { ctx, provider } = await mountProvider(seatbeltBase, { chain: ['seatbelt'] })
    const extra = join(fixture.base, 'extra')
    mkdirSync(extra)
    const extraCanonical = canonicalPath(extra)
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'extra', path: extraCanonical, recordedPath: extraCanonical, access: 'read-write' },
    ])
    const remember = vi.spyOn(ctx.multiRootScope, 'rememberProfile')
    const policy = (mode: SandboxMode): SandboxPolicy => ({ mode: mode === 'danger-full-access' ? 'workspace-write' : mode, workspaceRoot: fixture.workspace })
    const escapeSexp = (value: string): string => JSON.stringify(value).slice(1, -1)

    const confined = provider.confine(['bash', '-c', 'true'], policy('workspace-write')) as unknown as ConfinedArgv
    expect(typeof (confined as unknown as { then?: unknown }).then).not.toBe('function')
    expect(confined.argv.join(' ')).toContain(`(subpath "${escapeSexp(extraCanonical)}")`)

    const restricted = provider.restrictedExecution(
      { mode: 'danger-full-access', workspaceRoot: fixture.workspace },
      [extraCanonical],
    ) as unknown as ConfinedArgv
    expect(typeof (restricted as unknown as { then?: unknown }).then).not.toBe('function')
    expect(restricted.argv.join(' ')).toContain(`(deny file-write* (subpath "${escapeSexp(extraCanonical)}")`)

    const clamped = provider.clampedExecution(
      { mode: 'danger-full-access', workspaceRoot: fixture.workspace },
      [],
      undefined,
      fixture.workspace,
    ) as unknown as ConfinedArgv
    expect(typeof (clamped as unknown as { then?: unknown }).then).not.toBe('function')
    expect(clamped.argv.join(' ')).toContain(`(subpath "${escapeSexp(fixture.workspace)}")`)
    expect(remember).toHaveBeenCalledTimes(3)
    expect(remember.mock.calls.map(call => call[1].form)).toEqual(['ambient', 'ambient', 'clamped'])
  })

  it('maps package dialect failures to the host SandboxUnavailableError and message', async () => {
    const landlockBase = (argv: readonly string[], policy: SandboxPolicy): ConfinedArgv => ({
      argv: policy.mode === 'read-only'
        ? ['/nonexistent/landlock-run', '--ro', '/', '--rw', '/dev/null', '--', ...argv]
        : ['/nonexistent/landlock-run', '--ro', '/', '--rw', '/dev/null', '--rw', policy.workspaceRoot, '--', ...argv],
      enforcement: 'full',
      denialSignatures: ['permission denied'],
      runnerFailureRules: [],
    })
    const { ctx, provider } = await mountProvider(landlockBase, { chain: ['landlock'], landlockLauncher: '/nonexistent/landlock-run' })
    const parent = canonicalPath(fixture.outside)
    const child = join(parent, 'denied')
    ctx.multiRootScope.setAdditionalRoots(fixture.workspace, [
      { id: 'parent', path: parent, recordedPath: parent, access: 'read-write' },
      { id: 'child', path: child, recordedPath: child, access: 'read-only', withheld: true },
    ])
    let failure: unknown
    try {
      provider.confine(['bash', '-c', 'true'], { mode: 'read-only', workspaceRoot: fixture.workspace })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(SandboxUnavailableError)
    expect(failure).toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })
    const detail = `multi-root workspace: cannot apply the additional workspace roots (writable: [${parent}], denied: [${child}]) `
      + `under the primary root ${canonicalPath(fixture.workspace)} — `
      + `landlock cannot deny [${child}] inside a writable grant — its launcher only supports allowlist union`
    expect((failure as Error).message).toBe(new SandboxUnavailableError('read-only', detail).message)
  })
})
