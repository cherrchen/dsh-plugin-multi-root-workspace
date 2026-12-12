// @ts-nocheck
/**
 * Durable Enhanced-Mode activation state + fail-closed activation guard.
 *
 * Layout (all 0600 files / 0700 dirs, same-UID host):
 *   $DSH_HOME/host/multi-root/
 *     intent-<profile>.json        durable user intent (written by bin/activate.mjs)
 *     effective-<profile>.json     the activation a controlled cold start consumed
 *     consumed/intent-<id>.json    exactly-once consumption record (atomic rename)
 *     history-<profile>.jsonl      append-only lifecycle journal
 *     uninstalled-<profile>.json   durable uninstall marker (written by plugin dispose)
 *
 * The branded providers in Enhanced Mode call assertEnhancedActivation() in
 * their constructors. Any invalid/missing/canceled/stale activation fails
 * closed: the provider row cannot activate, so the host never ends up with a
 * half-composed fs/sandbox pair.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { artifactDigest, coreSha256 } from './digest.ts'

export const ACTIVATION_SCHEMA = 1
export const INTENT_SCHEMA = 1

export function activationDir (home) {
  return join(home, 'host', 'multi-root')
}
export const intentPath = (home, profileName) => join(activationDir(home), 'intent-' + profileName + '.json')
export const effectivePath = (home, profileName) => join(activationDir(home), 'effective-' + profileName + '.json')
export const consumedDir = home => join(activationDir(home), 'consumed')
export const historyPath = (home, profileName) => join(activationDir(home), 'history-' + profileName + '.jsonl')
export const uninstalledPath = (home, profileName) => join(activationDir(home), 'uninstalled-' + profileName + '.json')

export function ensureActivationDir (home) {
  mkdirSync(activationDir(home), { recursive: true, mode: 0o700 })
  mkdirSync(consumedDir(home), { recursive: true, mode: 0o700 })
}

export function readJson (path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

export function writePrivateJson (path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
}

export function readIntent (home, profileName) { return readJson(intentPath(home, profileName)) }
export function readEffective (home, profileName) { return readJson(effectivePath(home, profileName)) }
export function readUninstalledMarker (home, profileName) { return readJson(uninstalledPath(home, profileName)) }

export function listConsumed (home) {
  try { return readdirSync(consumedDir(home)).sort() } catch { return [] }
}

export function findConsumed (home, activationId) {
  try { return readJson(join(consumedDir(home), 'intent-' + activationId + '.json')) } catch { return null }
}

function privateFile (path) {
  const info = statSync(path)
  if (!info.isFile()) throw new Error('activation state is not a file: ' + path)
  if ((info.mode & 0o077) !== 0) throw new Error('activation state is group/world accessible: ' + path + ' mode ' + (info.mode & 0o777).toString(8))
}

/**
 * Enhanced-Mode provider guard: proves this process was started by the
 * controlled launcher with a consumed, generation-checked activation that is
 * bound to the exact installed artifact and the exact shared Core bytes.
 *
 * @returns frozen activation facts used by both branded providers.
 * @throws when anything is missing, malformed or mismatched (fail closed).
 */
export function assertEnhancedActivation ({ home, profileName, artifactRoot, log }) {
  const fail = (code, message, detail) => {
    const error = new Error(message)
    error.code = code
    error.detail = detail ?? null
    if (typeof log === 'function') log({ event: 'activation-guard-refused', code, message, detail: detail ?? null })
    throw error
  }
  if (typeof home !== 'string' || home === '') fail('stage5c2-activation-invalid', 'the host home is unavailable; Enhanced Mode cannot be proven')
  if (typeof profileName !== 'string' || profileName === '') fail('stage5c2-activation-invalid', 'the host profile is unavailable; Enhanced Mode cannot be proven')
  const token = process.env.STAGE5C2_ACTIVATION_ID ?? ''
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) fail('stage5c2-activation-invalid', 'no controlled activation id in the environment; start Enhanced Mode through bin/launch-enhanced.mjs')
  const effective = readEffective(home, profileName)
  if (effective === null) fail('stage5c2-activation-invalid', 'no effective activation record exists for this profile')
  try { privateFile(effectivePath(home, profileName)) } catch (error) { fail('stage5c2-activation-unsafe', 'the effective activation record is not a private 0600 file', { cause: String(error?.message ?? error) }) }
  if (effective.schema !== ACTIVATION_SCHEMA) fail('stage5c2-activation-schema', 'unsupported effective activation schema', { schema: effective.schema ?? null })
  if (effective.mode !== 'enhanced') fail('stage5c2-activation-mode', 'the effective activation is not Enhanced Mode', { mode: effective.mode ?? null })
  if (effective.activationId !== token) fail('stage5c2-activation-stale', 'the environment activation id does not match the consumed activation', { token, effective: effective.activationId ?? null })
  if (effective.profileName !== profileName) fail('stage5c2-activation-profile', 'the activation belongs to another profile')
  if (!Number.isInteger(effective.generation) || effective.generation < 1) fail('stage5c2-activation-generation', 'the activation generation is invalid', { generation: effective.generation ?? null })
  let digest
  try { digest = artifactDigest(artifactRoot) } catch (error) { fail('stage5c2-artifact-unreadable', 'the installed artifact cannot be read', { cause: String(error.message ?? error) }) }
  if (typeof effective.artifactDigest !== 'string' || effective.artifactDigest !== digest) {
    fail('stage5c2-artifact-mismatch', 'the running artifact bytes are not the activated artifact', { expected: effective.artifactDigest ?? null, actual: digest })
  }
  let coreDigest
  try { coreDigest = coreSha256(artifactRoot) } catch (error) { fail('stage5c2-core-unreadable', 'the embedded Core cannot be read', { cause: String(error.message ?? error) }) }
  if (typeof effective.coreSha256 !== 'string' || effective.coreSha256 !== coreDigest) {
    fail('stage5c2-core-mismatch', 'the shared Core bytes are not the frozen Core the activation consumed', { expected: effective.coreSha256 ?? null, actual: coreDigest })
  }
  const consumed = findConsumed(home, effective.activationId)
  if (consumed === null) fail('stage5c2-activation-unconsumed', 'the effective activation has no exactly-once consumption record')
  return Object.freeze({
    mode: 'enhanced', activationId: effective.activationId, generation: effective.generation,
    artifactDigest: digest, coreSha256: coreDigest, storeId: effective.storeId ?? null,
    effective,
  })
}
