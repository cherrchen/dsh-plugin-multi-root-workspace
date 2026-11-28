import type { ReactNode } from 'react'
import type { Translate } from '../WorkspaceFoldersAction.tsx'
import { WizardCheckbox } from './kit.tsx'

const fileOptions = ['filePreview', 'fileSearch', 'fileDownload'] as const
type FileOption = typeof fileOptions[number]
type FileOptions = Record<FileOption, boolean> & { readonly read: boolean; readonly directoryListing: boolean }

/** Independent opt-ins that require both read and directory listing. */
export function BindingFileOptions({ value, busy, onChange, t }: {
  readonly value: FileOptions
  readonly busy: boolean
  readonly onChange: (option: FileOption, checked: boolean) => void
  readonly t: Translate
}): ReactNode {
  return fileOptions.map(option => (
    <section key={option} className="mrfw-wizSection" aria-label={t(`ssh.binding.${option}`)}>
      <div className="mrfw-wizCheckRow">
        <WizardCheckbox checked={value[option]} disabled={busy || !value.read || !value.directoryListing}
          label={t(`ssh.binding.${option}`)} onChange={checked => onChange(option, checked)} />
      </div>
      <p className="mrfw-note">{t(`ssh.binding.${option}Hint`)}</p>
    </section>
  ))
}
