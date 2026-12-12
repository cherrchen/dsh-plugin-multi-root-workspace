#!/usr/bin/env node
/**
 * Stage 5C.2 controlled Enhanced-Mode launcher.
 *
 * Revalidates the durable intent, consumes it exactly once (atomic rename),
 * writes the effective 0600 activation record, then starts the pinned DSH host
 * with the launcher-owned overlay. Nothing here swaps a provider at runtime and
 * nothing here reads the Lab core.
 */
import { spawn } from 'node:child_process'
import { existsSync, realpathSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { core } from '../lib/stage5c2/core-api.js'
import { artifactDigest, coreSha256 } from '../lib/stage5c2/digest.js'
import {
  ACTIVATION_SCHEMA, consumedDir, effectivePath, ensureActivationDir, findConsumed,
  intentPath, readEffective, readIntent, writePrivateJson,
} from '../lib/stage5c2/activation.js'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OVERLAY = join(PACKAGE_ROOT, 'activation', 'host.patch.yml')
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const flag = name => args.includes('--' + name)
const print = value => process.stdout.write(JSON.stringify(value) + '\n')
const fail = (code, message, detail) => { print({ ok: false, code, message, detail: detail ?? null }); process.exit(3) }

const home = (() => {
  const requested = resolve(option('home') ?? process.env.DSH_HOME ?? '')
  try { return realpathSync.native(requested) } catch { return requested }
})()
const profileName = option('profile')
const dshBin = option('dsh-bin') ?? process.env.DSH_BIN ?? 'dsh'
if (!profileName) fail('invalid-argument', '--profile is required')
if (!home) fail('invalid-argument', '--home or DSH_HOME is required')

const run = async () => {
  ensureActivationDir(home)
  const intent = readIntent(home, profileName)
  const priorEffective = readEffective(home, profileName)
  if (intent === null) {
    if (priorEffective !== null && typeof priorEffective.activationId === 'string' && findConsumed(home, priorEffective.activationId) !== null) {
      print({ ok: true, alreadyConsumed: true, activationId: priorEffective.activationId, generation: priorEffective.generation, mode: priorEffective.mode, hostSpawned: false })
      return
    }
    fail('activation-not-pending', 'no durable activation intent exists for this Profile; run bin/activate.mjs first')
  }
  let ctx, profile
  try {
    ctx = core.context.loadHostContext({ home, profileName })
    profile = core.identity.openProfile(ctx)
  } catch (error) { fail(error?.code ?? 'context-invalid', String(error?.message ?? error)) }
  if (intent.schema !== 1) fail('intent-schema-invalid', 'unsupported activation intent schema', { schema: intent.schema ?? null })
  if (intent.kind !== 'stage5c2.enhanced-activation-intent') fail('intent-kind-invalid', 'the pending file is not an Enhanced activation intent')
  if (intent.profileName !== profileName) fail('intent-profile-mismatch', 'the intent belongs to another profile')
  if (intent.storeId !== profile.storeId) fail('intent-store-mismatch', 'the intent belongs to another store identity')
  if (intent.mode !== 'enhanced') fail('intent-mode-invalid', 'the intent is not Enhanced Mode')
  if (typeof intent.activationId !== 'string' || !/^act-[A-Za-z0-9-]{6,120}$/.test(intent.activationId)) fail('intent-activation-id-invalid', 'the intent has no valid activation id')
  const projection = core.authority.projectionSnapshot(ctx)
  const desired = projection.entries?.['setting:multiRoot:desiredMode']?.value?.value
  if (desired !== 'enhanced') fail('desired-mode-not-enhanced', 'the persisted Desired Mode changed after activation was requested', { desired: desired ?? null })
  const installedDigest = artifactDigest(PACKAGE_ROOT)
  const coreDigest = coreSha256(PACKAGE_ROOT)
  if (typeof intent.artifactDigest !== 'string' || intent.artifactDigest !== installedDigest) {
    fail('artifact-mismatch', 'the installed artifact bytes are not the artifact the intent was made for', { expected: intent.artifactDigest ?? null, actual: installedDigest })
  }
  if (typeof intent.coreSha256 !== 'string' || intent.coreSha256 !== coreDigest) {
    fail('core-mismatch', 'the embedded Core bytes are not the Core the intent was made for', { expected: intent.coreSha256 ?? null, actual: coreDigest })
  }
  if (!existsSync(OVERLAY)) fail('overlay-missing', 'the launcher-owned activation overlay is missing from the artifact', { overlay: OVERLAY })
  if (!(await core.leaseFree(profile.paths.lease))) fail('host-live', 'a host currently holds the authority lease; stop it before the controlled cold start')

  const effective = {
    schema: ACTIVATION_SCHEMA,
    kind: 'stage5c2.enhanced-effective-activation',
    mode: 'enhanced',
    activationId: intent.activationId,
    generation: intent.expectedGeneration,
    profileName,
    storeId: profile.storeId,
    artifactDigest: installedDigest,
    coreSha256: coreDigest,
    consumedAt: new Date().toISOString(),
    launcherPid: process.pid,
    hostPid: null,
  }
  writePrivateJson(effectivePath(home, profileName), effective)
  const consumedPath = join(consumedDir(home), 'intent-' + intent.activationId + '.json')
  try { renameSync(intentPath(home, profileName), consumedPath) } catch (error) {
    fail('consume-failed', 'the durable intent could not be consumed atomically', { cause: String(error?.message ?? error) })
  }
  print({
    ok: true, consumed: true, activationId: intent.activationId, generation: intent.expectedGeneration,
    mode: 'enhanced', effectivePath: effectivePath(home, profileName), consumedPath,
    artifactDigest: installedDigest, coreSha256: coreDigest,
  })
  if (flag('no-spawn')) return
  const childArgs = ['--profile', profileName, '--patch', OVERLAY]
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--extra-patch' && typeof args[i + 1] === 'string') childArgs.push('--patch', args[i + 1])
  const env = {
    ...process.env,
    DSH_HOME: home,
    STAGE5C2_ACTIVATION_ID: intent.activationId,
    STAGE5C2_PROFILE: profileName,
  }
  if (typeof process.env.STAGE5C2_LOG_DIR === 'string' && process.env.STAGE5C2_LOG_DIR !== '') env.STAGE5C2_LOG_DIR = process.env.STAGE5C2_LOG_DIR
  const child = spawn(dshBin, childArgs, { cwd: home, env, stdio: 'inherit' })
  effective.hostPid = child.pid
  writePrivateJson(effectivePath(home, profileName), effective)
  const forward = signal => { try { child.kill(signal) } catch {} }
  process.on('SIGTERM', () => forward('SIGTERM'))
  process.on('SIGINT', () => forward('SIGINT'))
  const outcome = await new Promise(resolveOutcome => {
    child.on('exit', (code, signal) => resolveOutcome({ code, signal }))
    child.on('error', error => resolveOutcome({ code: null, signal: null, error: String(error?.message ?? error) }))
  })
  writePrivateJson(effectivePath(home, profileName), {
    ...effective, exitedAt: new Date().toISOString(), exitCode: outcome.code, exitSignal: outcome.signal ?? null,
  })
  print({ ok: outcome.code === 0 || outcome.code === null, hostExited: true, ...outcome, activationId: intent.activationId, generation: intent.expectedGeneration })
  process.exit(outcome.code ?? 0)
}

run().catch(error => fail(error?.code ?? 'error', String(error?.message ?? error)))
