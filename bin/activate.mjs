#!/usr/bin/env node
/**
 * Stage 5C.2 controlled Enhanced-Mode activation entry.
 *
 * Writes a durable, 0600 intent after prechecks; it NEVER swaps a provider in a
 * running host and NEVER consumes the intent itself. The user stops the host,
 * runs this command, then runs bin/launch-enhanced.mjs.
 *
 * Self-contained: the Core is the installed package's own lib/stage5c2 code;
 * no STAGE5C2_CORE_DIR or Lab checkout is read.
 */
import { realpathSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { core } from '../lib/stage5c2/core-api.js'
import { artifactDigest, coreSha256 } from '../lib/stage5c2/digest.js'
import { INTENT_SCHEMA, ensureActivationDir, intentPath, readEffective, readIntent, writePrivateJson } from '../lib/stage5c2/activation.js'

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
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
if (!profileName) fail('invalid-argument', '--profile is required')
if (!home) fail('invalid-argument', '--home or DSH_HOME is required')

const run = async () => {
  let ctx, profile
  try {
    ctx = core.context.loadHostContext({ home, profileName })
    profile = core.identity.openProfile(ctx)
  } catch (error) {
    fail(error?.code ?? 'context-invalid', String(error?.message ?? error))
  }
  ensureActivationDir(home)
  const pending = readIntent(home, profileName)
  if (flag('cancel')) {
    if (pending === null) { print({ ok: true, cancelled: false, note: 'no pending intent' }); return }
    unlinkSync(intentPath(home, profileName))
    print({ ok: true, cancelled: true, activationId: pending.activationId ?? null })
    return
  }
  if (flag('recover')) {
    if (pending === null) { print({ ok: true, recovered: false, note: 'no pending intent' }); return }
    // Recovery is only safe while no host owns the lease; otherwise the
    // pending intent may be exactly what the running host is about to consume.
    if (!(await core.leaseFree(profile.paths.lease))) {
      fail('host-live', 'a host currently holds the authority lease; stop it before recovering activation state')
    }
    unlinkSync(intentPath(home, profileName))
    print({ ok: true, recovered: true, activationId: pending.activationId ?? null })
    return
  }
  if (pending !== null) fail('activation-intent-pending', 'an activation intent is already pending; run launch-enhanced or cancel it')
  const projection = core.authority.projectionSnapshot(ctx)
  const desiredEntry = projection.entries?.['setting:multiRoot:desiredMode']
  const desired = desiredEntry?.value?.value
  if (desired !== 'enhanced') fail('desired-mode-not-enhanced', 'the Core Desired Mode is not enhanced; run /multi-root mode enhanced first', { desired: desired ?? null })
  // The intent is written only while no live owner holds the kernel lease.
  if (!(await core.leaseFree(profile.paths.lease))) {
    fail('host-live', 'a host currently holds the authority lease; stop the host before the controlled cold start')
  }
  const prior = readEffective(home, profileName)
  const generation = Number.isInteger(prior?.generation) && prior.generation > 0 ? prior.generation + 1 : 1
  const artifactRoot = PACKAGE_ROOT
  const activationId = 'act-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  const intent = {
    schema: INTENT_SCHEMA,
    kind: 'stage5c2.enhanced-activation-intent',
    mode: 'enhanced',
    activationId,
    expectedGeneration: generation,
    profileName,
    storeId: profile.storeId,
    artifact: { name: 'dsh-plugin-multi-root-workspace', version: 'stage5c2' },
    artifactDigest: artifactDigest(artifactRoot),
    coreSha256: coreSha256(artifactRoot),
    requestedAt: new Date().toISOString(),
    requestedBy: 'bin/activate.mjs',
    hostPid: null,
  }
  writePrivateJson(intentPath(home, profileName), intent)
  print({
    ok: true, intentWritten: true, activationId, generation, mode: 'enhanced',
    intentPath: intentPath(home, profileName),
    artifactDigest: intent.artifactDigest, coreSha256: intent.coreSha256,
    restart: [
      'Stop this host normally (no provider swap happens in a running process).',
      'node ' + JSON.stringify(join(PACKAGE_ROOT, 'bin', 'launch-enhanced.mjs')) + ' --home ' + JSON.stringify(home) + ' --profile ' + profileName,
    ],
  })
}

run().catch(error => fail(error?.code ?? 'error', String(error?.message ?? error)))
