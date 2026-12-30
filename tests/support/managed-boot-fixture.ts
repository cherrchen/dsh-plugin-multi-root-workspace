import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { bootMedia } from '../support/managed-boot-media.ts'
import { ensureWindowsUserOwner } from '../support/windows.ts'
import { installProfile, openInstalledSupervisor } from '../../src/production/launcher.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { asHash, asId, asU64 } from '../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'

const install = asHash('1'.repeat(64))
const coreDigest = asHash('2'.repeat(64))
const overlayDigest = asHash('3'.repeat(64))
export async function installCli(base: string, artifact: ReturnType<typeof asHash>) {
  ensureWindowsUserOwner()
  const dir = join(base, 'primary')
  const endpointDirectory = join(base, 'ipc')
  const legacy = join(base, 'legacy')
  const root = join(base, 'store')
  for (const path of [dir, endpointDirectory, legacy]) mkdirSync(path, { mode: 0o700 })
  const ctx = new Context()
  ctx.provide('profileContext', { dir } as never)
  const options = {
    host: 'cli' as const, dir, root, legacyRoot: legacy, endpointDirectory, maxAdditionalRoots: 2,
    config: sha256Hex('config'), health: sha256Hex('health'),
    budget: { signal: AbortSignal.timeout(60_000), deadlineMonoMs: performance.now() + 60_000 },
    inspect: () => ({ install, coreDigest, overlayDigest, artifact, exclusion: sha256Hex('controlled') }),
    authorize: ({ operation }: { operation: ReturnType<typeof asId> }) => ({
      kind: 'fresh' as const, operation, verifyNoLegacy: () => true,
    }),
  }
  const { reservation: plan } = await installProfile(ctx, options)
  return { options, plan, root, legacy, endpointDirectory }
}

export async function supervisedBootFixture(base: string, variant: string, media?: Awaited<ReturnType<typeof bootMedia>>, extra?: string) {
  const artifact = media ? asHash(media.sha256) : sha256Hex('cli')
  const installed = await installCli(base, artifact)
  const { plan, root } = installed
  const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
  const context = {
    id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
    packageName: media?.name ?? '@dsh-electron/dsh-plugin-multi-root-workspace', version: media?.version ?? 'fixture',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
    node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
    adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
  }
  const { stableJson, defaultDefinitions, defaultRequirements } =
    await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
  const requirements = defaultRequirements().filter((r: { operation: string }) =>
    ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree'].includes(r.operation) ||
    (variant === 'success' && r.operation === 'bash') ||
    ((variant === 'file-effects' || variant === 'file-cancel') && r.operation === 'move'))
  const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
    requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
    requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
  const caps = definitions.map((def: { id: string }) => def.id) as string[]
  const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
    caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
  const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
    rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
  const overlay = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('overlay') }
  catalog.contexts.push(overlay)
  proof.contexts.push(overlay.id)
  for (const rule of catalog.rules) rule.contexts.push(overlay.id)
  const bytes: string = stableJson(catalog)
  const evidencePin = { packageName: context.packageName, version: context.version, dsh,
    provider: context.provider, runtime: context.runtime, adapter: context.adapter,
    catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
  const version = asU64('3')
  let confirmed = false
  const launch = {
    entry: fileURLToPath(new URL('../support/managed-boot-child.ts', import.meta.url)),
    args: [base, variant, ...(extra ? [extra] : []), ...(media ? [media.url, media.expected] : [])],
    execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
    confirm: async () => true,
    readVerifiedCatalog: () => bytes,
  }
  const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
    content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
  const cold = {
    desiredEnhancedVersion: () => version,
    confirmRestart: async () => confirmed,
    ...installed.options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
    inspect: () => ({ ...installed.options.inspect(), evidencePin, program,
      enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
        certification: sha256Hex(canonicalJson(overlay)) } }),
    readVerifiedCatalog: launch.readVerifiedCatalog,
  }

  const supervisor = media && variant.startsWith('port-')
    ? await media.open(cold, plan)
    : await openInstalledSupervisor(cold)
  return { supervisor, plan, root, dsh, version, confirm() { confirmed = true } }
}
