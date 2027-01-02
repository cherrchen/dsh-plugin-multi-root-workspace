/**
 * Integration assertions for S6-5B Agent Context, instructions, Skills and LSP
 * over a real temporary filesystem port and deterministic execution gate.
 * Covers ACC-CTX-001..015 and VOR-16 incarnation dispatch.
 */

import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONTEXT_PLUGIN_SOURCE,
  createContextFeature,
  createLspRouter,
  createSkillsFeature,
  internalSkillId,
  LSP_ROUTE_ERROR_CODES,
  OPS_ACTIVITY_INCOMPLETE_CODE,
  parseSkillInvocation,
  renderTopologyContext,
  type ContextFeature,
  type ContextFsPort,
  type LspRoutedRequest,
  type PreparedStep,
  type TopologyContextContribution,
} from '../../packages/features/src/context.ts'
import { createTestFeatureGate, denialCode, featureBudget, featureOrigin, featureScope, must, type FeatureScope, type FeatureScopeOverrides, type FeatureRootSpec } from '../support/feature-fixtures.ts'

type Result<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
const ok = <T>(value: T): Result<T> => ({ ok: true, value })
const fail = (code: string, message: string): Result<never> => ({ ok: false, error: { code, message } })

function errorCode(error: unknown): string {
  const code = (error as { code?: string }).code
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'not-found'
  return code === undefined ? 'io-error' : code.toLowerCase()
}

interface TestPort {
  readonly port: ContextFsPort
  readonly bodyReads: string[]
  readonly headReads: string[]
  resetReads(): void
}

function createTestPort(): TestPort {
  const bodyReads: string[] = []
  const headReads: string[] = []
  const statsOverrides: Array<{ match: (path: string) => boolean; result: Result<{ kind: 'file'; size?: number; stamp?: string }> }> = []
  const port: ContextFsPort = {
    async canonicalize(path) {
      try {
        return ok(await realpath(path))
      } catch (error) {
        return fail(errorCode(error), `cannot canonicalize ${path}`)
      }
    },
    async stat(path) {
      const override = statsOverrides.find(entry => entry.match(path))
      if (override !== undefined) return override.result
      try {
        const info = await stat(path, { bigint: true })
        const kind = info.isDirectory() ? 'directory' : info.isFile() ? 'file' : info.isSymbolicLink() ? 'symlink' : 'other'
        return ok({
          kind,
          size: Number(info.size),
          stamp: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
        })
      } catch (error) {
        return fail(errorCode(error), `cannot stat ${path}`)
      }
    },
    async readDir(path) {
      try {
        const entries = await readdir(path, { withFileTypes: true })
        return ok(entries.map(entry => ({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other' as const,
        })))
      } catch (error) {
        return fail(errorCode(error), `cannot read directory ${path}`)
      }
    },
    async readText(path, options) {
      bodyReads.push(path)
      try {
        const text = await readFile(path, 'utf8')
        if (options?.maxBytes !== undefined && Buffer.byteLength(text, 'utf8') > options.maxBytes) {
          return fail('source-too-large', `${path} exceeds the source byte budget`)
        }
        return ok(text)
      } catch (error) {
        return fail(errorCode(error), `cannot read ${path}`)
      }
    },
    async readHead(path, maxBytes) {
      headReads.push(path)
      try {
        const handle = await open(path, 'r')
        try {
          const buffer = Buffer.alloc(maxBytes)
          const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
          return ok(buffer.subarray(0, bytesRead).toString('utf8'))
        } finally {
          await handle.close()
        }
      } catch (error) {
        return fail(errorCode(error), `cannot read head ${path}`)
      }
    },
  }
  return {
    port,
    bodyReads,
    headReads,
    resetReads() { bodyReads.length = 0; headReads.length = 0 },
  }
}

interface Fixture {
  readonly base: string
  readonly primary: string
  readonly a: string
  readonly b: string
  readonly home: string
  readonly outside: string
  dispose(): void
}

function createFixture(): Fixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-features-context-')))
  const dirs = {
    primary: join(base, 'primary'),
    a: join(base, 'a'),
    b: join(base, 'b'),
    home: join(base, 'home'),
    outside: join(base, 'outside'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return { base, ...dirs, dispose() { rmSync(base, { recursive: true, force: true }) } }
}

function writeFile(root: string, relativePath: string, content: string): string {
  const path = join(root, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return path
}

function writeSkill(root: string, name: string, body: string, options?: { metadata?: string; dir?: string; description?: string }): string {
  const directory = options?.dir ?? '.dsh/skills'
  const path = join(root, directory, name, 'SKILL.md')
  mkdirSync(dirname(path), { recursive: true })
  const description = options?.description ?? `${name} description`
  writeFileSync(path, `---\nname: ${name}\ndescription: ${description}\n${options?.metadata ?? ''}---\n${body}\n`)
  return path
}

function rootSpec(id: string, path: string, overrides: Partial<FeatureRootSpec> = {}): FeatureRootSpec {
  return { id, path, access: 'read-write', effective: 'read-write', ...overrides }
}

function makeScope(fixture: Fixture, roots: readonly FeatureRootSpec[], overrides: FeatureScopeOverrides = {}): FeatureScope {
  return featureScope({
    primaryRoot: fixture.primary,
    platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    mode: 'native',
    sessionMode: 'workspace-write',
    roots,
    ...overrides,
  })
}

const fixtures: Fixture[] = []
function fixture(): Fixture {
  const created = createFixture()
  fixtures.push(created)
  return created
}
afterEach(() => {
  while (fixtures.length > 0) fixtures.pop()!.dispose()
})

describe('ACC-CTX-003 top-level instructions', () => {
  it('ACC-CTX-003 delivers top-level AGENTS.md then CLAUDE.md as user instructions messages before the first step, never in topology', async () => {
    const w = fixture()
    writeFile(w.primary, 'AGENTS.md', '# primary rules')
    writeFile(w.a, 'AGENTS.md', '# A agents rules')
    writeFile(w.a, 'CLAUDE.md', '# A claude rules')
    writeFile(w.a, 'AGENTS.local.md', '# A local rules')
    writeFile(w.b, 'AGENTS.md', '# B agents rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' }), rootSpec('b', w.b, { aliasId: 'repo-b' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })

    const prepared = must(await feature.prepareStep())
    const instructions = prepared.messages.filter(message => message.kind === 'instruction')
    expect(instructions.map(message => message.source.path)).toEqual([
      join(w.a, 'AGENTS.md'),
      join(w.a, 'CLAUDE.md'),
      join(w.a, 'AGENTS.local.md'),
      join(w.a, 'CLAUDE.local.md'),
      join(w.b, 'AGENTS.md'),
    ].filter(path => !path.endsWith('CLAUDE.local.md')))
    // The default local candidate does not exist; ordering above drops it.
    expect(instructions.map(message => message.content)).toEqual([
      expect.stringContaining('# A agents rules'),
      expect.stringContaining('# A claude rules'),
      expect.stringContaining('# A local rules'),
      expect.stringContaining('# B agents rules'),
    ])
    for (const message of instructions) {
      expect(message.role).toBe('user')
      expect(message.form).toBe('instructions')
      expect(message.plugin).toBe(CONTEXT_PLUGIN_SOURCE)
      expect(message.source.path.startsWith(w.base)).toBe(true)
    }
    expect(instructions.every(message => !message.content.includes('# primary rules'))).toBe(true)

    const topology = must(await feature.systemPromptContext())
    expect(topology.text).toContain(JSON.stringify(w.a).slice(1, -1))
    expect(topology.text).not.toContain('# A agents rules')
    expect(topology.text).not.toContain('# B agents rules')
    expect(must(await feature.prepareStep()).messages).toEqual([])
  })
})

describe('ACC-CTX-004 successful touches and nested instruction discovery', () => {
  it('ACC-CTX-004 successful read/write/edit touch parent and ancestor chains while failed and non-whitelisted calls do not trigger discovery', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# root rules')
    writeFile(w.a, 'src/AGENTS.md', '# src rules')
    writeFile(w.a, 'src/deep/AGENTS.md', '# deep rules')
    writeFile(w.a, 'src/deep/file.ts', 'export const x = 1\n')
    writeFile(w.a, 'other/AGENTS.md', '# other rules')
    writeFile(w.a, 'other/file.ts', 'export const y = 2\n')
    writeFile(w.a, 'edited/AGENTS.md', '# edited rules')
    writeFile(w.a, 'edited/file.ts', 'export const z = 3\n')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    const deliverable = async (): Promise<readonly string[]> => must(await feature.prepareStep()).messages
      .filter(message => message.kind === 'instruction')
      .map(message => message.source.path)

    expect(await deliverable()).toEqual([join(w.a, 'AGENTS.md')])

    must(feature.recordToolCall({ callId: 'failed', tool: 'read', args: { file_path: join(w.a, 'src/deep/file.ts') }, sessionId: scope.session }))
    must(feature.recordToolResult({ callId: 'failed', isError: true, sessionId: scope.session }))
    expect(await deliverable()).toEqual([])

    must(feature.recordToolEvent({
      type: 'tool/call',
      data: { callId: 'bash-call', name: 'bash', arguments: JSON.stringify({ file_path: join(w.a, 'src/deep/file.ts') }) },
      sessionId: scope.session,
    }))
    must(feature.recordToolEvent({
      type: 'tool/result',
      data: { message: { source: { callId: 'bash-call' }, isError: false } },
      sessionId: scope.session,
    }))
    expect(await deliverable()).toEqual([])

    must(feature.recordToolCall({ callId: 'read-1', tool: 'read', args: { file_path: join(w.a, 'src/deep/file.ts') }, sessionId: scope.session }))
    must(feature.recordToolResult({ callId: 'read-1', isError: false, sessionId: scope.session }))
    expect(await deliverable()).toEqual([join(w.a, 'src/AGENTS.md'), join(w.a, 'src/deep/AGENTS.md')])

    // Repeated touch of the same directory is a no-op while content is unchanged.
    must(feature.recordToolCall({ callId: 'read-2', tool: 'read', args: { file_path: join(w.a, 'src/deep/file.ts') }, sessionId: scope.session }))
    must(feature.recordToolResult({ callId: 'read-2', sessionId: scope.session }))
    expect(await deliverable()).toEqual([])

    // Content change resends only that file without another touch.
    writeFile(w.a, 'src/AGENTS.md', '# src rules revised')
    const revised = must(await feature.prepareStep())
    expect(revised.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([join(w.a, 'src/AGENTS.md')])
    expect(revised.messages[0]!.content).toContain('# src rules revised')

    must(feature.recordToolEvent({ callId: 'write-1', tool: 'write', path: join(w.a, 'other/file.ts'), success: true, sessionId: scope.session }))
    expect(await deliverable()).toEqual([join(w.a, 'other/AGENTS.md')])

    must(feature.recordToolCall({ callId: 'edit-1', tool: 'edit', args: { file_path: join(w.a, 'edited/file.ts') }, sessionId: scope.session }))
    must(feature.recordToolResult({ callId: 'edit-1', sessionId: scope.session }))
    expect(await deliverable()).toEqual([join(w.a, 'edited/AGENTS.md')])
  })
})

describe('ACC-CTX-005 shared budget, deduplication and session isolation', () => {
  it('ACC-CTX-005 shares the byte budget across roots, reports budget-rejected and source-too-large outcomes without partial content', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', `# A\n${'a'.repeat(320)}`)
    writeFile(w.b, 'AGENTS.md', `# B\n${'b'.repeat(600)}`)
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' }), rootSpec('b', w.b, { aliasId: 'repo-b' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin, maxInstructionBytes: 900 })
    const prepared = must(await feature.prepareStep())
    expect(prepared.deliveries.map(delivery => delivery.path)).toEqual([join(w.a, 'AGENTS.md')])
    expect(prepared.messages.some(message => message.content.includes('b'.repeat(20)))).toBe(false)
    expect(prepared.outcomes).toContainEqual(expect.objectContaining({
      kind: 'budget-rejected', root: w.b, path: join(w.b, 'AGENTS.md'), remaining: expect.any(Number),
    }))

    const large = createContextFeature({ gate, fs: port.port, origin: scope.origin, maxSourceBytes: 64 })
    const largePrepared = must(await large.prepareStep())
    expect(largePrepared.deliveries).toEqual([])
    expect(largePrepared.outcomes).toContainEqual(expect.objectContaining({ kind: 'source-too-large', path: join(w.a, 'AGENTS.md') }))
    expect(largePrepared.messages).toEqual([])
  })

  it('ACC-CTX-005 delivers each file once, resends only changed files and isolates state per session and resume', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# A initial')
    writeFile(w.b, 'AGENTS.md', '# B initial')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' }), rootSpec('b', w.b, { aliasId: 'repo-b' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    const paths = async (origin = scope.origin): Promise<readonly string[]> => must(await feature.prepareStep({ origin }))
      .messages.filter(message => message.kind === 'instruction').map(message => message.source.path)

    expect(await paths()).toEqual([join(w.a, 'AGENTS.md'), join(w.b, 'AGENTS.md')])
    expect(await paths()).toEqual([])
    writeFile(w.b, 'AGENTS.md', '# B revised')
    expect(await paths()).toEqual([join(w.b, 'AGENTS.md')])

    const otherScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' }), rootSpec('b', w.b, { aliasId: 'repo-b' })], {
      session: 'session-other', origin: featureOrigin({ session: 'session-other' }),
    })
    gate.setScope(otherScope)
    expect(await paths(otherScope.origin)).toEqual([join(w.a, 'AGENTS.md'), join(w.b, 'AGENTS.md')])

    gate.setScope(scope)
    const beforeResume = { roots: gate.state.scope.roots, writable: gate.state.scope.writableRoots, revision: gate.state.scope.revision }
    must(feature.resumeSession(scope.session))
    expect(await paths()).toEqual([join(w.a, 'AGENTS.md'), join(w.b, 'AGENTS.md')])
    expect({ roots: gate.state.scope.roots, writable: gate.state.scope.writableRoots, revision: gate.state.scope.revision }).toEqual(beforeResume)
  })
})

