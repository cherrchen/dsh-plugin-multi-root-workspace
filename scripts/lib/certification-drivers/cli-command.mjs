import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const hash = data => createHash('sha256').update(data).digest('hex')

const ordinaryHeader = 'Workspace root (primary; access follows the current sandbox mode): '
const managedHeader = 'Workspace root: '

const ordinaryEmpty = 'No additional roots. Add one with /workspace-folders add <absolute path>.'
const managedEmpty = 'No additional roots. Use /workspace-folders add <absolute path>.'
const unavailable = 'Root registry unavailable: check installation status and recovery controls. If another DSH process owns the registry, close it before retrying.'
const disabled = 'Registered access only. Additional-root execution is unavailable.'
const unknown = '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help'

// Mirror parseRootLimit and validateRootAliasId without loading the workspace
// application into an installed Host. The configured limit restricts adds,
// not the length of a pre-existing inventory (INV-LOCAL-010).
function parseReport(value, { primary, extra }) {
  const lines = value.split(/\r?\n/u)
  const header = lines.shift()
  const ordinary = header.startsWith(ordinaryHeader)
  const prefix = ordinary ? ordinaryHeader : managedHeader
  const root = header.slice(prefix.length)
  if (!header.startsWith(prefix) || !root || (primary !== undefined && root !== primary)) return
  if (ordinary && lines.length === 1) {
    if (lines[0] === ordinaryEmpty) return { kind: 'empty', header }
    if (primary && lines[0] === unavailable) return { kind: 'unavailable', header }
    return
  }

  let writable
  let inactive = false
  let warning
  if (ordinary) {
    writable = /^Writable additional roots( under the current mode)?: (0|[1-9]\d*) of ([1-9]\d*)\.$/u.exec(lines.pop())
    if (!writable) return
    inactive = lines.at(-1) === disabled
    if (inactive) lines.pop()
    if (lines.at(-1)?.startsWith('Warning:')) warning = lines.pop()
  }
  const count = ordinary
    ? /^([1-9]\d*) of ([1-9]\d*) additional roots\.$/u.exec(lines.at(-1))
    : /^(0|[1-9]\d*) of ([1-9]\d*) additional roots\. (Native|Enhanced) write checks the parent path and permissions for each file\.$/u.exec(lines.at(-1))
  if (!count && (!ordinary || lines.length !== 1)) return
  if (count) lines.pop()
  const size = count ? Number(count[1]) : 1
  const limit = count && Number(count[2])
  const mode = count?.[3]
  if (limit > 64) return
  if (size === 0) {
    if (lines.length !== 1 || lines[0] !== managedEmpty) return
    return { kind: 'empty', header, limit, mode }
  }
  if (lines.length !== size || (writable && Number(writable[3]) !== size)) return
  if (ordinary && count && size > limit) {
    const tail = inactive ? ' registered roots are shown for inspection only.' : ' every stored root stays granted, only new adds are refused.'
    if (warning !== 'Warning: the store exceeds the configured limit of ' + limit + ';' + tail) return
  } else if (warning) return

  const aliases = new Set()
  let fixed = 0
  let inherited = 0
  for (const [index, line] of lines.entries()) {
    const ordinal = '  ' + (index + 1) + ' '
    if (!line.startsWith(ordinal)) return
    // Literal paths can contain spaces, parentheses and translated labels.
    const row = line.slice(ordinal.length)
    const split = index === 0 && extra !== undefined ? extra.length : row.lastIndexOf(' (')
    if (split < 1 || (index === 0 && extra !== undefined && !row.startsWith(extra + ' ('))) return
    const fields = row.slice(split)
    const entry = ordinary
      ? /^ \((inherit|read-only|read-write)\)(?: Skills: (?:on|off) \/([a-z0-9]+(?:-[a-z0-9]+)*):)?$/u.exec(fields)
      : /^ \((inherit|read-only|read-write), available\) — (Native|Enhanced) write (available|unavailable); Skills preference: (?:on|off), alias-id: (-|[a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(fields)
    if (!entry) return
    const alias = ordinary ? entry[2] : entry[4]
    if (alias && alias !== '-') {
      if (alias.length > 48 || aliases.has(alias)) return
      aliases.add(alias)
    }
    if (!ordinary && (entry[2] !== mode || (entry[3] === 'available' && entry[1] !== 'read-write'))) return
    if (entry[1] === 'read-write') fixed++
    if (entry[1] === 'inherit') inherited++
  }
  if (writable) {
    const total = Number(writable[2])
    if (inactive ? total !== 0 : total !== fixed + inherited && !(writable[1] && total === fixed)) return
  }
  return { kind: 'populated', header, size, limit, mode }
}

const hints = new Set([
  unknown,
  '/workspace-folders: invalid-ref: check the arguments with /workspace-folders help',
  '/workspace-folders: storage-unavailable: use the trusted installation status and recovery controls; preserve legacy data',
  '/workspace-folders: config-invalid: check the root registry configuration',
])

function commandErrorCode(text) {
  if (hints.has(text)) return text.split(': ')[1]
  return /^\/workspace-folders: ([a-z][a-z0-9-]*)(?: [\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12})?$/u.exec(text)?.[1]
}

// Optional carrier output is diagnostic only. Keep no free-form suffix.
const installationLines = new Set([
  'installation-status: managed-connected (native); the supervised Host manages this installation — run /workspace-folders list for the effective root state.',
  'installation-status: managed-connected (enhanced); the supervised Host manages this installation — run /workspace-folders list for the effective root state.',
  'installation-status: managed-unavailable; the supervised Host is not currently managing this installation — do not treat protection as ended; verify the original installation and reconnect.',
  'installation-status: migration-pending; installer verification is pending — the original installer must verify its receipt before retry; the staged claim alone does not prove seal state.',
  'installation-status: activation-required; a private attachment is staged — complete supervised activation before expecting managed behavior.',
  'installation-status: initialization-required; No legacy documents or journal detected in the default storage. Additional roots unavailable. Use trusted setup to verify a new Store; do not initialize over an existing installation.',
  'installation-status: migration-required; Additional roots unavailable. Retained legacy records require migration — stop, keep old writers excluded, and let the original installer claim the Profile and confirm.',
  'installation-status: verification-required; Additional roots unavailable. An installation journal exists — resume the original installation and verify its seal and supervised activation (presence alone proves neither pending nor completed).',
  'installation-status: legacy-present; a Registry row exists — protection state is unknown; keep existing controls and use the trusted installer to exclude old writers.',
  'installation-status: installation-unknown; the installation could not be classified safely — do not proceed.',
])
function installationWord(value) {
  return installationLines.has(value) ? value.slice('installation-status: '.length).split(';')[0] : undefined
}

export function evaluateEnglishCommandText(text, options = {}) {
  const reasons = []
  const value = typeof text === 'string' ? text : ''
  const kind = parseReport(value, options)?.kind
  if (value.trim() === '') reasons.push('output is empty')
  if (options.expectEmpty === true && kind !== 'empty') reasons.push('zero-root empty state message is missing')
  if (!kind && !commandErrorCode(value) && !installationWord(value)) reasons.push('unrecognized command output')
  if (typeof options.home === 'string' && options.home !== '' && value.includes(options.home)) reasons.push('output leaks the absolute isolated home path')
  if (/(?:^|\n)\s*at\s+\S|\b(?:[A-Za-z]*Error|[A-Za-z]*Exception)\s*:/u.test(value)) reasons.push('output contains a raw exception/stack trace')
  if (options.forbidden !== undefined && value.includes(options.forbidden)) reasons.push('output contains forbidden text')
  return { ok: reasons.length === 0, reasons }
}

// Text classification only. A diagnosis cannot establish why storage failed.
export function unavailableCommandObserved(reply, home, primary) {
  const text = reply?.text
  if (typeof text !== 'string' || text.length > 1000 || !evaluateEnglishCommandText(text, { home, primary }).ok) return false
  if (reply.kind === 'error') return ['storage-unavailable', 'registry-unavailable', 'config-invalid'].includes(commandErrorCode(text))
  return reply.kind === 'success' && parseReport(text, { primary })?.kind === 'unavailable'
}

export function invalidCommandObserved(reply, home) {
  return reply?.kind === 'error' && typeof reply.text === 'string' && reply.text.length <= 500 &&
    commandErrorCode(reply.text) === 'invalid-ref' && evaluateEnglishCommandText(reply.text, { home }).ok
}

// The ordinary profile exposes only its legacy storages path. It may be absent
// or a file while a completely separate managed database remains writable.
function legacySnapshot(root) {
  const entries = []
  let remaining = 8 * 1024 * 1024
  function visit(path, name, depth) {
    if (depth > 8 || entries.length >= 128) throw new Error('incomplete CLI Store observation')
    const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
    if (!stat && !depth) return
    if (!stat || (!stat.isDirectory() && !stat.isFile())) throw new Error('unexpected CLI Store entry')
    const entry = { pathHash: hash(name), identity: hash([stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].join(':')) }
    entries.push(entry)
    if (stat.isDirectory()) {
      for (const item of readdirSync(path).sort()) visit(join(path, item), name + '/' + item, depth + 1)
    } else {
      if (stat.size > remaining || stat.nlink !== 1n) throw new Error('unexpected CLI Store file')
      const bytes = readFileSync(path)
      if (BigInt(bytes.length) !== stat.size) throw new Error('incomplete CLI Store file')
      remaining -= bytes.length
      entry.sha256 = hash(bytes)
      entry.bytes = bytes.length
    }
    const end = lstatSync(path, { bigint: true })
    if (end.ino !== stat.ino || end.dev !== stat.dev || end.ctimeNs !== stat.ctimeNs || end.mtimeNs !== stat.mtimeNs) {
      throw new Error('CLI Store changed during capture')
    }
  }
  visit(root, '', 0)
  return entries
}

function legacyState(home) {
  try {
    const entries = legacySnapshot(join(home, 'storages'))
    const kind = !entries.length ? 'absent' : entries[0].bytes === undefined ? 'directory' : 'file'
    return { kind, count: entries.length, digest: hash(JSON.stringify(entries)) }
  } catch { return { kind: 'incomplete' } }
}

// This is strictly an ordinary directory comparison, never a managed Store assertion.
// Untyped legacy arrays, a missing directory or a single file are not read witnesses.
export function commandReadUnchanged(reply, line) {
  const { before, after } = reply?.legacy ?? {}
  return typeof line === 'string' && reply?.line === line && before?.kind === 'directory' &&
    Number.isSafeInteger(before.count) && before.count > 0 && before.count <= 128 &&
    typeof before.digest === 'string' && /^[a-f0-9]{64}$/u.test(before.digest) &&
    after?.kind === before.kind && after.count === before.count && after.digest === before.digest
}

// Only fixed labels and hashes leave the probe. In particular, never persist a
// rejected verb, an add path, an exception message or the command's raw result.
export async function observeOrdinaryCommands(run, home, primary, extra) {
  const reads = []
  const execute = async (label, line, accept) => {
    const before = legacyState(home)
    let reply
    try { reply = await run(line) } catch { reply = { kind: 'throw' } }
    const after = legacyState(home)
    const kind = ['success', 'error', 'throw'].includes(reply?.kind) ? reply.kind :
      [null, undefined].includes(reply?.kind) && [null, undefined].includes(reply?.text) ? 'absent' : 'invalid'
    const text = typeof reply?.text === 'string' ? reply.text : ''
    const legacy = { before, after }
    const unchanged = commandReadUnchanged({ line: reply?.line, legacy }, line)
    const changed = before.kind !== 'incomplete' && after.kind !== 'incomplete' &&
      (before.kind !== after.kind || before.digest !== after.digest)
    const report = kind === 'success' && (line === list || label === 'add')
    const expected = report ? reportPrimary(text) : undefined
    const safe = evaluateEnglishCommandText(text, { home, primary: expected, extra }).ok
    const accepted = kind !== 'absent' && reply?.line === line && safe && accept(reply, expected)
    const outcome = kind === 'absent' ? 'not-run' : accepted ? 'pass' : 'fail'
    const read = { label, kind, outcome, outputSha256: hash(text), legacy,
      legacyResult: changed ? 'changed' : unchanged ? 'same-directory' : 'unverified' }
    reads.push(read)
    return read
  }
  // Ordinary report() renders canonicalRoot(cwd). Managed list renders the
  // upstream spelling. Keep the session input untouched and compare exactly.
  function reportPrimary(text) {
    if (typeof text !== 'string' || !text.startsWith(ordinaryHeader)) return primary
    try { return realpathSync.native(primary) } catch { return undefined }
  }
  let initial
  const emptyReport = (reply, expected) => {
    if (reply.kind !== 'success' || !expected) return false
    initial = parseReport(reply.text, { primary: expected })
    return initial?.kind === 'empty'
  }
  const list = '/workspace-folders list'
  // The second cold profile has no add candidate. Observe list only, regardless
  // of whether the legacy obstruction actually affects the command backend.
  if (extra === undefined) {
    let diagnosis = false
    const control = await execute('legacy-control', list, (reply, expected) => {
      diagnosis = unavailableCommandObserved(reply, home, expected)
      return diagnosis || emptyReport(reply, expected)
    })
    control.unavailableText = diagnosis
    return { reads }
  }
  const empty = await execute('empty', list, emptyReport)
  if (empty.outcome === 'pass') {
    // A valid inventory of several existing roots cannot witness this
    // isolated zero-to-one transition. Ordinary empty reports have no limit.
    const populated = (reply, expected) => {
      if (reply.kind !== 'success' || !expected) return false
      const next = parseReport(reply.text, { primary: expected, extra })
      return next?.size === 1 && next.header === initial.header && next.mode === initial.mode &&
        (!initial.mode || next.limit === initial.limit)
    }
    const add = await execute('add', '/workspace-folders add "' + extra + '"', populated)
    if (add.outcome === 'pass') {
      // Add returns the full report. Compare it with the first list before
      // using the latter as a baseline for the three denial rereads.
      const first = await execute('populated', list, populated)
      const baseline = first.outcome === 'pass' ? first.outputSha256 : add.outputSha256
      if (first.outcome === 'pass' && first.outputSha256 !== add.outputSha256) first.outcome = 'fail'
      for (const [label, verb] of [['unknown', 'no-such-verb'], ['long', 'q'.repeat(550)], ['unicode', '多字符'.repeat(180)]]) {
        await execute(label, '/workspace-folders ' + verb, reply => invalidCommandObserved(reply, home) &&
          reply.text === unknown)
        const again = await execute(label + '-reread', list, populated)
        if (again.outcome === 'pass' && baseline !== again.outputSha256) again.outcome = 'fail'
      }
    }
  }
  let status
  try { status = await run('/workspace-folders-status') } catch { /* Optional diagnostic only. */ }
  return { reads, status: status?.kind === 'success' ? installationWord(status.text) : undefined }
}
