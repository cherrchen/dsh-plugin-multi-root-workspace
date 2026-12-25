/**
 * Profile and storage descriptors survive restarts. A HostRun and its connection
 * are unique to one live composition, shared only by its scoped Cordis rows.
 */

import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Hash, Id, Profile, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { productionRootContext } from './root-context.ts'

/** The stable Host composition facts derived from one root Context. */
export type ProductionIdentity = Readonly<{
  readonly profile: Profile
  readonly hostRun: Id
  readonly store: StoreId
  readonly artifact: Hash
  readonly install: Hash
  readonly config: Hash
  readonly connection: Hash
  readonly generation: U64
}>

interface ProfileContextFacts {
  readonly dir?: unknown
  readonly name?: unknown
  readonly home?: unknown
  readonly installAnchor?: unknown
}

const identities = new WeakMap<Context, ProductionIdentity>()

export function installProductionIdentity(ctx: Context, identity: ProductionIdentity): void {
  const root = productionRootContext(ctx)
  if (identities.has(root)) throw new Error('Host identity already resolved')
  identities.set(root, Object.freeze(identity))
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

export function profileDirectory(ctx: Context): string | undefined {
  const profile = productionRootContext(ctx).get('profileContext' as never) as ProfileContextFacts | undefined
  const dir = profile?.dir
  return typeof dir === 'string' && dir.isWellFormed() && isAbsolute(dir) && !dir.includes('\0') ? dir : undefined
}

function contextDescriptor(ctx: Context): Record<string, string> {
  const profile = ctx.get('profileContext' as never) as ProfileContextFacts | undefined
  const env = process.env
  const home = textOf(profile?.home, textOf(env.DSH_HOME, textOf(env.HOME, '')))
  const dir = textOf(profile?.dir, '')
  const name = textOf(profile?.name, '')
  const installAnchor = textOf(profile?.installAnchor, '')
  return {
    version: 'production-identity-v1',
    home,
    dir,
    name,
    installAnchor,
  }
}

/**
 * Derive the stable Profile and composition hashes for one root Context.
 * The cached HostRun is independent of the deterministic Store address.
 */
export function productionIdentity(ctx: Context): ProductionIdentity {
  const root = productionRootContext(ctx)
  const existing = identities.get(root)
  if (existing !== undefined) return existing
  const descriptor = contextDescriptor(root)
  // This is the legacy in-process projection only. Never use a derived
  // identifier to create an Index row or claim a protected Store.
  const dir = profileDirectory(root)
  const address = dir ? { version: 'profile-locator-v1', platform: process.platform, dir } : descriptor
  const digest = sha256Hex(canonicalJson(address))
  const storeDigest = sha256Hex(canonicalJson({ kind: 'multi-root-store', descriptor: address }))
  const profileId = `multi-root-profile:${digest}` as unknown as Id
  const anchor = sha256Hex(canonicalJson({ kind: 'multi-root-anchor', descriptor: address })) as unknown as Hash
  const hostRun = `multi-root-run:${sha256Hex(canonicalJson({ kind: 'multi-root-run', profile: profileId, store: storeDigest, nonce: randomUUID() }))}` as unknown as Id
  const profile: Profile = Object.freeze({
    id: profileId,
    store: storeDigest as unknown as StoreId,
    bindingEpoch: '1' as U64,
    anchor,
    run: hostRun,
  })
  const identity: ProductionIdentity = Object.freeze({
    profile,
    hostRun,
    store: profile.store,
    artifact: sha256Hex(canonicalJson({ kind: 'multi-root-artifact', descriptor })) as unknown as Hash,
    install: sha256Hex(canonicalJson({ kind: 'multi-root-install', descriptor })) as unknown as Hash,
    config: sha256Hex(canonicalJson({ kind: 'multi-root-config', descriptor })) as unknown as Hash,
    connection: sha256Hex(canonicalJson({ kind: 'multi-root-connection', descriptor, hostRun })) as unknown as Hash,
    generation: '1' as U64,
  })
  identities.set(root, identity)
  return identity
}

/** A late disposer cannot invalidate a replacement HostRun. */
export function retireProductionIdentity(ctx: Context, expected: ProductionIdentity): void {
  const root = productionRootContext(ctx)
  if (identities.get(root) === expected) identities.delete(root)
}

/** Canonical platform spelling used by the feature and domain layers. */
export function productionPlatform(): 'darwin' | 'linux' | 'win32' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}
