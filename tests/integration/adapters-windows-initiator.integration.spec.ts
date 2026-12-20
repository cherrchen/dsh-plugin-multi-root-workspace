import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createWindowsInitiatorPorts,
  type WindowsInitiatorDeploymentRecord,
  type WindowsInitiatorDeploymentSpec,
  type WindowsInitiatorSelectionSpec,
} from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import { createWindowsInitiatorManager } from '@dsh-plugin-multi-root-workspace/features/remote'
import { ok, type Hash, type Id } from '@dsh-plugin-multi-root-workspace/application/ports'

function selectionId(prefix = 'native'): Id {
  return `${prefix}-${randomBytes(8).toString('hex')}` as Id
}

function memoryDeploymentStore() {
  let version = 0
  let records: readonly WindowsInitiatorDeploymentRecord[] = []
  return {
    async load() {
      return ok({ version, records })
    },
    async compareAndSwap(expectedVersion: number, next: readonly WindowsInitiatorDeploymentRecord[]) {
      if (expectedVersion !== version) {
        return { ok: false as const, error: { code: 'revision-conflict', message: 'stale journal' } }
      }
      version += 1
      records = [...next]
      return ok({ version, records })
    },
  }
}

function sha256Text(value: string): Hash {
  return createHash('sha256').update(value).digest('hex') as Hash
}

function normalizedSelection(selection: WindowsInitiatorSelectionSpec) {
  return selection.kind === 'wsl-bridge'
    ? { kind: selection.kind, distribution: selection.distribution, user: selection.user ?? null }
    : { kind: selection.kind }
}

function deploymentEvidenceOf(input: Readonly<{
  selectionId: Id
  selection: WindowsInitiatorSelectionSpec
  deploymentId: Id
  pins: readonly string[]
  treeDigest: Hash
}>): Hash {
  return sha256Text(JSON.stringify({
    selectionId: input.selectionId,
    selection: normalizedSelection(input.selection),
    deploymentId: input.deploymentId,
    pins: [...input.pins],
    treeDigest: input.treeDigest,
  }))
}

function proofDigestOf(input: Readonly<{
  selectionId: Id
  selection: WindowsInitiatorSelectionSpec
  deploymentId: Id
  evidenceDigest: Hash
  treeDigest: Hash
  pins: readonly string[]
  phase: 'prepare' | 'confirm'
}>): Hash {
  return sha256Text(JSON.stringify({
    selectionId: input.selectionId,
    selection: normalizedSelection(input.selection),
    deploymentId: input.deploymentId,
    evidenceDigest: input.evidenceDigest,
    treeDigest: input.treeDigest,
    pins: [...input.pins],
    phase: input.phase,
  }))
}

function createHelperArtifact() {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'mrw-win-helper-')))
  const path = join(directory, 'host-helper.exe')
  writeFileSync(path, 'dsh-windows-host-helper-fixture')
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex') as Hash
  return {
    path,
    sha256,
    dispose() {
      rmSync(directory, { recursive: true, force: true })
    },
  }
}