describe('ACC-CTX-006 and ACC-CTX-012 explicit revocation and withdrawal', () => {
  it('ACC-CTX-006 injects revocation on removal and withdrawal naming the absolute path when a delivered file disappears, with silence in the unchanged control', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# A rules')
    writeFile(w.b, 'AGENTS.md', '# B rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' }), rootSpec('b', w.b, { aliasId: 'repo-b' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })

    must(await feature.prepareStep())
    const control = must(await feature.prepareStep())
    expect(control.messages).toEqual([])
    expect(control.revocations).toEqual([])
    expect(control.withdrawals).toEqual([])

    const removedScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })], { origin: scope.origin, key: scope.key })
    gate.setScope(removedScope)
    const revoked = must(await feature.prepareStep())
    expect(revoked.revocations.map(entry => entry.root)).toEqual([w.b])
    const revocation = revoked.messages.find(message => message.kind === 'revocation')
    expect(revocation?.content).toContain(w.b)
    expect(revocation?.content).toContain('no longer')
    expect(must(await feature.prepareStep()).messages).toEqual([])

    const file = join(w.a, 'AGENTS.md')
    rmSync(file)
    const withdrawn = must(await feature.prepareStep())
    expect(withdrawn.withdrawals).toEqual([expect.objectContaining({ root: w.a, path: file })])
    const withdrawal = withdrawn.messages.find(message => message.kind === 'withdrawal')
    expect(withdrawal?.source.path).toBe(file)
    expect(withdrawal?.content).toContain(file)
    expect(withdrawal?.content).toContain('no longer apply')
    expect(must(await feature.prepareStep()).messages).toEqual([])
  })

  it('ACC-CTX-006 withdraws roots that disappear or are redirected, and rejects re-discovering redirected content', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# A rules')
    writeFile(w.b, 'AGENTS.md', '# B rules')
    const port = createTestPort()
    const scope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-a' }),
      rootSpec('b', w.b, { aliasId: 'repo-b', incarnation: 'inc-b' }),
    ])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    must(await feature.prepareStep())

    // b is physically missing; a is redirected to another directory.
    rmSync(w.b, { recursive: true, force: true })
    const redirectedTarget = join(w.base, 'redirected-target')
    mkdirSync(redirectedTarget, { recursive: true })
    writeFile(redirectedTarget, 'AGENTS.md', '# redirected secret')
    const savedA = join(w.base, 'saved-a')
    renameSync(w.a, savedA)
    let symlinkOk = true
    try {
      symlinkSync(redirectedTarget, w.a, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      symlinkOk = false
    }
    const prepared = must(await feature.prepareStep())
    const revokedRoots = prepared.revocations.map(entry => entry.root)
    expect(revokedRoots).toContain(w.b)
    if (symlinkOk) expect(revokedRoots).toContain(w.a)
    expect(prepared.messages.some(message => message.content.includes('# redirected secret'))).toBe(false)
  })

  it('ACC-CTX-006 retires the old grant and names a vanished delivered file when the same path is re-granted', async () => {
    const w = fixture()
    const file = writeFile(w.a, 'AGENTS.md', '# first rules')
    const port = createTestPort()
    const firstScope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(firstScope)
    const feature = createContextFeature({ gate, fs: port.port, origin: firstScope.origin })
    const initial = must(await feature.prepareStep())
    expect(initial.deliveries).toHaveLength(1)

    rmSync(file)
    const secondScope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-2' })], {
      origin: firstScope.origin, key: firstScope.key, revision: '2', incarnation: 'scope-2',
    })
    gate.setScope(secondScope)
    const retired = must(await feature.prepareStep())
    expect(retired.revocations).toEqual([expect.objectContaining({
      root: w.a, rootId: 'a', rootIncarnation: 'inc-1',
    })])
    expect(retired.withdrawals).toEqual([expect.objectContaining({ root: w.a, path: file })])
    expect(retired.messages).toHaveLength(1)
    expect(retired.messages[0]).toMatchObject({ role: 'user', kind: 'revocation', source: { path: w.a } })
    expect(retired.messages[0]?.content).toContain(w.a)
    expect(retired.messages[0]?.content).toContain(file)
    expect(retired.messages[0]?.content).not.toContain('no longer writable')
    expect(must(await feature.prepareStep()).messages).toEqual([])
  })

  it('ACC-CTX-006 does not invent a revocation when the earlier grant delivered no instructions', async () => {
    const w = fixture()
    const port = createTestPort()
    const firstScope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(firstScope)
    const feature = createContextFeature({ gate, fs: port.port, origin: firstScope.origin })
    expect(must(await feature.prepareStep()).messages).toEqual([])

    writeFile(w.a, 'AGENTS.md', '# first instructions')
    const secondScope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-2' })], {
      origin: firstScope.origin, key: firstScope.key, revision: '2', incarnation: 'scope-2',
    })
    gate.setScope(secondScope)
    const next = must(await feature.prepareStep())
    expect(next.revocations).toEqual([])
    expect(next.withdrawals).toEqual([])
    expect(next.messages).toMatchObject([{
      role: 'user', kind: 'instruction', content: expect.stringContaining('# first instructions'),
    }])
  })

  it('ACC-CTX-006 revokes lost authority from the ledger without probing withdrawn paths', async () => {
    const w = fixture()
    const file = writeFile(w.a, 'AGENTS.md', '# rules')
    const basePort = createTestPort()
    const probes: string[] = []
    const fs: ContextFsPort = {
      ...basePort.port,
      async canonicalize(path) {
        probes.push(`canonicalize ${path}`)
        return basePort.port.canonicalize(path)
      },
      async stat(path) {
        probes.push(`stat ${path}`)
        return basePort.port.stat(path)
      },
      async readDir(path) {
        probes.push(`readDir ${path}`)
        return basePort.port.readDir(path)
      },
      async readText(path, options) {
        probes.push(`readText ${path}`)
        return basePort.port.readText(path, options)
      },
      async readHead(path, maxBytes) {
        probes.push(`readHead ${path}`)
        return basePort.port.readHead!(path, maxBytes)
      },
    }
    const available = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const unavailable = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })], {
      origin: available.origin, key: available.key, authority: 'unavailable',
    })
    const gate = createTestFeatureGate(available)
    const feature = createContextFeature({ gate, fs, origin: available.origin })
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)

    probes.length = 0
    gate.setScope(unavailable)
    const lostAuthority = must(await feature.prepareStep())
    expect(probes).toEqual([])
    expect(lostAuthority.withdrawals).toEqual([])
    expect(lostAuthority.revocations).toEqual([expect.objectContaining({
      root: w.a, rootId: 'a', rootIncarnation: 'inc-1',
    })])
    expect(lostAuthority.messages).toHaveLength(1)
    expect(lostAuthority.messages[0]?.content).toContain(w.a)
    expect(lostAuthority.messages[0]?.content).not.toContain(file)
    expect(lostAuthority.messages[0]?.content).not.toContain('no longer present')
    expect(must(await feature.prepareStep()).messages).toEqual([])
    expect(probes).toEqual([])

    gate.setScope(available)
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
    probes.length = 0
    gate.setScope(makeScope(w, [], {
      origin: available.origin, key: available.key, revision: '2', incarnation: 'scope-removed',
    }))
    const removed = must(await feature.prepareStep())
    expect(probes).toEqual([])
    expect(removed.withdrawals).toEqual([])
    expect(removed.revocations).toEqual([expect.objectContaining({
      root: w.a, rootId: 'a', rootIncarnation: 'inc-1',
    })])
    expect(removed.messages).toHaveLength(1)
    expect(removed.messages[0]?.content).toContain(w.a)
    expect(removed.messages[0]?.content).not.toContain(file)
    expect(removed.messages[0]?.content).not.toContain('no longer present')

    gate.setScope(available)
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
    const redirectedTarget = join(w.base, 'redirected-target')
    mkdirSync(redirectedTarget, { recursive: true })
    writeFile(redirectedTarget, 'AGENTS.md', '# redirected secret')
    renameSync(w.a, join(w.base, 'saved-a'))
    let symlinkOk = true
    try {
      symlinkSync(redirectedTarget, w.a, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      symlinkOk = false
    }
    if (symlinkOk) {
      probes.length = 0
      const redirected = must(await feature.prepareStep())
      expect(probes.some(entry => entry.endsWith(` ${file}`))).toBe(false)
      expect(redirected.deliveries).toEqual([])
      expect(redirected.withdrawals).toEqual([])
      expect(redirected.revocations).toEqual([expect.objectContaining({
        root: w.a, rootId: 'a', rootIncarnation: 'inc-1',
      })])
      expect(redirected.messages).toHaveLength(1)
      expect(redirected.messages[0]?.content).toContain(w.a)
      expect(redirected.messages[0]?.content).not.toContain(file)
      expect(redirected.messages[0]?.content).not.toContain('no longer present')
      expect(redirected.messages[0]?.content).not.toContain('# redirected secret')
    }
  })

  it('ACC-CTX-006 and ACC-CTX-015 drop instruction and review results when authority is lost during a read', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# initial rules')
    const basePort = createTestPort()
    let afterRead: (() => void) | undefined
    const fs: ContextFsPort = {
      ...basePort.port,
      async readText(path, options) {
        const result = await basePort.port.readText(path, options)
        afterRead?.()
        return result
      },
    }
    const available = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const unavailable = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })], {
      origin: available.origin, key: available.key, authority: 'unavailable',
    })
    const gate = createTestFeatureGate(unavailable)
    const feature = createContextFeature({ gate, fs, origin: available.origin })

    // A stale root list does not authorize discovery while authority is lost.
    const empty = must(await feature.prepareStep())
    expect(empty.messages).toEqual([])
    expect(empty.deliveries).toEqual([])

    gate.setScope(available)
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
    writeFile(w.a, 'AGENTS.md', '# late rules')
    afterRead = () => { gate.setScope(unavailable) }
    const revoked = must(await feature.prepareStep())
    expect(revoked.deliveries).toEqual([])
    expect(revoked.messages.some(message => message.kind === 'instruction')).toBe(false)
    expect(JSON.stringify(revoked)).not.toContain('# late rules')
    expect(revoked.revocations).toEqual([expect.objectContaining({
      root: w.a, rootId: 'a', rootIncarnation: 'inc-1',
    })])
    expect(must(await feature.prepareStep()).messages).toEqual([])

    afterRead = undefined
    gate.setScope(available)
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
    afterRead = () => { gate.setScope(unavailable) }
    const staleReview = await feature.reviewSnapshot({ origin: available.origin, strict: true })
    expect(staleReview.ok).toBe(false)
    expect(denialCode(staleReview)).toBe('context-stale')
    expect(JSON.stringify(staleReview)).not.toContain('# late rules')
  })

  it('ACC-CTX-015 drops cancelled topology and rolls back a cancelled instruction commit', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules to retry')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(scope)
    const controller = new AbortController()
    const topologyFeature = createContextFeature({
      gate: {
        probe: gate.probe,
        async run(request, budget, body) {
          const result = await gate.run(request, budget, body)
          controller.abort()
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    const cancelledTopology = await topologyFeature.systemPromptContext({
      origin: scope.origin, signal: controller.signal,
    })
    expect(cancelledTopology.ok).toBe(false)
    expect(denialCode(cancelledTopology)).toBe('cancelled')
    expect(topologyFeature.publishedSystemPromptContext(scope.session)).toBeUndefined()

    const disposeGate = createTestFeatureGate(scope)
    const disposeFeature = createContextFeature({ gate: disposeGate, fs: port.port, origin: scope.origin })
    disposeGate.state.onAdmit = () => disposeFeature.dispose()
    const disposedTopology = await disposeFeature.systemPromptContext({ origin: scope.origin })
    expect(disposedTopology.ok).toBe(false)
    expect(denialCode(disposedTopology)).toBe('cancelled')
    expect(disposeFeature.publishedSystemPromptContext(scope.session)).toBeUndefined()

    const prepareGate = createTestFeatureGate(scope)
    const prepareController = new AbortController()
    let abortOnDeliver = false
    const prepareFeature = createContextFeature({
      gate: {
        probe: prepareGate.probe,
        async run(request, budget, body) {
          const result = await prepareGate.run(request, budget, body)
          if (abortOnDeliver && request.operation === 'context.instructions.deliver') prepareController.abort()
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    abortOnDeliver = true
    const cancelledPrepare = await prepareFeature.prepareStep({
      origin: scope.origin, signal: prepareController.signal,
    })
    expect(cancelledPrepare.ok).toBe(false)
    expect(denialCode(cancelledPrepare)).toBe('cancelled')
    abortOnDeliver = false
    const retried = must(await prepareFeature.prepareStep({ origin: scope.origin }))
    expect(retried.messages.filter(message => message.kind === 'instruction')).toMatchObject([{
      content: expect.stringContaining('# rules to retry'),
    }])
  })

  it('ACC-CTX-012 keeps zero additional roots and failed touches as a passthrough while primary instructions remain upstream', async () => {
    const w = fixture()
    writeFile(w.primary, 'AGENTS.md', '# primary upstream rules')
    const port = createTestPort()
    const scope = makeScope(w, [])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    expect(must(await feature.prepareStep()).messages).toEqual([])
    expect(port.bodyReads).toEqual([])
    must(feature.recordToolCall({ callId: 'primary-failed', tool: 'read', args: { file_path: join(w.primary, 'AGENTS.md') }, sessionId: scope.session }))
    must(feature.recordToolResult({ callId: 'primary-failed', isError: true, sessionId: scope.session }))
    expect(must(await feature.prepareStep()).messages).toEqual([])
    expect(renderTopologyContext({ scope })).toBe('')
  })
})

describe('ACC-CTX-015 late publication and unconfirmed ledger timing', () => {
  it('ACC-CTX-011 late topology cannot replace a newer epoch ledger or its pending activity', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scopeA = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scopeA)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pause = true
    const feature = createContextFeature({
      gate: {
        probe: baseGate.probe,
        async run(request, budget, body) {
          const result = await baseGate.run(request, budget, body)
          if (pause && request.operation === 'context.systemPrompt.context') {
            pause = false
            entered.resolve()
            await release.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scopeA.origin,
    })
    const delayed = feature.systemPromptContext({ origin: scopeA.origin })
    await entered.promise
    const originB = featureOrigin({
      session: scopeA.origin.session, epoch: 'epoch-b', hostRun: scopeA.origin.hostRun,
    })
    const scopeB = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })], {
      origin: originB, key: scopeA.key, revision: '2', incarnation: 'scope-b',
    })
    baseGate.setScope(scopeB)
    const tokenB = {}
    expect(must(await feature.prepareStep({ origin: originB, session: tokenB })).messages).toMatchObject([{
      kind: 'instruction',
    }])
    must(feature.recordToolCall({
      origin: originB, session: tokenB, callId: 'pending-read',
      tool: 'read', path: join(w.a, 'pending.ts'), cwd: w.a,
    }))
    release.resolve()
    const late = await delayed
    expect(late.ok).toBe(false)
    expect(denialCode(late)).toBe('context-stale')
    expect(must(feature.recordToolResult({
      origin: originB, session: tokenB, callId: 'pending-read', success: true,
    })).touched).toBe(true)
    expect(must(await feature.prepareStep({ origin: originB, session: tokenB })).messages).toEqual([])
    baseGate.setScope(makeScope(w, [], {
      origin: originB, key: scopeB.key, revision: '3', incarnation: 'scope-c',
    }))
    const removed = must(await feature.prepareStep({ origin: originB, session: tokenB }))
    expect(removed.revocations).toHaveLength(1)
    expect(removed.messages.filter(message => message.kind === 'revocation')).toHaveLength(1)
  })

  it('ACC-CTX-011 late topology cannot overwrite a token, resume or newer same-generation ledger', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])

    // Token takeover in one generation.
    const tokenGate = createTestFeatureGate(scope)
    const tokenEntered = Promise.withResolvers<void>()
    const tokenRelease = Promise.withResolvers<void>()
    let tokenPause = true
    const tokenFeature = createContextFeature({
      gate: {
        probe: tokenGate.probe,
        async run(request, budget, body) {
          const result = await tokenGate.run(request, budget, body)
          if (tokenPause && request.operation === 'context.systemPrompt.context') {
            tokenPause = false
            tokenEntered.resolve()
            await tokenRelease.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    const tokenA = {}
    const tokenB = {}
    expect(must(await tokenFeature.prepareStep({ origin: scope.origin, session: tokenA })).deliveries).toHaveLength(1)
    const tokenDelayed = tokenFeature.systemPromptContext({ origin: scope.origin, session: tokenA })
    await tokenEntered.promise
    expect(must(await tokenFeature.prepareStep({ origin: scope.origin, session: tokenB })).deliveries).toHaveLength(1)
    tokenRelease.resolve()
    const tokenLate = await tokenDelayed
    expect(tokenLate.ok).toBe(false)
    expect(denialCode(tokenLate)).toBe('context-stale')
    expect(must(await tokenFeature.prepareStep({ origin: scope.origin, session: tokenB })).messages).toEqual([])

    // Resume deletes the ledger and must prevent old topology from recreating it.
    const resumeGate = createTestFeatureGate(scope)
    const resumeEntered = Promise.withResolvers<void>()
    const resumeRelease = Promise.withResolvers<void>()
    let resumePause = true
    const resumeFeature = createContextFeature({
      gate: {
        probe: resumeGate.probe,
        async run(request, budget, body) {
          const result = await resumeGate.run(request, budget, body)
          if (resumePause && request.operation === 'context.systemPrompt.context') {
            resumePause = false
            resumeEntered.resolve()
            await resumeRelease.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    must(await resumeFeature.prepareStep({ origin: scope.origin }))
    const resumeDelayed = resumeFeature.systemPromptContext({ origin: scope.origin })
    await resumeEntered.promise
    must(resumeFeature.resumeSession({ origin: scope.origin }))
    resumeRelease.resolve()
    const resumeLate = await resumeDelayed
    expect(resumeLate.ok).toBe(false)
    expect(denialCode(resumeLate)).toBe('context-stale')
    expect(resumeFeature.publishedSystemPromptContext(scope.session)).toBeUndefined()

    // Same-generation out-of-order topology completion keeps the newer request.
    const orderGate = createTestFeatureGate(scope)
    const orderEntered = Promise.withResolvers<void>()
    const orderRelease = Promise.withResolvers<void>()
    let orderPause = true
    const orderFeature = createContextFeature({
      gate: {
        probe: orderGate.probe,
        async run(request, budget, body) {
          const result = await orderGate.run(request, budget, body)
          if (orderPause && request.operation === 'context.systemPrompt.context') {
            orderPause = false
            orderEntered.resolve()
            await orderRelease.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    const orderDelayed = orderFeature.systemPromptContext({ origin: scope.origin })
    await orderEntered.promise
    orderGate.setScope(makeScope(w, [], {
      origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-2',
    }))
    const newer = must(await orderFeature.systemPromptContext({ origin: scope.origin }))
    orderRelease.resolve()
    const orderLate = await orderDelayed
    expect(orderLate.ok).toBe(false)
    expect(denialCode(orderLate)).toBe('context-stale')
    expect(orderFeature.publishedSystemPromptContext(scope.session)).toEqual(newer)
  })

  it.each(['first', 'revocation', 'withdrawal'] as const)(
    'ACC-CTX-006 concurrent step cannot consume an unconfirmed delivery (%s)',
    async scenario => {
      const w = fixture()
      const file = writeFile(w.a, 'AGENTS.md', '# rules')
      const port = createTestPort()
      const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
      const baseGate = createTestFeatureGate(scope)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let delayDeliver = false
      const feature = createContextFeature({
        gate: {
          probe: baseGate.probe,
          async run(request, budget, body) {
            const result = await baseGate.run(request, budget, body)
            if (delayDeliver && request.operation === 'context.instructions.deliver') {
              delayDeliver = false
              entered.resolve()
              await release.promise
            }
            return result
          },
        },
        fs: port.port,
        origin: scope.origin,
      })
      if (scenario !== 'first') expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
      if (scenario === 'revocation') {
        baseGate.setScope(makeScope(w, [], {
          origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-2',
        }))
      }
      if (scenario === 'withdrawal') rmSync(file)

      const controller = new AbortController()
      delayDeliver = true
      const pending = feature.prepareStep({ origin: scope.origin, signal: controller.signal })
      await entered.promise
      const concurrent = must(await feature.prepareStep({ origin: scope.origin }))
      if (scenario === 'first') {
        expect(concurrent.messages.filter(message => message.kind === 'instruction')).toHaveLength(1)
      } else if (scenario === 'revocation') {
        expect(concurrent.revocations).toHaveLength(1)
      } else {
        expect(concurrent.withdrawals).toHaveLength(1)
      }
      controller.abort()
      release.resolve()
      const late = await pending
      expect(late.ok).toBe(false)
      expect(denialCode(late)).toBe('cancelled')
      expect(must(await feature.prepareStep({ origin: scope.origin })).messages).toEqual([])
    },
  )

  it('ACC-CTX-015 preserves inserted tool activity across a delayed prepare confirmation', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# root rules')
    writeFile(w.a, 'sub/AGENTS.md', '# nested rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scope)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pauseDeliver = true
    const feature = createContextFeature({
      gate: {
        probe: baseGate.probe,
        async run(request, budget, body) {
          const result = await baseGate.run(request, budget, body)
          if (pauseDeliver && request.operation === 'context.instructions.deliver') {
            pauseDeliver = false
            entered.resolve()
            await release.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scope.origin,
    })
    const pending = feature.prepareStep({ origin: scope.origin })
    await entered.promise
    must(feature.recordToolCall({
      origin: scope.origin, sessionId: scope.session, callId: 'late-touch',
      tool: 'read', path: join(w.a, 'sub/file.ts'),
    }))
    must(feature.recordToolResult({
      origin: scope.origin, sessionId: scope.session, callId: 'late-touch', success: true,
    }))
    release.resolve()
    const committed = must(await pending)
    expect(committed.messages.filter(message => message.kind === 'instruction')).toHaveLength(1)
    const next = must(await feature.prepareStep({ origin: scope.origin }))
    expect(next.messages.filter(message => message.kind === 'instruction').map(message => message.source.path))
      .toEqual([join(w.a, 'sub/AGENTS.md')])
  })

  it('ACC-CTX-015 stale retry cannot replace a newer token ledger and preserves its pending activity', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scope)
    const tokenA = {}
    const tokenB = {}
    let firstDeliver = true
    const gate = {
      probe: baseGate.probe,
      async run(request: Parameters<typeof baseGate.run>[0], budget: Parameters<typeof baseGate.run>[1], body: Parameters<typeof baseGate.run>[2]) {
        if (firstDeliver && request.operation === 'context.instructions.deliver') {
          firstDeliver = false
          baseGate.setScope({ ...baseGate.state.scope, revision: '2' })
          const stale = await baseGate.run(request, budget, body)
          const bStep = must(await feature.prepareStep({ origin: scope.origin, session: tokenB }))
          expect(bStep.deliveries).toHaveLength(1)
          must(feature.recordToolCall({
            origin: scope.origin, session: tokenB, callId: 'b-pending',
            tool: 'read', path: join(w.a, 'pending.ts'), cwd: w.a,
          }))
          return stale
        }
        return baseGate.run(request, budget, body)
      },
    }
    const feature: ContextFeature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    const aResult = await feature.prepareStep({ origin: scope.origin, session: tokenA })
    expect(aResult.ok).toBe(false)
    expect(denialCode(aResult)).toBe('context-stale')
    expect(must(feature.recordToolResult({
      origin: scope.origin, session: tokenB, callId: 'b-pending', success: true,
    })).touched).toBe(true)
    expect(must(await feature.prepareStep({ origin: scope.origin, session: tokenB })).messages).toEqual([])
    baseGate.setScope(makeScope(w, [], {
      origin: scope.origin, key: scope.key, revision: '3', incarnation: 'scope-removed',
    }))
    const removed = must(await feature.prepareStep({ origin: scope.origin, session: tokenB }))
    expect(removed.revocations).toHaveLength(1)
    expect(removed.messages.filter(message => message.kind === 'revocation')).toHaveLength(1)
  })

  it.each(['topology-first', 'prepare-first'] as const)(
    'ACC-CTX-015 same-lifecycle topology may create the empty ledger before first prepare (%s)',
    async direction => {
      const w = fixture()
      writeFile(w.a, 'AGENTS.md', '# first-step rules')
      const port = createTestPort()
      const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
      const baseGate = createTestFeatureGate(scope)
      const prepareWaiting = Promise.withResolvers<void>()
      const allowPrepare = Promise.withResolvers<void>()
      const topologyDone = Promise.withResolvers<void>()
      let topologyPublished = false
      let prepareSeen = false
      const gate = {
        probe: baseGate.probe,
        async run(request: Parameters<typeof baseGate.run>[0], budget: Parameters<typeof baseGate.run>[1], body: Parameters<typeof baseGate.run>[2]) {
          if (request.operation === 'context.instructions.prepare') {
            if (direction === 'prepare-first' && !prepareSeen) {
              prepareSeen = true
              prepareWaiting.resolve()
              await allowPrepare.promise
            } else if (direction === 'topology-first' && !topologyPublished) {
              await topologyDone.promise
            }
          }
          return baseGate.run(request, budget, body)
        },
      }
      const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
      const token = {}
      let topologyResult: Result<TopologyContextContribution>
      let prepareResult: Result<PreparedStep>
      if (direction === 'topology-first') {
        const topology = feature.systemPromptContext({ origin: scope.origin, budget: featureBudget() })
        void topology.then(() => {
          topologyPublished = true
          topologyDone.resolve()
        })
        const prepare = feature.prepareStep({ origin: scope.origin, session: token, budget: featureBudget() })
        topologyResult = await topology
        prepareResult = await prepare
      } else {
        const prepare = feature.prepareStep({ origin: scope.origin, session: token, budget: featureBudget() })
        await prepareWaiting.promise
        topologyResult = await feature.systemPromptContext({ origin: scope.origin, budget: featureBudget() })
        allowPrepare.resolve()
        prepareResult = await prepare
      }
      expect(topologyResult.ok).toBe(true)
      const first = must(prepareResult)
      expect(first.deliveries).toHaveLength(1)
      expect(first.messages.filter(message => message.kind === 'instruction')).toHaveLength(1)
      expect(must(await feature.prepareStep({ origin: scope.origin, session: token })).messages).toEqual([])
      baseGate.setScope(makeScope(w, [], {
        origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-removed',
      }))
      const removed = must(await feature.prepareStep({ origin: scope.origin, session: token }))
      expect(removed.revocations).toHaveLength(1)
      expect(removed.messages.filter(message => message.kind === 'revocation')).toHaveLength(1)
      expect(must(await feature.prepareStep({ origin: scope.origin, session: token })).messages).toEqual([])
    },
  )

  it('ACC-CTX-015 stale retry does not recreate a resumed ledger while a same-generation retry still succeeds', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const tokenA = {}

    const resumeGate = createTestFeatureGate(scope)
    let resumeFirst = true
    const resumeWrapped = {
      probe: resumeGate.probe,
      async run(request: Parameters<typeof resumeGate.run>[0], budget: Parameters<typeof resumeGate.run>[1], body: Parameters<typeof resumeGate.run>[2]) {
        if (resumeFirst && request.operation === 'context.instructions.deliver') {
          resumeFirst = false
          resumeGate.setScope({ ...resumeGate.state.scope, revision: '2' })
          const stale = await resumeGate.run(request, budget, body)
          must(resumeFeature.resumeSession({ origin: scope.origin }))
          return stale
        }
        return resumeGate.run(request, budget, body)
      },
    }
    const resumeFeature: ContextFeature = createContextFeature({ gate: resumeWrapped, fs: port.port, origin: scope.origin })
    const resumed = await resumeFeature.prepareStep({ origin: scope.origin, session: tokenA })
    expect(resumed.ok).toBe(false)
    expect(denialCode(resumed)).toBe('context-stale')
    expect(must(await resumeFeature.prepareStep({ origin: scope.origin, session: tokenA })).deliveries).toHaveLength(1)

    const retryGate = createTestFeatureGate(scope)
    let retryFirst = true
    const retryWrapped = {
      probe: retryGate.probe,
      async run(request: Parameters<typeof retryGate.run>[0], budget: Parameters<typeof retryGate.run>[1], body: Parameters<typeof retryGate.run>[2]) {
        if (retryFirst && request.operation === 'context.instructions.deliver') {
          retryFirst = false
          retryGate.setScope({ ...retryGate.state.scope, revision: '2' })
        }
        return retryGate.run(request, budget, body)
      },
    }
    const retryFeature = createContextFeature({ gate: retryWrapped, fs: port.port, origin: scope.origin })
    const retried = must(await retryFeature.prepareStep({ origin: scope.origin, session: tokenA }))
    expect(retried.deliveries).toHaveLength(1)
    expect(must(await retryFeature.prepareStep({ origin: scope.origin, session: tokenA })).messages).toEqual([])
  })

  it('ACC-CTX-011 a new epoch may publish topology first while a delayed old epoch cannot replace it', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scopeA = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scopeA)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pauseOld = true
    const gate = {
      probe: baseGate.probe,
      async run(request: Parameters<typeof baseGate.run>[0], budget: Parameters<typeof baseGate.run>[1], body: Parameters<typeof baseGate.run>[2]) {
        const result = await baseGate.run(request, budget, body)
        if (pauseOld && request.operation === 'context.systemPrompt.context') {
          pauseOld = false
          entered.resolve()
          await release.promise
        }
        return result
      },
    }
    const feature = createContextFeature({ gate, fs: port.port, origin: scopeA.origin })
    expect(must(await feature.prepareStep({ origin: scopeA.origin })).deliveries).toHaveLength(1)
    const delayedOld = feature.systemPromptContext({ origin: scopeA.origin })
    await entered.promise
    const originB = featureOrigin({
      session: scopeA.origin.session, epoch: 'epoch-b', hostRun: scopeA.origin.hostRun,
    })
    const scopeB = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })], {
      origin: originB, key: scopeA.key, revision: '2', incarnation: 'scope-b',
    })
    baseGate.setScope(scopeB)
    const firstNew = must(await feature.systemPromptContext({ origin: originB }))
    expect(feature.publishedSystemPromptContext(originB.session)).toEqual(firstNew)
    release.resolve()
    const lateOld = await delayedOld
    expect(lateOld.ok).toBe(false)
    expect(denialCode(lateOld)).toBe('context-stale')
    expect(feature.publishedSystemPromptContext(originB.session)).toEqual(firstNew)
    expect(must(await feature.prepareStep({ origin: originB })).deliveries).toHaveLength(1)
    baseGate.setScope(makeScope(w, [], {
      origin: originB, key: scopeB.key, revision: '3', incarnation: 'scope-c',
    }))
    expect(must(await feature.prepareStep({ origin: originB })).revocations).toHaveLength(1)
  })

  it('ACC-CTX-015 delayed prepare cannot overwrite a newer session ledger or replay its delivery', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scopeA = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scopeA)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pauseDeliver = true
    const feature = createContextFeature({
      gate: {
        probe: baseGate.probe,
        async run(request, budget, body) {
          const result = await baseGate.run(request, budget, body)
          if (pauseDeliver && request.operation === 'context.instructions.deliver') {
            pauseDeliver = false
            entered.resolve()
            await release.promise
          }
          return result
        },
      },
      fs: port.port,
      origin: scopeA.origin,
    })
    const pending = feature.prepareStep({ origin: scopeA.origin })
    await entered.promise
    const originB = featureOrigin({
      session: scopeA.origin.session, epoch: 'epoch-b', hostRun: scopeA.origin.hostRun,
    })
    const scopeB = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })], {
      origin: originB, key: scopeA.key, revision: '2', incarnation: 'scope-b',
    })
    baseGate.setScope(scopeB)
    const tokenB = {}
    expect(must(await feature.prepareStep({ origin: originB, session: tokenB })).deliveries).toHaveLength(1)
    release.resolve()
    const late = await pending
    expect(late.ok).toBe(false)
    expect(denialCode(late)).toBe('context-stale')
    expect(must(await feature.prepareStep({ origin: originB, session: tokenB })).messages).toEqual([])
    baseGate.setScope(makeScope(w, [], {
      origin: originB, key: scopeB.key, revision: '3', incarnation: 'scope-c',
    }))
    expect(must(await feature.prepareStep({ origin: originB, session: tokenB })).revocations).toHaveLength(1)
  })

  it('ACC-CTX-006 final handoff rejects budget cancellation across topology, prepare, review and catalog', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    writeSkill(w.a, 'review', 'BODY')
    const port = createTestPort()
    const skillRoot = rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1', skillsEnabled: true })
    const scope = makeScope(w, [skillRoot])
    const baseGate = createTestFeatureGate(scope)
    let abortOperation: string | undefined
    let abortController: AbortController | undefined
    const gate = {
      probe: baseGate.probe,
      async run(request, budget, body) {
        const result = await baseGate.run(request, budget, body)
        if (abortOperation === request.operation) {
          abortOperation = undefined
          abortController?.abort()
        }
        return result
      },
    }
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin })

    abortController = new AbortController()
    abortOperation = 'context.systemPrompt.context'
    const topology = await feature.systemPromptContext({
      origin: scope.origin,
      budget: { ...featureBudget(), signal: abortController.signal },
    })
    expect(topology.ok).toBe(false)
    expect(denialCode(topology)).toBe('cancelled')
    expect(feature.publishedSystemPromptContext(scope.session)).toBeUndefined()

    expect(must(await feature.prepareStep({ origin: scope.origin })).deliveries).toHaveLength(1)
    baseGate.setScope(makeScope(w, [], {
      origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-2',
    }))
    abortController = new AbortController()
    abortOperation = 'context.instructions.deliver'
    const prepare = await feature.prepareStep({
      origin: scope.origin,
      budget: { ...featureBudget(), signal: abortController.signal },
    })
    expect(prepare.ok).toBe(false)
    expect(denialCode(prepare)).toBe('cancelled')
    const retried = must(await feature.prepareStep({ origin: scope.origin }))
    expect(retried.revocations).toHaveLength(1)
    expect(retried.messages.filter(message => message.kind === 'revocation')).toHaveLength(1)

    baseGate.setScope(makeScope(w, [skillRoot], {
      origin: scope.origin, key: scope.key, revision: '3', incarnation: 'scope-3',
    }))
    abortController = new AbortController()
    abortOperation = 'context.reviewSnapshot.deliver'
    const review = await feature.reviewSnapshot({
      origin: scope.origin, strict: true,
      budget: { ...featureBudget(), signal: abortController.signal },
    })
    expect(review.ok).toBe(false)
    expect(denialCode(review)).toBe('cancelled')

    abortController = new AbortController()
    abortOperation = 'skills.listCatalog.deliver'
    const catalog = await skills.listCatalog({
      origin: scope.origin,
      budget: { ...featureBudget(), signal: abortController.signal },
    })
    expect(catalog.ok).toBe(false)
    expect(denialCode(catalog)).toBe('cancelled')
  })

  it('ACC-CTX-006 final handoff rejects an expired deadline without consuming the ledger', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scope)
    const deadline = performance.now() + 10_000
    let now = 0
    let expireOperation: string | undefined
    const expireAt = deadline + 1
    const gate = {
      probe: baseGate.probe,
      async run(request, budget, body) {
        const result = await baseGate.run(request, budget, body)
        if (expireOperation === request.operation) {
          expireOperation = undefined
          now = expireAt
        }
        return result
      },
    }
    const feature = createContextFeature({
      gate, fs: port.port, origin: scope.origin, nowMonoMs: () => now,
    })
    expireOperation = 'context.systemPrompt.context'
    const topology = await feature.systemPromptContext({
      origin: scope.origin,
      budget: { signal: new AbortController().signal, deadlineMonoMs: deadline },
    })
    expect(topology.ok).toBe(false)
    expect(denialCode(topology)).toBe('timeout')
    expect(feature.publishedSystemPromptContext(scope.session)).toBeUndefined()

    now = 0
    expect(must(await feature.prepareStep({
      origin: scope.origin,
      budget: { signal: new AbortController().signal, deadlineMonoMs: deadline },
    })).deliveries).toHaveLength(1)
    baseGate.setScope(makeScope(w, [], {
      origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-2',
    }))
    now = 0
    expireOperation = 'context.instructions.deliver'
    const prepare = await feature.prepareStep({
      origin: scope.origin,
      budget: { signal: new AbortController().signal, deadlineMonoMs: deadline },
    })
    expect(prepare.ok).toBe(false)
    expect(denialCode(prepare)).toBe('timeout')
    now = 0
    const retried = must(await feature.prepareStep({
      origin: scope.origin,
      budget: { signal: new AbortController().signal, deadlineMonoMs: deadline },
    }))
    expect(retried.revocations).toHaveLength(1)
  })
})

