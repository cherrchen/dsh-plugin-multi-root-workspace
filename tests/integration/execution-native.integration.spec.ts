import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { Context, symbols } from '@deepseek-ai/cordis'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'
import {
  createNativePlanA,
  developmentNativeProfile,
  rc5NativeProfile,
  type NativeLiveBinding,
  type NativeMutationRequest,
} from '@dsh-plugin-multi-root-workspace/execution/native'
import type { SandboxPolicy } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createFixtureEnforcement,
  createTestAuthority,
  targetsForPaths,
  testInvocation,
  testOrigin,
  testScope,
  type FixtureEnforcement,
  type TestAuthority,
} from '../support/execution-fixtures.ts'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'

const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'

type NativeCall = { method: string; args: readonly unknown[]; policy: SandboxPolicy }

class FixtureNativeProvider {
  readonly calls: NativeCall[] = []
  readonly registrations: string[] = []
  readonly nestedTargets: string[] = []
  nestedAdapter: ((request: NativeMutationRequest) => Promise<Result<unknown>>) | null = null
  nesting = false

  registerWritableRoot(root: string): void {
    this.registrations.push(root)
  }

  private allowed(targetPath: string, policy: SandboxPolicy): boolean {
    const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map(root => realpathSync(root))
    const canonical = (() => {
      let current = targetPath
      while (!existsSync(current)) current = dirname(current)
      return join(realpathSync(current), targetPath.slice(current.length))
    })()
    return roots.some(root => canonical === root || canonical.startsWith(root + (process.platform === 'win32' ? '\\' : '/')))
  }

  private guardAllowed(target: unknown, policy: SandboxPolicy): void {
    const targetPath = (target as { displayPath: string }).displayPath
    if (!this.allowed(targetPath, policy)) {
      throw Object.assign(new Error(`sandbox denied ${targetPath}`), { code: 'FS_SANDBOX_DENIED' })
    }
  }

  private version(targetPath: string): string {
    const stat = statSync(targetPath)
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
  }

  private checkExpected(targetPath: string, expected: unknown): void {
    if (expected === undefined || expected === null) return
    const guard = (expected as { guard?: { kind?: string; versionDigest?: string } }).guard
    if (guard?.kind === 'createIfAbsent' && existsSync(targetPath)) {
      throw Object.assign(new Error('target already exists'), { code: 'FS_NOT_OBSERVED' })
    }
    if ((guard?.kind === 'expectedVersion' || guard?.kind === 'replaceIfVersion') && existsSync(targetPath)) {
      if (guard.versionDigest !== this.version(targetPath)) {
        throw Object.assign(new Error('version changed'), { code: 'FS_STALE_VERSION' })
      }
    }
  }

  async writeText(target: unknown, content: unknown, expected: unknown, _signal: unknown, policy: SandboxPolicy): Promise<unknown> {
    this.calls.push({ method: 'writeText', args: [target, content, expected, _signal, policy], policy })
    this.guardAllowed(target, policy)
    const targetPath = (target as { displayPath: string }).displayPath
    if (!this.nesting && this.nestedAdapter !== null && !this.nestedTargets.includes(targetPath)) {
      this.nestedTargets.push(targetPath)
      this.nesting = true
      try {
        await this.nestedAdapter({
          method: 'writeText',
          target: { displayPath: this.nestedTargets[0]! },
          targetPath: this.nestedTargets[0]!,
          content: 'nested',
        })
      } finally {
        this.nesting = false
      }
    }
    this.checkExpected(targetPath, expected)
    mkdirSync(dirname(targetPath), { recursive: true })
    const operation = existsSync(targetPath) ? 'update' : 'create'
    writeFileSync(targetPath, String(content))
    return { operation, version: this.version(targetPath) }
  }

