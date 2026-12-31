import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { renderRootsReport } from '../../src/command.ts'
import { de } from '../../src/client/locales/de.ts'
import { es } from '../../src/client/locales/es.ts'
import { fr } from '../../src/client/locales/fr.ts'
import { pt } from '../../src/client/locales/pt.ts'
import { ru } from '../../src/client/locales/ru.ts'
import { evaluateEnglishCommandText, observeOrdinaryCommands, unavailableCommandObserved } from '../../scripts/lib/certification-drivers/cli-command.mjs'
import * as driver from '../../scripts/lib/certification-drivers/cli.mjs'

const roots: string[] = []
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'cli-prose-'))
  roots.push(base)
  const dir = (name: string) => {
    const path = join(base, name)
    mkdirSync(path)
    return realpathSync.native(path)
  }
  const primary = dir('中文 かな 한국어 raíz racine папка')
  const extra = dir('日本語 根 diretório Ordner')
  const home = dir('isolated')
  const empty = renderRootsReport(primary, [], undefined, 2, 'workspace-write')
  const unavailable = renderRootsReport(primary, [], 'not echoed', 2, 'workspace-write')
  const populated = renderRootsReport(primary, [
    { path: extra, access: 'inherit', state: 'available', skillsEnabled: true, aliasId: 'root-1' } as never,
  ], undefined, 2, 'workspace-write')
  const read = (text: string, root = primary) => observeOrdinaryCommands(
    async (line: string) => ({ line, kind: 'success', text }), home, root)
  return { home, primary, extra, empty, unavailable, populated, read }
}

describe('HOST-022 exact English reports', () => {
  it.each([fr, de, es, pt, ru].map(locale => locale['panel.empty']))('rejects panel copy %s', async panel => {
    const { home, primary, extra, empty, unavailable, populated, read } = fixture()
    for (const suffix of ['\n' + panel, ' ' + panel, '\n\n', '\nunexpected line']) {
      const text = empty + suffix
      expect(evaluateEnglishCommandText(text, { primary, expectEmpty: true }).ok).toBe(false)
      const control = await read(text)
      expect(control.reads[0].outcome).toBe('fail')
      expect((await read(unavailable + suffix)).reads[0].outcome).toBe('fail')
      const initial = await observeOrdinaryCommands(async (line: string) => ({ line, kind: 'success', text }), home, primary, extra)
      expect(driver.evaluateHost022(initial, []).checks[0].id).toBe('command-ordinary-empty')
      expect(evaluateEnglishCommandText(populated + suffix, { primary, extra }).ok).toBe(false)
    }
    for (const text of [empty.replace('Add one', panel), empty.replace('Workspace root', panel),
      unavailable.replace('recovery controls', panel), unavailable.replace('Root registry', panel)]) {
      expect((await read(text)).reads[0].outcome).toBe('fail')
    }
    const command = async (line: string) => ({ line, kind: 'success', text: line.endsWith(' list') ? empty : populated + '\n' + panel })
    expect((await observeOrdinaryCommands(command, home, primary, extra)).reads[1].outcome).toBe('fail')
    expect(unavailableCommandObserved({ kind: 'error', text: '/workspace-folders: storage-unavailable: ' + panel }, home)).toBe(false)
  })

  it('checks both actual ordinary outputs and refuses a two-line diagnosis without a resolved primary', async () => {
    const { home, primary, extra, empty, unavailable, populated, read } = fixture()
    expect((await read(empty)).reads[0].outcome).toBe('pass')
    expect((await read(unavailable)).reads[0].unavailableText).toBe(true)
    expect(evaluateEnglishCommandText(populated, { primary, extra }).ok).toBe(true)
    for (const text of [unavailable, unavailable.replace('Workspace root', 'Other').replace(primary, '/other'), unavailable.replace(primary, '/other')]) {
      expect((await read(text, join(home, 'missing'))).reads[0].outcome).toBe('fail')
      expect(unavailableCommandObserved({ kind: 'success', text }, home)).toBe(false)
    }
    expect((await read(unavailable.replace(primary, extra))).reads[0].outcome).toBe('fail')
  })

  it('rejects path-free placeholders and accepts only a complete status diagnostic', async () => {
    const { primary, extra, home, empty, unavailable } = fixture()
    const status = 'installation-status: managed-connected (native); the supervised Host manages this installation — run /workspace-folders list for the effective root state.'
    for (const suffix of ['', '\n' + es['panel.empty']]) {
      const observed = await observeOrdinaryCommands(async (line: string) => ({
        line, kind: 'success', text: line.endsWith(' list') ? empty : line.includes(' add ') ? 'Added' : status + suffix,
      }), home, primary, extra)
      expect(observed.reads[1].outcome).toBe('fail')
      expect(observed.status).toBe(suffix ? undefined : 'managed-connected (native)')
    }
    for (const text of [unavailable.split('\n')[1], unavailable.replace(primary, extra),
      unavailable.replace(/^.+\n/u, 'Workspace root: ' + primary + '\n')]) {
      expect(unavailableCommandObserved({ kind: 'success', text }, home, primary)).toBe(false)
    }
  })

  it.each(['ordinary', 'Native', 'Enhanced'])('validates every %s add, list and denial reread', async mode => {
    const { home, primary, extra, empty, populated } = fixture()
    const header = 'Workspace root: ' + primary + '\n'
    const summary = ' of 3 additional roots. ' + mode + ' write checks the parent path and permissions for each file.'
    const first = mode === 'ordinary' ? empty : header + 'No additional roots. Use /workspace-folders add <absolute path>.\n0' + summary
    const report = mode === 'ordinary' ? populated : header + '  1 ' + extra + ' (inherit, available) — ' + mode +
      ' write unavailable; Skills preference: on, alias-id: root-1\n1' + summary
    for (const bad of [-1, 1, 2, 4, 6, 8]) {
      let index = 0
      const observed = await observeOrdinaryCommands(async (line: string) => {
        const current = index++
        if (line.endsWith(' list') || line.includes(' add ')) {
          const text = current === 0 ? first : current === bad ? report.replace('inherit', 'inherit ' + fr['panel.empty']) : report
          return { line, kind: 'success', text }
        }
        return { line, kind: 'error', text: '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help' }
      }, home, primary, extra)
      if (bad === -1) expect(observed.reads.map((r: { outcome: string }) => r.outcome)).toEqual(Array(9).fill('pass'))
      else expect(observed.reads[bad].outcome).toBe('fail')
      expect(JSON.stringify(observed).includes(primary)).toBe(false)
    }
  })
})

