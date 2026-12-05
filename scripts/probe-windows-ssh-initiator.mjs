import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'
import { openWindowsOpenSshControl } from '../src/remote/initiator/windows-openssh-control.ts'
import { parseWslDistributions, wslExecutable, wslExecArgs } from '../src/remote/initiator/wsl.ts'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'

const fail = (message) => { throw new Error(message) }
const run = (file, args, input) => execFileSync(file, args, {
  input, timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
})

async function collect(stream, cap = 128 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.length
    if (total > cap) throw new Error('bounded stream payload exceeded')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function probeStreams(session, schemas, node, workspace) {
  const signal = AbortSignal.timeout(15_000)
  const prepared = await session.request('process.prepare', {
    argv: [node, '-e', 'process.stdin.pipe(process.stdout); process.stderr.write("relay\\n")'],
    cwd: workspace, graceMs: 3000,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  }, schemas.preparedSchema, signal)
  const names = ['stdin', 'stdout', 'stderr']
  const sockets = {}
  try {
    await Promise.all(names.map(async name => { sockets[name] = await session.connectStream(prepared.streams[name], signal) }))
    // Observe consumers before start so a mid-run loss rejects the awaited join, never escapes unhandled.
    const output = Promise.all([collect(sockets.stdout), collect(sockets.stderr)])
    void output.catch(() => {})
    sockets.stdout.end()
    sockets.stderr.end()
    await session.request('process.start', { id: prepared.id }, z.object({}).strict(), signal)
    const payload = randomBytes(65537)
    sockets.stdin.resume()
    sockets.stdin.end(payload)
    const done = await session.request('process.done', { id: prepared.id }, schemas.doneSchema, signal)
    const [out, err] = await output
    if (!out.equals(payload) || !err.equals(Buffer.from('relay\n')) || done.outcome.exitCode !== 0 || done.outcome.signal !== null) {
      fail('stream relay bytes or exit facts did not match')
    }
  } finally {
    for (const name of names) sockets[name]?.destroy()
    await session.request('process.terminate', { id: prepared.id }, z.null(), AbortSignal.timeout(5000)).catch(() => {})
  }
}

async function probeHelper([config, alias, node, helper, workspace, digest, platform], streams = false) {
  if (!workspace?.startsWith('/') || !/^[a-f0-9]{64}$/u.test(digest ?? '') || !['linux', 'darwin'].includes(platform)) {
    fail('Helper probe requires canonical workspace, SHA-256 and Linux/macOS target')
  }
  const protocol = await import('@deepseek-ai/dsh-ssh/protocol')
  const schemas = await import('@deepseek-ai/dsh-ssh/schemas')
  const { ssh } = windowsOpenSshCommands()
  if (!statSync(ssh).isFile()) fail('Windows OpenSSH client is unavailable')
  const session = openWindowsOpenSshControl({ config, alias, node, helper, digest, workspace, platform, fixture: true }, protocol, schemas)
  try {
    await session.ready
    await session.request('heartbeat', {}, z.null(), AbortSignal.timeout(5000))
    if (streams) await probeStreams(session, schemas, node, workspace)
    await session.dispose()
    console.log(streams
      ? 'PASS: official Helper stdio RPC, identity, heartbeat, authenticated stream relay and close acknowledgements'
      : 'PASS: official Helper stdio RPC, identity, heartbeat and close acknowledgements')
  } catch {
    fail(streams
      ? 'Helper stream relay probe failed; check the explicit fixture, known host, Node, Helper and TLS-PSK support'
      : 'Helper control-channel probe failed; check the explicit fixture, known host, Node and Helper')
  } finally {
    await session.dispose().catch(() => {})
  }
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('BLOCKED: run this probe on a native Windows Node or Electron Host')
    return 2
  }
  const [backend, ...distributions] = process.argv.slice(2)
  if (backend === 'windows-openssh' && distributions.length === 0) {
    const { ssh, keygen, keyscan } = windowsOpenSshCommands()
    if (!statSync(keyscan).isFile()) fail('Windows OpenSSH keyscan is unavailable')
    const scratch = mkdtempSync(join(tmpdir(), 'dsh ssh probe '))
    try {
      const config = join(scratch, 'config')
      writeFileSync(config, '')
      const version = spawnSync(ssh, ['-V'], { timeout: 10_000, windowsHide: true, encoding: 'utf8' })
      if (version.status !== 0 || !/OpenSSH_for_Windows_/i.test(version.stderr ?? '')) fail('Windows OpenSSH version detection failed')
      const resolved = run(ssh, ['-F', config, '-G', 'localhost']).toString('utf8')
      if (!/^hostname localhost\r?$/m.test(resolved)) fail('ssh -G did not resolve the test alias')
      const key = join(scratch, 'temporary_key')
      run(keygen, ['-t', 'ed25519', '-N', '', '-f', key])
      run(keygen, ['-lf', `${key}.pub`])
      console.log('PASS: Windows OpenSSH config and disposable key tooling')
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  } else if (backend === 'windows-openssh-helper' && distributions.length === 7) {
    await probeHelper(distributions)
  } else if (backend === 'windows-openssh-stream' && distributions.length === 7) {
    await probeHelper(distributions, true)
  } else if (backend === 'wsl-list' && distributions.length === 0) {
    const names = parseWslDistributions(run(wslExecutable(), ['--list', '--quiet']))
    console.log(JSON.stringify(names))
  } else if (backend === 'wsl' && distributions.length >= 2 && new Set(distributions).size === distributions.length) {
    const wsl = wslExecutable()
    const installed = parseWslDistributions(run(wsl, ['--list', '--quiet']))
    for (const distribution of distributions) wslExecArgs(installed, distribution, ['node'])
    const bytes = randomBytes(65537)
    for (const distribution of distributions) {
      const args = (...command) => wslExecArgs(installed, distribution, command)
      const runtime = JSON.parse(run(wsl, args('node', '-e', [
        "const { homedir, userInfo } = require('node:os')",
        'process.stdout.write(JSON.stringify({ platform: process.platform, version: process.version, executable: process.execPath, user: userInfo().username, home: homedir() }))',
      ].join('; '))).toString('utf8'))
      if (runtime?.platform !== 'linux' || !/^v\d+\.\d+\.\d+/u.test(runtime.version) || !runtime.executable?.startsWith('/')
        || typeof runtime.user !== 'string' || runtime.user.length === 0 || !runtime.home?.startsWith('/')) {
        fail('WSL did not report a Linux Node executable, default user and home')
      }
      run(wsl, args('ssh', '-V'))
      const result = run(wsl, args(runtime.executable, '-e', 'process.stdin.pipe(process.stdout)'), bytes)
      if (!bytes.equals(result)) fail('WSL stdio did not preserve the binary payload')
      console.log(`PASS: ${JSON.stringify(distribution)}: Node ${runtime.version}, validated default user/home, OpenSSH, binary stdio and EOF`)
    }
  } else if (backend === 'wsl-runtime' && distributions.length === 3) {
    const runtime = await probeWslRuntime({ distribution: distributions[0], node: distributions[1], ssh: distributions[2] })
    console.log(`PASS: ${JSON.stringify(runtime.identity.distribution)}: ${runtime.version}, ${runtime.sshVersion}, ${runtime.kernel}; default user and home, canonical Linux executables and native filesystem verified`)
  } else {
    fail('usage: node scripts/probe-windows-ssh-initiator.mjs windows-openssh | windows-openssh-helper <fixture-ssh-config> <alias> <remote-node> <remote-helper> <canonical-workspace> <entry-sha256> <linux|darwin> | windows-openssh-stream <same seven fixture arguments> | wsl-list | wsl <first-dist> <second-dist> [more-dist...] | wsl-runtime <distribution> <absolute-linux-node> <absolute-linux-ssh>')
  }
  return 0
}

try { process.exitCode = await main() }
catch (error) {
  console.error(`FAIL: ${error.message}`)
  process.exitCode = 1
}
