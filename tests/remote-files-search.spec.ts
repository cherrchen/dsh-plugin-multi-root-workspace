/**
 * `searchRemoteWorkspace` (ADR-0054 P5): upstream-parity `rg --files`
 * semantics over a fake `fs` — basename vs path matching, inferred
 * directories only, shallow-first sort, literal exclusions, hidden/VCS/
 * symlink filtering, the `.rgignore` > `.ignore` > `.gitignore` >
 * `.git/info/exclude` precedence ladder with deeper sources decided first,
 * and the strict incomplete/truncated budget flags.
 */
import { describe, expect, it } from 'vitest'

import { searchRemoteWorkspace } from '../src/remote/files-search.ts'
import {
  RemoteFilesError,
  REMOTE_FILES_SEARCH_LIMITS,
  type RemoteFilesListing,
  type RemoteFilesSearchMatch,
  type RemoteFilesSearchRequest,
} from '../src/remote/files-contract.ts'

type Entry = RemoteFilesListing['entries'][number]
const file = (name: string): Entry => ({ name, type: 'file' })
const dir = (name: string): Entry => ({ name, type: 'directory' })
const link = (name: string): Entry => ({ name, type: 'symlink' })
const other = (name: string): Entry => ({ name, type: 'other' })

const request = (over: Record<string, unknown> = {}): RemoteFilesSearchRequest => ({
  sessionId: 's', environmentId: 'e', rootId: 'r', authorization: 'a'.repeat(64),
  query: 'x', excludedPaths: [], includeHidden: true, respectGitignore: false,
  ...over,
}) as RemoteFilesSearchRequest

interface FakeFs {
  readonly listCalls: string[]
  readonly readCalls: string[]
  readonly list: (relative: string) => Promise<RemoteFilesListing>
  readonly readIgnore: (relative: string, maxBytes: number) => Promise<Uint8Array>
}

function fsOf(dirs: Record<string, { entries: Entry[]; truncated?: boolean } | RemoteFilesError>,
  files: Record<string, string | Uint8Array | RemoteFilesError> = {}): FakeFs {
  const listCalls: string[] = []
  const readCalls: string[] = []
  return {
    listCalls,
    readCalls,
    list: async relative => {
      listCalls.push(relative)
      const value = dirs[relative]
      if (value === undefined) throw new RemoteFilesError('directory-not-found')
      if (value instanceof RemoteFilesError) throw value
      return { entries: value.entries, truncated: value.truncated ?? false }
    },
    readIgnore: async (relative, maxBytes) => {
      readCalls.push(`${relative} @${maxBytes}`)
      const value = files[relative]
      if (value === undefined) throw new RemoteFilesError('file-not-found')
      if (value instanceof RemoteFilesError) throw value
      const bytes = value instanceof Uint8Array ? value : new TextEncoder().encode(value)
      if (bytes.byteLength > maxBytes) throw new RemoteFilesError('file-too-large')
      return bytes.slice(0, maxBytes)
    },
  }
}

const run = (fs: FakeFs, over: Record<string, unknown> = {}) => searchRemoteWorkspace(request(over), fs, new AbortController().signal)
const paths = (matches: readonly RemoteFilesSearchMatch[]) => matches.map(match => `${match.type === 'directory' ? 'd' : 'f'}:${match.path}`)

