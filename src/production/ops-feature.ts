/**
 * Shared per-Context package OPS compatibility feature.
 *
 * The root MultiRootOpsCompatibility service (the DSH Settings-facing row)
 * and the package FeatureComposition consume the same OpsFeature state
 * machine, so there is one token/generation/enabled source per root Context.
 * The feature is created over the real root FeatureGate adapter; its lifetime
 * follows the Context and the root service may close it on teardown.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  createOpsCompatibilityFeature,
  type OpsFeature,
} from '@dsh-plugin-multi-root-workspace/features/ops'
import type {} from '../compat.ts'
import { createRootFeatureGate } from './root-gate.ts'
import { productionRootContext } from './root-context.ts'

export interface SharedOpsFeature {
  readonly feature: OpsFeature
  readonly release: string | undefined
}

const shared = new WeakMap<Context, SharedOpsFeature>()

function releaseOf(ctx: Context): string | undefined {
  const release = ctx.get('multiRootCompat')?.release
  return typeof release === 'string' ? release : undefined
}

/**
 * Return the one OpsFeature for this root Context, creating it over the live
 * root FeatureGate on first use. Initial state is inert; the root service's
 * Settings sync and the package composition's own settings update drive it.
 */
export function getSharedOpsFeature(ctx: Context): SharedOpsFeature {
  const root = productionRootContext(ctx)
  const existing = shared.get(root)
  if (existing !== undefined) return existing
  const release = releaseOf(root)
  const feature = createOpsCompatibilityFeature({
    gate: createRootFeatureGate(root),
    ...(release === undefined ? {} : { release }),
    settingsAvailable: false,
    enabled: false,
  })
  const entry: SharedOpsFeature = { feature, release }
  shared.set(root, entry)
  try {
    root.effect(() => () => {
      if (shared.get(root) === entry) shared.delete(root)
      try { feature.close() } catch { /* idempotent teardown */ }
      try { feature.dispose() } catch { /* idempotent teardown */ }
    }, 'multi-root shared OPS feature')
  } catch {
    // A Context already tearing down still owns no live feature to leak.
  }
  return entry
}

/**
 * Close the shared OpsFeature only when no root OPS service owns its lifetime
 * (used by an explicit runtime disposal in a still-live Context).
 */
export function releaseSharedOpsFeatureIfOrphaned(ctx: Context): void {
  const root = productionRootContext(ctx)
  if (root.get('multiRootOpsCompatibility') !== undefined) return
  const entry = shared.get(root)
  if (entry === undefined) return
  shared.delete(root)
  try { entry.feature.close() } catch { /* idempotent teardown */ }
  try { entry.feature.dispose() } catch { /* idempotent teardown */ }
}
