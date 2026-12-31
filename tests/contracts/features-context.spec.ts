/**
 * Contract assertions for S6-5B Agent Context: topology snapshot text and
 * safety branches, instruction message shape, and Skills/LSP naming values.
 */

import { describe, expect, it } from 'vitest'
import {
  buildTopologyContribution,
  CONTEXT_PLUGIN_SOURCE,
  createContextFeature,
  createInstructionMessage,
  DEFAULT_INSTRUCTION_MAX_BYTES,
  DEFAULT_INSTRUCTION_SOURCE_BYTES,
  ESCALATION_OVERRIDE_NOTE,
  internalSkillId,
  LSP_ROUTE_ERROR_CODES,
  parseSkillInvocation,
  REGISTRY_UNAVAILABLE_NOTE,
  renderTopologyContext,
  SKILLS_PROVIDER,
  skillInvocationName,
  type ContextFsPort,
} from '../../packages/features/src/context.ts'
import { createTestFeatureGate, denied, denialCode, featureOrigin, featureScope, must } from '../support/feature-fixtures.ts'

const PRIMARY = '/workspace/primary'
const ROOT_A = '/repos/a'
const ROOT_B = '/repos/b'

const unusedFs: ContextFsPort = {
  async canonicalize() { return { ok: false, error: { code: 'unexpected', message: 'filesystem must not be used' } } },
  async stat() { return { ok: false, error: { code: 'unexpected', message: 'filesystem must not be used' } } },
  async readDir() { return { ok: false, error: { code: 'unexpected', message: 'filesystem must not be used' } } },
  async readText() { return { ok: false, error: { code: 'unexpected', message: 'filesystem must not be used' } } },
}

describe('ACC-CTX-001 topology snapshot and effective authorization statement', () => {
  it('ACC-CTX-001 groups inherit and read-only roots in scope order and states origin, worktree, grant timing and tool caps', () => {
    const scope = featureScope({
      primaryRoot: PRIMARY,
      sessionMode: 'workspace-write',
      platform: 'linux',
      roots: [
        { id: 'a', path: ROOT_A, access: 'inherit', effective: 'read-write' },
        { id: 'b', path: ROOT_B, access: 'read-only', effective: 'read-only' },
      ],
      toolAccess: { bash: 'read-only', run_code: 'read-only' },
    })
    const text = renderTopologyContext({ scope })
    expect(text).toContain(`["${ROOT_A}"] are writable additional roots`)
    expect(text).toContain(`["${ROOT_B}"] are read-only additional roots (writes are refused)`)
    expect(text.indexOf(ROOT_A)).toBeLessThan(text.indexOf(ROOT_B))
    expect(text).toContain(`The session origin remains the primary root ("${PRIMARY}")`)
    expect(text).toContain('changing the working directory does not change these grants')
    expect(text).toContain('switching worktrees does not change them either')
    expect(text).toContain('Grant changes apply to later operations and newly started processes, not to processes already running.')
    expect(text).toContain('The tools ["bash","run_code"] cannot write additional roots even where they are writable.')
    expect(text).toContain(ESCALATION_OVERRIDE_NOTE)
    expect(text).not.toMatch(/S-1-|root-rec/u)
  })

  it('ACC-CTX-001 Windows workspace-write states ACL partial enforcement and reads unconfined by it', () => {
    const scope = featureScope({
      primaryRoot: PRIMARY,
      sessionMode: 'workspace-write',
      platform: 'win32',
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    })
    const text = renderTopologyContext({ scope })
    expect(text).toContain('upstream Windows ACL restricted-token sandbox')
    expect(text).toContain('enforcement is reported as partial')
    expect(text).toContain('reads are not confined by it')
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'read-only', platform: 'win32',
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    }) })).not.toContain('restricted-token')
  })

  it('ACC-CTX-001 danger-full-access states explicit read-only refusal, protected home and one-shot limits', () => {
    const home = '/user/.dsh'
    const scope = featureScope({
      primaryRoot: PRIMARY,
      sessionMode: 'danger-full-access',
      platform: 'linux',
      protectedHome: home,
      roots: [
        { id: 'a', path: ROOT_A, access: 'read-write', effective: 'full-access' },
        { id: 'b', path: ROOT_B, access: 'read-only', effective: 'read-only' },
      ],
    })
    const text = renderTopologyContext({ scope })
    expect(text).toContain('danger-full-access mode has no sandbox isolation')
    expect(text).toContain(`explicit read-only additional roots ["${ROOT_B}"] are still refused`)
    expect(text).toContain(`Writes under the DSH home directory at ${JSON.stringify(home)} are refused.`)
    expect(text).toContain('lifts the read-only-root and per-tool refusals for that call only')
    expect(text).toContain('never lifts the protected-home boundary or a lost registry authority')
    expect(text).toContain('Grant changes apply to later operations and newly started processes')
    // protected home is Full-access-only
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'workspace-write', platform: 'linux', protectedHome: home,
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    }) })).not.toContain('DSH home')
  })

  it('ACC-CTX-001 invalid toolAccess refuses all additional-root writes in every mode, preserving empty roots', () => {
    for (const sessionMode of ['workspace-write', 'read-only', 'danger-full-access'] as const) {
      expect(renderTopologyContext({ scope: featureScope({
        primaryRoot: PRIMARY, sessionMode, platform: 'linux', toolAccessInvalid: true,
        roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
      }) })).toContain(sessionMode === 'workspace-write'
        ? 'all additional-root writes are refused because toolAccess is invalid'
        : sessionMode === 'read-only'
          ? 'nothing is writable in read-only mode'
          : 'are still refused because toolAccess is invalid')
      expect(renderTopologyContext({ scope: featureScope({
        primaryRoot: PRIMARY, sessionMode, platform: 'linux', toolAccessInvalid: true,
      }) })).toBe('')
    }
  })

  it('ACC-CTX-001 structured contribution is deterministic and carries a replayable snapshot identity/hash', () => {
    const scope = featureScope({
      primaryRoot: PRIMARY,
      sessionMode: 'workspace-write',
      platform: 'darwin',
      roots: [{ id: 'a', path: ROOT_A, access: 'inherit', effective: 'read-write' }],
    })
    const first = buildTopologyContribution({ scope })
    const second = buildTopologyContribution({ scope })
    expect(first.text).toBe(second.text)
    expect(first.hash).toBe(second.hash)
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/u)
    expect(first.snapshot.roots).toEqual([{ id: 'a', path: ROOT_A, access: 'inherit', effective: 'read-write', group: 'writable' }])
    expect(first.snapshot.sessionOrigin).toBe(PRIMARY)
    expect(first.snapshot.writableRoots).toEqual([ROOT_A])
    expect(first.messages).toEqual([])
    expect(first.empty).toBe(false)
  })
})

