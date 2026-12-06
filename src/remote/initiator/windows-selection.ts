/**
 * Resolve the requested Windows SSH initiator preference into an effective
 * identity. The protected sidecar is read twice for a WSL selection — once
 * before and once after the runtime probe — so a selection that changed
 * while the probe ran is refused rather than published. Every refusal is a
 * fixed code and a fixed reason: no raw exception, stderr, or path leaves
 * the boundary.
 */
import { ManifestError } from '../manifest.ts'
import { loadWindowsInitiatorSelection, type WindowsInitiatorSelection } from '../personal/windows-initiator-selection.ts'
import { windowsPersonalStoreRefusalReason } from '../personal/windows-store-diagnostics.ts'
import { windowsInitiatorIdentitySchema, type WindowsInitiatorIdentity } from './identity.ts'
import { probeWslRuntime, WslRuntimeError, type WslRuntimeFacts } from './wsl-runtime.ts'
import { parseWslBridgePin, type WslBridgePin } from './wsl-deployment.ts'

/** Per-distribution Node/OpenSSH overrides from the trusted row. */
export interface WslRuntimePaths {
  readonly node: string
  readonly ssh: string
  readonly bridge?: WslBridgePin
}

/** The Host-minted deployment facts a protected record carries for one distribution. */
export interface WslDeploymentFacts {
  readonly id: string
  readonly treeSha256: string
  readonly node: string
  readonly ssh: string
}

/**
 * Merge the trusted profile rows with the Host's protected deployment
 * records into the effective per-distribution rows resolution consumes.
 *
 * A deployment record supplies the default runtime paths and the Bridge pin;
 * a trusted profile row overrides either field and may add a pin of its own.
 * A profile row without a `bridge` therefore keeps the Host-deployed pin
 * instead of silently erasing the deployment. The merge never grants
 * anything: every row is still re-probed, and a pin still has to ACK the
 * current manifest before the backend becomes wired.
 * @param config - `remoteEnvironments.wslRuntimePaths` from the trusted row.
 * @param deployments - protected deployment records keyed by exact distribution name.
 * @returns the effective rows keyed by exact distribution name.
 */
export function effectiveWslRuntimeRows(
  config: Readonly<Record<string, WslRuntimePaths>> | undefined,
  deployments: Readonly<Record<string, WslDeploymentFacts>>,
): Readonly<Record<string, WslRuntimePaths>> {
  const rows: Record<string, WslRuntimePaths> = {}
  for (const [distribution, deployment] of Object.entries(deployments)) {
    rows[distribution] = {
      node: deployment.node,
      ssh: deployment.ssh,
      bridge: { id: deployment.id, treeSha256: deployment.treeSha256 },
    }
  }
  for (const [distribution, row] of Object.entries(config ?? {})) {
    const deployed = rows[distribution]
    rows[distribution] = {
      node: row.node,
      ssh: row.ssh,
      ...(row.bridge !== undefined ? { bridge: row.bridge } : deployed?.bridge !== undefined ? { bridge: deployed.bridge } : {}),
    }
  }
  return rows
}

export type WindowsInitiatorResolution =
  | { readonly state: 'effective'; readonly revision: number; readonly identity: Readonly<WindowsInitiatorIdentity>; readonly facts?: WslRuntimeFacts; readonly pin?: WslBridgePin }
  | { readonly state: 'unset' }
  | { readonly state: 'refused'; readonly code: string; readonly reason: string; readonly diagnostic?: string }

interface WindowsInitiatorDeps {
  load(path: string): WindowsInitiatorSelection
  probe(selection: WslRuntimePaths & { readonly distribution: string }): Promise<Pick<WslRuntimeFacts, 'identity'>>
}

const refused = (code: string, reason: string, diagnostic?: string): WindowsInitiatorResolution =>
  ({ state: 'refused', code, reason, ...(diagnostic === undefined ? {} : { diagnostic }) })

const loadRefusal = (error: unknown): WindowsInitiatorResolution => {
  if (error instanceof ManifestError) {
    if (error.code === 'invalid-manifest') return refused('invalid-manifest', 'the Windows SSH initiator selection is malformed', error.diagnostic)
    if (error.code === 'manifest-untrusted') {
      const diagnostic = error.diagnostic
      const reason = windowsPersonalStoreRefusalReason(diagnostic)
        ?? 'the Windows SSH initiator selection is not inside a protected personal store'
      return refused('manifest-untrusted', reason, diagnostic)
    }
    if (error.code === 'personal-config-conflict') return refused('personal-config-conflict', 'the Windows SSH initiator selection is busy or changed during the read; retry', error.diagnostic)
  }
  return refused('manifest-unreadable', 'the Windows SSH initiator selection could not be read')
}

const WSL_REASONS = {
  'wsl-probe-unavailable': 'the WSL runtime preflight is unavailable on this host',
  'wsl-distribution-unavailable': 'the selected WSL distribution is not installed',
  'wsl-runtime-probe-failed': 'the selected WSL distribution could not run the runtime probe',
  'wsl-runtime-invalid': 'the selected WSL distribution did not report a valid Linux runtime',
  'wsl-runtime-incompatible': 'the selected WSL distribution does not provide a supported Linux runtime',
} as const satisfies Readonly<Record<WslRuntimeError['code'], string>>