describe('searchRemoteWorkspace matching', () => {
  it('matches basenames case-insensitively and sorts shallow-first by depth then path', async () => {
    const fs = fsOf({
      '': { entries: [dir('z'), dir('a'), file('B.txt')] },
      'z': { entries: [file('b.txt')] },
      'a': { entries: [dir('deep')] },
      'a/deep': { entries: [file('b.md')] },
    })
    const result = await run(fs, { query: 'b' })
    expect(paths(result.matches)).toEqual(['f:B.txt', 'f:z/b.txt', 'f:a/deep/b.md'])
    expect(result.incomplete).toBe(false)
    expect(result.truncated).toBe(false)
  })

  it('matches the relative path when the query contains a slash', async () => {
    const fs = fsOf({
      '': { entries: [dir('a'), dir('z')] },
      'a': { entries: [dir('deep')] },
      'a/deep': { entries: [file('b.md')] },
      'z': { entries: [file('deep-b.txt')] },
    })
    const result = await run(fs, { query: 'deep/b' })
    expect(paths(result.matches)).toEqual(['f:a/deep/b.md'])
  })

  it('emits directories only as inferred ancestors of eligible files', async () => {
    const fs = fsOf({
      '': { entries: [dir('a'), dir('empty')] },
      'a': { entries: [dir('deep')] },
      'a/deep': { entries: [file('leaf.txt')] },
      'empty': { entries: [] },
    })
    const result = await run(fs, { query: 'deep' })
    // `a/deep` matches as a directory because an eligible file lives below it;
    // `empty` can never appear, matching `--files`'s file-driven model.
    expect(paths(result.matches)).toEqual(['d:a/deep'])
  })

  it('matches Unicode names literally', async () => {
    const fs = fsOf({ '': { entries: [file('名字.md'), file('plain.txt')] } })
    const result = await run(fs, { query: '名字' })
    expect(paths(result.matches)).toEqual(['f:名字.md'])
  })

  it('treats exclusion paths literally — a bracket or glob-looking name is not a pattern', async () => {
    const fs = fsOf({
      '': { entries: [file('a[1].txt'), file('a1.txt'), dir('build'), dir('sub')] },
      'build': { entries: [file('x.txt')] },
      'sub': { entries: [dir('build')] },
      'sub/build': { entries: [file('x.txt')] },
    })
    // `[1]` is literal, `a*` never matches, `build` excludes the basename at
    // any depth while `sub/build` would exclude only that exact path.
    const result = await run(fs, { query: 'x', excludedPaths: ['a[1].txt', 'a*.txt', 'sub/build'] })
    expect(result.matches.map(match => match.path)).not.toContain('a[1].txt')
    expect(result.matches.map(match => match.path)).toContain('build/x.txt')
    expect(result.matches.map(match => match.path)).not.toContain('sub/build/x.txt')
    const basename = await run(fs, { query: 'x', excludedPaths: ['build'] })
    expect(basename.matches.map(match => match.path)).toEqual(['a1.txt', 'a[1].txt'])
  })

  it('honors the hidden filter without hiding ignore rules from the traversal', async () => {
    const fs = fsOf({
      '': { entries: [file('.x-hidden.txt'), file('x-plain.txt'), file('.ignore')] },
      // Even with hidden entries filtered, `.ignore` still rules the walk.
    }, { '.ignore': 'x-plain.txt' })
    const hidden = await run(fs, { query: 'x', includeHidden: false, respectGitignore: true })
    expect(paths(hidden.matches)).toEqual([])
    const shown = await run(fs, { query: 'x', includeHidden: false, respectGitignore: false })
    expect(paths(shown.matches)).toEqual(['f:x-plain.txt'])
    const all = await run(fs, { query: 'x', includeHidden: true })
    expect(paths(all.matches)).toContain('f:.x-hidden.txt')
  })

  it('includes hidden files and directories that an ignore rule explicitly allows', async () => {
    const fs = fsOf({
      '': { entries: [file('.ignore'), file('.x-allowed.txt'), file('.x-hidden.txt'), dir('.hidden'), dir('.git')] },
      '.hidden': { entries: [file('x-child.txt')] },
    }, { '.ignore': '!.x-allowed.txt\n!/.hidden/\n!/.git/' })
    const filters = { includeHidden: false, respectGitignore: true }
    expect(paths((await run(fs, filters)).matches)).toEqual(['f:.x-allowed.txt', 'f:.hidden/x-child.txt'])
    expect(fs.listCalls).toEqual(['', '.hidden'])
    expect(paths((await run(fs, { ...filters, excludedPaths: ['.hidden'] })).matches)).toEqual(['f:.x-allowed.txt'])
    expect(paths((await run(fs, { ...filters, respectGitignore: false })).matches)).toEqual([])
  })

  it('never lists or traverses VCS metadata at any depth', async () => {
    const fs = fsOf({
      '': { entries: [dir('.git'), file('.svn'), dir('sub')] },
      '.git': { entries: [file('config'), file('x.txt')] },
      'sub': { entries: [dir('.hg')] },
      'sub/.hg': { entries: [file('x.txt')] },
    })
    const result = await run(fs, { query: 'x' })
    expect(result.matches).toEqual([])
    expect(fs.listCalls).toEqual(['', 'sub'])
  })

  it('never follows or matches symlink and special entries', async () => {
    const fs = fsOf({
      '': { entries: [link('x-link.txt'), link('ldir'), other('x-fifo'), file('x-real.txt')] },
      'ldir': { entries: [file('x.txt')] },
    })
    const result = await run(fs, { query: 'x' })
    expect(paths(result.matches)).toEqual(['f:x-real.txt'])
    expect(fs.listCalls).toEqual([''])
  })
})

