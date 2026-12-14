/** The compat boundary for the `0.3.0` SessionData provider generation. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadHostSessionDataGeneration, sameReleaseSessionDataInstallation, sessionDataGeneration } from '../src/compat/session-data.ts'

describe('SessionData provider compatibility', () => {
  it('reports the generation the installed Host publishes', async () => {
    const installation = sameReleaseSessionDataInstallation()
    const generation = await loadHostSessionDataGeneration()
    if (installation === undefined) {
      // A pre-split Host publishes no provider; the registry there takes none.
      expect(generation).toEqual({ kind: 'legacy' })
      return
    }
    expect(generation.kind).toBe('provider')
    if (generation.kind !== 'provider') return
    expect(typeof generation.service).toBe('function')
    const prototype = (generation.service as { prototype: Record<string, unknown> }).prototype
    expect(typeof prototype['open']).toBe('function')
  })

  it('treats a module that cannot import as the legacy generation', async () => {
    const missing = join(tmpdir(), `mr-session-data-missing-${process.pid}.mjs`)
    expect(await sessionDataGeneration({ entry: missing, declaredByHost: false })).toEqual({ kind: 'legacy' })
  })

  it('rejects a same-release module that does not publish the provider class', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mr-session-data-'))
    try {
      const entry = join(directory, 'invalid.mjs')
      writeFileSync(entry, 'export class PersistedSessionDataService {}\n')
      expect((await sessionDataGeneration({ entry, declaredByHost: true })).kind).toBe('inconsistent')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