describe('ACC-CTX-007 instruction discovery boundary and symlink escape', () => {
  it('ACC-CTX-007 pins discovery to the additional root, excludes $DSH_HOME, primary/ancestors and rejected symlink escapes', async () => {
    const w = fixture()
    writeFile(w.base, 'AGENTS.md', '# ancestor rules')
    writeFile(w.primary, 'AGENTS.md', '# primary rules')
    writeFile(w.outside, 'AGENTS.md', '# outside secret rules')
    writeFile(w.a, 'AGENTS.md', '# inside root rules')
    writeFile(w.a, 'sub/AGENTS.md', '# sub rules')
    writeFile(w.a, 'sub/file.ts', 'export {}\n')
    writeFile(w.a, 'dsh-home/AGENTS.md', '# dsh home rules')
    writeFile(w.a, 'dsh-home/file.ts', 'export {}\n')
    let symlinkOk = true
    try {
      symlinkSync(join(w.outside, 'AGENTS.md'), join(w.a, 'CLAUDE.md'))
    } catch {
      symlinkOk = false
    }
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({
      gate, fs: port.port, origin: scope.origin, dshHome: join(w.a, 'dsh-home'),
    })

    const first = must(await feature.prepareStep())
    const paths = first.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)
    expect(paths).toEqual([join(w.a, 'AGENTS.md')])
    expect(first.messages.every(message => !message.content.includes('# primary rules'))).toBe(true)
    expect(first.messages.every(message => !message.content.includes('# ancestor rules'))).toBe(true)
    expect(first.messages.every(message => !message.content.includes('outside secret'))).toBe(true)
    if (symlinkOk) {
      expect(first.outcomes).toContainEqual(expect.objectContaining({ kind: 'excluded', path: join(w.a, 'CLAUDE.md') }))
    }

    must(feature.recordToolEvent({ callId: 'home-touch', tool: 'read', path: join(w.a, 'dsh-home/file.ts'), success: true, sessionId: scope.session }))
    expect(must(await feature.prepareStep()).messages).toEqual([])

    must(feature.recordToolEvent({ callId: 'sub-touch', tool: 'read', path: join(w.a, 'sub/file.ts'), success: true, sessionId: scope.session }))
    const nested = must(await feature.prepareStep())
    expect(nested.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([join(w.a, 'sub/AGENTS.md')])
    expect(nested.messages[0]!.content).toContain('# sub rules')
    expect(port.bodyReads.some(path => path.includes('dsh-home'))).toBe(false)
    expect(port.bodyReads.some(path => path === join(w.primary, 'AGENTS.md'))).toBe(false)
  })
})

