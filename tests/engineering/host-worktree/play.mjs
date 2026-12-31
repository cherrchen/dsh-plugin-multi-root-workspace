import { watchChecks } from './watch.mjs'
import { observeDirectory, controls, retirement } from './directory.mjs'
import { DatabaseSync } from 'node:sqlite'
import { exerciseSupervisedFiles } from '../../support/supervised-files.ts'
import { snapshot } from '../host001/observe.mjs'
import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { matchesLivePanelList, OVERLAY_DISMISS_LABEL_PATTERN } from '../../../scripts/lib/certification-drivers/web.mjs'
export const id = '@dsh-electron/dsh-plugin-multi-root-workspace'
const hash = data => createHash('sha256').update(data).digest('hex')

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
    const offers = []
    out.calls = []
    const evidence = observeDirectory(page, origin, managed, join(root, managed.mode), out)
    page.on('response', res => {
      const endpoint = new URL(res.url()).pathname.split('/').pop()
      if (!endpoint.startsWith('worktree')) return
      const entry = { endpoint, status: res.status() }
      out.calls.push(entry)
      if (endpoint === 'worktreePrompt') offers.push(res)
      res.json().then(b => { entry.ok = b.result?.ok }).catch(() => {})
    })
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
    evidence.bind(sessionId)
    out.session = !!sessionId
    out.selected = await page.locator('[aria-selected=true][data-row-key^="session:"]').evaluateAll((rows, key) =>
      rows.length === 1 && rows[0].getAttribute('data-row-key') === 'session:' + key, sessionId)
    out.mounted = out.blocked === 0 && out.api.some(([route, status]) => route === '/api/session/create' && status === 200) &&
      out.http === 200 && out.redirect === 303 && out.graph.matched === 1 && out.trigger && out.session && out.selected &&
      out.scripts.some(s => s.exact && s.marker && s.status === 200)
    const { ctx, dir, mode } = managed
    const session = ctx.sessions.get(sessionId)
    out.step = 'session'
    const primary = session?.header.cwd
    out.primary = primary === dir && session.id === sessionId
    if (!out.primary) throw Error('unexpected primary')
    const initial = await reply.json()
    out.liveList = matchesLivePanelList(request, reply.status(), initial, sessionId, primary)
    out.initialCount = initial.result.value.count
    const extra = join(root, mode)
    const prior = Number(mode === 'enhanced')
    const inspect = () => snapshot(root, ['store', 'legacy', mode])
    out.before = inspect()
    out.previousReceipt = !prior || !!receipt(root, JSON.parse(readFileSync(join(root, 'native.json'), 'utf8')).requestHash,
      initial.result.value.roots[0]?.id, 1)
    out.previous = !prior || initial.result.value.roots[0]?.path === join(root, 'native')
    await close()
    out.step = 'prompt'
    const show = page.locator('.mrfw-noticeActions').getByRole('button', { name: 'View', exact: true })
    out.toast = await show.isVisible()
    out.hit = out.toast && await show.evaluate(n => {
      const b = n.getBoundingClientRect()
      const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
      return { own: n.contains(hit), tag: hit?.tagName, modal: !!hit?.closest('[role=dialog]') }
    })
    out.viewClicked = out.toast && await show.click({timeout: 1200}).then(() => true, () => false)
    if (!out.viewClicked) {
      await open()
      await dialog.getByText('Worktree suggestions', { exact: true }).click()
    }
    const row = page.locator('.mrfw-worktreeRow')
    await row.first().waitFor()
    out.rowsShown = await row.count()
    out.candidate = await row.locator('.mrfw-rootPath').textContent() === extra
    const offer = offers.at(-1)
    const asked = offer.request().postDataJSON()
    const given = await offer.json()
    const prompts = given.result.value.prompts
    out.fresh = offers.filter(r => r.request().postDataJSON().payload.fresh === true).length
    out.offer = offer.status() === 200 && asked.payload.sessionId === sessionId && asked.rpcId === given.rpcId &&
      prompts.length === 1 && prompts[0].kind === 'worktree' && prompts[0].path === extra
    out.step = 'access'
    await row.locator('.mrfw-worktreeAccess').click()
    await page.getByText('Read Only', { exact: true }).last().click()
    out.pending = inspect()
    out.step = 'submit'
    const pending = page.waitForResponse(r => r.url() === origin + '/multi-root-workspace/worktreePromptResolve').catch(() => null)
    await page.getByRole('button', { name: 'Add as additional folder', exact: true }).click()
    const resolved = await pending
    if (!resolved) throw Error('missing resolution')
    const sent = resolved.request().postDataJSON()
    const answer = await resolved.json()
    const accepted = answer.result.value
    out.resolve = sent.payload.accesses?.length === 1 && sent.payload.accesses[0].access === 'read-only' &&
      sent.payload.accesses[0].id === prompts[0].id && resolved.status() === 200 && sent.rpcId === answer.rpcId && sent.payload.sessionId === sessionId &&
      sent.payload.action === 'add' && sent.payload.promptIds.length === 1 && sent.payload.promptIds[0] === prompts[0].id &&
      accepted?.resolved.length === 1 && !accepted.skipped.length && accepted.resolved[0].id === prompts[0].id &&
      accepted.resolved[0].path === extra
    out.step = 'reopen'
    await row.waitFor({ state: 'hidden' })
    if (await dialog.isVisible()) await close()
    const reopened = await open()
    const body = await reopened.json()
    const view = body.result.value
    const member = accepted.resolved[0].rootId
    out.list = matchesLivePanelList(reopened.request().postDataJSON(), reopened.status(), body, sessionId, primary) &&
      view.count === prior + 1 && view.roots.some(r => r.id === member && r.path === extra && r.access === 'read-only' && r.state === 'available')
    await dialog.locator('.mrfw-rootPath[title]').nth(prior + 1).waitFor()
    out.dom = (await dialog.locator('.mrfw-rootPath[title]').evaluateAll(nodes => nodes.map(n => n.title))).includes(extra)
    out.after = inspect()
    out.step = 'receipt'
    const grant = receipt(root, out.requestHash, member, prior + 1)
    out.receipt = !!grant
    out.beforeSubmit = ['rev', 'members', 'grants', 'commits', 'receipts'].every(k => out.pending[k] === prior)
    out.worktree = out.rowsShown === 1 && out.fresh === 1 && out.beforeSubmit && out.previousReceipt && out.toast && out.mounted && out.primary && out.liveList && out.initialCount === prior && out.previous &&
      out.offer && out.candidate && out.resolve && out.list && out.dom && out.receipt && out.confirmations === 1 &&
      ['rev', 'members', 'grants', 'commits', 'receipts'].every(k => out.before[k] === prior && out.after[k] === prior + 1)
    await close()
    if (process.argv[4] !== '--files') {
      if (mode === 'native') out.stockPrimary = await watchChecks(ctx, sessionId, primary, extra, out, false)
      out.step = 'worktree-complete'
      return
    }
    out.step = 'port'
    const originRef = managed.originOf(sessionId)
    out.port = false
    if (originRef.ok && managed.files) {
      const budget = () => ({ signal: AbortSignal.timeout(10000), deadlineMonoMs: performance.now() + 10000 })
      const target = { kind: 'additional', rootId: member }
      const sample = 'sample-' + mode + '.txt'
      const listing = await managed.files.list(originRef.value, target, [], budget())
      if (!listing.ok && /^[a-z-]+$/u.test(listing.error.code)) out.portError = listing.error.code
      out.portList = listing.ok && listing.value.entries.some(e => e.name === sample)
      out.port = await exerciseSupervisedFiles(managed.files, originRef.value, target, { file: sample, text: 'offline sample' }, budget)
        .then(() => true, () => false)
    }
    out.step = 'files'
    const switcher = page.locator('.mrfw-rootSwitchBtn:visible').first()
    await page.keyboard.press('Meta+Alt+KeyP')
    await switcher.waitFor({timeout: 3000})
    out.initialRoot = (await switcher.getAttribute('title')) === primary
    out.primaryBefore = await evidence.seen('files', 'primary')
    out.outside = await evidence.repeat(root, false)
    out.step = 'switch'
    await switcher.click({ timeout: 2500 })
    const choice = page.getByText(mode, { exact: true }).first()
    await choice.click({ timeout: 2500 })
    out.step = 'file'
    const sample = 'sample-' + mode + '.txt'
    const file = page.getByText(sample, { exact: true }).first()
    out.visible = await file.waitFor({ timeout: 2500 }).then(() => true, () => false)
    out.selectedExtra = await switcher.getAttribute('title') === extra
    out.browserListing = await evidence.seen('file', 'pathMatch')
    if (out.visible) {
      out.step = 'notify'
      await page.waitForTimeout(600)
      writeFileSync(join(extra, 'refresh.txt'), 'fixture')
      out.refreshed = await page.getByText('refresh.txt', { exact: true }).first().waitFor({ timeout: 4000 }).then(() => true, () => false)
      out.refreshList = await evidence.seen('notify', 'pathMatch')
    }
    out.tree = out.visible && await switcher.getAttribute('title') === extra &&
      await file.evaluate((node, path) => node.closest('[data-files-path]')?.getAttribute('data-files-path') === path, join(extra, sample))
    out.step = 'restore'
    await switcher.click()
    await page.getByText(/ · Primary working directory$/u).first().click()
    await file.waitFor({ state: 'hidden' })
    out.restored = await switcher.getAttribute('title') === primary
    await page.waitForTimeout(450)
    out.primaryAfter = await evidence.repeat(primary, true)
    out.finalState = inspect()
    out.grantStable = ['rev', 'members', 'grants', 'commits', 'receipts'].every(k => out.after[k] === out.finalState[k]) &&
      !!grant && receipt(root, out.requestHash, member, prior + 1) === grant
    out.files = false
    if (!out.visible) { out.step = 'listing-missing'; return }
    await switcher.click()
    await choice.click()
    out.step = 'open-file'
    await file.click({ timeout: 3500 })
    out.step = 'preview'
    out.preview = await page.getByText('offline sample', { exact: true }).first().waitFor({ timeout: 3500 })
      .then(() => true, () => false)
    out.step = 'controls'
    const boundList = async () => {
      const result = await managed.files.list(originRef.value, { kind: 'additional', rootId: member }, ['bounded'],
        { signal: AbortSignal.timeout(10000), deadlineMonoMs: performance.now() + 10000 })
      return result.ok ? result.value.entries.length : result.error.code === 'resource-budget' ? 'resource-budget' : 'other'
    }
    out.watch = await watchChecks(ctx, sessionId, primary, extra, out, true, boundList, managed, member)
    const withdraw = mode === 'enhanced' || process.argv[5] === '--native-withdraw'
    await controls(ctx, primary, extra, sessionId, out, withdraw ? async () => {
      const { ordinal, id, path, addedAt } = view.roots.find(item => item.id === member)
      const data = { ...request, rpcId: crypto.randomUUID(), method: request.method.replace(/list$/u, 'remove'),
        payload: { sessionId, entry: { ordinal, id, path, addedAt } } }
      const response = await page.request.post(origin + '/multi-root-workspace/remove', { data, maxRedirects: 0 })
      const body = await response.json()
      return response.status() === 200 && body.rpcId === data.rpcId && body.result?.ok === true &&
        body.result.value.count === prior && await evidence.repeat(extra, false)
    } : undefined)
    managed.retired = await retirement(ctx, sessionId, primary)
    out.directory = out.overCap && out.symlink && out.primaryBefore && out.primaryAfter && out.outside && out.wrongOrigin && out.noSession &&
      out.refreshed && out.refreshList && out.change && out.cancelled && out.replaced &&
      (!withdraw || (out.removed && out.revoked)) && out.browserListing && out.port && out.initialRoot && out.tree && out.restored && out.grantStable
    out.previewRPC = ['workspaceFiles.read', 'workspaceFiles.stat'].every(action => out.calls.some(call =>
      call.action === action && call.sample && call.correlated && call.session && call.ok && call.status === 200))
    out.files = out.watch && out.directory && out.preview && out.previewChecks && out.previewRPC
    out.step = 'done'
  } finally { await browser.close() }
}

