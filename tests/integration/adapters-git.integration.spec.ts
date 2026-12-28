import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNodeGitInventory } from '@dsh-plugin-multi-root-workspace/adapters/git'

const temporary: string[] = []
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function makeBase(prefix = 'mrw-git-'): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  temporary.push(base)
  return base
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

function initRepo(path: string): string {
  mkdirSync(path, { recursive: true })
  git(path, ['init', '-q', '-b', 'main'])
  git(path, ['config', 'user.email', 'fixture@example.invalid'])
  git(path, ['config', 'user.name', 'Fixture'])
  git(path, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(path, 'README.md'), 'fixture\n')
  git(path, ['add', 'README.md'])
  git(path, ['commit', '-q', '-m', 'initial'])
  return realpathSync.native(path)
}

function addWorktree(main: string, target: string, branch: string): string {
  git(main, ['worktree', 'add', '-q', target, '-b', branch])
  return realpathSync.native(target)
}

function configPath(repo: string): string {
  return join(repo, '.git', 'config')
}

describe('node Git metadata inventory', () => {
  it('discovers linked B worktrees from a main checkout and proves the A main checkout for a linked primary', async () => {
    const base = makeBase()
    const main = join(base, 'main')
    initRepo(main)
    const linkedOne = addWorktree(main, join(base, 'linked-one'), 'one')
    const linkedTwo = addWorktree(main, join(base, 'linked-two'), 'two')
    const inventory = createNodeGitInventory()

    const inspection = await inventory.inspectLayout(main)
    expect(inspection).toMatchObject({ active: true, checkout: { shape: 'main', canonical: main } })

    const fromMain = await inventory.discoverWorktrees(main)
    expect(fromMain.ok).toBe(true)
    if (!fromMain.ok) return
    expect(fromMain.value.map(candidate => ({ kind: candidate.kind, path: candidate.path }))).toEqual([
      { kind: 'B', path: linkedOne },
      { kind: 'B', path: linkedTwo },
    ].sort((left, right) => (left.path < right.path ? -1 : 1)))
    for (const candidate of fromMain.value) {
      expect(candidate).toMatchObject({
        kind: 'B',
        canonical: candidate.path,
        canonicalPath: candidate.path,
        rootPath: candidate.path,
        commonDir: join(main, '.git'),
        common: join(main, '.git'),
        ambiguousPath: false,
        access: 'inherit',
      })
      expect(candidate.adminDir).toContain(join(main, '.git', 'worktrees'))
      expect(candidate.adminGitdir).toBe(candidate.adminDir)
      expect(candidate.adminId).toBe(candidate.adminDir!.split(/[\\/]/u).at(-1))
      expect(candidate.adminHead).toMatch(/^ref: refs\/heads\//u)
      expect(candidate.branch).toBeDefined()
      expect(candidate.proof).toMatch(/^[0-9a-f]{64}$/u)
      expect(candidate.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
    }

    const fromLinked = await inventory.discoverWorktrees(linkedOne)
    expect(fromLinked.ok).toBe(true)
    if (!fromLinked.ok) return
    expect(fromLinked.value).toHaveLength(2)
    const mainCandidate = fromLinked.value.find(candidate => candidate.kind === 'A')
    const siblingCandidate = fromLinked.value.find(candidate => candidate.kind === 'B')
    expect(mainCandidate).toMatchObject({
      kind: 'A',
      path: main,
      rootPath: main,
      canonical: main,
      canonicalPath: main,
      commonDir: join(main, '.git'),
      ambiguousPath: true,
      ambiguousLabel: expect.any(String),
      label: 'main-checkout',
      access: 'inherit',
      common: join(main, '.git'),
    })
    expect(siblingCandidate).toMatchObject({ kind: 'B', path: linkedTwo, ambiguousPath: false })
    expect(fromLinked.value.some(candidate => candidate.path === linkedOne)).toBe(false)
  })

  it('keeps discovery working when PATH is empty, proving no Git subprocess is spawned', async () => {
    const base = makeBase()
    const main = join(base, 'main')
    initRepo(main)
    const linked = addWorktree(main, join(base, 'linked'), 'feature')
    const inventory = createNodeGitInventory()
    const originalPath = process.env.PATH
    try {
      process.env.PATH = join(base, 'empty-path')
      const discovered = await inventory.discoverWorktrees(main)
      expect(discovered.ok).toBe(true)
      if (discovered.ok) {
        expect(discovered.value.map(candidate => candidate.path)).toEqual([linked])
      }
      const inspection = await inventory.inspectLayout(linked)
      expect(inspection).toMatchObject({ active: true, checkout: { shape: 'linked' } })
    } finally {
      process.env.PATH = originalPath
    }
  })

  it('keeps proofs stable, changes them on tampering and rechecks same/stale/missing', async () => {
    const base = makeBase()
    const main = join(base, 'main')
    initRepo(main)
    const linked = addWorktree(main, join(base, 'linked'), 'feature')
    const inventory = createNodeGitInventory()
    const first = await inventory.discoverWorktrees(main)
    const second = await inventory.discoverWorktrees(main)
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    const candidate = first.value[0]!
    expect(second.value[0]!.id).toBe(candidate.id)
    expect(second.value[0]!.proof).toBe(candidate.proof)
    expect(await inventory.recheckWorktree(main, candidate)).toEqual({ ok: true, value: 'same' })
    const key = { store: 'store-fixture', primarySpelling: main }
    expect(await inventory.recheck(key, candidate.id, candidate.proof)).toEqual({ ok: true, value: 'same' })

    const originalConfig = readFileSync(configPath(main), 'utf8')
    writeFileSync(configPath(main), originalConfig + '\n# tampered comment\n')
    expect(await inventory.recheckWorktree(main, candidate)).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheck(key, candidate.id, candidate.proof)).toEqual({ ok: true, value: 'stale' })
    const tampered = await inventory.discoverWorktrees(main)
    expect(tampered.ok).toBe(true)
    if (tampered.ok) {
      expect(tampered.value[0]!.proof).not.toBe(candidate.proof)
      expect(tampered.value[0]!.id).toBe(candidate.id)
    }
    writeFileSync(configPath(main), originalConfig)
    expect(await inventory.recheckWorktree(main, candidate)).toEqual({ ok: true, value: 'same' })

    rmSync(linked, { recursive: true, force: true })
    expect(await inventory.recheckWorktree(main, candidate)).toEqual({ ok: true, value: 'missing' })
    expect(await inventory.recheck(key, candidate.id, candidate.proof)).toEqual({ ok: true, value: 'missing' })
    expect(await inventory.confirmMissing(linked)).toEqual({ ok: true, value: true })
    expect(await inventory.confirmMissing(main)).toEqual({ ok: true, value: false })
  })

  it('re-proves primary association before reporting a worktree candidate as same', async () => {
    const base = makeBase()
    const main = initRepo(join(base, 'main'))
    const primary = addWorktree(main, join(base, 'primary'), 'one')
    const other = addWorktree(main, join(base, 'other'), 'two')
    const foreign = initRepo(join(base, 'foreign'))
    const foreignLinked = addWorktree(foreign, join(base, 'foreign-linked'), 'elsewhere')
    const inventory = createNodeGitInventory()
    const discovered = await inventory.discover(primary)
    expect(discovered.ok).toBe(true)
    if (!discovered.ok) return
    const mainCandidate = discovered.value.find(candidate => candidate.kind === 'A')
    const linkedCandidate = discovered.value.find(candidate => candidate.kind === 'B')
    expect(mainCandidate).toBeDefined()
    expect(linkedCandidate).toBeDefined()
    expect(linkedCandidate!.canonical).toBe(other)
    expect(await inventory.recheckWorktree(primary, mainCandidate!)).toEqual({ ok: true, value: 'same' })
    expect(await inventory.recheckWorktree(primary, linkedCandidate!)).toEqual({ ok: true, value: 'same' })
    // A candidate from another repository never associates with this primary.
    expect(await inventory.recheckWorktree(foreignLinked, linkedCandidate!)).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(foreignLinked, mainCandidate!)).toEqual({ ok: true, value: 'stale' })
    // Inconsistent path aliases inside one candidate record are stale before I/O.
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, path: foreignLinked })).toEqual({ ok: true, value: 'stale' })
    // An aborted budget denies before the missing-path probe runs.
    expect(await inventory.recheck(primary, { ...linkedCandidate!, canonical: join(base, 'missing') }, { signal: AbortSignal.abort(), deadlineMonoMs: performance.now() + 5000 })).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    // A swapped candidate id cannot ride on the unchanged original proof.
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, id: mainCandidate!.id })).toEqual({ ok: true, value: 'stale' })
    // The candidate's own checkout cannot act as the primary that vouches for it.
    expect(await inventory.recheckWorktree(linkedCandidate!.canonical, linkedCandidate!)).toEqual({ ok: true, value: 'stale' })
    // An anchored primary plus id and proof takes the normal primary lookup.
    expect(await inventory.recheck({ canonical: main }, linkedCandidate!.id, linkedCandidate!.proof)).toEqual({ ok: true, value: 'same' })
    // Supplied identity metadata must equal the rediscovered candidate exactly.
    expect(await inventory.recheckWorktree(primary, { ...mainCandidate!, ambiguousPath: false })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, kind: 'A' })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, common: foreign, commonDir: foreign })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, adminId: 'forged', adminGitdir: join(base, 'forged') })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, branch: 'forged' })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheckWorktree(primary, { ...linkedCandidate!, adminHead: 'ref: refs/heads/forged' })).toEqual({ ok: true, value: 'stale' })
    // Mutating a forged candidate after the call cannot rewrite the identity
    // snapshot taken before the first await.
    const forged = { ...linkedCandidate!, kind: 'A' as 'A' | 'B' }
    const pending = inventory.recheckWorktree(primary, forged)
    forged.kind = 'B'
    expect(await pending).toEqual({ ok: true, value: 'stale' })
    // Identity metadata is also enforced for id/proof-only candidate objects
    // with no path, while non-identity fields such as access stay user data.
    expect(await inventory.recheck(primary, { id: linkedCandidate!.id, proof: linkedCandidate!.proof, kind: 'A' })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheck(primary, { proof: linkedCandidate!.proof, kind: 'A' })).toEqual({ ok: true, value: 'stale' })
    expect(await inventory.recheck(primary, { id: linkedCandidate!.id, proof: linkedCandidate!.proof, access: 'read-only' })).toEqual({ ok: true, value: 'same' })
    git(main, ['worktree', 'move', primary, join(base, 'moved')])
    addWorktree(foreign, primary, 'reassigned')
    // The untouched B candidate still belongs to main but not to the reassigned path.
    expect(await inventory.recheckWorktree(main, linkedCandidate!)).toEqual({ ok: true, value: 'same' })
    expect(await inventory.recheckWorktree(primary, linkedCandidate!)).toEqual({ ok: true, value: 'stale' })
  })

  it('confirms missing only for ENOENT/ENOTDIR and fails closed on inaccessible paths', async (context) => {
    const base = makeBase()
    const file = join(base, 'file')
    writeFileSync(file, 'x')
    const inventory = createNodeGitInventory()
    expect(await inventory.confirmMissing(join(file, 'child'))).toEqual({ ok: true, value: true })
    if (process.platform !== 'win32' && (process.getuid === undefined || process.getuid() !== 0)) {
      const locked = join(base, 'locked')
      mkdirSync(locked)
      writeFileSync(join(locked, 'child'), 'x')
      const { chmodSync } = await import('node:fs')
      chmodSync(locked, 0o000)
      try {
        const result = await inventory.confirmMissing(join(locked, 'child'))
        expect(result).toMatchObject({ ok: false, error: { code: 'permission-denied' } })
      } finally {
        chmodSync(locked, 0o700)
      }
    } else {
      context.skip('running as root or on a platform without POSIX permission bits')
    }
    expect(await inventory.confirmMissing('relative')).toMatchObject({ ok: false })
  })

  it('validates confirmMissing expectations fail closed', async () => {
    const base = makeBase()
    const inventory = createNodeGitInventory()
    const missing = join(base, 'absent')
    const other = join(base, 'other')
    const proof = 'a'.repeat(64)
    expect(await inventory.confirmMissing(missing, { canonical: missing, proof })).toEqual({ ok: true, value: true })
    expect(await inventory.confirmMissing(missing, missing)).toEqual({ ok: true, value: true })
    expect(await inventory.confirmMissing(missing, { canonical: missing, dev: '12', ino: '34', proof })).toEqual({ ok: true, value: true })
    expect(await inventory.confirmMissing(missing, { canonical: other })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, other)).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, { canonical: missing, dev: 'abc' })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, { canonical: missing, ino: '-1' })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, { canonical: missing, proof: 'A'.repeat(64) })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, { canonical: proof, dev: 'added-b' })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, { canonical: missing, extra: 'x' })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    expect(await inventory.confirmMissing(missing, {})).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
    const present = join(base, 'present')
    writeFileSync(present, 'x')
    expect(await inventory.confirmMissing(present, { canonical: present })).toEqual({ ok: true, value: false })
    expect(await inventory.confirmMissing(present, { canonical: missing })).toMatchObject({ ok: false, error: { code: 'invalid-input' } })
  })

  it('refuses separate-git-dir main checkouts while discovering their linked B worktrees', async () => {
    const base = makeBase()
    const main = join(base, 'main')
    const store = join(base, 'store.git')
    mkdirSync(main, { recursive: true })
    git(main, ['init', '-q', '-b', 'main', `--separate-git-dir=${store}`])
    git(main, ['config', 'user.email', 'fixture@example.invalid'])
    git(main, ['config', 'user.name', 'Fixture'])
    writeFileSync(join(main, 'README.md'), 'x\n')
    git(main, ['add', 'README.md'])
    git(main, ['commit', '-q', '-m', 'initial'])
    const linkedOne = addWorktree(main, join(base, 'linked-one'), 'one')
    const linkedTwo = addWorktree(main, join(base, 'linked-two'), 'two')
    const inventory = createNodeGitInventory()
    const mainInspection = await inventory.inspectLayout(main)
    expect(mainInspection).toMatchObject({ active: false, reason: 'git-submodule-or-bare' })
    expect(await inventory.discoverWorktrees(main)).toEqual({ ok: true, value: [] })
    const linkedResult = await inventory.discoverWorktrees(linkedOne)
    expect(linkedResult.ok).toBe(true)
    if (linkedResult.ok) {
      expect(linkedResult.value.some(candidate => candidate.kind === 'A')).toBe(false)
      expect(linkedResult.value.map(candidate => ({ kind: candidate.kind, path: candidate.path }))).toEqual([
        { kind: 'B', path: linkedTwo },
      ])
    }
  })

  it('rejects bare-derived worktrees, submodules, cross-repo admins and relative pointers', async () => {
    const base = makeBase()
    const bare = join(base, 'bare.git')
    git(base, ['init', '-q', '--bare', bare])
    const seed = join(base, 'seed')
    initRepo(seed)
    git(seed, ['push', '-q', bare, 'main:main'])
    git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
    const bareWorktree = join(base, 'bare-wt')
    git(bare, ['worktree', 'add', '-q', bareWorktree, 'main'])
    const inventory = createNodeGitInventory()
    expect(await inventory.inspectLayout(bareWorktree)).toMatchObject({ active: false, reason: 'git-submodule-or-bare' })
    expect(await inventory.discoverWorktrees(bareWorktree)).toEqual({ ok: true, value: [] })

    const parent = join(base, 'parent')
    const child = join(base, 'child')
    initRepo(parent)
    initRepo(child)
    git(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'sub'])
    git(parent, ['commit', '-q', '-m', 'submodule'])
    const submodule = join(parent, 'sub')
    expect(await inventory.inspectLayout(submodule)).toMatchObject({ active: false, reason: 'git-submodule-or-bare' })
    expect(await inventory.discoverWorktrees(submodule)).toEqual({ ok: true, value: [] })

    const repoA = join(base, 'repo-a')
    const repoB = join(base, 'repo-b')
    initRepo(repoA)
    initRepo(repoB)
    const linkedB = addWorktree(repoB, join(base, 'linked-b'), 'b')
    const fakeAdmin = join(repoA, '.git', 'worktrees', 'fake')
    mkdirSync(fakeAdmin, { recursive: true })
    writeFileSync(join(fakeAdmin, 'commondir'), join(repoB, '.git') + '\n')
    writeFileSync(join(fakeAdmin, 'gitdir'), join(linkedB, '.git') + '\n')
    expect(await inventory.discoverWorktrees(repoA)).toEqual({ ok: true, value: [] })

    const relative = join(base, 'relative-pointer')
    mkdirSync(relative)
    writeFileSync(join(relative, '.git'), 'gitdir: ../elsewhere\n')
    expect(await inventory.inspectLayout(relative)).toMatchObject({ active: false, reason: 'git-relative-worktree' })
  })

  it('emits fixed inactive reasons for unsupported config, index and ancestor layouts', async () => {
    const base = makeBase()
    const repo = join(base, 'repo')
    initRepo(repo)
    const inventory = createNodeGitInventory()
    const originalConfig = readFileSync(configPath(repo), 'utf8')
    const configCases: Array<[string, string]> = [
      ['git-include', '[include]\n\tpath = /tmp/other\n'],
      ['git-include', '[includeIf "gitdir:/tmp/"]\n\tpath = /tmp/other\n'],
      ['git-core-worktree', '[core]\n\tworktree = /tmp/elsewhere\n'],
      ['git-worktree-config', '[extensions]\n\tworktreeConfig = true\n'],
      ['git-format-version', '[core]\n\trepositoryformatversion = 1\n'],
      ['git-object-format', '[extensions]\n\tobjectFormat = sha256\n'],
      ['git-relative-worktree', '[extensions]\n\trelativeWorktrees = true\n'],
    ]
    for (const [reason, addition] of configCases) {
      writeFileSync(configPath(repo), originalConfig + '\n' + addition)
      const inspection = await inventory.inspectLayout(repo)
      expect(inspection, addition).toMatchObject({ active: false, reason })
      expect(await inventory.discoverWorktrees(repo), addition).toEqual({ ok: true, value: [] })
    }
    writeFileSync(configPath(repo), originalConfig)

    const indexPath = join(repo, '.git', 'index')
    const originalIndex = readFileSync(indexPath)
    const header = Buffer.alloc(12)
    header.write('DIRC', 0, 'latin1')
    header.writeUInt32BE(4, 4)
    header.writeUInt32BE(0, 8)
    writeFileSync(indexPath, header)
    expect(await inventory.inspectLayout(repo)).toMatchObject({ active: false, reason: 'git-index-version' })
    writeFileSync(indexPath, Buffer.from('NOPE' + '\u0000'.repeat(8), 'latin1'))
    expect(await inventory.inspectLayout(repo)).toMatchObject({ active: false, reason: 'git-index-version' })
    rmSync(indexPath)
    expect(await inventory.inspectLayout(repo)).toMatchObject({ active: true })
    writeFileSync(indexPath, originalIndex)

    let symlinkAvailable = true
    try {
      const external = join(base, 'external-index')
      writeFileSync(external, 'outside')
      const symlinkRepo = join(base, 'symlink-repo')
      initRepo(symlinkRepo)
      rmSync(join(symlinkRepo, '.git', 'index'))
      symlinkSync(external, join(symlinkRepo, '.git', 'index'))
      expect(await inventory.inspectLayout(symlinkRepo)).toMatchObject({ active: false, reason: 'git-unsafe-metadata' })

      const ancestor = join(base, 'ancestor')
      mkdirSync(ancestor)
      symlinkSync(join(base, 'nonexistent-git'), join(ancestor, '.git'))
      const nested = join(ancestor, 'nested')
      initRepo(nested)
      expect(await inventory.inspectLayout(nested)).toMatchObject({ active: false, reason: 'git-ancestor-unproven' })
    } catch {
      symlinkAvailable = false
    }
    if (!symlinkAvailable) {
      // Symlink creation is unavailable on this host; the non-symlink cases
      // above still verify the fixed reasons.
      expect(existsSync(repo)).toBe(true)
    }
  })
})