describe('ACC-CTX-010 resume and OPS activity evidence', () => {
  it('ACC-CTX-010 excludes historical OPS activity without live evidence, accepts live complete paths, records incomplete warnings and resets delivery state on resume without changing grants', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# top rules')
    writeFile(w.a, 'sub/AGENTS.md', '# sub rules')
    writeFile(w.a, 'sub/file.ts', 'export {}\n')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })

    const historical = must(feature.recordOpsActivity({ id: 'ops-historic', live: false, complete: true, paths: [join(w.a, 'sub/file.ts')] }, { origin: scope.origin }))
    expect(historical.outcomes).toEqual([{ id: 'ops-historic', outcome: 'excluded' }])
    expect(must(await feature.prepareStep()).messages.map(message => message.source.path)).toEqual([join(w.a, 'AGENTS.md')])

    const live = must(feature.recordOpsActivity({ id: 'ops-live', live: true, complete: true, paths: [join(w.a, 'sub/file.ts')] }, { origin: scope.origin }))
    expect(live.outcomes).toEqual([{ id: 'ops-live', outcome: 'touched', paths: [join(w.a, 'sub/file.ts')] }])
    const nested = must(await feature.prepareStep())
    expect(nested.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([join(w.a, 'sub/AGENTS.md')])

    const incomplete = must(feature.recordOpsActivity([
      { id: 'ops-incomplete', live: true, complete: false },
      { id: 'ops-fingerprint', live: true, complete: true, fingerprintOk: false },
      { id: 'ops-snapshot', live: true, complete: true, snapshotOk: false },
    ], { origin: scope.origin }))
    expect(incomplete.outcomes.every(outcome => outcome.outcome === 'incomplete')).toBe(true)
    expect(incomplete.warnings.map(warning => warning.code)).toEqual([
      OPS_ACTIVITY_INCOMPLETE_CODE, OPS_ACTIVITY_INCOMPLETE_CODE, OPS_ACTIVITY_INCOMPLETE_CODE,
    ])
    expect(incomplete.warnings.map(warning => warning.activityId)).toEqual(['ops-incomplete', 'ops-fingerprint', 'ops-snapshot'])
    expect(feature.incompleteOpsWarnings(scope.origin).map(warning => warning.activityId)).toEqual(['ops-fingerprint', 'ops-incomplete', 'ops-snapshot'])
    expect(feature.opsActivityStatus(scope.origin).incomplete).toBe(true)
    const warned = must(await feature.prepareStep())
    const warningMessages = warned.messages.filter(message => message.kind === 'warning')
    expect(warningMessages.map(message => message.activityId).sort()).toEqual(['ops-fingerprint', 'ops-incomplete', 'ops-snapshot'])
    expect(warningMessages.every(message => message.content.includes(OPS_ACTIVITY_INCOMPLETE_CODE))).toBe(true)
    expect(must(await feature.prepareStep()).messages).toEqual([])

    const before = { roots: gate.state.scope.roots, writable: gate.state.scope.writableRoots, revision: gate.state.scope.revision, incarnation: gate.state.scope.incarnation }
    must(feature.resumeSession(scope.session))
    expect(feature.incompleteOpsWarnings(scope.origin)).toEqual([])
    expect({ roots: gate.state.scope.roots, writable: gate.state.scope.writableRoots, revision: gate.state.scope.revision, incarnation: gate.state.scope.incarnation }).toEqual(before)
    const resumed = must(await feature.prepareStep())
    expect(resumed.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([join(w.a, 'AGENTS.md')])
    expect(resumed.messages.some(message => message.content.includes('# sub rules'))).toBe(false)
  })
})

