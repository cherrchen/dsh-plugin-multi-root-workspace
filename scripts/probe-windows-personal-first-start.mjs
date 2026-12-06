/**
 * Windows first-start product probe: a brand-new isolated `$DSH_HOME` whose
 * shared `storages` directory is created by the real DSH Host with its normal
 * inherited ACL, the shipped plugin installed by the real `dsh plugin add`,
 * and the real authenticated Connection RPC Settings channel driven over HTTP.
 *
 * Nothing is pre-created and no store path is overridden: the probe asserts
 * that the first read is "unset" (not `manifest-untrusted`), the first
 * initiator selection persists into the plugin-owned protected store, the
 * upstream-owned `storages` ACL is left byte-identical, and a second Host boot
 * restores the saved selection. Connection creation against a live SSH server
 * and browser UI clicks are out of scope (no fixture / no Electron here).
 *
 * Run: node --experimental-transform-types scripts/probe-windows-personal-first-start.mjs
 * Optional env: DSH_FIRSTSTART_EVIDENCE=<fresh json path>, DSH_FIRSTSTART_KEEP=1.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringify as yamlStringify } from 'yaml'

import { bootProfile } from './lib/profile-boot.mjs'
import { captureDsh, installPluginProfile, loadRuntimeModule, runtimeRequire } from './lib/dsh-runtime.mjs'
import { SSH_PEER_PACKAGES } from '../src/compat/dsh-version.ts'
import { SSH_SETTINGS_CHANNEL } from '../src/remote/personal-contract.ts'
import { windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'

if (process.platform !== 'win32') {
  console.error('BLOCKED: the Windows first-start product probe requires win32')
  process.exit(2)
}

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)))
const root = mkdtempSync(join(tmpdir(), 'dsh-firststart-'))
const home = join(root, 'home')
const primary = join(root, 'primary')
mkdirSync(home)
mkdirSync(primary)
process.env.DSH_HOME = home
process.env.DSH_PERMISSION_MODE = 'workspace-write'

const evidencePath = process.env.DSH_FIRSTSTART_EVIDENCE ?? join(tmpdir(), 'dsh-firststart-evidence.json')
// Optional WSL lane: DSH_FIRSTSTART_LANE=<distribution> selects it through a
// trusted runtime row; the default lane selects Windows OpenSSH.
const wslLane = process.env.DSH_FIRSTSTART_LANE ?? 'windows-openssh'
const wslNode = process.env.DSH_FIRSTSTART_WSL_NODE ?? '/usr/bin/node'
const wslSsh = process.env.DSH_FIRSTSTART_WSL_SSH ?? '/usr/bin/ssh'
const choice = wslLane === 'windows-openssh' ? { kind: 'windows-openssh' } : { kind: 'wsl', distribution: wslLane }
const evidence = { startedAt: new Date().toISOString(), root, profile: 'web', steps: [], result: 'FAIL', limitation: 'Settings channel over real HTTP; no browser UI, no live SSH fixture' }
const record = (name, ok, detail) => {
  evidence.steps.push({ name, ok, ...(detail === undefined ? {} : { detail }) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`)
  if (!ok) throw new Error(`probe step failed: ${name}`)
}
const requireCondition = (condition, message) => { if (!condition) throw new Error(message) }
const aclOf = path => execFileSync(join(windowsSystem32(), 'icacls.exe'), [path], { encoding: 'utf8' })

/** The token-bearing launcher entry URL the real web app publishes. */
function entryUrlOf(ctx, base) {
  const entries = []
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) ctx.emit(webServer, 'webserver/entry-url', base, entries)
  const entry = entries.find(candidate => candidate.open === true) ?? entries[0]
  return entry !== undefined && typeof entry.url === 'string' ? entry.url : base
}
const authenticatedEntry = (ctx, base) => {
  const connection = ctx.get('connection')
  return typeof connection?.authenticatedUrl === 'function' ? connection.authenticatedUrl(base) : entryUrlOf(ctx, base)
}
const disposeQuietly = async ctx => {
  if (ctx === undefined) return
  await Promise.race([
    Promise.resolve().then(() => ctx.fiber.dispose()).then(() => undefined, () => undefined),
    new Promise(resolve => setTimeout(resolve, 5000)),
  ])
}

