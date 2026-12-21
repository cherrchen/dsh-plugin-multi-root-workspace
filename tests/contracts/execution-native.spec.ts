import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNativePlanA,
  developmentNativeProfile,
  nativeVariantVerdict,
  rc5NativeProfile,
  type NativeLiveBinding,
  type NativeMutationRequest,
} from '@dsh-plugin-multi-root-workspace/execution/native'
import type { SandboxPolicy } from '../../packages/execution/src/internal/dialects.ts'
import {
  createFixtureEnforcement,
  createTestAuthority,
  directScope,
  testInvocation, testBudget,
} from '../support/execution-fixtures.ts'

let baseDirectory = ''

beforeEach(() => {
  baseDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-native-contract-')))
  mkdirSync(join(baseDirectory, 'primary'))
  mkdirSync(join(baseDirectory, 'extra'))
})

afterEach(() => {
  if (baseDirectory !== '') rmSync(baseDirectory, { recursive: true, force: true })
  baseDirectory = ''
})

function fixturePaths() {
  return {
    primary: join(baseDirectory, 'primary'),
    extra: join(baseDirectory, 'extra'),
  }
}

type ProviderCall = { method: string; args: readonly unknown[] }
type FakeNative = {
  calls: ProviderCall[]
  registerWritableRoot: (root: string) => void
  writeText: (...args: unknown[]) => Promise<unknown>
  writeBytes?: (...args: unknown[]) => Promise<unknown>
  editText?: (...args: unknown[]) => Promise<unknown>
  patchText?: (...args: unknown[]) => Promise<unknown>
  deleteFile?: (...args: unknown[]) => Promise<unknown>
  moveFile?: (...args: unknown[]) => Promise<unknown>
}

function fakeNative(overrides: Partial<FakeNative> = {}): FakeNative {
  const calls: ProviderCall[] = []
  const provider: FakeNative = {
    calls,
    registerWritableRoot() {},
    async writeText(...args: unknown[]) {
      calls.push({ method: 'writeText', args })
      return { operation: 'update', version: 'v2' }
    },
    async writeBytes(...args: unknown[]) {
      calls.push({ method: 'writeBytes', args })
      return { operation: 'update', version: 'v2' }
    },
    async editText(...args: unknown[]) {
      calls.push({ method: 'editText', args })
      return { operation: 'update', version: 'v3' }
    },
    async patchText(...args: unknown[]) {
      calls.push({ method: 'patchText', args })
      return { operation: 'update', version: 'v3' }
    },
    async deleteFile(...args: unknown[]) {
      calls.push({ method: 'deleteFile', args })
      return { before: 'old' }
    },
    async moveFile(...args: unknown[]) {
      calls.push({ method: 'moveFile', args })
      return { operation: 'update', version: 'v4' }
    },
    ...overrides,
  }
  return provider
}

function policy(mode: SandboxPolicy['mode'] = 'workspace-write', extra: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { mode, workspaceRoot: fixturePaths().primary, ...extra }
}

const LIVE_SESSION = { id: 'session-1' }

function live(_provider: FakeNative, basePolicy: SandboxPolicy = policy()): NativeLiveBinding {
  return { session: LIVE_SESSION, policy: { ...basePolicy } }
}

function setup(options: {
  provider?: FakeNative
  policy?: SandboxPolicy
  roots?: { id: string; path: string; access: 'inherit' | 'read-only' | 'read-write' }[]
  sessionMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  capability?: ReturnType<typeof rc5NativeProfile>
  liveOverride?: () => Result<NativeLiveBinding>
} = {}) {
  const provider = options.provider ?? fakeNative()
  const paths = fixturePaths()
  const basePolicy = options.policy ?? policy()
  const roots = options.roots ?? [{ id: 'root-a', path: paths.extra, access: 'read-write' as const }]
  const scope = directScope({
    primary: paths.primary,
    roots,
    sessionMode: options.sessionMode ?? 'workspace-write',
  })
  const authority = createTestAuthority()
  const fixture = createFixtureEnforcement(authority, scope)
  let liveCall = 0
  const adapter = createNativePlanA({
    enforcement: fixture.enforcement,
    capability: options.capability ?? developmentNativeProfile(provider),
    resolveLive: () => {
      liveCall += 1
      if (options.liveOverride !== undefined) return options.liveOverride()
      return ok(live(provider, basePolicy))
    },
    resolveInvocation: input => ok(testInvocation({
      call: input.callId as never,
      tool: input.tool,
      kind: 'write',
      policy: input.policy as never,
      targets: roots.filter(root => input.targets.some(path => path.startsWith(root.path)))
        .map(root => ({ member: root.id as never, components: [] })),
      ...(input.approval === undefined ? {} : { approval: input.approval }),
      ...(input.parentCallId === undefined ? {} : { parent: input.parentCallId as never }),
    })),
    verifyDispatch: ({ request, targetPaths }) => {
      if (request.method !== 'moveFile' && (request.target as { displayPath?: string }).displayPath !== targetPaths[0]) {
        return fail('native-contract-unsupported', 'dispatch target mismatch')
      }
      return ok(true as const)
    },
    verifyProvider: candidate => candidate === provider,
  })
  return { adapter, provider, authority, fixture, scope, basePolicy, liveCall: () => liveCall, paths }
}