describe('ACC-CTX-011 topology consistency across cwd and grants', () => {
  it('ACC-CTX-011 keeps the session origin and writable set stable across cd, and reflects a newly granted root only in later requests with replayable snapshots', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# A rules')
    mkdirSync(join(w.base, 'cwd-other'), { recursive: true })
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const port = createTestPort()
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })

    const first = must(await feature.systemPromptContext())
    expect(first.text).toContain(`The session origin remains the primary root (${JSON.stringify(w.primary)})`)
    expect(first.snapshot.writableRoots).toEqual([w.a])
    expect(feature.publishedSystemPromptContext(scope.session)).toEqual(first)

    const cwdScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })], {
      origin: scope.origin,
      key: scope.key,
      effectiveCwd: join(w.base, 'cwd-other'),
    })
    gate.setScope(cwdScope)
    const afterCd = must(await feature.systemPromptContext({ origin: scope.origin }))
    expect(afterCd.text).toBe(first.text)
    expect(afterCd.hash).toBe(first.hash)
    expect(afterCd.snapshot.sessionOrigin).toBe(w.primary)
    expect(afterCd.snapshot.effectiveCwd).toBe(join(w.base, 'cwd-other'))
    expect(afterCd.snapshot.writableRoots).toEqual([w.a])
    expect(cwdScope.revision).toBe(scope.revision)

    const addedScope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a' }),
      rootSpec('b', w.b, { aliasId: 'repo-b' }),
    ], { origin: scope.origin, key: scope.key, revision: '2', incarnation: 'incarnation-2' })
    gate.setScope(addedScope)
    const afterAdd = must(await feature.systemPromptContext({ origin: scope.origin }))
    expect(afterAdd.text).toContain(JSON.stringify(w.b).slice(1, -1))
    expect(afterAdd.snapshot.roots.map(root => root.path)).toEqual([w.a, w.b])
    expect(afterAdd.hash).not.toBe(first.hash)
    expect(feature.publishedSystemPromptContext(scope.session)).toEqual(afterAdd)
    expect(afterAdd.hash).toMatch(/^[0-9a-f]{64}$/u)
  })
})

