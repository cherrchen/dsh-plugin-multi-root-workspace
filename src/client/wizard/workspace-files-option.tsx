/**
 * The binding's merged workspace-file feature switch: one control for the four
 * stable-path deployment assertions (browsing, preview, search, download).
 * They are written together because the product exposes them as one feature;
 * the Host-side manifest keeps the four independent fields.
 */
import type { ReactNode } from 'react'
import type { Translate } from '../WorkspaceFoldersAction.tsx'
import { WizardCheckbox } from './kit.tsx'

/** The prerequisite and switch state the control reads. */
interface WorkspaceFilesOptionValue {
  readonly read: boolean
  readonly workspaceFiles: boolean
}

/** One checkbox and one hint replacing the four former per-feature switches. */
export function WorkspaceFilesOption({ value, busy, onChange, t }: {
  readonly value: WorkspaceFilesOptionValue
  readonly busy: boolean
  readonly onChange: (checked: boolean) => void
  readonly t: Translate
}): ReactNode {
  return (
    <section className="mrfw-wizSection" aria-label={t('ssh.binding.workspaceFiles')}>
      <div className="mrfw-wizCheckRow">
        <WizardCheckbox checked={value.workspaceFiles} disabled={busy || !value.read}
          label={t('ssh.binding.workspaceFiles')} onChange={onChange} />
      </div>
      <p className="mrfw-note">{t('ssh.binding.workspaceFilesHint')}</p>
    </section>
  )
}
