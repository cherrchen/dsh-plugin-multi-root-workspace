/**
 * Root tool registry plugins, loaded for whichever spelling the lane installs.
 *
 * `0.2.3-alpha.3` renamed `@deepseek-ai/dsh-tool-executor-native` and
 * `-ptc` to `@deepseek-ai/dsh-tool-registry-native` and `-ptc`; older
 * supported releases publish only the executor spelling. A current-baseline
 * lane installs exactly one of the two, so the loader probes rather than
 * comparing release strings, and a missing package is the other spelling's
 * answer rather than a failure.
 *
 * @module tests/support/tool-registry
 */

/**
 * Import the first installed spelling of a registry plugin.
 * @param modern - the `0.2.3-alpha.3` package name.
 * @param legacy - the name older supported releases publish.
 * @returns the plugin namespace this lane installs.
 * @throws when neither spelling resolves in this installation.
 */
async function loadRegistryPlugin(modern: string, legacy: string): Promise<unknown> {
  const failures: string[] = []
  for (const name of [modern, legacy]) {
    try {
      return await import(/* @vite-ignore */ name)
    } catch (error: unknown) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  throw new Error(`neither tool registry plugin is installed\n${failures.join('\n')}`)
}

/**
 * Load the native root tool registry plugin (`0.2.3-alpha.3`) or its retired
 * executor plugin (older releases).
 * @returns the plugin namespace.
 */
export function nativeToolRegistryPlugin(): Promise<unknown> {
  return loadRegistryPlugin('@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-tool-executor-native')
}

/**
 * Load the PTC root tool registry plugin (`0.2.3-alpha.3`) or its retired
 * executor plugin (older releases).
 * @returns the plugin namespace.
 */
export function ptcToolRegistryPlugin(): Promise<unknown> {
  return loadRegistryPlugin('@deepseek-ai/dsh-tool-registry-ptc', '@deepseek-ai/dsh-tool-executor-ptc')
}
