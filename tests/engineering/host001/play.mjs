import { isDeepStrictEqual } from 'node:util'
import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, symlinkSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { installedContentDigest, tarballContentDigest, frozenListDenial, matchesLivePanelList, OVERLAY_DISMISS_LABEL_PATTERN } from '../../../scripts/lib/certification-drivers/web.mjs'
export const id = '@dsh-electron/dsh-plugin-multi-root-workspace'
const hash = data => createHash('sha256').update(data).digest('hex')

// Stage a trusted offline pack in the isolated profile. Never run an installer or lifecycle hook.
export function stage(dir, tgz) {
  if (!process.env.HOME?.startsWith('/private/tmp/h001-') || !dir.startsWith(process.env.HOME + '/')) throw Error('isolation')
  const pkg = join(dir, 'node_modules', id)
  if (!existsSync(pkg)) {
    mkdirSync(pkg, { recursive: true })
    if (spawnSync('tar', ['-xf', tgz, '-C', pkg, '--strip-components=1']).status !== 0) throw Error('unpack')
    for (const p of ['zod', 'ignore']) symlinkSync(realpathSync('node_modules/' + p), join(dir, 'node_modules', p), 'dir')
  }
  const digest = installedContentDigest(pkg).digest
  if (digest !== tarballContentDigest(tgz).digest) throw Error('digest')
  return digest
}