function writeRequest(overrides: Partial<Extract<NativeMutationRequest, { method: 'writeText' }>> = {}): Extract<NativeMutationRequest, { method: 'writeText' }> {
  const path = join(fixturePaths().extra, 'file.txt')
  return {
    method: 'writeText',
    target: { displayPath: path, targetKey: path },
    targetPath: path,
    content: 'payload',
    ...overrides,
  }
}

describe('Native Plan A single-call file increment', () => {
  it('requires matching dispatch arguments and an unchanged live policy', async () => {
    const provider = fakeNative()
    const { adapter } = setup({ provider })
    const mismatch = await adapter.mutate(writeRequest({ target: {} }))
    expect(mismatch).toMatchObject({ ok: false, error: { code: 'native-contract-unsupported' } })
    let checks = 0
    const changing = setup({
      provider,
      liveOverride: () => ok(live(provider, policy(++checks === 1 ? 'workspace-write' : 'read-only'))),
    })
    const changed = await changing.adapter.mutate(writeRequest())
    expect(changed).toMatchObject({ ok: false, error: { code: 'stale-authorization' } })
    expect(provider.calls).toHaveLength(0)
  })

  it('delegates one verified native write with a private policy copy and preserves independent base roots', async () => {
    const basePolicy = policy('workspace-write', { additionalWritableRoots: ['/base-extra'] })
    const provider = fakeNative()
    const { adapter, paths } = setup({ provider, policy: basePolicy })
    const request = writeRequest()
    const result = await adapter.mutate(request)
    expect(result.ok).toBe(true)
    expect(provider.calls).toHaveLength(1)
    const args = provider.calls[0]!.args
    const policyCopy = args[4] as SandboxPolicy
    expect(args[0]).toBe(request.target)
    expect(args).toHaveLength(5)
    expect(policyCopy.workspaceRoot).toBe(paths.primary)
    expect(policyCopy.mode).toBe('workspace-write')
    expect([...(policyCopy.additionalWritableRoots ?? [])].sort()).toEqual(['/base-extra', paths.extra].sort())
    expect(basePolicy.additionalWritableRoots).toEqual(['/base-extra'])
    expect(provider.calls[0]!.method).toBe('writeText')
  })

  it('requires workspace-write and rejects unsupported rc.5 methods or split moves before invoking', async () => {
    const provider = fakeNative()
    const rc5 = setup({ provider, capability: rc5NativeProfile(provider) })
    const bytes = await rc5.adapter.mutate({ method: 'writeBytes', target: {}, targetPath: join(fixturePaths().extra, 'bytes'), data: new Uint8Array([1]) })
    expect(bytes).toMatchObject({ ok: false, error: { code: 'native-contract-unsupported' } })
    const edit = await rc5.adapter.mutate({ method: 'editText', target: {}, targetPath: join(fixturePaths().extra, 'file.txt'), edit: { oldString: 'a', newString: 'b' } })
    expect(edit.ok).toBe(false)
    if (!edit.ok) expect(edit.error.code).toBe('native-contract-unsupported')
    const move = await rc5.adapter.mutate({ method: 'moveFile', source: {}, destination: {}, sourcePath: join(fixturePaths().extra, 'a'), destinationPath: join(fixturePaths().extra, 'b') })
    expect(move.ok).toBe(false)
    if (!move.ok) expect(move.error.code).toBe('native-contract-unsupported')
    expect(provider.calls).toHaveLength(0)

    const fullProvider = fakeNative()
    const full = setup({ provider: fullProvider, sessionMode: 'danger-full-access', policy: policy('danger-full-access') })
    const fullResult = await full.adapter.mutate(writeRequest())
    expect(fullResult.ok).toBe(false)
    if (!fullResult.ok) expect(fullResult.error.code).toBe('native-contract-unsupported')
    const readOnlyProvider = fakeNative()
    const readOnly = setup({ provider: readOnlyProvider, sessionMode: 'read-only', policy: policy('read-only') })
    const readOnlyResult = await readOnly.adapter.mutate(writeRequest())
    expect(readOnlyResult.ok).toBe(false)
    if (!readOnlyResult.ok) expect(readOnlyResult.error.code).toBe('native-contract-unsupported')
    expect(fullProvider.calls).toHaveLength(0)
    expect(readOnlyProvider.calls).toHaveLength(0)
  })

  it('rejects a wrapped or replaced provider method and never registers Session roots', async () => {
    const provider = fakeNative()
    let registrations = 0
    provider.registerWritableRoot = () => { registrations += 1 }
    const { adapter } = setup({ provider })
    const original = provider.writeText
    provider.writeText = async (...args: unknown[]) => await original(...args)
    const replaced = await adapter.mutate(writeRequest())
    expect(replaced.ok).toBe(false)
    if (!replaced.ok) expect(replaced.error.code).toBe('native-contract-unsupported')
    expect(provider.calls).toHaveLength(0)
    expect(registrations).toBe(0)
  })

  it('re-admits every later, parallel or nested call and never reuses a private policy copy', async () => {
    const provider = fakeNative()
    const { adapter, authority } = setup({ provider })
    const first = await adapter.mutate(writeRequest())
    const second = await adapter.mutate(writeRequest())
    expect(first.ok && second.ok).toBe(true)
    expect(authority.state.calls).toHaveLength(2)
    const firstPolicy = provider.calls[0]!.args[4]
    const secondPolicy = provider.calls[1]!.args[4]
    expect(firstPolicy).not.toBe(secondPolicy)

    authority.state.revoked = true
    const denied = await adapter.mutate(writeRequest())
    expect(denied.ok).toBe(false)
    expect(provider.calls).toHaveLength(2)

    let nestedResult: unknown
    let nestedDepth = 0
    const nestedHolder: { adapter?: { mutate: (request: NativeMutationRequest) => Promise<Result<unknown>> } } = {}
    const nestedProvider = fakeNative({
      async writeText(...args: unknown[]) {
        nestedProvider.calls.push({ method: 'writeText', args })
        if (nestedDepth === 0) {
          nestedDepth += 1
          nestedResult = await nestedHolder.adapter!.mutate(writeRequest())
        }
        return { operation: 'update', version: 'v1' }
      },
    })
    authority.state.revoked = false
    const nestedSetup = setup({ provider: nestedProvider })
    nestedHolder.adapter = nestedSetup.adapter
    const outer = await nestedSetup.adapter.mutate(writeRequest())
    expect(outer.ok).toBe(true)
    expect(nestedResult).toMatchObject({ ok: true })
    expect(nestedSetup.authority.state.calls).toHaveLength(2)
  })

  it('preserves native FS_STALE_VERSION and FS_NOT_OBSERVED failures without rewriting', async () => {
    for (const code of ['FS_STALE_VERSION', 'FS_NOT_OBSERVED']) {
      const provider = fakeNative({
        async writeText() {
          throw Object.assign(new Error(`native failure ${code}`), { code })
        },
      })
      const { adapter } = setup({ provider })
      const result = await adapter.mutate(writeRequest())
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe(code)
        expect(result.error.message).toBe(`native failure ${code}`)
      }
    }
  })

  it('rejects a stale live session after admission before delegating', async () => {
    const provider = fakeNative()
    let calls = 0
    const { adapter } = setup({
      provider,
      liveOverride: () => {
        calls += 1
        return ok(live(provider, policy()))
      },
    })
    const result = await adapter.mutate(writeRequest())
    expect(result.ok).toBe(true)
    expect(calls).toBe(2)
    expect(provider.calls).toHaveLength(1)

    let flip = 0
    const staleProvider = fakeNative()
    const stale = setup({
      provider: staleProvider,
      liveOverride: () => {
        flip += 1
        return ok({ ...live(staleProvider, policy()), session: { id: flip === 1 ? 'session-1' : 'session-2' } })
      },
    })
    const changed = await stale.adapter.mutate(writeRequest())
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.error.code).toBe('stale-authorization')
    expect(staleProvider.calls).toHaveLength(0)
  })

  it('reports Native variant verdicts without promoting unknown or unsupported paths', () => {
    expect(nativeVariantVerdict('grant.deny.full', { version: '0.2.2-rc.5' }).status).toBe('UNSUPPORTED')
    expect(nativeVariantVerdict('pty.owner', { version: '0.2.2-rc.5' }).status).toBe('UNVERIFIED')
    expect(nativeVariantVerdict('process.confine.extra', { platform: 'win32' }).status).toBe('UNSUPPORTED')
    expect(nativeVariantVerdict('some.future.variant').status).toBe('UNVERIFIED')
  })
})

