/**
 * Provider brand and same-generation pairing. The brand is non-enumerable and
 * survives duplicate module instances through `Symbol.for`; the private table
 * keeps the boot reference and generation that never travel through fields.
 */

import type { Hash, Id } from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { U64 } from '@dsh-plugin-multi-root-workspace/domain'

export const MULTI_ROOT_PROVIDER_BRAND = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider')
/** Non-enumerable metadata for composition validation outside this module. */
export const MULTI_ROOT_PROVIDER_META = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider-meta')

export type ProviderKind = 'fs' | 'sandbox'

type BrandMeta = {
  readonly kind: ProviderKind
  readonly boot: object
  readonly activation: Id
  readonly generation: U64
  readonly artifact: Hash
}

const metadata = new WeakMap<object, BrandMeta>()

export function brandEnhancedProvider<T extends object>(value: T, meta: BrandMeta): T {
  const existing = metadata.get(value)
  if (existing !== undefined && existing.kind !== meta.kind) {
    throw new Error(`provider already branded as ${existing.kind}`)
  }
  metadata.set(value, meta)
  Object.defineProperty(value, MULTI_ROOT_PROVIDER_BRAND, {
    value: meta.kind,
    enumerable: false,
    writable: false,
    configurable: true,
  })
  Object.defineProperty(value, MULTI_ROOT_PROVIDER_META, {
    value: Object.freeze({
      kind: meta.kind,
      boot: meta.boot,
      activation: meta.activation,
      generation: meta.generation,
      artifact: meta.artifact,
    }),
    enumerable: false,
    writable: false,
    configurable: true,
  })
  return value
}

export function isEnhancedProvider(value: unknown, kind: ProviderKind): boolean {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && (value as Record<PropertyKey, unknown>)[MULTI_ROOT_PROVIDER_BRAND] === kind
    && metadata.has(value as object)
}

export function providerMeta(value: unknown): BrandMeta | undefined {
  return typeof value === 'object' && value !== null ? metadata.get(value) : undefined
}

export type EnhancedProviderPair = Readonly<{
  readonly fs: object
  readonly sandbox: object
  readonly boot: object
  readonly activation: Id
  readonly generation: U64
  readonly artifact: Hash
}>

export function validateEnhancedPair(fs: unknown, sandbox: unknown): Result<EnhancedProviderPair> {
  if (!isEnhancedProvider(fs, 'fs') || !isEnhancedProvider(sandbox, 'sandbox')) {
    return fail('provider-brand-mismatch', 'both Enhanced fs and sandbox providers must be branded with the plugin brand', {
      contract: 'TGT-LOCAL-AUTH',
      missing: ['composition.guard'],
      scope: 'host',
    })
  }
  const fsMeta = providerMeta(fs)!
  const sandboxMeta = providerMeta(sandbox)!
  if (fsMeta.boot !== sandboxMeta.boot || fsMeta.activation !== sandboxMeta.activation
    || fsMeta.generation !== sandboxMeta.generation || fsMeta.artifact !== sandboxMeta.artifact) {
    return fail('provider-brand-mismatch', 'Enhanced fs and sandbox providers do not share one boot reference and generation', {
      contract: 'TGT-LOCAL-AUTH',
      missing: ['composition.guard'],
      scope: 'host',
    })
  }
  return ok({
    fs: fs as object,
    sandbox: sandbox as object,
    boot: fsMeta.boot,
    activation: fsMeta.activation,
    generation: fsMeta.generation,
    artifact: fsMeta.artifact,
  })
}

export function enhancedBrandMeta(input: {
  boot: object
  activation: Id
  generation: U64
  artifact: Hash
}, kind: ProviderKind): BrandMeta {
  return { kind, ...input }
}
