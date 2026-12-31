import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import Commands from '@deepseek-ai/dsh-commands'
import { SessionStore, createTestSession } from '../../support/session.ts'
import { installToolExecutor } from '../../support/tool-executor.ts'


const variant = process.argv[3]
const base = process.argv[2]
assert.ok(process.connected && ['normal', 'legacy-file', 'withdraw', 'blocked'].includes(variant))
assert.equal(process.env.DSH_HOME, join(base, 'home', 'dsh'))
const [packed, expected] = process.argv.slice(5)
const entry = new URL(packed)
let loaded
const hooks = packed && registerHooks({
  load(url, context, next) {
    const result = next(url, context)
    if (url.endsWith('/authority-launcher.js')) {
      if (url !== entry.href || loaded || !result.source) throw new Error('unexpected private launcher')
      loaded = createHash('sha256').update(result.source instanceof ArrayBuffer ? new Uint8Array(result.source) : result.source).digest('hex')
      if (loaded !== expected) throw new Error('unexpected private launcher bytes')
    }
    return result
  },
})
const { serveInstalledHost } = await import(entry.href)
if (hooks) {
  hooks.deregister()
  if (!loaded) throw new Error('packed launcher was not loaded')
}
assert.equal(process.argv[4], join(base, 'candidate'))
if (process.platform === 'darwin') {
  process.env.TMPDIR = join(base, 'tmp')
  mkdirSync(process.env.TMPDIR, { mode: 0o700, recursive: true })
}
const dir = join(base, 'primary')
const cwd = dir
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
const fromBoot = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-app-boot/package.json'))
const editor = (await import(pathToFileURL(fromBoot.resolve('@deepseek-ai/dsh-config-editor')).href)).default
let session
let active
// Compare the database and WAL bytes at two quiescent points without opening
// a second database connection. Exclude shared memory and lifecycle files.
function registryBytes() {
  const store = join(base, 'store', 'stores')
  const files = readdirSync(store, { recursive: true }).filter(name => /\/registry\.sqlite(?:-wal)?$/u.test(name)).sort()
  assert.equal(files.filter(name => name.endsWith('.sqlite')).length, 1)
  return files.map(file => createHash('sha256').update(readFileSync(join(store, file))).digest('hex')).join(',')
}
const candidate = process.argv[4]
const version = host.getDshRuntimeVersion()
const observed = { version, variant, reviews: 0 }
await serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    active = binding
    return {
      profile: { name: 'managed', dir, home: process.env.DSH_HOME, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath },
      legacyRoot: join(base, 'legacy'),
    }
  },
  current(binding) { return active === binding },
  async confirmRoots({ plan, request, intent }) {
    assert.equal(intent.path, candidate)
    assert.equal(++observed.reviews, 1)
    if (variant === 'legacy-file') throw new Error('test-review-exception ' + process.env.DSH_HOME)
    observed.access = intent.access
    return { id: plan.id, digest: plan.digest, request }
  },
  async prepare(ctx) {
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
  },
  async start(ctx, binding, managed) {
    writeFileSync(join(base, 'started'), 'yes', { flag: 'wx' })
    const agent = { session }
    const command = async line => (await ctx.commands.execute(agent, line, [], AbortSignal.timeout(10_000)))?.result
    const h8 = await import(process.argv[7])
    assert.equal(version, '0.2.2-rc.5')
    for (const name of ['dsh', 'dsh-commands', 'dsh-app-boot', 'dsh-fs-sandbox']) {
      assert.equal(createRequire(import.meta.url)('@deepseek-ai/' + name + '/package.json').version, version)
    }
    assert.equal(binding.mode, 'native')
    const home = process.env.HOME
    const legacy = join(process.env.DSH_HOME, 'storages')
    observed.locale = Intl.DateTimeFormat().resolvedOptions().locale
    const read = async (name, line) => {
      const before = commandStoreSnapshot(legacy)
      const bytes = registryBytes()
      const reply = await command(line)
      const after = commandStoreSnapshot(legacy)
      const text = reply?.text ?? ''
      const stable = registryBytes() === bytes
      const safe = h8.evaluateEnglishCommandText(text, { home }).ok
      const row = { kind: reply?.kind ?? 'absent', stable, safe, legacyEntries: before.length,
        legacyStable: h8.commandReadUnchanged({ line, before, after }, line) }
      assert.ok(stable)
      observed[name] = row
      if (['unknown', 'echo', 'long', 'unicode', 'control', 'missingRef', 'badAccess'].includes(name)) {
        const expected = name === 'missingRef' ? 'not-found' : name === 'badAccess' ? 'invalid-ref'
          : 'invalid-ref: unknown subcommand; try /workspace-folders help'
        row.fixed = reply?.kind === 'error' && text === '/workspace-folders: ' + expected
        row.length = text.length
        row.homeEcho = text.includes(home)
        row.invalid = h8.invalidCommandObserved(reply, home)
        return
      }
      if (name === 'empty') row.empty = h8.evaluateEnglishCommandText(text, { home, primary: dir, expectEmpty: true }).ok
      if (name === 'populated') row.populated = safe && text.includes(candidate)
      if (name === 'withdrawn' || variant === 'legacy-file') row.unavailable = h8.unavailableCommandObserved(reply, home)
      assert.ok(safe || !text)
      assert.ok(!text.includes('test-review-exception'))
      const normalized = text.replaceAll(dir, '<primary>').replaceAll(candidate, '<extra>')
        .replace(/ [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u, ' <request>')
      assert.ok(!normalized.includes(base))
      row.text = normalized
    }
    const list = '/workspace-folders list'
    await read('empty', list)
    if (variant === 'normal') {
      observed.ordinary = await ordinaryControl()
      const add = await command('/workspace-folders add ' + candidate)
      assert.equal(add.kind, 'success')
      observed.add = add.kind
      await read('populated', list)
      await read('unknown', '/workspace-folders no-such-verb')
      await read('echo', '/workspace-folders ' + process.env.DSH_HOME)
      await read('long', '/workspace-folders ' + 'q'.repeat(550))
      await read('unicode', '/workspace-folders ' + '多字符🌐'.repeat(180))
      await read('control', '/workspace-folders bad\u001b[31mverb\u0007')
      await read('missingRef', '/workspace-folders remove ' + process.env.DSH_HOME)
      await read('badAccess', '/workspace-folders access 1 ' + process.env.DSH_HOME)
      await read('again', list)
      assert.equal(observed.again.text, observed.populated.text)
    }
    if (variant === 'legacy-file') {
      await read('reviewFailure', '/workspace-folders add ' + candidate)
      await read('again', list)
      assert.equal(observed.again.text, observed.empty.text)
    }
    await read('status', '/workspace-folders-status')
    if (observed.status.kind === 'absent') {
      // Separate carrier-row control. The private supervised fixture does not
      // load the public package row that registers installation status.
      const carrier = await import(new URL('./index.js', entry).href)
      await ctx.plugin(carrier)
      await read('carrier', '/workspace-folders-status')
    }
    if (variant === 'withdraw') {
      assert.ok(managed.currentState().ready)
      active = undefined
      assert.ok(!managed.currentState().ready)
      await read('withdrawn', list)
      await read('statusAfter', '/workspace-folders-status')
    }
    writeFileSync(join(base, 'observation.json'), JSON.stringify(observed), { flag: 'wx' })
  },
})

