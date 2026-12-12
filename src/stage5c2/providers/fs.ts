// @ts-nocheck
/**
 * Enhanced Mode branded fs provider (B2). Installed ONLY by the launcher-owned
 * activation overlay, which disables the native `fs-sandbox` row
 * pre-composition.
 *
 * It is a real filesystem provider (extends the same LocalFileSystem backend as
 * the native provider) whose write fence consults the SAME live shared Core
 * authority the management plane uses:
 *   - workspace-write: the Session workspace + admitted read-write grants;
 *   - read-only: only admitted read-write grants (the fixed-read-write-root
 *     contract Native Mode cannot express);
 *   - danger-full-access: everything EXCEPT the Core protected/deny set (the
 *     explicit negative authorization Native Mode cannot express).
 * The grant's physical identity is revalidated through Core admit() per write;
 * the authority is never read from a display projection, and a missing/invalid
 * activation or Core makes every write fail closed.
 */
import z from '@deepseek-ai/schemastery'
import { FsError } from '@deepseek-ai/dsh-fs'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { artifactRootFrom } from '../digest.ts'
import { assertEnhancedActivation } from '../activation.ts'

const BRAND_FS = Symbol.for('stage5c2.enhanced.fs')
const ARTIFACT_ROOT = artifactRootFrom(import.meta.url)

export default class Stage5c2EnhancedFileSystem extends LocalFileSystem {
  static Config = z.object({
    cwd: z.string().default(process.cwd()),
    diffBasisMaxBytes: z.number().default(10 * 1024 * 1024),
    logDir: z.string().default(''),
  })

  constructor (ctx, config) {
    super(ctx, config)
    const profile = ctx.get('profileContext')
    const log = event => this.journal(event)
    this.activation = assertEnhancedActivation({
      home: profile?.home,
      profileName: profile?.name,
      artifactRoot: ARTIFACT_ROOT,
      log,
    })
    this[BRAND_FS] = true
    globalThis.__stage5c2EnhancedFs = true
    this.journal({
      event: 'enhanced-fs-constructed', generation: this.activation.generation,
      activationId: this.activation.activationId, artifactDigest: this.activation.artifactDigest,
    })
  }

  journal (event) {
    const dir = this.config?.logDir ?? ''
    if (dir === '') return
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'providers.log'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event }) + '\n')
    } catch {}
  }

  get sandboxMode () { return 'workspace-write' }

  /** Core-authority fence for one write target (fail closed). */
  async checkedTarget (target, sandboxPolicy) {
    const policy = sandboxPolicy ?? this.ctx.get('sandboxPolicy')?.resolve() ?? { mode: 'workspace-write', workspaceRoot: this.config.cwd }
    const service = this.ctx.get('multiRoot')
    if (service === undefined || typeof service.evaluateAccess !== 'function') {
      this.journal({ event: 'enhanced-fs-core-unavailable', target: target.displayPath })
      throw new FsError('cannot write "' + target.displayPath + '": the shared Core authority is unavailable (fail closed)', 'MULTI_ROOT_CORE_UNAVAILABLE')
    }
    let fresh
    try { fresh = await this.resolve(target.displayPath) } catch (error) {
      throw new FsError('cannot write "' + target.displayPath + '": ' + String(error?.message ?? error), error?.code ?? 'FS_WRITE_FAILED')
    }
    const verdict = await service.evaluateAccess({ targetKey: fresh.targetKey, mode: policy.mode, workspaceRoot: policy.workspaceRoot })
    if (verdict === null || typeof verdict !== 'object' || verdict.ok !== true) {
      this.journal({ event: 'enhanced-fs-core-unavailable', target: target.displayPath, code: verdict?.code ?? null })
      throw new FsError('cannot write "' + target.displayPath + '": the shared Core authority is unavailable (fail closed)', 'MULTI_ROOT_CORE_UNAVAILABLE')
    }
    if (verdict.allowed !== true) {
      this.journal({ event: 'enhanced-fs-denied', target: target.displayPath, mode: policy.mode, code: verdict.code })
      throw new FsError('cannot write "' + target.displayPath + '": ' + String(verdict.code) + ' (multi-root Enhanced Mode; ' + policy.mode + ')', 'FS_SANDBOX_DENIED')
    }
    this.journal({ event: 'enhanced-fs-allowed', target: fresh.targetKey, mode: policy.mode, code: verdict.code })
    return fresh
  }

  async writeText (target, content, expected, signal, sandboxPolicy) {
    return super.writeText(await this.checkedTarget(target, sandboxPolicy), content, expected, signal)
  }

  async editText (target, edit, expected, signal, sandboxPolicy) {
    return super.editText(await this.checkedTarget(target, sandboxPolicy), edit, expected, signal)
  }

  async patchText (target, hunks, expected, signal, sandboxPolicy) {
    return super.patchText(await this.checkedTarget(target, sandboxPolicy), hunks, expected, signal)
  }

  async deleteFile (target, expected, signal, sandboxPolicy) {
    return super.deleteFile(await this.checkedTarget(target, sandboxPolicy), expected, signal)
  }

  async moveFile (source, destination, options, signal, sandboxPolicy) {
    const checkedSource = await this.checkedTarget(source, sandboxPolicy)
    const checkedDestination = await this.checkedTarget(destination, sandboxPolicy)
    return super.moveFile(checkedSource, checkedDestination, options, signal)
  }
}