  async editText(target: unknown, edit: unknown, expected: unknown, _signal: unknown, policy: SandboxPolicy): Promise<unknown> {
    this.calls.push({ method: 'editText', args: [target, edit, expected, _signal, policy], policy })
    this.guardAllowed(target, policy)
    const targetPath = (target as { displayPath: string }).displayPath
    this.checkExpected(targetPath, expected)
    const { oldString, newString } = edit as { oldString: string; newString: string }
    const content = readFileSync(targetPath, 'utf8')
    if (!content.includes(oldString)) throw Object.assign(new Error('edit not found'), { code: 'FS_EDIT_NOT_FOUND' })
    writeFileSync(targetPath, content.split(oldString).join(newString))
    return { version: this.version(targetPath) }
  }

  async patchText(): Promise<never> {
    throw Object.assign(new Error('not implemented in test provider'), { code: 'FS_IO_ERROR' })
  }

  async deleteFile(target: unknown, expected: unknown, _signal: unknown, policy: SandboxPolicy): Promise<unknown> {
    this.calls.push({ method: 'deleteFile', args: [target, expected, _signal, policy], policy })
    this.guardAllowed(target, policy)
    const targetPath = (target as { displayPath: string }).displayPath
    this.checkExpected(targetPath, expected)
    unlinkSync(targetPath)
    return { deleted: true }
  }

  async writeBytes(): Promise<never> {
    throw Object.assign(new Error('not implemented in test provider'), { code: 'FS_IO_ERROR' })
  }

  async moveFile(): Promise<never> {
    throw Object.assign(new Error('not implemented in test provider'), { code: 'FS_IO_ERROR' })
  }
}

type Fixture = {
  base: string
  primary: string
  extra: string
  baseExtra: string
  scope: ExecutionScope
  origin: ReturnType<typeof testOrigin>
  authority: TestAuthority
  fixture: FixtureEnforcement
  provider: FixtureNativeProvider
  basePolicy: SandboxPolicy
  adapter: ReturnType<typeof createNativePlanA>
  liveSession: { id: string }
}

let active: Fixture | null = null

function makeFixture(options: { rc5?: boolean; withNested?: boolean } = {}): Fixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-exec-native-')))
  const primary = join(base, 'primary')
  const extra = join(base, 'extra')
  const baseExtra = join(base, 'base-extra')
  for (const directory of [primary, extra, baseExtra]) mkdirSync(directory)
  const origin = testOrigin()
  const scope = testScope({
    primary,
    roots: [{ id: 'extra', path: extra, access: 'read-write' }],
    mode: 'native',
    sessionMode: 'workspace-write',
  })
  const authority = createTestAuthority()
  const fixture = createFixtureEnforcement(authority, scope)
  const provider = new FixtureNativeProvider()
  const basePolicy: SandboxPolicy = {
    mode: 'workspace-write',
    workspaceRoot: primary,
    additionalWritableRoots: [baseExtra],
  }
  const liveSession = { id: 'session-native' }
  const live = (): NativeLiveBinding => ({ session: liveSession, policy: { ...basePolicy } })
  const adapter = createNativePlanA({
    enforcement: fixture.enforcement,
    capability: options.rc5 === true ? rc5NativeProfile(provider) : developmentNativeProfile(provider),
    resolveLive: () => ok(live()),
    resolveInvocation: input => ok(testInvocation({
      origin,
      tool: input.tool,
      kind: 'write',
      targets: targetsForPaths(scope, input.targets),
    })),
    verifyDispatch: ({ request, targetPaths }) => {
      if (request.method !== 'moveFile' && (request.target as { displayPath?: string }).displayPath !== targetPaths[0]) {
        return fail('native-contract-unsupported', 'dispatch target mismatch')
      }
      return ok(true as const)
    },
    verifyProvider: candidate => candidate === provider,
    platform,
    nowMonoMs: () => performance.now(),
  })
  if (options.withNested === true) {
    provider.nestedAdapter = request => adapter.mutate(request)
  }
  return { base, primary, extra, baseExtra, scope, origin, authority, fixture, provider, basePolicy, adapter, liveSession }
}

