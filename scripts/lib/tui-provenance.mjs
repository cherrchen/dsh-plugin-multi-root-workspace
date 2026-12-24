/**
 * Trusted TUI npm provenance verification.
 *
 * The TUI 0.20.2 package is consumed from the public npm registry. Its
 * source pin (`cf77b3ee…`) is the development adaptation baseline and is not
 * the commit that published 0.20.2; the npm SLSA attestation identifies the
 * actual release source as tag `v0.20.2` at commit `55b33aea…`. This module
 * verifies the npm CLI's already-verified attestation output (produced by
 * `npm audit signatures --omit=optional --json --include-attestations`) and
 * extracts the exact release provenance record. Missing or mismatched
 * provenance never promotes a record; it stays fail-closed as
 * `SOURCE_MAPPING_UNVERIFIED`.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const TUI_PACKAGE_NAME = '@deepseek-harness-tui/dsh-tui'
export const TUI_VERSION = '0.20.2'
export const TUI_ADAPTATION_BASELINE = 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0'
export const TUI_RELEASE_COMMIT = '55b33aea793f34e3cab48a5579f3e7595031e72e'
export const TUI_RELEASE_REF = 'refs/tags/v0.20.2'
export const TUI_RELEASE_REPOSITORY = 'https://github.com/ccch1mneyyy/dsh-TUI'
export const TUI_NPM_INTEGRITY_SHA512 = '211118daf11dcf971d46b8a24878c2cac39fe79bbf791727ad711aad0227df6b7e3f87f10d945f8b18486f1c9d8a3d6d503219d3703fd92bb9f71156de3e880c'
export const TUI_PROVENANCE_PREDICATE = 'https://slsa.dev/provenance/v1'

function decodePayload(encoded) {
  try {
    return JSON.parse(Buffer.from(String(encoded ?? ''), 'base64').toString('utf8'))
  } catch {
    return undefined
  }
}

function sameRepository(value) {
  if (typeof value !== 'string') return false
  const normalized = value.replace(/^git\+/u, '').replace(/\.git$/u, '').replace(/\/$/u, '')
  return normalized === TUI_RELEASE_REPOSITORY.replace(/\/$/u, '')
}

/**
 * Validate npm audit signatures output and return the exact release provenance.
 * @param {unknown} raw - parsed or string npm audit signatures JSON.
 * @param {Readonly<{ expectedIntegrity?: string }>} [options]
 */
