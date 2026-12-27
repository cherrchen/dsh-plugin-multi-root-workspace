/**
 * Revalidate late deliveries when a path, display name or transport handle
 * survives a grant change. Only the feature ports are exercised here.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  createContextFeature,
  createLspRouter,
  createSkillsFeature,
  type ContextFsPort,
} from '../../packages/features/src/context.ts'
import { classifyFilesError, createFilesFeature } from '../../packages/features/src/files.ts'
import { createTestFeatureGate, denialCode, denied, featureScope, must } from '../support/feature-fixtures.ts'

const root = '/repos/shared'
const instructions = root + '/AGENTS.md'
const skillsDir = root + '/.dsh/skills'
const skill = skillsDir + '/review/SKILL.md'
const metadata = '---\nname: review\ndescription: review changes\n---\n'
const source = root + '/same.ts'
const ok = <T>(value: T) => ({ ok: true as const, value })

function snapshot(revision: number, registered = true) {
  return featureScope({
    platform: 'linux',
    revision: String(revision),
    incarnation: 'scope-' + revision,
    roots: registered ? [{
      id: 'member', path: root, aliasId: 'fixture', incarnation: 'grant-' + revision,
      access: 'read-only', effective: 'read-only', skillsEnabled: true,
    }] : [],
  })
}

function contextFs(files: Map<string, string>, readBody: (path: string) => Promise<void>): ContextFsPort {
  const directories = new Set(['/workspace/primary', root, skillsDir, skillsDir + '/review'])
  return {
    async canonicalize(path) {
      return directories.has(path) || files.has(path) ? ok(path) : denied('not-found')
    },
    async stat(path) {
      if (directories.has(path)) return ok({ kind: 'directory' as const })
      const text = files.get(path)
      return text === undefined ? denied('not-found') : ok({ kind: 'file' as const, size: text.length })
    },
    async readDir(path) {
      return path === skillsDir ? ok([{ name: 'review', kind: 'directory' as const }]) : ok([])
    },
    async readHead(path, maxBytes) {
      return path === skill && files.has(path) ? ok(metadata.slice(0, maxBytes)) : denied('not-found')
    },
    async readText(path) {
      const text = files.get(path)
      if (text === undefined) return denied('not-found')
      await readBody(path)
      return ok(text)
    },
  }
}

describe('ACC-CTX-015 same path and alias after a grant change', () => {
  it('ACC-CTX-006 revokes only delivered content if the root leaves during a changed read', async () => {
    const first = snapshot(1)
    const gate = createTestFeatureGate(first)
    const files = new Map([[instructions, 'initial']])
    const fs = contextFs(files, async path => {
      if (files.get(path) === 'late body') gate.setScope(snapshot(2, false))
    })
    const context = createContextFeature({ fs, gate, origin: first.origin })
    const step = async () => must(await context.prepareStep())
    try {
      const initial = await step()
      expect(initial.messages).toMatchObject([{ kind: 'instruction', source: { path: instructions } }])
      files.set(instructions, 'late body')
      const removed = await step()
      expect(removed.scopeIncarnation).toBe('scope-2')
      expect(removed.deliveries).toEqual([])
      expect(removed.revocations).toMatchObject([{ rootId: 'member', rootIncarnation: 'grant-1', root }])
      expect(removed.messages).toMatchObject([{ role: 'user', kind: 'revocation', content: expect.stringContaining(root) }])
      expect(JSON.stringify(removed)).not.toContain('late body')
      expect((await step()).messages).toEqual([])

      // Re-adding the same bytes is a new delivery, even for the same member id.
      files.set(instructions, 'initial')
      gate.setScope(snapshot(3))
      const restored = await step()
      expect(restored.messages).toEqual(initial.messages)
      expect(restored.knownRoots).toMatchObject([{ rootIncarnation: 'grant-3', active: true }])
      expect((await step()).messages).toEqual([])
      files.delete(instructions)
      const gone = await step()
      expect(gone.withdrawals).toEqual([{ root, path: instructions, digest: initial.messages[0]?.digest }])
      expect(gone.messages).toMatchObject([{ role: 'user', kind: 'withdrawal', content: expect.stringContaining(instructions) }])
      expect((await step()).messages).toEqual([])
    } finally {
      context.dispose()
    }
  })

  it('ACC-CTX-013 drops both in-flight skill and LSP results before reusing the same alias and file', async () => {
    const first = snapshot(1)
    const gate = createTestFeatureGate(first)
    const files = new Map([[source, 'export {}'], [skill, metadata + 'old body']])
    const reading = Promise.withResolvers<void>()
    const querying = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const fs = contextFs(files, async path => {
      if (path === skill) {
        reading.resolve()
        await release.promise
      }
    })
    const skills = createSkillsFeature({ gate, fs, origin: first.origin })
    const lsp = createLspRouter({
      gate, fs, origin: first.origin, config: { servers: { fixture: {} } },
      query: async () => {
        const hover = 'hover on ' + gate.state.scope.incarnation
        querying.resolve()
        await release.promise
        return ok(hover)
      },
    })
    const invoke = () => skills.getInvocation('/fixture:review')
    const query = () => lsp.query({ filePath: source, operation: 'hover' })
    try {
      const body = invoke()
      const hover = query()
      const entered = Promise.all([reading.promise, querying.promise]).then(() => 'both pending')
      expect(await Promise.race([entered, body, hover])).toBe('both pending')
      expect(lsp.bindings()).toMatchObject([{ rootIncarnation: 'grant-1' }])
      gate.setScope(snapshot(2))
      files.set(skill, metadata + 'new body')
      release.resolve()
      const stale = await Promise.all([body, hover])
      expect(stale.map(denialCode)).toEqual(['unknown-skill', 'lsp-stale-result'])
      expect(JSON.stringify(stale)).not.toMatch(/old body|hover on scope-1/)
      expect(lsp.bindings()).toEqual([])

      const current = { rootId: 'member', rootIncarnation: 'grant-2', scopeIncarnation: 'scope-2' }
      expect(must(await invoke())).toMatchObject({ ...current, content: expect.stringContaining('new body') })
      expect(must(await query())).toMatchObject({ route: current, result: 'hover on scope-2' })
      expect(lsp.bindings()).toMatchObject([current])
      expect(gate.state.scope.writableRoots).toEqual([])
    } finally {
      release.resolve()
      lsp.dispose()
      skills.dispose()
    }
  })
})

const remoteRoot = { environmentId: 'env-one', rootId: 'work' }
const remoteFile = { ...remoteRoot, relativePath: 'report.txt' }
const transfer = '11111111-1111-4111-8111-111111111111'

// Change only the incarnation, keeping even the transport authorization bytes
// stable. Each response is otherwise valid, including the final download hash.
function remoteFixture(turnover: 'list' | 'read' | 'data' | 'commit') {
  const scope = snapshot(1)
  const gate = createTestFeatureGate(scope)
  let generation = 1
  const rotate = (at: typeof turnover) => {
    if (turnover === at && generation === 1) generation++
  }
  const reads: number[] = []
  const offsets: number[] = []
  const cancellations: string[] = []
  const bytes = () => new TextEncoder().encode('generation ' + generation)
  const feature = createFilesFeature({
    gate, origin: scope.origin,
    authorization: {
      async authorize() {
        return {
          ...remoteRoot, path: '/srv/shared', authorization: 'a'.repeat(64), incarnation: 'remote-' + generation,
          binding: {
            actions: ['read'], directoryListing: 'stable-path', fileSearch: 'stable-path',
            filePreview: 'stable-path', fileDownload: 'stable-path', searchTransport: 'sftp-search-v1',
            previewTransport: 'sftp-binary-v1', downloadTransport: 'sftp-download-v1',
          },
        }
      },
    },
    viewerCandidates: { async canOpen() { return ok(true) } },
    remote: {
      async list() {
        const name = 'report-' + generation + '.txt'
        rotate('list')
        return { entries: [{ name, type: 'file' }], truncated: false }
      },
      async read() {
        reads.push(generation)
        const data = bytes()
        rotate('read')
        return { kind: 'file', size: data.length, complete: true, bytes: data }
      },
      async downloadStart() { return { transferId: transfer, size: bytes().length } },
      async downloadNext({ offset }) {
        offsets.push(offset)
        const data = bytes()
        if (offset === 0) {
          rotate('data')
          return { offset, done: false, bytes: data }
        }
        const sha256 = createHash('sha256').update(data).digest('hex')
        rotate('commit')
        return { offset, done: true, bytes: new Uint8Array(), sha256 }
      },
      async downloadCancel({ transferId }) {
        cancellations.push(transferId)
        return { cancelled: true }
      },
    },
  })
  return { feature, reads, offsets, cancellations }
}

describe('ACC-FILES-014 replacement under a stable remote root reference', () => {
  it('ACC-FILES-006 discards old search hits and allows only fresh results', async () => {
    const { feature } = remoteFixture('list')
    const request = { ...remoteRoot, query: 'report', respectGitignore: false }
    try {
      const stale = await feature.remoteSearch(request)
      expect(denialCode(stale)).toBe('binding-changed')
      expect(classifyFilesError(denialCode(stale))).toBe('terminal')
      expect(stale).not.toHaveProperty('value')
      expect(JSON.stringify(stale)).not.toContain('report-1.txt')
      expect(must(await feature.remoteList(remoteRoot)).entries).toMatchObject([{ name: 'report-2.txt' }])
      expect(must(await feature.remoteSearch(request)).matches).toMatchObject([{ path: 'report-2.txt' }])
    } finally {
      await feature.dispose()
    }
  })

  it('ACC-FILES-008 expires an opaque address during read and never serves new bytes through it', async () => {
    const { feature, reads } = remoteFixture('read')
    try {
      const old = must(await feature.openPreview(remoteFile)).resource
      const stale = await feature.readPreview(old)
      expect(denialCode(stale)).toBe('preview-expired')
      expect(stale).not.toHaveProperty('value')
      const fresh = must(await feature.openPreview(remoteFile))
      expect(fresh.reused).toBe(false)
      expect(fresh.resource).not.toBe(old)
      expect(denialCode(await feature.readPreview(old))).toBe('preview-expired')
      expect(reads).toEqual([1])
      expect(new TextDecoder().decode(must(await feature.readPreview(fresh.resource)).bytes)).toBe('generation 2')
      expect(reads).toEqual([1, 2])
    } finally {
      await feature.dispose()
    }
  })

  it.each(['data', 'commit'] as const)('ACC-FILES-007 suppresses a download replaced on its %s frame', async frame => {
    const { feature, offsets, cancellations } = remoteFixture(frame)
    try {
      const stale = await feature.remoteDownload(remoteFile)
      expect(denialCode(stale)).toBe('binding-changed')
      expect(stale).not.toHaveProperty('value')
      expect(offsets).toEqual(frame === 'data' ? [0] : [0, 'generation 1'.length])
      if (frame === 'data') expect(cancellations).toEqual([transfer])
      const fresh = must(await feature.remoteDownload(remoteFile))
      expect(new TextDecoder().decode(fresh.bytes)).toBe('generation 2')
      expect(fresh.sha256).toBe(createHash('sha256').update('generation 2').digest('hex'))
    } finally {
      await feature.dispose()
    }
  })
})
