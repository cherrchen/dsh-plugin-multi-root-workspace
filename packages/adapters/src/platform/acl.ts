/**
 * Darwin ACL observation for protected paths and trusted ancestors.
 *
 * Unless filesec proves the ACL absent, the check uses ls -lde and
 * rejects entries that widen access beyond the owning user. Deny entries and
 * owner-only allows are retained; anything unparseable fails closed.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/acl
 */

import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { hasNoDarwinAcl } from './darwin-acl.ts'

const ACL_ENTRY = /^\s*\d+:\s+(\S+)\s+(allow|deny)\s+/u

/**
 * Inspect one path's ACL through the real ls -lde rendering on Darwin.
 * @param path - absolute path to observe; the caller already rejected symlinks and control characters.
 * @param ownerUid - owning uid whose principal-only allow entries are not widening.
 * @returns a widening or unparseable reason, or undefined when no widening entry exists.
 */
export function darwinAclWidening(path: string, ownerUid: number): string | undefined {
  if (process.platform !== 'darwin') return undefined
  if (hasNoDarwinAcl(path)) return undefined
  let output: string
  try {
    output = execFileSync('/bin/ls', ['-lde', path], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', LANG: 'C', PATH: '/usr/bin:/bin' },
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return 'could not observe the ACL of ' + path + ': ' + message.replace(/\s+/g, ' ').slice(0, 200)
  }
  let ownerName: string | undefined
  try {
    ownerName = userInfo().username
  } catch {
    /* a missing passwd entry only narrows the owner-only allow principals we accept */
    ownerName = undefined
  }
  const lines = output.split('\n')
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    const match = ACL_ENTRY.exec(line)
    if (match === null) return 'unrecognized ACL entry on ' + path + ': ' + line.trim().slice(0, 160)
    const principal = match[1] ?? ''
    const action = match[2] ?? ''
    if (action === 'deny') continue
    if (principal === 'user:' + String(ownerUid) || (ownerName !== undefined && principal === 'user:' + ownerName)) continue
    return 'ACL entry widens access on ' + path + ': ' + line.trim().slice(0, 160)
  }
  return undefined
}
