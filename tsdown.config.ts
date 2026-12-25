/**
 * Two build faces, one package:
 *
 * - the **host** face (ESM, `platform: 'node'`) with every production package
 *   left external, because the host provides exactly one instance of each
 *   service-definition package and of cordis (see ADR-0002);
 * - the **browser** face (CJS, `platform: 'browser'`) emitted as the module
 *   loader's closure factory — the only artifact shape the Web client accepts.
 *
 * The browser face's externals are exactly the module-table words both
 * supported runtimes seed (`0.1.5-rc.2` seeds one more, `ui-dockkit`, which
 * this plugin deliberately does not use). Everything else is inlined, so the
 * panel owns no runtime identity it would have to share.
 *
 * @module tsdown.config
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type UserConfig } from 'tsdown'
import { buildMetafilePlugin } from './scripts/lib/build-metafile.mjs'

const PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'

interface Manifest {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as Manifest

// Production packages stay external: the host provides exactly one instance of
// each service-definition package and of cordis, so bundling our own copy would
// fork the Service identity (see ADR-0002).
const productionPackages = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
  ...Object.keys(manifest.optionalDependencies ?? {}),
])

/**
 * Module-table specifiers the browser bundle may import at runtime. React and
 * cordis are shared identities the shell seeds; the client packages below are
 * provided by the composed client graph. Anything else — including this
 * package's own modules — is inlined.
 */
const CLIENT_EXTERNALS = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
])

