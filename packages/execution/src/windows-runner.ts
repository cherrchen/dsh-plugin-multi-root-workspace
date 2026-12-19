/**
 * Standalone Windows root-set ACL runner (workspace-write and fixed
 * read-write profiles). Built as `lib/windows-runner.js` and launched as a
 * separate Node process; its static imports are `node:` builtins and local
 * pure contract modules. The upstream ACL package is resolved dynamically
 * from the `--upstream-runner` location only.
 *
 * Ambient Full-access deny profiles require the privileged deny-token broker
 * and use the independent deny path. No fallback to ambient spawn.
 */

import { runWindowsDenied } from './internal/windows-deny.ts'
import { closeSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isWindowsNetworkOrDevicePath,
  parseWindowsProfile,
  windowsCanonicalPath,
  workspaceScopeSid,
} from './internal/windows-profile.ts'

export async function runWindowsRunner(input: readonly string[]): Promise<number> {
  if (process.platform !== 'win32') throw new Error('Windows ACL runner requires Windows')
  const raw = [...input]
  const separator = raw.indexOf('--')
  if (separator < 0 || raw[separator + 1] === undefined) throw new Error('missing command after --')
  const profile = parseWindowsProfile(raw.slice(0, separator), true)
  if (profile.mode === 'danger-full-access') {
    return await runWindowsDenied(profile.upstreamRunner!, profile.deniedRoots, raw.slice(separator + 1), profile.protectedHome)
  }
  const roots = profile.mode === 'read-only'
    ? [...new Set(profile.additionalRoots)]
    : [...new Set([profile.workspace, ...profile.additionalRoots])]
  const verifyRoots = (): void => {
    for (const root of roots) {
      if (isWindowsNetworkOrDevicePath(root)) throw new Error(`Windows ACL confinement cannot cover network or device paths: ${root}`)
      if (!statSync(root).isDirectory() || windowsCanonicalPath(root) !== root) {
        throw new Error(`workspace root was removed or redirected: ${root}`)
      }
    }
  }
  verifyRoots()
  if (!existsSync(profile.temp) || !statSync(profile.temp).isDirectory()) throw new Error(`--temp is not an existing directory: ${profile.temp}`)
  const aclEntry = createRequire(profile.upstreamRunner!).resolve('@deepseek-ai/dsh-sandbox-windows-acl')
  const { AclSandbox, assertTempRootOutsideWorkspace, workspaceWriteSid, tempWriteSid } = await import(pathToFileURL(aclEntry).href) as {
    AclSandbox: new (options: Record<string, unknown>) => {
      init(): Promise<void>
      spawn(options: Record<string, unknown>): { wait(): Promise<{ exitCode: number | null }> }
      dispose(): void
    }
    assertTempRootOutsideWorkspace(root: string, temp: string): void
    workspaceWriteSid(path: string): string
    tempWriteSid(path: string): string
  }
  if (profile.writeSid !== undefined && (profile.writeSid !== workspaceWriteSid(profile.workspace) || profile.tempWriteSid !== tempWriteSid(profile.temp))) {
    throw new Error('upstream capability SIDs do not match their paths')
  }
  for (const root of roots) assertTempRootOutsideWorkspace(root, profile.temp)
  const temp = profile.mode === 'workspace-write' ? mkdtempSync(join(profile.temp, 'dsh-multi-root-')) : null
  const sandbox = new AclSandbox({
    writableDirs: roots,
    tempDir: temp,
    writeSid: workspaceScopeSid(roots),
    ...(temp === null ? {} : { tempWriteSid: tempWriteSid(temp) }),
    mode: 'workspace-write',
  })
  let initialized = false
  try {
    await sandbox.init()
    initialized = true
    verifyRoots()
    if (temp !== null) {
      process.env.TMP = temp
      process.env.TEMP = temp
    }
    process.on('SIGINT', () => {})
    const control = process.env.DSH_SUBPROCESS_CONTROL === 'pipe'
    const child = sandbox.spawn({
      command: raw[separator + 1]!,
      args: raw.slice(separator + 2),
      stdio: 'inherit',
      ...(control ? { controlFileDescriptor: 7 } : {}),
    })
    if (control) closeSync(7)
    const outcome = await child.wait()
    return outcome.exitCode ?? 1
  } finally {
    try { if (initialized) sandbox.dispose() } catch (error) { reportCleanup(error) }
    try { if (temp !== null) rmSync(temp, { recursive: true, force: true }) } catch (error) { reportCleanup(error) }
  }
}

function reportCleanup(error: unknown): void {
  process.stderr.write(`windows-acl-run: cleanup: ${error instanceof Error ? error.message : String(error)}\n`)
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runWindowsRunner(process.argv.slice(2)).then(code => { process.exitCode = code }, (error: unknown) => {
    process.stderr.write(`windows-acl-run: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 127
  })
}
