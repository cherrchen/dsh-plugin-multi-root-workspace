/**
 * Shared per-root-Context package ContextFeature.
 *
 * The root instruction row and the production FeatureComposition consume one
 * ContextFeature per application root Context, so live tool activity and OPS
 * evidence state have a single owner. The feature is created over the real
 * root FeatureGate adapter and the platform ContextFsPort; its lifetime
 * follows the root Context.
 */

import type { Context } from '@deepseek-ai/cordis'
import { createNodeContextFsPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import {
  createContextFeature,
  type ContextFeature,
  type ContextFsPort,
} from '@dsh-plugin-multi-root-workspace/features/context'
import { createRootFeatureGate } from './root-gate.ts'
import { productionRootContext } from './root-context.ts'

export interface SharedContextFeature {
  readonly feature: ContextFeature
}

const shared = new WeakMap<Context, SharedContextFeature>()

/**
 * Return the one ContextFeature for this root Context, creating it over the
 * live root FeatureGate on first use.
 */
export function getSharedContextFeature(ctx: Context): SharedContextFeature {
  const root = productionRootContext(ctx)
  const existing = shared.get(root)
  if (existing !== undefined) return existing
  const feature = createContextFeature({
    gate: createRootFeatureGate(root),
    fs: createNodeContextFsPort() as unknown as ContextFsPort,
  })
  const entry: SharedContextFeature = { feature }
  shared.set(root, entry)
  try {
    root.effect(() => () => {
      if (shared.get(root) === entry) shared.delete(root)
      try { feature.dispose() } catch { /* idempotent teardown */ }
    }, 'multi-root shared ContextFeature')
  } catch {
    // A Context already tearing down owns no live feature to leak.
  }
  return entry
}
