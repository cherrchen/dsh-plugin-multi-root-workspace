/** Catalog floor checks only. No ticket, certified Host or approved deployment. */
import { describe, expect, it } from 'vitest'
import type { CapabilityId, CapabilityNeed, Condition } from '@dsh-plugin-multi-root-workspace/domain'
import { checkedOperationNeeds } from '../../packages/distribution/src/internal/operation-needs.ts'

const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
const needs: readonly CapabilityNeed[] = catalog.defaultRequirements()
const defined = new Set<CapabilityId>(catalog.ACTIVE_CAPABILITIES)
const cap = (name: string) => name as CapabilityId
const row = (operation: string) => needs.find(need => need.operation === operation)!
const write = row('write')
const exact = ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive']
const invalid = 'capability-evidence-invalid'

function parse(need: CapabilityNeed) {
  return checkedOperationNeeds(need.operation === 'write' ? [need] : [write, need], defined)
}

describe('installed operation requirements', () => {
  it('keeps the full frozen table and permits a write-only subset without requiring other operations', () => {
    expect(needs).toHaveLength(49)
    expect(checkedOperationNeeds(needs, defined)).toEqual(needs)
    expect(checkedOperationNeeds([write], defined)).toEqual([write])
    expect(() => checkedOperationNeeds([], defined)).toThrow(invalid)
    expect(() => checkedOperationNeeds([row('edit')], defined)).toThrow(invalid)
    expect(() => checkedOperationNeeds([write, write], defined)).toThrow(invalid)
  })

  it.each(needs.map(need => need.operation))('checks contract, denial scope and every dependency of %s', operation => {
    const need = row(operation)
    expect(parse(need).at(-1)).toEqual(need)
    expect(() => parse({ ...need, contract: 'TGT-OTHER' })).toThrow(invalid)
    expect(() => parse({ ...need, denialScope: need.denialScope === 'root' ? 'host' : 'root' })).toThrow(invalid)
    for (const id of need.all) {
      expect(() => parse({ ...need, all: need.all.filter(item => item !== id) })).toThrow(invalid)
    }
    for (const entry of need.extra) {
      const others = need.extra.filter(item => item !== entry)
      expect(() => parse({ ...need, extra: others })).toThrow(invalid)
      const when: Condition = { all: [entry.when] }
      expect(() => parse({ ...need, extra: [...others, { ...entry, when }] })).toThrow(invalid)
      for (const id of entry.require) {
        const weakened = { ...entry, require: entry.require.filter(item => item !== id) }
        expect(() => parse({ ...need, extra: [...others, weakened] })).toThrow(invalid)
      }
    }
    const strengthened = { ...need, all: [...need.all, cap('identity.origin')] }
    if (exact.includes(operation)) expect(() => parse(strengthened)).toThrow(invalid)
    else expect(parse(strengthened).at(-1)).toEqual(strengthened)
  })

  it('combines capabilities only across the same canonical condition and keeps stronger constraints', () => {
    const need = row('run_code')
    const extra = need.extra.flatMap(entry => entry.require.map(id => ({
      when: Object.fromEntries(Object.entries(entry.when).reverse()) as Condition,
      require: [id],
    })))
    extra.push({ when: { any: [{ fact: 'peer.current', equals: true }] }, require: [cap('identity.root')] })
    const candidate = { ...need, extra, all: [...need.all, cap('home.protect')] }
    expect(parse(candidate).at(-1)).toEqual(candidate)
    const crossed = extra.map(entry => entry.require.includes(cap('grant.scoped'))
      ? { ...entry, when: { fact: 'run.covered', equals: true } as const } : entry)
    expect(() => parse({ ...candidate, extra: crossed })).toThrow(invalid)
  })

  it('rejects obsolete PTY startup and PTC reuse while leaving terminal input free of coverage facts', () => {
    const open = row('terminal_open')
    const reuse = row('ptc.resubmit')
    expect(() => parse({ ...open, all: open.all.filter(id => id !== 'pty.snapshot') })).toThrow(invalid)
    expect(() => parse({ ...reuse, extra: reuse.extra.filter(entry =>
      !('fact' in entry.when) || entry.when.fact !== 'run.covered') })).toThrow(invalid)
    const send = row('terminal_send')
    expect(parse(send).at(-1)).toEqual(send)
    expect(send.all).toEqual(['pty.snapshot', 'pty.owner'])
    expect(send.extra.map(entry => entry.when)).toEqual([{ fact: 'dispatch.known', equals: false }])
  })

  it('does not register an unknown operation and still rejects duplicate or malformed rows', () => {
    const unknown = { ...row('files'), operation: 'unregistered' }
    expect(checkedOperationNeeds([unknown, write], defined)).toEqual([write])
    expect(() => checkedOperationNeeds([write, unknown, unknown], defined)).toThrow(invalid)
    expect(() => parse({ ...unknown, all: [cap('not.declared')] })).toThrow(invalid)
    expect(() => parse({ ...row('files'), extra: [{ when: { any: [] }, require: [cap('host.confirm')] }] })).toThrow(invalid)
    expect(() => parse({ ...row('files'), extra: [{ when: { fact: 'peer.current', equals: true }, require: [] }] })).toThrow(invalid)
  })

  it.each(['all', 'extra.require'] as const)('rejects repeated capability IDs within one %s array', field => {
    const files = row('files')
    const repeated = [...files.all, ...files.all]
    const changed = field === 'all' ? { ...files, all: repeated }
      : { ...files, extra: [{ when: { fact: 'peer.current', equals: true } as const, require: repeated }] }
    expect(() => parse(changed)).toThrow(invalid)
  })

  it.each(['all', 'extra.require'] as const)('rejects malformed capability IDs in %s even when defined', field => {
    for (const value of ['', ' ', 'bare', 'bad.Id', 'a..b', 'a.1', 'a-b.c', 1, null]) {
      const id = value as CapabilityId
      const files = row('files')
      const changed = field === 'all' ? { ...files, all: [...files.all, id] }
        : { ...files, extra: [{ when: { fact: 'peer.current', equals: true } as const, require: [id] }] }
      expect(() => checkedOperationNeeds([write, changed], new Set([...defined, id]))).toThrow(invalid)
    }
  })

  it('rejects all retired capability IDs in both dependency arrays', () => {
    const files = row('files')
    for (const id of catalog.RETIRED_CAPABILITIES as readonly CapabilityId[]) {
      const definitions = new Set([...defined, id])
      expect(() => checkedOperationNeeds([write, { ...files, all: [...files.all, id] }], definitions)).toThrow(invalid)
      const extra = [{ when: { fact: 'peer.current', equals: true } as const, require: [id] }]
      expect(() => checkedOperationNeeds([write, { ...files, extra }], definitions)).toThrow(invalid)
    }
  })

  it('rejects blank operation and contract fields before filtering unknown rows', () => {
    const files = row('files')
    expect(() => parse({ ...files, operation: ' ' })).toThrow(invalid)
    expect(() => parse({ ...files, operation: 'unregistered', contract: ' ' })).toThrow(invalid)
  })

  it('keeps the checked table and nested authorization conditions immutable', () => {
    const checked = parse(row('terminal_open'))
    const terminal = checked.at(-1)!
    expect(Object.isFrozen(checked)).toBe(true)
    expect(Object.isFrozen(terminal)).toBe(true)
    expect(Object.isFrozen(terminal.all)).toBe(true)
    expect(Object.isFrozen(terminal.extra)).toBe(true)
    expect(Object.isFrozen(terminal.extra[0])).toBe(true)
    expect(Object.isFrozen(terminal.extra[0]!.when)).toBe(true)
    expect(Object.isFrozen(terminal.extra[0]!.require)).toBe(true)
  })
})
