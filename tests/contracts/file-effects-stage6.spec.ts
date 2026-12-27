import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { link, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createEnhancedFileSystem, type FileEffectHooks } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  asHash,
  createFixtureEnforcement,
  createTestAuthority,
  invocationBuilder,
  testOrigin,
  testScope,
} from '../support/execution-fixtures.ts'

// Real temporary files, simulated admission. No Host or installation is involved.
let base: string
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'mrw-file-effects-'))) })
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

function setup(hooks: FileEffectHooks) {
  const primary = join(base, 'primary')
  const from = join(base, 'z-source')
  const to = join(base, 'a-destination')
  for (const path of [primary, from, to]) mkdirSync(path)
  const source = join(from, 'original.txt')
  const destination = join(to, 'published.txt')
  writeFileSync(source, 'original\r\n')
  const scope = testScope({
    primary,
    roots: [
      { id: 'from', path: from, access: 'read-write' },
      { id: 'to', path: to, access: 'read-write' },
    ],
    tempRoots: [],
  })
  const authority = createTestAuthority()
  const resolve = invocationBuilder(scope, { origin: testOrigin() })
  const provider = createEnhancedFileSystem({
    enforcement: createFixtureEnforcement(authority, scope).enforcement,
    resolveInvocation: request => resolve(request.paths.map(path => path.displayPath), request.tool),
    hooks,
  })
  return { provider, state: authority.state, from, to, source, destination }
}

const moveTargets = [
  { member: 'from', components: ['original.txt'] },
  { member: 'to', components: ['published.txt'] },
]

describe('Enhanced file effects across publication and the next admission', () => {
  it.each(['abort', 'save'])('finishes a published move according to the source recheck after a late %s', async action => {
    const controller = new AbortController()
    const events: string[] = []
    const { provider, state, from, to, source, destination } = setup({
      async linkFile(temp, path) {
        await link(temp, path)
        events.push('published')
        if (action === 'abort') controller.abort()
        else writeFileSync(source, 'a later save')
        events.push(action)
      },
      async removeFile(path) {
        events.push('remove')
        await unlink(path)
      },
    })
    const observed = await provider.observeVersion(source)
    if (!observed) throw new Error('missing source observation')
    const result = await provider.moveFile({
      source,
      destination,
      options: {
        expectedSourceVersion: observed.version,
        expectedDestination: { unit: 'absent', anchor: asHash(destination), guard: { kind: 'createIfAbsent' } },
      },
    }, { signal: controller.signal })

    expect(state.calls.map(call => call.targets)).toEqual([moveTargets])
    expect(result).toMatchObject({ ok: true, value: { operation: 'create', path: destination, residue: [] } })
    expect(readFileSync(destination, 'utf8')).toBe('original\r\n')
    expect(readdirSync(to)).toEqual(['published.txt'])
    if (action === 'abort') {
      expect(events).toEqual(['published', 'abort', 'remove'])
      expect(result).toMatchObject({ value: { status: 'complete', sourceDeleted: true } })
      expect(readdirSync(from)).toEqual([])
    } else {
      expect(events).toEqual(['published', 'save'])
      expect(result).toMatchObject({ value: {
        status: 'source-kept', sourceDeleted: false, sourceFailure: { code: 'FS_STALE_VERSION' },
      } })
      expect(readFileSync(source, 'utf8')).toBe('a later save')
    }
  })

  it('retains the admitted patch move and refuses the next action after revocation', async () => {
    const publications: string[] = []
    const { provider, state, from, to, source, destination } = setup({
      beforePublish(path) {
        publications.push(path)
        if (path === destination) state.revoked = true
      },
    })
    const next = join(to, 'next.txt')
    const result = await provider.applyPatch([
      { kind: 'update', path: source, moveTo: destination },
      { kind: 'add', path: next, content: 'next' },
      { kind: 'delete', path: destination },
    ])

    expect(result).toMatchObject({ ok: true, value: {
      results: [
        { status: 'completed', outcome: { status: 'complete', sourceDeleted: true, residue: [] } },
        { status: 'skipped', code: 'admission-denied' },
        { status: 'skipped', code: 'not-attempted' },
      ],
      unknown: [],
    } })
    expect(state.calls.map(call => call.targets)).toEqual([moveTargets, [{ member: 'to', components: ['next.txt'] }]])
    expect(state.calls.map(call => call.tool)).toEqual(['apply_patch', 'apply_patch'])
    expect(publications).toEqual([destination])
    expect(readFileSync(destination, 'utf8')).toBe('original\r\n')
    expect(readdirSync(from)).toEqual([])
    expect(readdirSync(to)).toEqual(['published.txt'])

    state.revoked = false
    const retry = await provider.writeText({ displayPath: next, content: 'retry' })
    expect(retry.ok).toBe(true)
    expect(state.calls).toHaveLength(3)
    expect(new Set(state.calls.map(call => call.call)).size).toBe(3)
    expect(publications).toEqual([destination, next])
    expect(readFileSync(next, 'utf8')).toBe('retry')
  })

  it('holds both move keys through deletion while an unrelated write can finish', async () => {
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const { provider, state, source, destination, from } = setup({
      async removeFile(path) {
        reached.resolve()
        await resume.promise
        await unlink(path)
      },
    })
    const move = provider.moveFile({ source, destination })
    await Promise.race([reached.promise, move.then(() => { throw new Error('move ended before source deletion') })])
    const first = provider.writeText({ displayPath: source, content: 'replacement' })
    const second = provider.writeText({ displayPath: destination, content: 'later' })
    // The independent operation gives both queued requests a chance to run without a timer.
    try {
      const other = await provider.writeText({ displayPath: join(from, 'other.txt'), content: 'independent' })
      expect(other.ok).toBe(true)
      expect(state.calls.map(call => call.targets)).toEqual([moveTargets, [{ member: 'from', components: ['other.txt'] }]])
      expect(readFileSync(source, 'utf8')).toBe('original\r\n')
      expect(readFileSync(destination, 'utf8')).toBe('original\r\n')
    } finally {
      resume.resolve()
      await Promise.allSettled([move, first, second])
    }

    expect(await move).toMatchObject({ ok: true, value: { status: 'complete', sourceDeleted: true } })
    expect(await first).toMatchObject({ ok: true, value: { operation: 'create' } })
    expect(await second).toMatchObject({ ok: true, value: { operation: 'update' } })
    expect(state.calls).toHaveLength(4)
    expect(new Set(state.calls.map(call => call.call)).size).toBe(4)
    expect(readFileSync(source, 'utf8')).toBe('replacement')
    expect(readFileSync(destination, 'utf8')).toBe('later')
  })
})