const client = readFileSync(new URL('../../../lib/client.js', import.meta.url))
export async function browse(auth, root, out, managed) {
  const { origin } = new URL(auth)
  if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(origin)) throw Error('origin')
  out.step = 'launch'
  const browser = await chromium.launchPersistentContext(join(root, 'browser-' + (managed?.mode ?? 'ordinary')), {
    headless: true, locale: 'en-US', viewport: { width: 1440, height: 900 }, serviceWorkers: 'block',
    args: ['--disable-background-networking', '--disable-sync', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  })
  try {
    const page = browser.pages()[0]
    out.browser = browser.browser()?.version()
    out.blocked = 0
    await browser.route('**/*', route => {
      const u = new URL(route.request().url())
      if (u.origin === origin) return route.continue()
      out.blocked++
      return route.abort()
    })
    page.setDefaultTimeout(7500)
    const scripts = []
    out.errors = []
    out.api = []
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (/^\/api\/(?:session|workspace)\/(?:create|list|get)$/u.test(path)) out.api.push([path, response.status()])
    })
    page.on('pageerror', e => out.errors.push(e.name))
    page.on('response', res => {
      if (new URL(res.url()).pathname === '/plugins/' && decodeURIComponent(res.url()).includes(id)) {
        scripts.push(res.body().then(bytes => ({ status: res.status(), hash: hash(bytes), marker: bytes.includes(id), exact: bytes.includes(client) })))
      }
    })
    const api = async (method, request) => {
      const rpcId = crypto.randomUUID()
      const response = await page.request.post(origin + '/api/' + method, { maxRedirects: 0, data: { type: 'client-request', rpcId, method, payload: { args: { request } } } })
      const body = await response.json()
      if (response.status() !== 200 || body.rpcId !== rpcId || !body.result.ok) throw Error('API')
      return body.result.value
    }
    // Bind the initial UI-created session to the real workspace returned by this host.
    // Only requests are adjusted. All responses come from the running server.
    if (managed) await page.route(origin + '/api/session/create', async route => {
      const msg = route.request().postDataJSON()
      const { workspace } = await api('workspace/create', { path: managed.dir })
      msg.payload.args.request.workspaceId = workspace.workspaceId
      out.targeted = true
      await route.continue({ postData: JSON.stringify(msg) })
    }, { times: 1 })
    out.step = 'navigation'
    const response = await page.goto(auth, { waitUntil: 'domcontentloaded', timeout: 30000 })
    out.http = response.status()
    out.redirect = (await response.request().redirectedFrom()?.response())?.status()
    out.step = 'boot'
    out.graph = await page.evaluate(name => {
      const boot = window.__DSH_BOOT__
      const entries = Array.isArray(boot) ? boot : boot?.entries
      return { keys: Object.keys(boot ?? {}).slice(0, 5), count: entries?.length, matched: entries?.filter(e => e.id === name).length }
    }, id)
    out.step = 'trigger'
    const trigger = page.locator('.mrfw-trigger:visible').first()
    await trigger.waitFor({ timeout: 15000 })
    out.scripts = await Promise.all(scripts)
    out.trigger = await trigger.isVisible()
    out.step = 'open'
    await page.waitForTimeout(800) // Allow the chained first-run dialogs to mount.
    const path = origin + '/multi-root-workspace/list'
    const dialog = page.locator('.mrfw-dialog').first()
    const open = async () => {
      const exchange = page.waitForResponse(res => res.url() === path && res.request().method() === 'POST', { timeout: 12000 }).catch(() => null)
      for (let i = 0; i < 6; i++) {
        const modal = page.locator('[role="dialog"]:visible').last()
        if (await modal.isVisible()) {
          const dismiss = modal.getByRole('button', { name: OVERLAY_DISMISS_LABEL_PATTERN }).first()
          if (await dismiss.isVisible()) await dismiss.click({ timeout: 1200 }).catch(() => { })
        }
        try { await trigger.click({ timeout: 1000 }); break } catch { await page.waitForTimeout(200) }
      }
      await dialog.waitFor()
      const reply = await exchange
      if (!reply) throw Error('no list')
      return reply
    }
    const close = async () => {
      await dialog.press('Escape', { timeout: 1500 })
      await dialog.waitFor({ state: 'hidden' })
    }
    const reply = await open()
    out.status = reply.status()
    out.allow = reply.headers().allow
    const request = reply.request().postDataJSON()
    const sessionId = request.payload.sessionId
    out.session = !!sessionId
    out.selected = await page.locator('[aria-selected=true][data-row-key^="session:"]').evaluateAll((rows, key) =>
      rows.length === 1 && rows[0].getAttribute('data-row-key') === 'session:' + key, sessionId)
    out.mounted = out.blocked === 0 && out.api.some(([route, status]) => route === '/api/session/create' && status === 200) &&
      out.http === 200 && out.redirect === 303 && out.graph.matched === 1 && out.trigger && out.session && out.selected &&
      out.scripts.some(s => s.exact && s.marker && s.status === 200)
    if (!managed) {
      await page.getByRole('alert').filter({ hasText: 'HTTP 405' }).first().waitFor()
      out.text405 = true
      out.paths = await dialog.locator('.mrfw-rootPath[title]').count()
      out.step = 'done'
      out.control = out.mounted && out.status === 405 && out.allow === 'GET, HEAD' && out.text405 && out.paths === 0
      return
    }
    const { ctx, dir, mode } = managed
    const session = ctx.sessions.get(sessionId)
    out.step = 'session'
    const primary = session?.header.cwd
    out.primary = primary === dir && session.id === sessionId
    if (!out.primary) throw Error('unexpected primary')
    const initial = await reply.json()
    out.liveList = matchesLivePanelList(request, reply.status(), initial, sessionId, primary)
    out.initialCount = initial.result.value.count
    const extra = join(root, 'additional')
    const command = async input => (await ctx.commands.execute({ session }, '/workspace-folders ' + input, [], AbortSignal.timeout(10000)))?.result
    await close()
    out.step = 'add'
    if (mode === 'native') out.add = (await command('add "' + extra + '" --read-only'))?.kind
    out.step = 'list'
    const listed = await open()
    const body = await listed.json()
    const view = body.result.value
    out.viewMatch = matchesLivePanelList(listed.request().postDataJSON(), listed.status(), body, sessionId, primary)
    out.count = view.count
    out.ordinal = view.roots[0]?.ordinal
    out.row = view.roots[0]?.path === extra && view.roots[0]?.state === 'available' && view.roots[0]?.access === 'read-only'
    const text = await command('list')
    out.command = text?.kind === 'success' && text.text.startsWith('Workspace root: ' + primary + '\n  1 ' + extra + ' (read-only, available)')
    const paths = dialog.locator('.mrfw-rootPath[title]')
    await paths.nth(1).waitFor()
    out.domPaths = isDeepStrictEqual(await paths.evaluateAll(rows => rows.map(row => row.title)), [primary, extra])
    out.access = (await dialog.innerText()).includes('Read Only')
    out.step = 'denials'
    const { snapshot } = await import('./observe.mjs')
    const inspect = () => snapshot(root, ['store', 'legacy', 'additional'])
    out.denials = []
    for (const key of ['primaryRoot', 'storePath', 'effectiveCwd', 'sessionId']) {
      await close()
      await page.getByRole('alert').filter({ hasText: 'The request arguments are invalid.' }).first().waitFor({ state: 'hidden' })
      const before = inspect()
      let sent
      // Change one input on one list call. The next open is an unmodified read.
      await page.route(path, route => {
        const msg = route.request().postDataJSON()
        if (msg.payload.sessionId !== sessionId || msg.method !== 'list') return route.abort()
        sent = msg.rpcId
        msg.payload[key] = key === 'sessionId' ? '' : extra
        return route.continue({ postData: JSON.stringify(msg) })
      }, { times: 1 })
      const rejected = await open()
      const denial = await rejected.json()
      const valid = typeof sent === 'string' && frozenListDenial({ rpcId: sent, status: rejected.status(), body: denial })
      const after = inspect()
      const toast = page.getByRole('alert').filter({ hasText: 'The request arguments are invalid.' }).first()
      const shown = await toast.waitFor({ timeout: 2000 }).then(() => true, () => false)
      const noRows = await paths.count() === 0
      await close()
      const restored = await open()
      const reread = await restored.json()
      const validRead = matchesLivePanelList(restored.request().postDataJSON(), restored.status(), reread, sessionId, primary)
      const unchanged = validRead && isDeepStrictEqual(before, after) && isDeepStrictEqual(view, reread.result.value)
      out.denials.push({ key, valid, code: denial.result.error?.code, shown, noRows, unchanged, before, after })
    }
    out.verified = out.mounted && out.targeted && out.initialCount === (mode === 'native' ? 0 : 1) && out.liveList && out.viewMatch && out.primary && out.row && out.command &&
      out.domPaths && out.access && out.count === 1 && out.ordinal === 1 && view.roots.length === 1 && view.limit === 2 &&
      view.roots[0].effectiveAccess === 'unavailable' && (mode !== 'native' || out.add === 'success') &&
      out.denials.length === 4 && out.denials.every(d => d.valid && d.code === 'invalid-arguments' && d.shown && d.noRows &&
        d.unchanged && d.before.rev === 1 && d.before.commits === 1 && d.before.members === 1 && d.before.receipts === 1 && d.before.grants === 1)
    out.step = 'done'
  } finally { await browser.close() }
}