describe('review snapshot API', () => {
  it.each(['member', 'incarnation'])('does not transfer a pending touch across a changed %s', async change => {
    const w = fixture()
    const target = writeFile(w.a, 'sub/file.ts', 'file')
    writeFile(w.a, 'sub/AGENTS.md', 'old')
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: createTestPort().port })
    const selector = { origin: scope.origin, session: {} }
    const call = { ...selector, callId: 'read', tool: 'read', path: target, cwd: w.primary }
    const result = { ...selector, callId: 'read', success: true }
    const review = async () => must(await feature.reviewSnapshot({ ...selector, strict: true })).instructions.map(row => row.text)
    must(await feature.prepareStep(selector))
    must(feature.recordToolCall(call))
    must(feature.recordToolResult(result))
    expect(await review()).toEqual(['old'])
    const inFlight = { ...call, type: 'tool/call', seq: 2 }
    must(feature.recordToolEvent(inFlight))
    gate.setScope(makeScope(w, [rootSpec(change === 'member' ? 'b' : 'a', w.a, {
      incarnation: change === 'member' ? 'one' : 'two',
    })], { origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-two' }))
    writeFile(w.a, 'sub/AGENTS.md', 'replacement')
    const completed = { ...result, type: 'tool/result', sourceEventSeqs: [inFlight.seq] }
    must(feature.recordToolEvent(completed))
    expect(await review()).toEqual([])
    expect(must(await feature.prepareStep(selector)).deliveries).toEqual([])
    expect(await review()).toEqual([])
    const fresh = { ...inFlight, seq: 4 }
    const confirmed = { ...completed, sourceEventSeqs: [fresh.seq] }
    must(feature.recordToolEvent(fresh))
    expect(must(feature.recordToolEvent(confirmed)).touched).toBe(true)
    expect(await review()).toEqual(['replacement'])
    expect(must(await feature.prepareStep(selector)).deliveries).toHaveLength(1)
    gate.setScope(makeScope(w, [], { origin: scope.origin, key: scope.key, revision: '3', incarnation: 'removed' }))
    expect(await review()).toEqual([])
    expect(must(await feature.prepareStep(selector)).revocations).toHaveLength(1)
  })

  it.each(['ordered', 'reverse', 'no-source', 'reset'])('quarantines unresolved read IDs until drained (%s)', async order => {
    const w = fixture()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: createTestPort().port })
    const selector = { origin: scope.origin, session: {} }
    must(await feature.prepareStep(selector))
    let seq = 0
    const call = async (id: string, name: string, failed = false) => {
      writeFile(w.a, name + '/AGENTS.md', name)
      const path = join(w.a, name, 'file.ts')
      if (!failed) writeFile(w.a, name + '/file.ts', 'read')
      const event = { ...selector, seq: order === 'no-source' && name !== 'reuse' ? undefined : seq++, type: 'tool/call', cwd: w.primary,
        data: { callId: id, name: 'read', arguments: JSON.stringify({ file_path: path }) } }
      must(feature.recordToolEvent(event))
      expect(await readFile(path, 'utf8').catch(() => 'missing')).toBe(failed ? 'missing' : 'read')
      return () => {
        const result = { ...selector, seq: seq++, type: 'tool/result',
          ...(event.seq === undefined ? {} : { sourceEventSeqs: [event.seq] }),
          data: { message: { source: { kind: 'tool', callId: id }, isError: failed, content: [] } } }
        return must(feature.recordToolEvent(result)).touched
      }
    }
    const first = await call('same', 'old')
    const failed = await call('same', 'failed', true)
    if (order === 'reset') {
      must(feature.resumeSession(selector))
      must(await feature.prepareStep(selector))
    } else {
      const other = await call('different', 'other')
      expect(other()).toBe(true)
      const finish = order === 'reverse' ? [failed, first] : [first, failed]
      expect(finish[0]!()).toBe(false)
      const third = await call('same', 'later')
      expect(finish[0]!()).toBe(false)
      expect(finish[1]!()).toBe(false)
      expect(third()).toBe(false)
      if (order === 'no-source') {
        expect((await call('same', 'unproved'))()).toBe(false)
        must(feature.resumeSession(selector))
        must(await feature.prepareStep(selector))
      }
    }
    const fresh = await call('same', 'fresh')
    if (order !== 'no-source') expect(first()).toBe(false)
    expect(fresh()).toBe(true)
    const reuse = await call('same', 'reuse')
    expect(reuse()).toBe(true)
    const expected = order === 'reset' || order === 'no-source' ? ['fresh', 'reuse'] : ['fresh', 'other', 'reuse']
    const review = must(await feature.reviewSnapshot({ ...selector, strict: true }))
    expect(review.instructions.map(row => row.text).sort()).toEqual(expected)
    expect(must(await feature.prepareStep(selector)).deliveries.map(row => row.path).sort())
      .toEqual(expected.map(name => join(w.a, name, 'AGENTS.md')))
  })

  it.each(['legacy', 'sourced', 'capacity'])('requires a unique source after serial ID reuse (%s)', async variant => {
    const w = fixture()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const feature = createContextFeature({ gate: createTestFeatureGate(scope), fs: createTestPort().port })
    const selector = { origin: scope.origin, session: {} }
    must(await feature.prepareStep(selector))
    let seq = 0
    const read = async (name: string, missing = false, callId = 'repeat') => {
      writeFile(w.a, name + '/AGENTS.md', name)
      const path = join(w.a, name, 'file.ts')
      if (!missing) writeFile(w.a, name + '/file.ts', 'ok')
      const call = { ...selector, seq: seq++, type: 'tool/call', data: {
        name: 'read', callId, arguments: JSON.stringify({ file_path: path }),
      } }
      must(feature.recordToolEvent(call))
      const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => error.code)
      expect(text).toBe(missing ? 'ENOENT' : 'ok')
      return (source: boolean) => {
        const event = { ...selector, type: 'tool/result', seq: seq++, ...(source ? { sourceEventSeqs: [call.seq] } : {}),
          data: { message: { source: { kind: 'tool', callId }, isError: text !== 'ok', content: [] } } }
        return must(feature.recordToolEvent(event))
      }
    }
    const first = await read('first')
    expect(first(variant === 'sourced').touched).toBe(true)
    if (variant === 'capacity') {
      for (let i = 0; i < 130; i++) {
        const id = 'other-' + i
        must(feature.recordToolCall({ ...selector, callId: id, tool: 'read', path: join(w.a, 'other.ts') }))
        must(feature.recordToolResult({ ...selector, callId: id, isError: true }))
      }
    }
    const failed = await read('failed', true)
    expect(first(false).touched).toBe(false)
    expect(failed(true).reason).toBe('failed')
    const next = await read('next')
    expect(next(false).touched).toBe(false)
    expect(first(false).touched).toBe(false)
    expect(first(true).touched).toBe(false)
    expect(next(true).touched).toBe(true)
    const expected = ['first', 'next']
    expect(must(await feature.reviewSnapshot({ ...selector, strict: true })).instructions.map(row => row.text).sort()).toEqual(expected)
    expect(must(await feature.prepareStep(selector)).deliveries.map(row => row.path).sort())
      .toEqual(expected.map(name => join(w.a, name, 'AGENTS.md')))
    must(feature.resumeSession(selector))
    must(await feature.prepareStep(selector))
    expect((await read('reset'))(false).touched).toBe(true)
  })

  it('never evicts an unresolved ID into a fresh activity slot under pressure', async () => {
    const w = fixture()
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const feature = createContextFeature({ gate: createTestFeatureGate(scope), fs: createTestPort().port })
    const selector = { origin: scope.origin, session: {} }
    must(await feature.prepareStep(selector))
    const call = (callId: string) => must(feature.recordToolCall({ ...selector, callId, tool: 'read', path: join(w.a, 'a.ts') }))
    for (let i = 0; i < 128; i++) expect(call(String(i)).accepted).toBe(true)
    expect(call('overflow').accepted).toBe(false)
    call('0')
    expect(must(feature.recordToolResult({ ...selector, callId: '0' })).touched).toBe(false)
    expect(must(feature.recordToolResult({ ...selector, callId: '1' })).touched).toBe(true)
    expect(call('overflow').accepted).toBe(false)
    must(feature.resumeSession(selector))
    expect(call('overflow').accepted).toBe(true)
  })

  it('binds a fresh read after regrant without preparing another step', async () => {
    const w = fixture()
    const file = writeFile(w.a, 'sub/new.ts', 'new')
    writeFile(w.a, 'sub/AGENTS.md', 'new activity')
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ fs: createTestPort().port, gate })
    const selector = { origin: scope.origin, session: {} }
    must(await feature.prepareStep(selector))
    gate.setScope(makeScope(w, [rootSpec('a', w.a, { incarnation: 'two' })], {
      origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-two',
    }))
    const call = { ...selector, callId: 'fresh', tool: 'read', path: file, cwd: w.primary }
    must(feature.recordToolCall(call))
    expect(await readFile(file, 'utf8')).toBe('new')
    expect(must(feature.recordToolResult({ ...selector, callId: call.callId, success: true })).touched).toBe(true)
    expect(must(await feature.reviewSnapshot({ ...selector, strict: true })).instructions.map(row => row.text)).toEqual(['new activity'])
    expect(must(await feature.prepareStep(selector)).deliveries).toHaveLength(1)
  })

  it('cannot backfill a completed read from a delayed projection of a new grant', async () => {
    const w = fixture()
    const file = writeFile(w.a, 'sub/old.ts', 'old')
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const gate = createTestFeatureGate(scope)
    const delay = Promise.withResolvers<void>()
    const feature = createContextFeature({ fs: createTestPort().port, gate: {
      probe: gate.probe,
      async run(request, budget, body) {
        await delay.promise
        return await gate.run(request, budget, body)
      },
    } })
    const selector = { origin: scope.origin, session: {} }
    const call = { ...selector, callId: 'read', tool: 'read', path: file, cwd: w.primary }
    must(feature.recordToolCall(call))
    expect(await readFile(file, 'utf8')).toBe('old')
    renameSync(join(w.a, 'sub'), join(w.a, 'retired'))
    writeFile(w.a, 'sub/AGENTS.md', 'replacement')
    gate.setScope(makeScope(w, [rootSpec('a', w.a, { incarnation: 'two' })], {
      origin: scope.origin, key: scope.key, revision: '2', incarnation: 'scope-two',
    }))
    delay.resolve()
    await new Promise(resolve => setImmediate(resolve))
    must(feature.recordToolResult({ ...selector, callId: call.callId, success: true }))
    expect(must(await feature.reviewSnapshot({ ...selector, strict: true })).instructions).toEqual([])
    expect(must(await feature.prepareStep(selector)).deliveries).toEqual([])
  })

  it('does not attach delayed membership evidence to an already completed call', async () => {
    const w = fixture()
    writeFile(w.a, 'sub/AGENTS.md', 'unproved')
    const scope = makeScope(w, [rootSpec('a', w.a, { incarnation: 'one' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: createTestPort().port })
    const selector = { origin: scope.origin, session: {} }
    const call = { ...selector, callId: 'early', tool: 'read', path: join(w.a, 'sub/file.ts') }
    must(feature.recordToolCall(call))
    expect(must(feature.recordToolResult({ ...selector, callId: call.callId, success: true })).touched).toBe(false)
    expect(must(await feature.reviewSnapshot({ ...selector, strict: true })).instructions).toEqual([])
    expect(must(await feature.prepareStep(selector)).deliveries).toEqual([])
  })

  it('reviewSnapshot collects top-level, effective-cwd, active and target chains without mutating main delivery state', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# root rules')
    writeFile(w.a, 'sub/AGENTS.md', '# sub rules')
    writeFile(w.a, 'sub/deep/AGENTS.md', '# deep rules')
    writeFile(w.a, 'sub/deep/file.ts', 'export {}\n')
    writeFile(w.a, 'sub/other.ts', 'export {}\n')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope.origin })
    must(await feature.prepareStep())

    const snapshot = must(await feature.reviewSnapshot({
      origin: scope.origin,
      effectiveCwd: join(w.a, 'sub'),
      targetPaths: [join(w.a, 'sub/deep/file.ts')],
      activePaths: [join(w.a, 'sub/other.ts')],
      strict: true,
    }))
    expect(snapshot.instructions.map(instruction => instruction.path)).toEqual([
      join(w.a, 'AGENTS.md'),
      join(w.a, 'sub/AGENTS.md'),
      join(w.a, 'sub/deep/AGENTS.md'),
    ])
    expect(snapshot.instructions.map(instruction => instruction.text)).toEqual(['# root rules', '# sub rules', '# deep rules'])
    expect(snapshot.instructions.every(instruction => instruction.path.startsWith(w.base))).toBe(true)
    expect(snapshot.instructions[0]!.triggers).toContain('top-level')
    expect(snapshot.instructions[1]!.triggers).toContain('effective-cwd')

    // Main flow state is not mutated by the review snapshot: nested files still wait for a touch.
    expect(must(await feature.prepareStep()).messages).toEqual([])
    must(feature.recordToolEvent({ callId: 'review-touch', tool: 'read', path: join(w.a, 'sub/deep/file.ts'), success: true, sessionId: scope.session }))
    const delivered = must(await feature.prepareStep())
    expect(delivered.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([
      join(w.a, 'sub/AGENTS.md'),
      join(w.a, 'sub/deep/AGENTS.md'),
    ])
  })

  it('reviewSnapshot fails with Result errors on strict budget exceeded and probe errors', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# root rules with enough content')
    writeFile(w.a, 'sub/AGENTS.md', '# sub rules')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const tiny = createContextFeature({ gate, fs: port.port, origin: scope.origin, maxInstructionBytes: 20 })
    const budget = await tiny.reviewSnapshot({ origin: scope.origin, strict: true })
    expect(budget.ok).toBe(false)
    expect(denialCode(budget)).toBe('review-budget-exceeded')

    const failingPort: ContextFsPort = {
      ...port.port,
      async stat(path) {
        if (path === join(w.a, 'sub', 'AGENTS.md')) return fail('eacces', 'probe denied')
        return await port.port.stat(path)
      },
    }
    const feature = createContextFeature({ gate, fs: failingPort, origin: scope.origin })
    const probe = await feature.reviewSnapshot({ origin: scope.origin, targetPaths: [join(w.a, 'sub/file.ts')], strict: true })
    expect(probe.ok).toBe(false)
    expect(denialCode(probe)).toBe('review-probe-failed')
  })
})

