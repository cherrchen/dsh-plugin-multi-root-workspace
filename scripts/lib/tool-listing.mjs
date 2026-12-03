/**
 * Read a scope's model-facing tool list across the dispatch generations.
 *
 * From `0.2.2-alpha.2` dispatch lives in a mounted executor whose `schemas()`
 * describes the tool set; from `0.2.3-alpha.3` it lives in a root registry
 * with `getAll()`, and `schemas()` is gone. Both probes are structural so the
 * same script runs on every supported release.
 *
 * @module scripts/lib/tool-listing
 */

/**
 * List one scope's callable tool definitions.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the composed context.
 * @param {unknown} [agent] - the scope to list, or undefined for the unscoped view.
 * @returns {readonly {name: string, description: string, parameters: unknown}[]} model-facing entries.
 * @throws {Error} when the installation exposes neither listing API.
 */
export function listedToolDefinitions(ctx, agent) {
  if (typeof ctx.tools.getAll === 'function') {
    // A registry reports complete definitions; the model-facing projection is
    // the same name/description/parameters subset `schemas()` returned.
    return ctx.tools.getAll(agent).map(definition => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.parameters,
    }))
  }
  if (typeof ctx.tools.schemas === 'function') return ctx.tools.schemas(agent)
  throw new Error('this release exposes neither ctx.tools.getAll() nor ctx.tools.schemas()')
}