// H8 snapshot domain, kept separate from the live supervised SQLite bytes.
function commandStoreSnapshot(root) {
  const entries = []
  let remaining = 8 * 1024 * 1024
  const hash = data => createHash('sha256').update(data).digest('hex')
  function visit(path, name, depth) {
    if (depth > 8 || entries.length >= 128) throw new Error('incomplete CLI Store observation')
    const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
    if (!stat && !depth) return
    if (!stat || (!stat.isDirectory() && !stat.isFile())) throw new Error('unexpected CLI Store entry')
    const entry = { pathHash: hash(name), identity: hash([stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':')) }
    entries.push(entry)
    if (stat.isDirectory()) {
      for (const item of readdirSync(path).sort()) visit(join(path, item), name + '/' + item, depth + 1)
    } else {
      if (stat.size > remaining || stat.nlink !== 1n) throw new Error('unexpected CLI Store file')
      const bytes = readFileSync(path)
      if (BigInt(bytes.length) !== stat.size) throw new Error('incomplete CLI Store file')
      remaining -= bytes.length
      entry.sha256 = hash(bytes)
      entry.bytes = bytes.length
    }
    const end = lstatSync(path, { bigint: true })
    if (end.ino !== stat.ino || end.dev !== stat.dev || end.ctimeNs !== stat.ctimeNs || end.mtimeNs !== stat.mtimeNs) {
      throw new Error('CLI Store changed during capture')
    }
  }
  visit(root, '', 0)
  return entries
}

// Separate ordinary registration with the packed public command, real DSH
// dispatch, a read-only empty Registry fixture and no persistent event sink.
async function ordinaryControl() {
  const ctx = new Context()
  try {
    await ctx.plugin(Commands)
    const { apply } = await import(new URL('./command.js', entry).href)
    let failed = false
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: dir }) })
    ctx.provide('multiRootRegistry', {
      refresh: async () => {
        if (failed) throw new Error('synthetic exception ' + process.env.DSH_HOME)
        return []
      },
    })
    apply(ctx)
    const agent = { session: { header: { cwd: dir }, append() {} } }
    const run = async input => (await ctx.commands.execute(agent, '/workspace-folders ' + input, [], AbortSignal.timeout(5000)))?.result
    const before = await run('list')
    assert.ok(before?.kind === 'success' && before.text.includes('No additional roots.'))
    const output = {}
    for (const [key, input, hint] of [
      ['isolate', 'isolate-profiles ' + 'q'.repeat(675), 'invalid-ref: isolate-profiles accepts only --apply or nothing'],
      ['remove', 'remove ' + process.env.DSH_HOME, 'not-found: run /workspace-folders list and check the root reference'],
      ['access', 'access 1 ' + process.env.DSH_HOME, 'invalid-ref: use a root reference and inherit, read-only, or read-write'],
      ['refresh', 'list', 'registry-error: check registry status before another change'],
    ]) {
      failed = key === 'refresh'
      const reply = await run(input)
      assert.ok(reply?.kind === 'error' && reply.text === '/workspace-folders: ' + hint)
      output[key] = reply.text.length
    }
    failed = false
    assert.ok((await run('list'))?.text === before.text)
    return output
  } finally { await ctx.fiber.dispose() }
}