describe('ACC-CTX-008 and ACC-CTX-013 Skills discovery, matrix and invocation', () => {
  it('ACC-CTX-008 discovers both skill directories, namespaces additional roots, keeps primary names native and loads bodies only on demand', async () => {
    const w = fixture()
    const first = writeSkill(w.a, 'review', 'A FIRST BODY')
    writeSkill(w.a, 'review', 'A SECOND BODY', { dir: '.agents/skills' })
    writeSkill(w.a, 'agents-only', 'AGENTS DIR BODY', { dir: '.agents/skills' })
    writeSkill(w.b, 'review', 'B BODY')
    const port = createTestPort()
    const scope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a' }),
      rootSpec('b', w.b, { aliasId: 'repo-b' }),
    ])
    const gate = createTestFeatureGate(scope)
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin })

    const catalog = must(await skills.listCatalog({ origin: scope.origin }))
    expect(catalog.provider).toBe('multi-root-workspace')
    expect(catalog.skills.map(entry => entry.name)).toEqual([
      'repo-a:review', 'repo-a:agents-only', 'repo-b:review',
    ])
    expect(catalog.skills.map(entry => entry.description)).toEqual([
      'review description', 'agents-only description', 'review description',
    ])
    expect(catalog.skills.every(entry => entry.modelInvocable)).toBe(true)
    expect(catalog.skills.find(entry => entry.name === 'repo-a:review')?.internalId).toBe(internalSkillId(w.primary, 'a', 'review'))
    expect(catalog.skills.find(entry => entry.name === 'repo-a:review')?.internalId)
      .not.toBe(catalog.skills.find(entry => entry.name === 'repo-b:review')?.internalId)
    expect(port.bodyReads).toEqual([])

    const invocation = must(await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin }))
    expect(invocation.invocation).toBe('/repo-a:review')
    expect(invocation.content).toContain('A FIRST BODY')
    expect(invocation.content).not.toContain('A SECOND BODY')
    expect(invocation.skillPath).toBe(first)
    expect(invocation.rootPath).toBe(w.a)
    expect(port.bodyReads).toContain(first)
    const bInvocation = must(await skills.getInvocation({ name: '/repo-b:review', origin: scope.origin }))
    expect(bInvocation.content).toContain('B BODY')

    port.resetReads()
    expect(denialCode(await skills.getInvocation({ name: '/primary-skill', origin: scope.origin }))).toBe('unknown-skill')
    expect(denialCode(await skills.getInvocation({ name: '/missing:review', origin: scope.origin }))).toBe('unknown-skill')
    expect(port.bodyReads).toEqual([])
    expect(parseSkillInvocation('/primary-skill')).toMatchObject({ kind: 'primary', skillName: 'primary-skill' })
  })

  it('ACC-CTX-008 rejects invalid metadata, symlink escapes, invalid/duplicate aliases locally and retains the native winner on internal ID collision', async () => {
    const w = fixture()
    writeSkill(w.a, 'good', 'GOOD BODY')
    writeFile(w.a, '.dsh/skills/bad/SKILL.md', '---\nname: bad\n---\nBROKEN BODY\n')
    writeSkill(w.outside, 'secret', 'SECRET OUTSIDE BODY')
    let symlinkOk = true
    try {
      symlinkSync(join(w.outside, '.dsh/skills/secret'), join(w.a, '.dsh/skills/escape'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      symlinkOk = false
    }
    writeSkill(w.b, 'dup-one', 'DUP ONE')
    writeSkill(w.outside, 'unused', 'UNUSED')
    // Use a separate root for the duplicate alias partner.
    const dupRoot = join(w.base, 'dup-root')
    mkdirSync(dupRoot, { recursive: true })
    writeSkill(dupRoot, 'dup-two', 'DUP TWO')
    const invalidRoot = join(w.base, 'invalid-alias')
    mkdirSync(invalidRoot, { recursive: true })
    writeSkill(invalidRoot, 'invalid', 'INVALID')
    const otherRoot = join(w.base, 'other-root')
    mkdirSync(otherRoot, { recursive: true })
    writeSkill(otherRoot, 'other', 'OTHER BODY')
    writeFile(w.primary, '.dsh/skills/primary/SKILL.md', '---\nname: primary\ndescription: primary description\n---\nPRIMARY BODY\n')
    const port = createTestPort()
    const scope = makeScope(w, [
      rootSpec('root-a', w.a, { aliasId: 'repo-a' }),
      rootSpec('root-b', w.b, { aliasId: 'dup' }),
      rootSpec('root-dup', dupRoot, { aliasId: 'dup' }),
      rootSpec('root-invalid', invalidRoot, { aliasId: 'Bad Alias' }),
      rootSpec('root-other', otherRoot, { aliasId: 'repo-other' }),
    ])
    const gate = createTestFeatureGate(scope)
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin })
    const catalog = must(await skills.listCatalog({ origin: scope.origin }))
    expect(catalog.skills.map(entry => entry.name)).toContain('repo-a:good')
    expect(catalog.skills.map(entry => entry.name)).toContain('repo-other:other')
    expect(catalog.skills.map(entry => entry.name)).not.toContain('repo-a:bad')
    expect(catalog.skills.map(entry => entry.name)).not.toContain('repo-a:secret')
    expect(catalog.skills.map(entry => entry.name)).not.toContain('dup:dup-one')
    expect(catalog.skills.map(entry => entry.name)).not.toContain('dup:dup-two')
    expect(catalog.skills.map(entry => entry.name)).not.toContain('Bad Alias:invalid')
    expect(catalog.diagnostics).toContainEqual(expect.objectContaining({ code: 'invalid-skill-metadata', path: join(w.a, '.dsh/skills/bad/SKILL.md') }))
    if (symlinkOk) expect(catalog.diagnostics.some(diagnostic => diagnostic.code === 'symlink-escape')).toBe(true)
    expect(catalog.diagnostics.filter(diagnostic => diagnostic.code === 'duplicate-alias-id').length).toBeGreaterThanOrEqual(2)
    expect(catalog.diagnostics).toContainEqual(expect.objectContaining({ code: 'invalid-alias-id', root: invalidRoot }))

    const conflictId = internalSkillId(w.primary, 'root-a', 'good')
    const conflicted = must(await skills.listCatalog({ origin: scope.origin, nativeIds: [conflictId] }))
    expect(conflicted.skills.map(entry => entry.name)).not.toContain('repo-a:good')
    expect(conflicted.skills.map(entry => entry.name)).toContain('repo-other:other')
    expect(conflicted.diagnostics).toContainEqual(expect.objectContaining({
      code: 'native-id-conflict', internalId: conflictId, root: w.a,
    }))
  })

  it('ACC-CTX-013 enforces per-root and global switches independently, keeps read-only roots non-writable and never reads disabled bodies', async () => {
    const w = fixture()
    writeSkill(w.a, 'review', 'A BODY')
    writeSkill(w.b, 'review', 'B BODY')
    writeSkill(w.outside, 'review', 'C BODY')
    writeSkill(w.primary, 'review', 'D BODY')
    writeSkill(w.base, 'review', 'E BODY')
    const rootC = join(w.base, 'c-readonly')
    const rootD = join(w.base, 'd-off')
    mkdirSync(rootC, { recursive: true })
    mkdirSync(rootD, { recursive: true })
    writeSkill(rootC, 'review', 'C BODY')
    writeSkill(rootD, 'review', 'D BODY')
    const port = createTestPort()
    let global = true
    const scope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a' }),
      rootSpec('b', join(w.base, 'b-readonly'), { aliasId: 'repo-b' }),
      // Place a real read-only root for B.
      rootSpec('c', rootC, { aliasId: 'repo-c', access: 'read-only', effective: 'read-only', skillsEnabled: true }),
      rootSpec('d', rootD, { aliasId: 'repo-d', skillsEnabled: false }),
    ])
    // Fix root b to an actual directory with a skill.
    const rootB = join(w.base, 'b-readonly')
    mkdirSync(rootB, { recursive: true })
    writeSkill(rootB, 'review', 'B BODY')
    // Rebuild scope with the existing canonical root paths.
    const actualScope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a' }),
      rootSpec('b', rootB, { aliasId: 'repo-b', access: 'read-only', effective: 'read-only' }),
      rootSpec('c', rootC, { aliasId: 'repo-c', access: 'read-only', effective: 'read-only', skillsEnabled: true }),
      rootSpec('d', rootD, { aliasId: 'repo-d', skillsEnabled: false }),
    ], { origin: scope.origin, key: scope.key })
    const gate = createTestFeatureGate(actualScope)
    const skills = createSkillsFeature({ gate, fs: port.port, origin: actualScope.origin, globalEnabled: () => global })

    const on = must(await skills.listCatalog({ origin: actualScope.origin }))
    expect(on.skills.map(entry => entry.name)).toEqual(['repo-a:review', 'repo-c:review'])
    expect(actualScope.writableRoots).not.toContain(rootC)
    expect(gate.state.scope.writableRoots).not.toContain(rootC)
    port.resetReads()
    const readOnlyInvocation = must(await skills.getInvocation({ name: '/repo-c:review', origin: actualScope.origin }))
    expect(readOnlyInvocation.content).toContain('C BODY')
    expect(gate.state.scope.writableRoots).not.toContain(rootC)
    expect(port.bodyReads).toEqual([expect.stringContaining(join(rootC, '.dsh/skills/review'))])

    global = false
    expect(must(await skills.listCatalog({ origin: actualScope.origin })).skills).toEqual([])
    port.resetReads()
    expect(denialCode(await skills.getInvocation({ name: '/repo-a:review', origin: actualScope.origin }))).toBe('unknown-skill')
    expect(port.bodyReads).toEqual([])

    global = true
    const disabledScope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a', skillsEnabled: false }),
      rootSpec('b', rootB, { aliasId: 'repo-b', access: 'read-only', effective: 'read-only' }),
      rootSpec('c', rootC, { aliasId: 'repo-c', access: 'read-only', effective: 'read-only', skillsEnabled: true }),
      rootSpec('d', rootD, { aliasId: 'repo-d', skillsEnabled: false }),
    ], { origin: actualScope.origin, key: actualScope.key })
    gate.setScope(disabledScope)
    expect(must(await skills.listCatalog({ origin: actualScope.origin })).skills.map(entry => entry.name)).toEqual(['repo-c:review'])
    port.resetReads()
    expect(denialCode(await skills.getInvocation({ name: '/repo-a:review', origin: actualScope.origin }))).toBe('unknown-skill')
    expect(port.bodyReads).toEqual([])
  })

  it('ACC-CTX-013 invalidates discovery on file stamp, metadata, alias and global changes while bodies affect only later invocations', async () => {
    const w = fixture()
    const path = writeSkill(w.a, 'review', 'OLD BODY')
    const port = createTestPort()
    let global = true
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin, globalEnabled: () => global })
    const first = must(await skills.listCatalog({ origin: scope.origin }))
    expect(first.skills[0]!.description).toBe('review description')

    writeSkill(w.a, 'review', 'NEW BODY')
    const afterBody = must(await skills.listCatalog({ origin: scope.origin }))
    expect(afterBody.skills[0]!.name).toBe('repo-a:review')
    expect(afterBody.skills[0]!.description).toBe('review description')
    expect(must(await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin })).content).toContain('NEW BODY')

    writeSkill(w.a, 'review', 'NEW BODY', { description: 'revised description' })
    const afterMetadata = must(await skills.listCatalog({ origin: scope.origin }))
    expect(afterMetadata.skills[0]!.description).toBe('revised description')
    expect(path).toContain('review')

    const renamedScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'renamed' })], { origin: scope.origin, key: scope.key })
    gate.setScope(renamedScope)
    expect(must(await skills.listCatalog({ origin: scope.origin })).skills.map(entry => entry.name)).toEqual(['renamed:review'])
    expect(denialCode(await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin }))).toBe('unknown-skill')
    expect(must(await skills.getInvocation({ name: '/renamed:review', origin: scope.origin })).content).toContain('NEW BODY')
    global = false
    expect(must(await skills.listCatalog({ origin: scope.origin })).skills).toEqual([])
  })

  it('ACC-CTX-013 rechecks current scope and root incarnation before delivering a body and drops stale or cancelled invocations', async () => {
    const w = fixture()
    const skillPath = writeSkill(w.a, 'review', 'SECRET BODY')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(scope)
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin })
    expect(must(await skills.listCatalog({ origin: scope.origin })).skills).toHaveLength(1)
    expect(port.bodyReads).toEqual([])

    // Disabled root refuses before body read.
    const disabledScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', skillsEnabled: false })], {
      origin: scope.origin, key: scope.key, incarnation: 'inc-disabled',
    })
    gate.setScope(disabledScope)
    port.resetReads()
    expect(denialCode(await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin }))).toBe('unknown-skill')
    expect(port.bodyReads).toEqual([])

    // Cancellation refuses without reading.
    gate.setScope(scope)
    const controller = new AbortController()
    controller.abort()
    port.resetReads()
    expect(denialCode(await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin, signal: controller.signal }))).toBe('cancelled')
    expect(port.bodyReads).toEqual([])

    // Scope changes after the first admission: body load completes but delivery is dropped.
    const changedScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-2' })], {
      origin: scope.origin, key: scope.key, incarnation: 'inc-2',
    })
    let skillAdmissions = 0
    gate.state.onAdmit = () => {
      skillAdmissions += 1
      if (skillAdmissions === 1) gate.state.scope = changedScope
    }
    const stale = await skills.getInvocation({ name: '/repo-a:review', origin: scope.origin })
    expect(stale.ok).toBe(false)
    expect(denialCode(stale)).toBe('unknown-skill')
    expect(JSON.stringify(stale)).not.toContain('SECRET BODY')
    expect(skillPath).toContain('review')
    gate.state.onAdmit = undefined
    gate.setScope(scope)
  })

  it('ACC-CTX-013 rejects a skill body when the global switch turns off during delivery and recovers when reopened', async () => {
    const w = fixture()
    writeSkill(w.a, 'review', 'REVIEW BODY')
    const port = createTestPort()
    let global = true
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1' })])
    const baseGate = createTestFeatureGate(scope)
    let flipAfterDeliver = true
    const gate = {
      probe: baseGate.probe,
      async run(request: Parameters<typeof baseGate.run>[0], budget: Parameters<typeof baseGate.run>[1], body: Parameters<typeof baseGate.run>[2]) {
        const result = await baseGate.run(request, budget, body)
        if (flipAfterDeliver && request.operation === 'skills.getInvocation.deliver') {
          flipAfterDeliver = false
          global = false
        }
        return result
      },
    }
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope.origin, globalEnabled: () => global })
    const closed = await skills.getInvocation({ origin: scope.origin, name: '/repo-a:review' })
    expect(closed.ok).toBe(false)
    expect(denialCode(closed)).toBe('unknown-skill')
    expect(JSON.stringify(closed)).not.toContain('REVIEW BODY')

    global = true
    const reopened = must(await skills.getInvocation({ origin: scope.origin, name: '/repo-a:review' }))
    expect(reopened.content).toContain('REVIEW BODY')
  })

  it('ACC-CTX-013 withholds Skills discovery and body delivery when authority is lost mid-read', async () => {
    const w = fixture()
    writeSkill(w.a, 'review', 'SECRET BODY')
    const basePort = createTestPort()
    let afterHead: (() => void) | undefined
    let afterText: (() => void) | undefined
    const fs: ContextFsPort = {
      ...basePort.port,
      async readHead(path, maxBytes) {
        const result = await basePort.port.readHead!(path, maxBytes)
        afterHead?.()
        return result
      },
      async readText(path, options) {
        const result = await basePort.port.readText(path, options)
        afterText?.()
        return result
      },
    }
    const available = makeScope(w, [rootSpec('a', w.a, {
      aliasId: 'repo-a', incarnation: 'inc-1', skillsEnabled: true,
    })])
    const unavailable = makeScope(w, [rootSpec('a', w.a, {
      aliasId: 'repo-a', incarnation: 'inc-1', skillsEnabled: true,
    })], { origin: available.origin, key: available.key, authority: 'unavailable' })
    const gate = createTestFeatureGate(unavailable)
    const skills = createSkillsFeature({ gate, fs, origin: available.origin })

    expect(must(await skills.listCatalog({ origin: available.origin })).skills).toEqual([])
    gate.setScope(available)
    afterHead = () => { gate.setScope(unavailable) }
    const staleCatalog = must(await skills.listCatalog({ origin: available.origin }))
    expect(staleCatalog.skills).toEqual([])
    expect(staleCatalog.diagnostics).toEqual([])

    afterHead = undefined
    gate.setScope(available)
    expect(must(await skills.listCatalog({ origin: available.origin })).skills).toHaveLength(1)
    afterText = () => { gate.setScope(unavailable) }
    const staleInvocation = await skills.getInvocation({ name: '/repo-a:review', origin: available.origin })
    expect(staleInvocation.ok).toBe(false)
    expect(denialCode(staleInvocation)).toBe('unknown-skill')
    expect(JSON.stringify(staleInvocation)).not.toContain('SECRET BODY')

    afterText = undefined
    gate.setScope(available)
    expect(must(await skills.getInvocation({ name: '/repo-a:review', origin: available.origin })).content)
      .toContain('SECRET BODY')
  })

  it('ACC-CTX-013 withholds the catalog when the global switch turns off between discovery and delivery', async () => {
    const w = fixture()
    writeSkill(w.a, 'review', 'REVIEW BODY', { description: 'STALE DESCRIPTION' })
    writeFile(w.a, '.dsh/skills/bad/SKILL.md', '---\nname: bad\n---\nBAD BODY')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, {
      aliasId: 'repo-a', incarnation: 'inc-1', skillsEnabled: true,
    })])
    const baseGate = createTestFeatureGate(scope)
    let global = true
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let pauseOperation: string | undefined = 'skills.listCatalog'
    const gate = {
      probe: baseGate.probe,
      async run(request, budget, body) {
        const result = await baseGate.run(request, budget, body)
        if (pauseOperation === request.operation) {
          pauseOperation = undefined
          entered.resolve()
          await release.promise
        }
        return result
      },
    }
    const skills = createSkillsFeature({
      gate, fs: port.port, origin: scope.origin, globalEnabled: () => global,
    })
    const pending = skills.listCatalog({ origin: scope.origin })
    await entered.promise
    global = false
    release.resolve()
    const disabled = must(await pending)
    expect(disabled).toMatchObject({
      enabled: false, globalEnabled: false, skills: [], diagnostics: [],
    })
    expect(JSON.stringify(disabled)).not.toMatch(/review|STALE DESCRIPTION|invalid-skill-metadata/u)

    global = true
    const enabled = must(await skills.listCatalog({ origin: scope.origin }))
    expect(enabled.globalEnabled).toBe(true)
    expect(enabled.skills.map(entry => entry.name)).toEqual(['repo-a:review'])
  })
})