describe('ACC-CTX-002 zero roots and explicit safety notes', () => {
  it('ACC-CTX-002 healthy zero roots with no deny boundary produce an empty contribution on every mode and platform', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      for (const sessionMode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
        const contribution = buildTopologyContribution({ scope: featureScope({ primaryRoot: PRIMARY, platform, sessionMode }) })
        expect(contribution.text).toBe('')
        expect(contribution.empty).toBe(true)
        expect(contribution.messages).toEqual([])
        expect(contribution.snapshot.roots).toEqual([])
      }
    }
  })

  it('ACC-CTX-002 unavailable authority emits the primary-only note in writable modes and stays silent in read-only', () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(renderTopologyContext({ scope: featureScope({
        primaryRoot: PRIMARY, platform, sessionMode: 'workspace-write', authority: 'unavailable',
      }) })).toBe(REGISTRY_UNAVAILABLE_NOTE)
      expect(renderTopologyContext({ scope: featureScope({
        primaryRoot: PRIMARY, platform, sessionMode: 'danger-full-access', authority: 'unavailable',
      }) })).toBe(REGISTRY_UNAVAILABLE_NOTE)
      expect(renderTopologyContext({ scope: featureScope({
        primaryRoot: PRIMARY, platform, sessionMode: 'read-only', authority: 'unavailable',
      }) })).toBe('')
    }
    // Old members never advertise grants while the authority is unavailable.
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'workspace-write', authority: 'unavailable',
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    }) })).toBe(REGISTRY_UNAVAILABLE_NOTE)
    expect(buildTopologyContribution({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'workspace-write', authority: 'unavailable',
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    }) }).snapshot.roots).toEqual([])
  })

  it('ACC-CTX-002 protectedHome emits the home refusal only under danger-full-access', () => {
    const home = '/user/.dsh'
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'danger-full-access', protectedHome: home,
    }) })).toBe(`Writes under the DSH home directory at ${JSON.stringify(home)} are refused.`)
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'workspace-write', protectedHome: home,
    }) })).toBe('')
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'read-only', protectedHome: home,
    }) })).toBe('')
    expect(renderTopologyContext({ scope: featureScope({
      primaryRoot: PRIMARY, sessionMode: 'danger-full-access', authority: 'unavailable', protectedHome: home,
    }) })).toBe(`${REGISTRY_UNAVAILABLE_NOTE} Writes under the DSH home directory at ${JSON.stringify(home)} are refused.`)
  })

  it('reviewSnapshot rejects delivery when the admitted scope changes after the root scans', async () => {
    const scope = featureScope({ primaryRoot: PRIMARY, sessionMode: 'workspace-write' })
    const changedScope = featureScope({
      origin: scope.origin,
      primaryRoot: PRIMARY,
      sessionMode: 'workspace-write',
      incarnation: 'incarnation-2',
    })
    const gate = createTestFeatureGate(scope)
    gate.state.onAdmit = (_request, call) => {
      if (call === 1) gate.setScope(changedScope)
    }
    const feature = createContextFeature({ gate, fs: unusedFs, origin: scope.origin })
    const result = await feature.reviewSnapshot({ origin: scope.origin })
    expect(result.ok).toBe(false)
    expect(denialCode(result)).toBe('context-stale')
    expect(gate.state.admissions.map(entry => entry.operation)).toEqual([
      'context.reviewSnapshot',
      'context.reviewSnapshot.deliver',
    ])
  })

  it('ACC-CTX-002 ContextFeature.systemPromptContext admits through the gate and reflects live scope without cached grants', async () => {
    const scope = featureScope({
      primaryRoot: PRIMARY,
      sessionMode: 'workspace-write',
      roots: [{ id: 'a', path: ROOT_A, access: 'read-write', effective: 'read-write' }],
    })
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: unusedFs, origin: scope.origin })
    const first = must(await feature.systemPromptContext())
    expect(first.text).toContain(ROOT_A)
    expect(gate.state.admissions.map(entry => entry.operation)).toContain('context.systemPrompt.context')
    const nextScope = featureScope({ primaryRoot: PRIMARY, sessionMode: 'workspace-write', roots: [] })
    gate.setScope(nextScope)
    const second = must(await feature.systemPromptContext({ origin: scope.origin }))
    expect(second.empty).toBe(true)
    expect(feature.publishedSystemPromptContext(scope.session)?.text).toBe('')
    gate.state.revoke = true
    expect(denialCode(await feature.systemPromptContext({ origin: scope.origin }))).toBe('admission-denied')
  })
})

