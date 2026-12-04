#!/usr/bin/env node
/**
 * Prepare the ephemeral client keys/configs and isolated stream-local sshd for the live WSL Bridge fixture.
 * The only stdout payload is the JSON fixture description consumed by the
 * source test; private key bytes are never read or printed here.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_HOST_KEY = 'SHA256:z87JkGHtTIbaV5FtHeMLeN0wUnpQMXs2oaJgFbVVKZM'
const PORT = 32225

const INSPECT_SOURCE = `
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const fail=message=>{process.stderr.write(message+'\\n');process.exit(2)};
const home=fs.realpathSync(os.userInfo().homedir);
const fixture=path.join(home,'dsh-sshd-fixture');
if(path.basename(fixture)!=='dsh-sshd-fixture'||path.dirname(fixture)!==home) fail('fixture-path-invalid');
const fixtureInfo=fs.lstatSync(fixture);
if(fixtureInfo.isSymbolicLink()||!fixtureInfo.isDirectory()||fs.realpathSync(fixture)!==fixture) fail('fixture-path-invalid');
const workspace=path.join(fixture,'workspace');
const workspaceInfo=fs.lstatSync(workspace);
if(workspaceInfo.isSymbolicLink()||!workspaceInfo.isDirectory()) fail('fixture-workspace-invalid');
const keyPath=path.join(fixture,'ssh_host_ed25519_key.pub');
const keyInfo=fs.lstatSync(keyPath);
if(keyInfo.isSymbolicLink()||!keyInfo.isFile()) fail('fixture-host-key-invalid');
const hostKeyPublic=fs.readFileSync(keyPath,'utf8').trim();
if(!/^ssh-ed25519\\s+[A-Za-z0-9+/=]+(?:\\s+\\S+)?$/.test(hostKeyPublic)) fail('fixture-host-key-invalid');
const fingerprintResult=cp.spawnSync('/usr/bin/ssh-keygen',['-lf',keyPath],{encoding:'utf8',timeout:5000});
if(fingerprintResult.status!==0) fail('fixture-host-key-invalid');
const fingerprint=(fingerprintResult.stdout.trim().split(/\\s+/)[1]||'');
const configs=['sshd_config','sshd.conf','config'].map(name=>path.join(fixture,name)).filter(candidate=>fs.existsSync(candidate));
if(configs.length!==1) fail('fixture-config-invalid');
const configPath=configs[0];
if(fs.realpathSync(configPath)!==configPath) fail('fixture-config-invalid');
const existingConfig=fs.readFileSync(configPath,'utf8');
if(existingConfig.includes('\\0')) fail('fixture-config-invalid');
const hostKeyMatch=/^[ \\t]*HostKey[ \\t]+"?([^"\\s]+)"?[ \\t]*(?:#.*)?$/im.exec(existingConfig);
const subsystemMatch=/^[ \\t]*Subsystem[ \\t]+sftp[ \\t]+"?([^"\\s]+)"?[ \\t]*(?:#.*)?$/im.exec(existingConfig);
if(hostKeyMatch===null||subsystemMatch===null) fail('fixture-config-invalid');
const resolveFixturePath=value=>path.isAbsolute(value)?path.normalize(value):path.resolve(fixture,value);
const hostKeyPrivate=resolveFixturePath(hostKeyMatch[1]);
const subsystemPath=resolveFixturePath(subsystemMatch[1]);
const sshd=path.join(fixture,'root','usr','sbin','sshd');
const sftp=path.join(fixture,'root','usr','lib','openssh','sftp-server');
if(hostKeyPrivate!==path.join(fixture,'ssh_host_ed25519_key')||subsystemPath!==sftp) fail('fixture-config-path-mismatch');
for(const file of [hostKeyPrivate,sshd,sftp]){
  const info=fs.lstatSync(file);
  if(info.isSymbolicLink()||!info.isFile()||fs.realpathSync(file)!==file) fail('fixture-asset-invalid');
}
for(const file of [sshd,sftp]){
  try{fs.accessSync(file,fs.constants.X_OK)}catch{fail('fixture-asset-invalid')}
}
process.stdout.write(JSON.stringify({home,user:os.userInfo().username,hostKeyPublic,fingerprint,workspace,hostKeyPrivate,sshd,sftp}));
`

const GENERATE_SOURCE = `
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const fail=message=>{process.stderr.write(message+'\\n');process.exit(2)};
const [hostname,account,hostKeyPublic,port]=process.argv.slice(1);
const home=fs.realpathSync(os.userInfo().homedir);
if(!home.startsWith('/')) fail('home-invalid');
const dir=fs.mkdtempSync(path.join(home,'dsh-wsl-live-'));
fs.chmodSync(dir,0o700);
const key=path.join(dir,'client');
const generated=cp.spawnSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',key],{encoding:'utf8',timeout:10000});
if(generated.status!==0) fail('client-key-generation-failed');
const publicKey=fs.readFileSync(key+'.pub','utf8').trim();
if(!/^ssh-ed25519\\s+[A-Za-z0-9+/=]+(?:\\s+\\S+)?$/.test(publicKey)) fail('client-key-generation-failed');
const hostParts=hostKeyPublic.trim().split(/\\s+/);
const knownHosts='['+hostname+']:'+port+' '+hostParts[0]+' '+hostParts[1]+'\\n';
const knownHostsPath=path.join(dir,'known_hosts');
fs.writeFileSync(knownHostsPath,knownHosts,{mode:0o600});
const configPath=path.join(dir,'ssh_config');
const config=[
  'Host fixture',
  '  HostName '+hostname,
  '  Port '+port,
  '  User '+account,
  '  AddressFamily inet',
  '  IdentityFile '+key,
  '  UserKnownHostsFile '+knownHostsPath,
  '  GlobalKnownHostsFile /dev/null',
  '  IdentityAgent none',
  '  IdentitiesOnly yes',
  '  BatchMode yes',
  '  StrictHostKeyChecking yes',
  '  ForwardAgent no',
  '  UpdateHostKeys no',
  '  ConnectTimeout 8',
  '',
].join('\\n');
fs.writeFileSync(configPath,config,{mode:0o600});
const quote=value=>"'"+value.replace(/'/g,"'\\\\''")+"'";
const wrapper=path.join(dir,'ssh');
fs.writeFileSync(wrapper,'#!/bin/sh\\nexec /usr/bin/ssh -F '+quote(configPath)+' "$@"\\n',{mode:0o700});
fs.chmodSync(wrapper,0o700);
const keygen=path.join(dir,'ssh-keygen');
fs.copyFileSync('/usr/bin/ssh-keygen',keygen,fs.constants.COPYFILE_EXCL);
fs.chmodSync(keygen,0o700);
process.stdout.write(JSON.stringify({home,user:os.userInfo().username,dir,publicKey,config:configPath,knownHosts:knownHostsPath,wrapper}));
`

const START_ISOLATED_SSHD_SOURCE = `
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process');
const fail=message=>{process.stderr.write(message+'\\n');process.exit(2)};
const [hostKeyPrivate,sshd,sftp,keyOne,keyTwo]=process.argv.slice(1);
for(const key of [keyOne,keyTwo]) if(typeof key!=='string'||!/^ssh-ed25519\\s+[A-Za-z0-9+/=]+(?:\\s+\\S+)?$/.test(key.trim())) fail('client-public-key-invalid');
const home=fs.realpathSync(os.userInfo().homedir);
const fixture=path.join(home,'dsh-sshd-fixture');
if(path.basename(fixture)!=='dsh-sshd-fixture'||path.dirname(fixture)!==home) fail('fixture-path-invalid');
const fixtureInfo=fs.lstatSync(fixture);
if(fixtureInfo.isSymbolicLink()||!fixtureInfo.isDirectory()||fs.realpathSync(fixture)!==fixture) fail('fixture-path-invalid');
if(hostKeyPrivate!==path.join(fixture,'ssh_host_ed25519_key')||sshd!==path.join(fixture,'root','usr','sbin','sshd')||sftp!==path.join(fixture,'root','usr','lib','openssh','sftp-server')) fail('fixture-asset-invalid');
const configs=['sshd_config','sshd.conf','config'].map(name=>path.join(fixture,name)).filter(candidate=>fs.existsSync(candidate));
if(configs.length!==1) fail('fixture-config-invalid');
const existingConfig=fs.readFileSync(configs[0],'utf8');
if(existingConfig.includes('\\0')) fail('fixture-config-invalid');
const hostKeyMatch=/^[ \\t]*HostKey[ \\t]+"?([^"\\s]+)"?[ \\t]*(?:#.*)?$/im.exec(existingConfig);
const subsystemMatch=/^[ \\t]*Subsystem[ \\t]+sftp[ \\t]+"?([^"\\s]+)"?[ \\t]*(?:#.*)?$/im.exec(existingConfig);
const resolveFixturePath=value=>path.isAbsolute(value)?path.normalize(value):path.resolve(fixture,value);
if(hostKeyMatch===null||resolveFixturePath(hostKeyMatch[1])!==hostKeyPrivate||subsystemMatch===null||resolveFixturePath(subsystemMatch[1])!==sftp) fail('fixture-config-path-mismatch');
for(const file of [hostKeyPrivate,sshd,sftp]){
  const info=fs.lstatSync(file);
  if(info.isSymbolicLink()||!info.isFile()||fs.realpathSync(file)!==file) fail('fixture-asset-invalid');
}
for(const file of [sshd,sftp]){
  try{fs.accessSync(file,fs.constants.X_OK)}catch{fail('fixture-asset-invalid')}
}
const occupied=cp.spawnSync('/bin/bash',['-c','echo >/dev/tcp/127.0.0.1/${PORT}'],{stdio:'ignore',timeout:3000});
if(occupied.status===0) fail('fixture-port-occupied');
const dir=fs.mkdtempSync(path.join(home,'dsh-wsl-forward-fixture-'));
fs.chmodSync(dir,0o700);
const authPath=path.join(dir,'authorized_keys');
fs.writeFileSync(authPath,keyOne.trim()+'\\n'+keyTwo.trim()+'\\n',{mode:0o600});
fs.chmodSync(authPath,0o600);
const configPath=path.join(dir,'sshd_config');
const pidPath=path.join(dir,'sshd.pid');
const logPath=path.join(dir,'sshd.log');
const user=os.userInfo().username;
const config=[
  'Port ${PORT}',
  'ListenAddress 127.0.0.1',
  'HostKey '+hostKeyPrivate,
  'PidFile '+pidPath,
  'AuthorizedKeysFile '+authPath,
  'UsePAM no',
  'StrictModes yes',
  'PubkeyAuthentication yes',
  'AuthenticationMethods publickey',
  'PasswordAuthentication no',
  'KbdInteractiveAuthentication no',
  'PermitEmptyPasswords no',
  'PermitRootLogin no',
  'HostbasedAuthentication no',
  'IgnoreRhosts yes',
  'AllowUsers '+user,
  'AllowAgentForwarding no',
  // This OpenSSH build also checks the local forwarding permission for Unix sockets.
  'AllowTcpForwarding local',
  'AllowStreamLocalForwarding local',
  'X11Forwarding no',
  'PermitTunnel no',
  'GatewayPorts no',
  'PermitUserEnvironment no',
  'PermitUserRC no',
  'PrintMotd no',
  'UseDNS no',
  'LogLevel VERBOSE',
  'Subsystem sftp '+sftp,
  '',
].join('\\n');
fs.writeFileSync(configPath,config,{mode:0o600});
fs.chmodSync(configPath,0o600);
let useFixtureLibs=false;
const binaries=[sshd,sftp];
const initial=binaries.map(file=>cp.spawnSync('/usr/bin/ldd',[file],{encoding:'utf8',timeout:5000}));
if(initial.some(result=>result.status!==0)) fail('fixture-sshd-link-check-failed');
if(initial.some(result=>result.stdout.includes('not found'))){
  const libDir=path.join(fixture,'root','usr','lib','x86_64-linux-gnu');
  const libInfo=fs.lstatSync(libDir);
  if(libInfo.isSymbolicLink()||!libInfo.isDirectory()||fs.realpathSync(libDir)!==libDir) fail('fixture-library-path-invalid');
  const withLibs=binaries.map(file=>cp.spawnSync('/usr/bin/ldd',[file],{encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin',LD_LIBRARY_PATH:libDir}}));
  if(withLibs.some(result=>result.status!==0||result.stdout.includes('not found'))) fail('fixture-sshd-link-check-failed');
  useFixtureLibs=true;
}
const env={PATH:'/usr/bin:/bin',HOME:home,LANG:'C.UTF-8'};
if(useFixtureLibs) env.LD_LIBRARY_PATH=path.join(fixture,'root','usr','lib','x86_64-linux-gnu');
const tested=cp.spawnSync(sshd,['-t','-f',configPath],{encoding:'utf8',timeout:5000,env,stdio:['ignore','ignore','pipe']});
if(tested.status!==0) fail('fixture-sshd-config-invalid');
const started=cp.spawnSync(sshd,['-f',configPath,'-E',logPath],{encoding:'utf8',timeout:5000,env,stdio:['ignore','ignore','pipe']});
if(started.status!==0) fail('fixture-sshd-start-failed');
const wait=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
let pid=0;
for(let attempt=0;attempt<40;attempt+=1){
  if(fs.existsSync(pidPath)){
    pid=Number(fs.readFileSync(pidPath,'utf8').trim());
    if(Number.isInteger(pid)&&pid>0) break;
    pid=0;
  }
  wait();
}
if(pid===0) fail('fixture-sshd-start-failed');
try{process.kill(pid,0)}catch{fail('fixture-sshd-start-failed')}
process.stdout.write(JSON.stringify({dir,pid}));
`

const VALIDATE_SOURCE = `
const cp=require('node:child_process');
const fail=message=>{process.stderr.write(message+'\\n');process.exit(2)};
const [wrapper,expectedHostname]=process.argv.slice(1);
const resolved=cp.spawnSync(wrapper,['-G','fixture'],{encoding:'utf8',timeout:5000});
if(resolved.status!==0) fail('fixture-config-invalid');
const match=/^hostname\\s+(\\S+)\\s*$/m.exec(resolved.stdout);
if(match===null||match[1]!==expectedHostname) fail('fixture-config-hostname-mismatch');
const connected=cp.spawnSync(wrapper,['fixture','true'],{encoding:'utf8',timeout:10000});
if(connected.status!==0) fail('fixture-ssh-connect-failed');
`

function fail() {
  process.stderr.write('wsl-bridge-live-setup-failed\n')
  process.exit(1)
}

function parseReceipts(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'))
  const result = {}
  for (const distro of ['Ubuntu', 'Debian']) {
    const record = value?.[distro]
    if (typeof record?.node !== 'string' || !record.node.startsWith('/')
      || typeof record?.ssh !== 'string' || !record.ssh.startsWith('/')
      || typeof record?.bridge?.id !== 'string' || !/^[0-9a-f]{32}$/u.test(record.bridge.id)
      || typeof record?.bridge?.treeSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(record.bridge.treeSha256)) fail()
    result[distro] = { node: record.node, ssh: record.ssh, bridge: { id: record.bridge.id, treeSha256: record.bridge.treeSha256 } }
  }
  return result
}

function main() {
  const [receiptsFile, windowsConfig, ...extra] = process.argv.slice(2)
  if (process.platform !== 'win32' || receiptsFile === undefined || windowsConfig === undefined || extra.length !== 0 || !win32.isAbsolute(windowsConfig)) fail()
  const receipts = parseReceipts(receiptsFile)
  const systemRoot = process.env.SystemRoot
  if (typeof systemRoot !== 'string' || systemRoot === '') fail()
  const wsl = win32.join(systemRoot, 'System32', 'wsl.exe')
  const runNode = (distro, node, source, args = []) => execFileSync(wsl, [
    '--distribution', distro, '--exec', node, '-e', source, '--', ...args,
  ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

  const ubuntu = JSON.parse(runNode('Ubuntu', receipts.Ubuntu.node, INSPECT_SOURCE))
  if (ubuntu.fingerprint !== EXPECTED_HOST_KEY) fail()
  const hostnames = { Ubuntu: '127.0.0.1', Debian: 'localhost' }
  const generated = {}
  for (const distro of ['Ubuntu', 'Debian']) {
    generated[distro] = generateWslFixtureClient(runNode, distro, receipts[distro].node, hostnames[distro], ubuntu.user, ubuntu.hostKeyPublic, PORT)
  }
  runNode('Ubuntu', receipts.Ubuntu.node, START_ISOLATED_SSHD_SOURCE, [ubuntu.hostKeyPrivate, ubuntu.sshd, ubuntu.sftp, generated.Ubuntu.publicKey, generated.Debian.publicKey])
  for (const distro of ['Ubuntu', 'Debian']) {
    validateWslFixtureClient(runNode, distro, receipts[distro].node, generated[distro].wrapper, hostnames[distro])
  }

  const records = Object.fromEntries(['Ubuntu', 'Debian'].map(distro => [distro, {
    node: receipts[distro].node,
    ssh: generated[distro].wrapper,
    bridge: receipts[distro].bridge,
  }]))
  process.stdout.write(`${JSON.stringify({
    records,
    windowsConfig,
    account: ubuntu.user,
    targetNode: receipts.Ubuntu.node,
    workspace: ubuntu.workspace,
    hostKey: EXPECTED_HOST_KEY,
    port: PORT,
    hostnames,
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

export function generateWslFixtureClient(runNode, distro, node, hostname, account, hostKeyPublic, port) {
  return JSON.parse(runNode(distro, node, GENERATE_SOURCE, [hostname, account, hostKeyPublic, String(port)]))
}

export function validateWslFixtureClient(runNode, distro, node, wrapper, hostname) {
  runNode(distro, node, VALIDATE_SOURCE, [wrapper, hostname])
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch {
    fail()
  }
}
