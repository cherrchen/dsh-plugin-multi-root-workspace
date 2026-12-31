import type { Context } from '@deepseek-ai/cordis'
import type { OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { LspRouter } from '@dsh-plugin-multi-root-workspace/features/context'
import { createRequire } from 'node:module'
import { writeSync } from 'node:fs'

/** No language process. Check the actual supervised port and, separately,
 * mount a recording provider to check the optional compatibility adapter. */
export async function checkInstalledLsp(ctx: Context, router: LspRouter, origin: OriginRef, workspaceRoot: string, filePath: string) {
  const request = { workspaceRoot, filePath, operation: 'hover' as const, position: { line: 0, character: 0 } }
  const mounted = Boolean(ctx.get('lsp'))
  const query = await router.query({ ...request, origin })
  if (query.ok || query.error.code !== 'lsp-provider-absent') throw new Error('context-route')
  if (mounted || !router.bindings({ origin }).some(row => row.absolutePath === filePath)) throw new Error('context-route')
  const previous = router.bindings({ origin: { ...origin, epoch: 'another-epoch' as never } })
  let adapter = 'native-no-brand'
  let calls = 0
  if (ctx.get('multiRootProviders')) {
    let available = true
    try { createRequire(import.meta.url).resolve('@deepseek-ai/dsh-lsp') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error
      available = false
    }
    adapter = 'optional-missing'
    if (available) {
      const { Lsp, LspProviderId } = await import('@deepseek-ai/dsh-lsp')
      const service = await ctx.plugin(Lsp)
      try {
        const unregister = ctx.lsp.registerProvider({ id: LspProviderId('recording-only'),
          extensionToLanguage: { '.md': 'markdown' }, query: async () => { calls++; return { kind: 'hover', hover: null } } })
        const routing = await ctx.plugin(await import('../../src/lsp.ts'))
        try {
          if (!Object.hasOwn(ctx.lsp, 'query')) throw new Error('context-route')
          const invoke = async (input: typeof request) => ctx.lsp.query(input).then(() => 'served', error => {
            const code = (error as { code?: string }).code
            return ['lsp-workspace-unproven', 'admission-required', 'authority-unavailable'].includes(code ?? '') ? code! : 'other-denial'
          })
          const root = await invoke({ ...request, filePath: workspaceRoot + '/same.md' })
          const additional = await invoke(request)
          adapter = root === additional ? root : root + '/' + additional
        } finally { await routing.dispose(); unregister() }
        if (Object.hasOwn(ctx.lsp, 'query')) throw new Error('context-route')
      } finally { await service.dispose() }
    }
  }
  writeSync(2, 'managed-lsp ' + JSON.stringify({ mounted, query: query.error.code, adapter, calls, otherEpoch: previous.length }) + '\n')
  if (calls || previous.length || !['admission-required', 'optional-missing', 'native-no-brand'].includes(adapter)) throw new Error('context-route')
}
