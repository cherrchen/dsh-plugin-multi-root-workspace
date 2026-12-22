import { resolve } from 'node:path'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'
import { resolveResourcePolicy } from './scripts/lib/resource-policy.mjs'

// GUI evidence for the remote file tree — real Chromium over the same stub
// alias as vitest.panel-browser.config.ts. Run: pnpm vitest run --config
// vitest.remote-tree-browser.config.ts
const policy = resolveResourcePolicy()

export default defineConfig({
  resolve: {
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives': resolve(import.meta.dirname, 'tests/stubs/ui-primitives.tsx'),
      '@dsh-plugin-multi-root-workspace/distribution/client': resolve(import.meta.dirname, 'packages/distribution/src/client.ts'),
      '@dsh-plugin-multi-root-workspace/features/files': resolve(import.meta.dirname, 'packages/features/src/files.ts'),
    },
  },
  oxc: { jsx: { runtime: 'automatic' } },
  // Keep Vite from reloading the test mid-run when it first discovers these
  // client dependencies; the reload warning is otherwise flaky in CI.
  optimizeDeps: {
    include: [
      '@deepseek-ai/dsh-client-store',
      '@deepseek-ai/dsh-host-open-in-app/shared',
      '@deepseek-ai/dsh-typert-protocol',
      '@deepseek-ai/dsh-util-workspace-path',
      'clsx',
    ],
  },
  test: {
    maxWorkers: policy.browserConcurrency,
    include: ['tests/client-remote-tree.browser.tsx'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
      screenshotFailures: false,
    },
  },
})
