// Supervised rc.5 Web composition. Only local fixture approvals, no deployment evidence.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Commands from '@deepseek-ai/dsh-commands'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { SessionStore, createTestSession } from '../../support/session.ts'
import { installToolExecutor } from '../../support/tool-executor.ts'
import { serveInstalledHost } from '../../../lib/authority-launcher.js'
import { PANEL_CHANNEL } from '../../../src/contract.ts'
import { observe } from './observe.mjs'

const base = process.argv[2]
const dir = join(base, 'primary')
const packageName = 'managed-settings'
const packageDir = join(dir, 'node_modules', packageName)
const installAnchor = join(base, 'package.json')
const patchPath = join(packageDir, 'cordis.patch.yml')
const startedBundles = [packageName]
host.initProfile(dir, startedBundles)
mkdirSync(packageDir, { recursive: true })
writeFileSync(installAnchor, '{"name":"isolated-home"}')
writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
  name: packageName, version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } },
}))
writeFileSync(patchPath, JSON.stringify([{ insert: [
  { id: 'config-editor', name: 'cordis:editor' },
  { id: 'settings', name: 'cordis:settings' },
  { id: 'multi-root-worktrees', name: 'cordis:managed-worktree-settings' },
] }]))
writeFileSync(join(dir, 'cordis.yml'), '[]')
const require = createRequire(import.meta.url)
const fromBoot = createRequire(require.resolve('@deepseek-ai/dsh-app-boot/package.json'))
const fromHost = createRequire(require.resolve('@deepseek-ai/dsh/package.json'))
const editor = fromBoot('@deepseek-ai/dsh-config-editor').default
const result = { http: [] }
let active, session, client, reply, negative, anonymous = false
let cwd = dir
function save(step) {
  result.step = step
  writeFileSync(join(base, active.mode + '.json'), JSON.stringify(result))
}
await serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    active = binding
    save('approval-fixture')
    return {
      profile: { name: 'managed', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath },
      legacyRoot: join(base, 'legacy'),
    }
  },
  current: binding => binding === active,
  confirmRoots: async ({ plan, request }) => ({ id: plan.id, digest: plan.digest, request }),
  async prepare(ctx) {
    save('services')
    ctx.provide('appReady', { onReady: fn => { fn(); return () => {} } })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: dir })
    await ctx.plugin(SessionStore)
    session = createTestSession(ctx, 'live-session', { meta: { cwd: dir } })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    ctx.provide('workingDirectory', { get: () => cwd, ensure: async () => cwd })
    await ctx.plugin(Commands)
    save('server')
    await ctx.plugin(fromHost('@deepseek-ai/dsh-host-webserver').default, { host: '127.0.0.1', port: 0 })
    save('credentials')
    await ctx.plugin(fromHost('@deepseek-ai/dsh-credentials-local').default, { dshHome: base, watch: false })
    save('connection')
    await ctx.plugin(Connection, {})
    save('web-app')
    await ctx.plugin(fromHost('@deepseek-ai/dsh-web-app'), { printUrl: false, openBrowser: false, surfaceContext: false })
    const origin = ctx.webServer.getOrigin()
    if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) throw new Error('unexpected origin')
    save('login')
    const login = await fetch(ctx.connection.authenticatedUrl(origin), { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    result.login = login.status
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    await login.body?.cancel()
    if (!cookie || login.status !== 303) throw new Error('no local session')
    const web = new Context()
    ctx.effect(() => () => web.fiber.dispose(), 'dispose panel client')
    installConnection(web, { transport: {
      async fetch(input, init) {
        const url = new URL(input, origin)
        if (url.origin !== origin || !['/list', '/reveal'].some(path => url.pathname === PANEL_CHANNEL + path)) throw new Error('unexpected target')
        const headers = new Headers(init.headers)
        if (!anonymous) headers.set('cookie', cookie)
        headers.set('origin', origin)
        const response = await fetch(url, { ...init, headers, redirect: 'error' })
        result.http.push({ step: result.step, endpoint: url.pathname.split('/').at(-1), method: init.method,
          status: response.status, allow: response.headers.get('allow') })
        save(result.step)
        if (response.ok) {
          const body = await response.clone().json()
          const request = JSON.parse(init.body)
          if (body.rpcId !== request.rpcId || body.type !== 'server-response') throw new Error('unmatched reply')
          result.http.at(-1).matched = true
          reply = { status: response.status, rpcId: request.rpcId, body }
          if (negative) {
            await response.body?.cancel()
            const value = negative
            negative = undefined
            result.http.at(-1).original = body.result.ok ? 'success' : body.result.error.code
            return Response.json({ ...body, result: { ok: true, value } })
          }
        }
        if (!response.ok) await response.body?.cancel()
        return response
      },
    } })
    client = web.get('connection')
    save('before-registration')
    try { await client.rpc.call(PANEL_CHANNEL, 'list', { sessionId: session.id }, AbortSignal.timeout(5000)) }
    catch { if (result.http.at(-1)?.status !== 405) throw new Error('unexpected pre-registration status') }
    save('prepared')
  },
  async start(ctx, binding, managed) {
    save('managed')
    result.web = managed.hostKind === 'web' && managed.currentState().ready && managed.currentState().effective === binding.mode
    try {
      await observe({ ctx, session, client, base, dir, result, save, mode: binding.mode,
        withoutCookie: async run => {
          anonymous = true
          try { await run() } finally { anonymous = false }
        },
        lastReply: () => reply, cross: value => { negative = value }, move: path => { cwd = path } })
    } catch (error) {
      result.fault = ['missing fixture database', 'unsupported fixture entry', 'inconsistent snapshot'].includes(error.message)
        ? error.message : error.code ?? error.name
      result.line = error.stack?.match(/observe[.]mjs:(\d+)/u)?.[1]
      save(result.step)
      throw error
    }
    save('complete')
  },
})