describe('searchRemoteWorkspace ignore rules', () => {
  it('applies `.gitignore` only inside a Git marker and `.git/info/exclude` only for a real `.git` directory', async () => {
    const fs = fsOf({
      '': { entries: [file('.gitignore'), dir('.git'), dir('sub'), file('x-top.txt'), file('x-keep.txt')] },
      '.git': { entries: [dir('info')] },
      '.git/info': { entries: [file('exclude')] },
      'sub': { entries: [file('.gitignore'), file('x-in.txt'), file('x-deep.txt'), dir('leaf')] },
      'sub/leaf': { entries: [file('x-leaf.txt')] },
    }, {
      '.gitignore': 'x-top.txt',
      '.git/info/exclude': 'x-keep.txt',
      'sub/.gitignore': 'x-deep.txt',
    })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    const matched = result.matches.map(match => match.path)
    expect(matched).not.toContain('x-top.txt')
    expect(matched).not.toContain('x-keep.txt')
    expect(matched).not.toContain('sub/x-deep.txt')
    expect(matched).toContain('sub/x-in.txt')
    expect(matched).toContain('sub/leaf/x-leaf.txt')
    expect(fs.readCalls.map(call => call.split(' ')[0])).toContain('.git/info/exclude')
  })

  it('a `.git` FILE still marks a repo but never exposes info/exclude', async () => {
    const fs = fsOf({
      '': { entries: [file('.git'), file('.gitignore'), file('x-top.txt'), file('x-keep.txt')] },
    }, { '.gitignore': 'x-top.txt' })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.matches.map(match => match.path)).not.toContain('x-top.txt')
    expect(result.matches.map(match => match.path)).toContain('x-keep.txt')
    expect(fs.readCalls.map(call => call.split(' ')[0])).not.toContain('.git/info/exclude')
  })

  it('keeps `.gitignore` rules inactive without any Git marker while `.ignore` still applies', async () => {
    const fs = fsOf({
      '': { entries: [file('.gitignore'), file('.ignore'), file('x-git.txt'), file('x-ign.txt')] },
    }, { '.gitignore': 'x-git.txt', '.ignore': 'x-ign.txt' })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.matches.map(match => match.path)).toContain('x-git.txt')
    expect(result.matches.map(match => match.path)).not.toContain('x-ign.txt')
  })

  it.each([false, true])('starts a new Git rule scope in a nested repo (outer repo: %s)', async outerRepo => {
    const fs = fsOf({
      '': { entries: [file('.gitignore'), file('.ignore'), dir('sub'), file('x-top.txt'), ...(outerRepo ? [dir('.git')] : [])] },
      'sub': { entries: [dir('.git'), file('.gitignore'), file('x-top.txt'), file('x-outer-exclude.txt'),
        file('x-general.txt'), file('x-inner.txt'), file('x-inner-exclude.txt')] },
    }, {
      '.gitignore': 'x-top.txt',
      '.git/info/exclude': 'x-outer-exclude.txt',
      '.ignore': 'x-general.txt',
      'sub/.gitignore': 'x-inner.txt',
      'sub/.git/info/exclude': 'x-inner-exclude.txt',
    })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(paths(result.matches)).toEqual([
      ...(outerRepo ? [] : ['f:x-top.txt']),
      'f:sub/x-outer-exclude.txt', 'f:sub/x-top.txt',
    ])
    expect(result.incomplete).toBe(false)
  })

  it('resolves tier precedence `.rgignore` > `.ignore` > `.gitignore` and deeper sources first', async () => {
    const fs = fsOf({
      '': { entries: [file('.rgignore'), file('.ignore'), file('.gitignore'), dir('.git'), dir('sub'), file('x-a.txt'), file('x-b.txt'), file('x-c.txt')] },
      '.git': { entries: [] },
      'sub': { entries: [file('.gitignore'), file('x-neg.txt')] },
    }, {
      '.rgignore': 'x-a.txt',
      '.ignore': '!x-a.txt\nx-b.txt',
      '.gitignore': '!x-b.txt\nx-c.txt',
      'sub/.gitignore': '!x-neg.txt',
    })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    const matched = result.matches.map(match => match.path)
    // .rgignore wins over .ignore's negation; .ignore wins over .gitignore's negation.
    expect(matched).not.toContain('x-a.txt')
    expect(matched).not.toContain('x-b.txt')
    expect(matched).not.toContain('x-c.txt')
    // A deeper .gitignore negation overrides the shallower rule for its subtree.
    expect(matched).toContain('sub/x-neg.txt')
  })

  it('never descends into an ignored directory — a negation cannot resurrect its descendant', async () => {
    const fs = fsOf({
      '': { entries: [file('.gitignore'), dir('.git'), dir('blocked'), file('x-open.txt')] },
      '.git': { entries: [] },
      'blocked': { entries: [file('x-inside.txt')] },
    }, { '.gitignore': 'blocked/\n!x-inside.txt' })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.matches.map(match => match.path)).toEqual(['x-open.txt'])
    expect(fs.listCalls).not.toContain('blocked')
  })

  it('rejects high-complexity rules as incomplete while keeping the valid lines', async () => {
    // `x-*w*l*.txt` has three wildcard groups (cap: 2) and would exclude
    // `x-wild.txt` if it ran; the 513-byte line exceeds the pattern cap.
    // Both are dropped, the search is marked incomplete, and the surviving
    // rule still applies — a rejected rule never fails the whole file open.
    const fs = fsOf({
      '': { entries: [file('.ignore'), file('x-ruled.txt'), file('x-wild.txt'), file('x-long.txt')] },
    }, {
      '.ignore': 'x-ruled.txt\nx-*w*l*.txt\n' + 'z'.repeat(REMOTE_FILES_SEARCH_LIMITS.ignorePatternBytes + 1) + 'x-long.txt',
    })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.incomplete).toBe(true)
    const matched = result.matches.map(match => match.path)
    expect(matched).not.toContain('x-ruled.txt')
    expect(matched).toContain('x-wild.txt')
    expect(matched).toContain('x-long.txt')
  })

  it('reads no ignore source when respectGitignore is off', async () => {
    const fs = fsOf({
      '': { entries: [file('.gitignore'), file('.ignore'), dir('.git'), file('x-ruled.txt')] },
      '.git': { entries: [dir('info')] },
      '.git/info': { entries: [file('exclude')] },
    }, { '.gitignore': 'x-ruled.txt', '.ignore': 'x-ruled.txt', '.git/info/exclude': 'x-ruled.txt' })
    const result = await run(fs, { query: 'x' })
    expect(result.matches.map(match => match.path)).toContain('x-ruled.txt')
    expect(fs.readCalls).toEqual([])
  })
})

