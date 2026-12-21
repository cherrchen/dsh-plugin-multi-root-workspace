import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createEnhancedProviders,
  createEnhancedSandboxProvider,
  denyProfileArgs,
  DialectUnrecognizedError,
  graftProfileArgs,
  parseWindowsProfile,
  restrictProfileArgs,
  restrictWindowsProfile,
  rootDenySid,
  validateEnhancedPair,
  widenProfileArgs,
  widenWindowsProfile,
  workspaceScopeSid,
  type SandboxPolicy,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { authorizeWritePath } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { detectDialect } from '../../packages/execution/src/internal/dialects.ts'
import { isWindowsProfile } from '../../packages/execution/src/internal/windows-profile.ts'
import { createFileEffectEngine } from '../../packages/execution/src/internal/file-effects.ts'
import {
  asId,
  createFixtureEnforcement,
  createTestAuthority,
  directScope,
  invocationBuilder,
  testBudget,
  testInvocation,
} from '../support/execution-fixtures.ts'

const WORKSPACE = '/workspace'
const EXTRA = '/extra'
const DENIED = '/denied'

function seatbeltProfile(granted: readonly string[] = [WORKSPACE]): string[] {
  const subpaths = granted.map(path => `(subpath "${path}")`).join(' ')
  return ['sandbox-exec', '-p', `(version 1) (allow default) (deny file-write*) (allow file-write* ${subpaths})`, '--']
}

