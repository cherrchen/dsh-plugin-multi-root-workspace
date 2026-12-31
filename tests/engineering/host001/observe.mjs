import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { PANEL_CHANNEL, parseRootsView, parseRevealedView } from '../../../src/contract.ts'
import { createPanelClient, errorKeyOf } from '../../../src/client/panel-client.ts'
import { DICTIONARIES } from '../../../src/client/locales.ts'
import { frozenListDenial } from '../../../scripts/lib/certification-drivers/web.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const signal = () => AbortSignal.timeout(10_000)

// Inspect a quiescent copy, never opening a second connection to the live Authority.
export function snapshot(base, roots = ['store', 'legacy', 'primary', 'additional']) {
  const files = []
  const walk = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name)
      if (item.isDirectory()) walk(path)
      else if (item.isFile()) files.push(path)
      else throw new Error('unsupported fixture entry')
    }
  }
  for (const name of roots) walk(join(base, name))
  files.sort()
  const databases = files.filter(path => path.startsWith(join(base, 'store', 'stores') + sep) && path.endsWith(sep + 'registry.sqlite'))
  if (databases.length !== 1) throw new Error('missing fixture database')
  const source = databases[0]
  const fingerprint = () => digest(JSON.stringify(files.map(path => [relative(base, path), path.endsWith(sep + 'install.key') ? 'present' : digest(readFileSync(path))])))
  const hash = fingerprint()
  const copy = mkdtempSync(join(base, 'inspection-'))
  try {
    for (const suffix of ['', '-wal']) {
      if (files.includes(source + suffix)) copyFileSync(source + suffix, join(copy, 'registry.sqlite' + suffix))
    }
    const db = new DatabaseSync(join(copy, 'registry.sqlite'), { readOnly: true })
    try {
      const counts = db.prepare(`SELECT rev, (SELECT count(*) FROM receipt) AS receipts,
        (SELECT count(*) FROM commits) AS commits, (SELECT count(*) FROM access_grant) AS grants,
        (SELECT count(*) FROM remote_grant) AS remoteGrants, (SELECT count(*) FROM member) AS members,
        (SELECT count(*) FROM migration WHERE stage='pending') AS pendingMigrations FROM meta`).get()
      if (!counts || fingerprint() !== hash) throw new Error('inconsistent snapshot')
      return { hash, ...counts, files: files.length, installationMarkers: files.filter(path => path.endsWith(sep + '.installation-v1')).length }
    } finally { db.close() }
  } finally { rmSync(copy, { recursive: true, force: true }) }
}

export async function observe({ ctx, session, client, base, dir, mode, move, result, save, lastReply, cross, withoutCookie }) {
  const extra = join(base, 'additional')
  const command = async input => (await ctx.commands.execute({ session }, '/workspace-folders ' + input, [], signal()))?.result
  save('registration')
  if (mode === 'native') result.add = (await command('add "' + extra + '" --read-only'))?.kind
  const cwd = join(dir, 'moved')
  mkdirSync(cwd, { recursive: true })
  move(cwd)
  const payload = { sessionId: session.id }
  const panel = createPanelClient(client)
  const list = () => panel.call('list', payload, signal())
  save('list')
  const view = await list()
  const row = view.roots[0]
  const text = await command('list')
  const label = mode === 'native' ? 'Native' : 'Enhanced'
  const expected = [
    'Workspace root: ' + dir,
    '  1 ' + extra + ' (read-only, available) — ' + label + ' write unavailable; Skills preference: ' +
      (row?.skillsEnabled ? 'on' : 'off') + ', alias-id: ' + (row?.aliasId ?? '-'),
    '1 of 2 additional roots. ' + label + ' write checks the parent path and permissions for each file.',
  ].join('\n')
  result.live = ctx.sessions.get(session.id) === session && session.header.cwd === dir && view.primaryRoot === dir
    && view.effectiveCwd === cwd && cwd !== dir
  result.row = view.count === 1 && view.roots.length === 1 && view.limit === 2 && row?.ordinal === 1 &&
    row.path === extra && row.access === 'read-only' && row.state === 'available' && row.effectiveAccess === 'unavailable'
  result.command = text?.kind === 'success' && text.text === expected
  result.viewHash = digest(JSON.stringify(view))
  result.denials = []
  const registered = snapshot(base)
  result.registered = registered.members === 1 && registered.grants === 1 && registered.receipts === 1 &&
    registered.rev === 1 && registered.commits === 1
  for (const key of ['primaryRoot', 'storePath', 'effectiveCwd', 'sessionId']) {
    save('before-' + key)
    const prior = await list()
    const before = snapshot(base)
    save('deny-' + key)
    const answer = await client.rpc.call(PANEL_CHANNEL, 'list', { ...payload, [key]: key === 'sessionId' ? '' : extra }, signal())
    const reply = lastReply()
    const after = snapshot(base)
    save('after-' + key)
    const subsequent = await list()
    const unchanged = isDeepStrictEqual(registered, before) && isDeepStrictEqual(before, after) &&
      isDeepStrictEqual(view, prior) && isDeepStrictEqual(prior, subsequent)
    result.denials.push({ key, before, after, unchanged, code: answer.error?.code,
      priorView: digest(JSON.stringify(prior)), subsequentView: digest(JSON.stringify(subsequent)),
      valid: frozenListDenial(reply) && !answer.ok && Object.keys(answer.error.details).length === 0 })
  }
  save('anonymous')
  const before = snapshot(base)
  try { await withoutCookie(list) } catch (error) {
    result.anonymous = error.code === 'unavailable' && result.http.at(-1)?.status === 401 &&
      isDeepStrictEqual(before, snapshot(base))
  }
  save('cross-decode')
  const revealed = { revealed: extra }
  result.decoders = parseRootsView(view).ok && !parseRevealedView(view).ok &&
    parseRevealedView(revealed).ok && !parseRootsView(revealed).ok
  const failures = []
  result.cross = []
  for (const endpoint of ['list', 'reveal']) {
    // Client-side fault injection only after the real HTTP reply has arrived.
    cross(endpoint === 'list' ? revealed : view)
    try {
      await panel.call(endpoint, endpoint === 'list' ? payload : { ...payload, id: row.id }, signal())
      result.cross.push({ endpoint, rejected: false })
    } catch (error) {
      failures.push({ endpoint, error })
      const key = errorKeyOf(error.code)
      result.cross.push({ endpoint, rejected: error.code === 'panel/bad-response',
        localized: key === 'error.panel/bad-response' && Object.values(DICTIONARIES).every(locale => !!locale[key]) })
    }
  }
  save('localized-toast')
  const { renderFailures } = await import('./toast.mjs')
  result.rendered = await renderFailures(failures)
  result.passed = result.registered && result.rendered.length === 16 && result.web && (mode !== 'native' || result.add === 'success') && result.live && result.row && result.command &&
    result.denials.every(test => test.unchanged && test.valid) && result.decoders &&
    result.cross.every(test => test.rejected && test.localized) && result.http[0]?.status === 405 && result.http[0].allow === 'GET, HEAD' &&
    result.anonymous && result.http.every(reply => reply.method === 'POST') &&
    result.http.slice(1).every(reply => reply.step === 'anonymous' ? reply.status === 401 : reply.status === 200 && reply.matched) &&
    result.http.at(-2)?.original === 'success' && result.http.at(-1)?.original === 'invalid-ref'
}
