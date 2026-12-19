/**
 * Kernel-dialect profile adaptation shared by the Enhanced sandbox Provider.
 *
 * This module is deliberately pure string work over the profile arguments an
 * upstream Host provider produced. It recognizes the Seatbelt, bwrap, Landlock
 * and Windows ACL shapes structurally, clones their grant spellings, and fails
 * loudly (`DialectUnrecognizedError`) when the shape is unknown — never
 * silently confining to the primary root alone.
 */

import { posix } from 'node:path'
import { DialectUnrecognizedError } from './errors.ts'
import { profileContains, profileOverlaps } from './path.ts'

export { DialectUnrecognizedError }

export type RunnerDialect = 'seatbelt' | 'bwrap' | 'landlock' | 'windows-acl'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type SandboxPolicy = Readonly<{
  mode: SandboxMode
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId?: string
}>

export interface ConfinedShape {
  dialect: RunnerDialect
  profileArgs: string[]
  separator: number
  commandArgs: string[]
}

/** Every proper ancestor directory of denied roots, shallow → deep. */
export function denyAncestors(roots: readonly string[]): string[] {
  const denied = new Set(roots)
  const ancestors = new Set<string>()
  for (const root of roots) {
    let ancestor = posix.dirname(root.replace(/\/+$/u, '') || '/')
    while (posix.dirname(ancestor) !== ancestor && !ancestors.has(ancestor)) {
      ancestors.add(ancestor)
      ancestor = posix.dirname(ancestor)
    }
  }
  return [...ancestors]
    .filter(ancestor => !denied.has(ancestor))
    .sort((left, right) => left.split('/').length - right.split('/').length || (left < right ? -1 : 1))
}

