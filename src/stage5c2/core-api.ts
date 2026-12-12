// @ts-nocheck
/**
 * Typed boundary over the embedded Stage 5C.2 Core.
 *
 * The Core modules are a direct port of the frozen Round 4 `r4-shared-core`
 * (4.1.0-min) with the production lease and attested-IPC adapters swapped in.
 * They intentionally carry `@ts-nocheck` while the port is stabilized; this
 * module is the only place product code imports them, and it names the small
 * surface the management plane and providers rely on. Nothing here opens a
 * second store or mints its own authorization.
 */
import * as contextModule from './core/context.ts'
import * as identityModule from './core/identity.ts'
import * as indexModule from './core/index.ts'
import * as authorityModule from './core/authority.ts'
import { effectiveGrantAccess } from './core/authority.ts'
import * as capabilityModule from './core/capability.ts'
import * as forkModule from './core/fork.ts'
import * as kernelModule from './core/kernel.ts'
import * as errorsModule from './core/errors.ts'
import { digestOf, stableJson, sha256Hex } from './core/util.ts'
import { RegistryAuthorityLease } from '../registry-lease.ts'

export interface HostContext {
  readonly schema: number
  readonly hostId: string
  readonly contextId: string
  readonly sessionId: string
  readonly home: string
  readonly profileName: string
  readonly profileDir: string
  readonly binding: { readonly realpath: string; readonly dev: number; readonly ino: number }
  readonly uid: number
  readonly createdAt: string
  readonly contextPath: string
  assertCurrent(): void
}

export interface ProfileView {
  readonly storeId: string
  readonly profileName: string
  readonly ctx: HostContext
  readonly paths: {
    readonly root: string
    readonly state: string
    readonly journal: string
    readonly authorityDir: string
    readonly authorityDb: string
    readonly lease: string
    readonly migrationsDir: string
  }
  readonly binding: { readonly realpath: string; readonly dev: number; readonly ino: number }
  readonly state: { readonly identityRevision: number; readonly storeId: string }
}

export interface GrantEntry {
  readonly key: string
  readonly access: 'inherit' | 'read-only' | 'read-write'
  readonly canonicalPath: string
  readonly dev?: number
  readonly ino?: number
  readonly revision?: number
  readonly grantedAt?: string
}

export interface AuthorityStatus {
  readonly ok: boolean
  readonly storeId: string
  readonly profileName: string
  readonly ownerId: string
  readonly generation: number
  readonly revision: number
  readonly pid: number
  readonly protocol: number
  readonly schema: number
  readonly grants: Record<string, GrantEntry>
  readonly settings: Record<string, string>
}

export interface MutationResult {
  readonly ok: boolean
  readonly revision?: number
  readonly requestId?: string
  readonly receiptDigest?: string | null
  readonly idempotent?: boolean
  readonly code?: string
  readonly message?: string
}

export interface Admission {
  readonly ok?: boolean
  readonly allowed: boolean
  readonly code?: string
  readonly root?: string
  readonly access?: string
  readonly effectiveAccess?: 'read-only' | 'read-write'
  readonly sessionMode?: string
  readonly revision?: number
  readonly canonicalPath?: string
}

export interface CapabilityInput {
  readonly kind: string
  readonly storeId: string
  readonly profileName: string
  readonly ops: readonly string[]
  readonly planDigest: string
  readonly oneShot: boolean
  readonly ttlMs: number
  readonly issuedBy: string
}

export interface OwnerHandle {
  readonly info: { readonly generation: number; readonly storeId: string; readonly revision: number; readonly pid: number; readonly protocol: number }
  readonly leaseIdentity: { readonly dev: number; readonly ino: number }
  status(): Promise<AuthorityStatus>
  projection(): Promise<unknown>
  admit(args: { readonly root: string; readonly sessionMode?: 'read-only' | 'workspace-write' | 'danger-full-access' }): Promise<Admission>
  grantRoot(args: Record<string, unknown>): Promise<MutationResult>
  revokeRoot(args: Record<string, unknown>): Promise<MutationResult>
  setSetting(args: Record<string, unknown>): Promise<MutationResult>
  migrateLegacyV1(args: Record<string, unknown>): Promise<MutationResult>
  serve(args: { readonly socketPath: string; readonly policy: PeerPolicy }): Promise<unknown>
  closeServer(): Promise<void>
  dispose(args?: { readonly reason?: string }): Promise<unknown>
}

export interface FollowerHandle {
  request(op: string, args: unknown, options?: { readonly capability?: string; readonly requestId?: string; readonly timeoutMs?: number }): Promise<unknown>
  subscribe(): Promise<unknown>
  onEvent(listener: (event: unknown) => void): () => void
  onClose?(listener: () => void): () => void
  close(): Promise<void>
}

