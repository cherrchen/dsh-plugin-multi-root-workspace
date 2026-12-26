import { randomUUID } from 'node:crypto'
import { executeTool } from './tool-executor.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import type { Context } from '@deepseek-ai/cordis'
import { statSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'

/** Exercise the real tool pipeline, including a swap after dispatch and
 * before the Provider sees the final mutation. No filesystem service mock. */
export async function checkWriteParents(ctx: Context, extra: string,
  write: (file: string, content: string) => Promise<{ isError?: boolean }>) {
  const directory = join(extra, 'nested', 'leaf')
  const target = join(directory, 'created.txt')
  if (existsSync(directory) || (await write(target, 'nested')).isError || readFileSync(target, 'utf8') !== 'nested' ||
    readdirSync(directory).join() !== 'created.txt') throw new Error('parent publication failed')
  const moved = directory + '-original'
  let swapped = false
  const remove = ctx.on('fs/write-intent', async (_file, _agent, next) => {
    renameSync(directory, moved)
    mkdirSync(directory, { mode: 0o700 })
    swapped = true
    return await next()
  })
  try {
    const denied = await write(target, 'redirected')
    if (!denied.isError || !swapped || !JSON.stringify(denied).includes('stale-authorization') ||
      readdirSync(directory).length || readdirSync(moved).join() !== 'created.txt' ||
      readFileSync(join(moved, 'created.txt'), 'utf8') !== 'nested') throw new Error('parent replacement not refused')
  } finally { remove() }
  const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
  try {
    const payloads = ['first', 'second']
    const racing = await Promise.all(payloads.map(content => write(target, content)))
    const winners = payloads.filter((_content, i) => !racing[i]?.isError)
    if (winners.length !== 1 || readFileSync(target, 'utf8') !== winners[0] ||
      readdirSync(directory).join() !== 'created.txt') throw new Error('exclusive write contention')
  } finally { exclusive() }
}

export async function checkEdits(ctx: Context, extra: string, session: unknown,
  write: (file: string, content: string) => Promise<{ isError?: boolean }>) {
  const path = join(extra, 'literal.txt')
  const original = 'amber amber'
  if ((await write(path, original)).isError) throw new Error('edit setup')
  const edit = async (old_string: string, new_string: string, replace_all = false) => await executeTool(ctx, {
    callId: randomUUID(), name: 'edit', agent: { session } as never, signal: AbortSignal.timeout(20_000),
    args: { file_path: path, old_string, new_string, replace_all },
  }) as { isError?: boolean }
  if (readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') !== '0.2.3-alpha.4') {
    const unsupported = async () => {
      let entered = false
      const remove = ctx.on('fs/edit-intent', () => { entered = true; return undefined })
      try {
        const denied = await edit('amber', 'red', true)
        if (!denied.isError || entered || readFileSync(path, 'utf8') !== original) throw new Error('unsupported edit')
      } finally { remove() }
    }
    await unsupported()
    return unsupported
  }
  if (!(await edit('amber', 'red')).isError || readFileSync(path, 'utf8') !== original) throw new Error('ambiguous edit')
  const stat = statSync(path, { bigint: true })
  const version = FsVersion([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'))
  let observed = 0
  let intent: unknown
  const remove = ctx.on('fs/edit-intent', () => { observed++; return intent as { version: typeof version } })
  try {
    for (const invalid of [version, { version, other: true }, { get version() { return version } }, { version: 'stale' }]) {
      intent = invalid
      const before = observed
      const denied = await edit('amber', 'red', true)
      if (!denied.isError || observed !== before + 1 || readFileSync(path, 'utf8') !== original) throw new Error('stale edit')
    }
    intent = { version }
    if ((await edit('amber', 'red', true)).isError || readFileSync(path, 'utf8') !== 'red red') throw new Error('replace-all')
    if (!(await edit('red', 'late', true)).isError || readFileSync(path, 'utf8') !== 'red red') throw new Error('stale edit')
  } finally { remove() }
  return async () => {
    if (!(await edit('red', 'revoked', true)).isError || readFileSync(path, 'utf8') !== 'red red') throw new Error('revoked edit')
  }
}

export async function checkNativePatch(ctx: Context, extra: string, session: unknown, checkpoint: (phase: string) => void) {
  const path = join(extra, 'patch.txt')
  const other = join(extra, 'untouched.txt')
  const patch = async (lines: string[]) => await executeTool(ctx, {
    callId: randomUUID(), name: 'apply_patch', agent: { session } as never, signal: AbortSignal.timeout(20_000),
    args: { input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') },
  }) as { isError?: boolean }
  const add = ['*** Add File: ' + path, '+copper']
  const update = ['*** Update File: ' + path, '@@', '-copper', '+silver']
  const remove = ['*** Delete File: ' + path]
  const absent = async () => {
    if (!(await patch(add)).isError || existsSync(path)) throw new Error('unexpected patch write')
  }
  checkpoint('patch-add')
  if (readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') !== '0.2.3-alpha.4') {
    await absent()
    return absent
  }
  const exclusive = ctx.on('fs/write-intent', () => ({ kind: 'createIfAbsent' as const }))
  try {
    if ((await patch(add)).isError || readFileSync(path, 'utf8') !== 'copper\n') throw new Error('patch add')
    if (!(await patch([add[0]!, '+replaced'])).isError || readFileSync(path, 'utf8') !== 'copper\n') throw new Error('patch overwrite')
  } finally { exclusive() }
  checkpoint('patch-multi-preflight')
  const addOther = ['*** Add File: ' + other, '+late']
  const deleteOther = ['*** Delete File: ' + other]
  if (!(await patch([...addOther, update[0]!, '@@', '-missing', '+replaced'])).isError || existsSync(other) ||
    readFileSync(path, 'utf8') !== 'copper\n') throw new Error('partial patch')
  const outside = join(extra, '..', 'unrelated.txt')
  for (const denied of [[...remove, ...add], [...remove, '*** Add File: relative.txt', '+late'],
    [...remove, '*** Add File: ' + outside, '+late'],
    [...remove, '*** Add File: ' + join(extra, 'missing-parent', 'child'), '+late']]) {
    if (!(await patch(denied)).isError || existsSync(outside) || readFileSync(path, 'utf8') !== 'copper\n') throw new Error('unchecked plan')
  }
  checkpoint('patch-multi')
  if ((await patch([...remove, ...addOther])).isError || existsSync(path) || readFileSync(other, 'utf8') !== 'late\n') {
    throw new Error('multi operation commit')
  }
  if ((await patch([...add, ...deleteOther])).isError || existsSync(other) || readFileSync(path, 'utf8') !== 'copper\n') {
    throw new Error('multi operation restore')
  }
  checkpoint('patch-multi-partial')
  const skipped = join(extra, 'skipped.txt')
  let intents = 0
  const conflict = ctx.on('fs/delete-intent', () => ++intents === 2 ? { version: FsVersion('late') } : undefined)
  try {
    const result = await patch([...addOther, ...remove, '*** Add File: ' + skipped, '+skipped'])
    const report = JSON.stringify(result)
    const { value } = result as { value?: { operations: { status: string; code?: string }[] } }
    if (result.isError || intents !== 2 || value?.operations.map(op => op.status).join() !== 'completed,failed,skipped' ||
      value.operations[1]?.code !== 'FS_STALE_VERSION' || !report.includes('Patch stopped after 1 of 3 operations') ||
      !report.includes('Not executed:') || existsSync(skipped) || readFileSync(path, 'utf8') !== 'copper\n' ||
      readFileSync(other, 'utf8') !== 'late\n') throw new Error('lost partial commit status')
  } finally { conflict() }
  if ((await patch(deleteOther)).isError || existsSync(other)) throw new Error('partial result cleanup')
  checkpoint('patch-move')
  if (!(await patch([update[0]!, '*** Move to: ' + other, ...update.slice(1)])).isError ||
    existsSync(other) || readFileSync(path, 'utf8') !== 'copper\n') throw new Error('patch move')
  checkpoint('patch-update')
  if ((await patch(update)).isError || readFileSync(path, 'utf8') !== 'silver\n') throw new Error('patch update')
  checkpoint('patch-conflict')
  if (!(await patch(update)).isError || readFileSync(path, 'utf8') !== 'silver\n') throw new Error('patch conflict')
  checkpoint('patch-stale-delete')
  const stale = ctx.on('fs/delete-intent', () => ({ version: FsVersion('stale') }))
  try {
    if (!(await patch(remove)).isError || readFileSync(path, 'utf8') !== 'silver\n') throw new Error('stale delete')
  } finally { stale() }
  checkpoint('patch-delete')
  if ((await patch(remove)).isError || existsSync(path)) throw new Error('patch delete')
  return async () => {
    await absent()
    if (!(await patch([...add, ...addOther])).isError || existsSync(path) || existsSync(other)) throw new Error('revoked multi write')
  }
}