let hostCtx
try {
  record('isolated-home', !existsSync(join(home, 'storages')) && !existsSync(join(root, 'storages')), { home })

  const runtimeVersion = runtimeRequire()('@deepseek-ai/dsh/package.json').version
  evidence.runtimeVersion = runtimeVersion
  const pluginPackage = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
  evidence.pluginVersion = pluginPackage.version
  requireCondition(pluginPackage.version.startsWith('0.1.'), 'unexpected plugin version')

  const installCode = await installPluginProfile('web', home, REPO)
  requireCondition(installCode === 0, 'plugin install failed')
  const dependencyInstall = await captureDsh(
    ['plugin', '--profile', 'web', 'add', '--save-exact', ...SSH_PEER_PACKAGES.map(name => `${name}@${runtimeVersion}`)],
    { DSH_HOME: home },
  )
  requireCondition(dependencyInstall.code === 0, `SSH peer install failed: ${dependencyInstall.stderr.slice(-2000)}`)

  // Only the live switch is overridden; personalPath / credentialRoot keep the
  // shipped defaults so this is the real first-start layout.
  const patchPath = join(home, 'profiles', 'web', 'cordis.patch.yml')
  writeFileSync(patchPath, yamlStringify([
    { id: 'multi-root-remote-tools', config: { enabled: true } },
    ...(choice.kind === 'windows-openssh' ? [] : [{
      // A profile patch replaces the row config, so the shipped registry
      // defaults are restated with only the trusted WSL runtime row added.
      id: 'multi-root-registry',
      config: {
        sharedStorageRoot: join(home, 'storages'),
        leasePath: join(home, 'storages', 'multi_root_workspace.lock'),
        promptsRoot: join(home, 'storages', 'multi_root_workspace.worktree-prompts'),
        maxAdditionalRoots: 16,
        backgroundRecovery: true,
        // The shipped Windows defaults are restated because a profile patch
        // replaces this row's config; only wslRuntimePaths is new here.
        remoteEnvironments: {
          personalPath: join(home, 'storages', 'multi_root_workspace.remote', 'personal.json'),
          credentialRoot: join(home, 'storages', 'multi_root_workspace.ssh'),
          legacyPersonalPath: join(home, 'storages', 'multi_root_workspace.remote-personal.json'),
          wslRuntimePaths: { [wslLane]: { node: wslNode, ssh: wslSsh } },
        },
      },
    }]),
  ]), 'utf8')
  evidence.lane = choice
  record('profile-install', true, { plugin: pluginPackage.version, runtime: runtimeVersion, sshPeers: SSH_PEER_PACKAGES.length })

  hostCtx = (await bootProfile('web', home, async ctx => {
    const { provideCmdline } = await loadRuntimeModule('@deepseek-ai/dsh-cmdline')
    provideCmdline(ctx, { args: ['--no-open', '--port', '0'], exit: () => {} })
  })).ctx

  const storages = join(home, 'storages')
  requireCondition(existsSync(storages), 'the real Host did not create the shared storages directory')
  const storagesAcl = aclOf(storages)
  evidence.storagesAcl = storagesAcl
  evidence.storagesInherited = /\(I\)/.test(storagesAcl)
  requireCondition(evidence.storagesInherited, 'expected the shared storages ACL to be inherited/non-protected')
  requireCondition(!existsSync(join(storages, 'multi_root_workspace.remote')), 'the plugin store was pre-created')
  record('host-boot', true, { port: hostCtx.get('webServer')?.port, storagesInherited: true })

  const webServer = hostCtx.get('webServer')
  requireCondition(webServer !== undefined && webServer.port > 0, 'web server missing')
  const base = `http://127.0.0.1:${webServer.port}/`
  const authenticatedUrl = authenticatedEntry(hostCtx, base)
  const authResponse = await fetch(authenticatedUrl, { redirect: 'manual' })
  const cookie = authResponse.headers.get('set-cookie')?.split(';', 1)[0]
  requireCondition(typeof cookie === 'string' && cookie.length > 0, 'auth cookie missing')
  record('http-authentication', true, { authenticated: true })

  let rpcSequence = 0
  const settingsRpc = async (endpoint, payload, authenticate = true) => {
    const response = await fetch(new URL(`${SSH_SETTINGS_CHANNEL}/${endpoint}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authenticate ? { cookie } : {}) },
      body: JSON.stringify({ type: 'client-request', rpcId: `firststart-${++rpcSequence}`, method: endpoint, payload }),
    })
    const body = await response.json().catch(() => undefined)
    return { status: response.status, body }
  }
  const settings = async (endpoint, payload) => {
    const wire = await settingsRpc(endpoint, payload)
    requireCondition(wire.status === 200, `${endpoint} HTTP ${wire.status}`)
    const result = wire.body?.result
    requireCondition(result?.ok === true, `${endpoint} not ok: ${JSON.stringify(result?.error)}`)
    return result.value
  }

  const unauthenticated = await settingsRpc('status', {}, false)
  requireCondition(unauthenticated.status === 401, 'unauthenticated settings status was not 401')

  // FIRST READ: the exact pre-fix failure was manifest-untrusted here.
  const status = await settings('status', {})
  const firstRead = {
    state: status.status?.state, code: status.status?.code ?? null, diagnostic: status.status?.diagnostic ?? null,
    revision: status.initiator?.revision, selection: status.initiator?.selection ?? null,
    selectionError: status.initiator?.selectionError ?? null,
  }
  evidence.firstRead = firstRead
  requireCondition(status.initiator !== undefined, 'initiator projection missing')
  requireCondition(status.status?.code !== 'manifest-untrusted', 'first read still reports manifest-untrusted')
  requireCondition(status.initiator.selectionError === undefined, 'first read still has a selection error')
  requireCondition(status.initiator.revision === 0 && status.initiator.selection === null, 'first read is not the unset state')
  record('first-read-unset', true, firstRead)

  // FIRST SELECT/SAVE through the scoped Settings CAS.
  const stored = await settings('sshInitiatorSelect', { revision: 0, choice })
  const selection = { revision: stored.revision, selection: stored.selection, selectionError: stored.selectionError ?? null, code: stored.status?.code ?? null }
  evidence.firstSelection = selection
  requireCondition(stored.revision === 1 && stored.selection?.kind === choice.kind, 'initiator selection was not persisted')
  if (choice.kind === 'wsl') requireCondition(stored.selection?.distribution === wslLane, 'WSL distribution was not persisted')
  requireCondition(stored.selectionError === undefined, 'saving the initiator returned a selection error')
  requireCondition(hostCtx.multiRootRegistry?.remoteInitiator?.kind === choice.kind, 'the effective initiator was not resolved')
  if (choice.kind === 'wsl') requireCondition(hostCtx.multiRootRegistry?.remoteInitiator?.distribution === wslLane, 'the effective WSL distribution is wrong')
  record('first-select', true, selection)

  const pluginDir = join(storages, 'multi_root_workspace.remote')
  const initiatorSidecar = join(pluginDir, 'personal.json.initiator.json')
  requireCondition(existsSync(initiatorSidecar), 'the protected initiator sidecar was not created in the plugin store directory')
  evidence.pluginStore = { dir: pluginDir, sidecar: true }
  // The DSH-owned shared directory must be byte-identical after plugin writes.
  requireCondition(aclOf(storages) === storagesAcl, 'the plugin modified the shared storages ACL')
  record('protected-store-created', true, { pluginDir })

  // Read the stored preference through the protected Host accessor as well.
  const { loadWindowsInitiatorSelection } = await import('../src/remote/personal/windows-initiator-selection.ts')
  const persisted = loadWindowsInitiatorSelection(join(pluginDir, 'personal.json'))
  requireCondition(persisted.revision === 1 && persisted.selection?.kind === choice.kind, 'persisted sidecar mismatch')
  record('protected-store-read', true, { revision: persisted.revision })

  await disposeQuietly(hostCtx)
  hostCtx = undefined

  // RESTART: a second Host boot on the same isolated home must restore the
  // saved selection without another selection error.
  hostCtx = (await bootProfile('web', home, async ctx => {
    const { provideCmdline } = await loadRuntimeModule('@deepseek-ai/dsh-cmdline')
    provideCmdline(ctx, { args: ['--no-open', '--port', '0'], exit: () => {} })
  })).ctx
  const webServer2 = hostCtx.get('webServer')
  const base2 = `http://127.0.0.1:${webServer2.port}/`
  const auth2 = await fetch(authenticatedEntry(hostCtx, base2), { redirect: 'manual' })
  const cookie2 = auth2.headers.get('set-cookie')?.split(';', 1)[0]
  requireCondition(typeof cookie2 === 'string', 'restart auth cookie missing')
  const restarted = await (async () => {
    const response = await fetch(new URL(`${SSH_SETTINGS_CHANNEL}/status`, base2), {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookie2 },
      body: JSON.stringify({ type: 'client-request', rpcId: 'firststart-restart', method: 'status', payload: {} }),
    })
    const body = await response.json()
    requireCondition(response.status === 200 && body?.result?.ok === true, 'restart status not ok')
    return body.result.value
  })()
  const restartView = {
    revision: restarted.initiator?.revision, selection: restarted.initiator?.selection ?? null,
    selectionError: restarted.initiator?.selectionError, code: restarted.status?.code ?? null,
  }
  evidence.restart = restartView
  requireCondition(restartView.revision === 1 && restartView.selection?.kind === choice.kind, 'the saved selection did not survive the restart')
  if (choice.kind === 'wsl') requireCondition(restartView.selection?.distribution === wslLane, 'the saved WSL distribution did not survive the restart')
  requireCondition(restartView.selectionError === undefined, 'the restart read has a selection error')
  requireCondition(restartView.code !== 'manifest-untrusted', 'the restart reports manifest-untrusted')
  requireCondition(aclOf(storages) === storagesAcl, 'the shared storages ACL changed across the restart')
  record('restart', true, restartView)

  evidence.result = 'PASS'
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error)
  console.error('FAIL:', evidence.error)
} finally {
  await disposeQuietly(hostCtx)
  evidence.finishedAt = new Date().toISOString()
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', 'utf8')
  console.log(`evidence: ${evidencePath}`)
  if (process.env.DSH_FIRSTSTART_KEEP !== '1') rmSync(root, { recursive: true, force: true })
}

if (evidence.result !== 'PASS') process.exitCode = 1