describe('instruction message and Skills/LSP naming constants', () => {
  it('ACC-CTX-003 createInstructionMessage builds a user instructions message with absolute source path and plugin attribution', () => {
    const message = createInstructionMessage({
      text: '# rules',
      path: '/repos/a/AGENTS.md',
      root: '/repos/a',
      kind: 'instruction',
    })
    expect(message.role).toBe('user')
    expect(message.form).toBe('instructions')
    expect(message.plugin).toBe(CONTEXT_PLUGIN_SOURCE)
    expect(message.source).toEqual({ path: '/repos/a/AGENTS.md' })
    expect(message.content).toBe('# rules')
    expect(message.kind).toBe('instruction')
    expect(createInstructionMessage('plain', '/repos/a/CLAUDE.md').source.path).toBe('/repos/a/CLAUDE.md')
  })

  it('ACC-CTX-005 default byte constants follow the contract values', () => {
    expect(DEFAULT_INSTRUCTION_MAX_BYTES).toBe(65536)
    expect(DEFAULT_INSTRUCTION_SOURCE_BYTES).toBe(32768)
    expect(SKILLS_PROVIDER).toBe('multi-root-workspace')
  })

  it('ACC-CTX-008 parseSkillInvocation separates primary native names from additional-root namespaces', () => {
    expect(parseSkillInvocation('/repo-a:review')).toMatchObject({
      kind: 'additional', aliasId: 'repo-a', skillName: 'review', name: 'repo-a:review', native: false,
    })
    expect(parseSkillInvocation('repo-a:review')).toMatchObject({ kind: 'additional', aliasId: 'repo-a', skillName: 'review' })
    expect(parseSkillInvocation('/review')).toMatchObject({ kind: 'primary', skillName: 'review', native: true })
    expect(parseSkillInvocation('review')).toMatchObject({ kind: 'primary', skillName: 'review' })
    expect(parseSkillInvocation('/Bad Alias:review')).toBeUndefined()
    expect(parseSkillInvocation('/a:b:c')).toBeUndefined()
    expect(parseSkillInvocation('')).toBeUndefined()
    expect(skillInvocationName('repo-a', 'review')).toBe('/repo-a:review')
  })

  it('ACC-CTX-008 internalSkillId is deterministic by primary and root id and bounded without raw separators', () => {
    const first = internalSkillId('/workspace/primary', 'root-1', 'review')
    const second = internalSkillId('/workspace/primary', 'root-1', 'review')
    const otherRoot = internalSkillId('/workspace/primary', 'root-2', 'review')
    expect(first).toBe(second)
    expect(first).not.toBe(otherRoot)
    expect(first).toMatch(/^mr-[0-9a-f]{64}-review$/u)
    expect(first).not.toContain('/')
  })

  it('ACC-CTX-009 LSP route error codes are fixed and distinct', () => {
    expect(LSP_ROUTE_ERROR_CODES.workspaceUnproven).toBe('lsp-workspace-unproven')
    expect(LSP_ROUTE_ERROR_CODES.configMissing).toBe('lsp-config-missing')
    expect(LSP_ROUTE_ERROR_CODES.providerAbsent).toBe('lsp-provider-absent')
    expect(new Set([
      LSP_ROUTE_ERROR_CODES.workspaceUnproven,
      LSP_ROUTE_ERROR_CODES.configMissing,
      LSP_ROUTE_ERROR_CODES.providerAbsent,
    ]).size).toBe(3)
  })

  it('ACC-CTX-011 feature origin fixture keeps session identity stable across topology reads', () => {
    const origin = featureOrigin({ session: 'sess-ctx' })
    expect(origin.session).toBe('sess-ctx')
  })
})

