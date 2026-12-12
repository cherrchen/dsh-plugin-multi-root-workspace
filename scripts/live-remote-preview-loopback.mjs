/**
 * Packed production plugin, real DSH Web, Chromium and OpenSSH SFTP.
 * Run pnpm build first, then DSH_LIVE_PREVIEW=1 node scripts/live-remote-preview-loopback.mjs.
 * Uses throwaway keys and an isolated ssh_config; never contacts the user's SSH servers.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHttp } from 'node:http'
import { createServer as createTcp, Socket } from 'node:net'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { packTarball } from './check-pack.mjs'
import { captureCommand, captureDsh, installPluginProfile, loadRuntimeModule, REPO_ROOT, runtimeRequire } from './lib/dsh-runtime.mjs'
import { terminateGroup } from './lib/spawn-child.mjs'
import { bootProfile } from './lib/profile-boot.mjs'
import { chatCompletionFrames } from './lib/scripted-model-frames.mjs'
import { SUPPORTED_SSH_RELEASES } from '../src/compat/dsh-version.ts'

if (process.env.DSH_LIVE_PREVIEW !== '1') throw new Error('Set DSH_LIVE_PREVIEW=1 to run the isolated loopback/browser acceptance.')
const sshdPath = ['/usr/sbin/sshd', '/usr/bin/sshd', '/sbin/sshd'].find(existsSync)
if (process.platform === 'win32' || !sshdPath) throw new Error('A usable POSIX sshd is required.')
const version = runtimeRequire()('@deepseek-ai/dsh/package.json').version
const previewExpected = SUPPORTED_SSH_RELEASES.includes(version)
// The Web host's fileActions cannot saveAs — the row is labelled 'Download file';
// a Desktop lane would read 'Save as'. This run only packs Web.
const dlLabel = 'Download file'
const run = realpathSync(mkdtempSync(join(tmpdir(), 'mrfw-preview-live-')))
const artifacts = join(REPO_ROOT, '.dsh-smoke', 'remote-preview', `${version}-${randomUUID().slice(0, 8)}`)
mkdirSync(artifacts, { recursive: true })
const evidence = { version, previewExpected, results: [], status: 'FAIL' }
const check = (name, verdict, facts) => {
  evidence.results.push({ name, status: verdict ? 'PASS' : 'FAIL', ...facts })
  console.log(`${verdict ? 'PASS' : 'FAIL'} ${name}`, facts ?? '')
  assert.ok(verdict, name)
}
const home = join(run, 'dsh')
const workspace = join(run, 'preview-workspace')
const remote = join(run, 'remote-files')
const session = 'mrfw-preview-live'
const endpoint = { sessionId: session, environmentId: 'preview-ssh', rootId: 'remote-root' }
const execute = async (path, args) => (await captureCommand(path, args, { resourceProfile: 'live', timeoutMs: 10_000 })).stdout.trim()
const hashFile = async path => {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server.address().port))
})
const reachable = port => new Promise(resolve => {
  const socket = new Socket()
  const finish = value => { socket.destroy(); resolve(value) }
  socket.once('error', () => finish(false)).once('connect', () => finish(true)).setTimeout(300, () => finish(false))
  socket.connect(port, '127.0.0.1')
})
let sshd, model, context, browser, page
try {
  for (const dir of ['dsh/storages', 'preview-workspace', 'remote-files/nested', 'remote-files/side',
    'remote-files/nested/deep', 'remote-files/repo/.git', 'second-files/nested', 'list-only', 'additional', 'keys', 'bin', 'pack']) {
    mkdirSync(join(run, dir), { recursive: true, mode: 0o700 })
  }
  const text = `ssh-only-${randomUUID()}\n`
  const markdown = '# From OpenSSH\n\n![no fetch](https://127.0.0.1:1/test.png)\n\n<script>no execution</script>\n'
  const source = 'let value = 123;'
  const bulk = `${source}\n`.repeat(120_000)
  const extraFiles = Array.from({ length: 7 }, (_, index) => `preview-${index}.txt`)
  const secondText = `different-environment-${randomUUID()}\n`
  writeFileSync(join(remote, 'nested', 'a.txt'), text)
  writeFileSync(join(remote, 'nested', 'b.md'), markdown)
  writeFileSync(join(remote, 'source.ts'), source)
  writeFileSync(join(remote, 'bulk.ts'), bulk)
  for (const name of extraFiles) writeFileSync(join(remote, name), name)
  writeFileSync(join(remote, 'oversize.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 65))
  // P7 fixtures: a file reachable only by search (its directory is never
  // expanded), a hidden entry, a nested in-root Git repo for the ignore
  // lane, a symlink for the inert-row check, and a >2 MiB binary with a
  // Unicode basename for the real browser download.
  writeFileSync(join(remote, 'nested', 'deep', 'only-search.txt'), `search-only-${randomUUID()}\n`)
  // A remote name that literally contains a backslash: POSIX keeps it as
  // one segment, so every surface must too — never folded into `literal/name.txt`.
  writeFileSync(join(remote, 'literal\\name.txt'), 'backslash-fixture\n')
  writeFileSync(join(remote, '.hidden-target.txt'), 'hidden-fixture\n')
  writeFileSync(join(remote, 'repo', '.gitignore'), 'ignored.txt\n')
  writeFileSync(join(remote, 'repo', 'ignored.txt'), 'ignored-fixture\n')
  writeFileSync(join(remote, 'repo', 'findme.txt'), 'gitignore-control\n')
  symlinkSync('nested/a.txt', join(remote, 'link.txt'))
  const bigName = 'big-ユニコード.bin'
  const bigBytes = Buffer.alloc(3 * 1024 * 1024)
  for (let i = 0; i < bigBytes.length; i += 4096) bigBytes.fill((i / 4096) & 0xff, i, Math.min(i + 4096, bigBytes.length))
  writeFileSync(join(remote, bigName), bigBytes)
  writeFileSync(join(workspace, 'local.txt'), 'native-local-control\n')
  writeFileSync(join(run, 'additional', 'extra.txt'), 'native-additional-control\n')
  writeFileSync(join(run, 'second-files', 'nested', 'a.txt'), secondText)
  writeFileSync(join(run, 'list-only', 'names-only.txt'), 'this fixture has no preview opt-in\n')

  const hostKey = join(run, 'keys', 'host')
  const userKey = join(run, 'keys', 'user')
  for (const key of [hostKey, userKey]) await execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
  const account = userInfo().username
  const reserved = createTcp()
  const port = await listen(reserved)
  await new Promise(resolve => reserved.close(resolve))
  const knownHosts = join(run, 'keys', 'known_hosts')
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${readFileSync(`${hostKey}.pub`, 'utf8')}`)
  writeFileSync(join(run, 'sshd_config'), [
    'ListenAddress 127.0.0.1', `Port ${port}`, `HostKey ${hostKey}`, `PidFile ${join(run, 'sshd.pid')}`,
    'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes',
    `AuthorizedKeysFile ${userKey}.pub`, 'StrictModes no', 'Subsystem sftp internal-sftp', '',
  ].join('\n'))
  sshd = spawn(sshdPath, ['-D', '-e', '-f', join(run, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  const sshdDeadline = setTimeout(() => { sshd?.kill('SIGTERM') }, 30 * 60_000)
  sshdDeadline.unref()
  let daemonLog = ''
  sshd.stderr.on('data', chunk => { daemonLog = (daemonLog + chunk.toString()).slice(-4096) })
  const until = Date.now() + 10_000
  while (!await reachable(port)) {
    if (sshd.exitCode !== null || Date.now() > until) throw new Error(`sshd not ready: ${daemonLog}`)
    await delay(100)
  }
  const config = join(run, 'ssh_config')
  writeFileSync(config, [
    'Host mrfw-preview-loopback', 'HostName 127.0.0.1', `Port ${port}`, `User ${account}`, `IdentityFile ${userKey}`,
    `UserKnownHostsFile ${knownHosts}`, 'GlobalKnownHostsFile /dev/null', 'StrictHostKeyChecking yes',
    'IdentitiesOnly yes', 'BatchMode yes', 'ForwardAgent no', 'UpdateHostKeys no', '',
  ].join('\n'), { mode: 0o600 })
  // The fixture supplies configuration only. Both identity verification and SFTP
  // still run on real OpenSSH; an unexpected host cannot leave loopback.
  writeFileSync(join(run, 'bin', 'ssh'), [
    '#!/bin/sh', '# Accept the fixture alias only.',
    'case " $* " in *" mrfw-preview-loopback "*) ;; *) exit 64;; esac',
    'exec /usr/bin/ssh -F "$MRFW_PREVIEW_SSH_CONFIG" "$@"', '',
  ].join('\n'), { mode: 0o700 })
  process.env.MRFW_PREVIEW_SSH_CONFIG = config
  process.env.PATH = `${join(run, 'bin')}:${process.env.PATH}`
  const fingerprint = (await execute('ssh-keygen', ['-l', '-E', 'sha256', '-f', `${hostKey}.pub`])).split(/\s+/u)[1]
  const store = join(home, 'storages', 'multi_root_workspace.remote-personal.json')
  const environment = {
    identityId: randomUUID(), displayName: 'Loopback SFTP',
    platform: process.platform, endpoint: { hostname: '127.0.0.1', port, user: account },
    credential: { kind: 'ssh-config', alias: 'mrfw-preview-loopback' }, hostKey: fingerprint, helper: null,
  }
  const firstBinding = {
    primary: workspace, environmentId: endpoint.environmentId, rootId: endpoint.rootId, bindingId: randomUUID(),
    path: remote, directoryListing: 'stable-path', filePreview: 'stable-path',
    fileSearch: 'stable-path', fileDownload: 'stable-path', actions: ['read'],
  }
  const second = { sessionId: session, environmentId: 'second-ssh', rootId: 'second-root' }
  const listOnly = { sessionId: session, environmentId: endpoint.environmentId, rootId: 'list-only' }
  writeFileSync(store, JSON.stringify({ schemaVersion: 2, revision: 1, environments: [
    { ...environment, environmentId: endpoint.environmentId },
    ...(previewExpected ? [{ ...environment, identityId: randomUUID(), environmentId: second.environmentId, displayName: 'Second environment' }] : []),
  ] }), { mode: 0o600 })
  writeFileSync(`${store}.bindings.json`, JSON.stringify({ schemaVersion: 1, revision: 1, bindings: [
    firstBinding,
    ...(previewExpected ? [
      { ...firstBinding, environmentId: second.environmentId, rootId: second.rootId, path: join(run, 'second-files'), bindingId: randomUUID() },
      { ...firstBinding, rootId: listOnly.rootId, path: join(run, 'list-only'), bindingId: randomUUID(),
        filePreview: undefined, fileSearch: undefined, fileDownload: undefined },
    ] : []),
  ] }), { mode: 0o600 })

  const { tarball } = packTarball(join(run, 'pack'))
  evidence.tarSha256 = await hashFile(tarball)
  assert.equal(await installPluginProfile('web', home, tarball), 0)
  const sshPeerNames = ['dsh-ssh', 'dsh-fs-ssh', 'dsh-subprocess-ssh', 'dsh-sandbox-ssh']
  const peers = await captureDsh([
    'plugin', '--profile', 'web', 'add', '--save-exact', ...sshPeerNames.map(name => `@deepseek-ai/${name}@${version}`),
  ], { DSH_HOME: home })
  assert.equal(peers.code, 0, peers.stderr.slice(-1500))
  writeFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '- id: multi-root-remote-tools', '  name: "@dsh-electron/dsh-plugin-multi-root-workspace/remote-tools"',
    '  config:', '    mode: personal', '    enabled: true', '',
  ].join('\n'))

  model = createHttp((req, res) => {
    let bodyBytes = 0
    req.on('data', chunk => { bodyBytes += chunk.length })
    req.resume()
    req.on('end', () => {
      if (bodyBytes > 8 * 1024 * 1024) { res.writeHead(413); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of chatCompletionFrames(undefined, 'preview-test', 'preview-test-response')) res.write(frame)
      res.end()
    })
  })
  process.env.DSH_PERMISSION_MODE = 'workspace-write'
  process.env.DSH_TELEMETRY_DISABLED = '1'
  process.env.DEEPSEEK_API_KEY = 'loopback-fixture-key'
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${await listen(model)}`
  process.chdir(workspace)
  const { ctx } = await bootProfile('web', home, async host => {
    const { provideCmdline } = await loadRuntimeModule('@deepseek-ai/dsh-cmdline')
    provideCmdline(host, { args: ['--no-open', '--port', '0'], exit: () => {} })
  })
  context = ctx
  const { workspace: created } = await ctx.get('workspaceController').create({ path: workspace })
  const preset = await ctx.get('agentPresets')?.resolve(undefined)
  const opened = await ctx.get('sessionController').create({ workspaceId: created.workspaceId, sessionId: session,
    ...(preset ? { agentPreset: preset.id } : {}) })
  assert.equal(opened.sessionId, session)
  const web = ctx.get('webServer')
  const base = `http://127.0.0.1:${web.port}/`
  const connection = ctx.get('connection')
  const entries = []
  ctx.emit(web, 'webserver/entry-url', base, entries)
  const authUrl = typeof connection.authenticatedUrl === 'function' ? connection.authenticatedUrl(base) : entries[0]?.url
  assert.ok(authUrl, 'authenticated browser entry')
  const authResponse = await fetch(authUrl, { redirect: 'manual' })
  const cookie = authResponse.headers.get('set-cookie')?.split(';', 1)[0]
  let rpc = 0
  const call = async (method, payload) => {
    const response = await fetch(new URL(`/multi-root-workspace/${method}`, base), {
      method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ type: 'client-request', rpcId: `preview-test-${++rpc}`, method, payload }),
    })
    const { result } = await response.json()
    assert.ok(result?.ok, `${method}: ${response.status} ${result?.error?.code}`)
    return result.value
  }
  const authorized = (await call('addRemote', endpoint)).endpoints.find(item => item.rootId === endpoint.rootId)
  check('personal binding registered through real SSH identity and SFTP', authorized?.state === 'registered' && !!authorized.browseAuthorization)
  check('SSH-matrix capability hint', authorized.preview === (previewExpected ? 'sftp-binary-v1' : undefined))
  if (previewExpected) {
    await call('addRemote', second)
    const browseOnly = (await call('addRemote', listOnly)).endpoints.find(item => item.rootId === listOnly.rootId)
    check('listing opt-in alone never advertises content access', !!browseOnly?.browseAuthorization && browseOnly.preview === undefined)
    await call('add', { sessionId: session, path: join(run, 'additional'), alias: 'Local additional', access: 'read-only' })
  }

  browser = await chromium.launch({ headless: true, ...(process.env.DSH_CHROME_CHANNEL ? { channel: process.env.DSH_CHROME_CHANNEL } : {}) })
  page = await browser.newPage({ viewport: { width: 1500, height: 940 }, locale: 'en-US' })
  page.setDefaultTimeout(18_000)
  page.on('pageerror', error => console.log('browser error:', error.message))
  await page.goto(authUrl, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Continue', exact: true }).first().click({ timeout: 4_000 }).catch(() => {})
  const sessions = page.locator('[aria-label="Sessions"] [data-row-key]:not([data-row-key="empty"]), [aria-label="Sessions"] [role="treeitem"]')
  await sessions.first().click()
  await page.locator('button[data-sidebar-right-expand="true"], button[aria-label="Open right sidebar"]').first().click({ timeout: 3500 }).catch(() => {})
  const switcher = page.locator('.mrfw-rootSwitchBtn').first()
  if (!await switcher.isVisible()) await page.getByRole('button', { name: /Workspace files|Browse files/iu }).first().click()
  const selectRoot = async (name = /remote-root.*SSH/iu) => {
    await switcher.click()
    await page.getByRole('menuitem', { name }).first().click()
  }
  const row = (parent, path) => parent.locator(`[data-files-path="/mrfw/${path}"] > button, [data-files-path="/mrfw/${path}"] > div > button`).first()
  const viewer = page.locator('[data-mrfw-preview]:visible')
  const display = viewer.locator('[data-mrfw-preview-content]')
  const ready = () => display.and(page.locator('[data-mrfw-preview-state="ready"]')).waitFor()
  const dockTabs = page.locator('[data-dockkit-tab]')
  const showFiles = () => dockTabs.filter({ has: page.getByText('Files', { exact: true }) }).first().click()
  const openFile = async (path, root) => {
    await selectRoot(root)
    if (path.startsWith('nested/') && await row(page, 'nested').getAttribute('aria-expanded') !== 'true') await row(page, 'nested').click()
    await row(page, path).click()
  }
  await selectRoot()
  await row(page, 'nested').click()
  const first = row(page, 'nested/a.txt')
  const firstEntry = page.locator('[data-files-path="/mrfw/nested/a.txt"]')
  await firstEntry.waitFor()
  check('real classic Files provider mounted and browsed', await firstEntry.getAttribute('data-files-entry') === 'file')
  if (!previewExpected) {
    check('older Host renders the remote file inert while listing still works',
      await firstEntry.locator('[aria-disabled="true"], button:disabled').count() > 0
      && await firstEntry.locator('button:enabled').count() === 0
      && await viewer.count() === 0)
  }
  if (previewExpected) {
    await first.click()
    await ready()
    check('real Files row opens exact real SFTP bytes in read-only Viewer',
      await display.locator('pre').textContent() === text
      && await viewer.locator('textarea,[contenteditable="true"]').count() === 0)
    const textTab = dockTabs.filter({ has: page.getByText('a.txt', { exact: true }) }).first()
    check('remote preview tab carries the file-type icon', await textTab.locator('.mrfw-previewTitleIcon').count() === 1)
    const rev = `${text}updated\n`
    writeFileSync(join(remote, 'nested', 'a.txt'), rev)
    await viewer.getByRole('button', { name: 'Reload file' }).click()
    await ready()
    check('refresh reads changed bytes in the same Viewer', await display.locator('pre').textContent() === rev)
    await viewer.getByRole('button', { name: 'Show file tree', exact: true }).click()
    const folder = viewer.locator('[data-mrfw-preview-folder]')
    await row(folder, 'nested/a.txt').and(page.locator('[aria-current="true"]')).waitFor()
    check('Folder reuses FilesPane and reveals current remote file', true)
    await row(folder, 'side').click()
    const pane = () => viewer.evaluate(node => {
      const carrier = node.closest('[data-dockkit-pane],[data-dockkit-float]')
      return carrier?.getAttribute('data-dockkit-pane') ?? carrier?.getAttribute('data-dockkit-float')
    })
    const tabCount = () => page.locator('[data-dockkit-tab]').count()
    const paneBefore = await pane()
    const tabsBefore = await tabCount()
    await row(folder, 'nested/b.md').click()
    await display.getByRole('heading', { name: 'From OpenSSH' }).waitFor()
    const markdownTab = dockTabs.filter({ has: page.getByText('b.md', { exact: true }) }).first()
    check('replace-in-place keeps the Markdown tab icon', await markdownTab.locator('.mrfw-previewTitleIcon').count() === 1)
    check('same-pane replaceTab preserves tab count and current-file affordance',
      !!paneBefore && await pane() === paneBefore && await tabCount() === tabsBefore)
    await row(folder, 'nested/b.md').and(page.locator('[aria-current="true"]')).waitFor()
    check('Folder restores expansion and Markdown renders only safe literal children',
      await row(folder, 'side').getAttribute('aria-expanded') === 'true'
      && await display.locator('a,img,script,iframe').count() === 0
      && (await display.textContent()).includes('<script>no execution</script>'))
    await page.screenshot({ path: join(artifacts, 'viewer.png') })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.waitForFunction(() => document.documentElement.style.colorScheme === 'dark')
    const darkStyle = await viewer.evaluate(element => {
      const style = getComputedStyle(element)
      return style.backgroundColor !== style.color && style.backgroundColor !== 'rgba(0, 0, 0, 0)'
    })
    check('dark host tokens paint the same safe Viewer', darkStyle && await display.getByRole('heading', { name: 'From OpenSSH' }).isVisible())
    await page.screenshot({ path: join(artifacts, 'viewer-dark.png') })
    await page.emulateMedia({ colorScheme: 'light' })

    // ── P7: remote row menus + destinations, in-root search, real download ──
    const searchExpected = version !== '0.2.2-rc.1' // the host seat exists 0.2.2-rc.2+
    const menuItems = async () => (await page.getByRole('menuitem').allTextContents()).map(name => name.trim())
    // Panes remount collapsed, so a menu open expands the row's ancestor
    // directories first — a no-op where they are already expanded or absent
    // (flat search results carry no directory rows).
    const expandTo = async (parent, path) => {
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) {
        const dir = row(parent, parts.slice(0, i).join('/'))
        await dir.waitFor({ timeout: 5_000 }).catch(() => {})
        if (await dir.count() === 0) continue
        if (await dir.getAttribute('aria-expanded') !== 'true') await dir.click()
        await row(parent, parts.slice(0, i + 1).join('/')).waitFor()
      }
    }
    const openMenu = async (parent, path) => {
      await expandTo(parent, path)
      await row(parent, path).click({ button: 'right' })
      await page.getByRole('menuitem').first().waitFor()
      return menuItems()
    }
    const dlItem = page.getByRole('menuitem', { name: /^(Download file|Save as)$/u })
    const sidebarPanes = page.locator('[data-dockkit-pane]')
    const floatPanes = page.locator('[data-dockkit-float]')

    await showFiles()
    await selectRoot()
    // `nested` may sit collapsed on the Files page even though the navigator
    // expanded its own copy — expand it before addressing the children.
    if (await row(page, 'nested').getAttribute('aria-expanded') !== 'true') await row(page, 'nested').click()
    await row(page, 'nested/a.txt').waitFor()
    const fileNames = await openMenu(page, 'nested/a.txt')
    await page.screenshot({ path: join(artifacts, 'menu-file.png') })
    check('file row menu is sidebar, float, copy, download — in that order',
      JSON.stringify(fileNames) === JSON.stringify(
        ['Open in sidebar', 'Open in floating panel', 'Copy file path', dlLabel]),
      { fileNames })
    // Keyboard opens the same menu; Escape closes it and returns focus.
    const aRow = row(page, 'nested/a.txt')
    await aRow.focus()
    await page.keyboard.press('ContextMenu')
    const menuOpenedByKey = await page.getByRole('menuitem').first().isVisible().catch(() => false)
    if (!menuOpenedByKey) await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem').first().waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('menuitem').first().waitFor({ state: 'detached' }).catch(() => {})
    check('keyboard opens the menu and Escape returns focus to the row',
      await page.evaluate(() => document.activeElement?.closest('[data-files-path]')?.getAttribute('data-files-path')) === '/mrfw/nested/a.txt')
    const dirNames = await openMenu(page, 'nested')
    await page.screenshot({ path: join(artifacts, 'menu-dir.png') })
    check('directory row menu is copy only', JSON.stringify(dirNames) === JSON.stringify(['Copy folder path']), { dirNames })
    await page.keyboard.press('Escape')
    // A symlink lists as an inert `other` row: a labelled span, never an
    // enabled button, so neither pointer nor key can activate it.
    check('symlink/special row stays inert',
      await page.locator('[data-files-path="/mrfw/link.txt"] [aria-disabled="true"]').count() > 0
      && await page.locator('[data-files-path="/mrfw/link.txt"] button:not([disabled])').count() === 0)

    // Copy actions write the literal remote POSIX path to the real system
    // clipboard — the endpoint's advertised absolute path joined with the
    // row's relative path, never a synthetic resource URI.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
    const clip = () => page.evaluate(() => navigator.clipboard.readText())
    await openMenu(page, 'nested/a.txt')
    await page.getByRole('menuitem', { name: 'Copy file path', exact: true }).click()
    check('copy file path writes the literal remote path to the clipboard', await clip() === join(remote, 'nested/a.txt'))
    await openMenu(page, 'nested')
    await page.getByRole('menuitem', { name: 'Copy folder path', exact: true }).click()
    check('copy folder path writes the literal remote path to the clipboard', await clip() === join(remote, 'nested'))

    // Destinations: explicit sidebar open lands in a sidebar pane; float in a
    // float pane; repeating the same destination reuses the same resource tab.
    const beforePanes = await sidebarPanes.count() + await floatPanes.count()
    await openMenu(page, 'nested/a.txt')
    await page.getByRole('menuitem', { name: 'Open in sidebar', exact: true }).click()
    await ready()
    check('sidebar destination opens the remote file in a sidebar pane',
      await floatPanes.count() === 0 && await pane() !== undefined)
    // Each destination open activates its own pane, so return to the Files
    // listing — root selection and expansion persist — before the next menu.
    await showFiles()
    await openMenu(page, 'nested/a.txt')
    await page.getByRole('menuitem', { name: 'Open in floating panel', exact: true }).click()
    await ready()
    await floatPanes.first().waitFor()
    check('float destination opens a dockkit float while the sidebar stays open', await floatPanes.count() === 1)
    await page.screenshot({ path: join(artifacts, 'float.png') })
    await showFiles()
    await openMenu(page, 'nested/a.txt')
    await page.getByRole('menuitem', { name: 'Open in floating panel', exact: true }).click()
    await delay(300)
    check('repeating the same destination dedupes the resource tab', await floatPanes.count() === 1)
    check('both destinations coexist', await sidebarPanes.count() + await floatPanes.count() > beforePanes)
    await floatPanes.first().locator('[data-dockkit-tab-close], [data-dockkit-float-close], button[aria-label*="lose" i]').first().click().catch(() => {})

    // Workspace search on the remote root (seat absent on 0.2.2-rc.1).
    const searchToggle = page.locator('.mrfw-switcherSearch').first()
    if (searchExpected) {
      await showFiles()
      await selectRoot()
      check('search toggle renders for the opted remote root', await searchToggle.isVisible())
      await searchToggle.click()
      const searchField = page.locator('[data-files-root] [data-mrfw-files-search]:visible, [data-files-page] [data-mrfw-files-search]:visible').first()
      await searchField.waitFor()
      await searchField.fill('only-search')
      const deepHit = page.locator('[data-mrfw-files-pane] [data-files-path="/mrfw/nested/deep/only-search.txt"]')
      await deepHit.waitFor()
      check('search reaches a file inside a never-expanded directory', true)
      await page.screenshot({ path: join(artifacts, 'files-search.png') })
      // A result row's menu is the same remote menu.
      const resultNames = await openMenu(page, 'nested/deep/only-search.txt')
      check('search result context menu is identical', JSON.stringify(resultNames) === JSON.stringify(fileNames), { resultNames })
      await page.keyboard.press('Escape')
      // Hidden entries.
      await searchField.fill('hidden-target')
      await delay(300)
      check('dotfile stays hidden while hidden entries are off',
        await page.locator('[data-mrfw-files-pane] [data-files-path="/mrfw/.hidden-target.txt"]').count() === 0)
      await page.locator('[data-files-show-hidden]:visible').first().click()
      await page.locator('[data-mrfw-files-pane] [data-files-path="/mrfw/.hidden-target.txt"]').waitFor()
      check('hidden toggle admits the dotfile', true)
      // Gitignore lane: nested `.gitignore` under a real `.git` marker.
      await searchField.fill('ignored')
      await delay(300)
      check('nested .gitignore hides the ignored file while respectGitignore is on',
        await page.locator('[data-mrfw-files-pane] [data-files-path="/mrfw/repo/ignored.txt"]').count() === 0)
      await page.locator('[data-files-search-settings-toggle]:visible').first().click()
      const settings = page.locator('[data-files-search-settings]').first()
      await settings.waitFor()
      await settings.locator('[data-files-respect-gitignore]').click()
      await page.locator('[data-mrfw-files-pane] [data-files-path="/mrfw/repo/ignored.txt"]').waitFor()
      check('respectGitignore off reveals the ignored file', true)
      await settings.locator('[data-files-respect-gitignore]').click()
      await settings.getByRole('button', { name: /close/iu }).first().click()
      // Clearing restores the tree.
      await searchField.fill('only-search')
      await deepHit.waitFor()
      await page.locator('[data-files-search-clear]:visible').first().click()
      await deepHit.waitFor({ state: 'detached' })
      check('clearing the query restores the tree', await row(page, 'nested').count() > 0)

      // The same pane inside the preview navigator shares the preferences.
      await openFile('nested/a.txt')
      await ready()
      await viewer.getByRole('button', { name: 'Show file tree', exact: true }).click()
      const navSearch = folder.locator('[data-mrfw-files-search]')
      await navSearch.waitFor()
      await navSearch.fill('only-search')
      const navHit = folder.locator('[data-files-path="/mrfw/nested/deep/only-search.txt"]')
      await navHit.waitFor()
      check('Folder navigator searches the same remote root', true)
      check('hidden-entry preference is shared across both entrances',
        await folder.locator('[data-files-show-hidden]').getAttribute('aria-pressed')
          === await page.locator('[data-files-show-hidden]:visible').first().getAttribute('aria-pressed'))
      // The previewed file is marked current among the matches.
      await navSearch.fill('a.txt')
      await folder.locator('[data-files-path="/mrfw/nested/a.txt"][data-files-current], [data-files-path="/mrfw/nested/a.txt"] [aria-current="true"]').first().waitFor()
      check('the previewed file is marked current in the matches', true)
      await page.screenshot({ path: join(artifacts, 'folder-search.png') })
      await navSearch.fill('')
      // A remote name that literally contains a backslash keeps its POSIX
      // spelling end-to-end: opened in its own Viewer and searched, it is
      // the current row — never folded into a `literal/name.txt` that does
      // not exist. Accessible-name queries avoid CSS-escaping the backslash.
      await showFiles()
      await page.getByRole('button', { name: 'literal\\name.txt', exact: true }).click()
      await ready()
      await viewer.getByRole('button', { name: 'Show file tree', exact: true }).click()
      await navSearch.fill('literal')
      await folder.getByRole('button', { name: 'literal\\name.txt', exact: true })
        .and(folder.locator('[aria-current="true"]')).waitFor()
      check('a literal-backslash remote name is marked current in its own search', true)
      await navSearch.fill('')
    } else {
      check('this host exposes no workspace-search seat — the toggle is absent', !await searchToggle.isVisible())
    }

    // The real browser download: >2 MiB binary, Unicode basename, sha256.
    await showFiles()
    await selectRoot()
    await row(page, bigName).waitFor()
    await row(page, bigName).click()
    await display.and(page.locator('[data-mrfw-preview-state="error"]')).waitFor()
    check('the download fixture still refuses the 2 MiB preview',
      /larger than 2 MiB/u.test(await display.textContent()))
    // The error preview owns the active pane; return to the Files listing
    // before the download gesture.
    await showFiles()
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 60_000 }),
      (async () => {
        await row(page, bigName).click({ button: 'right' })
        await dlItem.click()
      })(),
    ])
    check('the native handoff suggests the sanitized Unicode basename', download.suggestedFilename() === bigName)
    const savedFile = join(artifacts, `downloaded-${bigName}`)
    await download.saveAs(savedFile)
    const actualSha = await hashFile(savedFile)
    const savedBytes = readFileSync(savedFile)
    check('downloaded bytes verify against the fixture sha256',
      actualSha === createHash('sha256').update(bigBytes).digest('hex'),
      { bytes: savedBytes.length, sha256: actualSha })
    await page.screenshot({ path: join(artifacts, 'download.png') })

    // The Folder navigator lives inside a preview tab: reopen one and show
    // its tree before driving further rows through it.
    await openFile('nested/a.txt')
    await ready()
    await viewer.getByRole('button', { name: 'Show file tree', exact: true }).click()
    await row(folder, 'source.ts').waitFor()
    await row(folder, 'source.ts').click()
    await ready()
    await display.locator('[data-code-preview]').waitFor()
    const viewerMenu = viewer.locator('[data-document-viewer-menu]')
    await viewerMenu.click()
    await page.getByRole('menuitem', { name: 'Plain text', exact: true }).click()
    await display.locator('[data-textpreview-plain]').waitFor()
    await viewerMenu.click()
    await page.getByRole('menuitem', { name: 'Code', exact: true }).click()
    check('short source supports switching from Plain text back to Code', await display.locator('[data-code-preview]').isVisible())

    const start = performance.now()
    await row(folder, 'bulk.ts').click()
    await ready()
    const shown = await display.locator('pre').textContent()
    check('120,000-line TypeScript uses bounded plain text with exact bytes and no Code choice',
      createHash('sha256').update(shown).digest('hex') === createHash('sha256').update(bulk).digest('hex')
      && await display.locator('[data-textpreview-plain] pre code').count() === 1
      && await display.locator('[data-code-preview]').count() === 0
      && await viewerMenu.count() === 0,
      { bytes: Buffer.byteLength(bulk), elapsedMs: Math.round(performance.now() - start) })
    await row(folder, 'oversize.txt').click()
    await display.and(page.locator('[data-mrfw-preview-state="error"]')).waitFor()
    check('oversize refuses without previous content', /larger than 2 MiB/u.test(await display.textContent()) && await display.locator('pre').count() === 0)
    await row(folder, 'nested/a.txt').click()
    await ready()

    const previewTab = name => dockTabs.filter({ has: page.getByText(name, { exact: true }) })
    const previewCount = () => dockTabs.filter({ has: page.locator('.mrfw-previewTitleIcon') }).count()
    // Earlier lanes already hold previews open (b.md, a.txt, the download
    // fixture, maybe the float), so fill up to the 8-tab limit rather than a
    // fixed count; the loop's last successful open becomes the replaceTab
    // target below.
    let lastOpened
    for (const name of extraFiles) {
      if (await previewCount() >= 8) break
      await showFiles()
      await openFile(name)
      await ready()
      lastOpened = name
    }
    assert.equal(await previewCount(), 8)
    await showFiles()
    await openFile('source.ts')
    await page.getByText('You can have up to 8 remote file previews open.', { exact: false }).waitFor()
    check('a ninth distinct preview shows the tab-limit message', await previewCount() === 8)
    const previous = lastOpened
    await previewTab(previous).click()
    await ready()
    await viewer.getByRole('button', { name: 'Show file tree', exact: true }).click()
    await row(folder, 'source.ts').click()
    await display.locator('[data-code-preview]').waitFor()
    check('Folder replaces a tab in the same pane at the eight-preview limit',
      await previewCount() === 8 && await previewTab(previous).count() === 0
      && await previewTab('source.ts').count() === 1 && await pane() === paneBefore)
    await row(folder, 'nested/a.txt').click()
    await ready()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await display.and(page.locator('[data-mrfw-preview-state="expired"]')).waitFor()
    check('reload: persisted tab fails closed without retaining bytes', await display.locator('pre').count() === 0)

    await showFiles()
    // Refreshing the menu re-proves the incarnation after reload.
    await openFile('nested/a.txt')
    await ready()
    await call('removeRemote', endpoint)
    await display.and(page.locator('[data-mrfw-preview-state="expired"]')).waitFor()
    check('revoke while Viewer visible drops content and refresh affordance',
      await display.locator('pre').count() === 0 && await viewer.getByRole('button', { name: 'Reload file' }).count() === 0)
    const regranted = (await call('addRemote', endpoint)).endpoints.find(item => item.rootId === endpoint.rootId)
    check('regrant does not revive old preview', regranted?.browseAuthorization !== authorized.browseAuthorization
      && await display.getAttribute('data-mrfw-preview-state') === 'expired')

    await showFiles()
    await selectRoot(/list-only.*SSH/iu)
    // Since P2 a listing-only remote row stays enabled for its menu alone:
    // the button is live but copy-path is the only action and the primary
    // click opens nothing — no preview, search, or download affordance.
    const inert = page.locator('[data-files-path="/mrfw/names-only.txt"]')
    await inert.waitFor()
    const inertMenu = await openMenu(page, 'names-only.txt')
    await page.keyboard.press('Escape')
    check('same-release file without explicit opt-in is inert',
      JSON.stringify(inertMenu) === JSON.stringify(['Copy file path'])
      && await inert.locator('button:not([disabled])').count() === 1, { inertMenu })
    await row(page, 'names-only.txt').click()
    await delay(300)
    check('an inert row opens nothing on click', await viewer.count() === 0)
    await openFile('nested/a.txt', /second-root.*SSH/iu)
    await ready()
    check('same relative path in another environment resolves only to its own bytes', await display.locator('pre').textContent() === secondText)
    const activeClose = dockTabs.filter({ has: page.getByText('a.txt', { exact: true }) })
      .and(page.locator('[aria-selected="true"]')).locator('[data-dockkit-tab-close]')
    await activeClose.click()
    check('closing the active Viewer removes its content', await display.getByText(secondText.trim(), { exact: true }).count() === 0)

    await showFiles()
    await selectRoot(/^Local additional/u)
    await page.getByRole('button', { name: 'extra.txt', exact: true }).click()
    await page.getByText('native-additional-control', { exact: false }).first().waitFor()
    check('additional-root file still opens native local preview', await viewer.count() === 0)
    await showFiles()
    await selectRoot(/^preview-workspace/u)
    await page.getByRole('button', { name: 'local.txt', exact: true }).click()
    await page.getByText('native-local-control', { exact: false }).first().waitFor()
    check('switch back to primary and open native local preview', await viewer.count() === 0)
  }
  evidence.status = 'PASS'
} catch (cause) {
  evidence.failure = String(cause).split('\n').slice(0, 12).join('\n')
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {})
  throw cause
} finally {
  writeFileSync(join(artifacts, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  console.log(`Evidence: ${artifacts}`)
  await browser?.close()
  await context?.fiber.dispose()
  model?.close()
  sshd?.kill()
  clearTimeout(sshdDeadline)
  if (sshd?.pid !== undefined) await terminateGroup(sshd.pid).catch(() => {})
  process.chdir(REPO_ROOT)
  rmSync(run, { recursive: true, force: true })
}