function receipt(root, request, member, rev) {
  const store = join(root, 'store', 'stores')
  const files = readdirSync(store, { recursive: true })
  const source = join(store, files.find(x => x.endsWith('/registry.sqlite')))
  const temp = mkdtempSync(join(root, 'receipt-'))
  try {
    const path = join(temp, 'registry.sqlite')
    copyFileSync(source, path)
    if (files.some(x => x.endsWith('/registry.sqlite-wal'))) copyFileSync(source + '-wal', path + '-wal')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const record = db.prepare('SELECT receipt.request FROM receipt JOIN commits USING(request,rev) WHERE receipt.rev=?').get(rev)
      const grant = db.prepare(`SELECT incarnation FROM member JOIN access_grant USING(s,p,m)
        WHERE m=? AND access='read-only'`).get(member)
      return record && hash(record.request) === request && grant && hash(grant.incarnation)
    } finally { db.close() }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

export function prepareTree(root, dir, mode) {
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: dir, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
    if (run.status !== 0) throw Error('git fixture')
  }
  if (mode === 'native') git('init', '--initial-branch=main', '--object-format=sha1')
  const extra = join(root, mode)
  git('worktree', 'add', '--orphan', '-b', mode, extra)
  writeFileSync(join(extra, 'sample-' + mode + '.txt'), 'offline sample')
}