function writeRequest(targetPath: string, overrides: Partial<Extract<NativeMutationRequest, { method: 'writeText' }>> = {}) {
  return {
    method: 'writeText' as const,
    target: { displayPath: targetPath },
    targetPath,
    content: 'native payload',
    ...overrides,
  }
}

beforeEach(() => {
  active = makeFixture()
})

afterEach(() => {
  if (active !== null) rmSync(active.base, { recursive: true, force: true })
  active = null
})

describe('S6-3 Native Plan A real delegation', () => {
  const version = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')
  it.runIf(version === '0.2.2-rc.5' || version === '0.2.3-alpha.4')('limits a mounted DSH provider write to the admitted call outside temp grants', async () => {
    const tree = createFixtureWorkspace('execution-native')
    const ctx = new Context()
    const fibers: Array<Awaited<ReturnType<Context['plugin']>>> = []
    try {
      const primary = realpathSync(tree.workspace)
      const extra = realpathSync(tree.outside)
      const policy = { mode: 'workspace-write' as const, workspaceRoot: primary }
      fibers.push(await ctx.plugin(SessionProjectionRegistry))
      fibers.push(await ctx.plugin(SandboxPolicyService, policy))
      fibers.push(await ctx.plugin(SandboxedFileSystem, { cwd: primary }))
      const currentProvider = () => Reflect.get(ctx.fs, symbols.original) as typeof ctx.fs
      const provider = currentProvider()
      const path = join(extra, 'approved.txt')
      const target = await provider.resolve(path)
      const session = {}
      const scope = testScope({ primary, roots: [{ id: 'extra', path: extra, access: 'read-write' }], mode: 'native' })
      const authority = createTestAuthority()
      const { enforcement } = createFixtureEnforcement(authority, scope)
      const adapter = createNativePlanA({
        enforcement,
        capability: version === '0.2.2-rc.5' ? rc5NativeProfile(provider) : developmentNativeProfile(provider),
        resolveLive: () => ok({ session, policy }),
        resolveInvocation: input => ok(testInvocation({ tool: input.tool, targets: targetsForPaths(scope, input.targets) })),
        verifyProvider: candidate => candidate === currentProvider() && candidate instanceof SandboxedFileSystem,
        verifyDispatch: ({ request, targetPaths }) => request.method === 'writeText' && request.target === target && targetPaths[0] === path
          ? ok(true as const) : fail('native-contract-unsupported', 'unexpected mutation'),
      })
      const independent = async () => await ctx.fs.writeText(target, 'independent', undefined, undefined, policy)
      await expect(independent()).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      const result = await adapter.mutate(writeRequest(path, { target }))
      expect(result.ok, result.ok ? '' : result.error.message).toBe(true)
      await expect(independent()).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      expect(readFileSync(path, 'utf8')).toBe('native payload')
      expect(authority.state.calls).toHaveLength(1)
    } finally {
      while (fibers.length > 0) await fibers.pop()?.dispose()
      tree.dispose()
    }
  })

  it('delegates one verified native write with a private policy copy and preserves base permissions', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'file.txt')
    const result = await fixture.adapter.mutate(writeRequest(target))
    expect(result.ok).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('native payload')
    expect(fixture.provider.calls).toHaveLength(1)
    const policy = fixture.provider.calls[0]!.policy
    expect(policy.workspaceRoot).toBe(fixture.primary)
    expect([...(policy.additionalWritableRoots ?? [])].sort()).toEqual([fixture.baseExtra, fixture.extra].sort())
    expect(fixture.basePolicy.additionalWritableRoots).toEqual([fixture.baseExtra])
    expect(policy).not.toBe(fixture.basePolicy)
    expect(policy.additionalWritableRoots).not.toBe(fixture.basePolicy.additionalWritableRoots)
  })

  it('rejects wrapped provider methods and rc.5 unsupported variants', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'edit.txt')
    writeFileSync(target, 'before')
    fixture.provider.calls.length = 0
    const original = fixture.provider.writeText.bind(fixture.provider)
    const wrapped = async (...args: Parameters<FixtureNativeProvider['writeText']>) => await original(...args)
    ;(fixture.provider as unknown as { writeText: typeof wrapped }).writeText = wrapped
    const wrappedResult = await fixture.adapter.mutate(writeRequest(target, { content: 'after' }))
    expect(wrappedResult.ok).toBe(false)
    if (!wrappedResult.ok) expect(wrappedResult.error.code).toBe('native-contract-unsupported')
    expect(readFileSync(target, 'utf8')).toBe('before')
    expect(fixture.provider.calls).toHaveLength(0)

    const rc5 = makeFixture({ rc5: true })
    try {
      const rcTarget = join(rc5.extra, 'rc5.txt')
      writeFileSync(rcTarget, 'old')
      const edit = await rc5.adapter.mutate({
        method: 'editText',
        target: { displayPath: rcTarget },
        targetPath: rcTarget,
        edit: { oldString: 'old', newString: 'new' },
      })
      expect(edit.ok).toBe(false)
      if (!edit.ok) expect(edit.error.code).toBe('native-contract-unsupported')
      expect(readFileSync(rcTarget, 'utf8')).toBe('old')
      expect(rc5.provider.calls).toHaveLength(0)
      expect(rc5.provider.registrations).toEqual([])
    } finally {
      rmSync(rc5.base, { recursive: true, force: true })
    }
  })

  it('re-admits every later, parallel or nested call and never registers session roots', async () => {
    const fixture = makeFixture()
    try {
      const firstTarget = join(fixture.extra, 'first.txt')
      const first = await fixture.adapter.mutate(writeRequest(firstTarget))
      expect(first.ok).toBe(true)
      expect(fixture.authority.state.calls).toHaveLength(1)

      fixture.authority.state.revoked = true
      const denied = await fixture.adapter.mutate(writeRequest(join(fixture.extra, 'denied.txt')))
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.error.code).toBe('admission-denied')
      expect(fixture.authority.state.calls).toHaveLength(2)
      expect(existsSync(join(fixture.extra, 'denied.txt'))).toBe(false)

      fixture.authority.state.revoked = false
      const parallelTargets = [join(fixture.extra, 'parallel-a.txt'), join(fixture.extra, 'parallel-b.txt')]
      const parallel = await Promise.all(parallelTargets.map(target => fixture.adapter.mutate(writeRequest(target))))
      expect(parallel.every(result => result.ok)).toBe(true)
      expect(fixture.authority.state.calls).toHaveLength(4)

      const nestedTarget = join(fixture.extra, 'nested.txt')
      fixture.provider.nestedAdapter = request => fixture.adapter.mutate(request)
      const nested = await fixture.adapter.mutate(writeRequest(nestedTarget))
      expect(nested.ok).toBe(true)
      expect(fixture.authority.state.calls).toHaveLength(6)
      expect(fixture.provider.registrations).toEqual([])
      expect(readFileSync(join(fixture.extra, 'first.txt'), 'utf8')).toBe('native payload')
      expect(readFileSync(join(fixture.extra, 'nested.txt'), 'utf8')).toBe('native payload')
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  it('preserves native FS_STALE_VERSION and FS_NOT_OBSERVED failures without rewriting', async () => {
    const fixture = active!
    const target = join(fixture.extra, 'guarded.txt')
    writeFileSync(target, 'original')
    const conflict = await fixture.adapter.mutate(writeRequest(target, {
      expected: { guard: { kind: 'createIfAbsent' } },
    }))
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('FS_NOT_OBSERVED')
    expect(readFileSync(target, 'utf8')).toBe('original')

    const stale = await fixture.adapter.mutate(writeRequest(target, {
      expected: { guard: { kind: 'expectedVersion', versionDigest: 'wrong-version' } },
    }))
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('FS_STALE_VERSION')
    expect(readFileSync(target, 'utf8')).toBe('original')

    const deleted = await fixture.adapter.mutate({
      method: 'deleteFile',
      target: { displayPath: target },
      targetPath: target,
    })
    expect(deleted.ok).toBe(true)
    expect(existsSync(target)).toBe(false)
  })
})
