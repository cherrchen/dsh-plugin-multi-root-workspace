/**
 * Structural adapter for the upstream `directory.browser` Component Factory.
 *
 * The Factory is registered by DSH's adaptive directory-picker plugin from
 * 0.2.3-alpha.4 onward and routes to the selected native (including the Desktop
 * preload bridge) or in-app browse surface. Rendering it here keeps the plugin
 * from reading the Desktop bridge or the backend advertisement itself. Older
 * supported releases have no such Factory; the slot renderer then produces the
 * fallback supplied at the call site.
 *
 * The type is declared locally because the package that owns the upstream
 * Factory does not exist in every supported release and an out-of-tree client
 * bundle must not import it.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/client/directory-browser
 */

import type { ReactNode } from 'react'

/** Owner conversation shared by the upstream directory picking surfaces. */
export interface DirectoryFlowOwnerProps {
  /** Whether one picking interaction is currently requested. */
  readonly open: boolean
  /** Whether the owner is adopting a picked path (disables the picker's commit affordances). */
  readonly busy: boolean
  /** Receives the absolute host path chosen by the operator. */
  readonly onPicked: (path: string) => void
  /** Called when the operator dismisses the picker without choosing a directory. */
  readonly onCancel: () => void
  /** Called when the interaction itself fails before a path is chosen. */
  readonly onError: (message: string) => void
}

/**
 * Render one occurrence of an upstream Component Factory.
 *
 * Only the scoped slot renderer supplies this function; components rendered
 * outside a slot do not have it.
 */
export type DirectoryFlowRenderer = (
  name: string,
  props: DirectoryFlowOwnerProps,
  options: { readonly fallback: ReactNode },
) => ReactNode

/**
 * Keep a real slot renderer only when the composition supplied one.
 * @param value - the slot-owned `renderFactorySlot` prop, opaque at this boundary.
 * @returns the renderer, or `undefined` when this composition exposes none.
 */
export function directoryFlowRenderer(value: unknown): DirectoryFlowRenderer | undefined {
  return typeof value === 'function' ? value as DirectoryFlowRenderer : undefined
}
