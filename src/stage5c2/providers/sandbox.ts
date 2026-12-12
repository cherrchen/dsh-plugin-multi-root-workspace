// @ts-nocheck
/**
 * Enhanced Mode branded sandbox provider (B2). Installed ONLY by the
 * launcher-owned activation overlay, which disables the native `sandbox` row
 * pre-composition.
 *
 * It extends the platform LocalSandboxProvider (the same confinement backend)
 * and widens the per-call policy with the LIVE shared Core read-write grants:
 * under workspace-write they are additional writable roots, and under a
 * read-only standing session the fixed read-write grants become the only
 * writable roots (the Enhanced contract). A missing/invalid activation or Core
 * makes construction fail closed, so the host can never compose a half
 * fs/sandbox pair.
 */
import z from '@deepseek-ai/schemastery'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { artifactRootFrom } from '../digest.ts'
import { assertEnhancedActivation } from '../activation.ts'

const BRAND_SANDBOX = Symbol.for('stage5c2.enhanced.sandbox')
const ARTIFACT_ROOT = artifactRootFrom(import.meta.url)

export default class Stage5c2EnhancedSandboxProvider extends LocalSandboxProvider {
  static Config = z.object({
    runnerCommand: z.array(z.string()).default([]),
    runnerFailureSignatures: z.array(z.string()).default([]),
    probeTimeoutMs: z.natural().default(5000),
    logDir: z.string().default(''),
  })

  constructor (ctx, config) {
    super(ctx, config)
    const profile = ctx.get('profileContext')
    this.logDir = config.logDir ?? ''
    this.activation = assertEnhancedActivation({
      home: profile?.home,
      profileName: profile?.name,
      artifactRoot: ARTIFACT_ROOT,
      log: event => this.journal(event),
    })
    this[BRAND_SANDBOX] = true
    globalThis.__stage5c2EnhancedSandbox = true
    this.journal({ event: 'enhanced-sandbox-constructed', generation: this.activation.generation, activationId: this.activation.activationId })
  }

  journal (event) {
    const dir = this.logDir ?? ''
    if (dir === '') return
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'providers.log'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event }) + '\n')
    } catch {}
  }

  async confine (argv, policy, signal) {
    const service = this.ctx.get('multiRoot')
    if (service === undefined || typeof service.sandboxPolicyFor !== 'function') {
      // No fallback to the unwidened policy: Enhanced Mode with an unavailable
      // authority must not run with a policy the Core never admitted.
      throw new Error('multi-root Enhanced Mode: the shared Core authority is unavailable (fail closed)')
    }
    const widened = await service.sandboxPolicyFor(policy)
    if (widened === null || typeof widened !== 'object') {
      throw new Error('multi-root Enhanced Mode: the Core returned no policy (fail closed)')
    }
    if (widened !== policy) this.journal({ event: 'enhanced-sandbox-policy-widened', from: policy.mode, to: widened.mode, roots: (widened.additionalWritableRoots ?? []).length + 1 })
    return super.confine(argv, widened, signal)
  }
}