/** Stage 4 live probe: authenticated browser Connection RPC SSH enrollment. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { stringify as yamlStringify } from 'yaml'

import { bootProfile } from './lib/profile-boot.mjs'
import { captureDsh, installPluginProfile, loadRuntimeModule, runtimeRequire } from './lib/dsh-runtime.mjs'
import { removeScratchTree } from './lib/smoke-cleanup.mjs'
import { SSH_PEER_PACKAGES } from '../src/compat/dsh-version.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import { parseSshAnswer, SSH_ENDPOINTS, SSH_SETTINGS_CHANNEL } from '../src/remote/personal-contract.ts'
import { parseRemotesView } from '../src/remote/panel-contract.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState } from '../src/remote/personal/windows-config-file.ts'
import { windowsManagedIncludeLine } from '../src/remote/personal/windows-ssh-files.ts'
import { WSL_BRIDGE_HELPER_SHA256 } from '../src/remote/initiator/wsl-deployment.ts'

if (process.platform !== 'win32') throw new Error('the Stage 4 Connection RPC probe must run on win32')
if (process.env.DSH_W5_PRODUCT_JOURNEY !== '1') throw new Error('DSH_W5_PRODUCT_JOURNEY=1 is required')
const fixturePath = process.env.DSH_W5_PRODUCT_FIXTURE
if (fixturePath === undefined || fixturePath === '') throw new Error('DSH_W5_PRODUCT_FIXTURE is required')
const evidencePath = process.env.DSH_W5_PRODUCT_EVIDENCE
if (evidencePath === undefined || evidencePath === '') throw new Error('DSH_W5_PRODUCT_EVIDENCE is required')
if (existsSync(evidencePath)) throw new Error('the evidence output path must be fresh')

const require = createRequire(import.meta.url)
const CLI = require.resolve('@deepseek-ai/dsh/lib/bin.js')
process.env.DSH_CLI = CLI
const cliVersion = execFileSync(process.execPath, [CLI, '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
if (cliVersion !== '0.2.3-alpha.3') throw new Error(`the pinned CLI is ${cliVersion}, not 0.2.3-alpha.3`)
const runtimeVersion = runtimeRequire()('@deepseek-ai/dsh/package.json').version
if (runtimeVersion !== '0.2.3-alpha.3') throw new Error(`the runtime package is ${runtimeVersion}, not 0.2.3-alpha.3`)

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)))
const laneNames = ['windows-openssh', 'Ubuntu', 'Debian']
const hex64 = /^[0-9a-f]{64}$/u
const hex32 = /^[0-9a-f]{32}$/u
const hostFingerprint = /^SHA256:[A-Za-z0-9+/=]+$/u
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'))
function requireFixture(condition, field) {
  if (!condition) throw new Error(`invalid Stage 4 fixture field: ${field}`)
}
requireFixture(laneNames.includes(fixture.lane), 'lane')
requireFixture(typeof fixture.hostname === 'string' && fixture.hostname.length > 0 && fixture.hostname.length <= 253 && !/\s/u.test(fixture.hostname), 'hostname')
requireFixture(Number.isInteger(fixture.port) && fixture.port >= 1 && fixture.port <= 65535, 'port')
requireFixture(fixture.account === 'w5product', 'account')
requireFixture(fixture.targetNode === '/opt/node/bin/node', 'targetNode')
requireFixture(fixture.workspace === '/home/w5product/workspace', 'workspace')
requireFixture(typeof fixture.hostKey === 'string' && hostFingerprint.test(fixture.hostKey), 'hostKey')
requireFixture(typeof fixture.bootstrapKey === 'string' && /^[A-Za-z]:[\\/]/u.test(fixture.bootstrapKey), 'bootstrapKey')
if (fixture.lane !== 'windows-openssh') {
  for (const distro of ['Ubuntu', 'Debian']) {
    const runtime = fixture.wslRuntimePaths?.[distro]
    requireFixture(runtime !== undefined, `wslRuntimePaths.${distro}`)
    requireFixture(typeof runtime.node === 'string' && runtime.node.startsWith('/'), `wslRuntimePaths.${distro}.node`)
    requireFixture(runtime.ssh === '/usr/bin/ssh', `wslRuntimePaths.${distro}.ssh`)
    requireFixture(typeof runtime.bridge?.id === 'string' && hex32.test(runtime.bridge.id), `wslRuntimePaths.${distro}.bridge.id`)
    requireFixture(typeof runtime.bridge?.treeSha256 === 'string' && hex64.test(runtime.bridge.treeSha256), `wslRuntimePaths.${distro}.bridge.treeSha256`)
  }
} else {
  requireFixture(fixture.wslRuntimePaths === undefined, 'wslRuntimePaths must be absent on the Host B lane')
}

const root = mkdtempSync(join(tmpdir(), 'dsh-w5-rpc-'))
const home = join(root, 'home')
const primary = join(root, 'primary')
const secure = join(root, 'secure')
mkdirSync(home, { recursive: true })
mkdirSync(primary, { recursive: true })
{
  const seed = openWindowsPersonalFiles(join(secure, 'seed'), true)
  seed.close()
}
function protectedWrite(path, text) {
  const files = openWindowsPersonalFiles(path, false)
  try { files.writeBytes(path, Buffer.from(text, 'utf8')) } finally { files.close() }
}

const evidence = {
  lane: fixture.lane,
  fixture: {
    hostname: fixture.hostname,
    port: fixture.port,
    account: fixture.account,
    targetNode: fixture.targetNode,
    workspace: fixture.workspace,
    hostKey: fixture.hostKey,
  },
  runtimeVersion,
  cliVersion,
  checks: [],
  successfulRpcMethods: [],
  successfulToolCalls: [],
  rpcTimings: [],
  completed: false,
}
const successfulRpcMethods = new Set()
const successfulToolCalls = new Set()
let stage = 'setup'
let finalError
function safeCode(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9/-]{1,80}$/u.test(value) ? value : undefined
}
function errorFact(error) {
  return {
    name: error instanceof Error ? error.name : typeof error,
    ...(safeCode(error?.code) === undefined ? {} : { code: error.code }),
    ...(typeof error?.request === 'string' && /^[A-Za-z][A-Za-z0-9]{1,60}$/u.test(error.request) ? { request: error.request } : {}),
    stage: typeof error?.probeStage === 'string' ? error.probeStage : stage,
  }
}
function writeEvidence(final = false) {
  evidence.completed = final && finalError === undefined
  evidence.successfulRpcMethods = [...successfulRpcMethods].sort()
  evidence.successfulToolCalls = [...successfulToolCalls].sort()
  if (finalError !== undefined) evidence.error = finalError
  protectedWrite(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)
}
function record(label, detail = {}) {
  evidence.checks.push({ stage, label, ok: true, detail })
  writeEvidence(false)
  console.log(`W5RPC ${label} PASS`)
}
function recordFailure(label, error) {
  evidence.checks.push({ stage, label, ok: false, error: errorFact(error) })
  writeEvidence(false)
}
async function check(label, operation) {
  try {
    const detail = await operation()
    record(label, detail ?? {})
    return detail
  } catch (error) {
    error.probeStage = stage
    recordFailure(label, error)
    throw error
  }
}
function requireCondition(condition, code) {
  if (!condition) {
    const error = new Error(code)
    error.code = code
    throw error
  }
}
const operatorProfile = process.env.USERPROFILE
if (operatorProfile === undefined || operatorProfile === '') throw new Error('USERPROFILE is required')
const operatorSshDir = join(operatorProfile, '.ssh')
const operatorConfig = join(operatorSshDir, 'config')

function powershell(scriptPath, mode, backupPath = '') {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Mode', mode, '-SshDir', operatorSshDir]
  if (backupPath !== '') args.push('-BackupFile', backupPath)
  const result = spawnSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) {
    const error = new Error(`acl-${mode}-failed`)
    error.code = `acl-${mode}-failed`
    throw error
  }
  return result.stdout.trim()
}
const aclScript = String.raw`param(
  [Parameter(Mandatory=$true)][string]$Mode,
  [Parameter(Mandatory=$true)][string]$SshDir,
  [string]$BackupFile = ''
)
$ErrorActionPreference = 'Stop'
function Read-AclFacts([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'ssh-dir-reparse' }
  $acl = [System.IO.Directory]::GetAccessControl($Path)
  $rules = @($acl.Access | ForEach-Object {
    $sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    [pscustomobject]@{
      sid = $sid
      rights = [int]$_.FileSystemRights
      inheritance = [int]$_.InheritanceFlags
      propagation = [int]$_.PropagationFlags
      type = [int]$_.AccessControlType
      inherited = [bool]$_.IsInherited
    }
  })
  [pscustomobject]@{ sddl = $acl.Sddl; protected = [bool]$acl.AreAccessRulesProtected; access = $acl.AccessToString; rules = $rules }
}
if (-not (Test-Path -LiteralPath $SshDir -PathType Container)) { throw 'ssh-dir-missing' }
if ($Mode -eq 'backup') {
  if (Test-Path -LiteralPath (Join-Path $SshDir 'config')) { throw 'operator-config-present' }
  Read-AclFacts $SshDir | ConvertTo-Json -Compress -Depth 5
  exit 0
}
if ($Mode -eq 'protect') {
  $acl = [System.IO.Directory]::GetAccessControl($SshDir)
  $acl.SetAccessRuleProtection($true, $true)
  [System.IO.Directory]::SetAccessControl($SshDir, $acl)
  $facts = Read-AclFacts $SshDir
  if (-not $facts.protected) { throw 'acl-not-protected' }
  $facts | ConvertTo-Json -Compress -Depth 5
  exit 0
}
if ($Mode -eq 'restore') {
  if ($BackupFile -eq '') { throw 'backup-missing' }
  $backup = Get-Content -LiteralPath $BackupFile -Raw | ConvertFrom-Json
  $acl = [System.IO.Directory]::GetAccessControl($SshDir)
  if ($acl.Sddl -eq $backup.sddl -and $acl.AreAccessRulesProtected -eq [bool]$backup.protected) { 'ACL_RESTORED'; exit 0 }
  foreach ($original in @($backup.rules)) {
    if (-not $original.inherited) { continue }
    $copyInheritance = $original.inheritance -band 3
    $identity = New-Object System.Security.Principal.SecurityIdentifier($original.sid)
    $copy = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $identity,
      [System.Security.AccessControl.FileSystemRights]([int]$original.rights),
      [System.Security.AccessControl.InheritanceFlags]$copyInheritance,
      [System.Security.AccessControl.PropagationFlags]([int]$original.propagation),
      [System.Security.AccessControl.AccessControlType]([int]$original.type)
    )
    [void]$acl.RemoveAccessRuleSpecific($copy)
  }
  $acl.SetAccessRuleProtection($false, $true)
  [System.IO.Directory]::SetAccessControl($SshDir, $acl)
  $facts = Read-AclFacts $SshDir
  if ($facts.sddl -ne $backup.sddl -or $facts.protected -ne [bool]$backup.protected) { throw 'acl-restore-mismatch' }
  'ACL_RESTORED'
  exit 0
}
throw 'unknown-acl-mode'
`
let aclBackupPath
let aclRestoreNeeded = false
function installAclGuard() {
  if (fixture.lane !== 'windows-openssh') return
  const scriptPath = join(secure, 'acl-operate.ps1')
  protectedWrite(scriptPath, `${aclScript}\n`)
  aclBackupPath = join(secure, 'operator-ssh-acl-backup.json')
  const backup = powershell(scriptPath, 'backup')
  protectedWrite(aclBackupPath, `${backup}\n`)
  aclRestoreNeeded = true
  powershell(scriptPath, 'protect')
  const files = openWindowsPersonalFiles(operatorConfig, false)
  files.close()
}
function restoreAclGuard() {
  if (!aclRestoreNeeded) return
  powershell(join(secure, 'acl-operate.ps1'), 'restore', aclBackupPath)
  aclRestoreNeeded = false
}

function wslGuest(script) {
  const encoded = Buffer.from(script, 'utf8').toString('base64')
  return execFileSync('wsl.exe', ['-d', fixture.lane, '--exec', '/bin/sh', '-c', `echo ${encoded} | base64 -d | /bin/sh`], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, windowsHide: true,
  })
}
function guardGuestInitial() {
  if (fixture.lane === 'windows-openssh') return undefined
  const output = wslGuest(`set -eu
sshdir="$HOME/.ssh"
config="$sshdir/config"
root="$sshdir/.dsh-personal"
for path in "$sshdir" "$config" "$root"; do
  if [ -L "$path" ]; then echo symlink; exit 2; fi
done
if [ -e "$config" ] || [ -e "$root" ]; then echo present; exit 2; fi
if [ -e "$sshdir" ]; then
  [ -d "$sshdir" ] || exit 3
  stat -c 'sshdir-mode=%a' "$sshdir"
  printf 'sshdir-entries=%s\\n' "$(find "$sshdir" -mindepth 1 -maxdepth 1 | wc -l)"
else
  echo 'sshdir-absent=1'
fi
`)
  const rows = output.trim().split(/\r?\n/u).filter(row => row.length > 0).sort()
  return { projection: rows, sshDirAbsent: rows.includes('sshdir-absent=1') }
}
function guestProjectionInfo(store, before, removeSshDir) {
  if (fixture.lane === 'windows-openssh') return { notApplicable: true }
  requireCondition(hex64.test(store), 'guest-store-invalid')
  if (before !== undefined) requireCondition(hex64.test(before), 'guest-stamp-invalid')
  const compare = before === undefined ? '' : `[ "$stamp" = '${before}' ] || exit 19\n`
  const removal = before === undefined ? `printf '%s\\n' "$stamp"\n` : `${compare}rm -- "$root/$generation/id-w5-product"
rm -- "$root/$generation/kh-w5-product"
rmdir -- "$root/$generation"
rm -- "$root/ssh_config"
rmdir -- "$root"
rm -- "$config"
[ ! -e "$config" ] && [ ! -e "$root" ] || exit 20
${removeSshDir ? 'rmdir -- "$sshdir" || exit 21\n' : ''}printf 'removed\n'
`
  const script = `set -eu
sshdir="$HOME/.ssh"
config="$sshdir/config"
root="$sshdir/.dsh-personal"
[ -f "$config" ] || exit 3
[ -d "$root" ] || exit 4
[ ! -L "$sshdir" ] && [ ! -L "$config" ] && [ ! -L "$root" ] && [ ! -L "$root/ssh_config" ] || exit 16
expected="Include \\"$root/ssh_config\\""
actual=$(cat "$config")
[ "$actual" = "$expected" ] || exit 5
first=$(sed -n '1p' "$root/ssh_config")
case "$first" in '# dsh-wsl-link-v1 '*) ;; *) exit 6 ;; esac
set -- $first
[ "$#" -eq 5 ] || exit 7
store="$3"; digest="$4"; generation="$5"
printf '%s' "$store" | grep -Eq '^[0-9a-f]{64}$' || exit 8
[ "$store" = '${store}' ] || exit 8
printf '%s' "$digest" | grep -Eq '^[0-9a-f]{64}$' || exit 9
printf '%s' "$generation" | grep -Eq '^gen-[0-9a-f-]{36}$' || exit 10
[ -d "$root/$generation" ] || exit 11
[ ! -L "$sshdir" ] && [ ! -L "$root" ] && [ ! -L "$root/$generation" ] || exit 16
uid=$(id -u)
for dir in "$sshdir" "$root" "$root/$generation"; do
  [ -d "$dir" ] && [ "$(stat -c '%u:%a' -- "$dir")" = "$uid:700" ] || exit 17
done
for file in "$config" "$root/ssh_config" "$root/$generation/id-w5-product" "$root/$generation/kh-w5-product"; do
  [ ! -L "$file" ] && [ -f "$file" ] && [ "$(stat -c '%u:%a:%h' -- "$file")" = "$uid:600:1" ] || exit 18
done
count=$(find "$root" -mindepth 1 -maxdepth 1 | wc -l)
[ "$count" -eq 2 ] || exit 12
[ -f "$root/$generation/id-w5-product" ] || exit 13
[ -f "$root/$generation/kh-w5-product" ] || exit 14
count=$(find "$root/$generation" -mindepth 1 -maxdepth 1 | wc -l)
[ "$count" -eq 2 ] || exit 15
stamp=$({ stat -c '%d:%i' -- "$sshdir" "$root" "$root/$generation"; stat -c '%d:%i:%z:%s' -- "$config" "$root/ssh_config" "$root/$generation/id-w5-product" "$root/$generation/kh-w5-product"; printf '%s\\n' "$digest" "$generation"; } | sha256sum | awk '{print $1}')
printf '%s' "$stamp" | grep -Eq '^[0-9a-f]{64}$' || exit 22
${removal}`
  const output = wslGuest(script).trim()
  if (before === undefined) {
    requireCondition(hex64.test(output), 'guest-stamp-output-invalid')
    return output
  }
  requireCondition(output === 'removed', 'guest-cleanup-output-invalid')
  return { removedExactProjection: true, stamp: before }
}

function profilePatchText(personalPath, credentialRoot, storageRoot) {
  const remoteEnvironments = {
    enabled: true,
    personalPath,
    credentialRoot,
    ...(fixture.lane === 'windows-openssh' ? {} : { wslRuntimePaths: fixture.wslRuntimePaths }),
  }
  return yamlStringify([
    {
      id: 'multi-root-registry',
      config: {
        sharedStorageRoot: storageRoot,
        leasePath: join(storageRoot, 'multi_root_workspace.lock'),
        promptsRoot: join(storageRoot, 'multi_root_workspace.worktree-prompts'),
        maxAdditionalRoots: 16,
        backgroundRecovery: true,
        remoteEnvironments,
      },
    },
    { id: 'multi-root-remote-tools', config: { enabled: true } },
  ])
}
function hostHelperSha256() {
  const packageJson = runtimeRequire().resolve('@deepseek-ai/dsh-ssh/package.json')
  const pkg = JSON.parse(readFileSync(packageJson, 'utf8'))
  requireCondition(pkg.version === runtimeVersion, 'helper-package-version-mismatch')
  return createHash('sha256').update(readFileSync(join(dirname(packageJson), 'lib', 'helper.js'))).digest('hex')
}
function entryUrlOf(ctx, base) {
  const entries = []
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) ctx.emit(webServer, 'webserver/entry-url', base, entries)
  const entry = entries.find(candidate => candidate.open === true) ?? entries[0]
  requireCondition(entry !== undefined && typeof entry.url === 'string', 'entry-url-missing')
  return entry.url
}

async function main() {
  let guestInitial
  await check('initial-filesystem-guard', async () => {
    if (existsSync(operatorConfig)) requireCondition(false, 'operator-config-present')
    installAclGuard()
    guestInitial = guardGuestInitial()
    return { windowsAclProtected: fixture.lane === 'windows-openssh', guest: guestInitial }
  })

  stage = 'profile-install'
  const profile = 'web'
  const personalPath = join(home, 'storages/multi_root_workspace.remote-personal.json')
  const credentialRoot = join(home, 'storages/multi_root_workspace.ssh')
  const storageRoot = join(home, 'storages')
  const guestStore = createHash('sha256').update(JSON.stringify([resolve(personalPath).toLowerCase(), resolve(credentialRoot).toLowerCase()])).digest('hex')
  const installCode = await installPluginProfile(profile, home, REPO)
  requireCondition(installCode === 0, 'plugin-install-failed')
  const dependencyArgs = ['plugin', '--profile', profile, 'add', '--save-exact', ...SSH_PEER_PACKAGES.map(name => `${name}@${runtimeVersion}`)]
  const dependencyInstall = await captureDsh(dependencyArgs, { DSH_HOME: home })
  requireCondition(dependencyInstall.code === 0, 'ssh-peer-install-failed')
  await check('profile-install', async () => {
    const manifest = JSON.parse(readFileSync(join(home, 'profiles', profile, 'package.json'), 'utf8'))
    const pluginPackage = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    requireCondition((manifest.dsh?.profile?.bundles ?? []).includes(pluginPackage.name), 'plugin-bundle-row-missing')
    for (const name of SSH_PEER_PACKAGES) requireCondition(manifest.dependencies?.[name] === runtimeVersion, 'ssh-peer-row-mismatch')
    requireCondition(!existsSync(personalPath), 'personal-store-preexisting')
    return { bundle: true, peerRows: SSH_PEER_PACKAGES.length, dependencyExit: dependencyInstall.code, pluginInstallExit: installCode }
  })
  const patchPath = join(home, 'profiles', profile, 'cordis.patch.yml')
  requireCondition(existsSync(patchPath), 'profile-patch-missing')
  writeFileSync(patchPath, profilePatchText(personalPath, credentialRoot, storageRoot), 'utf8')
  {
    // Create only the empty owner-private parent before the session storage uses it.
    const files = openWindowsPersonalFiles(personalPath, true)
    files.close()
  }

  stage = 'host-boot'
  process.env.DSH_PERMISSION_MODE = 'workspace-write'
  const booted = await bootProfile(profile, home, async hostCtx => {
    const { provideCmdline } = await loadRuntimeModule('@deepseek-ai/dsh-cmdline')
    provideCmdline(hostCtx, { args: ['--no-open', '--port', '0'], exit: () => {} })
  })
  const ctx = booted.ctx
  let agent
  let cookie
  let windowsConfigState
  let windowsConfigLinked = false
  let cleanupDone = false
  let guestStamp
  let guestProjectionReset = false
  const reset = () => {
    if (fixture.lane === 'windows-openssh') return { notApplicable: true }
    if (guestProjectionReset) return { alreadyReset: true }
    if (guestStamp === undefined) {
      const current = guardGuestInitial()
      requireCondition(JSON.stringify(current?.projection) === JSON.stringify(guestInitial?.projection), 'guest-projection-unproven')
      guestProjectionReset = true
      return { noProjection: true }
    }
    const result = guestProjectionInfo(guestStore, guestStamp, guestInitial?.sshDirAbsent === true)
    guestProjectionReset = true
    guestStamp = undefined
    return result
  }
  const expectedWindowsConfig = `${windowsManagedIncludeLine(credentialRoot)}
`
  const captureWindowsConfigProof = () => {
    const files = openWindowsPersonalFiles(operatorConfig, false)
    try {
      const bytes = files.readOptionalBytes(operatorConfig, 4096)
      const current = files.fileState(operatorConfig)
      if (bytes?.toString('utf8') === expectedWindowsConfig && current?.links === 1) {
        windowsConfigState = current
        windowsConfigLinked = true
        return true
      }
      return false
    } finally { files.close() }
  }
  try {
    await check('host-boot', async () => {
      const webServer = ctx.get('webServer')
      requireCondition(webServer !== undefined && Number.isInteger(webServer.port) && webServer.port > 0, 'webserver-port-missing')
      requireCondition(ctx.multiRootRegistry !== undefined, 'registry-missing')
      return { port: webServer.port }
    })

    stage = 'session-create'
    const selection = ctx.agentDefaultModel.currentSelection()
    const { installModelSelection } = await loadRuntimeModule('@deepseek-ai/dsh-agent')
    const presets = ctx.get('agentPresets')
    const presetId = presets === undefined ? undefined : (await presets.resolve(undefined)).id
    const handle = await ctx.agents.create({
      sessionId: `w5-rpc-${fixture.lane}`,
      meta: { cwd: primary, ...(presetId === undefined ? {} : { agentPreset: presetId }) },
      agentOptions: { provider: selection.provider, model: selection.model },
      setup: async agentCtx => {
        installModelSelection(agentCtx, { current: selection, assembled: undefined })
        if (presets !== undefined && presetId !== undefined) await presets.mount(agentCtx, presetId)
      },
    })
    agent = handle.agent
    agent.session.append('sandbox/mode', { mode: 'workspace-write' })
    const sessionId = agent.session.id
    await check('session-create', async () => ({ sessionId, registryServiceStable: ctx.multiRootRegistry === ctx.multiRootRegistry }))

    stage = 'http-authentication'
    const webServer = ctx.get('webServer')
    const base = `http://127.0.0.1:${webServer.port}/`
    const unauthenticated = await fetch(new URL(`${PANEL_CHANNEL}/sshState`, base), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'w5-unauthenticated', method: 'sshState', payload: { sessionId } }),
    })
    requireCondition(unauthenticated.status === 401, 'unauthenticated-not-401')
    const connection = ctx.get('connection')
    const authenticatedUrl = typeof connection?.authenticatedUrl === 'function' ? connection.authenticatedUrl(base) : entryUrlOf(ctx, base)
    const authResponse = await fetch(authenticatedUrl, { redirect: 'manual' })
    cookie = authResponse.headers.get('set-cookie')?.split(';', 1)[0]
    requireCondition(typeof cookie === 'string' && cookie.length > 0, 'auth-cookie-missing')
    await check('http-authentication', async () => ({ unauthenticatedStatus: unauthenticated.status, authenticated: true }))

    let rpcSequence = 0
    async function rawRpc(channel, endpoint, payload, authenticate = true) {
      const response = await fetch(new URL(`${channel}/${endpoint}`, base), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(!authenticate || cookie === undefined ? {} : { cookie }) },
        body: JSON.stringify({ type: 'client-request', rpcId: `w5-${fixture.lane}-${++rpcSequence}`, method: endpoint, payload }),
      })
      const body = await response.json().catch(() => undefined)
      return { status: response.status, body }
    }
    async function rpc(endpoint, payload) {
      const started = performance.now()
      let ok = false
      try {
        const wire = await rawRpc(PANEL_CHANNEL, endpoint, payload)
        requireCondition(wire.status === 200, 'rpc-http-status')
        const result = wire.body?.result
        if (result?.ok !== true) {
          const error = new Error('rpc-result-not-ok')
          error.code = safeCode(result?.error?.code) ?? 'rpc-result-not-ok'
          throw error
        }
        if (endpoint === 'remotes' || endpoint === 'addRemote' || endpoint === 'removeRemote') {
          const parsed = parseRemotesView(result.value)
          requireCondition(parsed.ok, 'remotes-answer-invalid')
          successfulRpcMethods.add(endpoint)
          ok = true
          return parsed.value
        }
        if (SSH_ENDPOINTS.includes(endpoint)) {
          const parsed = parseSshAnswer(endpoint, result.value)
          requireCondition(parsed.ok, 'ssh-answer-invalid')
          successfulRpcMethods.add(endpoint)
          ok = true
          return parsed.value
        }
        successfulRpcMethods.add(endpoint)
        ok = true
        return result.value
      } catch (error) {
        if (error !== null && typeof error === 'object' && error.request === undefined) error.request = endpoint
        throw error
      } finally {
        evidence.rpcTimings.push({ endpoint, elapsedMs: Math.round(performance.now() - started), ok })
      }
    }
    async function settingsRpc(endpoint, payload, authenticate = true) {
      try {
        const wire = await rawRpc(SSH_SETTINGS_CHANNEL, endpoint, payload, authenticate)
        if (!authenticate) return wire
        requireCondition(wire.status === 200, 'settings-http-status')
        if (wire.body?.result?.ok !== true) {
          const error = new Error('settings-result-not-ok')
          error.code = safeCode(wire.body?.result?.error?.code) ?? 'settings-result-not-ok'
          throw error
        }
        return wire.body.result.value
      } catch (error) {
        if (error !== null && typeof error === 'object' && error.request === undefined) error.request = endpoint
        throw error
      }
    }

    stage = 'initiator-select'
    await check('initiator-select', async () => {
      const settingsUnauthenticated = await settingsRpc('sshInitiatorSelect', { revision: 0, choice: null }, false)
      requireCondition(settingsUnauthenticated.status === 401, 'settings-unauthenticated-not-401')
      const choice = fixture.lane === 'windows-openssh' ? { kind: 'windows-openssh' } : { kind: 'wsl', distribution: fixture.lane }
      const selected = await settingsRpc('sshInitiatorSelect', { revision: 0, choice })
      requireCondition(selected?.selection?.kind === choice.kind, 'initiator-selection-mismatch')
      if (choice.kind === 'wsl') requireCondition(selected.selection.distribution === fixture.lane, 'initiator-distribution-mismatch')
      const effective = ctx.multiRootRegistry.remoteInitiator
      requireCondition(effective?.kind === choice.kind, 'initiator-effective-mismatch')
      if (choice.kind === 'wsl') requireCondition(effective.distribution === fixture.lane, 'initiator-effective-distribution-mismatch')
      return { selection: choice.kind, effective: effective.kind }
    })

    stage = 'connection-rpc-journey'
    const scope = payload => ({ sessionId, ...payload })
    let state
    const environmentId = 'w5-product'
    const endpoint = { hostname: fixture.hostname, port: fixture.port, user: fixture.account }
    const edit = async (method, payload) => {
      state = await rpc(method, scope({ revision: state.revision, ...payload }))
      return state
    }
    const bootstrapBuffer = (() => {
      const files = openWindowsPersonalFiles(fixture.bootstrapKey, false)
      try {
        const bytes = files.readOptionalBytes(fixture.bootstrapKey, 32_768)
        requireCondition(bytes !== undefined, 'bootstrap-key-missing')
        return bytes
      } finally { files.close() }
    })()
    try {
      await check('journey', async () => {
        state = await rpc('sshState', scope({}))
        requireCondition(state.revision === 0, 'initial-revision-not-zero')
        requireCondition(state.credentials.length === 0 && state.environments.length === 0 && state.bindings.length === 0, 'initial-state-not-empty')
        const aliases = await rpc('sshConfigAliases', scope({}))
        requireCondition(Array.isArray(aliases.aliases), 'aliases-shape-invalid')
        requireCondition(!aliases.aliases.some(alias => alias.startsWith('dsh-') || alias.includes('w5-product')), 'managed-alias-preexisting')

        state = await rpc('sshCredentialGenerate', scope({ label: 'w5 unused generated' }))
        const generated = state.credentials.find(credential => credential.label === 'w5 unused generated')
        requireCondition(generated?.kind === 'key' && typeof generated.publicKey === 'string' && typeof generated.fingerprint === 'string', 'generated-credential-view-invalid')
        const password = randomBytes(32).toString('hex')
        state = await rpc('sshCredentialPassword', scope({ label: 'w5 unused password', password }))
        const unusedPassword = state.credentials.find(credential => credential.label === 'w5 unused password')
        requireCondition(unusedPassword?.kind === 'password' && unusedPassword.publicKey === undefined && !('password' in unusedPassword), 'password-credential-view-invalid')
        for (const id of [generated.id, unusedPassword.id]) {
          state = await rpc('sshCredentialRemove', scope({ id }))
          requireCondition(!state.credentials.some(credential => credential.id === id), 'credential-remove-failed')
        }

        state = await rpc('sshCredentialImport', scope({ label: 'w5 authorized import', privateKey: bootstrapBuffer.toString('utf8') }))
        const original = state.credentials.find(credential => credential.label === 'w5 authorized import')
        requireCondition(original?.kind === 'key' && typeof original.fingerprint === 'string', 'imported-credential-view-invalid')
        const baseEnvironment = {
          environmentId,
          platform: 'linux',
          endpoint,
          credential: { kind: 'managed', credentialId: original.id },
          transfer: { maxBytes: 1_048_576, timeoutMs: 20_000 },
        }
        const expectedHelperHash = fixture.lane === 'windows-openssh' ? hostHelperSha256() : WSL_BRIDGE_HELPER_SHA256
        const enroll = async () => {
          const scan = await rpc('sshHostKeyScan', scope({ hostname: endpoint.hostname, port: endpoint.port }))
          evidence.scanTokenLength = typeof scan.token === 'string' ? scan.token.length : 0
          requireCondition(scan.keys.some(key => key.fingerprint === fixture.hostKey), 'fixture-host-key-not-scanned')
          await edit('sshEnvironmentSave', { intent: 'create', environment: baseEnvironment, hostKeyToken: scan.token, fingerprint: fixture.hostKey })
          const test = await rpc('sshEnvironmentTest', scope({ environmentId }))
          requireCondition(test.platform === 'linux', 'environment-test-not-linux')
          if (test.nodePath !== undefined) requireCondition(test.nodePath === fixture.targetNode, 'environment-test-node-mismatch')
          await edit('sshAccessKeyInstall', { environmentId })
          const access = state.environments.find(environment => environment.environmentId === environmentId)?.credential?.accessKeyId
          requireCondition(typeof access === 'string' && access !== original.id, 'access-key-not-distinct')
          const accessFingerprint = state.credentials.find(credential => credential.id === access)?.fingerprint
          requireCondition(typeof accessFingerprint === 'string' && hostFingerprint.test(accessFingerprint), 'access-key-fingerprint-invalid')
          evidence.accessKeyFingerprints = [...evidence.accessKeyFingerprints ?? [], accessFingerprint]
          const directories = await rpc('sshListDirectories', scope({ environmentId, path: fixture.workspace }))
          requireCondition(directories.path === fixture.workspace, 'workspace-canonical-path-mismatch')
          await edit('sshHelperInstall', { environmentId, nodePath: fixture.targetNode })
          const helper = state.environments.find(environment => environment.environmentId === environmentId)?.helper
          requireCondition(helper !== null && helper !== undefined, 'helper-missing')
          requireCondition(helper.protocol === 3, 'helper-protocol-mismatch')
          requireCondition(helper.nodePath === fixture.targetNode, 'helper-node-path-mismatch')
          requireCondition(helper.sha256 === expectedHelperHash, 'helper-artifact-mismatch')
          const updatedEnvironment = {
            ...baseEnvironment,
            exec: {
              shell: ['/bin/sh', '-c'],
              env: { PATH: '/usr/bin:/bin' },
              maxTimeoutMs: 30_000,
              stdoutLimit: 1_048_576,
              stderrLimit: 1_048_576,
              terminateGraceMs: 1_000,
            },
          }
          await edit('sshEnvironmentSave', { intent: 'update', environment: updatedEnvironment, fingerprint: fixture.hostKey })
          const after = state.environments.find(environment => environment.environmentId === environmentId)?.credential?.accessKeyId
          requireCondition(after === access, 'access-key-not-preserved')
          return access
        }
        const binding = {
          environmentId,
          path: fixture.workspace,
          actions: ['read', 'write', 'exec'],
          transfers: [
            { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
            { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
          ],
        }
        const firstAccess = await enroll()
        await edit('sshBindingSave', { binding })
        const rootId = state.bindings.find(row => row.environmentId === environmentId)?.rootId
        requireCondition(typeof rootId === 'string' && rootId.length > 0, 'binding-root-id-missing')
        state = await rpc('sshConfigLink', scope({}))
        if (fixture.lane === 'windows-openssh') requireCondition(captureWindowsConfigProof(), 'windows-config-proof-invalid')
        else guestStamp = guestProjectionInfo(guestStore)
        requireCondition(state.linked === true, 'config-not-linked')
        const ref = { environmentId, rootId }
        const endpointOf = view => view.endpoints.find(row => row.rootId === rootId && row.environmentId === environmentId)
        requireCondition(endpointOf(await rpc('addRemote', scope(ref)))?.state === 'registered', 'first-registration-failed')

        let toolSequence = 0
        const callTool = async (name, args) => {
          const batch = await agent.ctx.tools.execute({
            calls: [{ type: 'tool-call', id: `w5-tool-${++toolSequence}`, name, arguments: JSON.stringify(args) }],
            agent,
            signal: new AbortController().signal,
          })
          requireCondition(batch.results.length === 1, 'tool-batch-size-invalid')
          const outcome = batch.results[0]?.result
          requireCondition(outcome !== undefined && outcome.isError === false, 'tool-execution-error')
          successfulToolCalls.add(name)
          return outcome.value
        }
        const runId = randomBytes(8).toString('hex')
        const roundTrip = async label => {
          const copyLocalName = `w5-copy-${label}-${runId}.bin`
          const copyRoundtripName = `w5-roundtrip-${label}-${runId}.bin`
          const copyRemoteName = `w5-remote-${label}-${runId}.bin`
          const localCopyPath = join(primary, copyLocalName)
          const roundtripPath = join(primary, copyRoundtripName)
          const marker = randomBytes(16).toString('hex')
          const command = await callTool('remote_bash', {
            environmentId, rootId, command: `printf '%s\\n' '${marker}'`, timeoutMs: 20_000,
          })
          requireCondition(command.status === 'scope-exited' && command.exitCode === 0, 'remote-bash-not-successful')
          requireCondition(command.stdout === `${marker}\n`, 'remote-bash-marker-mismatch')
          const binary = Buffer.concat([Buffer.from(`${label}-${runId}-`, 'utf8'), randomBytes(1024), Buffer.from(`-${label}`, 'utf8')])
          writeFileSync(localCopyPath, binary)
          const upload = await callTool('remote_copy', {
            from: { environmentId: 'local', rootId: 'primary', relativePath: copyLocalName },
            to: { environmentId, rootId, relativePath: copyRemoteName },
          })
          requireCondition(upload.status === 'committed', 'remote-copy-upload-not-committed')
          const download = await callTool('remote_copy', {
            from: { environmentId, rootId, relativePath: copyRemoteName },
            to: { environmentId: 'local', rootId: 'primary', relativePath: copyRoundtripName },
          })
          requireCondition(download.status === 'committed', 'remote-copy-download-not-committed')
          const localHash = createHash('sha256').update(binary).digest('hex')
          const roundtripHash = createHash('sha256').update(readFileSync(roundtripPath)).digest('hex')
          requireCondition(roundtripHash === localHash, 'remote-copy-roundtrip-hash-mismatch')
          const remoteHash = await callTool('remote_bash', {
            environmentId, rootId, command: `sha256sum -- '${copyRemoteName}'`, timeoutMs: 20_000,
          })
          requireCondition(remoteHash.status === 'scope-exited' && remoteHash.exitCode === 0, 'remote-hash-command-failed')
          requireCondition(String(remoteHash.stdout).startsWith(`${localHash}  `), 'remote-hash-mismatch')
          record(`round-trip-${label}`, { bytes: binary.length, sha256: localHash })
        }
        const denied = async expectedCode => {
          const result = await callTool('remote_bash', { environmentId, rootId, command: 'true', timeoutMs: 5_000 })
          requireCondition(result.status === 'not-started', 'denied-command-started')
          requireCondition(result.code === expectedCode, 'denied-code-mismatch')
        }

        await roundTrip('first')
        await edit('sshBindingRemove', ref)
        // The panel lists live bindings, not the grant store's revoked rows.
        requireCondition(!state.bindings.some(row => row.environmentId === environmentId && row.rootId === rootId), 'binding-remove-failed')
        requireCondition(endpointOf(await rpc('remotes', scope({}))) === undefined, 'removed-binding-still-visible')
        await denied('endpoint-revoked')
        record('revoked-admission', { code: 'endpoint-revoked' })
        await edit('sshEnvironmentRemove', { environmentId })
        requireCondition(!state.environments.some(environment => environment.environmentId === environmentId), 'environment-remove-failed')
        const secondAccess = await enroll()
        requireCondition(secondAccess !== firstAccess, 're-enroll-reused-access-key')
        await edit('sshBindingSave', { binding })
        requireCondition(state.bindings.find(row => row.environmentId === environmentId)?.rootId === rootId, 'root-id-spelling-changed')
        state = await rpc('sshConfigLink', scope({}))
        if (fixture.lane === 'windows-openssh') requireCondition(captureWindowsConfigProof(), 'windows-config-proof-invalid')
        else guestStamp = guestProjectionInfo(guestStore)
        requireCondition(state.linked === true, 'config-not-linked')
        requireCondition(endpointOf(await rpc('remotes', scope({})))?.state === 'withheld', 'withheld-state-missing')
        await denied('endpoint-withheld')
        record('withheld-admission', { code: 'endpoint-withheld' })
        requireCondition(endpointOf(await rpc('addRemote', scope(ref)))?.state === 'registered', 're-registration-failed')
        await roundTrip('re-registered')
        const required = [
          'sshState', 'sshConfigAliases', 'sshCredentialGenerate', 'sshCredentialPassword', 'sshCredentialRemove',
          'sshCredentialImport', 'sshHostKeyScan', 'sshEnvironmentSave', 'sshEnvironmentTest', 'sshAccessKeyInstall',
          'sshListDirectories', 'sshHelperInstall', 'sshEnvironmentRemove', 'sshBindingSave', 'sshConfigLink', 'sshBindingRemove',
        ]
        requireCondition(required.every(method => successfulRpcMethods.has(method)), 'sixteen-endpoints-incomplete')
        return { rpcMethods: required.length, rootId, helperHash: expectedHelperHash }
      })
    } finally {
      bootstrapBuffer.fill(0)
    }

    stage = 'cleanup'
    await check('fixture-projection-cleanup', async () => {
      if (fixture.lane === 'windows-openssh') {
        if (windowsConfigLinked && windowsConfigState !== undefined) {
          const files = openWindowsPersonalFiles(operatorConfig, false)
          try {
            const current = files.fileState(operatorConfig)
            const bytes = files.readOptionalBytes(operatorConfig, 4096)
            requireCondition(current?.links === 1, 'windows-config-links-invalid')
            requireCondition(bytes?.toString('utf8') === expectedWindowsConfig, 'windows-config-content-changed')
            requireCondition(sameWindowsPersonalFileState(current, windowsConfigState), 'windows-config-state-changed')
            files.remove(operatorConfig, current)
            windowsConfigLinked = false
          } finally { files.close() }
        }
        return { windowsConfigRemoved: true }
      }
      return reset()
    })
    cleanupDone = true
  } finally {
    stage = 'host-dispose'
    try {
      await Promise.race([
        ctx.fiber.dispose(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('dispose-timeout')), 10_000)),
      ])
      record('host-dispose')
    } catch (error) {
      recordFailure('host-dispose', error)
      if (finalError === undefined) finalError = errorFact(error)
    }
    if (!cleanupDone) {
      try {
        if (fixture.lane === 'windows-openssh' && windowsConfigLinked && windowsConfigState !== undefined) {
          const files = openWindowsPersonalFiles(operatorConfig, false)
          try {
            const current = files.fileState(operatorConfig)
            const bytes = files.readOptionalBytes(operatorConfig, 4096)
            if (current?.links === 1 && bytes?.toString('utf8') === expectedWindowsConfig
              && sameWindowsPersonalFileState(current, windowsConfigState)) files.remove(operatorConfig, current)
          } finally { files.close() }
        } else if (fixture.lane !== 'windows-openssh') reset()
      } catch (error) {
        recordFailure('best-effort-projection-cleanup', error)
        if (finalError === undefined) finalError = errorFact(error)
      }
    }
  }
}

let cleanupError
try {
  await main()
} catch (error) {
  finalError = errorFact(error)
  console.error(`W5RPC FAIL ${stage}`)
} finally {
  if (aclRestoreNeeded) {
    stage = 'cleanup'
    try {
      restoreAclGuard()
      record('acl-restored')
    } catch (error) {
      cleanupError = errorFact(error)
      evidence.retainedScratch = root
    }
  }
  if (!aclRestoreNeeded && (fixture.lane !== 'windows-openssh' || !existsSync(operatorConfig))) {
    try { await removeScratchTree(root) } catch (error) { cleanupError ??= errorFact(error) }
  } else {
    evidence.retainedScratch = root
    cleanupError ??= { code: 'windows-config-cleanup-unconfirmed', stage: 'cleanup' }
  }
}
if (cleanupError !== undefined) evidence.cleanupError = cleanupError
if (finalError !== undefined) evidence.error = finalError
writeEvidence(finalError === undefined && cleanupError === undefined)
process.exitCode = finalError === undefined && cleanupError === undefined ? 0 : 1