export interface PeerPolicy {
  readonly expectedUid?: number
  readonly requireUnrestricted: boolean
}

export interface ForkItem {
  readonly key: string
  readonly path: string
  readonly access: string
  readonly status: 'valid' | 'redirected' | 'missing' | 'revoked' | 'changed'
}

export interface ForkPlan {
  readonly planId: string
  readonly planDigest: string
  readonly preselected: readonly string[]
  readonly items: readonly ForkItem[]
}

export interface LegacyMigrationPreview {
  readonly sourceHash: string
  readonly planDigest: string
  readonly entries: readonly { readonly key: string; readonly path: string; readonly access: string; readonly primary?: string; readonly sourceId?: string }[]
}

export interface CoreApi {
  readonly context: {
    createHostContext(args: { home: string; profileName: string; sessionId?: string; hostId?: string }): HostContext
    loadHostContext(args: { home: string; profileName: string; env?: NodeJS.ProcessEnv }): HostContext
    profileDirFor(home: string, profileName: string): string
    hostDir(home: string): string
    capabilitiesDir(home: string): string
    validateProfileName(name: string): string
  }
  readonly identity: {
    openProfile(ctx: HostContext): ProfileView
    initializeProfile(ctx: HostContext): Promise<{ ok: boolean; storeId: string; profileName: string; recovered?: boolean }>
    identitySummary(ctx: HostContext): Record<string, unknown>
    readIdentityState(profileDir: string): { readonly storeId: string; readonly profileName: string; readonly binding: unknown }
    storePaths(profileDir: string): ProfileView['paths']
    rebindProfile(ctx: HostContext, args: { confirmToken: string; caseOnlyConfirmed?: boolean; reason?: string }): Record<string, unknown>
    rebindPlanDigest(args: { storeId: string; from: unknown; to: unknown }): string
    identityDigest(state: unknown): string
  }
  readonly index: {
    ensureIdentityIndex(home: string): { close(): void }
    listIdentities(db: unknown, status?: string): readonly Record<string, unknown>[]
  }
  readonly authority: {
    provisionAuthority(ctx: HostContext): Promise<{ ok: boolean; storeId: string; db: string; schema: number; protocol: number; revision: number }>
    openOwner(ctx: HostContext, options?: { ownerId?: string; busyMs?: number; testHooksDir?: string | null }): Promise<OwnerHandle>
    projectionSnapshot(ctx: HostContext): Record<string, unknown>
    connectFollower(args: { ctx: HostContext; socketPath: string; policy: PeerPolicy; timeoutMs?: number }): Promise<FollowerHandle>
    snapshotProfileAuthority(profile: ProfileView, outPath: string): Promise<Record<string, unknown>>
    openLatestAuthorityForFork(profile: ProfileView, options?: { busyMs?: number }): Promise<Record<string, unknown>>
    previewLegacyMigration(legacyPath: string): LegacyMigrationPreview
  }
  readonly capability: {
    issueCapability(home: string, input: CapabilityInput): string
    inspectCapability(home: string, token: string): Record<string, unknown> | null
  }
  readonly fork: {
    planFork(args: Record<string, unknown>): Promise<ForkPlan>
    commitFork(args: Record<string, unknown>): Promise<Record<string, unknown>>
    recoverFork(ctx: HostContext): Promise<Record<string, unknown>>
    cancelFork(args: { home: string; planId: string }): Promise<Record<string, unknown>>
    forkPlanDigest(plan: unknown): string
  }
  readonly kernel: {
    readonly PEER_POLICY: {
      readonly strict: (uid?: number) => PeerPolicy
      readonly labChildren: (uid?: number) => PeerPolicy
    }
  }
  readonly CoreError: new (code: string, message: string, detail?: unknown) => Error & { code: string; detail?: unknown }
  readonly digestOf: (value: unknown) => string
  readonly stableJson: (value: unknown) => string
  readonly sha256Hex: (value: string | Buffer) => string
  /** True when no live host holds the kernel authority lease. */
  readonly leaseFree: (leasePath: string) => Promise<boolean>
  /** Stored access -> effective access for one standing session mode. */
  readonly effectiveAccess: (access: string, sessionMode: string) => 'read-only' | 'read-write'
}

/** Resolve the embedded Core. Static imports keep the graph reviewable. */
export const core: CoreApi = {
  context: contextModule,
  identity: identityModule,
  index: indexModule,
  authority: authorityModule,
  capability: capabilityModule,
  fork: forkModule,
  kernel: kernelModule,
  CoreError: errorsModule.CoreError,
  digestOf,
  stableJson,
  sha256Hex,
  effectiveAccess: effectiveGrantAccess,
  leaseFree: async (leasePath: string) => {
    try {
      const lease = await RegistryAuthorityLease.acquire(leasePath)
      await lease.release()
      return true
    } catch {
      return false
    }
  },
}
