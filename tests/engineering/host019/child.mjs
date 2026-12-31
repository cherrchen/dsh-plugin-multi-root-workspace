import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { createCliPlanProbe, queryCliRequest } from '../../../scripts/lib/certification-drivers/cli-plan.mjs'
import { pathToFileURL } from 'node:url'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import Commands from '@deepseek-ai/dsh-commands'
import { SessionStore, createTestSession } from '../../support/session.ts'
import { installToolExecutor } from '../../support/tool-executor.ts'
import { serveInstalledHost } from '../../../lib/authority-launcher.js'

const variant = process.argv[3]
const base = process.argv[2]
assert.ok(process.connected && ['cancel', 'commit'].includes(variant))
assert.equal(base, join(process.env.HOME, 'case'))
assert.equal(process.env.DSH_HOME, base)
assert.equal(process.argv[4], join(base, 'candidate'))
if (process.platform === 'darwin') {
  process.env.TMPDIR = join(base, 'scratch')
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
const probe = createCliPlanProbe(version, candidate)
const observed = { version, variant, reviews: 0, queries: 0 }
const emit = event => process.stderr.write('H19 ' + JSON.stringify(event) + '\n')
let original, approved
void probe.planPending.then(ready => {
  if (ready) emit({ pending: active.mode, tty: process.stderr.isTTY, pid: process.pid })
})
await serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    active = binding
    return {
      profile: { name: 'managed', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
        installAnchor, cwd: base, overlays: [], overlayPaths: [], telemetryDisabledEnv: undefined },
      approved: { dir, installAnchor, packageName, packageDir, patchPath },
      legacyRoot: join(base, 'legacy'),
    }
  },
  current(binding) { return active === binding },
  async confirmRoots(review, signal) {
    observed.reviews++
    original = review.lookup
    if (variant === 'cancel') return probe.confirmRoots(review, signal)
    assert.equal(variant, 'commit')
    assert.equal(review.intent.path, candidate)
    assert.equal(review.intent.access, 'read-only')
    approved = review.lookup
    return { id: review.plan.id, digest: review.plan.digest, request: review.request }
  },
  async lookupApproved(request, signal) {
    observed.queries++
    observed.requestMatched = !signal.aborted && request === original?.request
    return observed.requestMatched ? approved : undefined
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
  async start(ctx, binding, managed, originOf) {
    const agent = { session }
    const command = async line => (await ctx.commands.execute(agent, line, [], AbortSignal.timeout(10_000)))?.result
    const list = async () => {
      const result = await command('/workspace-folders list')
      assert.equal(result?.kind, 'success')
      assert.ok(result.text.startsWith('Workspace root: ' + dir + '\n'))
      assert.ok(result.text.includes(binding.mode === 'native' ? 'Native write' : 'Enhanced write'))
      return result.text
    }
    const before = await list()
    assert.ok(before.includes('No additional roots.'))
    if (variant === 'cancel') {
      const bytes = registryBytes()
      observed.probe = await probe.run(ctx, agent, managed, originOf)
      observed.sameList = before === await list()
      observed.sameRegistryBytes = registryBytes() === bytes
      observed.listeners = process.listenerCount('SIGINT')
    } else {
      // Deliberately ignore the original reply. Never resubmit an add.
      await command('/add-dirs "' + candidate + '" --read-only')
      observed.receipt = await queryCliRequest(ctx.commands, agent, original.request, original.rev)
      observed.requestDigest = createHash('sha256').update(original.request).digest('hex')
      observed.listed = (await list()).includes('  1 ' + candidate + ' (read-only, available)')
    }
    writeFileSync(join(base, binding.mode + '.json'), JSON.stringify(observed))
  },
})