function bwrapProfile(workspace = WORKSPACE): string[] {
  return ['bwrap', '--ro-bind', '/', '/', '--bind', workspace, workspace, '--tmpfs', '/tmp', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', '--']
}

function landlockProfile(workspace = WORKSPACE): string[] {
  return ['/opt/landlock-run', '--ro', '/', '--rw', '/dev/null', '--rw', workspace, '--']
}

describe('Enhanced dialect adaptation', () => {
  it('requires an unambiguous writable policy anchor before extending a sandbox', () => {
    const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: WORKSPACE }
    expect(() => detectDialect(['--ro-bind', '/', '/', '--rw', WORKSPACE])).toThrow(/ambiguous/)
    for (const [dialect, args] of [
      ['seatbelt', ['sandbox-exec']], ['seatbelt', ['-p', '(allow default)']],
      ['bwrap', ['--ro-bind', WORKSPACE, WORKSPACE]], ['landlock', ['--ro', WORKSPACE]],
      ['windows-acl', ['--mode', 'workspace-write']],
    ] as const) {
      expect(() => widenProfileArgs(dialect, args, policy, [EXTRA])).toThrow(DialectUnrecognizedError)
      expect(widenProfileArgs(dialect, args, policy, [])).toEqual(args)
    }
    for (const adapt of [graftProfileArgs, denyProfileArgs, restrictProfileArgs]) {
      expect(adapt('seatbelt', ['sandbox-exec'], [])).toEqual(['sandbox-exec'])
      expect(() => adapt('seatbelt', ['sandbox-exec'], [EXTRA])).toThrow(DialectUnrecognizedError)
    }
    expect(() => graftProfileArgs('windows-acl', [], [EXTRA])).toThrow(DialectUnrecognizedError)
    expect(() => restrictProfileArgs('seatbelt', ['-p', '(deny default)'], [DENIED])).toThrow(/allow default/)
    const profile = seatbeltProfile([EXTRA]).slice(0, -1)
    expect(graftProfileArgs('seatbelt', profile, [EXTRA])).toEqual(profile)
    expect(denyProfileArgs('landlock', landlockProfile(), [DENIED])).toEqual(landlockProfile())
    const nested = ['/workspace/a/b', '/workspace/c/d']
    const restricted = restrictProfileArgs('seatbelt', profile, nested).at(-1)!
    expect(restricted).toContain('(literal "/workspace/a")')
    const argv = denyProfileArgs('bwrap', bwrapProfile(), nested)
    expect(argv.slice(-6)).toEqual(nested.flatMap(path => ['--ro-bind', path, path]))
    expect(argv.slice(-9, -6)).toEqual(['--bind', '/workspace/c', '/workspace/c'])
  })

  it('widenProfileArgs extends each dialect from the observed grant spelling without duplicates', () => {
    const policy: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: WORKSPACE }
    const seatbelt = widenProfileArgs('seatbelt', seatbeltProfile().slice(0, -1), policy, [EXTRA])
    expect(seatbelt.at(-1)).toContain(`(subpath "${EXTRA}")`)
    expect(widenProfileArgs('seatbelt', seatbelt, policy, [EXTRA])).toEqual(seatbelt)

    const bwrap = widenProfileArgs('bwrap', bwrapProfile().slice(0, -1), policy, [EXTRA])
    expect(bwrap.slice(bwrap.indexOf('--bind', 2))).toContain(EXTRA)
    expect(bwrap.filter(segment => segment === EXTRA)).toHaveLength(2)
    expect(widenProfileArgs('bwrap', bwrap, policy, [EXTRA])).toEqual(bwrap)

    const landlock = widenProfileArgs('landlock', landlockProfile().slice(0, -1), policy, [EXTRA])
    expect(landlock).toContain(EXTRA)
    expect(widenProfileArgs('landlock', landlock, policy, [EXTRA])).toEqual(landlock)
    expect(() => widenProfileArgs('seatbelt', seatbeltProfile(), { mode: 'read-only', workspaceRoot: WORKSPACE }, [EXTRA]))
      .toThrow(DialectUnrecognizedError)
  })

  it('graftProfileArgs keeps fixed read-write roots in read-only sessions through each dialect', () => {
    const seatbelt = graftProfileArgs('seatbelt', seatbeltProfile([]).slice(0, -1), [EXTRA])
    expect(seatbelt.at(-1)).toContain(`(allow file-write* (subpath "${EXTRA}"))`)
    const bwrap = graftProfileArgs('bwrap', bwrapProfile().slice(0, -1), [EXTRA])
    expect(bwrap.slice(-3)).toEqual(['--bind', EXTRA, EXTRA])
    const landlock = graftProfileArgs('landlock', landlockProfile().slice(0, -1), [EXTRA])
    expect(landlock.slice(-2)).toEqual(['--rw', EXTRA])
    expect(graftProfileArgs('bwrap', bwrap, [EXTRA])).toEqual(bwrap)
  })

  it('denyProfileArgs denies read-only boundaries and fails closed when the dialect cannot subtract', () => {
    const seatbelt = denyProfileArgs('seatbelt', seatbeltProfile([WORKSPACE]).slice(0, -1), [`${WORKSPACE}/readonly`])
    expect(seatbelt.at(-1)).toContain(`(deny file-write* (subpath "${WORKSPACE}/readonly")`)
    expect(seatbelt.at(-1)).toContain('(literal "/workspace")')
    const bwrap = denyProfileArgs('bwrap', bwrapProfile().slice(0, -1), [`${WORKSPACE}/readonly`])
    const roIndex = bwrap.lastIndexOf('--ro-bind')
    expect(bwrap.slice(roIndex, roIndex + 3)).toEqual(['--ro-bind', `${WORKSPACE}/readonly`, `${WORKSPACE}/readonly`])
    expect(() => denyProfileArgs('landlock', landlockProfile().slice(0, -1), [`${WORKSPACE}/readonly`]))
      .toThrow(/landlock cannot deny/)
    expect(() => denyProfileArgs('windows-acl', ['node', 'runner', '--mode', 'workspace-write'], [DENIED]))
      .toThrow(DialectUnrecognizedError)
    expect(denyProfileArgs('seatbelt', seatbeltProfile([WORKSPACE]).slice(0, -1), [DENIED])).toEqual(seatbeltProfile([WORKSPACE]).slice(0, -1))
  })

  it('restrictProfileArgs expresses Full-access minus denies or selects bwrap for landlock', () => {
    const seatbelt = restrictProfileArgs('seatbelt', seatbeltProfile([WORKSPACE]).slice(0, -1), [DENIED])
    expect(seatbelt.at(-1)).toContain('(allow default)')
    expect(seatbelt.at(-1)).toContain(`(deny file-write* (subpath "${DENIED}")`)
    const bwrap = restrictProfileArgs('bwrap', bwrapProfile().slice(0, -1), [DENIED])
    expect(bwrap).toContain('--die-with-parent')
    expect(bwrap).not.toContain('--unshare-pid')
    const landlock = restrictProfileArgs('landlock', landlockProfile().slice(0, -1), [DENIED])
    expect(landlock[0]).toBe('bwrap')
    expect(landlock).toContain(DENIED)
  })

  it('rejects incomplete Windows runner profiles and mixed deny and write authority', () => {
    const paths = ['--workspace', 'C:\\primary', '--temp', 'C:\\temp']
    const runner = ['--upstream-runner', fileURLToPath(import.meta.url)]
    const home = ['--protected-home', 'D:\\home']
    const denied = ['--deny-root', 'D:\\private']
    const normal = [...paths, '--mode', 'workspace-write']
    const ambient = [...paths, '--mode', 'danger-full-access', ...runner]
    for (const args of [
      normal, [...normal, ...runner, ...runner], [...normal, '--upstream-runner', 'relative'],
      [...normal, ...runner, '--write-sid', 'sid'], [...normal, ...runner, ...denied],
      [...paths, ...runner, '--mode', 'read-only'], [...paths, ...runner, '--mode', 'unknown'],
      ambient, [...ambient, ...denied, ...home], [...ambient, ...denied, ...home, ...home],
      [...ambient, ...denied, '--additional-root', 'D:\\other'],
    ]) expect(() => parseWindowsProfile(args, true)).toThrow()
    for (const flag of ['--workspace', '--extra', '--additional-root']) {
      expect(() => parseWindowsProfile([...normal, flag, 'unexpected'])).toThrow()
    }
    expect(() => parseWindowsProfile([...normal, '--mode'])).toThrow()
  })

  it('recognizes the Windows root-set profile and refuses network paths, nested denies and bad flags', () => {
    const upstreamRunner = fileURLToPath(import.meta.url)
    const profile = ['node', upstreamRunner, '--workspace', 'C:\\primary', '--temp', 'C:\\temp', '--mode', 'workspace-write']
    expect(isWindowsProfile(profile)).toBe(true)
    expect(widenWindowsProfile(profile, [], [], 'C:\\primary')).toEqual(profile)
    expect(() => widenWindowsProfile(profile, [], [], 'D:\\foreign')).toThrow(/policy root/)
    expect(() => widenWindowsProfile([], [], [])).toThrow(/invocation/)
    expect(() => restrictWindowsProfile([], [DENIED])).toThrow(/invocation/)
    expect(() => restrictWindowsProfile(profile, [])).toThrow(/ambient restriction/)
    expect(() => restrictWindowsProfile(profile, ['\\\\server\\share'])).toThrow(/network or device/)
    const widened = widenWindowsProfile(profile, ['D:\\extra'], [], 'C:\\primary', '/plugin/windows-runner.js')
    expect(widened[1]).toBe('/plugin/windows-runner.js')
    expect(parseWindowsProfile(widened.slice(2), true).additionalRoots).toEqual(['D:\\extra'])
    const restricted = restrictWindowsProfile(profile, ['D:\\ro'], 'D:\\ro', '/plugin/windows-runner.js')
    const parsed = parseWindowsProfile(restricted.slice(2), true)
    expect(parsed.mode).toBe('danger-full-access')
    expect(parsed.deniedRoots).toEqual(['D:\\ro'])
    expect(parsed.protectedHome).toBe('D:\\ro')
    expect(() => widenWindowsProfile(profile, ['\\\\server\\share'], [], 'C:\\primary', '/runner.js')).toThrow(/network or device/)
    expect(() => widenWindowsProfile(profile, [], ['C:\\primary\\ro'], 'C:\\primary', '/runner.js')).toThrow(/cannot deny/)
    expect(workspaceScopeSid(['C:\\Primary', 'D:\\extra'])).toBe(workspaceScopeSid(['c:\\primary', 'd:\\EXTRA']))
    expect(rootDenySid('D:\\x')).not.toBe(workspaceScopeSid(['D:\\x']))
  })
})