describe('production Windows initiator ports', () => {
  it('fails closed on non-Windows hosts and unavailable Windows runtime evidence', async () => {
    const ports = createWindowsInitiatorPorts({ platform: 'darwin' })
    const probed = await ports.probe({ platform: 'darwin' })
    expect(probed).toEqual(ok({ windowsOpenssh: false, wsl: false, trusted: [] }))

    const id = selectionId()
    expect(await ports.deploy({
      selectionId: id,
      selection: { kind: 'windows-openssh' },
      version: 0,
    })).toMatchObject({ ok: false, error: { code: 'windows-initiator-unavailable' } })
    const deployment = {
      selectionId: id,
      deploymentId: `win-${'a'.repeat(32)}` as Id,
      pins: ['kind=windows-openssh', `helper=${'b'.repeat(64)}`],
      treeDigest: 'c'.repeat(64) as never,
      evidenceDigest: 'd'.repeat(64) as never,
    }
    expect(await ports.prove({
      selectionId: id,
      selection: { kind: 'windows-openssh' },
      deployment,
      phase: 'confirm',
    })).toMatchObject({ ok: false, error: { code: 'windows-initiator-unavailable' } })
    expect(await ports.record({
      selectionId: id,
      selection: { kind: 'windows-openssh' },
      deployment,
      proof: {
        selectionId: id,
        proofDigest: 'e'.repeat(64) as never,
        proven: true,
        deploymentId: deployment.deploymentId,
        evidenceDigest: deployment.evidenceDigest,
        treeDigest: deployment.treeDigest,
        phase: 'confirm',
      },
    })).toMatchObject({ ok: false, error: { code: 'windows-initiator-unavailable' } })

    const manager = createWindowsInitiatorManager({ ports, platform: 'darwin' })
    const resolved = await manager.resolveSelection({ kind: 'windows-openssh' })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.error.code).toBe('windows-initiator-unavailable')
    const wsl = await manager.resolveSelection({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(wsl.ok).toBe(false)
    if (!wsl.ok) expect(wsl.error.code).toBe('windows-initiator-unavailable')
  })

  it('rejects malformed, duplicate, mismatched and tampered deployment evidence before touching OS artifacts', async () => {
    const ports = createWindowsInitiatorPorts({ platform: 'win32', deploymentStore: memoryDeploymentStore() })
    const id = selectionId('reject-deploy')
    const selection: WindowsInitiatorSelectionSpec = { kind: 'windows-openssh' }
    const deploymentId = `win-${'a'.repeat(32)}` as Id
    const pins = ['kind=windows-openssh', `helper=${'b'.repeat(64)}`, 'helper-protocol=3']
    const treeDigest = sha256Text(pins.join('|'))
    const evidenceDigest = deploymentEvidenceOf({ selectionId: id, selection, deploymentId, pins, treeDigest })
    const deployment: WindowsInitiatorDeploymentSpec = { selectionId: id, deploymentId, pins, treeDigest, evidenceDigest }
    const prove = (overrides: Partial<WindowsInitiatorDeploymentSpec> = {}, requested: WindowsInitiatorSelectionSpec = selection) =>
      ports.prove({ selectionId: id, selection: requested, deployment: { ...deployment, ...overrides }, phase: 'confirm' })

    expect(await prove({ pins: ['kind=windows-openssh', 'malformed-pin', 'helper-protocol=3'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ pins: ['kind=windows-openssh', 'helper digest', 'helper-protocol=3'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ pins: ['kind=windows-openssh', 7 as never, 'helper-protocol=3'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ pins: ['kind=windows-openssh', 'kind=windows-openssh', 'helper-protocol=3'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ pins: ['kind=wsl-bridge', 'distribution=Ubuntu'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({}, { kind: 'wsl-bridge', distribution: 'Ubuntu' }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ treeDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ evidenceDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ deploymentId: '' as Id }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    const wrongDeploymentId = `win-${'b'.repeat(32)}` as Id
    expect(await prove({
      deploymentId: wrongDeploymentId,
      evidenceDigest: deploymentEvidenceOf({ selectionId: id, selection, deploymentId: wrongDeploymentId, pins, treeDigest }),
    })).toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await prove({ selectionId: selectionId('other') as Id }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
  })

  it('rejects tampered proofs on record and fails closed without a deployment store', async () => {
    const id = selectionId('reject-record')
    const selection: WindowsInitiatorSelectionSpec = { kind: 'windows-openssh' }
    const deploymentId = `win-${'a'.repeat(32)}` as Id
    const pins = ['kind=windows-openssh', `helper=${'b'.repeat(64)}`, 'helper-protocol=3']
    const treeDigest = sha256Text(pins.join('|'))
    const evidenceDigest = deploymentEvidenceOf({ selectionId: id, selection, deploymentId, pins, treeDigest })
    const deployment: WindowsInitiatorDeploymentSpec = { selectionId: id, deploymentId, pins, treeDigest, evidenceDigest }
    const confirmDigest = proofDigestOf({
      selectionId: id, selection, deploymentId, evidenceDigest, treeDigest, pins, phase: 'confirm',
    })
    const proof = {
      selectionId: id,
      proofDigest: confirmDigest,
      proven: true as const,
      deploymentId,
      evidenceDigest,
      treeDigest,
      phase: 'confirm' as const,
    }

    const ports = createWindowsInitiatorPorts({ platform: 'win32', deploymentStore: memoryDeploymentStore() })
    const record = (proofOverrides: Partial<typeof proof> = {}, deploymentOverrides: Partial<WindowsInitiatorDeploymentSpec> = {}) =>
      ports.record({
        selectionId: id,
        selection,
        deployment: { ...deployment, ...deploymentOverrides },
        proof: { ...proof, ...proofOverrides },
      })

    expect(await record({ proofDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({ phase: 'prepare' as never }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({ deploymentId: `win-${'b'.repeat(32)}` as Id }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({ evidenceDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({ treeDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({ selectionId: selectionId('other') }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({}, { pins: ['kind=windows-openssh', 'malformed-pin', 'helper-protocol=3'] }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({}, { treeDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    expect(await record({}, { evidenceDigest: '0'.repeat(64) as Hash }))
      .toMatchObject({ ok: false, error: { code: 'proof-failed' } })

    const withoutStore = createWindowsInitiatorPorts({ platform: 'win32' })
    await expect(withoutStore.record({
      selectionId: id,
      selection,
      deployment,
      proof,
    })).resolves.toMatchObject({ ok: false, error: { code: 'deployment-failed' } })
  })

  it.runIf(process.platform === 'win32')('verifies fixed System32 OpenSSH and Host Helper digests on native Windows', async () => {
    const artifact = createHelperArtifact()
    try {
      const ports = createWindowsInitiatorPorts({
        helper: { path: artifact.path, sha256: artifact.sha256, protocol: 3 },
        deploymentStore: memoryDeploymentStore(),
      })
      const probed = await ports.probe({ platform: 'win32' })
      expect(probed.ok, probed.ok ? '' : probed.error.message).toBe(true)
      if (!probed.ok) return
      expect(probed.value.windowsOpenssh, 'System32 OpenSSH or the Host Helper artifact is unavailable').toBe(true)

      const selection: WindowsInitiatorSelectionSpec = { kind: 'windows-openssh' }
      const id = selectionId('native-b')
      const prepared = await ports.deploy({
        selectionId: id,
        selection,
        version: 0,
      })
      expect(prepared.ok, prepared.ok ? '' : prepared.error.message).toBe(true)
      if (!prepared.ok) return
      const deployment = prepared.value
      expect(deployment.pins).toEqual(expect.arrayContaining([
        'kind=windows-openssh',
        `helper=${artifact.sha256}`,
        'helper-protocol=3',
        expect.stringMatching(/^openssh:ssh=[0-9a-f]{64}$/u),
        expect.stringMatching(/^openssh:ssh-keygen=[0-9a-f]{64}$/u),
        expect.stringMatching(/^openssh:ssh-keyscan=[0-9a-f]{64}$/u),
      ]))

      const prepareProof = await ports.prove({ selectionId: id, selection, deployment, phase: 'prepare' })
      expect(prepareProof.ok, prepareProof.ok ? '' : prepareProof.error.message).toBe(true)
      if (!prepareProof.ok) return
      expect(prepareProof.value.phase).toBe('prepare')
      expect(prepareProof.value.proofDigest).toMatch(/^[0-9a-f]{64}$/u)
      const confirmProof = await ports.prove({ selectionId: id, selection, deployment, phase: 'confirm' })
      expect(confirmProof.ok, confirmProof.ok ? '' : confirmProof.error.message).toBe(true)
      if (!confirmProof.ok) return
      expect(confirmProof.value.phase).toBe('confirm')
      expect(confirmProof.value.proofDigest).toMatch(/^[0-9a-f]{64}$/u)
      expect(await ports.record({
        selectionId: id,
        selection,
        deployment,
        proof: confirmProof.value,
      })).toEqual(ok({ recorded: true }))

      const tamperedPins = [...deployment.pins]
      const pinIndex = tamperedPins.findIndex(pin => pin.startsWith('openssh:ssh='))
      expect(pinIndex).toBeGreaterThanOrEqual(0)
      tamperedPins[pinIndex] = `openssh:ssh=${'0'.repeat(64)}`
      const tamperedTree = sha256Text(tamperedPins.join('|'))
      const tamperedPinDeployment: WindowsInitiatorDeploymentSpec = {
        ...deployment,
        pins: tamperedPins,
        treeDigest: tamperedTree,
        evidenceDigest: deploymentEvidenceOf({
          selectionId: id,
          selection,
          deploymentId: deployment.deploymentId,
          pins: tamperedPins,
          treeDigest: tamperedTree,
        }),
      }
      expect(await ports.prove({ selectionId: id, selection, deployment: tamperedPinDeployment, phase: 'confirm' }))
        .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
      expect(await ports.prove({
        selectionId: id,
        selection,
        deployment: { ...deployment, treeDigest: '0'.repeat(64) as Hash },
        phase: 'confirm',
      })).toMatchObject({ ok: false, error: { code: 'proof-failed' } })
      expect(await ports.prove({
        selectionId: id,
        selection,
        deployment: { ...deployment, evidenceDigest: '0'.repeat(64) as Hash },
        phase: 'confirm',
      })).toMatchObject({ ok: false, error: { code: 'proof-failed' } })
      const wrongDeploymentId = `win-${'0'.repeat(32)}` as Id
      expect(await ports.prove({
        selectionId: id,
        selection,
        deployment: {
          ...deployment,
          deploymentId: wrongDeploymentId,
          evidenceDigest: deploymentEvidenceOf({
            selectionId: id,
            selection,
            deploymentId: wrongDeploymentId,
            pins: deployment.pins,
            treeDigest: deployment.treeDigest,
          }),
        },
        phase: 'confirm',
      })).toMatchObject({ ok: false, error: { code: 'proof-failed' } })

      writeFileSync(artifact.path, 'drifted-windows-host-helper-fixture')
      expect(await ports.prove({ selectionId: id, selection, deployment, phase: 'confirm' }))
        .toMatchObject({ ok: false, error: { code: 'proof-failed' } })
    } finally {
      artifact.dispose()
    }
  })

  it.runIf(process.platform === 'win32')('enumerates trusted WSL distributions and fails closed for missing distributions on native Windows', async () => {
    const artifact = createHelperArtifact()
    try {
      const ports = createWindowsInitiatorPorts({
        helper: { path: artifact.path, sha256: artifact.sha256, protocol: 3 },
      })
      const probed = await ports.probe({ platform: 'win32' })
      expect(probed.ok, probed.ok ? '' : probed.error.message).toBe(true)
      if (!probed.ok) return
      const wslEntries = probed.value.trusted.filter(
        (entry): entry is Extract<WindowsInitiatorSelectionSpec, { kind: 'wsl-bridge' }> => entry.kind === 'wsl-bridge',
      )
      expect(probed.value.wsl).toBe(wslEntries.length > 0)
      for (const entry of wslEntries) {
        expect(entry.distribution).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)
        expect(entry.distribution).not.toMatch(/^(?:docker-desktop(?:-data)?|rancher-desktop(?:-data)?|podman-machine(?:-.*)?)$/iu)
      }

      const missing = `DshMissing${randomBytes(4).toString('hex')}`
      expect(wslEntries.some(entry => entry.distribution === missing)).toBe(false)
      const selection: WindowsInitiatorSelectionSpec = { kind: 'wsl-bridge', distribution: missing }
      expect(await ports.deploy({
        selectionId: selectionId('native-c'),
        selection,
        version: 0,
      })).toMatchObject({ ok: false, error: { code: 'deployment-failed' } })

      let deployCalls = 0
      const manager = createWindowsInitiatorManager({
        ports: {
          probe: request => ports.probe(request),
          deploy: request => {
            deployCalls += 1
            return ports.deploy(request)
          },
          prove: request => ports.prove(request),
          record: request => ports.record(request),
        },
        platform: 'win32',
        wslEnabled: true,
        wslDeploymentAcked: true,
        bridgeSupported: true,
      })
      const missingResolved = await manager.resolveSelection({ kind: 'wsl-bridge', distribution: missing })
      expect(missingResolved.ok).toBe(false)
      if (!missingResolved.ok) {
        expect(missingResolved.error.code).toBe(probed.value.wsl ? 'initiator-not-installed' : 'windows-initiator-deferred')
      }
      expect(deployCalls).toBe(0)

      if (wslEntries.length > 0) {
        const entry = wslEntries[0]!
        const resolved = await manager.resolveSelection(entry)
        expect(resolved.ok, resolved.ok ? '' : resolved.error.message).toBe(true)
        if (resolved.ok) expect(resolved.value).toEqual(entry)
        expect(deployCalls).toBe(0)
      }
    } finally {
      artifact.dispose()
    }
  })
})
