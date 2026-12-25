/** Verify the runtime Profile directory independently of the installation's stored binding. */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { fail, LocalReferenceTable, ok, type Budget, type Hash, type Id, type Profile, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, physicalAnchorDigest, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'

export type ProfileReservation = Readonly<{ profile: Profile; locator: Hash; operation: Id }>

/** The launcher supplies the lexical directory. Neither cwd nor the display name is an identity. */
export async function inspectProfileDirectory(dir: string, budget: Budget): Promise<Result<{ locator: Hash; anchor: Hash }>> {
  if (!isAbsolute(dir) || !isLosslessText(dir) || dir.includes('\0')) return fail('profile-mismatch', 'invalid Profile directory')
  const locator = sha256Hex(canonicalJson({ version: 'profile-locator-v1', platform: process.platform, dir }))
  const candidates = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: reference => candidates.resolve(reference) })
  const pinned = await physical.pin(candidates.bind(dir), budget)
  if (!pinned.ok) return pinned
  try {
    const anchor = physicalAnchorDigest(pinned.value.anchor)
    const matched = physical.compare(pinned.value, anchor)
    if (!matched.ok) return matched
    if (matched.value !== 'same') return fail('profile-mismatch', 'unproven Profile anchor')
    return ok({ locator, anchor })
  } finally { await pinned.value.dispose() }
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
