/**
 * Test-only ESM resolve hook that maps the private workspace package specifiers
 * to their TypeScript source entries, so child processes in e2e tests run the
 * source plane without a prior build. Never imported by production code.
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve as pathResolve } from 'node:path'

const ROOT = pathResolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGES = {
  domain: { '.': 'packages/domain/src/index.ts' },
  application: { './ports': 'packages/application/src/ports.ts', './use-cases': 'packages/application/src/use-cases.ts', './views': 'packages/application/src/views.ts' },
  authority: { './owner': 'packages/authority/src/owner.ts', './follower': 'packages/authority/src/follower.ts' },
  adapters: { './sqlite': 'packages/adapters/src/sqlite.ts', './platform': 'packages/adapters/src/platform.ts', './ipc': 'packages/adapters/src/ipc.ts', './dsh': 'packages/adapters/src/dsh.ts', './git': 'packages/adapters/src/git.ts', './ssh': 'packages/adapters/src/ssh.ts' },
  execution: { './native': 'packages/execution/src/native.ts', './enhanced': 'packages/execution/src/enhanced.ts', './runtime': 'packages/execution/src/runtime.ts' },
  features: { './files': 'packages/features/src/files.ts', './context': 'packages/features/src/context.ts', './worktrees': 'packages/features/src/worktrees.ts', './review': 'packages/features/src/review.ts', './ops': 'packages/features/src/ops.ts', './remote': 'packages/features/src/remote.ts' },
  hosts: { './web': 'packages/hosts/src/web.ts', './desktop': 'packages/hosts/src/desktop.ts', './tui': 'packages/hosts/src/tui.ts', './commands': 'packages/hosts/src/commands.ts', './settings': 'packages/hosts/src/settings.ts' },
  distribution: { './bootstrap': 'packages/distribution/src/bootstrap.ts', './launcher': 'packages/distribution/src/launcher.ts', './client': 'packages/distribution/src/client.ts' },
}
const PREFIX = '@dsh-plugin-multi-root-workspace/'

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(PREFIX)) {
    const rest = specifier.slice(PREFIX.length)
    const slash = rest.indexOf('/')
    if (slash !== -1) {
      const pkg = rest.slice(0, slash)
      const subpath = './' + rest.slice(slash + 1)
      const target = PACKAGES[pkg]?.[subpath]
      if (target !== undefined) return { url: pathToFileURL(join(ROOT, target)).href, shortCircuit: true }
    } else {
      const target = PACKAGES[rest]?.['.']
      if (target !== undefined) return { url: pathToFileURL(join(ROOT, target)).href, shortCircuit: true }
    }
  }
  return nextResolve(specifier, context)
}