const SBPL_SUBPATH_FORM = /\(allow file-write\*\s*(?:\(subpath\s+"(?:[^"\\]|\\.)*"\)\s*)+\)/
const SBPL_SUBPATH_TOKEN = /\(subpath\s+("(?:[^"\\]|\\.)*")\)/g

export function splitConfined(confinedArgv: readonly string[], commandArgv: readonly string[]): ConfinedShape {
  const separator = confinedArgv.length - commandArgv.length - 1
  if (separator < 1 || confinedArgv[separator] !== '--') {
    throw new DialectUnrecognizedError(
      `confined argv is not "[...profile, --, ...argv]" (separator expected at ${separator}, got ${JSON.stringify(confinedArgv[separator])})`,
    )
  }
  const commandArgs = confinedArgv.slice(separator + 1)
  if (commandArgs.length !== commandArgv.length || commandArgs.some((argument, index) => argument !== commandArgv[index])) {
    throw new DialectUnrecognizedError('confined argv does not end with the caller\'s argv verbatim')
  }
  const profileArgs = confinedArgv.slice(0, separator)
  return { dialect: detectDialect(profileArgs), profileArgs, separator, commandArgs }
}

export function detectDialect(profileArgs: readonly string[]): RunnerDialect {
  const matches: RunnerDialect[] = []
  if (profileArgs.length >= 2 && profileArgs[profileArgs.length - 2] === '-p') matches.push('seatbelt')
  if (profileArgs.includes('--mode')) matches.push('windows-acl')
  if (profileArgs.includes('--rw')) matches.push('landlock')
  if (profileArgs.includes('--ro-bind')) matches.push('bwrap')
  const [first, ...rest] = matches
  if (first === undefined) {
    throw new DialectUnrecognizedError(`unrecognized sandbox profile arguments: ${JSON.stringify(profileArgs)}`)
  }
  if (rest.length > 0) {
    throw new DialectUnrecognizedError(`ambiguous sandbox profile arguments (${matches.join(', ')}): ${JSON.stringify(profileArgs)}`)
  }
  return first
}

export function widenProfileArgs(
  dialect: RunnerDialect,
  profileArgs: readonly string[],
  policy: SandboxPolicy,
  additionalRoots: readonly string[],
): string[] {
  if (policy.mode !== 'workspace-write') {
    throw new DialectUnrecognizedError(`dialect "${dialect}" grants write roots only under workspace-write, got mode "${policy.mode}"`)
  }
  if (additionalRoots.length === 0) return [...profileArgs]
  switch (dialect) {
    case 'seatbelt': return widenSeatbelt(profileArgs, additionalRoots)
    case 'bwrap': return widenBwrap(profileArgs, policy.workspaceRoot, additionalRoots)
    case 'landlock': return widenLandlock(profileArgs, policy.workspaceRoot, additionalRoots)
    case 'windows-acl':
      throw new DialectUnrecognizedError('Windows ACL widening requires widenWindowsProfile')
  }
}

export function graftProfileArgs(
  dialect: RunnerDialect,
  profileArgs: readonly string[],
  additionalRoots: readonly string[],
): string[] {
  if (additionalRoots.length === 0) return [...profileArgs]
  switch (dialect) {
    case 'seatbelt': return graftSeatbelt(profileArgs, additionalRoots)
    case 'bwrap': {
      const granted = new Set<string>()
      for (let index = 0; index + 2 < profileArgs.length; index += 1) {
        const flag = profileArgs[index] as string
        if (!flag.startsWith('--') || flag.startsWith('--ro')) continue
        if (profileArgs[index + 1] === profileArgs[index + 2]) granted.add(profileArgs[index + 2] as string)
      }
      const added = additionalRoots.filter(root => !granted.has(root)).flatMap(root => ['--bind', root, root])
      return [...profileArgs, ...added]
    }
    case 'landlock': {
      const granted = new Set<string>()
      for (let index = 0; index + 1 < profileArgs.length; index += 1) {
        if (profileArgs[index] === '--rw') granted.add(profileArgs[index + 1] as string)
      }
      const added = additionalRoots.filter(root => !granted.has(root)).flatMap(root => ['--rw', root])
      return [...profileArgs, ...added]
    }
    case 'windows-acl':
      throw new DialectUnrecognizedError('Windows ACL read-only grafting requires widenWindowsProfile')
  }
}

function sbplString(path: string): string {
  return `"${path.replaceAll('\\', String.raw`\\`).replaceAll('"', String.raw`\"`)}"`
}

function sbplValue(literal: string): string {
  return literal.slice(1, -1).replaceAll(String.raw`\"`, '"').replaceAll(String.raw`\\`, '\\')
}

function graftSeatbelt(profileArgs: readonly string[], additionalRoots: readonly string[]): string[] {
  const profile = profileArgs[profileArgs.length - 1]
  if (profile === undefined || profileArgs[profileArgs.length - 2] !== '-p') {
    throw new DialectUnrecognizedError(`seatbelt profile is not "[<sandbox-exec>, …, -p, <SBPL>]": ${JSON.stringify(profileArgs)}`)
  }
  const granted = new Set([...profile.matchAll(SBPL_SUBPATH_TOKEN)].map(token => sbplValue(token[1] as string)))
  const added = additionalRoots.filter(root => !granted.has(root))
  if (added.length === 0) return [...profileArgs]
  const widened = profile + ` (allow file-write* ${added.map(root => `(subpath ${sbplString(root)})`).join(' ')})`
  return [...profileArgs.slice(0, -1), widened]
}

function widenSeatbelt(profileArgs: readonly string[], additionalRoots: readonly string[]): string[] {
  const profile = profileArgs[profileArgs.length - 1]
  if (profile === undefined || profileArgs[profileArgs.length - 2] !== '-p') {
    throw new DialectUnrecognizedError(`seatbelt profile is not "[<sandbox-exec>, …, -p, <SBPL>]": ${JSON.stringify(profileArgs)}`)
  }
  const form = SBPL_SUBPATH_FORM.exec(profile)
  if (form === null) {
    throw new DialectUnrecognizedError(`seatbelt profile has no "(allow file-write* (subpath …))" form to extend: ${JSON.stringify(profile)}`)
  }
  const matched = form[0]
  const granted = new Set([...matched.matchAll(SBPL_SUBPATH_TOKEN)].map(token => sbplValue(token[1] as string)))
  const added = additionalRoots.filter(root => !granted.has(root)).map(root => `(subpath ${sbplString(root)})`)
  if (added.length === 0) return [...profileArgs]
  const widened = profile.slice(0, form.index)
    + matched.slice(0, -1)
    + ` ${added.join(' ')}`
    + ')'
    + profile.slice(form.index + matched.length)
  return [...profileArgs.slice(0, -1), widened]
}

function bwrapBindFlag(profileArgs: readonly string[], workspaceRoot: string): string {
  for (let index = 2; index < profileArgs.length; index += 1) {
    if (profileArgs[index] !== workspaceRoot || profileArgs[index - 1] !== workspaceRoot) continue
    const flag = profileArgs[index - 2]
    if (flag === undefined || !flag.startsWith('--') || flag.startsWith('--ro')) continue
    return flag
  }
  throw new DialectUnrecognizedError(
    `bwrap profile has no writable bind of the policy root ${JSON.stringify(workspaceRoot)}: ${JSON.stringify(profileArgs)}`,
  )
}

function widenBwrap(profileArgs: readonly string[], workspaceRoot: string, additionalRoots: readonly string[]): string[] {
  const flag = bwrapBindFlag(profileArgs, workspaceRoot)
  const granted = new Set<string>()
  for (let index = 0; index + 2 < profileArgs.length; index += 1) {
    if (profileArgs[index] === flag && profileArgs[index + 1] === profileArgs[index + 2]) granted.add(profileArgs[index + 2] as string)
  }
  for (let index = 0; index + 1 < profileArgs.length; index += 1) {
    if (profileArgs[index] === '--tmpfs') granted.add(profileArgs[index + 1] as string)
  }
  const added = additionalRoots.filter(root => !granted.has(root)).flatMap(root => [flag, root, root])
  return [...profileArgs, ...added]
}

function landlockReadWriteFlag(profileArgs: readonly string[], workspaceRoot: string): string {
  for (let index = 1; index < profileArgs.length; index += 1) {
    if (profileArgs[index] !== workspaceRoot) continue
    const flag = profileArgs[index - 1]
    if (flag === undefined || !flag.startsWith('--') || flag.startsWith('--ro')) continue
    return flag
  }
  throw new DialectUnrecognizedError(
    `landlock profile has no read-write grant of the policy root ${JSON.stringify(workspaceRoot)}: ${JSON.stringify(profileArgs)}`,
  )
}

function widenLandlock(profileArgs: readonly string[], workspaceRoot: string, additionalRoots: readonly string[]): string[] {
  const flag = landlockReadWriteFlag(profileArgs, workspaceRoot)
  const granted = new Set<string>()
  for (let index = 0; index + 1 < profileArgs.length; index += 1) {
    if (profileArgs[index] === flag) granted.add(profileArgs[index + 1] as string)
  }
  const added = additionalRoots.filter(root => !granted.has(root)).flatMap(root => [flag, root])
  return [...profileArgs, ...added]
}

function bwrapWritableMounts(profileArgs: readonly string[]): { binds: string[]; tmpfs: string[] } {
  const binds: string[] = []
  const tmpfs: string[] = []
  for (let index = 0; index + 2 < profileArgs.length; index += 1) {
    const flag = profileArgs[index] as string
    if (!flag.startsWith('--') || flag.startsWith('--ro')) continue
    if (flag === '--tmpfs') {
      tmpfs.push(profileArgs[index + 1] as string)
      index += 1
      continue
    }
    if (profileArgs[index + 1] === profileArgs[index + 2]) binds.push(profileArgs[index + 2] as string)
  }
  return { binds, tmpfs }
}

function landlockWritablePaths(profileArgs: readonly string[]): string[] {
  const granted: string[] = []
  for (let index = 0; index + 1 < profileArgs.length; index += 1) {
    if (profileArgs[index] === '--rw') granted.push(profileArgs[index + 1] as string)
  }
  return granted
}

export function denyProfileArgs(
  dialect: RunnerDialect,
  profileArgs: readonly string[],
  deniedRoots: readonly string[],
): string[] {
  if (deniedRoots.length === 0) return [...profileArgs]
  switch (dialect) {
    case 'seatbelt': {
      const profile = profileArgs[profileArgs.length - 1]
      if (profile === undefined || profileArgs[profileArgs.length - 2] !== '-p') {
        throw new DialectUnrecognizedError(`seatbelt profile is not "[<sandbox-exec>, …, -p, <SBPL>]": ${JSON.stringify(profileArgs)}`)
      }
      const granted = [...profile.matchAll(SBPL_SUBPATH_TOKEN)].map(token => sbplValue(token[1] as string))
      const covered = deniedRoots.filter(root => granted.some(target => profileOverlaps(root, target)))
      if (covered.length === 0) return [...profileArgs]
      const denied = [
        ...covered.map(root => `(subpath ${sbplString(root)})`),
        ...denyAncestors(covered).map(ancestor => `(literal ${sbplString(ancestor)})`),
      ].join(' ')
      return [...profileArgs.slice(0, -1), `${profile} (deny file-write* ${denied})`]
    }
    case 'bwrap': {
      const writable = bwrapWritableMounts(profileArgs)
      const covered = deniedRoots
        .filter(root => [...writable.binds, ...writable.tmpfs].some(target => profileOverlaps(root, target)))
      const pins = denyAncestors(covered)
        .filter(ancestor => writable.binds.some(target => ancestor !== target && profileContains(ancestor, target))
          && !writable.tmpfs.some(target => profileContains(ancestor, target)))
        .flatMap(ancestor => ['--bind', ancestor, ancestor])
      const binds = covered.flatMap(root => ['--ro-bind', root, root])
      return [...profileArgs, ...pins, ...binds]
    }
    case 'landlock': {
      const granted = landlockWritablePaths(profileArgs)
      const covered = deniedRoots.filter(root => granted.some(target => profileOverlaps(root, target)))
      if (covered.length > 0) {
        throw new DialectUnrecognizedError(
          `landlock cannot deny [${covered.join(', ')}] inside a writable grant — its launcher only supports allowlist union`,
        )
      }
      return [...profileArgs]
    }
    case 'windows-acl':
      throw new DialectUnrecognizedError('Windows ACL deny overlap is checked by widenWindowsProfile')
  }
}

export function restrictProfileArgs(
  dialect: RunnerDialect,
  profileArgs: readonly string[],
  deniedRoots: readonly string[],
): string[] {
  if (deniedRoots.length === 0) return [...profileArgs]
  switch (dialect) {
    case 'seatbelt': {
      const profile = profileArgs[profileArgs.length - 1]
      if (profile === undefined || profileArgs[profileArgs.length - 2] !== '-p') {
        throw new DialectUnrecognizedError(`seatbelt profile is not "[<sandbox-exec>, …, -p, <SBPL>]": ${JSON.stringify(profileArgs)}`)
      }
      const allowDefault = '(allow default)'
      const anchor = profile.indexOf(allowDefault)
      if (anchor < 0) {
        throw new DialectUnrecognizedError(`seatbelt profile has no "(allow default)" to restrict from: ${JSON.stringify(profile)}`)
      }
      const denied = [
        ...deniedRoots.map(root => `(subpath ${sbplString(root)})`),
        ...denyAncestors(deniedRoots).map(ancestor => `(literal ${sbplString(ancestor)})`),
      ].join(' ')
      const restricted = `${profile.slice(0, anchor + allowDefault.length)} (deny file-write* ${denied})`
      return [...profileArgs.slice(0, -1), restricted]
    }
    case 'bwrap': {
      const base = profileArgs.indexOf('--ro-bind')
      if (base < 1 || profileArgs[base + 1] !== '/' || profileArgs[base + 2] !== '/') {
        throw new DialectUnrecognizedError('bwrap ambient profile requires an observed root mount')
      }
      const args = [...profileArgs.slice(0, base), '--bind', '/', '/', '--die-with-parent']
      for (const ancestor of denyAncestors(deniedRoots)) args.push('--bind', ancestor, ancestor)
      for (const root of deniedRoots) args.push('--ro-bind', root, root)
      return args
    }
    case 'landlock':
      return ['bwrap', '--bind', '/', '/', '--die-with-parent',
        ...denyAncestors(deniedRoots).flatMap(ancestor => ['--bind', ancestor, ancestor]),
        ...deniedRoots.flatMap(root => ['--ro-bind', root, root])]
    case 'windows-acl':
      throw new DialectUnrecognizedError('Windows ACL cannot express an ambient grant minus subtree denies — the restricted-token model only grants')
  }
}
