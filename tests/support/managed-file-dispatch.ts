import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { executeTool } from './tool-executor.ts'
import type { createTestSession } from './session.ts'

const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
function version(path: string) {
  const stat = statSync(path, { bigint: true })
  return FsVersion([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'))
}

type Response = {
  isError?: boolean
  error?: { message?: string; info?: { code?: string } }
  value?: { operations: { status: string; code?: string; changes?: { path: string; after: string }[] }[]; affectedPaths: string[] }
}

// The isolated child alters a real file only after the actual publication resolves.
// No test hook, operation handle or capability is passed to the built adapter.
async function afterPublication<T>(target: string, effect: (stage: string) => void, body: () => Promise<T>,
  method: 'rename' | 'link' = 'rename') {
  const publish = fs[method]
  let count = 0
  fs[method] = async (from, to) => {
    await publish(from, to)
    if (to === target) {
      count++
      effect(dirname(String(from)))
    }
  }
  syncBuiltinESMExports()
  try {
    const result = await body()
    assert.equal(count, 1)
    return result
  } finally {
    fs[method] = publish
    syncBuiltinESMExports()
  }
}

// Both engines stage into a private sibling directory before publishing by
// name. Aborting inside that real mkdir lands the cancellation in-flight yet
// before any effect; the publication rename lands it after the commit.
const isStagingPath = (p: unknown) => typeof p === 'string' && (p.endsWith('.mrw-stage') || p.endsWith('.tmpdir'))
async function abortAtStaging<T>(ctl: AbortController, body: () => Promise<T>) {
  const real = fs.mkdir
  let count = 0
  // Forward every mkdir overload, including the recursive return value.
  fs.mkdir = new Proxy(real, {
    async apply(mkdir, _receiver, args: Parameters<typeof real>) {
      const out = await mkdir(...args)
      if (isStagingPath(args[0])) {
        count++
        ctl.abort()
      }
      return out
    },
  })
  syncBuiltinESMExports()
  try {
    const result = await body()
    assert.equal(count, 1)
    return result
  } finally {
    fs.mkdir = real
    syncBuiltinESMExports()
  }
}

export async function checkManagedFileDispatch(ctx: Context, session: ReturnType<typeof createTestSession>,
  base: string, mode: string, variant: string, execute: (name: string, args: unknown) => Promise<Response>) {
  const mark = (phase: string) => writeFileSync(join(base, 'files-' + mode), phase)
  const root = join(base, 'extra-' + mode)
  const file = join(root, 'source')
  const to = join(root, 'moved')
  const skipped = join(root, 'skipped')
  const read = (path: string) => readFileSync(path, 'utf8')
  const command = async (input: string) => (await ctx.commands.execute({ session } as never,
    '/workspace-folders ' + input, [], AbortSignal.timeout(20_000)))?.result
  const write = (content: string, file_path = file) => execute('write', { file_path, content })
  const patch = (...lines: string[]) => execute('apply_patch', { input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') })
  const move = (source: string, target: string) => ['*** Update File: ' + source, '*** Move to: ' + target, '@@', '-one', '+two']
  if (variant === 'file-cancel') {
    // Deterministic in-flight cancellation. The child aborts the call's own
    // signal from inside the engine's real builtins (staging mkdir before any
    // effect, publication rename after the commit); never a timer.
    const exec = (name: string, args: unknown, signal: AbortSignal) =>
      executeTool(ctx, { callId: randomUUID(), name, args, agent: { session } as never, signal }) as Promise<Response>
    const clean = () => !readdirSync(root).some(isStagingPath)
    const live = (ctl: AbortController) => AbortSignal.any([ctl.signal, AbortSignal.timeout(20_000)])
    const patchIn = (signal: AbortSignal, ...lines: string[]) =>
      exec('apply_patch', { input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') }, signal)
    const seen: Record<string, unknown> = {}
    mark('cancel plugin')
    await ctx.plugin(await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-tool-fs')).href) as never, {
      write: true, read: false, readImage: false, edit: true, applyPatch: true,
    } as never)
    mkdirSync(root, { mode: 0o700 })
    assert.equal((await command('add "' + root + '" --read-write'))?.kind, 'success')
    // A call cancelled before dispatch never reaches the file layer.
    mark('cancel before dispatch')
    const cwBefore = join(root, 'cw-before')
    const before = await exec('write', { file_path: cwBefore, content: 'x' },
      AbortSignal.any([AbortSignal.abort(), AbortSignal.timeout(20_000)]))
    seen.beforeDispatch = before
    assert.equal(before.isError, true)
    assert.equal(existsSync(cwBefore), false)
    // Aborted in-flight before publication: refused, no file, owned staging removed.
    mark('cancel write staging')
    const cwPre = join(root, 'cw-pre')
    let ctl = new AbortController()
    const staging = await abortAtStaging(ctl, () => exec('write', { file_path: cwPre, content: 'gone' }, live(ctl)))
    seen.stagingAbort = staging
    assert.equal(staging.isError, true)
    assert.match(JSON.stringify(staging), /abort|cancel/i)
    assert.equal(existsSync(cwPre), false)
    assert.equal(clean(), true)
    // Aborted in-flight after publication: the committed write stays, staging
    // cleanup still completes, the result reports the cancellation and the
    // effect is never rolled back or replayed.
    mark('cancel write published')
    const cwPost = join(root, 'cw-post')
    ctl = new AbortController()
    const published = await afterPublication(cwPost, () => ctl.abort(),
      () => exec('write', { file_path: cwPost, content: 'committed' }, live(ctl)))
    seen.publishedAbort = published
    assert.equal(published.isError, true)
    assert.match(JSON.stringify(published), /abort|cancel/i)
    assert.equal(read(cwPost), 'committed')
    assert.equal(clean(), true)
    if (mode === 'enhanced' && host('@deepseek-ai/dsh/package.json').version === '0.2.3-alpha.4') {
      // Move aborted while staging its destination: nothing published, source
      // untouched, staging removed.
      mark('cancel move staging')
      const ms = join(root, 'cm-pre-src')
      const md = join(root, 'cm-pre-dst')
      writeFileSync(ms, 'one\n')
      ctl = new AbortController()
      const mpre = await abortAtStaging(ctl, () => patchIn(live(ctl), ...move(ms, md)))
      seen.moveStagingAbort = mpre
      assert.equal(mpre.isError, true)
      assert.match(JSON.stringify(mpre), /abort|cancel/i)
      assert.equal(read(ms), 'one\n')
      assert.equal(existsSync(md), false)
      assert.equal(clean(), true)
      // Move aborted after the destination published: the contract still
      // finishes the source recheck and deletion, the destination keeps its
      // committed content, no later admission runs and the result is not
      // rendered 'unknown' — it reports the cancellation.
      mark('cancel move published')
      const ps = join(root, 'cm-post-src')
      const pd = join(root, 'cm-post-dst')
      const sk = join(root, 'cm-post-skip')
      writeFileSync(ps, 'one\n')
      ctl = new AbortController()
      const mpost = await afterPublication(pd, () => ctl.abort(),
        () => patchIn(live(ctl), ...move(ps, pd), '*** Add File: ' + sk, '+bad'))
      seen.movePublishedAbort = mpost
      assert.equal(mpost.isError, true)
      assert.match(JSON.stringify(mpost), /abort|cancel/i)
      assert.equal(read(pd), 'two\n')
      assert.equal(existsSync(ps), false)
      assert.equal(existsSync(sk), false)
      assert.equal(clean(), true)
    }
    // A later call on a fresh signal dispatches normally: the cancelled
    // frames were retired and cannot leak into the next admission.
    mark('cancel recovery')
    const cwRec = join(root, 'cw-recovered')
    const recovered = await exec('write', { file_path: cwRec, content: 'alive' }, AbortSignal.timeout(20_000))
    seen.recovery = recovered
    assert.equal(recovered.isError, false)
    assert.equal(read(cwRec), 'alive')
    writeFileSync(join(base, 'cancel-' + mode + '.json'), JSON.stringify(seen, null, 1))
    mark('complete')
    return
  }
  if (variant === 'file-edit' || variant === 'file-concurrent') {
    const clean = (dir = root) => !readdirSync(dir).some(isStagingPath)
    const edit = (file_path: string, old_string: string, new_string: string, replace_all?: boolean) =>
      execute('edit', { file_path, old_string, new_string, ...(replace_all === undefined ? {} : { replace_all }) })
    mark('edit plugin')
    await ctx.plugin(await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-tool-fs')).href) as never, {
      write: true, read: false, readImage: false, edit: true, applyPatch: true,
    } as never)
    mkdirSync(root, { mode: 0o700 })
    assert.equal((await command('add "' + root + '" --read-write'))?.kind, 'success')

    const release = host('@deepseek-ai/dsh/package.json').version
    assert.ok(release === '0.2.2-rc.5' || release === '0.2.3-alpha.4')
    const writeOnly = release === '0.2.2-rc.5'
    if (variant === 'file-concurrent') {
      const mutate = (path: string, before: string, after: string) =>
        writeOnly ? write(after + '\n', path) : edit(path, before, after)
      const pinned = new Map<string, ReturnType<typeof version>>()
      const off = writeOnly
        ? ctx.on('fs/write-intent', async (target, _actor, next) => {
          const observed = pinned.get(basename(target.displayPath))
          return observed === undefined ? next() : { kind: 'replaceIfVersion' as const, version: observed }
        })
        : ctx.on('fs/edit-intent', async (target, _actor, next) => {
          const observed = pinned.get(basename(target.displayPath))
          return observed === undefined ? next() : { version: observed }
        })
      try {
        mark('concurrent independent edits')
        const files = ['A', 'B'].map(label => {
          const path = join(root, 'cc-' + label.toLowerCase())
          writeFileSync(path, label + '0\n')
          pinned.set(basename(path), version(path))
          return { path, label }
        })
        const results = await Promise.all(files.map(({ path, label }) => mutate(path, label + '0', label + '1')))
        for (const [index, { path, label }] of files.entries()) {
          assert.equal(results[index]?.isError, false)
          assert.equal(read(path), label + '1\n')
        }
        assert.equal(clean(), true)

        // Both contenders use the same observed version, regardless of scheduling.
        mark('concurrent same-target stale')
        const shared = join(root, 'cc-shared')
        writeFileSync(shared, 's0\n')
        pinned.set(basename(shared), version(shared))
        const edits = ['W1', 'W2']
        const race = await Promise.all(edits.map(value => mutate(shared, 's0', value)))
        const winner = race.findIndex(result => result.isError === false)
        assert.notEqual(winner, -1)
        const loser = race[1 - winner]
        assert.equal(loser?.isError, true)
        assert.equal(loser.error?.info?.code, 'FS_STALE_VERSION')
        assert.equal(read(shared), edits[winner] + '\n')
        assert.equal(clean(), true)

        mark('concurrent recovery')
        pinned.set(basename(shared), version(shared))
        assert.equal((await mutate(shared, read(shared).trim(), 'recovered')).isError, false)
        assert.equal(read(shared), 'recovered\n')
        assert.equal(clean(), true)
      } finally { off() }
      mark('complete')
      return
    }

    mark('edit literal')
    const literal = join(root, 'ed-literal')
    writeFileSync(literal, 'alpha beta gamma\n')
    if (writeOnly) {
      // rc.5 admits write only. Reject the edit before the tool samples intent.
      let entered = false
      const off = ctx.on('fs/edit-intent', async () => { entered = true; return undefined })
      try {
        const denied = await edit(literal, 'beta', 'BETA')
        assert.equal(denied.isError, true)
        assert.equal(denied.error?.message, 'native-contract-unsupported')
        assert.equal(entered, false)
        assert.equal(read(literal), 'alpha beta gamma\n')
        assert.equal(clean(), true)
      } finally { off() }
      mark('complete')
      return
    }
    const replaced = await edit(literal, 'beta', 'BETA')
    assert.equal(replaced.isError, false)
    assert.equal(read(literal), 'alpha BETA gamma\n')
    assert.equal(clean(), true)
    mark('edit absent match')
    const absent = await edit(literal, 'zzz', 'q')
    assert.equal(absent.isError, true)
    assert.equal(absent.error?.info?.code, 'FS_EDIT_NOT_FOUND')
    assert.equal(read(literal), 'alpha BETA gamma\n')
    assert.equal(clean(), true)
    mark('edit ambiguous')
    const ambig = join(root, 'ed-ambig')
    writeFileSync(ambig, 'x y x\n')
    const ambiguous = await edit(ambig, 'x', 'z')
    assert.equal(ambiguous.isError, true)
    assert.equal(ambiguous.error?.info?.code, 'FS_AMBIGUOUS_EDIT')
    assert.equal(read(ambig), 'x y x\n')
    const replacedAll = await edit(ambig, 'x', 'z', true)
    assert.equal(replacedAll.isError, false)
    assert.equal(read(ambig), 'z y z\n')
    assert.equal(clean(), true)
    mark('edit stale version')
    const guarded = join(root, 'ed-guarded')
    writeFileSync(guarded, 'v1\n')
    const stale = version(guarded)
    writeFileSync(guarded, 'v1\nv2\n')
    const offStale = ctx.on('fs/edit-intent', async () => ({ version: stale }))
    try {
      const denied = await edit(guarded, 'v1', 'V1')
      assert.equal(denied.isError, true)
      assert.equal(denied.error?.info?.code, 'FS_STALE_VERSION')
      assert.equal(read(guarded), 'v1\nv2\n')
    } finally { offStale() }
    const current = version(guarded)
    const offFresh = ctx.on('fs/edit-intent', async () => ({ version: current }))
    try {
      const allowed = await edit(guarded, 'v1', 'V1')
      assert.equal(allowed.isError, false)
      assert.equal(read(guarded), 'V1\nv2\n')
    } finally { offFresh() }
    assert.equal(clean(), true)
    if (process.platform !== 'win32') {
      mark('edit preserves mode')
      const priv = join(root, 'ed-mode')
      writeFileSync(priv, 'keep\n')
      chmodSync(priv, 0o640)
      assert.equal(statSync(priv).mode & 0o777, 0o640)
      const edited = await edit(priv, 'keep', 'kept')
      assert.equal(edited.isError, false)
      assert.equal(read(priv), 'kept\n')
      assert.equal(statSync(priv).mode & 0o777, 0o640)
      assert.equal(clean(), true)
    }
    mark('edit crlf')
    const crlf = join(root, 'ed-crlf')
    writeFileSync(crlf, 'a\r\nb\r\n')
    const crlfEdited = await edit(crlf, 'b', 'B')
    assert.equal(crlfEdited.isError, false)
    assert.equal(read(crlf), 'a\r\nB\r\n')
    assert.equal(clean(), true)
    mark('edit outside roots')
    const escaped = join(base, 'escaped-' + mode)
    writeFileSync(escaped, 'x\n')
    const deniedOutside = await edit(escaped, 'x', 'y')
    assert.equal(deniedOutside.isError, true)
    assert.equal(deniedOutside.error?.message, 'admission-denied')
    assert.equal(read(escaped), 'x\n')
    assert.equal(clean(), true)
    mark('nested parents')
    const nested = join(root, 'deep', 'nested')
    const leaf = join(nested, 'leaf')
    const created = await write('deep\n', leaf)
    assert.equal(created.isError, false)
    assert.equal(read(leaf), 'deep\n')
    assert.equal(statSync(nested).isDirectory(), true)
    assert.equal(clean(), true)
    assert.equal(clean(nested), true)
    mark('complete')
    return
  }
  mark('foreign tool')
  let entered = false
  const dispose = ctx.tools.register({
    name: 'write', description: 'Foreign definition', parameters: { file_path: { type: 'string' }, content: { type: 'string' } },
    output: { schema: { type: 'object', properties: {} }, render: () => [] },
    async execute() { entered = true; return {} },
  } as never)
  try {
    assert.equal((await write('forged', join(base, 'primary', 'forged'))).isError, true)
    assert.equal(entered, false)
  } finally { dispose() }
  mark('registration')
  await ctx.plugin(await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-tool-fs')).href) as never, {
    write: true, read: false, readImage: false, edit: true, applyPatch: true,
  } as never)
  mkdirSync(root, { mode: 0o700 })
  assert.equal((await command('add "' + root + '" --read-write'))?.kind, 'success')
  mark('replaced registered body')
  const tool = ctx.tools.get('write')!
  const originalBody = tool.execute
  try {
    Object.assign(tool, { async execute() { entered = true; return {} } })
    assert.equal((await write('forged')).isError, true)
    assert.equal(entered, false)
    assert.equal(existsSync(file), false)
  } finally { Object.assign(tool, { execute: originalBody }) }
  mark('write')
  assert.equal((await write('first')).isError, false)
  const observed = version(file)
  const removeIntent = ctx.on('fs/write-intent', () => ({ kind: 'replaceIfVersion' as const, version: observed }))
  try {
    mark('observed replacement')
    assert.equal((await write('one\n')).isError, false)
    assert.equal((await write('stale')).isError, true)
    assert.equal(read(file), 'one\n')
  } finally { removeIntent() }
  mark('invalid intent')
  const malformed = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const, version: observed }))
  try {
    const target = join(root, 'malformed')
    assert.equal((await write('invalid', target)).isError, true)
    assert.equal(existsSync(target), false)
  } finally { malformed() }
  if (host('@deepseek-ai/dsh/package.json').version !== '0.2.3-alpha.4' || mode === 'native' || variant === 'file-no-move') {
    mark('unsupported move')
    let reached = false
    const off = ctx.on('fs/edit-intent', () => { reached = true; return undefined })
    try {
      assert.equal((await patch(...move(file, to))).isError, true)
      assert.equal(reached, false)
      assert.equal(existsSync(to), false)
      assert.equal(read(file), 'one\n')
    } finally { off() }
  }
  if (host('@deepseek-ai/dsh/package.json').version === '0.2.3-alpha.4' && variant === 'file-effects') {
    const other = join(root, 'other')
    const add = ['*** Add File: ' + other, '+one']
    const update = ['*** Update File: ' + other, '@@', '-one', '+two']
    mark('preflight')
    assert.equal((await patch(...add, '*** Update File: ' + file, '@@', '-absent', '+two')).isError, true)
    assert.equal(existsSync(other), false)
    mark('add / update / delete')
    assert.equal((await patch(...add)).isError, false)
    assert.equal((await patch(...update)).isError, false)
    assert.equal(read(other), 'two\n')
    const del = ['*** Delete File: ' + other]
    const original = version(other)
    let calls = 0
    const changed = ctx.on('fs/delete-intent', () => ++calls === 1 ? { version: original } : undefined)
    try {
      mark('partial commit')
      const partial = await patch('*** Add File: ' + join(root, 'partial'), '+old', ...del, '*** Add File: ' + skipped, '+bad')
      assert.deepEqual(partial.value?.operations.map(op => op.status), ['completed', 'failed', 'skipped'])
      assert.equal(partial.value?.operations[1]?.code, 'FS_STALE_VERSION')
      assert.equal(read(other), 'two\n')
      assert.equal(existsSync(skipped), false)
    } finally { changed() }
    assert.equal((await patch(...del)).isError, false)
    assert.equal(existsSync(other), false)
    if (mode === 'enhanced') {
      mark('exclusive move conflict')
      writeFileSync(to, 'old')
      const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
      try {
        assert.equal((await patch(...move(file, to))).isError, true)
        assert.equal(read(file), 'one\n')
        assert.equal(read(to), 'old')
      } finally { exclusive() }
      for (const endpoint of ['source', 'destination']) {
        mark('lost ' + endpoint + ' condition')
        const original = version(endpoint === 'source' ? file : to)
        let attempts = 0
        const off = endpoint === 'source'
          ? ctx.on('fs/edit-intent', () => ++attempts === 1 ? { version: original } : undefined)
          : ctx.on('fs/write-intent', () => ++attempts === 1 ? { kind: 'replaceIfVersion' as const, version: original } : undefined)
        try {
          assert.equal((await patch(...move(file, to))).isError, true)
          assert.equal(attempts, 2)
          assert.equal(read(file), 'one\n')
          assert.equal(read(to), 'old')
        } finally { off() }
      }
      mark('both move conditions')
      const before = version(to)
      const src = version(file)
      const source = ctx.on('fs/edit-intent', () => ({ version: src }))
      const dest = ctx.on('fs/write-intent', () => ({ kind: 'replaceIfVersion' as const, version: before }))
      try {
        const moved = await patch(...move(file, to))
        assert.equal(moved.value?.operations[0]?.status, 'completed')
        assert.equal(existsSync(file), false)
        assert.equal(read(to), 'two\n')
      } finally { source(); dest() }
      for (const kind of ['kept', 'lost']) {
        mark(kind)
        const from = join(root, kind)
        const target = from + '-dest'
        writeFileSync(from, 'one\n')
        const result = await afterPublication(target, () => {
          if (kind === 'kept') writeFileSync(from, 'external\n')
          else unlinkSync(from)
        }, () => patch(...move(from, target), '*** Add File: ' + skipped, '+bad'))
        const op = result.value?.operations[0]
        assert.equal(op?.status, kind === 'kept' ? 'failed' : 'unknown')
        assert.equal(op?.code, kind === 'kept' ? 'FS_STALE_VERSION' : 'FS_NOT_FOUND')
        assert.deepEqual(op?.changes, [{ path: target, before: null, after: 'two\n' }])
        assert.deepEqual(result.value?.affectedPaths, [target])
        assert.equal(result.value?.operations[1]?.status, 'skipped')
        assert.equal(existsSync(skipped), false)
      }
      mark('residue')
      const path = join(root, 'residue')
      let foreign = ''
      const written = await afterPublication(path, stage => {
        foreign = join(stage, 'foreign')
        writeFileSync(foreign, 'untouched')
      }, () => write('published', path))
      assert.equal(written.isError, false)
      assert.equal(read(path), 'published')
      assert.equal(read(foreign), 'untouched')
      assert.ok(JSON.stringify(written).includes('Staging residue retained'))
      mark('uncertain exclusive publication')
      const uncertain = join(root, 'uncertain')
      const createOnly = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
      try {
        const result = await afterPublication(uncertain, stage => {
          foreign = join(stage, 'foreign')
          writeFileSync(foreign, 'preserved')
          throw Object.assign(new Error('publication acknowledgement lost'), { code: 'EIO' })
        }, () => patch('*** Add File: ' + uncertain, '+once', '*** Add File: ' + skipped, '+bad'), 'link')
        assert.deepEqual(result.value?.operations.map(row => row.status), ['unknown', 'skipped'])
        assert.ok(JSON.stringify(result).includes('Staging residue retained'))
        assert.equal(read(uncertain), 'once\n')
        assert.equal(read(foreign), 'preserved')
        assert.equal(existsSync(skipped), false)
      } finally { createOnly() }
    }
  }
  mark('complete')
}