describe('searchRemoteWorkspace budgets and flags', () => {
  it('marks a truncated listing incomplete', async () => {
    const fs = fsOf({ '': { entries: [file('x.txt')], truncated: true } })
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
    expect(result.truncated).toBe(false)
  })

  it('marks an unreadable descendant incomplete and still reports the rest', async () => {
    const fs = fsOf({
      '': { entries: [dir('denied'), dir('open')] },
      'denied': new RemoteFilesError('permission-denied'),
      'open': { entries: [file('x.txt')] },
    })
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
    expect(result.matches.map(match => match.path)).toEqual(['open/x.txt'])
  })

  it('rejects rather than completing on root, authorization or connection failures', async () => {
    const deniedRoot = fsOf({ '': new RemoteFilesError('permission-denied') })
    await expect(run(deniedRoot, { query: 'x' })).rejects.toMatchObject({ code: 'permission-denied' })
    const identity = fsOf({ '': new RemoteFilesError('binding-changed') })
    await expect(run(identity, { query: 'x' })).rejects.toMatchObject({ code: 'binding-changed' })
    const descendant = fsOf({
      '': { entries: [dir('lost')] },
      'lost': new RemoteFilesError('connection-lost'),
    })
    await expect(run(descendant, { query: 'x' })).rejects.toMatchObject({ code: 'connection-lost' })
  })

  it('marks a listed-but-missing ignore file incomplete while a missing info/exclude is normal', async () => {
    const missing = fsOf({
      '': { entries: [file('.gitignore'), dir('.git'), file('x.txt')] },
      '.git': { entries: [dir('info')] },
      '.git/info': { entries: [] },
    })
    const result = await run(missing, { query: 'x', respectGitignore: true })
    expect(result.incomplete).toBe(true)
    // `.git/info/exclude` was absent from its directory — silently optional.
    const optional = fsOf({
      '': { entries: [dir('.git'), file('x.txt')] },
      '.git': { entries: [dir('info')] },
      '.git/info': { entries: [] },
    })
    const clean = await run(optional, { query: 'x', respectGitignore: true })
    expect(clean.incomplete).toBe(false)
  })

  it('marks an unreadable or malformed ignore source incomplete', async () => {
    const denied = fsOf({
      '': { entries: [file('.ignore'), file('x.txt')] },
    }, { '.ignore': new RemoteFilesError('permission-denied') })
    expect((await run(denied, { query: 'x', respectGitignore: true })).incomplete).toBe(true)
    const oversized = fsOf({
      '': { entries: [file('.ignore'), file('x.txt')] },
    }, { '.ignore': new RemoteFilesError('file-too-large') })
    expect((await run(oversized, { query: 'x', respectGitignore: true })).incomplete).toBe(true)
    const malformed = fsOf({
      '': { entries: [file('.ignore'), file('x.txt')] },
    }, { '.ignore': new Uint8Array([0xff, 0xfe, 0x3d]) })
    expect((await run(malformed, { query: 'x', respectGitignore: true })).incomplete).toBe(true)
  })

  it('stops descending past the depth budget and marks it incomplete', async () => {
    const dirs: Record<string, { entries: Entry[] }> = {}
    let rel = ''
    for (let depth = 0; depth <= REMOTE_FILES_SEARCH_LIMITS.depth + 2; depth++) {
      const next = `d${depth}`
      dirs[rel] = { entries: [dir(next)] }
      rel = rel === '' ? next : `${rel}/${next}`
    }
    dirs[rel] = { entries: [file('x.txt')] }
    const fs = fsOf(dirs)
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
    expect(result.matches).toEqual([])
  })

  it('marks the directory budget incomplete and stops scanning', async () => {
    const entries: Entry[] = []
    const dirs: Record<string, { entries: Entry[] }> = {}
    for (let index = 0; index <= REMOTE_FILES_SEARCH_LIMITS.directories; index++) {
      const name = `d${String(index).padStart(4, '0')}`
      entries.push(dir(name))
      dirs[name] = { entries: [file('x.txt')] }
    }
    dirs[''] = { entries }
    const fs = fsOf(dirs)
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
    expect(fs.listCalls.length).toBe(REMOTE_FILES_SEARCH_LIMITS.directories)
  })

  it('marks the checked-entries budget incomplete', async () => {
    const entries: Entry[] = []
    for (let index = 0; index <= REMOTE_FILES_SEARCH_LIMITS.entries; index++) entries.push(file(`f${index}.txt`))
    const fs = fsOf({ '': { entries } })
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
  })

  it('marks the ignore-file attempt budget incomplete', async () => {
    const entries: Entry[] = []
    const dirs: Record<string, { entries: Entry[] }> = { '': { entries } }
    const files: Record<string, string> = {}
    for (let index = 0; index <= REMOTE_FILES_SEARCH_LIMITS.ignoreFiles; index++) {
      const name = `d${String(index).padStart(4, '0')}`
      entries.push(dir(name))
      dirs[name] = { entries: [file('.ignore'), file('x.txt')] }
      files[`${name}/.ignore`] = ''
    }
    const fs = fsOf(dirs, files)
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.incomplete).toBe(true)
    expect(fs.readCalls.length).toBe(REMOTE_FILES_SEARCH_LIMITS.ignoreFiles)
  })

  it('caps the read at the remaining ignore byte budget', async () => {
    const files: Record<string, string> = {}
    files['.ignore'] = 'x.txt'
    const fs = fsOf({ '': { entries: [file('.ignore'), file('x.txt')] } }, files)
    await run(fs, { query: 'x', respectGitignore: true })
    expect(fs.readCalls).toEqual([`.ignore @${REMOTE_FILES_SEARCH_LIMITS.ignoreFileBytes}`])
  })

  it('sets only truncated at the match cap', async () => {
    const entries: Entry[] = []
    for (let index = 0; index < REMOTE_FILES_SEARCH_LIMITS.matches + 8; index++) entries.push(file(`x-${String(index).padStart(4, '0')}.txt`))
    const fs = fsOf({ '': { entries } })
    const result = await run(fs, { query: 'x' })
    expect(result.matches).toHaveLength(REMOTE_FILES_SEARCH_LIMITS.matches)
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(false)
  })

  it('trims matches until the encoded answer fits its cap and marks it truncated', async () => {
    // Segments cap at 255 bytes, so a >1 KiB path needs nesting: a chain of
    // 255-byte directory names ends in a leaf holding 300 long-named matches,
    // few enough to stay under the 512-match count cap so only the encoded
    // budget binds.
    const dirs: Parameters<typeof fsOf>[0] = {}
    let base = ''
    for (let index = 0; index < 14; index += 1) {
      const child = `d${'n'.repeat(252)}${String(index).padStart(2, '0')}`
      dirs[base] = { entries: [dir(child)] }
      base = base === '' ? child : `${base}/${child}`
    }
    dirs[base] = { entries: Array.from({ length: 300 },
      (_, index) => file(`x-${'n'.repeat(190)}-${String(index).padStart(4, '0')}.txt`)) }
    const fs = fsOf(dirs)
    const result = await run(fs, { query: 'x' })
    expect(result.truncated).toBe(true)
    expect(result.incomplete).toBe(false)
    expect(result.matches.length).toBeLessThan(300)
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength)
      .toBeLessThanOrEqual(REMOTE_FILES_SEARCH_LIMITS.responseBytes)
  })

  it('keeps incomplete and truncated as separate flags', async () => {
    const entries: Entry[] = [dir('denied')]
    for (let index = 0; index < REMOTE_FILES_SEARCH_LIMITS.matches + 4; index++) entries.push(file(`x-${index}.txt`))
    const fs = fsOf({
      '': { entries },
      'denied': new RemoteFilesError('permission-denied'),
    })
    const result = await run(fs, { query: 'x' })
    expect(result.incomplete).toBe(true)
    expect(result.truncated).toBe(true)
  })

  it('stops admitting unfiltered matches once the ignore work budget is spent', async () => {
    // 1000 simple rules cost 1000*(1+rel.length) work per entry: `.ignore`
    // spends 8000, each `x-NNNN.txt` 11000, so the account crosses
    // `ignoreWork` while evaluating x-0181 — the 182nd match. Entries after
    // the breach are never judged by the rules, so the walk must end rather
    // than admit them unfiltered.
    const rules = Array.from({ length: 1000 }, (_, index) => `keep-${index}`).join('\n')
    const entries: Entry[] = [file('.ignore')]
    for (let index = 0; index < 300; index++) entries.push(file(`x-${String(index).padStart(4, '0')}.txt`))
    const fs = fsOf({ '': { entries } }, { '.ignore': rules })
    const result = await run(fs, { query: 'x', respectGitignore: true })
    expect(result.incomplete).toBe(true)
    expect(result.matches).toHaveLength(181)
    expect(result.matches.every(match => match.path.startsWith('x-'))).toBe(true)
  })
})
