import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { FeatureCompositionOptions, ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { DEFAULT_PROVIDER_BRAND, DEFAULT_REQUIRED_SSH_PACKAGES } from '@dsh-plugin-multi-root-workspace/features/remote'
import { SUPPORTED_DSH_RELEASES, SUPPORTED_SSH_RELEASES } from '../compat/dsh-version.ts'
import { inspectSshProfile } from '../compat/ssh-profile.ts'
import type { RemoteLease } from './managed-remote-deployment.ts'

/** The installer supplies deployment facts. Only the running Host can attest
 * the original provider pair, tool guard and startup SSH package resolution. */
export function supervisedRemoteInput(
  ctx: Context,
  profile: ManagedHost['profile'],
  release: string,
  lease: RemoteLease,
  servicesCurrent: () => boolean,
): FeatureCompositionOptions['supervisedRemoteFiles'] {
  const reject = () => { lease.revoke(); return undefined }
  try {
    const proof = lease.read()
    if (!proof || !servicesCurrent()) return reject()
    const { gate, view } = inspectSshProfile(ctx)
    if (view.code !== 'ready' || gate?.status !== 'eligible' || gate.release !== release ||
      !gate.locations || !DEFAULT_REQUIRED_SSH_PACKAGES.every(name => gate.locations?.[name])) return reject()
    const manifest: unknown = JSON.parse(proof.manifest)
    const current = () => {
      try {
        if (lease.current() && servicesCurrent()) {
          const live = inspectSshProfile(ctx)
          if (live.view.code === 'ready' && isDeepStrictEqual(live.gate, gate) &&
            servicesCurrent() && lease.current()) return true
        }
      } catch { /* revoke this generation */ }
      lease.revoke()
      return false
    }
    if (!current()) return
    return Object.freeze({
      store: Object.freeze({ load: () => lease.store.load() }),
      signal: lease.signal,
      manifest,
      environment: Object.freeze({
        sshRelease: release, supportedSshReleases: SUPPORTED_SSH_RELEASES,
        supportedDshReleases: SUPPORTED_DSH_RELEASES, platform: process.platform,
        packages: Object.freeze(view.packages.filter(p => p.state === 'installed').map(p => p.name)),
        requiredSshPackages: DEFAULT_REQUIRED_SSH_PACKAGES,
        providerBrand: DEFAULT_PROVIDER_BRAND,
        deploymentVerified: proof.deploymentVerified, controlPlaneReady: proof.controlPlaneReady,
      }),
      current: (candidate: ManagedHost['profile'], version: string) =>
        candidate === profile && version === proof.version && current(),
      enabled: () => lease.read()?.enabled === true,
      riskConfirmed: () => lease.read()?.riskConfirmed === true,
    })
  } catch { return reject() }
}
