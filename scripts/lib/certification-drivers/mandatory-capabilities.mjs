/**
 * Mandatory capability attestations emitted by real Host drivers.
 *
 * The frozen acceptance cases declare only a small subset of the six
 * mandatory capabilities, and the shared-logic cases that declare the rest
 * have no target/driver. Every sealed Host record therefore carries explicit
 * checks proving each mandatory capability from its own live Host, session,
 * authority/registry and private store observations. `capability-inputs`
 * reads `check.capabilities` only from passing sealed checks; the evidence
 * report still binds the exact artifact, environment and sealed record.
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { MANDATORY_CAPABILITIES } from '../capability-catalog.mjs'

const ASSERTIONS = Object.freeze({
  'identity.origin': 'the live Host binds the requested session/workspace to the primary root origin',
  'composition.guard': 'the installed packed plugin is composed with a live Host surface and a zero-side-effect deny entry',
  'authority.live': 'the Host answers live authority/registry operations for the current isolated profile',
  'store.private': 'the Host keeps its registry/store state under the isolated scratch profile with private ownership',
  'admission.ordered': 'real Host mutations complete through the registry admission path with unchanged side-effect checks',
  'dispatch.bound': 'forged or unknown session/request dispatch is rejected with a fixed denial code and zero side effects',
})

/**
 * Build one sealed check per mandatory capability.
 * @param {Readonly<Record<string, boolean>>} facts - true only when this exact
 *   real Host run observed the corresponding property.
 * @param {Readonly<Record<string, unknown>>} [details] - bounded observation
 *   details per capability for the record archive.
 * @returns {readonly object[]} certification checks tagged with capabilities.
 */
export function mandatoryCapabilityChecks(facts, details = {}) {
  return MANDATORY_CAPABILITIES.map(capability => {
    const pass = facts?.[capability] === true
    const detail = details?.[capability]
    const actual = pass
      ? (detail === undefined ? 'observed in this real Host run' : JSON.stringify(detail))
      : (detail === undefined ? 'not observed in this real Host run' : JSON.stringify(detail))
    return {
      id: `capability-${capability.replaceAll('.', '-')}`,
      kind: 'state',
      assertion: ASSERTIONS[capability] ?? `the real Host proves ${capability}`,
      expected: `real Host proves ${capability}`,
      actual: String(actual).slice(0, 1024),
      result: pass ? 'pass' : 'fail',
      capabilities: [capability],
    }
  })
}

/**
 * Verify that an isolated Host store directory exists inside the scratch root
 * and is not a symlink escape. The platform-specific private-mode/DACL probes
 * remain authoritative where a target declares store.private; this common
 * check proves the exact isolated ownership boundary for every Host run.
 */
export function isolatedStorePrivate(scratchRoot, home) {
  try {
    if (typeof scratchRoot !== 'string' || typeof home !== 'string') return false
    if (home !== scratchRoot && !home.startsWith(`${scratchRoot}/`) && !home.startsWith(`${scratchRoot}\\`)) return false
    const storage = `${home}${process.platform === 'win32' ? '\\' : '/'}storages`
    const realHome = realpathSync.native(home)
    const realScratch = realpathSync.native(scratchRoot)
    const homeIsolated = (realHome === realScratch || realHome.startsWith(`${realScratch}${sep}`))
      && statSync(realHome).isDirectory()
    if (!homeIsolated) return false
    if (!existsSync(storage)) return true
    const realStorage = realpathSync.native(storage)
    return realStorage.startsWith(`${realHome}${sep}`) && statSync(realStorage).isDirectory()
  } catch {
    return false
  }
}
