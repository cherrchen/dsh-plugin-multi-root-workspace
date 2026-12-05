import { TextDecoder } from 'node:util'
import { win32 } from 'node:path'
import { windowsSystem32 } from './windows-openssh.ts'
import { isWslDistributionName } from './identity.ts'

export function wslExecutable(systemRoot?: string): string {
  return win32.join(windowsSystem32(systemRoot), 'wsl.exe')
}

/** Fatal-decode WSL's UTF-8 or UTF-16LE list output without guessing localized text. */
export function decodeWslList(stdout: Uint8Array): string {
  const bom = stdout[0] === 255 && stdout[1] === 254
  // Without a BOM, look for the UTF-16LE separator or the high byte of an ASCII character.
  const wide = bom || (stdout.length % 2 === 0 && stdout.some((byte, index) =>
    (index % 2 === 0 && byte === 10 && stdout[index + 1] === 0) || (index % 2 === 1 && byte === 0)))
  return new TextDecoder(wide ? 'utf-16le' : 'utf-8', { fatal: true }).decode(stdout)
}

/** Parse only successful `--list --quiet` stdout, not a localized error or the verbose table. */
export function parseWslDistributions(stdout: Uint8Array): readonly string[] {
  const names = decodeWslList(stdout).split(/\r?\n/u).filter(name => name !== '')
  if (!names.every(isWslDistributionName) || new Set(names).size !== names.length) {
    throw new Error('WSL distribution list is malformed')
  }
  return names
}

/** System-owned runtime distributions are never selectable user Linux installations. */
export function isWslUserDistribution(name: string): boolean {
  return isWslDistributionName(name) && !/^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine(?:-.*)?)$/iu.test(name)
}

/**
 * Parse the selected row of `--list --verbose` by column separation alone.
 * The localized header is discarded; data columns are separated by at least
 * two horizontal spaces, so single spaces inside a distribution name remain
 * part of the exact case-sensitive name while a prefix never matches.
 */
export function parseWslDistributionVersion(stdout: Uint8Array, selected: string): 1 | 2 {
  const malformed = () => new Error('WSL verbose distribution list is malformed')
  const lines = decodeWslList(stdout).replace(/\r\n/gu, '\n').split('\n').filter(line => line !== '')
  if (lines.length < 2 || !isWslDistributionName(selected)) throw malformed()
  const rows = new Map<string, 1 | 2>()
  for (const line of lines.slice(1)) {
    const row = /^(?:\* |  )([^\r\n]+)$/u.exec(line)
    if (row === null) throw malformed()
    const columns = row[1]!.split(/[ \t]{2,}/u)
    if (columns.length !== 3 || columns.some(column => column === '')) throw malformed()
    const [name, state, versionText] = columns as [string, string, string]
    if (!isWslDistributionName(name) || state.trim() !== state || (versionText !== '1' && versionText !== '2')) throw malformed()
    if (rows.has(name)) throw malformed()
    rows.set(name, Number(versionText) as 1 | 2)
  }
  const version = rows.get(selected)
  if (version === undefined) throw malformed()
  return version
}

export function wslExecArgs(
  distributions: readonly string[], selected: string, command: readonly [string, ...string[]],
): string[] {
  if (!isWslDistributionName(selected) || !distributions.includes(selected)) {
    throw new Error('Selected WSL distribution is not installed')
  }
  return ['--distribution', selected, '--exec', ...command]
}