// Bundle the private workspace packages into the root host entries. They are
// not published independently, so the installed artifact must be self-contained.
const workspaceSource = (path: string): string => fileURLToPath(new URL(path, import.meta.url))
const workspaceAliases: Record<string, string> = {
  '@dsh-plugin-multi-root-workspace/domain': workspaceSource('packages/domain/src/index.ts'),
  '@dsh-plugin-multi-root-workspace/application/ports': workspaceSource('packages/application/src/ports.ts'),
  '@dsh-plugin-multi-root-workspace/application/use-cases': workspaceSource('packages/application/src/use-cases.ts'),
  '@dsh-plugin-multi-root-workspace/application/views': workspaceSource('packages/application/src/views.ts'),
  '@dsh-plugin-multi-root-workspace/authority/owner': workspaceSource('packages/authority/src/owner.ts'),
  '@dsh-plugin-multi-root-workspace/authority/follower': workspaceSource('packages/authority/src/follower.ts'),
  '@dsh-plugin-multi-root-workspace/execution/native': workspaceSource('packages/execution/src/native.ts'),
  '@dsh-plugin-multi-root-workspace/execution/enhanced': workspaceSource('packages/execution/src/enhanced.ts'),
  '@dsh-plugin-multi-root-workspace/execution/runtime': workspaceSource('packages/execution/src/runtime.ts'),
  '@dsh-plugin-multi-root-workspace/features/files': workspaceSource('packages/features/src/files.ts'),
  '@dsh-plugin-multi-root-workspace/features/context': workspaceSource('packages/features/src/context.ts'),
  '@dsh-plugin-multi-root-workspace/features/worktrees': workspaceSource('packages/features/src/worktrees.ts'),
  '@dsh-plugin-multi-root-workspace/features/review': workspaceSource('packages/features/src/review.ts'),
  '@dsh-plugin-multi-root-workspace/features/ops': workspaceSource('packages/features/src/ops.ts'),
  '@dsh-plugin-multi-root-workspace/features/remote': workspaceSource('packages/features/src/remote.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/sqlite': workspaceSource('packages/adapters/src/sqlite.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/platform': workspaceSource('packages/adapters/src/platform.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/ipc': workspaceSource('packages/adapters/src/ipc.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/dsh': workspaceSource('packages/adapters/src/dsh.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/git': workspaceSource('packages/adapters/src/git.ts'),
  '@dsh-plugin-multi-root-workspace/adapters/ssh': workspaceSource('packages/adapters/src/ssh.ts'),
  '@dsh-plugin-multi-root-workspace/hosts/web': workspaceSource('packages/hosts/src/web.ts'),
  '@dsh-plugin-multi-root-workspace/hosts/desktop': workspaceSource('packages/hosts/src/desktop.ts'),
  '@dsh-plugin-multi-root-workspace/hosts/tui': workspaceSource('packages/hosts/src/tui.ts'),
  '@dsh-plugin-multi-root-workspace/hosts/commands': workspaceSource('packages/hosts/src/commands.ts'),
  '@dsh-plugin-multi-root-workspace/hosts/settings': workspaceSource('packages/hosts/src/settings.ts'),
  '@dsh-plugin-multi-root-workspace/distribution/bootstrap': workspaceSource('packages/distribution/src/bootstrap.ts'),
  '@dsh-plugin-multi-root-workspace/distribution/launcher': workspaceSource('packages/distribution/src/launcher.ts'),
  '@dsh-plugin-multi-root-workspace/distribution/client': workspaceSource('packages/distribution/src/client.ts'),
}

const workspaceResolver = {
  name: 'workspace-source-resolver',
  resolveId(source: string): string | undefined {
    return workspaceAliases[source]
  },
}

// pnpm's virtual-store directory suffix is not identical on every OS, and the
// bundler emits the module path as a comment above inlined modules. Normalize
// the store segment before chunk hashing so production bytes and chunk names
// stay identical across darwin, linux and win32 runners while the license
// inventory can still recognize the bundled package.
const normalizeInstalledComments = {
  name: 'normalize-installed-comments',
  renderChunk(code: string): string {
    return code.replace(/^([ \t]*\/\/\s*)node_modules\/\.pnpm\/[^/\r\n]+\/node_modules\//gmu, '$1node_modules/')
  },
}

const basePlugins = [workspaceResolver, normalizeInstalledComments]

const hostConfig: UserConfig = {
  name: PACKAGE_NAME,
  alias: workspaceAliases,
  plugins: [...basePlugins, buildMetafilePlugin('host')],
  entry: {
    'auto-review': 'src/auto-review/entry.ts',
    'auto-review-legacy': 'src/auto-review/legacy/fork.ts',
    'auto-review-current': 'src/auto-review/current/fork.ts',
    'index': 'src/index.ts',
    'compat': 'src/compat.ts',
    'fs': 'src/fs.ts',
    'sandbox': 'src/sandbox.ts',
    'scope': 'src/scope.ts',
    'registry': 'src/registry.ts',
    'authority-launcher': 'src/production/launcher.ts',
    'providers': 'src/providers.ts',
    'instructions': 'src/instructions.ts',
    'skills': 'src/skills.ts',
    'worktrees': 'src/worktrees.ts',
    'ops-compatibility': 'src/ops-compatibility.ts',
    'review-context': 'src/review-context.ts',
    'command': 'src/command.ts',
    'lsp': 'src/lsp.ts',
    'workspace-files': 'src/workspace-files.ts',
    'process-fence': 'src/process-fence.ts',
    'windows-runner': 'src/windows-runner.ts',
    'remote-tools': 'src/remote/tools.ts',
    'install-ssh-deps': 'src/remote/install-ssh-deps.ts',
    'wsl-deployment': 'src/remote/initiator/wsl-deployment.ts',
  },
  // Workspace aliases below resolve private package sources; do not let the
  // host typecheck paths redirect the bundler to declaration-only files.
  tsconfig: false,
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  outputOptions: { comments: false },
  deps: {
    neverBundle: (specifier: string) => specifier !== '@deepseek-ai/dsh-ssh/protocol' && (productionPackages.has(packageName(specifier)) || specifier === '@deepseek-ai/dsh-session-projection'),
    alwaysBundle: (specifier: string) => specifier === '@deepseek-ai/dsh-ssh/protocol',
  },
}

const wslBridgeConfig: UserConfig = {
  ...hostConfig,
  name: `${PACKAGE_NAME}/wsl-bridge`,
  entry: { 'wsl-bridge': 'src/remote/initiator/wsl-bridge-entry.ts' },
  plugins: [...basePlugins, buildMetafilePlugin('wsl-bridge')],
  outputOptions: { codeSplitting: false, comments: false },
}

const clientConfig: UserConfig = {
  name: `${PACKAGE_NAME}/client`,
  entry: { client: 'src/client/index.ts' },
  tsconfig: 'tsconfig.client.json',
  alias: workspaceAliases,
  plugins: [...basePlugins, buildMetafilePlugin('client')],
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  // distribution-v1 forbids shipping sourcemaps in production artifacts.
  sourcemap: false,
  clean: false,
  deps: {
    neverBundle: (specifier: string) => CLIENT_EXTERNALS.has(specifier),
    alwaysBundle: (specifier: string) => !CLIENT_EXTERNALS.has(specifier),
  },
  // Browser bundles inline libraries that probe the bundler's environment
  // variables (zustand, immer and friends); the substitutions keep the closure
  // factory from throwing on a bare `process` or `import.meta` reference.
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
  },
  outputOptions: {
    comments: false,
    entryFileNames: 'client.js',
    // The module loader's contract: a factory registered under the exact
    // package name, with a synchronous `require` for the module table.
    // Capture the exact loader id after the alias transform. The plugin
    // manager looks up both configuration and loader rows by installed name.
    banner: `;(() => { const __multiRootClientEntry = { id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => {`,
    footer: 'return module.exports; } }; window.__ModuleLoader__.load(__multiRootClientEntry); })();',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default defineConfig([hostConfig, wslBridgeConfig, clientConfig])

function packageName(specifier: string): string {
  if (!specifier.startsWith('@')) return specifier.split('/')[0] ?? specifier
  return specifier.split('/').slice(0, 2).join('/')
}
