import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import type { createTestSession } from './session.ts'

const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
function version(path: string) {
  const stat = statSync(path, { bigint: true })
  return FsVersion([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'))
}

type Response = {
  isError?: boolean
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