describe('Native operation argument and denial boundaries', () => {
  it('delegates approved development methods with their original arguments and a private policy', async () => {
    const { adapter, provider, basePolicy } = setup()
    const { target, targetPath } = writeRequest()
    const signal = new AbortController().signal
    const common = { target, targetPath, signal, expected: 'basis' }
    const data = new Uint8Array([1, 2])
    const edit = { old: 'x', new: 'y' }
    const hunks = [{ lines: ['-x', '+y'] }]
    for (const request of [
      { ...common, method: 'writeBytes', data, tool: 'write' },
      { ...common, method: 'editText', edit },
      { ...common, method: 'patchText', hunks },
    ] as const) {
      const result = await adapter.mutate(request)
      expect(result.ok, JSON.stringify(result)).toBe(true)
    }
    expect(provider.calls.map(call => call.method)).toEqual(['writeBytes', 'editText', 'patchText'])
    for (const [index, call] of provider.calls.entries()) {
      expect(call.args.slice(0, 4)).toEqual([target, [data, edit, hunks][index], 'basis', signal])
      expect(call.args[4]).not.toBe(basePolicy)
      expect(call.args[4]).toMatchObject({ additionalWritableRoots: [fixturePaths().extra] })
    }
  })

  it('validates both move paths under one admission and preserves primary access across a narrowed policy', async () => {
    const provider = fakeNative()
    const capability = { ...developmentNativeProfile(provider), supportedMethods: ['moveFile'] as const, supportsSingleCallMove: true }
    const { adapter, paths, authority, fixture, scope } = setup({ provider, capability, policy: policy('workspace-write', {
      workspaceRoot: join(fixturePaths().primary, 'narrow'),
    }) })
    const sourcePath = join(paths.primary, 'source')
    const destinationPath = join(paths.extra, 'destination')
    const request = {
      method: 'moveFile' as const, source: { displayPath: sourcePath }, destination: { displayPath: destinationPath },
      sourcePath, destinationPath, budget: testBudget(),
    }
    expect(await adapter.mutate(request)).toMatchObject({ ok: true })
    expect(authority.state.calls).toHaveLength(1)
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0]?.args.at(-1)).toMatchObject({ additionalWritableRoots: expect.arrayContaining([paths.primary, paths.extra]) })
    fixture.setScope({ ...scope, deniedRoots: [paths.extra] })
    expect((await adapter.mutate(request)).ok).toBe(false)
    expect(provider.calls).toHaveLength(1)
  })

  it('refuses stale provider identity, missing operations, and withdrawn authority before delegation', async () => {
    const changed = setup()
    Object.setPrototypeOf(changed.provider, {})
    expect(await changed.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'invalid-composition' } })
    const unavailable = setup()
    unavailable.fixture.setScope({ ...unavailable.scope, authority: 'unavailable' })
    expect(await unavailable.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'authority-unavailable' } })
    const readonly = setup({ sessionMode: 'read-only' })
    expect(await readonly.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'native-contract-unsupported' } })
    const missing = setup({ provider: fakeNative({ writeBytes: undefined }) })
    const { target, targetPath } = writeRequest()
    expect(await missing.adapter.mutate({ method: 'writeBytes', target, targetPath, data: new Uint8Array() }))
      .toMatchObject({ error: { code: 'native-contract-unsupported' } })
    const provider = fakeNative()
    let count = 0
    const stale = setup({ provider, liveOverride: () => ++count === 1 ? ok(live(provider)) : fail('session-stale', 'gone') })
    expect(await stale.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'session-stale' } })
    for (const item of [changed, unavailable, readonly, missing, stale]) expect(item.provider.calls).toEqual([])
    const failed = setup({ provider: fakeNative({ writeText: async () => { throw new Error('native failed') } }) })
    expect(await failed.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'native-error' } })
  })

  it('declines unavailable policy and move capabilities before admission', async () => {
    const provider = fakeNative()
    const capability = developmentNativeProfile(provider)
    const unsupported = setup({ provider, capability: { ...capability, supportsPerCallPolicy: false } })
    expect(await unsupported.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'native-contract-unsupported' } })
    const move = setup({ provider, capability: { ...capability, supportedMethods: ['moveFile'] } })
    expect(await move.adapter.mutate({
      method: 'moveFile', source: {}, destination: {}, sourcePath: 'a', destinationPath: 'b',
    })).toMatchObject({ error: { code: 'native-contract-unsupported' } })
    expect(nativeVariantVerdict('grant.deny.full', { sessionMode: 'danger-full-access' }).status).toBe('UNSUPPORTED')
    expect(unsupported.authority.state.calls).toHaveLength(0)
    expect(move.authority.state.calls).toHaveLength(0)
    expect(provider.calls).toHaveLength(0)
  })

  it('preserves cancellation and session failure without invoking the provider', async () => {
    const cancelled = setup()
    expect(await cancelled.adapter.mutate(writeRequest({ signal: AbortSignal.abort() })))
      .toMatchObject({ error: { code: 'cancelled' } })
    const stale = setup({ liveOverride: () => fail('session-stale', 'gone') })
    expect(await stale.adapter.mutate(writeRequest())).toMatchObject({ error: { code: 'session-stale' } })
    expect([...cancelled.provider.calls, ...stale.provider.calls]).toEqual([])
  })
})
