#!/usr/bin/env node
/**
 * Prepare the dedicated non-root VPS live fixture used by the Windows/WSL SSH evidence.
 * The only stdout payload is the fixture JSON; private key bytes are never read or printed.
 * Run with Node's native TypeScript transformation: node --experimental-transform-types.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateWslFixtureClient, validateWslFixtureClient } from './wsl-bridge-live-setup.mjs'
import { SSH_PEER_PACKAGES } from '../../src/compat/dsh-version.ts'
import { requireHostSshArtifact } from '../../src/compat/ssh-packages.ts'
import { createWindowsOpenSshPersonalOperations } from '../../src/remote/initiator/windows-openssh-runtime.ts'

const NODE_ARCHIVE_SHA256 = '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb'
const NODE_VERSION = 'v24.22.3'
const require = createRequire(import.meta.url)
const scriptPath = fileURLToPath(import.meta.url)
const repoRoot = resolve(dirname(scriptPath), '..', '..')

class SetupFailure extends Error {
  constructor(phase, message) {
    super(message)
    this.phase = phase
  }
}

const fail = (phase, message) => {
  throw new SetupFailure(phase, message)
}
const step = message => process.stderr.write(`[vps-live-setup] ${message}\n`)
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
const safeHost = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9.-]*$/u.test(value) && value.length <= 253
const safePathValue = value => typeof value === 'string' && !/[\p{Cc}"]/u.test(value)
const slashPath = value => value.replaceAll('\\', '/')
const configPath = value => {
  const normalized = slashPath(value)
  if (!safePathValue(normalized)) fail('input-validation', 'a local ssh config path contains an unsupported character')
  return `"${normalized}"`
}
const ed25519Public = value => typeof value === 'string' && /^ssh-ed25519\s+[A-Za-z0-9+/=]+(?:\s+\S+)?$/u.test(value.trim())
const publicParts = value => {
  const parts = value.trim().split(/\s+/)
  return { type: parts[0], payload: parts[1] }
}

function writeExclusive(path, content) {
  try {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
  } catch {
    fail('output-scratch', `refusing to replace an existing output file: ${win32.basename(path)}`)
  }
}

function parsePort(value, name) {
  if (!/^\d+$/u.test(value ?? '')) fail('input-validation', `${name} is not numeric`)
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('input-validation', `${name} is outside the unprivileged port range`)
  return port
}

function parseReceipts(file) {
  let value
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    fail('input-validation', 'the WSL deployment receipt is unreadable')
  }
  const source = value?.records ?? value
  const result = {}
  for (const distro of ['Ubuntu', 'Debian']) {
    const record = source?.[distro]
    if (typeof record?.node !== 'string' || !/^\/[A-Za-z0-9._/-]+$/u.test(record.node)
      || typeof record?.bridge?.id !== 'string' || !/^[0-9a-f]{32}$/u.test(record.bridge.id)
      || typeof record?.bridge?.treeSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.bridge.treeSha256)) {
      fail('input-validation', `the ${distro} Node or bridge deployment receipt is invalid`)
    }
    result[distro] = { node: record.node, bridge: { id: record.bridge.id, treeSha256: record.bridge.treeSha256 } }
  }
  return result
}

function validateOutputDir(outputDir) {
  if (!win32.isAbsolute(outputDir)) fail('input-validation', 'the output directory must be absolute')
  let entries
  try {
    entries = readdirSync(outputDir, { withFileTypes: true })
  } catch {
    fail('input-validation', 'the output directory is unreadable or absent')
  }
  for (const entry of entries) {
    if (entry.isFile() && ['admin_ed25519', 'admin_ed25519.pub', 'admin_known_hosts'].includes(entry.name)) continue
    if (entry.isFile() && /\.(?:log|exit)$/u.test(entry.name)) continue
    if (entry.isFile() && entry.name === 'fixture.json' && statSync(join(outputDir, entry.name)).size === 0) continue
    fail('output-scratch', `the output directory contains an unexpected entry: ${entry.name}`)
  }
  for (const name of ['admin_ed25519', 'admin_known_hosts']) {
    if (!entries.some(entry => entry.isFile() && entry.name === name)) fail('input-validation', `missing preprovisioned maintenance material ${name}`)
  }
}

function maintenanceArgs(host, user, outputDir) {
  return ['-F', 'NUL', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'GlobalKnownHostsFile=none',
    '-o', `UserKnownHostsFile=${join(outputDir, 'admin_known_hosts')}`, '-o', 'ConnectTimeout=8',
    '-i', join(outputDir, 'admin_ed25519'), `${user}@${host}`]
}

function runMaintenance(ssh, args, input, phase, timeout = 60_000) {
  const result = spawnSync(ssh, [...args, '/bin/bash', '-se'], {
    input, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  })
  if (result.error !== undefined) fail(phase, `maintenance ssh did not complete (${result.error.code ?? result.error.message})`)
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').split('\n').map(line => line.trim()).filter(line => line !== '' && !/permission denied|key fingerprint|host key/iu.test(line)).slice(0, 4).join('; ')
    fail(phase, detail === '' ? `maintenance remote step exited ${result.status}` : `maintenance remote step exited ${result.status}: ${detail}`)
  }
  return String(result.stdout ?? '')
}

function remotePrepareScript(account) {
  return `set -eu
umask 077
account=${quote(account)}
[ "$(id -u)" -ne 0 ] && [ "$(id -un)" = "$account" ] || exit 2
home=$(realpath "$HOME")
fixture="$home/dsh-vps-live"
mkdir -m 700 "$fixture"
mkdir -m 700 "$fixture/workspace"
/usr/bin/ssh-keygen -q -t ed25519 -N '' -f "$fixture/ssh_host_ed25519_key"
cd "$fixture"
node_archive=node-${NODE_VERSION}-linux-x64.tar.xz
curl --fail --silent --show-error --location --connect-timeout 10 --max-time 160 --output "$node_archive" "https://nodejs.org/dist/${NODE_VERSION}/$node_archive"
printf '%s  %s\n' ${NODE_ARCHIVE_SHA256} "$node_archive" | sha256sum -c - >&2
tar -xJf "$node_archive"
rm -- "$node_archive"
node=$(realpath node-${NODE_VERSION}-linux-x64/bin/node)
[ "$($node --version)" = ${NODE_VERSION} ]
printf '%s\n' "$fixture" "$node"
cat "$fixture/ssh_host_ed25519_key.pub"
/usr/bin/ssh-keygen -lf "$fixture/ssh_host_ed25519_key.pub" | awk '{print $2}'
`
}

// OpenSSH applies PermitOpen to direct-streamlocal channels too.
// The bridge lane needs local TCP/StreamLocal forwarding, matching the passing WSL fixture.
function remoteStartScript(account, windowsPort, bridgePort, windowsKey, ubuntuKey, debianKey) {
  return `set -eu
umask 077
account=${quote(account)}
windows_port=${quote(String(windowsPort))}
bridge_port=${quote(String(bridgePort))}
windows_key=${quote(windowsKey.trim())}
ubuntu_key=${quote(ubuntuKey.trim())}
debian_key=${quote(debianKey.trim())}
[ "$(id -u)" -ne 0 ] && [ "$(id -un)" = "$account" ] || exit 2
home=$(realpath "$HOME")
fixture="$home/dsh-vps-live"
[ -d "$fixture" ] && [ -f "$fixture/ssh_host_ed25519_key" ] && [ -d "$fixture/workspace" ] || exit 3
case "$windows_port" in ''|*[!0-9]*) exit 4;; esac
case "$bridge_port" in ''|*[!0-9]*) exit 4;; esac
[ "$windows_port" != "$bridge_port" ] || exit 4
for key in "$windows_key" "$ubuntu_key" "$debian_key"; do
  case "$key" in ssh-ed25519\\ *) ;; *) exit 5;; esac
done
if ss -lntH | awk -v port="$windows_port" '{n=split($4,a,":"); if(a[n]==port) found=1} END{exit !found}'; then echo windows-port-occupied >&2; exit 31; fi
if ss -lntH | awk -v port="$bridge_port" '{n=split($4,a,":"); if(a[n]==port) found=1} END{exit !found}'; then echo bridge-port-occupied >&2; exit 32; fi
for path in "$fixture/authorized_keys.windows" "$fixture/authorized_keys.bridge" "$fixture/sshd-windows.conf" "$fixture/sshd-bridge.conf" "$fixture/sshd-windows.pid" "$fixture/sshd-bridge.pid" "$fixture/sshd-windows.log" "$fixture/sshd-bridge.log"; do
  [ ! -e "$path" ] || exit 6
done
printf '%s\n' "$windows_key" > "$fixture/authorized_keys.windows"
printf '%s\n%s\n' "$ubuntu_key" "$debian_key" > "$fixture/authorized_keys.bridge"
chmod 600 "$fixture/authorized_keys.windows" "$fixture/authorized_keys.bridge"
write_config() {
  lane=$1
  port=$2
  forward=$3
  config="$fixture/sshd-$lane.conf"
  cat > "$config" <<EOF
Port $port
ListenAddress 0.0.0.0
HostKey $fixture/ssh_host_ed25519_key
PidFile $fixture/sshd-$lane.pid
AuthorizedKeysFile $fixture/authorized_keys.$lane
UsePAM no
StrictModes yes
PubkeyAuthentication yes
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin no
HostbasedAuthentication no
IgnoreRhosts yes
AllowUsers $account
AllowAgentForwarding no
AllowTcpForwarding $forward
AllowStreamLocalForwarding $forward
X11Forwarding no
PermitTunnel no
GatewayPorts no
PermitUserEnvironment no
PermitUserRC no
PrintMotd no
UseDNS no
LogLevel VERBOSE
Subsystem sftp /usr/lib/openssh/sftp-server
EOF
  chmod 600 "$config"
}
write_config windows "$windows_port" no
write_config bridge "$bridge_port" local
if ! /usr/sbin/sshd -t -f "$fixture/sshd-windows.conf" 2> "$fixture/sshd-windows.verify"; then echo windows-config-test-failed >&2; sed -n '1,4p' "$fixture/sshd-windows.verify" >&2; exit 41; fi
if ! /usr/sbin/sshd -t -f "$fixture/sshd-bridge.conf" 2> "$fixture/sshd-bridge.verify"; then echo bridge-config-test-failed >&2; sed -n '1,4p' "$fixture/sshd-bridge.verify" >&2; exit 42; fi
rm -f "$fixture/sshd-windows.verify" "$fixture/sshd-bridge.verify"
if ! /usr/sbin/sshd -f "$fixture/sshd-windows.conf" -E "$fixture/sshd-windows.log" 2> "$fixture/sshd-windows.launch"; then echo windows-sshd-start-failed >&2; sed -n '1,4p' "$fixture/sshd-windows.launch" >&2; exit 43; fi
if ! /usr/sbin/sshd -f "$fixture/sshd-bridge.conf" -E "$fixture/sshd-bridge.log" 2> "$fixture/sshd-bridge.launch"; then echo bridge-sshd-start-failed >&2; sed -n '1,4p' "$fixture/sshd-bridge.launch" >&2; exit 44; fi
rm -f "$fixture/sshd-windows.launch" "$fixture/sshd-bridge.launch"
for lane in windows bridge; do
  pidfile="$fixture/sshd-$lane.pid"
  pid=''
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ -s "$pidfile" ] && { pid=$(cat "$pidfile"); break; }
    sleep 0.1
  done
  case "$pid" in ''|*[!0-9]*) echo "$lane-pid-missing" >&2; exit 45;; esac
  kill -0 "$pid" 2>/dev/null || { echo "$lane-pid-not-live" >&2; exit 46; }
  owner=$(ps -o user= -p "$pid" | tr -d '[:space:]')
  [ "$owner" = "$account" ] || { echo "$lane-pid-owner-mismatch" >&2; exit 47; }
  printf '%s %s\n' "$lane" "$pid"
done
`
}

function parsePrepare(stdout) {
  const lines = stdout.trim().split('\n')
  if (lines.length !== 4) fail('remote-prepare', 'the remote preparation returned an unexpected stdout shape')
  const [fixture, targetNode, hostKeyPublic, fingerprint] = lines.map(line => line.trim())
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(fixture) || !/^\/[A-Za-z0-9._/-]+$/u.test(targetNode)) fail('remote-prepare', 'the remote fixture or Node path is not canonical and safe')
  if (!ed25519Public(hostKeyPublic)) fail('remote-prepare', 'the remote fixture host key is not an Ed25519 public key')
  if (!/^SHA256:[A-Za-z0-9+/=]+$/u.test(fingerprint)) fail('remote-prepare', 'the remote fixture host key fingerprint is invalid')
  return { fixture, targetNode, hostKeyPublic, fingerprint, workspace: `${fixture}/workspace` }
}

async function installAndProbeHelper({ windowsConfig, host, windowsPort, user, fingerprint, targetNode, workspace }) {
  const sshPackageJson = require.resolve('@deepseek-ai/dsh-ssh/package.json')
  const sshVersion = require(sshPackageJson).version
  const locations = Object.fromEntries(SSH_PEER_PACKAGES.map(name => {
    const manifest = require.resolve(`${name}/package.json`)
    return [name, { root: dirname(manifest), entry: require.resolve(name) }]
  }))
  const gate = { status: 'eligible', release: sshVersion, locations }
  const environment = {
    environmentId: 'fixture-box',
    platform: 'linux',
    endpoint: { hostname: host, port: windowsPort, user },
    credential: { kind: 'ssh-config', alias: 'fixture' },
    hostKey: fingerprint,
    helper: null,
    exec: {
      shell: ['/bin/bash', '-c'], env: { PATH: '/usr/bin:/bin' }, maxTimeoutMs: 30_000,
      stdoutLimit: 1024 * 1024, stderrLimit: 1024 * 1024, terminateGraceMs: 2_000,
    },
    transfer: { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
  }
  const operations = createWindowsOpenSshPersonalOperations({ gate, testing: { configFile: windowsConfig } })
  const connection = await operations.testConnection(environment)
  if (connection.platform !== 'linux') fail('helper-install', 'the fixture connection did not report Linux')
  if (connection.nodePath !== undefined && connection.nodePath !== targetNode) fail('helper-install', 'the fixture default Node path differs from the pinned target Node')
  const installed = await operations.installHelper(environment, targetNode)
  const artifact = requireHostSshArtifact(gate)
  if (installed.protocol !== 3 || installed.integrity !== 2 || installed.sha256 !== artifact.sha256 || !/^[0-9a-f]{64}$/u.test(installed.treeSha256)) {
    fail('helper-install', 'the installed helper artifact facts do not match the pinned Host artifact')
  }
  const probeOutput = execFileSync(process.execPath, [
    resolve(repoRoot, 'scripts', 'probe-windows-ssh-initiator.mjs'), 'windows-openssh-helper', windowsConfig, 'fixture', targetNode,
    installed.helperPath, workspace, installed.sha256, 'linux',
  ], { encoding: 'utf8', timeout: 30_000 })
  if (!/PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements/u.test(probeOutput)) {
    fail('helper-probe', 'the Helper probe did not report the expected success')
  }
  process.stderr.write(probeOutput)
  return {
    release: sshVersion,
    probe: probeOutput.trim(),
    helper: { helperPath: installed.helperPath, sha256: installed.sha256, treeSha256: installed.treeSha256 },
  }
}

async function main() {
  if (process.platform !== 'win32') fail('platform', 'vps-live-setup is Windows-only')
  const [host, user, windowsPortText, bridgePortText, debianHost, receiptsFile, outputDir, ...extra] = process.argv.slice(2)
  if (extra.length !== 0 || [host, user, windowsPortText, bridgePortText, debianHost, receiptsFile, outputDir].some(value => value === undefined)) {
    fail('input-validation', 'usage: node --experimental-transform-types tests/support/vps-live-setup.mjs <host> <user> <windows-port> <bridge-port> <debian-host> <receipts-json> <output-dir>')
  }
  if (!safeHost(host) || !safeHost(debianHost) || host === debianHost) fail('input-validation', 'hostnames must be explicit safe DNS/IPv4 values and distinct')
  if (!/^[a-z_][a-z0-9_-]*$/u.test(user)) fail('input-validation', 'the remote account name is invalid')
  const windowsPort = parsePort(windowsPortText, 'windows-port')
  const bridgePort = parsePort(bridgePortText, 'bridge-port')
  if (windowsPort === bridgePort) fail('input-validation', 'fixture ports must be distinct')
  if (!win32.isAbsolute(receiptsFile) || !win32.isAbsolute(outputDir)) fail('input-validation', 'receipt and output paths must be absolute')
  if (!safePathValue(receiptsFile) || !safePathValue(outputDir)) fail('input-validation', 'receipt and output paths contain an unsupported control or quote character')
  validateOutputDir(outputDir)
  const receipts = parseReceipts(receiptsFile)
  const systemRoot = process.env.SystemRoot
  if (typeof systemRoot !== 'string' || systemRoot === '') fail('platform', 'SystemRoot is unavailable')
  const openSshDir = win32.join(systemRoot, 'System32', 'OpenSSH')
  const ssh = win32.join(openSshDir, 'ssh.exe')
  const keygen = win32.join(openSshDir, 'ssh-keygen.exe')
  const wsl = win32.join(systemRoot, 'System32', 'wsl.exe')
  for (const file of [ssh, keygen, wsl]) {
    if (!existsSync(file)) fail('platform', `required System32 executable is absent: ${win32.basename(file)}`)
  }

  step('remote prepare started')
  const maintenance = maintenanceArgs(host, user, outputDir)
  const prepareStdout = runMaintenance(ssh, maintenance, remotePrepareScript(user), 'remote-prepare', 240_000)
  const prepared = parsePrepare(prepareStdout)
  step(`remote prepare complete: fixture=${prepared.fixture}, node=${prepared.targetNode}, host-key=${prepared.fingerprint}`)

  step('Windows fixture key generation started')
  const windowsKeyPath = join(outputDir, 'fixture_ed25519')
  execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', windowsKeyPath], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
  const windowsPublicKey = readFileSync(`${windowsKeyPath}.pub`, 'utf8').trim()
  if (!ed25519Public(windowsPublicKey)) fail('windows-key', 'the generated Windows public key is invalid')
  step('Windows fixture key generation complete')

  step('WSL bridge client generation started')
  const runNode = (distro, node, source, args = []) => execFileSync(wsl, [
    '--distribution', distro, '--exec', node, '-e', source, '--', ...args,
  ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const hostnames = { Ubuntu: host, Debian: debianHost }
  const generated = {}
  for (const distro of ['Ubuntu', 'Debian']) {
    generated[distro] = generateWslFixtureClient(runNode, distro, receipts[distro].node, hostnames[distro], user, prepared.hostKeyPublic, bridgePort)
  }
  const debianResolution = JSON.parse(runNode('Debian', receipts.Debian.node, `
const cp=require('node:child_process');
const [name,expected]=process.argv.slice(1);
const ipv4=host=>{const probe=cp.spawnSync('/usr/bin/getent',['ahostsv4',host],{encoding:'utf8',timeout:5000});return probe.status===0?(probe.stdout.trim().split(/\\s+/)[0]||''):''};
const actual=ipv4(name);
process.stdout.write(JSON.stringify({matches: actual!=='' && actual===ipv4(expected)}));
`, [debianHost, host]))
  if (debianResolution.matches !== true) fail('wsl-clients', 'Debian fixture host spellings did not resolve to the same IPv4 address')
  step('WSL bridge client generation complete')

  step('fixture sshd startup started')
  const startStdout = runMaintenance(ssh, maintenance, remoteStartScript(user, windowsPort, bridgePort, windowsPublicKey, generated.Ubuntu.publicKey, generated.Debian.publicKey), 'remote-start', 60_000)
  const pids = {}
  for (const line of startStdout.trim().split('\n')) {
    const [lane, pid] = line.trim().split(/\s+/)
    if (!['windows', 'bridge'].includes(lane) || !/^\d+$/u.test(pid ?? '')) fail('remote-start', 'the remote startup returned an invalid process report')
    pids[lane] = Number(pid)
  }
  if (pids.windows === undefined || pids.bridge === undefined) fail('remote-start', 'the remote startup did not report both sshd processes')
  step(`fixture sshd startup complete: windows pid ${pids.windows}, bridge pid ${pids.bridge}, both owned by ${user}`)

  step('Windows host-key enrollment started')
  const windowsConfig = join(outputDir, 'ssh_config')
  const windowsKnownHosts = join(outputDir, 'known_hosts')
  writeExclusive(windowsKnownHosts, '')
  const configLines = [
    'Host fixture',
    `  HostName ${host}`,
    `  User ${user}`,
    `  Port ${windowsPort}`,
    '  AddressFamily inet',
    `  IdentityFile ${configPath(windowsKeyPath)}`,
    `  UserKnownHostsFile ${configPath(windowsKnownHosts)}`,
    '  GlobalKnownHostsFile none',
    '  IdentityAgent none',
    '  IdentitiesOnly yes',
    '  BatchMode yes',
    '  StrictHostKeyChecking yes',
    '  UpdateHostKeys no',
    '  ForwardAgent no',
    '  ConnectTimeout 8',
    '',
  ]
  for (const line of configLines) {
    if (/[\p{Cc}]/u.test(line.replace('\n', ''))) fail('windows-config', 'an interpolated ssh config value contains a control character')
  }
  writeExclusive(windowsConfig, configLines.join('\n'))
  const tofu = spawnSync(ssh, ['-F', windowsConfig, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=none', 'fixture', 'true'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
  })
  if (tofu.status !== 255) fail('windows-enrollment', `unauthenticated host-key enrollment exited ${tofu.status ?? 'without a status'} instead of 255`)
  const expectedParts = publicParts(prepared.hostKeyPublic)
  const hostPattern = `[${host}]:${windowsPort}`
  const enrolled = readFileSync(windowsKnownHosts, 'utf8').split('\n').map(line => line.trim()).filter(line => line !== '' && !line.startsWith('#'))
    .filter(line => line.split(/\s+/)[0] === hostPattern)
  if (enrolled.length !== 1) fail('windows-enrollment', 'the fresh known_hosts file does not contain exactly one fixture host key')
  const [, enrolledType, enrolledPayload] = enrolled[0].split(/\s+/)
  if (enrolledType !== expectedParts.type || enrolledPayload !== expectedParts.payload) fail('windows-enrollment', 'the directly enrolled host key differs from the pinned maintenance-derived key')
  step('Windows host-key enrollment complete and pinned key matched')

  step('Windows strict authentication started')
  const identity = spawnSync(ssh, ['-F', windowsConfig, 'fixture', 'id -un'], { encoding: 'utf8', timeout: 15_000, windowsHide: true })
  if (identity.status !== 0 || identity.stdout.trim() !== user) fail('windows-authentication', 'strict Windows public-key authentication did not return the fixture account')
  step('Windows strict authentication complete')

  step('WSL bridge authentication validation started')
  for (const distro of ['Ubuntu', 'Debian']) {
    validateWslFixtureClient(runNode, distro, receipts[distro].node, generated[distro].wrapper, hostnames[distro])
  }
  step('WSL bridge authentication validation complete')

  step('helper installation started')
  const helperFacts = await installAndProbeHelper({ windowsConfig, host, windowsPort, user, fingerprint: prepared.fingerprint, targetNode: prepared.targetNode, workspace: prepared.workspace })
  step(`helper installation complete: @deepseek-ai/dsh-ssh@${helperFacts.release}; ${helperFacts.probe}`)

  const records = Object.fromEntries(['Ubuntu', 'Debian'].map(distro => [distro, {
    node: receipts[distro].node,
    ssh: generated[distro].wrapper,
    bridge: receipts[distro].bridge,
  }]))
  process.stdout.write(`${JSON.stringify({
    hostnames,
    windowsHostname: host,
    windowsPort,
    windowsConfig,
    account: user,
    targetNode: prepared.targetNode,
    workspace: prepared.workspace,
    hostKey: prepared.fingerprint,
    port: bridgePort,
    records,
    helper: helperFacts.helper,
    generated: Object.fromEntries(['Ubuntu', 'Debian'].map(distro => [distro, {
      home: generated[distro].home,
      user: generated[distro].user,
      dir: generated[distro].dir,
      config: generated[distro].config,
      knownHosts: generated[distro].knownHosts,
      wrapper: generated[distro].wrapper,
    }])),
  })}\n`)
}

try {
  await main()
} catch (error) {
  if (error instanceof SetupFailure) {
    process.stderr.write(`[vps-live-setup] FAIL ${error.phase}: ${error.message}\n`)
  } else {
    process.stderr.write(`[vps-live-setup] FAIL unexpected: ${error instanceof Error ? (error.code ?? error.name) : 'Error'}\n`)
  }
  process.exitCode = 1
}