describe('CLI preparation evidence', () => {
  const marker = 'synthetic-private-diagnostic'
  const stderr = '/fixture/' + marker
  const run = (stdout: string, code = 0) => ({
    stdout, stderr, code, stdoutTail: stdout + marker, stderrTail: stderr,
    stdoutBytes: Buffer.byteLength(stdout), stderrBytes: Buffer.byteLength(stderr),
    stdoutSha256: createHash('sha256').update(stdout).digest('hex'), stderrSha256: createHash('sha256').update(stderr).digest('hex'),
  })

  it.each(['@dsh-electron/dsh-plugin-multi-root-workspace', 'dsh-plugin-multi-root-workspace'])('keeps the %s config verdict and no tails', name => {
    const yaml = JSON.stringify([
      { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox', config: { cwd: stderr } },
      { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' },
      { id: 'multi-root-compat', name: name + '/compat' },
      { id: 'multi-root-client', name },
      { id: 'multi-root-auto-review', name: name + '/auto-review', disabled: true, required: true },
    ])
    for (const [dump, actual, result] of [
      [run(yaml), 'cold Native composition', 'pass'],
      [run(yaml, 7), 'exit 7', 'fail'],
      [run(yaml.replace('multi-root-client', 'multi-root-other')), 'invalid: multi-root-client', 'fail'],
      [run(JSON.stringify([marker])), 'invalid: loader rows', 'fail'],
      [{ ...run(yaml), interruption: 'timeout' }, 'timeout', 'not-run'],
    ] as const) {
      const record = driver.cliConfigEvent(dump, name)
      expect(record).toMatchObject({ kind: 'config', actual, result })
      expect(JSON.stringify(record).includes(marker)).toBe(false)
      expect(JSON.parse(record.output)).toEqual({
        stdoutBytes: dump.stdoutBytes, stderrBytes: dump.stderrBytes,
        stdoutSha256: dump.stdoutSha256, stderrSha256: dump.stderrSha256,
      })
    }
  })

  it('preserves version, mismatch, invalid output, nonzero and interruption diagnoses without raw output', () => {
    const expected = '0.2.2-rc.5'
    for (const [probe, actual] of [
      [run(expected + '\n'), expected],
      [run('0.2.3-alpha.4'), 'version mismatch'],
      [run('1.2.3+' + marker), 'version mismatch'],
      [run(stderr), 'invalid version response'],
      [run(stderr, 7), 'exit 7'],
      [{ ...run(stderr), timedOut: true }, 'timeout'],
      [{ ...run(stderr), overflow: true }, 'output limit exceeded'],
      [{ ...run(stderr), signal: 'SIGTERM' }, 'version read interrupted'],
    ] as const) {
      const record = driver.cliRuntimeEvent(probe, expected)
      expect(record).toMatchObject({ kind: 'runtime', actual, result: actual === expected ? 'pass' : 'fail' })
      expect(JSON.stringify(record).includes(marker)).toBe(false)
      expect(JSON.parse(record.output).stdoutBytes).toBe(probe.stdoutBytes)
    }
  })
})

describe('HOST-022 report continuity', () => {
  function journey(mode: string) {
    const { primary, extra, home } = fixture()
    const ordinary = mode === 'ordinary'
    const render = (count: number, limit: number, alias = 'a'.repeat(48)) => {
      const rows = Array.from({ length: count }, (_, index) => ({
        path: index ? extra + '-' + index : extra, access: 'read-only', state: 'available',
        skillsEnabled: true, aliasId: index ? 'other-' + index : alias,
      }))
      if (ordinary) return renderRootsReport(primary, rows as never, undefined, limit, 'workspace-write')
      return [
        'Workspace root: ' + primary,
        ...(count ? rows.map((row, index) => '  ' + (index + 1) + ' ' + row.path + ' (read-only, available) — ' +
          mode + ' write unavailable; Skills preference: on, alias-id: ' + row.aliasId)
          : ['No additional roots. Use /workspace-folders add <absolute path>.']),
        count + ' of ' + limit + ' additional roots. ' + mode + ' write checks the parent path and permissions for each file.',
      ].join('\n')
    }
    const probe = (initial: string, add: string, list = add, reread = list) => {
      let lists = 0
      return observeOrdinaryCommands(async (line: string) => {
        if (line.endsWith(' list')) return { line, kind: 'success', text: [initial, list][lists++] ?? reread }
        if (line.includes(' add ')) return { line, kind: 'success', text: add }
        return { line, kind: 'error', text: '/workspace-folders: invalid-ref: unknown subcommand; try /workspace-folders help' }
      }, home, primary, extra)
    }
    const valid = (text: string) => evaluateEnglishCommandText(text, { primary, home }).ok
    return { render, probe, valid }
  }

  it.each(['Native', 'Enhanced'])('binds %s mode and configured limit across the empty and add reports', async mode => {
    const { render, probe } = journey(mode)
    const next = mode === 'Native' ? 'Enhanced' : 'Native'
    const first = render(0, 1)
    for (const add of [render(1, 1).replaceAll(mode, next), render(1, 64)]) {
      const result = await probe(first, add)
      expect(result.reads.map((r: { outcome: string }) => r.outcome)).toEqual(['pass', 'fail'])
      expect(driver.evaluateHost022(result, []).checks[0].id).toBe('command-ordinary-add')
    }
    for (const limit of [0, 65, 999]) {
      expect((await probe(render(0, limit), render(1, limit))).reads[0].outcome).toBe('fail')
    }
  })

  describe.each(['ordinary', 'Native', 'Enhanced'])('%s', mode => {
    it('validates limit, alias and mode boundaries on all nine reads', async () => {
      const { render, probe, valid } = journey(mode)
      for (const limit of [1, 64]) {
        const result = await probe(render(0, limit), render(1, limit, 'a'.repeat(limit === 1 ? 1 : 48)))
        expect(result.reads.map((r: { outcome: string }) => r.outcome)).toEqual(Array(9).fill('pass'))
      }
      for (const bad of [render(1, 0), render(1, 65), render(1, 999), render(1, 1, 'a'.repeat(49)),
        render(1, 1, 'a--b'), render(1, 1, 'A')]) {
        expect(valid(bad)).toBe(false)
        expect((await probe(render(0, 1), bad)).reads[1].outcome).toBe('fail')
      }
    })

    it('preserves the first list failure when the added row changes before stable rereads', async () => {
      const { render, probe } = journey(mode)
      const add = render(1, 2)
      for (const list of [add.replace(': on', ': off'), render(1, 2, 'other'), render(1, 1),
        add.replace('read-only', 'read-write').replace('0 of 1.', '1 of 1.')]) {
        const result = await probe(render(0, 2), add, list)
        expect(result.reads).toHaveLength(9)
        expect(result.reads[2].outcome).toBe('fail')
        expect(driver.evaluateHost022(result, []).checks).toContainEqual(expect.objectContaining({
          id: 'command-ordinary-populated', result: 'fail',
        }))
      }
    })

    it('recognizes complete over-limit inventories without allowing them to attest one new root', async () => {
      const { render, probe, valid } = journey(mode)
      for (const limit of [1, 64]) {
        const stored = render(limit + 1, limit)
        expect(valid(stored)).toBe(true)
        expect(valid(stored.replace('  2 ', '  3 '))).toBe(false)
        expect(valid(stored.replace('other-1', 'a'.repeat(49)))).toBe(false)
        expect(valid(stored.replace('other-1', 'a'.repeat(48)))).toBe(false)
        expect(valid(stored.split('\n').slice(0, -1).join('\n'))).toBe(false)
        if (mode === 'ordinary') expect(valid(stored.replace(/Warning: [^\n]+\n/u, ''))).toBe(false)
        else expect(valid(stored + '\nWarning: the store exceeds the configured limit of ' + limit)).toBe(false)
        expect((await probe(render(0, limit), stored)).reads[1].outcome).toBe('fail')
        expect((await probe(render(0, limit), render(1, limit), stored)).reads[2].outcome).toBe('fail')
      }
    })
  })
})
