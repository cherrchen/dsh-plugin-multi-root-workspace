// Run only in a disposable Node child. Use the same visual primitive as vitest.config.ts.
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import React, { createElement } from 'react'
import { DICTIONARIES } from '../../../src/client/locales.ts'

export async function renderFailures(failures) {
  const dom = new JSDOM('<main></main>', { pretendToBeVisual: true })
  const previous = { window: globalThis.window, document: globalThis.document, React: globalThis.React }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, React })
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== '@deepseek-ai/dsh-client-ui-primitives') return next(specifier, context)
      return next(new URL('../../stubs/ui-primitives.tsx', import.meta.url).href, context)
    },
  })
  try {
    const { PanelErrorToast } = await import('../../../src/client/error-toast.tsx')
    const { render, waitFor } = await import('@testing-library/react')
    const observed = []
    for (const { endpoint, error } of failures) {
      for (const [language, dict] of Object.entries(DICTIONARIES)) {
        const expected = dict['error.panel/bad-response']
        const ui = render(createElement(PanelErrorToast, { error, t: key => dict[key] }))
        try {
          await waitFor(() => {
            if (!expected || ui.getByRole('status').textContent !== expected + ' (' + error.message + ')') throw new Error('missing localized error')
          })
          observed.push(endpoint + '/' + language)
        } finally { ui.unmount() }
      }
    }
    return observed
  } finally {
    hooks.deregister()
    dom.window.close()
    Object.assign(globalThis, previous)
  }
}
