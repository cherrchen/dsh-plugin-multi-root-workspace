/**
 * Integration tests for the S6-5C Worktree feature against real temporary Git
 * repositories and a real temporary sidecar directory.
 *
 * Git subprocesses are used ONLY in this test to construct real repository
 * layouts. The feature itself and its injected inventory port parse metadata
 * directly from the filesystem; the feature never spawns Git.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import type { Id } from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureKey,
  featureOrigin,
  featureScope,
  must,
} from '../support/feature-fixtures.ts'
import {
  WORKTREE_ERROR_CODES,
  WORKTREE_RISK_DISCLOSURES,
  createWorktreesFeature,
  emptyWorktreeSidecarState,
  type WorktreeAddNewInput,
  type WorktreeAddNewResult,
  type WorktreeCandidate,
  type WorktreeCleanupIdentity,
  type WorktreeInventoryPort,
  type WorktreeRegistryMember,
  type WorktreeRegistryPort,
  type WorktreeRemoveExpected,
  type WorktreeRemoveResult,
  type WorktreeRecheckResult,
  type WorktreeSettingsSource,
  type WorktreeSidecarState,
  type WorktreeSidecarStore,
} from '../../packages/features/src/worktrees.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of the test-owned temporary directory.
    }
  }
})

function makeTempRoot(): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-worktree-')))
  tempDirs.push(base)
  return base
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

function commitInitial(cwd: string): void {
  writeFileSync(join(cwd, 'README.md'), '# fixture\n')
  runGit(cwd, ['config', 'user.email', 'worktree-test@example.com'])
  runGit(cwd, ['config', 'user.name', 'Worktree Test'])
  runGit(cwd, ['add', '.'])
  runGit(cwd, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'initial commit'])
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  runGit(dir, ['init', '-b', 'main'])
  commitInitial(dir)
}

type LinkedWorkspace = Readonly<{ main: string; linked: string; other: string }>

function createLinkedWorkspace(root: string): LinkedWorkspace {
  const main = join(root, 'main')
  initRepo(main)
  const linked = join(root, 'linked')
  const other = join(root, 'other')
  runGit(main, ['worktree', 'add', '-b', 'linked-branch', linked])
  runGit(main, ['worktree', 'add', '-b', 'other-branch', other])
  return {
    main: realpathSync.native(main),
    linked: realpathSync.native(linked),
    other: realpathSync.native(other),
  }
}

function createSeparateGitWorkspace(root: string): Readonly<{ main: string; store: string; wt1: string; wt2: string }> {
  const main = join(root, 'separate-main')
  const store = join(root, 'separate-store')
  const wt1 = join(root, 'separate-wt1')
  const wt2 = join(root, 'separate-wt2')
  mkdirSync(main, { recursive: true })
  runGit(main, ['init', '--separate-git-dir', store, '-b', 'main'])
  commitInitial(main)
  runGit(main, ['worktree', 'add', '-b', 'sep-wt1', wt1])
  runGit(main, ['worktree', 'add', '-b', 'sep-wt2', wt2])
  return {
    main: realpathSync.native(main),
    store: realpathSync.native(store),
    wt1: realpathSync.native(wt1),
    wt2: realpathSync.native(wt2),
  }
}

function proofOf(material: unknown): WorktreeCandidate['proof'] {
  const digest = createHash('sha256').update(JSON.stringify(material)).digest('hex')
  return digest as WorktreeCandidate['proof']
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function readGitdirPointer(file: string): string | undefined {
  const text = readText(file)?.trim()
  if (text === undefined || !text.startsWith('gitdir:')) return undefined
  const target = text.slice('gitdir:'.length).trim()
  if (target === '' || target.includes('\0')) return undefined
  return resolve(dirname(file), target)
}

function readAdminGitdirPointer(adminDir: string): string | undefined {
  const text = readText(join(adminDir, 'gitdir'))?.trim()
  if (text === undefined || text === '' || text.includes('\0') || text.startsWith('gitdir:')) return undefined
  return resolve(adminDir, text)
}

function configIsSupported(common: string): string | undefined {
  const text = readText(join(common, 'config'))
  if (text === undefined) return 'the common config is unreadable'
  let section = ''
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      section = line.slice(1, line.indexOf(']')).trim().toLowerCase()
      if (section.startsWith('include') || section.includes('include')) return 'config include is not supported'
      continue
    }
    const equals = line.indexOf('=')
    if (equals < 0) continue
    const key = line.slice(0, equals).trim().toLowerCase()
    const value = line.slice(equals + 1).trim().replace(/^"|"$/gu, '').toLowerCase()
    if (section === 'core') {
      if (key === 'repositoryformatversion' && value !== '0') return 'unsupported repository format version'
      if (key === 'bare' && value === 'true') return 'bare repositories are not supported'
      if (key === 'worktree' && value !== '') return 'non-empty core.worktree is not supported'
      if (key === 'splitindex' && value === 'true') return 'split index is not supported'
      if (key === 'sparsecheckout' && value === 'true') return 'sparse checkout is not supported'
    }
    if (section === 'index' && key === 'sparse' && value === 'true') return 'sparse index is not supported'
    if (section === 'extensions') {
      if ((key === 'worktreeconfig' || key === 'relativeworktrees') && value === 'true') {
        return 'extensions.worktreeConfig/relativeWorktrees are not supported'
      }
      if (key === 'objectformat' && value !== 'sha1') return 'only sha1 repositories are supported'
    }
  }
  for (const alternates of ['objects/info/alternates', 'objects/info/http-alternates']) {
    const content = readText(join(common, alternates))
    if (content !== undefined && content.trim() !== '') return 'alternates are not supported'
  }
  return undefined
}

function validHead(head: string | undefined): head is string {
  if (head === undefined) return false
  const trimmed = head.trim()
  return /^ref: refs\/\S+$/u.test(trimmed) || /^[0-9a-f]{40}$/u.test(trimmed)
}

type ResolvedCheckout = Readonly<{
  shape: 'main' | 'linked'
  root: string
  common: string
  adminId?: string
  adminDir?: string
  adminHead?: string
}>

function resolveCheckout(root: string): Result<ResolvedCheckout> {
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync.native(root)
  } catch {
    return fail(WORKTREE_ERROR_CODES.inactive, 'the checkout root does not exist')
  }
  const dotGit = join(canonicalRoot, '.git')
  let stat
  try {
    stat = lstatSync(dotGit)
  } catch {
    return fail(WORKTREE_ERROR_CODES.inactive, 'the checkout has no .git metadata')
  }
  if (stat.isSymbolicLink()) return fail(WORKTREE_ERROR_CODES.inactive, 'a symlinked .git is not provable')
  if (stat.isDirectory()) {
    let common: string
    try {
      common = realpathSync.native(dotGit)
    } catch {
      return fail(WORKTREE_ERROR_CODES.inactive, 'the common .git directory is unreadable')
    }
    const configError = configIsSupported(common)
    if (configError !== undefined) return fail(WORKTREE_ERROR_CODES.inactive, configError)
    if (!validHead(readText(join(common, 'HEAD')))) return fail(WORKTREE_ERROR_CODES.inactive, 'HEAD is not provable')
    return ok({ shape: 'main', root: canonicalRoot, common })
  }
  if (!stat.isFile()) return fail(WORKTREE_ERROR_CODES.inactive, '.git is neither a directory nor a file')
  const adminTarget = readGitdirPointer(dotGit)
  if (adminTarget === undefined) return fail(WORKTREE_ERROR_CODES.inactive, 'the .git pointer is unreadable')
  let adminDir: string
  let common: string
  try {
    adminDir = realpathSync.native(adminTarget)
    const commondir = readText(join(adminDir, 'commondir'))?.trim()
    if (commondir === undefined || commondir === '') return fail(WORKTREE_ERROR_CODES.inactive, 'admin commondir is missing')
    common = realpathSync.native(resolve(adminDir, commondir))
  } catch {
    return fail(WORKTREE_ERROR_CODES.inactive, 'admin or common metadata is unreadable')
  }
  const configError = configIsSupported(common)
  if (configError !== undefined) return fail(WORKTREE_ERROR_CODES.inactive, configError)
  const adminHead = readText(join(adminDir, 'HEAD'))
  if (!validHead(adminHead)) return fail(WORKTREE_ERROR_CODES.inactive, 'admin HEAD is not provable')
  const backPointer = readAdminGitdirPointer(adminDir)
  if (backPointer === undefined) return fail(WORKTREE_ERROR_CODES.inactive, 'admin gitdir back-pointer is missing')
  try {
    if (realpathSync.native(backPointer) !== realpathSync.native(dotGit)) {
      return fail(WORKTREE_ERROR_CODES.inactive, 'admin gitdir does not point back to this checkout')
    }
    if (realpathSync.native(dirname(adminDir)) !== realpathSync.native(join(common, 'worktrees'))) {
      return fail(WORKTREE_ERROR_CODES.inactive, 'admin is not under the enumerated common')
    }
  } catch {
    return fail(WORKTREE_ERROR_CODES.inactive, 'admin back-pointer cannot be resolved')
  }
  return ok({
    shape: 'linked',
    root: canonicalRoot,
    common,
    adminId: basename(adminDir),
    adminDir,
    adminHead: adminHead.trim(),
  })
}

function enumerateCandidates(primaryRoot: string): Result<readonly WorktreeCandidate[]> {
  const primary = resolveCheckout(primaryRoot)
  if (!primary.ok) return primary
  const info = primary.value
  const candidates: WorktreeCandidate[] = []
  const worktreesDir = join(info.common, 'worktrees')
  if (existsSync(worktreesDir)) {
    let names: string[]
    try {
      names = readdirSync(worktreesDir).filter(Boolean).sort()
    } catch {
      names = []
    }
    for (const name of names) {
      if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) continue
      const adminDir = join(worktreesDir, name)
      try {
        const entry = lstatSync(adminDir)
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      } catch {
        continue
      }
      const target = readAdminGitdirPointer(adminDir)
      if (target === undefined || basename(target) !== '.git') continue
      let checkoutRoot: string
      try {
        checkoutRoot = realpathSync.native(dirname(target))
      } catch {
        continue
      }
      const resolved = resolveCheckout(checkoutRoot)
      if (!resolved.ok || resolved.value.shape !== 'linked') continue
      if (resolved.value.common !== info.common) continue
      if (resolved.value.adminDir !== realpathSync.native(adminDir)) continue
      if (resolved.value.adminId !== name) continue
      const adminHead = resolved.value.adminHead ?? ''
      const branch = readText(join(resolved.value.adminDir ?? '', 'HEAD'))?.trim().startsWith('ref:')
        ? readText(join(resolved.value.adminDir ?? '', 'HEAD'))?.trim()
        : undefined
      const proof = proofOf({
        kind: 'B',
        path: checkoutRoot,
        common: info.common,
        adminId: name,
        adminHead,
      })
      candidates.push({
        id: `B:${name}`,
        kind: 'B',
        path: checkoutRoot,
        canonicalPath: checkoutRoot,
        proof,
        common: info.common,
        access: 'inherit',
        ambiguousPath: false,
        adminId: name,
        adminGitdir: resolved.value.adminDir,
        adminHead,
        ...(branch === undefined ? {} : { branch }),
      })
    }
  }
  if (info.shape === 'linked' && basename(info.common) === '.git') {
    const mainRoot = dirname(info.common)
    const mainDotGit = join(mainRoot, '.git')
    try {
      const mainStat = lstatSync(mainDotGit)
      if (mainStat.isDirectory() && !mainStat.isSymbolicLink()
        && realpathSync.native(mainDotGit) === info.common) {
        const mainResolved = resolveCheckout(mainRoot)
        if (mainResolved.ok && mainResolved.value.shape === 'main' && mainResolved.value.common === info.common) {
          candidates.push({
            id: `A:${mainRoot}`,
            kind: 'A',
            path: mainRoot,
            canonicalPath: mainRoot,
            proof: proofOf({ kind: 'A', path: mainRoot, common: info.common, main: true }),
            common: info.common,
            access: 'inherit',
            ambiguousPath: true,
            ambiguousLabel: 'The displayed main checkout path may be the parent directory of the Git store.',
          })
        }
      }
    } catch {
      // An unprovable main checkout simply produces no A candidate.
    }
  }
  return ok(candidates)
}

function budgetFailure(budget: Budget): Result<never> | undefined {
  if (budget.signal.aborted) return fail('cancelled', 'cancelled')
  if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'timeout')
  return undefined
}

class RealMetadataInventory implements WorktreeInventoryPort {
  discoverCalls = 0
  recheckCalls = 0
  confirmMissingCalls = 0

  discover(primaryRoot: string, budget: Budget): Result<readonly WorktreeCandidate[]> {
    this.discoverCalls += 1
    const expired = budgetFailure(budget)
    if (expired !== undefined) return expired
    return enumerateCandidates(primaryRoot)
  }

  recheck(primaryRoot: string, candidate: WorktreeCandidate, budget: Budget): Result<WorktreeRecheckResult> {
    this.recheckCalls += 1
    const expired = budgetFailure(budget)
    if (expired !== undefined) return expired
    try {
      lstatSync(candidate.path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return ok('missing')
      return fail('worktree/inaccessible', 'the candidate path cannot be inspected')
    }
    const current = enumerateCandidates(primaryRoot)
    if (!current.ok) return ok('stale')
    const match = current.value.find(item =>
      item.id === candidate.id
      && item.kind === candidate.kind
      && item.path === candidate.path
      && item.canonicalPath === candidate.canonicalPath
      && item.proof === candidate.proof
      && item.common === candidate.common)
    return ok(match === undefined ? 'stale' : 'same')
  }

  confirmMissing(path: string, expectedIdentity: WorktreeCleanupIdentity, budget: Budget): Result<boolean> {
    this.confirmMissingCalls += 1
    const expired = budgetFailure(budget)
    if (expired !== undefined) return expired
    if (expectedIdentity.memberId === '' || expectedIdentity.rootAddedAt === '') {
      return fail(WORKTREE_ERROR_CODES.notEligible, 'cleanup identity is incomplete')
    }
    try {
      lstatSync(path)
      return ok(false)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return ok(true)
      return fail('worktree/inaccessible', 'the path cannot be inspected so missing is not confirmed')
    }
  }
}

class TestRegistryPort implements WorktreeRegistryPort {
  readonly members: WorktreeRegistryMember[] = []
  readonly addNewCalls: WorktreeAddNewInput[] = []
  readonly removeTrackedCalls: Array<{ memberId: Id; expected: WorktreeRemoveExpected }> = []
  private sequence = 0

  seed(member: WorktreeRegistryMember): void {
    this.members.push(member)
  }

  list(): Result<readonly WorktreeRegistryMember[]> {
    return ok([...this.members])
  }

  addNew(_origin: OriginRef, candidate: WorktreeAddNewInput, _budget: Budget): Result<WorktreeAddNewResult> {
    this.addNewCalls.push(candidate)
    if (this.members.some(member => member.path === candidate.path)) {
      return ok({ status: 'not-eligible', reason: 'duplicate path' })
    }
    this.sequence += 1
    const memberId = `root-${this.sequence}` as Id
    const addedAt = `added-${this.sequence}`
    this.members.push({ id: memberId, path: candidate.path, access: candidate.access, addedAt })
    return ok({ status: 'added', memberId, rootAddedAt: addedAt })
  }

  removeTracked(
    _origin: OriginRef,
    memberId: Id,
    expected: WorktreeRemoveExpected,
    _budget: Budget,
  ): Result<WorktreeRemoveResult> {
    this.removeTrackedCalls.push({ memberId, expected })
    const index = this.members.findIndex(member => member.id === memberId)
    if (index < 0) return ok({ status: 'not-eligible', reason: 'not registered' })
    const member = this.members[index]!
    if (member.path !== expected.path || member.addedAt !== expected.rootAddedAt) {
      return ok({ status: 'not-eligible', reason: 'identity changed' })
    }
    this.members.splice(index, 1)
    return ok({ status: 'removed' })
  }
}

type FileSidecarStore = WorktreeSidecarStore & Readonly<{
  fileFor(primaryKey: string): string
  writes: number
  reads: number
}>

function createFileSidecarStore(directory: string): FileSidecarStore {
  let writes = 0
  let reads = 0
  const fileFor = (primaryKey: string): string =>
    join(directory, `${createHash('sha256').update(primaryKey).digest('hex')}.json`)
  const store: FileSidecarStore = {
    fileFor,
    get writes() { return writes },
    get reads() { return reads },
    read(primaryKey: string): Result<WorktreeSidecarState> {
      reads += 1
      const text = readText(fileFor(primaryKey))
      if (text === undefined) return ok(emptyWorktreeSidecarState())
      try {
        const value = JSON.parse(text) as WorktreeSidecarState
        if (typeof value !== 'object' || value === null || !Array.isArray(value.tracked)) {
          return fail('worktree/sidecar-invalid', 'the sidecar file has an invalid shape')
        }
        return ok(value)
      } catch {
        return fail('worktree/sidecar-invalid', 'the sidecar file is not JSON')
      }
    },
    write(primaryKey: string, state: WorktreeSidecarState): Result<true> {
      writes += 1
      mkdirSync(directory, { recursive: true })
      writeFileSync(fileFor(primaryKey), JSON.stringify(state), 'utf8')
      return ok(true)
    },
  }
  return store
}

function createFileSidecarStoreWithDir(root: string): FileSidecarStore {
  return createFileSidecarStore(join(root, 'sidecar'))
}

type IntegrationHarness = Readonly<{
  feature: ReturnType<typeof createWorktreesFeature>
  gate: ReturnType<typeof createTestFeatureGate>
  inventory: RealMetadataInventory
  registry: TestRegistryPort
  sidecar: FileSidecarStore
  primaryRoot: string
  origin: OriginRef
  setEnabled(value: boolean): void
}>

function createIntegrationHarness(options: Readonly<{
  root: string
  primaryRoot: string
  sessionMode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  sessionId?: string
  epoch?: string
}>): IntegrationHarness {
  const origin = featureOrigin({
    session: options.sessionId ?? 'session-real',
    epoch: options.epoch ?? 'epoch-real',
    hostRun: 'run-real',
  })
  const primaryRoot = realpathSync.native(options.primaryRoot)
  const scope = featureScope({
    origin,
    primaryRoot,
    sessionMode: options.sessionMode ?? 'workspace-write',
    mode: 'native',
    key: featureKey(primaryRoot),
  })
  const gate = createTestFeatureGate(scope)
  const inventory = new RealMetadataInventory()
  const registry = new TestRegistryPort()
  const sidecar = createFileSidecarStoreWithDir(options.root)
  let enabled = true
  const settings: WorktreeSettingsSource = {
    enabled: () => enabled,
  }
  const feature = createWorktreesFeature({
    gate,
    inventory,
    registry,
    sidecar,
    settings,
  })
  return {
    feature,
    gate,
    inventory,
    registry,
    sidecar,
    primaryRoot,
    origin,
    setEnabled(value: boolean) {
      enabled = value
      feature.syncSettings()
    },
  }
}

async function activateReal(
  harness: IntegrationHarness,
  options: Readonly<{ fresh?: boolean; sessionMode?: 'read-only' | 'workspace-write' | 'danger-full-access'; origin?: OriginRef }> = {},
) {
  const origin = options.origin ?? harness.origin
  const scope = harness.gate.state.scope
  return await harness.feature.activate({
    origin,
    sessionId: origin.session,
    sessionEpoch: origin.epoch,
    effectiveCwd: scope.effectiveCwd,
    mode: scope.mode,
    sessionMode: options.sessionMode ?? scope.sessionMode,
    budget: featureBudget(),
    ...(options.fresh === undefined ? {} : { fresh: options.fresh }),
  })
}

function contextFor(harness: IntegrationHarness, origin = harness.origin) {
  const scope = harness.gate.state.scope
  return {
    origin,
    sessionId: origin.session,
    sessionEpoch: origin.epoch,
    effectiveCwd: scope.effectiveCwd,
    mode: scope.mode,
    sessionMode: scope.sessionMode,
    budget: featureBudget(),
  }
}

describe('S6-5C Worktree integration (real Git metadata and file sidecar)', () => {
  it('runs the real linked-worktree journey: passive discovery, Toast view, confirmation, explicit registration and tracked sidecar', async () => {
    const root = makeTempRoot()
    const workspace = createLinkedWorkspace(root)
    const harness = createIntegrationHarness({ root, primaryRoot: workspace.linked })

    const view = must(await activateReal(harness, { fresh: true }))
    expect(harness.inventory.discoverCalls).toBe(1)
    expect(harness.registry.addNewCalls).toHaveLength(0)
    expect(harness.registry.members).toHaveLength(0)
    expect(harness.sidecar.writes).toBe(0)
    expect(view.status).toBe('active')
    expect(view.prompts.map(prompt => prompt.kind).sort()).toEqual(['A', 'B'])
    const aPrompt = view.prompts.find(prompt => prompt.kind === 'A')!
    const bPrompt = view.prompts.find(prompt => prompt.kind === 'B')!
    expect(aPrompt.path).toBe(workspace.main)
    expect(aPrompt.ambiguousPath).toBe(true)
    expect(aPrompt.disclosures).toContain(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
    expect(aPrompt.effectiveAccess).toBe('read-write')
    expect(bPrompt.path).toBe(workspace.other)
    expect(bPrompt.disclosures).toEqual([])
    expect(bPrompt.access).toBe('inherit')
    expect(bPrompt.effectiveAccess).toBe('read-write')

    const confirmation = must(await harness.feature.openConfirmation({
      ...contextFor(harness),
      promptIds: [aPrompt.id, bPrompt.id],
    }))
    expect(confirmation.rows).toHaveLength(2)
    expect(confirmation.rows.every(row => row.accessOptions.includes('read-only'))).toBe(true)
    expect(confirmation.disclosures).toContain(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
    expect(harness.registry.addNewCalls).toHaveLength(0)
    expect(harness.sidecar.writes).toBe(0)

    const resolved = must(await harness.feature.resolve({
      ...contextFor(harness),
      promptIds: [aPrompt.id, bPrompt.id],
      action: 'add',
      accesses: [
        { id: aPrompt.id, access: 'inherit' },
        { id: bPrompt.id, access: 'read-write' },
      ],
    }))
    expect(resolved.resolved).toHaveLength(2)
    expect(resolved.skipped).toEqual([])
    expect(harness.registry.addNewCalls.map(call => call.path).sort()).toEqual([workspace.main, workspace.other].sort())
    expect(harness.registry.members.map(member => member.path).sort()).toEqual([workspace.main, workspace.other].sort())
    const bMember = harness.registry.members.find(member => member.path === workspace.other)!
    expect(bMember.access).toBe('read-write')
    expect(harness.sidecar.writes).toBe(1)
    const sidecarFile = harness.sidecar.fileFor(harness.primaryRoot)
    expect(existsSync(sidecarFile)).toBe(true)
    const persisted = JSON.parse(readFileSync(sidecarFile, 'utf8')) as WorktreeSidecarState
    expect(persisted.tracked).toHaveLength(2)
    const trackedB = persisted.tracked.find(record => record.kind === 'B')!
    const trackedA = persisted.tracked.find(record => record.kind === 'A')!
    expect(trackedB.memberId).toBe(bMember.id)
    expect(trackedB.path).toBe(workspace.other)
    expect(trackedB.rootAddedAt).toBe(bMember.addedAt)
    expect(trackedB.access).toBe('read-write')
    expect(trackedB.proof).toMatch(/^[0-9a-f]{64}$/u)
    expect(trackedA.memberId).toBeDefined()
    expect(trackedA.kind).toBe('A')

    const otherSessionOrigin = featureOrigin({ session: 'session-other', epoch: 'epoch-other', hostRun: 'run-real' })
    const visibleToOtherSession = must(await harness.registry.list(otherSessionOrigin, featureBudget()))
    expect(visibleToOtherSession.map(member => member.path).sort()).toEqual([workspace.main, workspace.other].sort())
    expect(visibleToOtherSession.find(member => member.path === workspace.other)!.access).toBe('read-write')
    expect(harness.sidecar.fileFor(harness.primaryRoot)).toBe(sidecarFile)
  })

  it('produces B candidates but never an A main-checkout candidate for a linked checkout derived from --separate-git-dir', async () => {
    const root = makeTempRoot()
    const workspace = createSeparateGitWorkspace(root)
    const harness = createIntegrationHarness({ root, primaryRoot: workspace.wt1 })
    const view = must(await activateReal(harness, { fresh: true }))
    expect(view.status).toBe('active')
    expect(view.prompts.map(prompt => prompt.kind)).toEqual(['B'])
    expect(view.prompts[0]!.path).toBe(workspace.wt2)
    expect(view.prompts[0]!.ambiguousPath).toBe(false)
    expect(view.prompts[0]!.disclosures).toEqual([])
    expect(harness.registry.addNewCalls).toHaveLength(0)
    expect(harness.sidecar.writes).toBe(0)
  })

  it('re-checks real metadata and skips a corrupted worktree as prompt-stale while the remaining candidate registers', async () => {
    const root = makeTempRoot()
    const workspace = createLinkedWorkspace(root)
    const third = join(root, 'third')
    runGit(workspace.main, ['worktree', 'add', '-b', 'third-branch', third])
    const thirdCanonical = realpathSync.native(third)
    const harness = createIntegrationHarness({ root, primaryRoot: workspace.linked })
    const view = must(await activateReal(harness, { fresh: true }))
    const bPrompts = view.prompts.filter(prompt => prompt.kind === 'B')
    expect(bPrompts).toHaveLength(2)
    const corrupted = bPrompts.find(prompt => prompt.path === workspace.other)!
    const healthy = bPrompts.find(prompt => prompt.path === thirdCanonical)!
    const otherDotGit = join(workspace.other, '.git')
    const pointerText = readFileSync(otherDotGit, 'utf8')
    const adminDir = resolve(dirname(otherDotGit), pointerText.slice('gitdir:'.length).trim())
    writeFileSync(join(adminDir, 'gitdir'), '/definitely/missing/admin\n', 'utf8')

    const result = must(await harness.feature.resolve({
      ...contextFor(harness),
      promptIds: [corrupted.id, healthy.id],
      action: 'add',
    }))
    expect(result.skipped).toEqual([{ id: corrupted.id, code: WORKTREE_ERROR_CODES.promptStale }])
    expect(result.resolved).toHaveLength(1)
    expect(result.resolved[0]!.status).toBe('added')
    expect(harness.registry.members.map(member => member.path)).toEqual([thirdCanonical])
    expect(harness.registry.addNewCalls.map(call => call.path)).toEqual([thirdCanonical])
    const persisted = JSON.parse(readFileSync(harness.sidecar.fileFor(harness.primaryRoot), 'utf8')) as WorktreeSidecarState
    expect(persisted.tracked.map(record => record.path)).toEqual([thirdCanonical])
  })

  it('limits cleanup to a tracked B root whose path is confirmed missing: A and manual roots stay, disclosure is present and cleanup is idempotent', async () => {
    const root = makeTempRoot()
    const workspace = createLinkedWorkspace(root)
    const harness = createIntegrationHarness({ root, primaryRoot: workspace.linked })
    const view = must(await activateReal(harness, { fresh: true }))
    const aPrompt = view.prompts.find(prompt => prompt.kind === 'A')!
    const bPrompt = view.prompts.find(prompt => prompt.kind === 'B')!
    const added = must(await harness.feature.resolve({
      ...contextFor(harness),
      promptIds: [aPrompt.id, bPrompt.id],
      action: 'add',
    }))
    expect(added.resolved).toHaveLength(2)
    const aMember = harness.registry.members.find(member => member.path === workspace.main)!
    const bMember = harness.registry.members.find(member => member.path === workspace.other)!
    const manualMember: WorktreeRegistryMember = {
      id: 'manual-root' as Id,
      path: join(root, 'manual-root'),
      access: 'inherit',
      addedAt: 'manual-added',
    }
    harness.registry.seed(manualMember)

    rmSync(workspace.other, { recursive: true, force: true })
    const plan = must(await harness.feature.cleanupPlan(contextFor(harness)))
    expect(plan.disclosure).toBe(WORKTREE_RISK_DISCLOSURES.pathReuse)
    expect(plan.disclosures).toEqual([WORKTREE_RISK_DISCLOSURES.pathReuse])
    expect(plan.entries.map(entry => entry.memberId)).toEqual([bMember.id])
    expect(plan.entries[0]!.eligible).toBe(true)
    expect(plan.eligibleRootIds).toEqual([bMember.id])
    expect(harness.registry.removeTrackedCalls).toHaveLength(0)

    const cleanup = must(await harness.feature.cleanup({
      ...contextFor(harness),
      rootIds: [aMember.id, bMember.id, manualMember.id, 'unknown-root'],
    }))
    expect(cleanup.removed).toEqual([bMember.id])
    expect(cleanup.skipped).toEqual([
      { rootId: aMember.id, code: WORKTREE_ERROR_CODES.notEligible },
      { rootId: manualMember.id, code: WORKTREE_ERROR_CODES.notEligible },
      { rootId: 'unknown-root', code: WORKTREE_ERROR_CODES.notEligible },
    ])
    expect(cleanup.disclosure).toBe(WORKTREE_RISK_DISCLOSURES.pathReuse)
    expect(harness.registry.removeTrackedCalls).toHaveLength(1)
    expect(harness.registry.removeTrackedCalls[0]).toMatchObject({
      memberId: bMember.id,
      expected: { path: workspace.other, rootAddedAt: bMember.addedAt },
    })
    expect(harness.registry.members.map(member => member.id)).toEqual([aMember.id, manualMember.id])
    const persisted = JSON.parse(readFileSync(harness.sidecar.fileFor(harness.primaryRoot), 'utf8')) as WorktreeSidecarState
    expect(persisted.tracked.map(record => record.memberId)).toEqual([aMember.id])
    expect(existsSync(workspace.other)).toBe(false)

    const again = must(await harness.feature.cleanup({
      ...contextFor(harness),
      rootIds: [bMember.id],
    }))
    expect(again.removed).toEqual([])
    expect(again.skipped).toEqual([{ rootId: bMember.id, code: WORKTREE_ERROR_CODES.notEligible }])
    expect(harness.registry.removeTrackedCalls).toHaveLength(1)
  })

  it('disable stops live actions and preserves sidecar decisions; re-enable re-probes with new prompt ids and keeps cleanup tracking', async () => {
    const root = makeTempRoot()
    const workspace = createLinkedWorkspace(root)
    const harness = createIntegrationHarness({ root, primaryRoot: workspace.linked })
    const view = must(await activateReal(harness, { fresh: true }))
    const bPrompt = view.prompts.find(prompt => prompt.kind === 'B')!
    const added = must(await harness.feature.resolve({
      ...contextFor(harness),
      promptIds: [bPrompt.id],
      action: 'add',
    }))
    expect(added.resolved).toHaveLength(1)
    const member = harness.registry.members.find(entry => entry.path === workspace.other)!
    const sidecarFile = harness.sidecar.fileFor(harness.primaryRoot)
    const beforeDisable = readFileSync(sidecarFile, 'utf8')
    const writesBefore = harness.sidecar.writes

    harness.setEnabled(false)
    expect(denialCode(await harness.feature.resolve({
      ...contextFor(harness),
      promptIds: [bPrompt.id],
      action: 'add',
    }))).toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(denialCode(await harness.feature.cleanup({
      ...contextFor(harness),
      rootIds: [member.id],
    }))).toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(harness.sidecar.writes).toBe(writesBefore)
    expect(readFileSync(sidecarFile, 'utf8')).toBe(beforeDisable)
    expect(harness.registry.removeTrackedCalls).toHaveLength(0)
    expect(harness.registry.members.map(entry => entry.id)).toContain(member.id)

    harness.setEnabled(true)
    const discoverBefore = harness.inventory.discoverCalls
    const reenabled = must(await activateReal(harness, { fresh: true }))
    expect(harness.inventory.discoverCalls).toBe(discoverBefore + 1)
    expect(reenabled.prompts.length).toBeGreaterThan(0)
    expect(reenabled.prompts.every(prompt => prompt.id !== bPrompt.id)).toBe(true)
    expect(JSON.parse(readFileSync(sidecarFile, 'utf8')).tracked).toHaveLength(1)

    rmSync(workspace.other, { recursive: true, force: true })
    const plan = must(await harness.feature.cleanupPlan(contextFor(harness)))
    expect(plan.eligibleRootIds).toEqual([member.id])
  })

  it('honors read-only and danger-full-access modes against real linked worktrees without auto-adding or writing sidecar', async () => {
    const root = makeTempRoot()
    const workspace = createLinkedWorkspace(root)
    const readOnly = createIntegrationHarness({ root, primaryRoot: workspace.linked, sessionMode: 'read-only' })
    const roView = must(await activateReal(readOnly, { fresh: true }))
    expect(roView.prompts.map(prompt => prompt.kind)).toEqual(['B'])
    expect(roView.prompts[0]!.effectiveAccess).toBe('read-only')
    expect(readOnly.registry.members).toHaveLength(0)
    expect(readOnly.sidecar.writes).toBe(0)

    const danger = createIntegrationHarness({ root, primaryRoot: workspace.linked, sessionMode: 'danger-full-access' })
    const dangerView = must(await activateReal(danger, { fresh: true }))
    expect(dangerView.prompts).toEqual([])
    expect(danger.registry.addNewCalls).toHaveLength(0)
    expect(danger.sidecar.writes).toBe(0)
    expect(existsSync(danger.sidecar.fileFor(danger.primaryRoot))).toBe(false)
  })

  it('treats non-Git directories and unprovable .git metadata as inactive with no prompts, sidecar file or background rechecks', async () => {
    const root = makeTempRoot()
    const nonGit = join(root, 'plain')
    mkdirSync(nonGit, { recursive: true })
    writeFileSync(join(nonGit, 'file.txt'), 'not git\n', 'utf8')
    const nonGitHarness = createIntegrationHarness({ root: join(root, 'sidecar-nongit'), primaryRoot: nonGit })
    const nonGitView = must(await activateReal(nonGitHarness, { fresh: true }))
    expect(nonGitView.status).toBe('inactive')
    expect(nonGitView.prompts).toEqual([])
    expect(nonGitHarness.inventory.discoverCalls).toBe(1)
    expect(nonGitHarness.sidecar.writes).toBe(0)
    expect(existsSync(nonGitHarness.sidecar.fileFor(nonGitHarness.primaryRoot))).toBe(false)
    must(await activateReal(nonGitHarness, { fresh: true }))
    must(await nonGitHarness.feature.list(contextFor(nonGitHarness)))
    must(await nonGitHarness.feature.notify(contextFor(nonGitHarness)))
    must(await nonGitHarness.feature.prompt(contextFor(nonGitHarness)))
    expect(nonGitHarness.inventory.discoverCalls).toBe(1)
    expect(nonGitHarness.registry.addNewCalls).toHaveLength(0)

    const fakeGit = join(root, 'fake-git')
    mkdirSync(fakeGit, { recursive: true })
    writeFileSync(join(fakeGit, '.git'), 'gitdir: /definitely/missing/admin\n', 'utf8')
    const fakeHarness = createIntegrationHarness({ root: join(root, 'sidecar-fake'), primaryRoot: fakeGit })
    const fakeView = must(await activateReal(fakeHarness, { fresh: true }))
    expect(fakeView.status).toBe('inactive')
    expect(fakeView.prompts).toEqual([])
    expect(fakeHarness.inventory.discoverCalls).toBe(1)
    expect(fakeHarness.sidecar.writes).toBe(0)
    expect(existsSync(fakeHarness.sidecar.fileFor(fakeHarness.primaryRoot))).toBe(false)
  })
})
