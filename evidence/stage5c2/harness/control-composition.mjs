/** SG-03 minimal control: status + fence verdict, no tools/sandboxPolicy deps. */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'stage5c2-control-composition'
export const inject = ['commands']

export function apply (ctx, config) {
  const dir = config.controlDir ?? ''
  const logDir = config.logDir ?? ''
  const results = join(dir, 'results')
  const commands = join(dir, 'commands')
  mkdirSync(results, { recursive: true }); mkdirSync(commands, { recursive: true })
  const journal = (event, data) => { if (logDir !== '') { try { appendFileSync(join(logDir, 'control.log'), JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, data: data ?? {} }) + '\n') } catch {} } }
  journal('composition-control-applied', { dir })
  writeFileSync(join(dir, 'ready.json'), JSON.stringify({ ok: true, pid: process.pid, at: new Date().toISOString() }) + '\n')
  const processed = new Set()
  const service = () => ctx.get('multiRoot')
  const poll = async () => {
    for (const name of readdirSync(commands)) {
      if (!name.endsWith('.json') || processed.has(name)) continue
      processed.add(name)
      const id = name.slice(4, -5)
      let record = null
      try {
        record = JSON.parse(readFileSync(join(commands, name), 'utf8'))
        const op = record?.op
        let result = null
        if (op === 'status') result = await service()?.hostOperation?.('status', {}) ?? { ok: false, code: 'multi-root-unavailable' }
        else if (op === 'mgmt') result = await service()?.hostOperation?.(record.mgmtOp, record.args ?? {}) ?? { ok: false, code: 'multi-root-unavailable' }
        else if (op === 'evaluate') result = await service()?.evaluateAccess?.(record.args ?? {}) ?? { ok: false, allowed: false, code: 'multi-root-unavailable' }
        else if (op === 'exit') { result = { ok: true, exiting: true }; setTimeout(() => { try { process.kill(process.pid, 'SIGTERM') } catch {} }, 200) }
        else result = { ok: false, code: 'unsupported' }
        writeFileSync(join(results, 'result-' + id + '.json.tmp'), JSON.stringify({ id, op, ok: true, result }, null, 2))
        renameSync(join(results, 'result-' + id + '.json.tmp'), join(results, 'result-' + id + '.json'))
      } catch (error) {
        writeFileSync(join(results, 'result-' + id + '.json.tmp'), JSON.stringify({ id, op: record?.op ?? null, ok: false, code: error?.code ?? 'control-error', message: String(error?.message ?? error) }, null, 2))
        renameSync(join(results, 'result-' + id + '.json.tmp'), join(results, 'result-' + id + '.json'))
      }
    }
  }
  const timer = setInterval(() => { void poll() }, 100)
  ctx.effect(() => () => { clearInterval(timer) }, 'stage5c2-control-composition.cleanup()')
}
