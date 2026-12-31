// Observe the real final upstream lookup. No service or fs interception.
import { createHook } from 'node:async_hooks'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

export async function lateRelated(service, wire, root) {
  const base = join(root, 'ref-late.txt')
  const target = join(root, 'tgt-late.txt')
  const read = () => service.readBytes(wire, basename(target), {
    baseFile: base, range: { offset: 0, length: 2 },
  }, AbortSignal.timeout(15000))
  const reset = () => { writeFileSync(base, 'ref'); writeFileSync(target, 'ok') }
  const plain = async () => {
    reset()
    const result = await read()
    return result.absolutePath === target && result.offset === 0 && result.eof && Buffer.from(result.data).toString() === 'ok'
  }
  const report = { before: await plain() }
  for (const [name, path] of [['base', base], ['target', target]]) {
    for (const move of [false, true]) {
      reset()
      const record = report[name + (move ? 'Moved' : 'Replaced')] = { fired: false, changed: false }
      writeFileSync(path + '.next', 'changed')
      const previous = Error.stackTraceLimit
      Error.stackTraceLimit = 40
      const hook = createHook({ init(_id, type) {
        if (type !== 'FSREQPROMISE' || record.fired) return
        const where = new Error().stack
        if (!where.includes('WorkspaceFiles.readBytes') || !where.includes('locateFile') || where.includes('relativePath')) return
        record.fired = true
        queueMicrotask(() => {
          if (move) renameSync(path, path + '.old')
          else renameSync(path + '.next', path)
        })
      } })
      try {
        hook.enable()
        const answer = await read()
        record.delivered = answer.data.byteLength
      } catch (error) {
        record.denied = error.code === 'workspace-file/outside-workspace' && !('value' in error) && !('data' in error)
      } finally {
        hook.disable()
        Error.stackTraceLimit = previous
      }
      record.changed = move ? !existsSync(path) : readFileSync(path, 'utf8') === 'changed'
    }
  }
  report.after = await plain()
  return report
}

export function relatedPassed(report) {
  return report.before && report.after && ['baseMoved', 'baseReplaced', 'targetMoved', 'targetReplaced'].every(name => {
    const r = report[name]
    return r.fired && r.changed && r.denied && !Object.hasOwn(r, 'delivered')
  })
}