export function verifyTuiProvenance(raw, options = {}) {
  const reasons = []
  let output = raw
  if (typeof output === 'string') {
    try { output = JSON.parse(output) } catch { return { ok: false, reasons: ['npm audit signatures output is not valid JSON'] } }
  }
  if (output === null || typeof output !== 'object' || Array.isArray(output)) {
    return { ok: false, reasons: ['npm audit signatures output must be an object'] }
  }
  if (!Array.isArray(output.invalid) || output.invalid.length > 0) reasons.push('npm audit signatures reported invalid packages')
  if (!Array.isArray(output.missing) || output.missing.length > 0) reasons.push('npm audit signatures reported missing attestations')
  const verified = Array.isArray(output.verified) ? output.verified : []
  const entry = verified.find(item => item?.name === TUI_PACKAGE_NAME && item?.version === TUI_VERSION)
  if (entry === undefined) {
    reasons.push(`npm audit signatures did not verify ${TUI_PACKAGE_NAME}@${TUI_VERSION}`)
    return { ok: false, reasons }
  }
  if (entry.registry !== 'https://registry.npmjs.org/' && entry.registry !== 'https://registry.npmjs.org') {
    reasons.push(`unexpected npm registry ${JSON.stringify(entry.registry)}`)
  }
  const bundles = Array.isArray(entry.attestationBundles) ? entry.attestationBundles : []
  const slsa = bundles.find(bundle => bundle?.predicateType === TUI_PROVENANCE_PREDICATE)
  if (slsa === undefined) {
    reasons.push('npm attestation bundle has no SLSA provenance predicate')
    return { ok: false, reasons }
  }
  const payload = decodePayload(slsa.bundle?.dsseEnvelope?.payload)
  if (payload === undefined || payload === null || typeof payload !== 'object') {
    reasons.push('SLSA attestation payload is invalid')
    return { ok: false, reasons }
  }
  const subject = Array.isArray(payload.subject) ? payload.subject.find(item => {
    if (typeof item?.name !== 'string') return false
    try { return decodeURIComponent(item.name).includes(TUI_PACKAGE_NAME) } catch { return item.name.includes(TUI_PACKAGE_NAME) }
  }) : undefined
  const digest = subject?.digest?.sha512
  if (typeof digest !== 'string' || digest.length === 0) {
    reasons.push('SLSA attestation has no subject sha512')
  }
  let expectedHex = options.expectedIntegrity
  if (typeof expectedHex === 'string' && expectedHex.startsWith('sha512-')) {
    try {
      expectedHex = Buffer.from(expectedHex.slice('sha512-'.length), 'base64').toString('hex')
    } catch {
      expectedHex = undefined
    }
  }
  if (options.expectedIntegrity !== undefined && digest !== expectedHex) {
    reasons.push(`SLSA subject sha512 ${String(digest)} does not match measured TUI integrity`)
  }
  if (digest !== TUI_NPM_INTEGRITY_SHA512) {
    reasons.push('SLSA subject sha512 does not match the pinned 0.20.2 release integrity')
  }
  const workflow = payload.predicate?.buildDefinition?.externalParameters?.workflow
  if (workflow?.ref !== TUI_RELEASE_REF) reasons.push(`SLSA workflow ref ${JSON.stringify(workflow?.ref)} is not ${TUI_RELEASE_REF}`)
  if (!sameRepository(workflow?.repository)) reasons.push(`SLSA workflow repository ${JSON.stringify(workflow?.repository)} is not ${TUI_RELEASE_REPOSITORY}`)
  const dependency = Array.isArray(payload.predicate?.buildDefinition?.resolvedDependencies)
    ? payload.predicate.buildDefinition.resolvedDependencies.find(item => sameRepository(String(item?.uri ?? '').replace(/@.*$/u, '')))
    : undefined
  if (dependency === undefined) {
    reasons.push('SLSA provenance has no resolved git dependency for the TUI repository')
  } else {
    if (typeof dependency.uri !== 'string' || !dependency.uri.includes(TUI_RELEASE_REF)) {
      reasons.push(`SLSA git dependency uri ${JSON.stringify(dependency.uri)} is not ${TUI_RELEASE_REF}`)
    }
    if (dependency.digest?.gitCommit !== TUI_RELEASE_COMMIT) {
      reasons.push(`SLSA git commit ${JSON.stringify(dependency.digest?.gitCommit)} is not ${TUI_RELEASE_COMMIT}`)
    }
  }
  const source = {
    packageName: TUI_PACKAGE_NAME,
    version: TUI_VERSION,
    integrity: digest,
    sourceCommit: dependency?.digest?.gitCommit ?? null,
    sourceRef: workflow?.ref ?? null,
    repository: workflow?.repository ?? null,
    predicateType: slsa.predicateType,
    adaptationBaseline: TUI_ADAPTATION_BASELINE,
  }
  const provenanceDigest = createHash('sha256').update(JSON.stringify(source)).digest('hex')
  if (reasons.length > 0) return { ok: false, reasons }
  return {
    ok: true,
    reasons: [],
    provenance: Object.freeze({ ...source, provenanceDigest }),
  }
}

/** Parse a provenance file produced by scripts/ci/verify-tui-provenance.mjs. */
export function readTuiProvenanceFile(path, options = {}) {
  if (typeof path !== 'string' || path.trim() === '') return { ok: false, reasons: ['TUI provenance file path is missing'] }
  try {
    return verifyTuiProvenance(readFileSync(path, 'utf8'), options)
  } catch (error) {
    return { ok: false, reasons: [`TUI provenance file is unreadable: ${error instanceof Error ? error.message : String(error)}`] }
  }
}
