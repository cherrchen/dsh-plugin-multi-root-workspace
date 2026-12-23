// Disposable GitHub-hosted runners only. All credential-bearing I/O stays in
// the runner's private scratch directory or anonymous pipes.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const system = join(process.env.SystemRoot, 'System32')
const ssh = join(system, 'OpenSSH', 'ssh.exe')
const wsl = join(system, 'wsl.exe')
const node = '/usr/local/bin/node'
const npmCli = '/usr/local/lib/node_modules/npm/bin/npm-cli.js'
const workspace = '/home/fixture/work'
const port = 32223
const nodeArchive = 'node-v24.22.3-linux-x64.tar.xz'
const nodeHash = '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb'
const helperSuite = ['tests/s65-windows.live.e2e.ts']
function check(step, value) {
  if (!value) throw new Error(step)
}
function command(step, file, args, input, timeout = 600000) {
  const r = spawnSync(file, args, { input, timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true })
  if (r.status !== 0) {
    const reason = (String(r.stderr) + String(r.stdout)).replaceAll('\0', '').match(
      /0x[\da-f]{8}|WSL_E_[A-Z_]+|wsl-(?:deployment-unavailable|deployment-invalid|install-failed|probe-unavailable|distribution-unavailable|runtime-probe-failed|runtime-invalid|runtime-incompatible)|HCS_E_[A-Z_]+|ETIMEDOUT|ENOTFOUND|Permission denied|Host key verification failed|Connection refused|No such file or directory|Could not resolve|HTTP error \d+|too many requests|toomanyrequests|pull rate limit|TLS handshake timeout|no matching manifest|no space left|permission denied|failed to fetch|failed to solve|cannot connect to the docker daemon|network is unreachable|dockerfile parse error|unknown flag|command not found|no installation candidate|temporary failure/i)
    throw new Error([step, r.error?.code ?? r.status, reason?.[0]].filter(Boolean).join(' '))
  }
  return r.stdout.toString('utf8').replaceAll('\0', '').trim()
}
function download(url, path, digest) {
  command('download ' + url.split('/').pop(), 'curl.exe', ['-fsSL', '--retry', '3', '-o', path, url])
  check('download digest', createHash(digest.length === 64 ? 'sha256' : 'sha512').update(readFileSync(path)).digest('hex') === digest)
}
function key(dir, name) {
  const file = join(dir, name)
  command('generate temporary identity', join(system, 'OpenSSH', 'ssh-keygen.exe'), ['-q', '-t', 'ed25519', '-N', '', '-f', file])
  return readFileSync(file + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')
}
function configure(dir, pub) {
  check('host key format', /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(pub))
  const hostKey = 'SHA256:' + createHash('sha256').update(Buffer.from(pub.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '')
  const config = join(dir, 'ssh_config')
  const base = dir.replaceAll('\\', '/')
  writeFileSync(join(dir, 'known_hosts'), '[127.0.0.1]:' + port + ' ' + pub + '\n')
  writeFileSync(config, [
    'Host fixture', ' User fixture', 'Host w5-password-admin', ' User admin65',
    'Host *', ' HostName 127.0.0.1', ' Port ' + port, ' IdentityFile ' + base + '/identity',
    ' UserKnownHostsFile ' + base + '/known_hosts', ' GlobalKnownHostsFile none',
    ' IdentitiesOnly yes', ' BatchMode yes', ' StrictHostKeyChecking yes', ' UpdateHostKeys no', '',
  ].join('\n'))
  return { config, alias: 'fixture', hostname: '127.0.0.1', account: 'fixture', port, workspace, node, hostKey }
}
async function waitForSsh(config) {
  for (let i = 0; i < 100; i++) {
    const r = spawnSync(ssh, ['-F', config, '-o', 'ConnectTimeout=4', 'fixture', 'true'], { timeout: 7000 })
    if (r.status === 0) return
    await delay(3000)
  }
  command('pinned connection', ssh, ['-F', config, 'fixture', 'true'], undefined, 15000)
}
async function openssh(dir, suite, record) {
  const path = name => join(dir, name)
  const qemu = join(process.env.ProgramFiles, 'qemu')
  if (!existsSync(join(qemu, 'qemu-system-x86_64.exe'))) {
    command('install QEMU', 'choco.exe', ['install', 'qemu', '-y', '--no-progress'])
  }
  command('install ISO writer', 'python.exe', ['-m', 'pip', 'install', 'pycdlib==1.14.0'])
  const disk = path('debian.qcow2')
  download('https://cloud.debian.org/images/cloud/bookworm/20261217-2695/debian-12-genericcloud-amd64-20261217-2695.qcow2',
    disk, '13fdbdd402156a8ba32e985c5fdf25288d6be4e0adb24a99ae3201335d0ccc960cdb484dcb9378ed7706cf56f3294bba74a4e81e2def278f3e7881abbd16d368')
  command('resize scratch image', join(qemu, 'qemu-img.exe'), ['resize', disk, '12G'])
  download('https://nodejs.org/dist/v24.22.3/' + nodeArchive, path('node.txz'), nodeHash)
  const pub = key(dir, 'identity')
  const host = key(dir, 'host')
  const b = configure(dir, host)
  const user = { shell: '/bin/bash', ssh_authorized_keys: [pub] }
  const seed = {
    users: [{ ...user, name: 'fixture' }, { ...user, name: 'admin65', sudo: 'ALL=(ALL) NOPASSWD:ALL' }],
    ssh_keys: { ed25519_private: readFileSync(path('host'), 'utf8'), ed25519_public: host },
    ssh_genkeytypes: [], ssh_pwauth: false,
    runcmd: ['mkdir -p /mnt/seed', 'mount -o ro /dev/disk/by-label/cidata /mnt/seed',
      'tar -xJf /mnt/seed/node.txz -C /usr/local --strip-components=1',
      'install -d -o fixture -g fixture /home/fixture/work', 'touch /run/s65-ready'],
  }
  writeFileSync(path('user-data'), '#cloud-config\n' + JSON.stringify(seed))
  writeFileSync(path('meta-data'), 'instance-id: s65\nlocal-hostname: fixture-target\n')
  command('build local seed', 'python.exe', ['-', dir], `
import os, sys, pycdlib
os.chdir(sys.argv[1])
iso = pycdlib.PyCdlib()
iso.new(vol_ident='cidata', rock_ridge='1.09')
for i, name in enumerate(['user-data', 'meta-data', 'node.txz']):
    iso.add_file(name, '/F%d.;1' % i, rr_name=name)
iso.write('seed.iso')
iso.close()
`)
  const binary = join(qemu, 'qemu-system-x86_64.exe')
  record('linux', { release: 'Debian 12 20261217-2695', qemu: command('QEMU version', binary, ['--version']).split('\n')[0] })
  const vm = spawn(binary, ['-accel', 'tcg,thread=multi', '-cpu', 'max', '-m', '3072', '-smp', '2',
    '-display', 'none', '-no-reboot', '-drive', 'file=' + disk + ',if=virtio,format=qcow2',
    '-cdrom', path('seed.iso'), '-nic', 'user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:32223-:22,hostfwd=tcp:127.0.0.1:32224-:32224'],
  { stdio: 'ignore' })
  const stopped = new Promise(resolve => vm.once('close', resolve))
  const admin = (step, cmd, input) => command(step, ssh, ['-F', b.config, 'w5-password-admin', cmd], input, 900000)
  try {
    await waitForSsh(b.config)
    const versions = admin('cloud initialization', 'for i in $(seq 120); do test -f /run/s65-ready && break; sleep 1; done; test -x /usr/local/bin/node && /usr/local/bin/node -v && uname -sr')
    const sandbox = admin('Linux confinement prerequisites',
      'sudo apt-get update && sudo apt-get install -y --no-install-recommends bubblewrap curl ca-certificates >/dev/null && bwrap --version')
    record('pinned-target', { versions, hostVerified: true, sandbox: sandbox.split('\n').at(-1) })
    suite('openssh-live', ['tests/windows-openssh-runtime.live.e2e.ts'], { DSH_TEST_WINDOWS_OPENSSH_FIXTURE: JSON.stringify(b) }, 8)
    // COPY --chmod in the repository Dockerfile requires BuildKit.
    admin('Docker install', 'sudo env DEBIAN_FRONTEND=noninteractive sh -se', `
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo '1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570  /etc/apt/keyrings/docker.asc' | sha256sum -c -
chmod 644 /etc/apt/keyrings/docker.asc
echo 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable' >/etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin
systemctl start docker
usermod -aG docker admin65
`)
    record('container-runtime', { version: admin('verify Docker', 'docker --version && docker buildx version') })
    const container = 'dsh-w5-password-' + randomBytes(6).toString('hex')
    const tar = spawnSync('tar.exe', ['-C', 'tests/support/password-sshd-container', '-cf', '-', '.'])
    check('password container archive', tar.status === 0)
    admin('Docker build', 'docker build --network=host -t s65-password -', tar.stdout)
    admin('Docker startup', 'docker run -d --name ' + container + ' -p 32224:22 s65-password')
    const control = 'docker exec -i ' + container + ' /usr/local/sbin/w5-control '
    const password = randomBytes(32).toString('hex')
    admin('initialize isolated password', 'sleep 3; ' + control + 'init', password)
    const publicKey = admin('verify isolated host', control + 'host-key').split(' ').slice(0, 2).join(' ')
    const descriptor = path('private/descriptor.json')
    const prepared = suite('password-setup', helperSuite, {
      S65_DESCRIPTOR: descriptor, S65_INPUT: JSON.stringify({ container, publicKey, config: b.config, password }),
    }, 1, 'protects password fixture')
    if (prepared) suite('password-live', ['tests/windows-password-sshd.live.e2e.ts'],
      { DSH_TEST_PASSWORD_SSHD: '1', DSH_TEST_PASSWORD_SSHD_FIXTURE: descriptor }, 7)
  } finally {
    vm.kill()
    await stopped
  }
}

async function bridge(dir, suite, record, observe) {
  const created = []
  const guest = (d, script, root = false) => command(d + ' guest provisioning', wsl,
    ['-d', d, ...(root ? ['-u', 'root'] : []), '--exec', '/bin/bash', '-se'], script)
  const provision = distro => {
    const version = guest(distro, 'uname -r', true)
    check('requires running WSL2 kernel', /WSL2/i.test(version))
    record(distro, { kernel: version })
    guest(distro, `
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq openssh-client openssh-server curl ca-certificates xz-utils bubblewrap
curl --retry 3 -fsSL https://nodejs.org/dist/v24.22.3/${nodeArchive} -o /tmp/node.txz
echo "${nodeHash}  /tmp/node.txz" | sha256sum -c -
tar -C /usr/local --strip-components=1 -xJf /tmp/node.txz
useradd -ms /bin/bash initiator
printf '[user]\\ndefault=initiator\\n' > /etc/wsl.conf
`, true)
    command('restart isolated distro', wsl, ['--terminate', distro])
    const facts = guest(distro, `
test "$(id -u)" != 0
test "$(findmnt -n -o FSTYPE -T "$HOME")" = ext4
node -v
npm -v
install -dm700 ~/.ssh
ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519
`)
    record(distro + '-runtime', { facts, nonRoot: true, ext4: true })
  }
  try {
    const probe = spawnSync(wsl, ['--status'], { timeout: 30000 })
    const features = command('WSL optional features', 'powershell.exe', ['-NoProfile', '-Command',
      "'VirtualMachinePlatform','Microsoft-Windows-Subsystem-Linux' | % { (Get-WindowsOptionalFeature -Online -FeatureName $_).State.ToString() }"])
    record('wsl-preflight', { statusExit: probe.status, features })
    if (!features.startsWith('Enabled')) {
      command('WSL2 feature install (reboot may be required)', wsl, ['--install', '--no-distribution', '--web-download'])
    }
    const existing = command('enumerate WSL', 'powershell.exe', ['-NoProfile', '-Command',
      "Get-ChildItem HKCU:/Software/Microsoft/Windows/CurrentVersion/Lxss -ErrorAction SilentlyContinue | % { $_.GetValue('DistributionName') }; exit 0"])
    check('existing Ubuntu or Debian is not disposable', !/Ubuntu|Debian/i.test(existing))
    command('select WSL2', wsl, ['--set-default-version', '2'])
    command('install Ubuntu WSL2', wsl, ['--install', '-d', 'Ubuntu', '--no-launch', '--web-download'])
    created.push('Ubuntu')
    provision('Ubuntu')
    const pub = key(dir, 'identity')
    const host = guest('Ubuntu', `
useradd -ms /bin/bash fixture
install -d -m700 -o fixture -g fixture /home/fixture/.ssh
install -d -o fixture -g fixture /home/fixture/work
echo s65 > /home/fixture/work/fixture.txt
echo '${pub}' > /home/fixture/.ssh/authorized_keys
install -d /run/sshd
ssh-keygen -q -t ed25519 -N '' -f /run/s65-host
printf 'Port 32223\\nListenAddress 127.0.0.1\\nListenAddress 127.0.0.2\\nHostKey /run/s65-host\\nUsePAM yes\\nPasswordAuthentication no\\nKbdInteractiveAuthentication no\\nAllowUsers fixture\\nSubsystem sftp internal-sftp\\n' >/run/s65.conf
/usr/sbin/sshd -f /run/s65.conf
cut -d' ' -f1,2 /run/s65-host.pub
`, true)
    const b = configure(dir, host)
    const hostnames = { Ubuntu: '127.0.0.1', Debian: '127.0.0.2' }
    function connect(d) {
      const userKey = guest(d, 'cat ~/.ssh/id_ed25519.pub')
      check('guest public key', /^ssh-ed25519 [A-Za-z0-9+/=]+ [\w@.-]+$/.test(userKey))
      guest('Ubuntu', "echo '" + userKey + "' >> /home/fixture/.ssh/authorized_keys", true)
      guest(d, `
echo '[${hostnames[d]}]:32223 ${host}' > ~/.ssh/known_hosts
cat > ~/.ssh/config <<'CONFIG'
Host fixture
  HostName ${hostnames[d]}
  Port 32223
  User fixture
  StrictHostKeyChecking yes
  IdentitiesOnly yes
  BatchMode yes
  UpdateHostKeys no
  GlobalKnownHostsFile none
CONFIG
ssh fixture test -f /home/fixture/work/fixture.txt
`)
    }
    connect('Ubuntu')
    await waitForSsh(b.config)
    const install = d => {
      const pin = command('install ' + d + ' Bridge', process.execPath, ['scripts/initialize-wsl-bridge.mjs', d, node, '/usr/bin/ssh', npmCli])
      return { node, ssh: '/usr/bin/ssh', bridge: JSON.parse(pin) }
    }
    const ubuntu = install('Ubuntu')
    if (observe) {
      const nonce = randomBytes(32).toString('hex')
      const sample = '/var/lib/s66-readonly/' + nonce
      const content = randomBytes(32).toString('hex')
      guest('Ubuntu', "install -d -m755 /var/lib/s66-readonly; printf %s '" + content + "' > " + sample + "; chmod 444 " + sample, true)
      return await observe({ config: b.config, hostKey: b.hostKey, port, ubuntu, sample,
        digest: createHash('sha256').update(content).digest('hex') })
    }
    const output = join(dir, 'installed.json')
    if (suite('helper', helperSuite, { S65_OUTPUT: output, S65_GUEST: JSON.stringify(ubuntu), DSH_TEST_WINDOWS_OPENSSH_FIXTURE: JSON.stringify(b) }, 1, 'installs pinned Helper')) {
      const fixture = { distribution: 'Ubuntu', node, npmCli, ssh: '/usr/bin/ssh', alias: 'fixture',
        host: b.hostname, port, user: b.account, fingerprint: b.hostKey, root: workspace,
        ...JSON.parse(readFileSync(output, 'utf8')) }
      record('guest-helper', { protocol: 3, release: fixture.release, digestVerified: true })
      const env = { DSH_TEST_S65_WSL: JSON.stringify(fixture) }
      suite('s65-live', ['tests/integration/adapters-windows-initiator.integration.spec.ts'], env, 1, 'deploys the packaged Bridge')
      suite('switch-live', helperSuite, env, 4, 'persists real selections')
    }
    command('install Debian WSL2', wsl, ['--install', '-d', 'Debian', '--no-launch', '--web-download'])
    created.push('Debian')
    provision('Debian')
    connect('Debian')
    const records = { Ubuntu: ubuntu, Debian: install('Debian') }
    suite('wsl-paths', ['tests/windows-ssh-initiator-host.spec.ts'], {
      DSH_TEST_WSL_INITIATOR_PATHS: JSON.stringify({ Ubuntu: { node, ssh: '/usr/bin/ssh' }, Debian: { node, ssh: '/usr/bin/ssh' } }),
    }, 1, 'resolves both explicitly configured')
    suite('bridge-live', ['tests/wsl-bridge-runtime.live.e2e.ts'], {
      DSH_TEST_WSL_BRIDGE_FIXTURE: JSON.stringify({ records, windowsConfig: b.config, account: b.account, targetNode: node,
        workspace, hostKey: b.hostKey, port, hostnames, windowsHostname: b.hostname, windowsPort: port }),
      DSH_TEST_WSL_BRIDGE_TERMINATE: 'Debian',
    }, 22)
  } finally {
    for (const d of created.reverse()) command('remove isolated ' + d, wsl, ['--unregister', d])
  }
}
export async function live(lane, dir, suite, record) {
  try {
    check('requires disposable actions runner', process.env.GITHUB_ACTIONS === 'true' && process.platform === 'win32')
    command('protect scratch', 'icacls.exe', [dir, '/inheritance:r', '/grant:r', process.env.USERNAME + ':(OI)(CI)F'])
    await (lane === 'bridge' ? bridge : openssh)(dir, suite, record)
  } catch (error) {
    record('blocked', { status: 'NOT_RUN', reason: error.constructor === Error ? error.message : error.name })
    process.exitCode ||= 1
  }
}

// Only a manual run on a fresh hosted VM may provision this disposable guest.
export async function withCertificationGuest(observe) {
  check('disposable hosted Windows runner required', process.platform === 'win32'
    && process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    && process.env.S66_RUNNER === 'github-hosted' && process.env.RUNNER_OS === 'Windows')
  const dir = mkdtempSync(join(process.env.RUNNER_TEMP, 's66-guest-'))
  try {
    command('protect scratch', 'icacls.exe', [dir, '/inheritance:r', '/grant:r', process.env.USERNAME + ':(OI)(CI)F'])
    return await bridge(dir, undefined, () => {}, observe)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
