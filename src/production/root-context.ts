/**
 * Normalize the per-application root Context used for shared production state.
 *
 * Cordis plugin rows receive scoped child contexts; caches keyed by the raw row
 * context would create one runtime/OpsFeature/identity per row. The root is
 * resolved through the existing cross-generation helper with a safe fallback
 * when a context has no published root form.
 */

import type { Context } from '@deepseek-ai/cordis'
import { rootContext } from '../compat/cordis-root.ts'

export function productionRootContext(ctx: Context): Context {
  try {
    return rootContext(ctx)
  } catch {
    return ctx
  }
}
