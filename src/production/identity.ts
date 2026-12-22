/**
 * Stable production composition identity for the root multi-root workspace
 * process.
 *
 * The root plugin remains the DSH-facing compatibility adapter; the package
 * composition root, however, requires a Profile and immutable run/artifact
 * facts. Those values are derived only from the host's configured profile and
 * root context with canonical hashes: no clock, random id, mutable global or
 * second persisted store is created here.
 */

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
  readonly cwd?: unknown
}

const identities = new WeakMap<Context, ProductionIdentity>()

function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function contextDescriptor(ctx: Context): Record<string, string> {
  const profile = ctx.get('profileContext' as never) as ProfileContextFacts | undefined
  const env = process.env
  const home = textOf(profile?.home, textOf(env.DSH_HOME, textOf(env.HOME, '')))
  const dir = textOf(profile?.dir, '')
  const name = textOf(profile?.name, '')
  const installAnchor = textOf(profile?.installAnchor, '')
  const cwd = textOf(profile?.cwd, process.cwd())
  return {
    version: 'production-identity-v1',
    home,
    dir,
    name,
    installAnchor,
    cwd,
  }
}

/**
 * Derive the stable Profile and composition hashes for one root Context.
 * The result is cached per Context; the values depend only on configured
 * profile/storage/root context, never on time or random state.
 */
export function productionIdentity(ctx: Context): ProductionIdentity {
  const root = productionRootContext(ctx)
  const existing = identities.get(root)
  if (existing !== undefined) return existing
  const descriptor = contextDescriptor(root)
  const digest = sha256Hex(canonicalJson(descriptor))
  const storeDigest = sha256Hex(canonicalJson({ kind: 'multi-root-store', descriptor }))
  const profileId = `multi-root-profile:${digest}` as unknown as Id
  const anchor = sha256Hex(canonicalJson({ kind: 'multi-root-anchor', descriptor })) as unknown as Hash
  const hostRun = `multi-root-run:${sha256Hex(canonicalJson({ kind: 'multi-root-run', profile: profileId, store: storeDigest }))}` as unknown as Id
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
    connection: sha256Hex(canonicalJson({ kind: 'multi-root-connection', descriptor })) as unknown as Hash,
    generation: '1' as U64,
  })
  identities.set(root, identity)
  return identity
}

/** Canonical platform spelling used by the feature and domain layers. */
export function productionPlatform(): 'darwin' | 'linux' | 'win32' {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}
