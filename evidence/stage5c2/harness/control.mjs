/**
 * SP-26 evidence control channel (LAB HARNESS — not part of the artifact).
 *
 * Exposes a directory protocol: the harness drops cmd-<id>.json and reads
 * result-<id>.json. Every operation below uses the REAL host services: real
 * slash commands registered by the artifact, real Agent contexts, real native
 * tools through ctx.tools.execute, real management-plane use cases through
 * ctx.get('multiRoot').hostOperation (which mints a host-issued capability and
 * calls the shared Core). It cannot mint authorization by itself.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'stage5c2-control'
export const inject = ['tools', 'commands', 'sandboxPolicy', 'agents', 'sessions']

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function apply (ctx, config) {
  const dir = config.controlDir ?? ''
  const logDir = config.logDir ?? ''
  const journal = (event, data) => {
    if (logDir === '') return
    try {
      mkdirSync(logDir, { recursive: true })
      appendFileSync(join(logDir, 'control.log'), JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, data: data ?? {} }) + '\n')
    } catch {}
  }
  const results = join(dir, 'results')
  const commands = join(dir, 'commands')
  const agents = new Map()
  const processed = new Set()
  mkdirSync(results, { recursive: true })
  mkdirSync(commands, { recursive: true })
  journal('control-applied', { dir })

  const trim = value => {
    try {
      const text = JSON.stringify(value)
      if (text === undefined) return null
      return JSON.parse(text.length > 8000 ? JSON.stringify(String(text).slice(0, 8000) + '...') : text)
    } catch { return String(value) }
  }
  const writeResult = (id, payload) => {
    const path = join(results, 'result-' + id + '.json')
    const tmp = path + '.tmp-' + process.pid
    writeFileSync(tmp, JSON.stringify(payload, null, 2))
    renameSync(tmp, path)
  }
  const waitFor = async (fn, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) { const value = fn(); if (value !== undefined && value !== null && value !== false) return value; await sleep(100) }
    throw new Error('timeout waiting for ' + label)
  }
  const services = async () => {
    await waitFor(() => ctx.get('fs') && ctx.get('sandbox') && ctx.get('tools') && ctx.get('commands') && ctx.get('agents') && ctx.get('sessions'), 45000, 'host services')
    await waitFor(() => { try { return ctx.tools.executable('write') !== undefined } catch { return false } }, 45000, 'write tool registration')
  }
  const ensureAgent = async (sessionId, cwd) => {
    if (agents.has(sessionId)) return agents.get(sessionId)
    const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
    agents.set(sessionId, handle)
    journal('agent-created', { sessionId, cwd: handle.agent.session.header.cwd })
    return handle
  }
  const runTool = async (agent, toolName, args) => {
    const callId = 'stage5c2-call-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    try {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        agent,
      })
      const result = batch.results?.[0]?.result
      return { ok: result?.isError !== true, isError: result?.isError === true, code: result?.error?.info?.code ?? null, error: trim(result?.error ?? null), value: trim(result?.value ?? null), content: trim(result?.content ?? null) }
    } catch (error) {
      return { ok: false, isError: true, thrown: { code: error?.code ?? null, message: String(error?.message ?? error) } }
    }
  }
  const runCommand = async (agent, line) => {
    try {
      const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
      return { dispatched: execution !== undefined, kind: execution?.result?.kind ?? null, text: execution?.result?.text ?? null, result: trim(execution?.result ?? null) }
    } catch (error) {
      return { dispatched: false, thrown: { code: error?.code ?? null, message: String(error?.message ?? error) } }
    }
  }
  const inventory = async () => {
    const fs = ctx.get('fs'); const sandbox = ctx.get('sandbox'); const policy = ctx.get('sandboxPolicy')
    return {
      pid: process.pid,
      profileContext: (() => { const p = ctx.get('profileContext'); return p === undefined ? null : { name: p.name, dir: p.dir, home: p.home, overlays: p.overlays } })(),
      fs: { constructor: fs?.constructor?.name ?? null, sandboxMode: fs?.sandboxMode ?? null, branded: fs?.constructor === undefined ? null : fs?.constructor?.name === 'Stage5c2EnhancedFileSystem' },
      sandbox: { constructor: sandbox?.constructor?.name ?? null, branded: sandbox?.constructor?.name === 'Stage5c2EnhancedSandboxProvider' },
      globalBrandedFs: globalThis.__stage5c2EnhancedFs === true,
      globalBrandedSandbox: globalThis.__stage5c2EnhancedSandbox === true,
      services: { fs: fs !== undefined, sandbox: sandbox !== undefined, sandboxPolicy: policy !== undefined, tools: ctx.get('tools') !== undefined, commands: ctx.get('commands') !== undefined, agents: ctx.get('agents') !== undefined, sessions: ctx.get('sessions') !== undefined, hmr: ctx.get('hmr') !== undefined, pluginManager: ctx.get('pluginManager') !== undefined },
      tools: { available: (() => { try { return [...ctx.tools.view(undefined).keys()].sort() } catch { return [] } })(), write: (() => { try { return ctx.tools.executable('write') !== undefined } catch { return false } })(), bash: (() => { try { return ctx.tools.executable('bash') !== undefined } catch { return false } })() },
      management: (() => { try { const service = ctx.get('multiRoot'); return service === undefined ? null : { namespace: service.namespace, fields: service.fields } } catch { return null } })(),
    }
  }
  const handle = async (id, cmd) => {
    const op = cmd?.op
    if (op === 'inventory') return { ok: true, result: await inventory() }
    if (op === 'agent-create') { const handle = await ensureAgent(String(cmd.sessionId), cmd.cwd); return { ok: true, result: { sessionId: String(handle.agent.session.id), cwd: handle.agent.session.header.cwd } } }
    if (op === 'agent-dispose') { const entry = agents.get(String(cmd.sessionId)); if (entry !== undefined) { await entry.dispose(); agents.delete(String(cmd.sessionId)) } return { ok: true, result: { disposed: true } } }
    if (op === 'tool') { const entry = agents.get(String(cmd.sessionId)); if (entry === undefined) return { ok: false, code: 'no-agent' }; return { ok: true, result: await runTool(entry.agent, String(cmd.name), cmd.args ?? {}) } }
    if (op === 'command') { const entry = agents.get(String(cmd.sessionId)); if (entry === undefined) return { ok: false, code: 'no-agent' }; return { ok: true, result: await runCommand(entry.agent, String(cmd.line)) } }
    if (op === 'mgmt') {
      const service = ctx.get('multiRoot')
      if (service === undefined) return { ok: false, code: 'management-unavailable' }
      const mgmtArgs = { ...(cmd.args ?? {}) }
      if (cmd.sessionId !== undefined) {
        const entry = agents.get(String(cmd.sessionId))
        if (entry === undefined) return { ok: false, code: 'no-agent' }
        // Pass the real live Session so the management plane evaluates the
        // session's actual sandbox policy instead of a harness guess.
        mgmtArgs.session = entry.agent.session
      }
      return { ok: true, result: await service.hostOperation(String(cmd.mgmtOp), mgmtArgs) }
    }
    if (op === 'settings') { const service = ctx.get('multiRoot'); if (service === undefined) return { ok: false, code: 'management-unavailable' }; return { ok: true, result: await service.settingsView() } }
    if (op === 'settings-service') {
      const svc = ctx.get('settings')
      if (svc === undefined) return { ok: true, result: { present: false } }
      let rows = null
      try {
        rows = typeof svc.describe === 'function'
          ? svc.describe().map(row => ({ ns: row.ns, revision: row.revision, value: row.value, autoGenerate: row.autoGenerate }))
          : null
      } catch (error) { rows = { error: String(error?.message ?? error) } }
      return { ok: true, result: { present: true, describe: typeof svc.describe, update: typeof svc.update, rows: rows?.map?.(row => row.ns) ?? rows, rowValues: rows } }
    }
    if (op === 'policy') { const entry = agents.get(String(cmd.sessionId)); if (entry === undefined) return { ok: false, code: 'no-agent' }; const policy = ctx.get('sandboxPolicy'); return { ok: true, result: policy?.resolve?.({ session: entry.agent.session }) ?? null } }
    if (op === 'sandbox-mode') {
      const entry = agents.get(String(cmd.sessionId))
      if (entry === undefined) return { ok: false, code: 'no-agent' }
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(String(cmd.mode))) return { ok: false, code: 'invalid-argument' }
      // Append the real session mode event the upstream policy service folds,
      // exactly like an interactive mode switch; no provider or Core state is
      // mutated by the harness.
      entry.agent.session.append('sandbox/mode', { mode: String(cmd.mode) })
      const policy = ctx.get('sandboxPolicy')
      return { ok: true, result: { mode: String(cmd.mode), resolved: policy?.resolve?.({ session: entry.agent.session }) ?? null } }
    }
    if (op === 'custom') { const value = ctx.get(String(cmd.service)); return { ok: true, result: { present: value !== undefined, value: trim(cmd.field === undefined ? value : value?.[String(cmd.field)]) } } }
    if (op === 'plugin-enable' || op === 'plugin-disable') {
      const manager = ctx.get('pluginManager')
      if (manager === undefined) return { ok: false, code: 'plugin-manager-unavailable' }
      try { const result = await manager.setBundleEnabled(String(cmd.bundle), op === 'plugin-enable'); return { ok: true, result: trim(result ?? null) } } catch (error) { return { ok: false, code: error?.code ?? 'plugin-manager-error', message: String(error?.message ?? error) } }
    }
    if (op === 'log') { journal(String(cmd.event ?? 'client-event'), cmd.data ?? {}); return { ok: true, result: { logged: true } } }
    if (op === 'sleep') { await sleep(Number(cmd.ms ?? 500)); return { ok: true, result: { sleptMs: Number(cmd.ms ?? 500) } } }
    if (op === 'exit') { journal('control-exit-requested', {}); setTimeout(() => { try { process.kill(process.pid, 'SIGTERM') } catch {} }, 250); return { ok: true, result: { exiting: true } } }
    return { ok: false, code: 'unknown-op', op: op ?? null }
  }
  let ready = false
  const start = async () => {
    try {
      await services()
      const management = ctx.get('multiRoot')
      if (management !== undefined && typeof management.ready?.then === 'function') await management.ready.catch(() => {})
      journal('control-ready', await inventory())
      writeFileSync(join(dir, 'ready.json'), JSON.stringify({ pid: process.pid, readyAt: new Date().toISOString(), inventory: await inventory() }, null, 2))
      ready = true
    } catch (error) {
      journal('control-start-error', { message: String(error?.message ?? error) })
      writeFileSync(join(dir, 'ready.json'), JSON.stringify({ pid: process.pid, error: String(error?.message ?? error) }, null, 2))
    }
  }
  let running = false
  const poll = async () => {
    if (!ready || running) return
    let names = []
    try { names = readdirSync(commands).filter(name => name.startsWith('cmd-') && name.endsWith('.json')).sort() } catch { return }
    for (const name of names) {
      if (processed.has(name)) continue
      running = true
      let cmd = null
      try { cmd = JSON.parse(readFileSync(join(commands, name), 'utf8')) } catch { processed.add(name); running = false; continue }
      const id = name.slice(4, -5)
      processed.add(name)
      try {
        const outcome = await handle(id, cmd)
        writeResult(id, { id, op: cmd?.op ?? null, at: new Date().toISOString(), pid: process.pid, ...outcome })
      } catch (error) {
        writeResult(id, { id, op: cmd?.op ?? null, ok: false, code: error?.code ?? 'control-error', message: String(error?.message ?? error) })
      }
      running = false
      return
    }
  }
  const timer = setInterval(() => { void poll() }, 100)
  if (typeof timer.unref === 'function') timer.unref()
  ctx.effect(() => () => { clearInterval(timer) }, 'stage5c2-control.cleanup()')
  void start()
}