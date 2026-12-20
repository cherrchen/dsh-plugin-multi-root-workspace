/**
 * Shared settings view and desired-state CAS used by every Host surface.
 * Editing Desired never changes the effective mode, Ready or any grant.
 */

import type { Mode, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { parseToolAccess } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { HostSettingsView } from './internal/core.ts'

export type SettingsFieldSpec = Readonly<{
  key: string
  owner: string
  requiresRestart: boolean
  liveReadOnly?: boolean
}>

export const SETTINGS_FIELD_SPECS: readonly SettingsFieldSpec[] = Object.freeze([
  { key: 'mode', owner: 'profile', requiresRestart: true },
  { key: 'toolAccess', owner: 'config', requiresRestart: false },
  { key: 'maxAdditionalRoots', owner: 'config', requiresRestart: false },
  { key: 'protectedHome', owner: 'config', requiresRestart: false },
  { key: 'backgroundRecovery', owner: 'config', requiresRestart: false },
  { key: 'instructionsBudget', owner: 'config', requiresRestart: false },
  { key: 'skillsGlobal', owner: 'config', requiresRestart: false },
  { key: 'remoteEnvironments', owner: 'config', requiresRestart: false },
  { key: 'remoteMode', owner: 'config', requiresRestart: false },
  { key: 'remoteRiskConfirmed', owner: 'config', requiresRestart: false },
  { key: 'worktreeSuggestions', owner: 'config', requiresRestart: false },
  { key: 'autoReview', owner: 'config', requiresRestart: false },
  { key: 'opsCompatibility', owner: 'config', requiresRestart: false },
  { key: 'effectiveMode', owner: 'runtime', requiresRestart: false, liveReadOnly: true },
])

/** Safe defaults for feature switches; experimental capabilities stay off. */
export const SETTINGS_DEFAULTS: Readonly<Record<string, unknown>> = Object.freeze({
  skillsGlobal: true,
  instructionsBudget: 65536,
  worktreeSuggestions: false,
  autoReview: false,
  opsCompatibility: false,
  remoteEnvironments: false,
  remoteMode: 'personal',
  remoteRiskConfirmed: false,
})

export const SETTINGS_FIELD_KEYS = SETTINGS_FIELD_SPECS.map(spec => spec.key)

export type SettingsValues = Readonly<Record<string, unknown>>

export type SettingsState = Readonly<{
  version: U64
  desiredMode: Mode
  values: SettingsValues
  effectiveMode: Mode | null
  unavailable?: string
}>

export type SettingsPatch = Readonly<{
  baseVersion: U64
  values: Readonly<Record<string, unknown>>
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nextVersion(version: U64): U64 {
  let parsed: bigint
  try { parsed = BigInt(version) } catch { parsed = 0n }
  return `${parsed + 1n}` as U64
}

export function createInitialSettings(input: {
  desiredMode?: Mode
  values?: SettingsValues
  effectiveMode?: Mode | null
  version?: U64
  unavailable?: string
} = {}): SettingsState {
  return {
    version: input.version ?? ('1' as U64),
    desiredMode: input.desiredMode ?? 'native',
    values: { ...SETTINGS_DEFAULTS, ...(input.values ?? {}) },
    effectiveMode: input.effectiveMode === undefined ? null : input.effectiveMode,
    ...(input.unavailable === undefined ? {} : { unavailable: input.unavailable }),
  }
}

/** Render the shared settings view; runtime effective values are read-only. */
export function createSettingsView(state: SettingsState): HostSettingsView {
  const fields = SETTINGS_FIELD_SPECS.flatMap(spec => {
    if (spec.liveReadOnly === true) {
      if (state.effectiveMode === null) return []
      return [{
        key: spec.key,
        value: state.effectiveMode,
        editable: false,
        requiresRestart: spec.requiresRestart,
        owner: spec.owner,
      }]
    }
    const value = spec.key === 'mode' ? state.desiredMode : state.values[spec.key]
    return [{
      key: spec.key,
      value,
      editable: true,
      requiresRestart: spec.requiresRestart,
      owner: spec.owner,
    }]
  })
  return {
    kind: 'settings',
    version: state.version,
    desiredMode: state.desiredMode,
    fields,
  }
}

/** Validate one settings view shape; unknown fields fail closed. */
export function parseSettingsView(raw: unknown): Result<HostSettingsView> {
  if (!isRecord(raw)) return fail('invalid-arguments', 'settings view must be an object')
  const allowed = ['kind', 'version', 'desiredMode', 'fields']
  const extra = Object.keys(raw).find(key => !allowed.includes(key))
  if (extra !== undefined) return fail('invalid-arguments', `settings view has unknown field ${extra}`)
  if (raw.kind !== 'settings' || typeof raw.version !== 'string' || (raw.desiredMode !== 'native' && raw.desiredMode !== 'enhanced')) {
    return fail('invalid-arguments', 'settings view shape is invalid')
  }
  if (!Array.isArray(raw.fields)) return fail('invalid-arguments', 'settings fields must be an array')
  for (const field of raw.fields) {
    if (!isRecord(field) || typeof field.key !== 'string' || typeof field.editable !== 'boolean' || typeof field.requiresRestart !== 'boolean') {
      return fail('invalid-arguments', 'settings field shape is invalid')
    }
    if (field.requiresRestart && field.key !== 'mode') return fail('invalid-arguments', 'unexpected restart field')
  }
  return ok(raw as unknown as HostSettingsView)
}

/** Apply one CAS settings patch; conflicting base versions and live keys reject. */
export function applySettingsPatch(state: SettingsState, raw: unknown): Result<{ state: SettingsState; requiresRestart: boolean; view: HostSettingsView }> {
  if (!isRecord(raw)) return fail('invalid-arguments', 'settings patch must be an object')
  const allowed = ['baseVersion', 'values']
  const extra = Object.keys(raw).find(key => !allowed.includes(key))
  if (extra !== undefined) return fail('invalid-arguments', `settings patch has unknown field ${extra}`)
  if (typeof raw.baseVersion !== 'string' || raw.baseVersion.length === 0) return fail('invalid-arguments', 'baseVersion is required')
  if (raw.baseVersion !== state.version) {
    return fail('SETTINGS_CONFLICT', 'the settings version changed; reload before saving', {
      contract: 'TGT-HOST',
      scope: 'host',
    })
  }
  if (!isRecord(raw.values)) return fail('invalid-arguments', 'values must be an object')
  const values = raw.values
  const unknown = Object.keys(values).find(key => !SETTINGS_FIELD_KEYS.includes(key))
  if (unknown !== undefined) return fail('invalid-arguments', `unknown settings field ${unknown}`)
  if (Object.hasOwn(values, 'effectiveMode')) {
    return fail('invalid-arguments', 'effectiveMode is a read-only runtime field', { contract: 'TGT-HOST', scope: 'host' })
  }
  if (values.mode !== undefined && values.mode !== 'native' && values.mode !== 'enhanced') {
    return fail('invalid-arguments', 'mode must be native or enhanced')
  }
  if (values.toolAccess !== undefined) {
    const toolAccess = parseToolAccess(values.toolAccess)
    if (toolAccess.invalid) return fail('invalid-arguments', 'toolAccess must map tool names to read-only')
  }
  if (values.maxAdditionalRoots !== undefined) {
    const limit = values.maxAdditionalRoots
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 64) {
      return fail('invalid-arguments', 'maxAdditionalRoots must be an integer between 1 and 64')
    }
  }
  if (values.backgroundRecovery !== undefined && typeof values.backgroundRecovery !== 'boolean') {
    return fail('invalid-arguments', 'backgroundRecovery must be a boolean')
  }
  for (const key of ['skillsGlobal', 'worktreeSuggestions', 'autoReview', 'opsCompatibility', 'remoteEnvironments', 'remoteRiskConfirmed'] as const) {
    if (values[key] !== undefined && typeof values[key] !== 'boolean') {
      return fail('invalid-arguments', `${key} must be a boolean`)
    }
  }
  if (values.remoteMode !== undefined && values.remoteMode !== 'personal') {
    return fail('invalid-arguments', 'remoteMode currently accepts only personal custody')
  }
  if (values.instructionsBudget !== undefined) {
    const budget = values.instructionsBudget
    if (typeof budget !== 'number' || !Number.isInteger(budget) || budget < 0 || budget > 1048576) {
      return fail('invalid-arguments', 'instructionsBudget must be a non-negative integer up to 1048576')
    }
  }
  const known = { ...state.values }
  for (const [key, value] of Object.entries(values)) {
    if (key === 'mode') continue
    known[key] = value
  }
  const next: SettingsState = {
    ...state,
    version: nextVersion(state.version),
    desiredMode: values.mode === undefined ? state.desiredMode : values.mode as Mode,
    values: known,
    ...(state.unavailable === undefined ? {} : { unavailable: state.unavailable }),
  }
  return ok({
    state: next,
    requiresRestart: next.desiredMode !== state.desiredMode,
    view: createSettingsView(next),
  })
}

export type SettingsFieldEditor = Readonly<{
  object: (value: unknown) => Result<unknown>
  parse: typeof parseToolAccess
}>

/** Shared field parser used by every Host surface to avoid divergent validation. */
export const SETTINGS_FIELD_EDITORS: Readonly<Record<string, (value: unknown) => Result<unknown>>> = {
  mode: value => value === 'native' || value === 'enhanced' ? ok(value) : fail('invalid-arguments', 'mode must be native or enhanced'),
  toolAccess: value => {
    const parsed = parseToolAccess(value)
    return parsed.invalid ? fail('invalid-arguments', 'toolAccess must map tool names to read-only') : ok(parsed.caps)
  },
  maxAdditionalRoots: value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 64
    ? ok(value)
    : fail('invalid-arguments', 'maxAdditionalRoots must be an integer between 1 and 64'),
  protectedHome: value => typeof value === 'string' ? ok(value) : fail('invalid-arguments', 'protectedHome must be a string'),
  backgroundRecovery: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'backgroundRecovery must be a boolean'),
  skillsGlobal: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'skillsGlobal must be a boolean'),
  instructionsBudget: value => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1048576
    ? ok(value) : fail('invalid-arguments', 'instructionsBudget must be a non-negative integer up to 1048576'),
  worktreeSuggestions: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'worktreeSuggestions must be a boolean'),
  autoReview: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'autoReview must be a boolean'),
  opsCompatibility: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'opsCompatibility must be a boolean'),
  remoteEnvironments: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'remoteEnvironments must be a boolean'),
  remoteMode: value => value === 'personal' ? ok(value) : fail('invalid-arguments', 'remoteMode currently accepts only personal custody'),
  remoteRiskConfirmed: value => typeof value === 'boolean' ? ok(value) : fail('invalid-arguments', 'remoteRiskConfirmed must be a boolean'),
}

export function validateSettingsField(key: string, value: unknown): Result<unknown> {
  const editor = SETTINGS_FIELD_EDITORS[key]
  if (editor === undefined) return fail('invalid-arguments', `no editor exists for settings field ${key}`)
  return editor(value)
}
