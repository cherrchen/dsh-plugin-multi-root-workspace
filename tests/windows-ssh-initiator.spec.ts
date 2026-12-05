/** Windows OpenSSH/WSL initiator command construction; pure argv shaping, no processes, no network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { windowsOpenSshCommands, windowsOpenSshHelperArgs, windowsOpenSshRelayArgs, windowsOpenSshSessionArgs, windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { windowsInitiatorIdentitySchema } from '../src/remote/initiator/identity.ts'
import { isWslUserDistribution, parseWslDistributionVersion, parseWslDistributions, wslExecutable, wslExecArgs } from '../src/remote/initiator/wsl.ts'
import { probeWslRuntime, supportsWslNode, WslRuntimeError } from '../src/remote/initiator/wsl-runtime.ts'

describe('windowsOpenSshCommands', () => {
  it('resolves the bundled OpenSSH tools under a drive-letter SystemRoot', () => {
    expect(windowsOpenSshCommands('C:\\Windows')).toEqual({
      ssh: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
      keygen: 'C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe',
      keyscan: 'C:\\Windows\\System32\\OpenSSH\\ssh-keyscan.exe',
    })
    expect(windowsOpenSshCommands('D:\\WinNT').ssh).toBe('D:\\WinNT\\System32\\OpenSSH\\ssh.exe')
  })

  it('rejects UNC, rooted non-drive, drive-relative and NUL SystemRoot values', () => {
    for (const value of ['\\\\server\\share', '\\Windows', '/Windows', 'C:Windows', 'C:\\Wi\0ndows', '']) {
      expect(() => windowsSystem32(value)).toThrow('Windows SystemRoot is unavailable')
    }
    expect(() => windowsOpenSshCommands('C:\\fake\\..\\Windows')).toThrow('Windows SystemRoot is unavailable')
  })

  it('rejects a missing SystemRoot environment variable', () => {
    vi.stubEnv('SystemRoot', undefined)
    try { expect(() => windowsSystem32()).toThrow('Windows SystemRoot is unavailable') }
    finally { vi.unstubAllEnvs() }
  })
})


describe('windowsOpenSshSessionArgs', () => {
  it('keeps mode flags before the alias across query, command and subsystem spellings', () => {
    const query = windowsOpenSshSessionArgs('ci', 'C:\\fixture\\config', ['-G'])
    expect(query.indexOf('-G')).toBeLessThan(query.lastIndexOf('ci'))
    const subsystem = [...windowsOpenSshSessionArgs('ci', undefined, ['-s']), 'sftp']
    expect(subsystem.indexOf('-s')).toBeLessThan(subsystem.lastIndexOf('ci'))
    expect(subsystem.at(-1)).toBe('sftp')
    for (const option of ['PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'KnownHostsCommand=none', 'VerifyHostKeyDNS=no', 'PermitLocalCommand=no', 'RemoteCommand=none']) {
      expect(query).toContain(option)
      expect(subsystem).toContain(option)
    }
  })
})

describe('windowsOpenSshHelperArgs', () => {
  it('builds a strict BatchMode argv that keeps the managed config as one argument', () => {
    const args = windowsOpenSshHelperArgs({
      alias: 'ci', node: '/usr/bin/node', helper: "/a b/he'lp.mjs", config: 'C:\\Users\\A B\\config',
    })
    expect(args[0]).toBe('-T')
    expect(args[args.indexOf('-F') + 1]).toBe('C:\\Users\\A B\\config')
    for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ForwardAgent=no',
      'ClearAllForwardings=yes', 'UpdateHostKeys=no', 'ConnectTimeout=10',
      'ServerAliveInterval=10', 'ServerAliveCountMax=3',
      'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no',
      'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'KnownHostsCommand=none',
      'VerifyHostKeyDNS=no', 'PermitLocalCommand=no', 'RemoteCommand=none']) {
      expect(args).toContain(option)
    }
    expect(args).not.toContain('-M')
    expect(args).not.toContain('-S')
    expect(args.some(value => value.includes('/dev/null'))).toBe(false)
    expect(args.slice(-2)).toEqual(['ci', "'/usr/bin/node' '--disable-sigusr1' '/a b/he'\\''lp.mjs'"])
  })

  it('omits -F when no managed config is given', () => {
    const args = windowsOpenSshHelperArgs({ alias: 'ci', node: '/usr/bin/node', helper: '/h.mjs' })
    expect(args).not.toContain('-F')
    expect(args.slice(-2)).toEqual(['ci', "'/usr/bin/node' '--disable-sigusr1' '/h.mjs'"])
  })

  it('refuses option-shaped aliases, non-POSIX remote paths and non-drive config paths', () => {
    expect(() => windowsOpenSshHelperArgs({ alias: '-o', node: '/usr/bin/node', helper: '/h.mjs' }))
      .toThrow('Invalid SSH alias')
    expect(() => windowsOpenSshHelperArgs({ alias: 'ci', node: 'C:\\node.exe', helper: '/h.mjs' }))
      .toThrow('Helper launch requires absolute POSIX paths')
    expect(() => windowsOpenSshHelperArgs({ alias: 'ci', node: '/usr/bin/node', helper: 'relative/h.mjs' }))
      .toThrow('Helper launch requires absolute POSIX paths')
    expect(() => windowsOpenSshHelperArgs({ alias: 'ci', node: '/usr/bin/node', helper: '/h.mjs', config: '\\\\server\\share\\config' }))
      .toThrow('Managed SSH config requires an absolute local Windows path')
  })
})

describe('windowsOpenSshRelayArgs', () => {
  it('builds a quoted relay argv under the Helper root without forwarding or multiplexing', () => {
    const args = windowsOpenSshRelayArgs({
      alias: 'ci', config: 'C:\\fixture\\config', node: '/usr/bin/node',
      root: '/tmp/dsh-ssh-x', path: "/tmp/dsh-ssh-x/s'ck",
    })
    expect(args[args.length - 2]).toBe('ci')
    const command = args[args.length - 1]!
    expect(command).toContain(`'/tmp/dsh-ssh-x/s'\\''ck'`)
    for (const option of ['BatchMode=yes', 'ClearAllForwardings=yes', 'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no',
      'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'KnownHostsCommand=none',
      'VerifyHostKeyDNS=no', 'PermitLocalCommand=no', 'RemoteCommand=none']) {
      expect(args).toContain(option)
    }
    expect(args).not.toContain('-L')
    expect(args).not.toContain('-R')
    expect(args).not.toContain('-M')
  })

  it('refuses stream paths outside the Helper root or with traversal and control bytes', () => {
    const base = { alias: 'ci', config: 'C:\\fixture\\config', node: '/usr/bin/node', root: '/tmp/dsh-ssh-x' }
    expect(() => windowsOpenSshRelayArgs({ ...base, path: '/tmp/dsh-ssh-x2/s' })).toThrow('invalid stream path')
    expect(() => windowsOpenSshRelayArgs({ ...base, path: '/tmp/dsh-ssh-x/../s' })).toThrow('invalid stream path')
    expect(() => windowsOpenSshRelayArgs({ ...base, path: 'relative/s' })).toThrow('invalid stream path')
    expect(() => windowsOpenSshRelayArgs({ ...base, path: '/tmp/dsh-ssh-x/\ns' })).toThrow('invalid stream path')
  })
})

describe('wslExecutable', () => {
  it('resolves wsl.exe under a drive-letter SystemRoot', () => {
    expect(wslExecutable('C:\\Windows')).toBe('C:\\Windows\\System32\\wsl.exe')
  })
})

describe('parseWslDistributions', () => {
  const names = ['Ubuntu 24.04', 'Debian 开发', 'Arch Linux']
  const listing = `${names.join('\r\n')}\r\n`

  it('parses UTF-8, BOM-less UTF-16LE and BOM-prefixed UTF-16LE quiet lists identically', () => {
    expect(parseWslDistributions(Buffer.from(listing, 'utf8'))).toEqual(names)
    expect(parseWslDistributions(Buffer.from(listing, 'utf16le'))).toEqual(names)
    expect(parseWslDistributions(Buffer.concat([Buffer.from([255, 254]), Buffer.from(listing, 'utf16le')]))).toEqual(names)
    expect(parseWslDistributions(Buffer.from('Ubuntu', 'utf16le'))).toEqual(['Ubuntu'])
    expect(parseWslDistributions(Buffer.alloc(0))).toEqual([])
  })

  it('rejects malformed lists instead of guessing localized output', () => {
    expect(() => parseWslDistributions(Buffer.from(' Ubuntu\n'))).toThrow('WSL distribution list is malformed')
    expect(() => parseWslDistributions(Buffer.from('Ubuntu\nUbuntu\n'))).toThrow('WSL distribution list is malformed')
    expect(() => parseWslDistributions(Buffer.from('Ubuntu\0\n'))).toThrow('WSL distribution list is malformed')
    expect(() => parseWslDistributions(Buffer.from([0xff]))).toThrow()
  })
})

describe('isWslUserDistribution', () => {
  it('accepts ordinary user distributions and rejects system runtime distributions exactly', () => {
    for (const name of ['Ubuntu', 'Debian 开发', 'docker-desktop-tools']) {
      expect(isWslUserDistribution(name), name).toBe(true)
    }
    for (const name of ['docker-desktop', 'DOCKER-DESKTOP-DATA', 'rancher-desktop', 'Rancher-Desktop-Data', 'podman-machine', 'podman-machine-default', 'podman-machine-default-dev']) {
      expect(isWslUserDistribution(name), name).toBe(false)
    }
    expect(isWslUserDistribution('')).toBe(false)
    expect(isWslUserDistribution(' docker-desktop')).toBe(false)
  })
})

describe('parseWslDistributionVersion', () => {
  const verboseTable = (rows: readonly string[], header = '  NAME                   STATE           VERSION') =>
    `${header}\r\n${rows.join('\r\n')}\r\n`
  const row = (name: string, state = 'Running', version = '2', marker = ' ') =>
    `${marker} ${name}${' '.repeat(Math.max(2, 24 - name.length))}${state}         ${version}`

  it('parses UTF-8 and UTF-16 verbose tables without relying on localized labels', () => {
    const text = verboseTable([row('Ubuntu 24.04', '运行', '2', '*'), row('Debian 开发', '已停止', '2')], '  名称                   状态           版本')
    for (const bytes of [Buffer.from(text, 'utf8'), Buffer.from(text, 'utf16le')]) {
      expect(parseWslDistributionVersion(bytes, 'Ubuntu 24.04')).toBe(2)
      expect(parseWslDistributionVersion(bytes, 'Debian 开发')).toBe(2)
    }
  })

  it('uses exact case spelling and column splitting so similarly spaced names do not prefix-match', () => {
    const text = verboseTable([row('Distro', 'Running', '1'), row('Distro Tools', 'Running', '2')])
    expect(parseWslDistributionVersion(Buffer.from(text, 'utf8'), 'Distro')).toBe(1)
    expect(parseWslDistributionVersion(Buffer.from(text, 'utf8'), 'Distro Tools')).toBe(2)
    expect(() => parseWslDistributionVersion(Buffer.from(text, 'utf8'), 'distro')).toThrow('WSL verbose distribution list is malformed')
  })

  it('refuses duplicates, malformed rows, extra columns, absent selections and bad versions', () => {
    const selected = row('Ubuntu', 'Running', '2')
    for (const text of [
      verboseTable([selected, selected]),
      verboseTable(['  Ubuntu                       Running']), // no version column
      verboseTable(['  Ubuntu  Running  2  extra']), // split-column garbage
      verboseTable(['  Ubuntu                       Running         3']),
      verboseTable(['  Distro  Tools                Running         2']), // two spaces inside a name are not a column contract
      verboseTable([row('Debian', 'Running', '2')]),
    ]) {
      expect(() => parseWslDistributionVersion(Buffer.from(text, 'utf8'), 'Ubuntu'), text).toThrow('WSL verbose distribution list is malformed')
    }
  })
})

describe('wslExecArgs', () => {
  const installed = ['Ubuntu 24.04', 'Debian 开发', 'Arch Linux']

  it('runs commands only inside the exact named selection', () => {
    expect(wslExecArgs(installed, 'Debian 开发', ['/opt/node/bin/node', '/home/test/a b.mjs']))
      .toEqual(['--distribution', 'Debian 开发', '--exec', '/opt/node/bin/node', '/home/test/a b.mjs'])
  })

  it('refuses absent, differently-cased and option-shaped selections without fallback', () => {
    expect(() => wslExecArgs(installed, 'Fedora', ['node'])).toThrow('Selected WSL distribution is not installed')
    expect(() => wslExecArgs(installed, 'debian 开发', ['node'])).toThrow('Selected WSL distribution is not installed')
    expect(() => wslExecArgs([...installed, '--exec'], '--exec', ['node'])).toThrow('Selected WSL distribution is not installed')
    expect(windowsInitiatorIdentitySchema.safeParse({ kind: 'wsl', distribution: '--exec', user: 'ci' }).success).toBe(false)
  })
})

describe('probeWslRuntime', () => {
  const executable = 'C:\\Windows\\System32\\wsl.exe'
  beforeEach(() => vi.stubEnv('SystemRoot', 'C:\\Windows'))
  afterEach(() => vi.unstubAllEnvs())
  const list = Buffer.from('Ubuntu 24.04\r\nDebian 开发\r\n', 'utf16le')
  const verboseRows = (version = '2') => Buffer.from(`  NAME                   STATE           VERSION\r\n* Ubuntu 24.04           Running         ${version}\r\n  Debian 开发            Stopped         2\r\n`, 'utf16le')
  const selection = { distribution: 'Ubuntu 24.04', node: '/opt/node-v24.22.3/bin/node', ssh: '/usr/bin/ssh' }
  const factsJson = (over: Record<string, unknown> = {}) => JSON.stringify({
    platform: 'linux', arch: 'x64', distro: 'Ubuntu 24.04', uid: 0, user: 'root',
    home: '/root', node: '/opt/node-v24.22.3/bin/node', version: 'v24.22.3',
    ssh: '/usr/bin/ssh', sshVersion: 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5',
    kernel: '5.15.167.4-microsoft-standard-WSL2', ...over,
  })
  const runner = (probe: () => Uint8Array = () => Buffer.from(factsJson(), 'utf8'), verbose: () => Uint8Array = () => verboseRows()) =>
    vi.fn(async (_file: string, args: readonly string[]): Promise<Uint8Array> => {
      if (args[0] === '--list' && args[1] === '--quiet') return list
      if (args[0] === '--list' && args[1] === '--verbose') return verbose()
      return probe()
    })

  it('returns verified facts and the bound identity for the exact selected distribution', async () => {
    const run = runner()
    const runtime = await probeWslRuntime(selection, run)
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls[0]).toEqual([executable, ['--list', '--quiet']])
    expect(run.mock.calls[1]).toEqual([executable, ['--list', '--verbose']])
    const [file, args] = run.mock.calls[2]!
    expect(file).toBe(executable)
    expect(args.slice(0, 4)).toEqual(['--distribution', 'Ubuntu 24.04', '--exec', '/usr/bin/env'])
    expect(args.slice(4, 10)).toEqual(['-u', 'NODE_OPTIONS', '-u', 'NODE_PATH', selection.node, '-e'])
    expect(args.at(-2)).toBe('--')
    expect(args.at(-1)).toBe(selection.ssh)
    expect(runtime).toMatchObject({
      identity: { kind: 'wsl', distribution: 'Ubuntu 24.04', user: 'root' },
      arch: 'x64', uid: 0, home: '/root', node: selection.node,
      version: 'v24.22.3', ssh: '/usr/bin/ssh', sshVersion: 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5',
    })
    expect(runtime.kernel).toContain('WSL2')
    expect(Object.isFrozen(runtime.identity)).toBe(true)
  })

  it('only lists distributions when the selection is absent or malformed', async () => {
    for (const distribution of ['Not Installed', 'debian 开发', '--bad']) {
      const run = runner()
      await expect(probeWslRuntime({ ...selection, distribution }, run))
        .rejects.toMatchObject({ code: 'wsl-distribution-unavailable' })
      expect(run).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects non-Linux executable spellings before any subprocess call', async () => {
    const run = runner()
    for (const bad of ['C:\\node.exe', '../node', 'node', '/x/../node', '/usr/bin/node\0']) {
      await expect(probeWslRuntime({ ...selection, node: bad }, run))
        .rejects.toMatchObject({ code: 'wsl-runtime-invalid' })
    }
    await expect(probeWslRuntime({ ...selection, ssh: 'ssh' }, run))
      .rejects.toMatchObject({ code: 'wsl-runtime-invalid' })
    expect(run).not.toHaveBeenCalled()
  })

  it('fails the probe when the System32 launcher cannot be resolved', async () => {
    vi.stubEnv('SystemRoot', undefined)
    const run = runner()
    await expect(probeWslRuntime(selection, run))
      .rejects.toMatchObject({ code: 'wsl-probe-unavailable' })
    expect(run).not.toHaveBeenCalled()
  })

  it('executes the selection captured at entry, not a mutated object', async () => {
    const mutable = { ...selection }
    const run = vi.fn(async (_file: string, args: readonly string[]): Promise<Uint8Array> => {
      if (args[0] === '--list' && args[1] === '--quiet') {
        mutable.distribution = 'Debian 开发'
        mutable.node = '/other/node'
        mutable.ssh = '/other/ssh'
        return list
      }
      if (args[0] === '--list' && args[1] === '--verbose') return verboseRows()
      return Buffer.from(factsJson(), 'utf8')
    })
    const runtime = await probeWslRuntime(mutable, run)
    const [, args] = run.mock.calls[2]!
    expect(args[1]).toBe('Ubuntu 24.04')
    expect(args[8]).toBe(selection.node)
    expect(args.at(-1)).toBe(selection.ssh)
    expect(runtime.identity.distribution).toBe('Ubuntu 24.04')
  })

  it('refuses a WSL1 selection as incompatible before executing inside it', async () => {
    const run = runner(undefined, () => verboseRows('1'))
    await expect(probeWslRuntime(selection, run))
      .rejects.toMatchObject({ code: 'wsl-runtime-incompatible' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('maps malformed verbose output or a verbose subprocess failure to probe-unavailable before executing', async () => {
    const malformed = runner(undefined, () => Buffer.from('not a table', 'utf8'))
    await expect(probeWslRuntime(selection, malformed))
      .rejects.toMatchObject({ code: 'wsl-probe-unavailable' })
    expect(malformed).toHaveBeenCalledTimes(2)
    const failed = vi.fn(async (_file: string, args: readonly string[]): Promise<Uint8Array> => {
      if (args[1] === '--quiet') return list
      throw new Error('localized verbose failure')
    })
    await expect(probeWslRuntime(selection, failed))
      .rejects.toMatchObject({ code: 'wsl-probe-unavailable' })
    expect(failed).toHaveBeenCalledTimes(2)
  })

  it('rejects system runtime distributions after quiet validation without verbose or exec calls', async () => {
    const systems = Buffer.from('docker-desktop\r\npodman-machine-default\r\nUbuntu 24.04\r\n', 'utf16le')
    for (const distribution of ['docker-desktop', 'podman-machine-default']) {
      const run = vi.fn(async (_file: string, args: readonly string[]): Promise<Uint8Array> =>
        args[1] === '--quiet' ? systems : probe())
      const probe = () => Buffer.from(factsJson(), 'utf8')
      await expect(probeWslRuntime({ ...selection, distribution }, run))
        .rejects.toMatchObject({ code: 'wsl-distribution-unavailable' })
      expect(run).toHaveBeenCalledTimes(1)
    }
  })

  it('maps a failed probe subprocess to a fixed refusal without subprocess stderr', async () => {
    const run = runner(() => { throw new Error('SECRET /root/.ssh/key material') })
    const error = await probeWslRuntime(selection, run).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(WslRuntimeError)
    expect((error as WslRuntimeError).code).toBe('wsl-runtime-probe-failed')
    expect((error as Error).message).not.toContain('SECRET')
  })

  it('rejects mismatched, malformed or unverifiable probe output', async () => {
    for (const output of [
      Buffer.from(factsJson({ distro: 'Debian 开发' }), 'utf8'),
      Buffer.from(factsJson({ user: 'bad\tuser' }), 'utf8'),
      Buffer.from(factsJson({ home: 'C:\\root' }), 'utf8'),
      Buffer.from([0xff, 0xfe, 0x00]),
      Buffer.from('{"platform":"linux"}', 'utf8'),
    ]) {
      await expect(probeWslRuntime(selection, runner(() => output)))
        .rejects.toMatchObject({ code: 'wsl-runtime-invalid' })
    }
  })

  it('rejects a non-stock kernel and a Node below the floor as incompatible', async () => {
    for (const over of [{ kernel: '4.4.0-19041-Microsoft' }, { version: 'v24.22.2' }, { version: 'v25.0.0' }]) {
      await expect(probeWslRuntime(selection, runner(() => Buffer.from(factsJson(over), 'utf8'))))
        .rejects.toMatchObject({ code: 'wsl-runtime-incompatible' })
    }
  })
})

describe('supportsWslNode', () => {
  it('enforces the conservative alpha.2 engines floor', () => {
    for (const version of ['v24.22.3', 'v24.23.0', 'v26.13.1', 'v27.0.0']) {
      expect(supportsWslNode(version), version).toBe(true)
    }
    for (const version of ['v24.22.2', 'v25.99.0', 'v26.13.0', 'v24.22.3-rc.1']) {
      expect(supportsWslNode(version), version).toBe(false)
    }
  })
})
