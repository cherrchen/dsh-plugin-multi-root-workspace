/** Verify the runtime Profile directory independently of the installation's stored binding. */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { fail, LocalReferenceTable, ok, type Budget, type Hash, type Id, type Profile, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, physicalAnchorDigest, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'

export type ProfileReservation = Readonly<{ profile: Profile; locator: Hash; operation: Id }>

// Private installation resources. A failed release may have consumed the
// handle already. Report each stage once without exposing native path text.
export async function withInstallationResources<T extends Result<unknown> | undefined>(
  work: (own: (stage: string, handle: { dispose(): Promise<void> }) => void) => T | Promise<T>,
): Promise<T> {
  const resources: Array<{ stage: string; handle: { dispose(): Promise<void> } }> = []
  let outcome: { result: T } | { error: unknown }
  try {
    outcome = { result: await work((stage, handle) => resources.push({ stage, handle })) }
  } catch (error) {
    outcome = { error }
  }
  const failures: unknown[] = []
  for (const { stage, handle } of resources.reverse()) {
    try { await handle.dispose() } catch { failures.push(new Error(stage + ' disposal failed')) }
  }
  if (failures.length) {
    if ('error' in outcome) failures.unshift(outcome.error)
    else {
      const { result } = outcome
      if (result && !result.ok) failures.unshift(new Error(result.error.code))
    }
    throw new AggregateError(failures, 'retirement-incomplete', { cause: failures[0] })
  }
  if ('error' in outcome) throw outcome.error
  return outcome.result
}

/** The launcher supplies the lexical directory. Neither cwd nor the display name is an identity. */
export async function inspectProfileDirectory(dir: string, budget: Budget): Promise<Result<{ locator: Hash; anchor: Hash }>> {
  if (!isAbsolute(dir) || !isLosslessText(dir) || dir.includes('\0')) return fail('profile-mismatch', 'invalid Profile directory')
  const locator = sha256Hex(canonicalJson({ version: 'profile-locator-v1', platform: process.platform, dir }))
  const candidates = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: reference => candidates.resolve(reference) })
  const pinned = await physical.pin(candidates.bind(dir), budget)
  if (!pinned.ok) return pinned
  return withInstallationResources(own => {
    own('Profile', pinned.value)
    const anchor = physicalAnchorDigest(pinned.value.anchor)
    const matched = physical.compare(pinned.value, anchor)
    if (!matched.ok) return matched
    if (matched.value !== 'same') return fail('profile-mismatch', 'unproven Profile anchor')
    return ok({ locator, anchor })
  })
}

/** Build the installer plan. Persist this exact plan before attempting provisioning. */
export async function planProfileInstallation(dir: string, budget: Budget): Promise<Result<ProfileReservation>> {
  const observed = await inspectProfileDirectory(dir, budget)
  if (!observed.ok) return observed
  return ok({
    operation: randomUUID() as Id,
    locator: observed.value.locator,
    profile: {
      id: randomUUID() as Id, store: randomUUID() as Profile['store'], anchor: observed.value.anchor,
      bindingEpoch: '1' as Profile['bindingEpoch'], run: randomUUID() as Id,
    },
  })
}