describe('Enhanced scope, intent and provider pairing', () => {
  it('authorizes paths by deny precedence, fixed roots, temp roots and admission rights', () => {
    const platform = process.platform === 'win32' ? 'win32' : 'darwin'
    const scope = directScope({
      primary: '/primary',
      platform,
      roots: [
        { id: 'rw', path: '/rw', access: 'read-write' },
        { id: 'ro', path: '/ro', access: 'read-only' },
      ],
      sessionMode: 'workspace-write',
      protectedHome: '/home',
    })
    const admission = (call: string, targets: { member: string; components: string[] }[], access: 'read' | 'write' = 'write') => ({
      call: asId(call),
      stamps: [],
      snapshot: call as never,
      rights: targets.map(target => ({ target: { member: asId(target.member), components: target.components }, access })),
      deny: [],
    })
    expect(authorizeWritePath({ scope, canonicalTarget: '/rw/file', admission: admission('1', [{ member: 'rw', components: ['file'] }]) }).ok).toBe(true)
    const ro = authorizeWritePath({ scope, canonicalTarget: '/ro/file', admission: admission('2', [], 'write') })
    expect(ro.ok).toBe(false)
    if (!ro.ok) expect(ro.error.code).toBe('read-only-root')
    const noRight = authorizeWritePath({ scope, canonicalTarget: '/rw/file', admission: admission('3', []) })
    expect(noRight.ok).toBe(false)
    if (!noRight.ok) expect(noRight.error.code).toBe('admission-denied')
    const home = authorizeWritePath({ scope, canonicalTarget: '/home/x', admission: admission('4', []) })
    expect(home.ok).toBe(false)
    if (!home.ok) expect(home.error.code).toBe('protected-home')
    const outside = authorizeWritePath({ scope, canonicalTarget: '/outside/file', admission: admission('5', []) })
    expect(outside.ok).toBe(false)
    if (!outside.ok) expect(outside.error.code).toBe('FS_SANDBOX_DENIED')

    const full = directScope({
      primary: '/primary',
      platform,
      roots: [{ id: 'ro', path: '/ro', access: 'read-only' }],
      sessionMode: 'danger-full-access',
      deniedRoots: ['/ro'],
    })
    const fullDenied = authorizeWritePath({ scope: full, canonicalTarget: '/ro/x', admission: admission('6', []) })
    expect(fullDenied.ok).toBe(false)
    const fullAmbient = authorizeWritePath({ scope: full, canonicalTarget: '/ambient/x', admission: admission('7', []) })
    expect(fullAmbient.ok).toBe(true)

    const readOnlySession = directScope({
      primary: '/primary',
      platform,
      roots: [
        { id: 'fixed', path: '/fixed', access: 'read-write' },
        { id: 'inherit', path: '/inherit', access: 'inherit' },
      ],
      sessionMode: 'read-only',
    })
    expect(readOnlySession.writableRoots).toEqual(['/fixed'])
    const fixedAllowed = authorizeWritePath({
      scope: readOnlySession,
      canonicalTarget: '/fixed/x',
      admission: admission('8', [{ member: 'fixed', components: ['x'] }]),
    })
    expect(fixedAllowed.ok).toBe(true)
    const inheritDenied = authorizeWritePath({
      scope: readOnlySession,
      canonicalTarget: '/inherit/x',
      admission: admission('9', []),
    })
    expect(inheritDenied.ok).toBe(false)
    if (!inheritDenied.ok) expect(inheritDenied.error.code).toBe('read-only-session')
  })

  it('rejects non-absent createIfAbsent intent and version guards without versionDigest', async () => {
    const guard = async () => { throw new Error('guard must not run') }
    const engine = createFileEffectEngine({ guard })
    for (const [unit, anchor] of [['invalid', 'a'], ['absent', '']] as const) {
      await expect(engine.writeText('/x', 'data', {
        unit: unit as 'absent', anchor, guard: { kind: 'createIfAbsent' },
      })).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    }
    const badCreate = await engine.writeText('/x', 'data', {
      unit: 'path',
      anchor: 'a',
      guard: { kind: 'createIfAbsent' },
    }).catch((error: unknown) => error)
    expect(badCreate).toMatchObject({ code: 'FS_IO_ERROR' })
    const badVersion = await engine.writeText('/x', 'data', {
      unit: 'path',
      anchor: 'a',
      guard: { kind: 'replaceIfVersion', versionDigest: '' as never },
    }).catch((error: unknown) => error)
    expect(badVersion).toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('creates one paired enhanced generation and refuses partial or mismatched replacement', async () => {
    const scope = directScope({ primary: WORKSPACE, roots: [{ id: 'root-a', path: EXTRA, access: 'read-write' }] })
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, scope)
    const resolver = (paths: readonly string[]) => invocationBuilder(scope)(paths)
    const base = async (argv: readonly string[]) => ({ argv: [...argv] })
    const result = createEnhancedProviders({
      file: {
        enforcement: fixture.enforcement,
        resolveInvocation: input => resolver(input.paths.map(path => path.displayPath)),
      },
      sandbox: {
        base,
        requireAdmission: false,
        platform: 'darwin',
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(validateEnhancedPair(result.value.fs, result.value.sandbox).ok).toBe(true)
    const foreign = {
      confine: async (argv: readonly string[]) => ({ argv: [...argv] }),
      restrictedArgvPrefix: () => [],
      clampedArgvPrefix: () => [],
    }
    const partial = validateEnhancedPair(result.value.fs, foreign)
    expect(partial.ok).toBe(false)
    if (!partial.ok) expect(partial.error.code).toBe('provider-brand-mismatch')

    const second = createEnhancedProviders({
      file: {
        enforcement: fixture.enforcement,
        resolveInvocation: input => resolver(input.paths.map(path => path.displayPath)),
      },
      sandbox: { base, requireAdmission: false, platform: 'darwin', boot: {} },
      boot: {},
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    const mismatched = validateEnhancedPair(result.value.fs, second.value.sandbox)
    expect(mismatched.ok).toBe(false)
    if (!mismatched.ok) expect(mismatched.error.code).toBe('provider-brand-mismatch')
  })

  it('confines paired providers only inside a live operation admission', async () => {
    const scope = directScope({ primary: WORKSPACE, roots: [{ id: 'extra', path: EXTRA, access: 'read-write' }] })
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, scope)
    const sandbox = createEnhancedSandboxProvider({
      base: async (argv, policy) => ({ argv: [...seatbeltProfile([policy.workspaceRoot]).slice(0, -1), '--', ...argv] }),
      platform: 'darwin',
    })
    const deniedOutside = await Promise.resolve().then(() => sandbox.confine(['sh'], { mode: 'workspace-write', workspaceRoot: WORKSPACE })).catch((error: unknown) => error)
    expect(deniedOutside).toMatchObject({ code: 'not-admitted' })
    const seen: unknown[] = []
    const result = await fixture.enforcement.withOperation(testInvocation(), testBudget(), async context => {
      const view = fixture.enforcement.assertActive(context)
      seen.push(view.scope.primaryRoot)
      const confined = await sandbox.confine(['sh'], { mode: 'workspace-write', workspaceRoot: WORKSPACE })
      return ok(confined.argv)
    })
    expect(result.ok).toBe(true)
    expect(seen).toEqual([WORKSPACE])
    if (result.ok) {
      const argv = result.value as string[]
      expect(argv.join(' ')).toContain(`(subpath "${EXTRA}")`)
      expect(argv.at(-1)).toBe('sh')
    }
  })

  it('fails closed for an unrecognized dialect instead of returning an unconfined argv', async () => {
    const scope = directScope({ primary: WORKSPACE, roots: [{ id: 'extra', path: EXTRA, access: 'read-write' }] })
    const authority = createTestAuthority()
    const fixture = createFixtureEnforcement(authority, scope)
    const sandbox = createEnhancedSandboxProvider({
      base: async (argv) => ({ argv: ['/unknown-runner', ...argv] }),
      platform: 'darwin',
    })
    const result = await fixture.enforcement.withOperation(testInvocation(), testBudget(), async () => {
      try {
        await sandbox.confine(['sh'], { mode: 'workspace-write', workspaceRoot: WORKSPACE })
        return ok('returned')
      } catch (error) {
        return fail((error as { code?: string }).code ?? 'unknown', String(error))
      }
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('SANDBOX_UNAVAILABLE')
  })
})