describe('instruction delivery ledger lifetime', () => {
  it.each([false, true])('revokes the old grant before any same-path replacement (file retained: %s)', async retained => {
    let present = true
    const file = ROOT_A + '/AGENTS.md'
    const scope = (incarnation: string) => featureScope({ primaryRoot: PRIMARY, incarnation,
      roots: [{ id: 'a', path: ROOT_A, incarnation, access: 'read-only', effective: 'read-only' }] })
    const gate = createTestFeatureGate(scope('first'))
    const feature = createContextFeature({ gate, origin: gate.state.scope.origin, fs: {
      ...unusedFs,
      async canonicalize(path) {
        return path === ROOT_A || path === PRIMARY || (present && path === file)
          ? { ok: true, value: path } : denied('not-found')
      },
      async stat(path) {
        if (path === ROOT_A || path === PRIMARY) return { ok: true, value: { kind: 'directory' } }
        return present && path === file ? { ok: true, value: { kind: 'file', size: 4 } } : denied('not-found')
      },
      async readText() { return { ok: true, value: 'rule' } },
    } })
    expect(must(await feature.prepareStep()).deliveries).toHaveLength(1)
    present = retained
    gate.setScope(scope('next'))
    const switched = must(await feature.prepareStep())
    expect(switched.revocations).toMatchObject([{ rootIncarnation: 'first' }])
    expect(switched.messages.map(row => row.kind)).toEqual(retained ? ['revocation', 'instruction'] : ['revocation'])
    expect(switched.messages[0]?.content).not.toContain('no longer writable')
    expect(must(await feature.prepareStep()).messages).toHaveLength(0)
  })

  it('does not publish a prepared result after the live ledger was reset', async () => {
    const scope = featureScope({ primaryRoot: PRIMARY, roots: [] })
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: unusedFs, origin: scope.origin })
    gate.state.onAdmit = request => {
      if (request.operation === 'context.instructions.deliver') feature.resumeSession(scope.origin.session)
    }
    expect(denialCode(await feature.prepareStep())).toBe('context-stale')
  })

  it('commits at most one of two preparations made against the same ledger sequence', async () => {
    const scope = featureScope({ primaryRoot: PRIMARY, roots: [] })
    const gate = createTestFeatureGate(scope)
    const feature = createContextFeature({ gate, fs: unusedFs, origin: scope.origin })
    const results = await Promise.all([feature.prepareStep(), feature.prepareStep()])
    expect(results.filter(row => row.ok)).toHaveLength(1)
    expect(results.filter(row => !row.ok).map(denialCode)).toEqual(['context-stale'])
    expect(must(await feature.prepareStep()).messages).toEqual([])
  })
})
