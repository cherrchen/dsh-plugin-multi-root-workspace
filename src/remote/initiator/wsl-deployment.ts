/**
 * WSL Bridge deployment substrate for the exact `0.2.3-alpha.2` Linux runtime
 * artifact. This module only constructs the trusted installer/launcher and
 * exchanges the strict install receipt; the Bridge entry and protocol are a
 * later slice and no runtime capability is enabled here.
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join } from 'node:path'
import { isWslUserDistribution, wslExecutable } from './wsl.ts'
import { probeWslRuntime, supportsWslNode, type WslRuntimeFacts } from './wsl-runtime.ts'
import { isWslDistributionName, windowsInitiatorIdentitySchema } from './identity.ts'

export { WslRuntimeError } from './wsl-runtime.ts'

export const WSL_BRIDGE_RELEASE = '0.2.3-alpha.2'
// SHA-256 of lib/helper.js in the lockfile-pinned @deepseek-ai/dsh-ssh tarball.
export const WSL_BRIDGE_HELPER_SHA256 = '8cf436d3657343765ea0031bcc6e78edb20580fb9c2595fd7bb08b193021f40e'

export interface WslBridgePin {
  readonly id: string
  readonly treeSha256: string
}

export class WslDeploymentError extends Error {
  readonly code: 'wsl-deployment-unavailable' | 'wsl-deployment-invalid' | 'wsl-install-failed'

  constructor(code: 'wsl-deployment-unavailable' | 'wsl-deployment-invalid' | 'wsl-install-failed', message: string) {
    super(message)
    this.name = 'WslDeploymentError'
    this.code = code
  }
}

export function parseWslBridgePin(value: unknown): WslBridgePin {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'WSL Bridge pin is malformed')
  }
  const keys = Object.keys(value).sort()
  const pin = value as Record<string, unknown>
  if (keys.length !== 2 || keys[0] !== 'id' || keys[1] !== 'treeSha256'
    || typeof pin['id'] !== 'string' || !/^[0-9a-f]{32}$/u.test(pin['id'])
    || typeof pin['treeSha256'] !== 'string' || !/^[0-9a-f]{64}$/u.test(pin['treeSha256'])) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'WSL Bridge pin is malformed')
  }
  return Object.freeze({ id: pin['id'], treeSha256: pin['treeSha256'] })
}

const linuxPath = (value: string): boolean => {
  if (value.length === 0 || value.length > 4096 || !value.startsWith('/') || value.includes(String.fromCharCode(92)) || value.includes(String.fromCharCode(0))) return false
  const segments = value.split('/')
  if (segments[0] !== '' || segments.length < 2) return false
  return segments.slice(1).every(segment => segment !== '' && segment !== '.' && segment !== '..'
    && !Array.from(segment).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
}


function validateFacts(facts: WslRuntimeFacts): void {
  if (!windowsInitiatorIdentitySchema.safeParse(facts.identity).success || facts.identity.kind !== 'wsl' || !isWslDistributionName(facts.identity.distribution)
    || !isWslUserDistribution(facts.identity.distribution)
    || (facts.arch !== 'x64' && facts.arch !== 'arm64')
    || !Number.isInteger(facts.uid) || facts.uid < 0
    || !linuxPath(facts.home) || !linuxPath(facts.node) || !linuxPath(facts.ssh)
    || !supportsWslNode(facts.version)) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the WSL Bridge runtime facts are invalid')
  }
}

function packageRoot(): string {
  // A name-based lookup from an alias can silently select a neighbouring
  // scoped installation. Only accept the manifest owning this exact module.
  const directory = dirname(fileURLToPath(import.meta.url))
  const built = basename(directory) === 'lib'
  const root = built ? dirname(directory) : join(directory, '..', '..', '..')
  if (built || directory === join(root, 'src', 'remote', 'initiator')) {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }
    if (manifest.name === '@dsh-electron/dsh-plugin-multi-root-workspace' || manifest.name === 'dsh-plugin-multi-root-workspace') return root
  }
  throw new WslDeploymentError('wsl-deployment-unavailable', 'the WSL Bridge package root is unavailable')
}

function readPackagedFile(...parts: readonly string[]): string {
  try {
    return readFileSync(join(packageRoot(), ...parts), 'utf8')
  } catch {
    throw new WslDeploymentError('wsl-deployment-unavailable', 'the packaged WSL Bridge deployment artifact is unavailable')
  }
}

function bootstrapSource(): string {
  return readPackagedFile('runtime', 'wsl-bridge', 'bootstrap.cjs')
}

interface WslBridgeRuntimeBytes {
  readonly entry: string
  readonly packageJson: string
  readonly lockfile: string
}

function runtimeBytes(): WslBridgeRuntimeBytes {
  return Object.freeze({
    entry: readPackagedFile('lib', 'wsl-bridge.js'),
    packageJson: readPackagedFile('runtime', 'wsl-bridge', 'package.json'),
    lockfile: readPackagedFile('runtime', 'wsl-bridge', 'package-lock.json'),
  })
}

function launchPayload(facts: WslRuntimeFacts, pin: WslBridgePin): Record<string, unknown> {
  return {
    id: pin.id,
    treeSha256: pin.treeSha256,
    distribution: facts.identity.distribution,
    user: facts.identity.user,
    arch: facts.arch,
    uid: facts.uid,
    home: facts.home,
    node: facts.node,
    version: facts.version,
    ssh: facts.ssh,
  }
}

function wslBootstrapArgs(facts: WslRuntimeFacts, mode: 'install' | 'launch', payload: Record<string, unknown>): string[] {
  return [
    '--distribution', facts.identity.distribution, '--exec',
    '/usr/bin/env', '-u', 'NODE_OPTIONS', '-u', 'NODE_PATH',
    facts.node, '-e', bootstrapSource(), '--', mode, JSON.stringify(payload),
  ]
}

export function wslBridgeLaunch(facts: WslRuntimeFacts, pinValue: WslBridgePin): { readonly file: string; readonly args: string[] } {
  validateFacts(facts)
  const pin = parseWslBridgePin(pinValue)
  let file: string
  try {
    file = wslExecutable()
  } catch {
    throw new WslDeploymentError('wsl-deployment-unavailable', 'the WSL executable is unavailable on this host')
  }
  return Object.freeze({
    file,
    args: Object.freeze(wslBootstrapArgs(facts, 'launch', launchPayload(facts, pin))) as string[],
  })
}

type Probe = typeof probeWslRuntime
type InstallerRun = (file: string, args: readonly string[], input: Uint8Array) => Promise<Uint8Array>

export interface WslBridgeInitializationPorts {
  readonly probe?: Probe
  readonly run?: InstallerRun
  readonly bytes?: WslBridgeRuntimeBytes
  readonly randomId?: () => string
  readonly timeoutMs?: number
}

const INSTALLER_OUTPUT_LIMIT = 16 * 1024
const INSTALLER_INPUT_LIMIT = 8 * 1024 * 1024

async function runInstallerProcess(file: string, args: readonly string[], input: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
  return await new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const stdout: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    const fail = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      reject(new Error('installer failed'))
    }
    const timer = setTimeout(fail, timeoutMs)
    child.once('error', fail)
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes > INSTALLER_OUTPUT_LIMIT) fail()
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes > INSTALLER_OUTPUT_LIMIT) { fail(); return }
      stdout.push(chunk)
    })
    child.once('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) { reject(new Error('installer failed')); return }
      resolve(Buffer.concat(stdout))
    })
    child.stdin.once('error', fail)
    child.stdin.end(input)
  })
}

function parseReceipt(output: Uint8Array, expectedId: string): WslBridgePin {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(output)
  } catch {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the WSL Bridge installer receipt is malformed')
  }
  if (text.endsWith('\n')) text = text.slice(0, -1)
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the WSL Bridge installer receipt is malformed')
  }
  const pin = parseWslBridgePin(value)
  if (pin.id !== expectedId) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the WSL Bridge installer receipt does not match the requested generation')
  }
  return pin
}

/**
 * Explicit fresh install/repair/update entry point. It never reuses, mutates or
 * removes an older generation: repair means minting another generation id and
 * receiving that generation's strict receipt.
 */
