import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { expect, it } from 'vitest'
import { authorityFixtureDirectory } from '../support/authority-host.ts'
import { createFixtureWorkspace } from '../support/temp-workspace.ts'
import { installCli } from '../support/managed-boot-fixture.ts'
import { createHash, randomUUID } from 'node:crypto'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { openInstalledSupervisor } from '../../src/production/launcher.ts'
import { readInstalledVersion } from '../../src/compat/dsh-version.ts'
import { asU64 } from '../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../support/node-ts.ts'

async function startFixture(base: string, variant: string, extra: string) {
  const artifact = sha256Hex('cli')
  const installed = await installCli(base, artifact)
  const { coreDigest } = installed.options.inspect()
  const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
  const context = {
    id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
    packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: 'fixture',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
    node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
    adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
  }
  const { stableJson, defaultDefinitions, defaultRequirements } =
    await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
  const requirements = defaultRequirements().filter((r: { operation: string }) =>
    ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree'].includes(r.operation) ||
    (dsh === '0.2.3-alpha.4' && r.operation === 'bash'))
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
    entry: fileURLToPath(new URL('../support/managed-tool-limits-child.ts', import.meta.url)),
    args: [base, variant, extra],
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

  return { supervisor: await openInstalledSupervisor(cold), version, dsh, confirm() { confirmed = true } }
}

const foreground = process.platform === 'darwin' && readInstalledVersion('@deepseek-ai/dsh-fs-sandbox') === '0.2.3-alpha.4'
it.each(['none', 'bash', 'write', 'invalid', 'changed', ...(foreground ? ['lost'] : [])])('checks installed tool limits (%s)', async variant => {
  const base = authorityFixtureDirectory('owner')
  let fixture: ReturnType<typeof createFixtureWorkspace> | undefined
  try {
    let extra = join(base, 'additional')
    if (process.platform === 'darwin' || process.env.DSH_AUTHORITY_FIXTURE_ROOT ||
      (process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true')) mkdirSync(extra, { mode: 0o700 })
    else {
      fixture = createFixtureWorkspace('limits')
      extra = realpathSync.native(fixture.workspace)
    }
    const { supervisor, version, dsh, confirm } = await startFixture(base, variant, extra)
    try {
      let child = supervisor.start()
      for (const mode of ['native', 'enhanced']) {
        const ready = await child.ready
        if (variant === 'lost') {
          expect(existsSync(join(base, 'lost-checked'))).toBe(true)
          expect(existsSync(join(base, 'primary', 'withdrawn'))).toBe(false)
          expect(ready).toBe(false)
          break
        }
        if (variant === 'changed') {
          expect(existsSync(join(base, 'changed'))).toBe(true)
          expect(ready).toBe(false)
          break
        }
        expect(ready).toBe(true)
        const file = (root: string, tool: string) => existsSync(join(root, mode + '-' + tool))
        expect(file(join(base, 'primary'), 'write')).toBe(true)
        expect(file(extra, 'write')).toBe(!['write', 'invalid'].includes(variant))
        if (process.platform === 'darwin' && dsh === '0.2.3-alpha.4') {
          expect(existsSync(join(base, 'primary', 'empty'))).toBe(true)
          expect(file(join(base, 'primary'), 'bash')).toBe(mode === 'enhanced')
          expect(file(extra, 'bash')).toBe(mode === 'enhanced' && !['bash', 'invalid'].includes(variant))
          expect(existsSync(join(base, 'outside'))).toBe(false)
          expect(existsSync(join(extra, 'native-read-only'))).toBe(false)
          if (mode === 'enhanced') {
            const shellAllowed = !['bash', 'invalid'].includes(variant)
            expect(existsSync(join(base, 'second', 'both'))).toBe(shellAllowed)
            expect(existsSync(join(base, 'second', 'mixed'))).toBe(shellAllowed)
            expect(existsSync(join(base, 'second', 'mixed-write'))).toBe(!['write', 'invalid'].includes(variant))
            expect(existsSync(join(extra, 'downgraded'))).toBe(false)
            expect(file(extra, 'downgraded')).toBe(false)
            expect(file(join(base, 'primary'), 'after')).toBe(true)
          }
        }
        if (mode === 'native') {
          confirm()
          const intent = await supervisor.request(child.run, version, Date.now() + 60_000)
          expect(await child.stop()).toBe(true)
          child = supervisor.start(intent)
        } else expect(await child.stop()).toBe(true)
      }
    } finally { await supervisor.close() }
  } finally {
    fixture?.dispose()
    rmSync(base, { recursive: true, force: true })
  }
}, 60_000)