describe('ACC-CTX-009 and ACC-CTX-014 LSP workspace routing', () => {
  it('ACC-CTX-009 routes additional-root files to their own workspace roots, keeps primary cwd semantics and never mixes same-named files', async () => {
    const w = fixture()
    writeFile(w.primary, 'same.ts', 'export const primary = 1\n')
    writeFile(w.a, 'same.ts', 'export const a = 2\n')
    writeFile(w.b, 'same.ts', 'export const b = 3\n')
    const port = createTestPort()
    const scope = makeScope(w, [
      rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-a' }),
      rootSpec('b', w.b, { aliasId: 'repo-b', incarnation: 'inc-b' }),
    ])
    const gate = createTestFeatureGate(scope)
    const calls: LspRoutedRequest[] = []
    const router = createLspRouter({
      gate,
      fs: port.port,
      config: { servers: { fixture: {} } },
      origin: scope.origin,
      query: async (request) => {
        calls.push(request)
        return ok({ workspaceRoot: request.workspaceRoot, filePath: request.filePath })
      },
    })

    const primaryRoute = must(await router.route({ filePath: 'same.ts', cwd: w.primary, origin: scope.origin }))
    expect(primaryRoute).toMatchObject({
      kind: 'primary', primaryRoot: w.primary, workspaceRoot: w.primary,
      absolutePath: join(w.primary, 'same.ts'), relativePath: 'same.ts',
    })
    const aRoute = must(await router.route({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))
    expect(aRoute).toMatchObject({
      kind: 'additional', primaryRoot: w.primary, workspaceRoot: w.a,
      rootId: 'a', rootIncarnation: 'inc-a', absolutePath: join(w.a, 'same.ts'), relativePath: 'same.ts',
    })
    const bRoute = must(await router.query({ filePath: '../b/same.ts', cwd: w.primary, origin: scope.origin, operation: 'hover' }))
    expect(bRoute.route.workspaceRoot).toBe(w.b)
    expect(bRoute.request.workspaceRoot).toBe(w.b)
    expect(bRoute.request.filePath).toBe(join(w.b, 'same.ts'))
    expect(bRoute.request.relativePath).toBe('same.ts')
    expect(bRoute.request.primaryRoot).toBe(w.primary)
    expect(bRoute.request.operation).toBe('hover')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ workspaceRoot: w.b, filePath: join(w.b, 'same.ts'), relativePath: 'same.ts' })
    expect(new Set([w.primary, w.a, w.b].map(root => root)).size).toBe(3)
    expect(router.bindings().map(binding => binding.workspaceRoot).sort()).toEqual([w.a, w.b, w.primary].sort())
  })

  it('ACC-CTX-009 returns distinct fixed codes for missing config, absent provider, unprovable and ambiguous roots without invoking query', async () => {
    const w = fixture()
    writeFile(w.a, 'same.ts', 'export const a = 2\n')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a' })])
    const gate = createTestFeatureGate(scope)
    const calls: LspRoutedRequest[] = []
    const query = async (request: LspRoutedRequest): Promise<Result<unknown>> => {
      calls.push(request)
      return ok({ ok: true })
    }
    const missingConfig = createLspRouter({ gate, fs: port.port, config: false, query, origin: scope.origin })
    expect(denialCode(await missingConfig.route({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.configMissing)
    expect(denialCode(await missingConfig.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.configMissing)
    expect(calls).toEqual([])

    const missingProvider = createLspRouter({ gate, fs: port.port, config: { servers: { fixture: {} } }, origin: scope.origin })
    expect(missingProvider).toBeDefined()
    expect(denialCode(await missingProvider.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.providerAbsent)

    const router = createLspRouter({
      gate, fs: port.port, config: { servers: { fixture: {} } }, query, origin: scope.origin,
    })
    const outsideFile = join(w.outside, 'outside.ts')
    expect(denialCode(await router.route({ filePath: outsideFile, origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(denialCode(await router.query({ filePath: outsideFile, origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(calls).toEqual([])

    const opaque = createLspRouter({
      gate,
      canonicalizePath: async () => fail('not-found', 'cannot prove'),
      config: { servers: { fixture: {} } },
      query,
      origin: scope.origin,
    })
    expect(denialCode(await opaque.route({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(denialCode(await opaque.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(calls).toEqual([])

    const ambiguousScope = makeScope(w, [
      rootSpec('a1', w.a, { aliasId: 'one' }),
      rootSpec('a2', w.a, { aliasId: 'two' }),
    ])
    const ambiguousGate = createTestFeatureGate(ambiguousScope)
    const ambiguous = createLspRouter({
      gate: ambiguousGate, fs: port.port, config: { servers: { fixture: {} } }, query, origin: ambiguousScope.origin,
    })
    expect(denialCode(await ambiguous.route({ filePath: join(w.a, 'same.ts'), origin: ambiguousScope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(denialCode(await ambiguous.query({ filePath: join(w.a, 'same.ts'), origin: ambiguousScope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(calls).toEqual([])
  })

  it('ACC-CTX-009 clears bindings and refuses future queries after root removal or redirection, and drops stale late results on revalidation or disposal', async () => {
    const w = fixture()
    writeFile(w.a, 'same.ts', 'export const a = 2\n')
    const port = createTestPort()
    const scope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1' })])
    const gate = createTestFeatureGate(scope)
    const calls: LspRoutedRequest[] = []
    let resolvePending: (() => void) | undefined
    let pendingMode: 'immediate' | 'deferred' = 'immediate'
    let onDispatch: (() => void) | undefined
    const router = createLspRouter({
      gate,
      fs: port.port,
      config: { servers: { fixture: {} } },
      origin: scope.origin,
      query: async (request) => {
        calls.push(request)
        onDispatch?.()
        if (pendingMode === 'deferred') {
          await new Promise<void>(resolve => { resolvePending = resolve })
        }
        return ok({ workspaceRoot: request.workspaceRoot })
      },
    })
    must(await router.route({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))
    expect(router.bindings()).toHaveLength(1)

    const removedScope = makeScope(w, [], { origin: scope.origin, key: scope.key, incarnation: 'inc-removed' })
    gate.setScope(removedScope)
    expect(denialCode(await router.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(calls).toEqual([])
    expect(router.bindings()).toEqual([])

    gate.setScope(scope)
    const redirected = createLspRouter({
      gate,
      canonicalizePath: async (path) => path === w.a
        ? ok(join(w.base, 'redirect-target'))
        : port.port.canonicalize(path),
      config: { servers: { fixture: {} } },
      query: async (request) => { calls.push(request); return ok({}) },
      origin: scope.origin,
    })
    expect(denialCode(await redirected.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))).toBe(LSP_ROUTE_ERROR_CODES.workspaceUnproven)
    expect(calls).toEqual([])

    // Scope changes after the query starts: the late result is dropped.
    const changedScope = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-2' })], {
      origin: scope.origin, key: scope.key, incarnation: 'inc-2',
    })
    let lspAdmissions = 0
    gate.state.onAdmit = () => {
      lspAdmissions += 1
      if (lspAdmissions === 1) gate.state.scope = changedScope
    }
    const beforeDispatch = await router.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin })
    expect(denialCode(beforeDispatch)).toBe(LSP_ROUTE_ERROR_CODES.stale)
    expect(calls).toHaveLength(0)
    gate.state.onAdmit = undefined
    gate.setScope(scope)
    onDispatch = () => gate.setScope(changedScope)
    const stale = await router.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin })
    expect(stale.ok).toBe(false)
    expect(denialCode(stale)).toBe(LSP_ROUTE_ERROR_CODES.stale)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.workspaceRoot).toBe(w.a)
    onDispatch = undefined
    gate.setScope(scope)

    // Dispose aborts pending queries and clears bindings.
    pendingMode = 'deferred'
    must(await router.route({ filePath: join(w.a, 'same.ts'), origin: scope.origin }))
    const pendingQuery = router.query({ filePath: join(w.a, 'same.ts'), origin: scope.origin })
    await new Promise(resolve => setTimeout(resolve, 0))
    router.dispose()
    resolvePending?.()
    const disposed = await pendingQuery
    expect(disposed.ok).toBe(false)
    expect(denialCode(disposed)).toBe('cancelled')
    expect(router.bindings()).toEqual([])
  })
})

describe('ACC-CTX-015 VOR-16 incarnation dispatch', () => {
  it('ACC-CTX-015 dispatches instructions, Skills and LSP by current scope/root incarnation without reusing old frames or remote auth fields', async () => {
    const w = fixture()
    writeFile(w.a, 'AGENTS.md', '# root instructions')
    writeFile(w.a, 'same.ts', 'export const a = 1\n')
    writeSkill(w.a, 'review', 'INC BODY')
    const port = createTestPort()
    const scope1 = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-1' })], {
      incarnation: 'scope-inc-1', revision: '1',
    })
    const gate = createTestFeatureGate(scope1)
    const feature = createContextFeature({ gate, fs: port.port, origin: scope1.origin })
    const skills = createSkillsFeature({ gate, fs: port.port, origin: scope1.origin })
    const calls: LspRoutedRequest[] = []
    const router = createLspRouter({
      gate,
      fs: port.port,
      config: { servers: { fixture: {} } },
      origin: scope1.origin,
      query: async (request) => { calls.push(request); return ok({ routed: true }) },
    })

    const firstInstructions = must(await feature.prepareStep({ origin: scope1.origin }))
    expect(firstInstructions.scopeIncarnation).toBe('scope-inc-1')
    expect(firstInstructions.messages.filter(message => message.kind === 'instruction')).toHaveLength(1)
    const firstCatalog = must(await skills.listCatalog({ origin: scope1.origin }))
    expect(firstCatalog.scopeIncarnation).toBe('scope-inc-1')
    expect(firstCatalog.skills[0]!.rootIncarnation).toBe('inc-1')
    const firstRoute = must(await router.route({ filePath: join(w.a, 'same.ts'), origin: scope1.origin }))
    expect(firstRoute.rootIncarnation).toBe('inc-1')
    expect(firstRoute.scopeIncarnation).toBe('scope-inc-1')

    const scope2 = makeScope(w, [rootSpec('a', w.a, { aliasId: 'repo-a', incarnation: 'inc-2' })], {
      origin: scope1.origin, key: scope1.key, incarnation: 'scope-inc-2', revision: '2',
    })
    gate.setScope(scope2)
    const secondInstructions = must(await feature.prepareStep({ origin: scope2.origin }))
    expect(secondInstructions.scopeIncarnation).toBe('scope-inc-2')
    expect(secondInstructions.messages.filter(message => message.kind === 'instruction').map(message => message.source.path)).toEqual([join(w.a, 'AGENTS.md')])
    const secondCatalog = must(await skills.listCatalog({ origin: scope2.origin }))
    expect(secondCatalog.scopeIncarnation).toBe('scope-inc-2')
    expect(secondCatalog.skills[0]!.rootIncarnation).toBe('inc-2')
    const secondRoute = must(await router.route({ filePath: join(w.a, 'same.ts'), origin: scope2.origin }))
    expect(secondRoute.rootIncarnation).toBe('inc-2')
    expect(secondRoute.scopeIncarnation).toBe('scope-inc-2')

    const remoteFields = await router.query({
      filePath: join(w.a, 'same.ts'),
      origin: scope2.origin,
      operation: 'hover',
      remoteContext: { host: 'remote' },
      remoteAuthorization: 'secret-token',
      ssh: { target: 'remote' },
      environment: { kind: 'ssh' },
      authorization: 'remote-auth',
    })
    expect(remoteFields.ok).toBe(true)
    const latest = calls[calls.length - 1]!
    expect(latest).toMatchObject({ workspaceRoot: w.a, relativePath: 'same.ts', operation: 'hover' })
    for (const forbidden of ['remoteContext', 'remoteAuthorization', 'ssh', 'environment', 'authorization']) {
      expect(Object.prototype.hasOwnProperty.call(latest, forbidden)).toBe(false)
    }
  })
})