export async function initializeWslBridge(
  selection: { readonly distribution: string; readonly node: string; readonly ssh: string; readonly npmCli: string },
  ports: WslBridgeInitializationPorts = {},
): Promise<WslBridgePin> {
  if (process.platform !== 'win32') {
    throw new WslDeploymentError('wsl-deployment-unavailable', 'WSL Bridge initialization requires a native Windows host')
  }
  const captured = Object.freeze({
    distribution: selection.distribution,
    node: selection.node,
    ssh: selection.ssh,
    npmCli: selection.npmCli,
  })
  if (!linuxPath(captured.npmCli)) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the selected npm CLI must be an absolute Linux path')
  }
  const probe = ports.probe ?? probeWslRuntime
  const facts = await probe({ distribution: captured.distribution, node: captured.node, ssh: captured.ssh })
  validateFacts(facts)
  if (facts.identity.distribution !== captured.distribution) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the probed WSL runtime does not match the selected distribution')
  }
  let bytes: WslBridgeRuntimeBytes
  try {
    bytes = ports.bytes ?? runtimeBytes()
  } catch (error) {
    if (error instanceof WslDeploymentError) throw error
    throw new WslDeploymentError('wsl-deployment-unavailable', 'the packaged WSL Bridge deployment artifact is unavailable')
  }
  const id = (ports.randomId ?? (() => randomBytes(16).toString('hex')))()
  if (!/^[0-9a-f]{32}$/u.test(id)) {
    throw new WslDeploymentError('wsl-deployment-invalid', 'the WSL Bridge generation id is malformed')
  }
  const payload = {
    id,
    distribution: facts.identity.distribution,
    user: facts.identity.user,
    arch: facts.arch,
    uid: facts.uid,
    home: facts.home,
    node: facts.node,
    version: facts.version,
    ssh: facts.ssh,
    npmCli: captured.npmCli,
  }
  let file: string
  try {
    file = wslExecutable()
  } catch {
    throw new WslDeploymentError('wsl-deployment-unavailable', 'the WSL executable is unavailable on this host')
  }
  const args = wslBootstrapArgs(facts, 'install', payload)
  const input = new TextEncoder().encode(JSON.stringify({
    entry: bytes.entry,
    packageJson: bytes.packageJson,
    lockfile: bytes.lockfile,
  }))
  if (input.length > INSTALLER_INPUT_LIMIT) {
    throw new WslDeploymentError('wsl-deployment-unavailable', 'the packaged WSL Bridge deployment artifact is too large')
  }
  const run = ports.run ?? ((runFile: string, runArgs: readonly string[], runInput: Uint8Array) =>
    runInstallerProcess(runFile, runArgs, runInput, ports.timeoutMs ?? 5 * 60 * 1000))
  let output: Uint8Array
  try {
    output = await run(file, args, input)
  } catch {
    throw new WslDeploymentError('wsl-install-failed', 'the WSL Bridge installation failed')
  }
  return parseReceipt(output, id)
}
