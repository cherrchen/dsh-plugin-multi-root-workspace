import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { bootProfile } from './lib/profile-boot.mjs'
import { captureDsh, installPluginProfile, loadRuntimeModule } from './lib/dsh-runtime.mjs'
import { loadSessionFixtures } from './lib/session-fixture.mjs'
import { SSH_PEER_PACKAGES } from '../src/compat/dsh-version.ts'
import { loadPersonalConfig, savePersonalConfig } from '../src/remote/personal/config.ts'
import { treeDigestSource } from '../src/remote/personal/operations.ts'
import { loadWindowsInitiatorSelection, saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { selectWindowsInitiator as selectWindowsInitiatorSettings } from '../src/remote/initiator/settings.ts'

if (process.platform !== 'win32') throw new Error('the Windows product-journey probe must run on win32')

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)))
const HARNESS = process.env.DSH_HARNESS_REPO
if (HARNESS === undefined || HARNESS === '') throw new Error('DSH_HARNESS_REPO must name the local deepseek-harness checkout')
const CLI = join(HARNESS, 'apps/cli/lib/bin.js')
if (!existsSync(CLI)) throw new Error(`the harness CLI is missing: ${CLI}`)
process.env.DSH_CLI = CLI
const { createTestSession } = await loadSessionFixtures(loadRuntimeModule)

const fixturePath = process.env.W4_FIXTURE_JSON
if (fixturePath === undefined || fixturePath === '') throw new Error('W4_FIXTURE_JSON must name the authorized SSH fixture JSON')
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
const HOST = fixture.windowsHostname ?? '127.0.0.1'
const PORT = fixture.port
assert(Number.isInteger(PORT) && PORT > 0 && PORT <= 65535, 'invalid WSL SSH fixture port')
const WINDOWS_PORT = fixture.windowsPort ?? 32223
assert(Number.isInteger(WINDOWS_PORT) && WINDOWS_PORT > 0 && WINDOWS_PORT <= 65535, 'invalid Windows SSH fixture port')
// Port 32223 serves the dedicated Windows test identity; the WSL fixture on PORT serves only generated distro keys.
const USER = fixture.account
const ENV_ID = 'fixture-box'
const ROOT_ID = 'workspace'
const HELPER_PATH = fixture.helper?.helperPath ?? `/home/${USER}/.dsh-helper/0.2.3-alpha.2/helper-entry.mjs`
const runId = `w4-${process.pid}-${Date.now().toString(36)}`
const wslProductDir = distro => `${fixture.generated[distro].dir}/w4-product-${runId}`

const root = mkdtempSync(join(tmpdir(), 'dsh-w4-product-'))
const home = join(root, 'home')
const userProfile = join(root, 'userprofile')
const primary = join(root, 'primary')
mkdirSync(home, { recursive: true })
mkdirSync(userProfile, { recursive: true })
mkdirSync(primary, { recursive: true })
const operatorProfile = process.env.USERPROFILE
if (operatorProfile === undefined || operatorProfile === '') throw new Error('USERPROFILE is required to reach the real Windows OpenSSH user config path')
process.env.DSH_HOME = home
process.env.USERPROFILE = userProfile
process.env.HOME = userProfile

