/** Fresh-process cold lookup. The test parent supplies synthetic installation evidence on stdin. */
import { Context } from '@deepseek-ai/cordis'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Hash, Id } from '@dsh-plugin-multi-root-workspace/domain'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { OldWriterIsolationEvidence } from '../../packages/authority/src/migration.ts'
import { readFileSync } from 'node:fs'
import { MultiRootFileSystem } from '../../src/fs.ts'
import { MultiRootSandboxProvider } from '../../src/sandbox.ts'
import { MultiRootProviders } from '../../src/providers.ts'
import MultiRootScopeService from '../../src/scope.ts'
import { existingStoreIdentity } from '../../src/authority/native.ts'
import { installProfile } from '../../src/production/launcher.ts'
import { mountCompat } from './compat.ts'
import { prepareTestSession, SessionStore } from './session.ts'
import { ensureWindowsUserOwner } from './windows.ts'

ensureWindowsUserOwner()
const { dir, root, endpointDirectory, recover, isolation } = JSON.parse(readFileSync(0, 'utf8')) as {
  dir: string; root: string; endpointDirectory: string; recover: Id; isolation: OldWriterIsolationEvidence
}
const legacyRoot = isolation.medium.legacyRoot
const ctx = new Context()
try {
  await ctx.plugin(MultiRootScopeService)
  await mountCompat(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: dir })
  await ctx.plugin(MultiRootFileSystem, { cwd: dir })
  await ctx.plugin(MultiRootSandboxProvider, {})
  await ctx.plugin(MultiRootProviders)
  ctx.provide('profileContext', { dir } as never)
  const session = prepareTestSession(ctx.sessions, SessionId('cold-installer'), { meta: { cwd: dir } })
  const exit = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  let prompted = false
  try {
    const result = await installProfile(ctx, {
      root, legacyRoot, endpointDirectory, config: sha256Hex('config'), health: sha256Hex('health'),
      host: 'cli', sessionId: session.id, recover,
      budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
      inspect: () => ({ install: isolation.controlledInstall.manifest, coreDigest: sha256Hex('core'),
        overlayDigest: sha256Hex('patch'), artifact: sha256Hex('artifact'), exclusion: isolation.writerStopped.proof }),
      authorize({ profile, operation }) {
        return {
          kind: 'legacy', verify: () => true,
          claim: {
            profile: profile.id, store: profile.store, epoch: profile.bindingEpoch, op: operation,
            claims: [{ primarySpelling: dir }],
            isolation: { ...isolation, medium: { legacyRoot, identity: existingStoreIdentity(legacyRoot).id as Hash } },
          },
          async confirm() { prompted = true; return null },
        }
      },
    })
    process.stdout.write(JSON.stringify({ prompted, receipt: result.receipt }))
  } finally { exit() }
} finally { await ctx.fiber.dispose() }
