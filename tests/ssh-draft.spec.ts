/**
 * The merged workspace-file switch's serialization rules (ADR-0055): one draft
 * flag writes the four stable-path deployment assertions together, and only
 * while `read` holds, so a draft that lost the prerequisite can never silently
 * keep or re-gain them.
 */
import { describe, expect, it } from 'vitest'
import { bindingDraftOf, blankBinding, workspaceFilesEnabled, type BindingDraft } from '../src/client/ssh-draft.ts'

const draft = (patch: Partial<BindingDraft> = {}): BindingDraft => ({
  ...blankBinding('env-prod'),
  path: '/srv/app',
  ...patch,
})

/** The four assertions the merged switch materializes. */
const assertions = {
  directoryListing: 'stable-path',
  filePreview: 'stable-path',
  fileSearch: 'stable-path',
  fileDownload: 'stable-path',
} as const

describe('bindingDraftOf merged workspace-file serialization', () => {
  it('defaults off: a blank binding serializes none of the four assertions', () => {
    expect(blankBinding('env-prod').workspaceFiles).toBe(false)
    const wire = bindingDraftOf(draft())
    expect(wire).toEqual({ environmentId: 'env-prod', path: '/srv/app', actions: ['read'] })
    for (const key of Object.keys(assertions)) expect(key in wire).toBe(false)
  })

  it('writes the four assertions together while read holds', () => {
    const wire = bindingDraftOf(draft({ workspaceFiles: true }))
    expect(wire).toMatchObject(assertions)
  })

  it('drops all four when read is off', () => {
    const wire = bindingDraftOf(draft({ read: false, write: true, workspaceFiles: true }))
    expect(wire.actions).toEqual(['write'])
    for (const key of Object.keys(assertions)) expect(key in wire).toBe(false)
  })

  it('preserves the switch through unrelated field edits', () => {
    const wire = bindingDraftOf(draft({ workspaceFiles: true, imports: new Set(['payments']) }))
    expect(wire).toMatchObject(assertions)
    expect(wire.transfers).toEqual([{ direction: 'import', peer: { environmentId: 'local', rootId: 'payments' } }])
  })
})

describe('workspaceFilesEnabled', () => {
  it('reads on only when browsing and its read prerequisite both hold', () => {
    expect(workspaceFilesEnabled({ actions: ['read'], directoryListing: 'stable-path' })).toBe(true)
    expect(workspaceFilesEnabled({ actions: ['read', 'write'], directoryListing: 'stable-path' })).toBe(true)
    expect(workspaceFilesEnabled({ actions: ['write'], directoryListing: 'stable-path' })).toBe(false)
    expect(workspaceFilesEnabled({ actions: ['read'] })).toBe(false)
  })
})