const evidencePath = process.env.W4_PRODUCT_EVIDENCE ?? join(root, 'product-journey-evidence.json')
const evidence = []
function record(step, ok, detail = {}) {
  const item = { step, ok, detail, at: new Date().toISOString() }
  evidence.push(item)
  console.log(`W4JOURNEY ${step} ${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(detail)}`)
  writeEvidence({ completed: false, intermediate: true })
}
function writeEvidence(final) {
  const failed = evidence.filter(item => !item.ok).map(item => item.step)
  writeFileSync(evidencePath, `${JSON.stringify({ fixture: { host: HOST, port: PORT, windowsPort: WINDOWS_PORT, user: USER }, final, failed, evidence }, null, 2)}\n`, 'utf8')
}
async function waitFor(label, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = predicate()
      if (last) return last
    } catch (error) { last = error }
    await new Promise(resolveWait => setTimeout(resolveWait, 200))
  }
  throw new Error(`${label} timed out: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}
const shellQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`
function wsl(distro, script) {
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return execFileSync('wsl.exe', ['-d', distro, '-u', fixture.generated[distro].user ?? USER, '--exec', '/bin/sh', '-c', `echo ${encoded} | base64 -d | /bin/sh`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}
function yamlScalar(value) { return JSON.stringify(String(value).replace(/\\/g, '/')) }

function prepareWslProductClients() {
  for (const distro of ['Ubuntu', 'Debian']) {
    const generated = fixture.generated[distro]
    const script = `set -eu
src=${shellQuote(generated.dir)}
dst=${shellQuote(wslProductDir(distro))}
umask 077
mkdir -m 700 "$dst"
cp "$src/client" "$dst/client"
cp "$src/client.pub" "$dst/client.pub"
chmod 600 "$dst/client"
chmod 644 "$dst/client.pub"
keyline=$(cat "$src/known_hosts")
set -- $keyline
printf '[${HOST}]:${PORT} %s %s\\n' "$2" "$3" > "$dst/known_hosts"
cat > "$dst/ssh_config" <<EOF
Host fixture
  HostName ${HOST}
  Port ${PORT}
  User ${USER}
  IdentityFile $dst/client
  UserKnownHostsFile $dst/known_hosts
  GlobalKnownHostsFile /dev/null
  IdentityAgent none
  IdentitiesOnly yes
  AddressFamily inet
  StrictHostKeyChecking yes
  UpdateHostKeys no
  ForwardAgent no
  BatchMode yes
  ConnectTimeout 8
EOF
cat > "$dst/ssh" <<EOF
#!/bin/sh
exec /usr/bin/ssh -F ${shellQuote(`${wslProductDir(distro)}/ssh_config`)} "\\$@"
EOF
chmod 755 "$dst/ssh"
"$dst/ssh" fixture true
`
    wsl(distro, script)
  }
}

function operatorSshConfigPath() {
  return join(operatorProfile, '.ssh', 'config')
}
function assertOperatorConfigAbsent(phase) {
  const path = operatorSshConfigPath()
  if (existsSync(path)) throw new Error(`operator SSH config is present ${phase}; refusing to touch unrelated state`)
}
function writeIsolatedWindowsSshConfig() {
  if (process.env.W4_PRODUCT_ALLOW_OPERATOR_SSH_CONFIG !== '1') {
    throw new Error('W4_PRODUCT_ALLOW_OPERATOR_SSH_CONFIG=1 is required because Windows OpenSSH reads the real operator user config path; the probe writes one exact fixture-only stanza and removes it only if unchanged')
  }
  assertOperatorConfigAbsent('before product fixture enrollment')
  const sshDir = join(userProfile, '.ssh')
  mkdirSync(sshDir, { recursive: true })
  const fixtureDir = dirname(fixture.windowsConfig)
  const keyPath = join(fixtureDir, 'fixture_ed25519')
  const hostPattern = `[${HOST}]:${WINDOWS_PORT}`
  const knownHostsLine = readFileSync(join(fixtureDir, 'known_hosts'), 'utf8').split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .find(line => line.split(/\s+/u)[0] === hostPattern && line.split(/\s+/u)[1] === 'ssh-ed25519')
  assert.notEqual(knownHostsLine, undefined, `the fixture known_hosts does not pin ${hostPattern} with a direct Ed25519 entry`)
  const knownHostsPath = join(sshDir, 'known_hosts')
  writeFileSync(knownHostsPath, `${knownHostsLine}\n`, 'utf8')
  const operatorConfig = operatorSshConfigPath()
  const marker = '# dsh-w4-product-journey-fixture'
  const text = `${marker}\nHost fixture\n  HostName ${HOST}\n  Port ${WINDOWS_PORT}\n  User ${USER}\n  IdentityFile ${keyPath.replace(/\\/g, '/')}\n  UserKnownHostsFile ${knownHostsPath.replace(/\\/g, '/')}\n  GlobalKnownHostsFile none\n  IdentityAgent none\n  IdentitiesOnly yes\n  AddressFamily inet\n  StrictHostKeyChecking yes\n  UpdateHostKeys no\n  ForwardAgent no\n  BatchMode yes\n  ConnectTimeout 8\n`
  writeFileSync(operatorConfig, text, { encoding: 'utf8', flag: 'wx' })
  return { path: operatorConfig, text }
}

function removeOperatorFixtureConfig(installed) {
  if (!existsSync(installed.path)) return
  if (readFileSync(installed.path, 'utf8') === installed.text) rmSync(installed.path, { force: true })
}

function profilePatch() {
  const personalPath = join(home, 'storages/multi_root_workspace.remote-personal.json')
  const credentialRoot = join(home, 'storages/multi_root_workspace.ssh')
  const storageRoot = join(home, 'storages')
  const lines = [
    '- id: multi-root-registry',
    '  config:',
    `    sharedStorageRoot: ${yamlScalar(storageRoot)}`,
    `    leasePath: ${yamlScalar(join(storageRoot, 'multi_root_workspace.lock'))}`,
    `    promptsRoot: ${yamlScalar(join(storageRoot, 'multi_root_workspace.worktree-prompts'))}`,
    '    maxAdditionalRoots: 16',
    '    backgroundRecovery: true',
    '    remoteEnvironments:',
    '      enabled: true',
    `      personalPath: ${yamlScalar(personalPath)}`,
    `      credentialRoot: ${yamlScalar(credentialRoot)}`,
    '      wslRuntimePaths:',
  ]
  for (const distro of ['Ubuntu', 'Debian']) {
    const recordInfo = fixture.records[distro]
    lines.push(
      `        ${distro}:`,
      `          node: ${yamlScalar(recordInfo.node)}`,
      `          ssh: ${yamlScalar(`${wslProductDir(distro)}/ssh`)}`,
      '          bridge:',
      `            id: ${yamlScalar(recordInfo.bridge.id)}`,
      `            treeSha256: ${yamlScalar(recordInfo.bridge.treeSha256)}`,
    )
  }
  lines.push(
    '- id: multi-root-remote-tools',
    '  config:',
    '    enabled: true',
  )
  return `${lines.join('\n')}\n`
}

function helperTreeDigest() {
  const source = `const{createHash}=require("node:crypto"),{readdirSync,readFileSync,readlinkSync}=require("node:fs"),{join}=require("node:path");const digest=${treeDigestSource};console.log(digest(process.argv[1]))`
  const helperTree = posix.join(posix.dirname(HELPER_PATH), 'node_modules')
  const command = `${shellQuote(fixture.targetNode)} -e ${shellQuote(source)} -- ${shellQuote(helperTree)}`
  const ssh = join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe')
  const digest = execFileSync(ssh, ['-F', fixture.windowsConfig, '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', 'fixture', command], { encoding: 'utf8', timeout: 30_000, windowsHide: true }).trim()
  assert.match(digest, /^[0-9a-f]{64}$/u)
  if (fixture.helper !== undefined) assert.equal(digest, fixture.helper.treeSha256, 'remote Helper tree differs from its setup receipt')
  return digest
}


async function seedPersonal(personalPath, helperTree) {
  const config = {
    schemaVersion: 2,
    revision: 1,
    environments: [{
      environmentId: ENV_ID,
      displayName: 'isolated SSH fixture',
      platform: 'linux',
      endpoint: { hostname: HOST, port: WINDOWS_PORT, user: USER },
      credential: { kind: 'ssh-config', alias: 'fixture' },
      hostKey: fixture.hostKey,
      helper: {
        helperPath: HELPER_PATH,
        sha256: fixture.helper?.sha256 ?? '8cf436d3657343765ea0031bcc6e78edb20580fb9c2595fd7bb08b193021f40e',
        protocol: 3,
        integrity: 2,
        treeSha256: helperTree,
        nodePath: fixture.targetNode,
      },
      exec: {
        shell: ['/bin/sh', '-c'],
        env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
        maxTimeoutMs: 60000,
        stdoutLimit: 1024 * 1024,
        stderrLimit: 1024 * 1024,
        terminateGraceMs: 1000,
      },
      transfer: { maxBytes: 1024 * 1024, timeoutMs: 20000 },
    }],
    bindings: [{
      environmentId: ENV_ID,
      rootId: ROOT_ID,
      primary,
      path: fixture.workspace,
      actions: ['read', 'write', 'exec'],
      transfers: [
        { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
        { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
      ],
    }],
  }
  await savePersonalConfig(personalPath, config, 0)
}

function registryView(registry) {
  return {
    remoteStatus: registry.remoteStatus,
    remoteInitiator: registry.remoteInitiator,
    remoteManifestDigest: registry.remoteManifestDigest,
    remoteWslRuntime: registry.remoteWslInitiatorRuntime !== undefined,
    remoteWindowsRuntime: registry.remoteWindowsOpenSshInitiatorRuntime !== undefined,
  }
}
async function refreshAndWait(registry, expected) {
  await registry.refreshRemotePersonal()
  return await waitFor(`remote plane ${expected}`, () => {
    const status = registry.remoteStatus
    if (expected === 'ready' && status.state === 'ready') return registryView(registry)
    if (expected !== 'ready' && status.state !== 'ready') return registryView(registry)
    return undefined
  })
}
async function selectInitiator(personalPath, registry, choice) {
  const before = loadWindowsInitiatorSelection(personalPath)
  const savedView = await selectWindowsInitiatorSettings(registry, { revision: before.revision, choice })
  const view = await refreshAndWait(registry, choice === null ? 'not-ready' : 'ready')
  return { before, saved: { revision: savedView.revision, selection: savedView.selection }, view }
}
async function ensureRegistered(registry) {
  const ref = { environmentId: ENV_ID, rootId: ROOT_ID }
  try {
    const snapshot = await registry.remoteList(primary)
    if (snapshot.grants.some(grant => grant.environmentId === ENV_ID && grant.rootId === ROOT_ID && grant.state === 'registered')) return { reused: true, snapshot }
  } catch {}
  return { reused: false, snapshot: await registry.addRemote(primary, ref) }
}
function toolResultSummary(result) {
  if (result === null || result === undefined || typeof result !== 'object') return { value: result }
  const summary = { isError: result.isError === true }
  const text = Array.isArray(result.content) ? result.content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : undefined
  if (text !== undefined) summary.text = text
  if (result.structuredContent !== undefined) summary.structuredContent = result.structuredContent
  return summary
}

function toolPayload(summary) {
  if (typeof summary?.text !== 'string') return undefined
  try { return JSON.parse(summary.text) } catch { return undefined }
}
function remoteToolsPass(tools, token) {
  const bash = toolPayload(tools.bash)
  const copy = toolPayload(tools.copy)
  const verify = toolPayload(tools.verify)
  return bash?.status === 'scope-exited' && bash.exitCode === 0 && bash.stdout === token
    && copy?.status === 'committed' && copy.bytes > 0
    && verify?.status === 'scope-exited' && verify.exitCode === 0 && verify.stdout === 'copy-verified'
}
async function executeCall(ctx, session, name, args, callId) {
  const agent = { id: session.id, session, ctx, options: {} }
  const signal = new AbortController().signal
  const call = { type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }
  if (typeof ctx.tools.setExecutor === 'function') {
    const batch = await ctx.tools.execute({ calls: [call], agent, signal })
    return batch.results[0].result
  }
  return await ctx.tools.execute({ callId, name, arguments: args, agent, signal })
}
async function makeSession(ctx) {
  const { SessionId } = await loadRuntimeModule('@deepseek-ai/dsh-session')
  const session = createTestSession(ctx, SessionId(`${runId}-${evidence.length}`), { meta: { cwd: primary } })
  if (ctx.permissionPresets?.set) ctx.permissionPresets.set(session, 'workspace-write')
  return session
}
async function runRemoteBashOnly(ctx, label) {
  const session = await makeSession(ctx)
  const result = await executeCall(ctx, session, 'remote_bash', { environmentId: ENV_ID, rootId: ROOT_ID, cwdRelative: '', command: 'printf withheld-probe', timeoutMs: 15000 }, `${runId}-${label}-bash-only`)
  const summary = toolResultSummary(result)
  return { summary, payload: toolPayload(summary) }
}
async function runRemoteTools(ctx, label) {
  const session = await makeSession(ctx)
  const token = `${label}-${runId}`
  const bash = await executeCall(ctx, session, 'remote_bash', { environmentId: ENV_ID, rootId: ROOT_ID, cwdRelative: '', command: `printf '${token}'`, timeoutMs: 15000 }, `${runId}-${label}-bash`)
  const uploadRel = `${token}.txt`
  writeFileSync(join(primary, uploadRel), `product ${token}\n`, 'utf8')
  await executeCall(ctx, session, 'remote_bash', { environmentId: ENV_ID, rootId: ROOT_ID, cwdRelative: '', command: 'mkdir -p .w4-product', timeoutMs: 15000 }, `${runId}-${label}-mkdir`)
  const copy = await executeCall(ctx, session, 'remote_copy', {
    from: { environmentId: 'local', rootId: 'primary', relativePath: uploadRel },
    to: { environmentId: ENV_ID, rootId: ROOT_ID, relativePath: `.w4-product/${uploadRel}` },
  }, `${runId}-${label}-copy`)
  const verify = await executeCall(ctx, session, 'remote_bash', { environmentId: ENV_ID, rootId: ROOT_ID, cwdRelative: '', command: `test "$(cat .w4-product/${uploadRel})" = 'product ${token}' && printf copy-verified`, timeoutMs: 15000 }, `${runId}-${label}-verify`)
  return { token, bash: toolResultSummary(bash), copy: toolResultSummary(copy), verify: toolResultSummary(verify) }
}
async function disposeQuietly(ctx, label) {
  let timer
  const timeout = new Promise(resolveWait => { timer = setTimeout(() => resolveWait(false), 5000) })
  const disposal = Promise.resolve().then(() => ctx.fiber.dispose()).then(() => 'fulfilled', error => ({ outcome: 'rejected', error: error instanceof Error ? error.name : typeof error }))
  const settled = await Promise.race([disposal, timeout])
  clearTimeout(timer)
  record(`host-dispose-${label}`, settled === 'fulfilled', settled === 'fulfilled' ? { outcome: 'fulfilled' } : settled === false ? { outcome: 'timed-out-after-5000ms' } : settled)
}

let operatorSshConfig

async function main() {
  assertOperatorConfigAbsent('before product launch')
  process.stdout.write(`W4JOURNEY setup root=${root}\n`)
  prepareWslProductClients()
  operatorSshConfig = writeIsolatedWindowsSshConfig()
  const profile = 'w4-product'
  const installCode = await installPluginProfile(profile, home, REPO)
  assert.equal(installCode, 0, `dsh plugin add exited ${installCode}`)
  const sshArgs = ['plugin', '--profile', profile, 'add', '--save-exact', ...SSH_PEER_PACKAGES.map(name => `${name}@0.2.3-alpha.2`)]
  const sshInstall = await captureDsh(sshArgs, { DSH_HOME: home })
  record('ssh-dependency-install', sshInstall.code === 0, {
    command: `node ${CLI} ${sshArgs.join(' ')}`, exitCode: sshInstall.code, stdout: sshInstall.stdout, stderr: sshInstall.stderr,
  })
  assert.equal(sshInstall.code, 0, `SSH dependency install exited ${sshInstall.code}`)
  const patchPath = join(home, 'profiles', profile, 'cordis.patch.yml')
  assert.equal(existsSync(patchPath), true, `installed profile missing: ${patchPath}`)
  writeFileSync(patchPath, profilePatch(), 'utf8')
  const personalPath = join(home, 'storages/multi_root_workspace.remote-personal.json')
  const helperTree = helperTreeDigest()
  await seedPersonal(personalPath, helperTree)
  record('setup', true, { fixturePath, helperTree, profile: patchPath })

  const first = await bootProfile(profile, home)
  const ctx = first.ctx
  const registry = ctx.multiRootRegistry
  try {
    await waitFor('initial remote classification', () => registry.remoteStatus.state !== 'disabled')
    record('initial-unset', registry.remoteStatus.state !== 'ready', registryView(registry))

    const selectB = await selectInitiator(personalPath, registry, { kind: 'windows-openssh' })
    record('first-select-windows-openssh', selectB.view.remoteInitiator?.kind === 'windows-openssh' && selectB.saved.revision === 1, { selectionRevision: selectB.saved.revision, ...selectB.view })
    const registrationB = await ensureRegistered(registry)
    record('register-endpoint-windows-openssh', true, { reused: registrationB.reused, state: registrationB.snapshot.grants[0]?.state })
    const toolsB = await runRemoteTools(ctx, 'B')
    record('remote-tools-windows-openssh', remoteToolsPass(toolsB, toolsB.token), toolsB)
  } finally { await disposeQuietly(ctx, 'first-selection') }

  const second = await bootProfile(profile, home)
  const ctx2 = second.ctx
  const registry2 = ctx2.multiRootRegistry
  try {
    const restarted = await waitFor('restart activation', () => registry2.remoteStatus.state === 'ready' ? registryView(registry2) : undefined)
    const stored = loadWindowsInitiatorSelection(personalPath)
    record('restart-activates-selection', restarted.remoteInitiator?.kind === 'windows-openssh' && stored.selection?.kind === 'windows-openssh', { storedRevision: stored.revision, ...restarted })
    const toolsRestart = await runRemoteTools(ctx2, 'restartB')
    record('remote-tools-after-restart', remoteToolsPass(toolsRestart, toolsRestart.token), toolsRestart)

    // The switch uses the dedicated WSL-only target port; Windows OpenSSH evidence above used WINDOWS_PORT.
    const personal = loadPersonalConfig(personalPath)
    await savePersonalConfig(personalPath, { ...personal, revision: personal.revision + 1, environments: personal.environments.map(environment => environment.environmentId === ENV_ID ? { ...environment, endpoint: { ...environment.endpoint, port: PORT } } : environment) }, personal.revision)
    const switchUbuntu = await selectInitiator(personalPath, registry2, { kind: 'wsl', distribution: 'Ubuntu' })
    record('switch-windows-openssh-to-wsl-ubuntu', switchUbuntu.view.remoteInitiator?.kind === 'wsl' && switchUbuntu.view.remoteInitiator?.distribution === 'Ubuntu' && switchUbuntu.saved.revision === 2, { selectionRevision: switchUbuntu.saved.revision, ...switchUbuntu.view })
    const withheldUbuntu = await runRemoteBashOnly(ctx2, 'ubuntu-withheld')
    record('switch-to-wsl-withholds-stale-endpoint', withheldUbuntu.payload?.status === 'not-started' && withheldUbuntu.payload?.code === 'endpoint-withheld', withheldUbuntu.summary)
    const registrationC = await ensureRegistered(registry2)
    record('register-endpoint-wsl-ubuntu', registrationC.snapshot.grants.some(grant => grant.environmentId === ENV_ID && grant.rootId === ROOT_ID && grant.state === 'registered'), { reused: registrationC.reused, state: registrationC.snapshot.grants[0]?.state })
    const toolsUbuntu = await runRemoteTools(ctx2, 'CUbuntu')
    record('remote-tools-wsl-ubuntu', remoteToolsPass(toolsUbuntu, toolsUbuntu.token), toolsUbuntu)

    const switchDebian = await selectInitiator(personalPath, registry2, { kind: 'wsl', distribution: 'Debian' })
    record('switch-wsl-distribution', switchDebian.view.remoteInitiator?.kind === 'wsl' && switchDebian.view.remoteInitiator?.distribution === 'Debian' && switchDebian.saved.revision === 3, { selectionRevision: switchDebian.saved.revision, ...switchDebian.view })
    const withheldDebian = await runRemoteBashOnly(ctx2, 'debian-withheld')
    record('switch-wsl-distribution-withholds-stale-endpoint', withheldDebian.payload?.status === 'not-started' && withheldDebian.payload?.code === 'endpoint-withheld', withheldDebian.summary)
    const registrationDebian = await ensureRegistered(registry2)
    record('register-endpoint-wsl-debian', registrationDebian.snapshot.grants.some(grant => grant.environmentId === ENV_ID && grant.rootId === ROOT_ID && grant.state === 'registered'), { reused: registrationDebian.reused, state: registrationDebian.snapshot.grants[0]?.state })
    const toolsDebian = await runRemoteTools(ctx2, 'CDebian')
    record('remote-tools-wsl-debian', remoteToolsPass(toolsDebian, toolsDebian.token), toolsDebian)

    let invalidError
    try { await selectWindowsInitiatorSettings(registry2, { revision: loadWindowsInitiatorSelection(personalPath).revision, choice: { kind: 'wsl', distribution: 'NotARealDistro' } }) }
    catch (error) { invalidError = { name: error.name, code: error.code, message: error.message } }
    const invalidSelection = loadWindowsInitiatorSelection(personalPath)
    record('invalid-selection-refused', invalidError?.code === 'wsl-distribution-untrusted' && invalidSelection.revision === 3 && invalidSelection.selection?.distribution === 'Debian', { error: invalidError, stored: invalidSelection })

    // Seed the exact persisted post-disappearance state through the protected
    // sidecar CAS; the real Registry resolver then classifies it.
    const savedMissing = await saveWindowsInitiatorSelection(personalPath, invalidSelection.revision, { kind: 'wsl', distribution: 'MissingDistroForProbe' }).then(() => true, error => ({ error: error.message }))
    record('disappeared-distribution-state-seeded', savedMissing === true, { saveOutcome: savedMissing, method: 'protected-sidecar-cas-precondition' })
    if (savedMissing === true) {
      await registry2.refreshRemotePersonal()
      const missingStatus = await waitFor('disappeared distribution classification', () => registry2.remoteStatus.state === 'platform-deferred' ? registryView(registry2) : undefined)
      record('disappeared-distribution-status', missingStatus.remoteStatus.code === 'wsl-distribution-unavailable' && missingStatus.remoteWslRuntime === false, missingStatus)
    }
  } finally { await disposeQuietly(ctx2, 'switching') }

  // Restore a valid persisted selection while no Host is open so the multi-Host
  // cell starts from the same effective initiator generation.
  await saveWindowsInitiatorSelection(personalPath, loadWindowsInitiatorSelection(personalPath).revision, { kind: 'wsl', distribution: 'Debian' })

  const hostA = await bootProfile(profile, home)
  let hostB
  try {
    hostB = await bootProfile(profile, home)
    await waitFor('multi-Host remote readiness', () => hostA.ctx.multiRootRegistry.remoteStatus.state === 'ready' && hostB.ctx.multiRootRegistry.remoteStatus.state === 'ready')
    await waitFor('multi-Host authority settlement', () => hostA.ctx.multiRootRegistry.available && hostB.ctx.multiRootRegistry.available)
    const states = {
      a: { authority: hostA.ctx.multiRootRegistry.authority.kind, remote: hostA.ctx.multiRootRegistry.remoteStatus },
      b: { authority: hostB.ctx.multiRootRegistry.authority.kind, remote: hostB.ctx.multiRootRegistry.remoteStatus },
    }
    const usable = states.a.remote.state === 'ready' && states.b.remote.state === 'ready'
    const expectedRoles = states.a.authority === 'active' && states.b.authority === 'follower'
    record('multiple-hosts-open', usable && expectedRoles, states)
  } finally {
    if (hostB) await disposeQuietly(hostB.ctx, 'multi-host-b')
    await disposeQuietly(hostA.ctx, 'multi-host-a')
  }

  writeEvidence({ completed: true })
  if (evidence.some(item => !item.ok)) process.exitCode = 1
  console.log(`W4JOURNEY evidence=${evidencePath}`)
}

try {
  await main()
} catch (error) {
  record('probe-failed', false, { message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined })
  writeEvidence({ completed: false, error: error instanceof Error ? error.message : String(error) })
  console.error(error)
  process.exitCode = 1
} finally {
  if (operatorSshConfig !== undefined) removeOperatorFixtureConfig(operatorSshConfig)
  if (process.env.W4_PRODUCT_KEEP !== '1') rmSync(root, { recursive: true, force: true })
  if (operatorSshConfig !== undefined) assertOperatorConfigAbsent('after product fixture cleanup')
  // In-process profile boots can retain host runtime handles even after a
  // bounded fiber disposal. Evidence and operator cleanup are complete here;
  // exiting explicitly keeps the probe bounded and the disposal cells above
  // record whether clean shutdown was actually proven.
  process.exit(process.exitCode ?? 0)
}
