import type { Context } from '@deepseek-ai/cordis'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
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