const wslRefusal = (error: unknown): WindowsInitiatorResolution => {
  if (error instanceof WslRuntimeError) return refused(error.code, WSL_REASONS[error.code])
  return refused('wsl-runtime-probe-failed', WSL_REASONS['wsl-runtime-probe-failed'])
}

/**
 * Resolve the protected sidecar selection for `path` into an effective
 * identity. `windows-openssh` resolves immediately — it never spawns or
 * checks a runtime. A WSL choice is probed only inside the exact named
 * distribution (never a default or a fallback), then the sidecar is
 * re-read: a changed revision or selection refuses `personal-config-conflict`
 * so a superseded probe is never published.
 * @param observe - called once with the requested record after the first successful read.
 */
export async function resolveWindowsInitiator(
  path: string | undefined,
  wslRuntimePaths?: Readonly<Record<string, WslRuntimePaths>>,
  observe?: (requested: WindowsInitiatorSelection) => void,
  deps: WindowsInitiatorDeps = { load: loadWindowsInitiatorSelection, probe: probeWslRuntime },
): Promise<WindowsInitiatorResolution> {
  if (typeof path !== 'string' || path.trim() === '') {
    return refused('manifest-untrusted', 'the Windows SSH initiator requires a protected personal store', 'store-invalid-path')
  }
  let requested: WindowsInitiatorSelection
  try {
    requested = deps.load(path)
  } catch (error) {
    return loadRefusal(error)
  }
  observe?.(requested)
  const selection = requested.selection
  if (selection === null) return { state: 'unset' }
  if (selection.kind === 'windows-openssh') {
    return { state: 'effective', revision: requested.revision, identity: Object.freeze({ kind: 'windows-openssh' as const }) }
  }
  const distribution = selection.distribution
  if (wslRuntimePaths !== undefined && (wslRuntimePaths === null || typeof wslRuntimePaths !== 'object' || Array.isArray(wslRuntimePaths))) {
    return refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
  }
  const paths = wslRuntimePaths !== undefined && Object.hasOwn(wslRuntimePaths, distribution)
    ? wslRuntimePaths[distribution]
    : { node: '/usr/bin/node', ssh: '/usr/bin/ssh' }
  const node = paths?.node
  const ssh = paths?.ssh
  const bridge = paths?.bridge
  let result: WindowsInitiatorResolution | undefined
  let pin: WslBridgePin | undefined
  try {
    pin = bridge === undefined ? undefined : parseWslBridgePin(bridge)
  } catch {
    result = refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
  }
  if (result === undefined && (typeof node !== 'string' || typeof ssh !== 'string')) {
    result = refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
  } else if (result === undefined) {
    try {
      const facts = await deps.probe({ node: node!, ssh: ssh!, distribution })
      const identity = windowsInitiatorIdentitySchema.safeParse(facts.identity)
      if (!identity.success || identity.data.kind !== 'wsl' || identity.data.distribution !== distribution) {
        result = refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
      } else {
        const full = typeof (facts as Partial<WslRuntimeFacts>).arch === 'string' && typeof (facts as Partial<WslRuntimeFacts>).uid === 'number'
          && typeof (facts as Partial<WslRuntimeFacts>).home === 'string' && typeof (facts as Partial<WslRuntimeFacts>).node === 'string'
          && typeof (facts as Partial<WslRuntimeFacts>).version === 'string' && typeof (facts as Partial<WslRuntimeFacts>).ssh === 'string'
          && typeof (facts as Partial<WslRuntimeFacts>).sshVersion === 'string' && typeof (facts as Partial<WslRuntimeFacts>).kernel === 'string'
          ? facts as WslRuntimeFacts : undefined
        if (pin !== undefined && full === undefined) {
          result = refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
        } else {
          result = { state: 'effective', revision: requested.revision, identity: Object.freeze(identity.data), ...(full === undefined ? {} : { facts: full }), ...(pin === undefined ? {} : { pin }) }
        }
      }
    } catch (error) {
      result = wslRefusal(error)
    }
  }
  // The probe awaited: the sidecar may have moved. Re-read and refuse a
  // superseded record — including a same-choice CAS rewrite (ABA) — before
  // anything downstream can publish the stale resolution. An unsafe re-read
  // overrides the probe result entirely.
  let current: WindowsInitiatorSelection
  try {
    current = deps.load(path)
  } catch (error) {
    return loadRefusal(error)
  }
  if (current.revision !== requested.revision || current.selection?.kind !== 'wsl' || current.selection.distribution !== distribution) {
    return refused('personal-config-conflict', 'the Windows SSH initiator selection changed during resolution; reload and retry')
  }
  return result ?? refused('wsl-runtime-invalid', WSL_REASONS['wsl-runtime-invalid'])
}
