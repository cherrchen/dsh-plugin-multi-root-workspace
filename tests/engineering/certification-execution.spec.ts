import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { persistCertificationRecord } from '../../scripts/lib/certification.mjs'
import {
  normalizeVersion,
  redactText,
  redactUrl,
  runBounded,
  runCertifyHost,
  startSupervisedProcess,
  supplementalBackendProof,
  validateArtifact,
} from '../../scripts/lib/certification-execution.mjs'
import { verifyInstalledPlugin, parseWebEntryUrl } from '../../scripts/lib/certification-drivers/web.mjs'
import { evaluateDumpConfig, verifyCliInstalledPlugin } from '../../scripts/lib/certification-drivers/cli.mjs'
import {
  extractLastJsonObject,
  laneReport,
  runArtifactLanes,
  main as runCertificationMain,
  validateLanes,
} from '../../scripts/run-certification.mjs'
import { main as certifyHostMain } from '../../scripts/certify-host.mjs'

const SCOPED = '@dsh-electron/dsh-plugin-multi-root-workspace'
const ALIAS = 'dsh-plugin-multi-root-workspace'
const HASH = (char: string) => char.repeat(64)
const VERSION = '1.0.0'
const DSH_VERSION = '0.2.2-rc.5'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function scratch(prefix = 'cert-exec-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.fill(0x20, 148, 156)
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  return header
}

function createTgz(packageJson: Record<string, unknown>): Buffer {
  const content = Buffer.from(`${JSON.stringify(packageJson)}\n`, 'utf8')
  const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512)
  content.copy(padded)
  return gzipSync(Buffer.concat([tarHeader('package/package.json', content.length), padded, Buffer.alloc(1024)]))
}

function initGit(root: string): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Initialize fixture')
}

interface FixtureOptions {
  dirty?: boolean
  noRuntime?: boolean
  wrongHash?: boolean
  target?: Record<string, unknown>
  requirements?: Record<string, unknown>[]
}

function certificationFixture(options: FixtureOptions = {}) {
  const root = scratch()
  const platform = process.platform
  const target = options.target ?? {
    id: 'CT-web-fixture',
    host: 'web',
    platform,
    dshVersion: `dsh-${DSH_VERSION}`,
    artifact: 'dsh',
    modes: ['native', 'enhanced'],
    backends: ['seatbelt'],
  }
  mkdirSync(join(root, 'scripts/acceptance'), { recursive: true })
  mkdirSync(join(root, 'scripts/certification'), { recursive: true })
  mkdirSync(join(root, '.engineering/artifacts/dual/fixture'), { recursive: true })
  mkdirSync(join(root, 'src/compat'), { recursive: true })
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: SCOPED, version: VERSION }, null, 2)}\n`)
  writeFileSync(join(root, '.gitignore'), '/.engineering/certification/\n/node_modules/\n')
  writeFileSync(join(root, 'scripts/acceptance/certification.json'), `${JSON.stringify({ schema: 1, targets: [target] }, null, 2)}\n`)

  const scopedTgz = createTgz({ name: SCOPED, version: VERSION })
  const aliasTgz = createTgz({ name: ALIAS, version: VERSION })
  const artifactDir = join(root, '.engineering/artifacts/dual/fixture')
  writeFileSync(join(artifactDir, 'scoped.tgz'), scopedTgz)
  writeFileSync(join(artifactDir, 'alias.tgz'), aliasTgz)
  const scopedSha = createHash('sha256').update(scopedTgz).digest('hex')
  const aliasSha = createHash('sha256').update(aliasTgz).digest('hex')
  const manifest = {
    schema: 1,
    buildKey: HASH('b'),
    libDigest: HASH('d'),
    inputDigest: HASH('e'),
    packages: [
      { name: SCOPED, version: VERSION, tarball: 'scoped.tgz', sha256: options.wrongHash === true ? HASH('0') : scopedSha, bytes: scopedTgz.length },
      { name: ALIAS, version: VERSION, tarball: 'alias.tgz', sha256: aliasSha, bytes: aliasTgz.length },
    ],
  }
  writeFileSync(join(artifactDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  if (options.noRuntime !== true) {
    const cliPackage = join(root, 'node_modules/@deepseek-ai/dsh')
    mkdirSync(join(cliPackage, 'lib'), { recursive: true })
    writeFileSync(join(cliPackage, 'package.json'), `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION, bin: { dsh: 'lib/bin.js' } }, null, 2)}\n`)
    writeFileSync(join(cliPackage, 'lib/bin.js'), '#!/usr/bin/env node\n')
  }

  // The acceptance inputs needed by buildCertificationRequirements/checkCertificationRegistry.
  for (const file of ['model.json', 'stage-6.json', 'obligations.json']) {
    cpSync(join('scripts/acceptance', file), join(root, 'scripts/acceptance', file))
  }
  cpSync(join('scripts/acceptance/cases'), join(root, 'scripts/acceptance/cases'), { recursive: true })
  cpSync('src/compat/dsh-version.ts', join(root, 'src/compat/dsh-version.ts'))
  cpSync('src/compat/auto-review-contract.ts', join(root, 'src/compat/auto-review-contract.ts'))

  initGit(root)
  if (options.dirty === true) writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: SCOPED, version: VERSION, dirty: true }, null, 2)}\n`)
  return { root, target, manifest, scopedSha, aliasSha }
}

function defaultRequirements(target: Record<string, unknown>) {
  const version = normalizeVersion(String(target.dshVersion))
  return [
    { targetId: target.id, caseId: 'ACC-HOST-001', version, obligations: [] },
    { targetId: target.id, caseId: 'ACC-HOST-010', version, obligations: ['VOR-08'] },
    { targetId: target.id, mode: 'native' },
    { targetId: target.id, mode: 'enhanced' },
    { targetId: target.id, artifactName: SCOPED },
    { targetId: target.id, artifactName: ALIAS },
    { targetId: target.id, backend: 'seatbelt' },
  ]
}

function testChecks(id: string) {
  return [
    { id: `allow-${id}`, kind: 'allow', assertion: 'real allow observed', expected: 'allowed', actual: 'allowed', result: 'pass' },
    {
      id: `deny-${id}`, kind: 'deny', assertion: 'real denial observed', expected: 'denied', actual: 'denied',
      result: 'pass', denialCode: 'denied', zeroSideEffect: true,
    },
  ]
}

describe('certification lanes', () => {
  it('keeps all Windows CLI combinations and rejects a failed, blocked or unsealed first package', async () => {
    for (const state of ['complete', 'fail', 'blocked', 'unsealed']) {
      const names: string[] = []
      const result = await runArtifactLanes({ id: 'lane', command: ['certify', '--all-required'] }, async ({ command }: { command: string[] }) => {
        const name = command[3]!
        expect(command.slice(0, 3)).toEqual(['certify', '--all-required', '--artifact'])
        names.push(name)
        const first = names.length === 1
        const record = { artifactName: name, runId: name, status: 'PASS' }
        return {
          status: first ? state === 'fail' ? 'FAIL' : 'BLOCKED' : 'PASS', reasons: ['pending'],
          result: {
            records: [record], certified: !first, coverage: { verdict: { certified: !first } },
            payload: { executions: [{ ...record, status: first && state === 'blocked' ? 'blocked' : 'pass', sealed: !first || state !== 'unsealed' }] },
          },
        }
      })
      expect(names).toEqual([SCOPED, 'dsh-plugin-multi-root-workspace'])
      expect(result.status).toBe(state === 'complete' ? 'PASS' : state === 'fail' ? 'FAIL' : 'BLOCKED')
      expect(result.result.certified).toBe(state === 'complete')
      expect(result.result.records).toHaveLength(2)
    }
  })

  it('declares 19 executable exact lanes covering all certification targets', () => {
    const document = JSON.parse(readFileSync('scripts/certification/lanes.json', 'utf8'))
    const targets = JSON.parse(readFileSync('scripts/acceptance/certification.json', 'utf8')).targets
    const validation = validateLanes(document, targets)
    expect(validation.errors).toEqual([])
    expect(document.lanes).toHaveLength(19)
    const targetById = new Map(targets.map((target: Record<string, unknown>) => [target.id, target]))
    const covered = new Set<string>()
    for (const lane of document.lanes) {
      expect(lane.requiresArtifact).toBe(true)
      expect(lane.command[0]).toBe('{node}')
      expect(lane.command[1]).toBe('{root}/scripts/certify-host.mjs')
      expect(lane.command).toEqual([
        '{node}', '{root}/scripts/certify-host.mjs', '--target', lane.targets[0], '--all-required', '--json',
      ])
      const target = targetById.get(lane.targets[0]) as Record<string, unknown>
      expect(target).toBeDefined()
      expect(lane.host).toBe(target.host)
      expect(lane.platform).toBe(target.platform)
      covered.add(lane.targets[0])
      if (target.host === 'tui') {
        expect(lane.sourceMapping).toBe('SOURCE_MAPPING_UNVERIFIED')
        expect(lane.notes.join(' ')).toContain('SOURCE_MAPPING_UNVERIFIED')
      }
      expect(lane.blockedReason).toBeUndefined()
    }
    expect(covered.size).toBe(19)
    expect(existsSync('scripts/certify-host.mjs')).toBe(true)
  })

  it('fails closed on invalid lane documents and malformed lane JSON', async () => {
    const targets = [{ id: 'CT-web-fixture', host: 'web', platform: process.platform }]
    const validLane = {
      id: 'lane-fixture', host: 'web', platform: process.platform, targets: ['CT-web-fixture'],
      requiresArtifact: true, command: ['{node}', 'script.mjs'], markers: [],
    }
    expect(validateLanes({ schema: 1, lanes: [validLane] }, targets).errors.join('\n')).toMatch(/exactly 19 lanes/u)
    const bad = { schema: 1, lanes: Array.from({ length: 19 }, (_, index) => ({ ...validLane, id: `lane-${index}`, command: index === 0 ? [] : validLane.command })) }
    expect(validateLanes(bad, targets).errors.join('\n')).toMatch(/non-empty executable command/u)
    expect(validateLanes({ schema: 1, lanes: Array.from({ length: 19 }, (_, index) => ({ ...validLane, id: `lane-${index}` })) }, targets).errors.join('\n')).toMatch(/duplicate lane id|cover target|unique targets/u)

    expect(extractLastJsonObject('log line\n{"targetId":"CT-x","status":"PASS"}')?.found).toBe(true)
    expect(extractLastJsonObject('{"a":1}\n{"b":2}')?.value).toEqual({ b: 2 })
    expect(extractLastJsonObject('{oops')).toEqual({ found: false, malformed: true })
  })
})

describe('certification execution', () => {
  it('requires native backend observations and does not substitute SSH peer checks for transfers', async () => {
    const context = { target: { platform: process.platform, host: 'cli' }, scratchRoot: scratch(), caseId: 'ACC-PLAT-018' }
    const wal = await supplementalBackendProof({ ...context, backend: 'sqlite-wal' })
    expect(wal).toMatchObject({ status: 'pass', allow: true, deny: true, zeroSideEffect: true })
    expect(await supplementalBackendProof({ ...context, backend: 'openssh' })).toBeUndefined()
    for (const backend of ['ssh-sftp', 'wsl-bridge', 'openssh']) {
      expect(await supplementalBackendProof({ ...context, caseId: 'ACC-HOST-005', backend })).toMatchObject({ status: 'not-run' })
    }
    const sftp = { ...context, backend: 'ssh-sftp', target: { ...context.target, id: 'CT-cli-darwin-rc5', platform: 'darwin' } }
    const read = { id: 'packed-sftp-read', kind: 'allow', result: 'pass' }
    const deny = { id: 'packed-sftp-deny', kind: 'deny', result: 'pass', denialCode: 'sftp-permission-denied', zeroSideEffect: true }
    for (const evidence of [[], [read], [deny], [read, { ...deny, zeroSideEffect: false }]]) {
      expect(await supplementalBackendProof(sftp, evidence)).toMatchObject({ status: 'not-run' })
    }
    expect(await supplementalBackendProof(sftp, [read, deny])).toMatchObject({ status: 'pass' })
    const win = { ...context, target: { id: 'CT-cli-win32-rc5', host: 'cli', platform: 'win32' }, caseId: 'ACC-HOST-005' }
    const bridge = { ...win, backend: 'wsl-bridge' }
    const stale = { ...deny, id: 'packed-wsl-stale', denialCode: 'binding-changed' }
    const direct = [{ ...read, id: 'packed-ssh-sftp-read' }, { ...deny, id: 'packed-ssh-sftp-deny' }]
    const viaGuest = [{ ...read, id: 'packed-wsl-bridge-read' }, { ...deny, id: 'packed-wsl-bridge-deny' }]
    expect(await supplementalBackendProof({ ...win, backend: 'ssh-sftp' }, direct)).toMatchObject({ status: 'pass' })
    for (const evidence of [direct, [...direct, stale], viaGuest, [...viaGuest, { ...stale, zeroSideEffect: false }]]) {
      expect(await supplementalBackendProof(bridge, evidence)).toMatchObject({ status: 'not-run' })
    }
    expect(await supplementalBackendProof(bridge, [...viaGuest, stale])).toMatchObject({ status: 'pass' })
    const foreign = process.platform === 'darwin' ? 'linux' : 'darwin'
    expect(await supplementalBackendProof({ ...context, target: { platform: foreign }, backend: 'flock' })).toMatchObject({ status: 'not-run' })
  })

  it('blocks dirty trees, missing exact runtime and wrong artifact hashes without sealing', async () => {
    const fixtures = [
      certificationFixture({ dirty: true }),
      certificationFixture({ noRuntime: true }),
      certificationFixture({ wrongHash: true }),
    ]
    for (const fixture of fixtures) {
      const persistCalls: unknown[] = []
      const runCalls: unknown[] = []
      const report = await runCertifyHost({ targetId: fixture.target.id, allRequired: true }, {
        root: fixture.root,
        buildRequirements: () => ({
          requirements: defaultRequirements(fixture.target),
          targets: [fixture.target],
          supportMatrix: [DSH_VERSION],
          errors: [],
        }),
        loadDriver: async () => ({
          HOST: 'web',
          SUPPORTED_CASES: ['ACC-HOST-001'],
          preflight: async () => ({ ok: true, reasons: [], details: {} }),
          runCase: async context => {
            runCalls.push(context)
            return { status: 'pass', checks: testChecks(context.caseId), events: [], observation: 'never', cleanup: { ok: true } }
          },
        }),
        persistCertificationRecord: async () => {
          persistCalls.push(true)
          throw new Error('persist must not be called on blocked preflight')
        },
      })
      expect(report.status).toBe('BLOCKED')
      expect(report.certified).toBe(false)
      expect(report.records).toEqual([])
      expect(report.preflight.ok).toBe(false)
      expect(persistCalls).toHaveLength(0)
      expect(runCalls).toHaveLength(0)
      expect(existsSync(join(fixture.root, '.engineering/certification/index.json'))).toBe(false)
    }
  }, 30_000)

  it('seals only executed PASS cases with exact identity, obligations, redacted archive and cleanup', async () => {
    const fixture = certificationFixture()
    const requirements = [
      { targetId: fixture.target.id, caseId: 'ACC-HOST-001', version: '0.2.2-rc.5', obligations: ['VOR-08', 'VOR-TEST'] },
      { targetId: fixture.target.id, mode: 'native' },
      { targetId: fixture.target.id, mode: 'enhanced' },
      { targetId: fixture.target.id, artifactName: SCOPED },
      { targetId: fixture.target.id, artifactName: ALIAS },
      { targetId: fixture.target.id, backend: 'seatbelt' },
    ]
    const secret = 'tok-SECRET-12345'
    const runContexts: Record<string, unknown>[] = []
    const persistCalls: Record<string, unknown>[] = []
    const report = await runCertifyHost({ targetId: fixture.target.id, allRequired: true }, {
      root: fixture.root,
      buildRequirements: () => ({
        requirements,
        targets: [fixture.target],
        supportMatrix: ['0.2.2-rc.5'],
        errors: [],
      }),
      loadDriver: async () => ({
        HOST: 'web',
        SUPPORTED_CASES: ['ACC-HOST-001'],
        preflight: async context => {
          expect(context.runtime.versions['0.2.2-rc.5'].cli.replaceAll('\\', '/')).toContain('@deepseek-ai/dsh/lib/bin.js')
          return { ok: true, reasons: [], details: { mockRuntime: true } }
        },
        runCase: async context => {
          expect(existsSync(context.scratchRoot)).toBe(true)
          expect(context.runtime.mockRuntime).toBe(true)
          expect(context.version).toBe('0.2.2-rc.5')
          expect(context.dshVersion).toBe('0.2.2-rc.5')
          runContexts.push({ ...context })
          return {
            status: 'pass',
            checks: testChecks(context.caseId),
            events: [{
              observer: 'scripts/lib/certification-drivers/web.mjs',
              time: new Date().toISOString(),
              kind: 'ui',
              expect: 'token hidden',
              actual: 'redacted output',
              result: 'pass',
              output: `entry=http://127.0.0.1:1234/?token=${secret}`,
            }],
            observation: `observed http://127.0.0.1:1234/?token=${secret}`,
            cleanup: { ok: true, browserClosed: true, hostStopped: true },
            sourceMapping: 'verified',
            environment: { backend: context.backend },
          }
        },
      }),
      persistCertificationRecord: async args => {
        persistCalls.push(args)
        return await persistCertificationRecord(args)
      },
    })

    expect(report.status).toBe('PASS')
    expect(report.certified).toBe(true)
    expect(report.records).toHaveLength(4)
    expect(report.executions).toHaveLength(4)
    expect(persistCalls).toHaveLength(4)
    expect(report.coverage.certification).toBe(true)
    expect(report.coverage.verdicts.find((verdict: Record<string, unknown>) => verdict.targetId === fixture.target.id)?.certified).toBe(true)

    // Every required version/mode/artifact/backend combination is a real context.
    expect(new Set(runContexts.map(context => String(context.mode)))).toEqual(new Set(['native', 'enhanced']))
    expect(new Set(runContexts.map(context => String(context.artifactName)))).toEqual(new Set([SCOPED, ALIAS]))
    for (const context of runContexts) {
      expect(context.backend).toBe('seatbelt')
      expect(existsSync(String(context.scratchRoot))).toBe(false)
    }

    for (const call of persistCalls) {
      expect(call.targetId).toBe(fixture.target.id)
      expect(call.caseId).toBe('ACC-HOST-001')
      expect(call.obligations).toEqual(['VOR-08', 'VOR-TEST'])
      expect(call.artifactName === SCOPED || call.artifactName === ALIAS).toBe(true)
      expect(call.environment).toMatchObject({
        host: 'web', platform: process.platform, mode: expect.any(String), dshVersion: '0.2.2-rc.5',
        hostArtifact: 'dsh', backend: 'seatbelt',
      })
      expect(call.manifest).toBeDefined()
      const archiveLines = call.archiveLines as Record<string, unknown>[]
      expect(archiveLines.some(line => line.kind === 'preflight')).toBe(true)
      expect(archiveLines.some(line => line.kind === 'cleanup')).toBe(true)
      expect(JSON.stringify(archiveLines)).not.toContain(secret)
      expect(JSON.stringify(archiveLines)).toContain('[REDACTED]')
      expect(JSON.stringify(call.checks)).not.toContain(secret)
    }

    const index = JSON.parse(readFileSync(join(fixture.root, '.engineering/certification/index.json'), 'utf8'))
    expect(index.records).toHaveLength(4)
    for (const record of index.records) {
      expect(record.targetId).toBe(fixture.target.id)
      expect(record.caseId).toBe('ACC-HOST-001')
      expect(record.obligations).toEqual(['VOR-08', 'VOR-TEST'])
      expect(record.status).toBe('PASS')
      expect(record.sourceMapping).toBe('verified')
      expect(record.environment.dshVersion).toBe('0.2.2-rc.5')
      expect(record.environment.backend).toBe('seatbelt')
      expect(existsSync(join(fixture.root, `.engineering/certification/runs/${record.runId}.json`))).toBe(true)
      expect(existsSync(join(fixture.root, record.archive.path))).toBe(true)
      expect(readFileSync(join(fixture.root, record.archive.path), 'utf8')).not.toContain(secret)
    }
  }, 30_000)

  it('does not invent records for cases a driver does not support', async () => {
    const fixture = certificationFixture()
    let persistCalls = 0
    const report = await runCertifyHost({ targetId: fixture.target.id, allRequired: true }, {
      root: fixture.root,
      buildRequirements: () => ({
        requirements: [
          { targetId: fixture.target.id, caseId: 'ACC-HOST-010', version: '0.2.2-rc.5', obligations: ['VOR-08'] },
          { targetId: fixture.target.id, mode: 'native' },
          { targetId: fixture.target.id, artifactName: SCOPED },
          { targetId: fixture.target.id, artifactName: ALIAS },
          { targetId: fixture.target.id, backend: 'seatbelt' },
        ],
        targets: [fixture.target],
        supportMatrix: ['0.2.2-rc.5'],
        errors: [],
      }),
      loadDriver: async () => ({
        HOST: 'web',
        SUPPORTED_CASES: ['ACC-HOST-001'],
        preflight: async () => ({ ok: true, reasons: [], details: {} }),
        runCase: async () => { throw new Error('must not run an unsupported case') },
      }),
      persistCertificationRecord: async () => {
        persistCalls += 1
        throw new Error('must not persist')
      },
    })
    expect(report.status).toBe('BLOCKED')
    expect(report.certified).toBe(false)
    expect(report.records).toEqual([])
    expect(report.executions).toEqual([])
    expect(persistCalls).toBe(0)
    expect(report.reasons.join('\n')).toMatch(/unexecuted|no executable/u)
  }, 30_000)

  it.each([true, false])('keeps TUI mapping unverified and requires a backend observation (present %s)', async observed => {
    const tuiTarget = {
      id: 'CT-tui-fixture', host: 'tui', platform: process.platform, dshVersion: 'tui-0.20.2',
      artifact: 'tui-npm', modes: ['native'], backends: ['seatbelt'],
    }
    const fixture = certificationFixture({ target: tuiTarget })
    const tui = {
      name: '@deepseek-harness-tui/dsh-tui',
      version: '0.20.2',
      tarballSha256: HASH('8'),
      integrity: 'sha512-exact',
      sourcePin: 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0',
      source: 'SOURCE_MAPPING_UNVERIFIED',
    }
    const report = await runCertifyHost({ targetId: tuiTarget.id, allRequired: true }, {
      root: fixture.root,
      buildRequirements: () => ({
        requirements: [
          { targetId: tuiTarget.id, caseId: 'ACC-HOST-003', version: 'tui-0.20.2', obligations: [] },
          { targetId: tuiTarget.id, mode: 'native' },
          { targetId: tuiTarget.id, artifactName: SCOPED },
          { targetId: tuiTarget.id, artifactName: ALIAS },
          { targetId: tuiTarget.id, backend: 'seatbelt' },
        ],
        targets: [tuiTarget],
        supportMatrix: ['0.2.2-rc.5'],
        errors: [],
      }),
      loadDriver: async () => ({
        HOST: 'tui',
        SUPPORTED_CASES: ['ACC-HOST-003'],
        preflight: async () => ({ ok: true, reasons: [], details: {} }),
        runCase: async context => ({
          status: 'pass',
          checks: [...testChecks(context.caseId), ...(observed ? [{ id: 'tui-dsh-backend', kind: 'artifact',
            assertion: 'DSH CLI', expected: 'measured', actual: '0.2.2-rc.5', result: 'pass' }] : [])],
          events: [],
          observation: 'TUI observed',
          cleanup: { ok: true },
          tui,
          sourceMapping: 'SOURCE_MAPPING_UNVERIFIED',
          environment: { backend: context.backend },
        }),
      }),
    })
    if (!observed) {
      expect(report.status).toBe('BLOCKED')
      expect(report.certified).toBe(false)
      expect(report.coverage.mismatchedBackends).toHaveLength(2)
      return
    }
    expect(report.status).toBe('PASS')
    expect(report.certified).toBe(false)
    expect(report.records).toHaveLength(2)
    expect(report.records.every((record: Record<string, unknown>) => record.sourceMapping === 'SOURCE_MAPPING_UNVERIFIED')).toBe(true)
    expect(report.coverage.verdicts.find((verdict: Record<string, unknown>) => verdict.targetId === tuiTarget.id)).toMatchObject({
      status: 'PASS', certified: false, reason: 'SOURCE_MAPPING_UNVERIFIED',
    })
    expect(report.reasons).toContain('SOURCE_MAPPING_UNVERIFIED')
  }, 30_000)

  it('does not reintroduce deleted credentials into bounded child environments', async () => {
    const previous = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = 'parent-secret-should-not-leak'
    try {
      const childEnv = { ...process.env, PATH: process.env.PATH }
      delete childEnv.DEEPSEEK_API_KEY
      const script = "process.stdout.write(process.env.DEEPSEEK_API_KEY ?? 'absent-honest')"
      const bounded = await runBounded(process.execPath, ['-e', script], { env: childEnv, timeoutMs: 10_000 })
      expect(bounded.code).toBe(0)
      expect(bounded.stdout).toBe('absent-honest')
      expect(`${bounded.stdout}${bounded.stderr}`).not.toContain('parent-secret-should-not-leak')
      const supervised = startSupervisedProcess(process.execPath, ['-e', script], { env: childEnv })
      const exited = await supervised.exited
      expect(exited.code).toBe(0)
      expect(supervised.stdout()).toBe('absent-honest')
      expect(`${supervised.stdout()}${supervised.stderr()}`).not.toContain('parent-secret-should-not-leak')
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = previous
    }
  })

  it('refuses to seal if the commit or tree changes while the driver runs', async () => {
    const fixture = certificationFixture()
    let identityCalls = 0
    let persistCalls = 0
    const report = await runCertifyHost({ targetId: fixture.target.id, allRequired: true }, {
      root: fixture.root,
      gitIdentity: () => {
        identityCalls += 1
        return identityCalls === 1
          ? { testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40), dirty: false }
          : { testedCommit: '3'.repeat(40), testedTree: '4'.repeat(40), dirty: false }
      },
      buildRequirements: () => ({
        requirements: [
          { targetId: fixture.target.id, caseId: 'ACC-HOST-001', version: DSH_VERSION, obligations: [] },
          { targetId: fixture.target.id, mode: 'native' },
          { targetId: fixture.target.id, artifactName: SCOPED },
          { targetId: fixture.target.id, backend: 'seatbelt' },
        ],
        targets: [fixture.target],
        supportMatrix: [DSH_VERSION],
        errors: [],
      }),
      loadDriver: async () => ({
        HOST: 'web',
        SUPPORTED_CASES: ['ACC-HOST-001'],
        preflight: async () => ({ ok: true, reasons: [], details: {} }),
        runCase: async context => ({
          status: 'pass',
          checks: testChecks(context.caseId),
          events: [],
          observation: 'observed',
          cleanup: { ok: true },
          sourceMapping: 'verified',
          environment: { backend: context.backend },
        }),
      }),
      persistCertificationRecord: async () => {
        persistCalls += 1
        throw new Error('must not persist after tree changed')
      },
    })
    expect(identityCalls).toBe(2)
    expect(persistCalls).toBe(0)
    expect(report.status).toBe('BLOCKED')
    expect(report.records).toEqual([])
    expect(report.executions[0]?.status).toBe('blocked')
    expect(report.reasons.join('\n')).toMatch(/Git commit\/tree changed while certification cases were running/u)
  }, 30_000)

  it('reports one JSON object for help and unexpected argument errors', async () => {
    const help = await certifyHostMain(['--help'])
    expect(help.exitCode).toBe(0)
    expect(help.report).toMatchObject({ schema: 1, status: 'NOT_RUN', certified: false })
    expect(typeof help.report.help).toBe('string')
    const bad = await certifyHostMain(['--not-a-flag'])
    expect(bad.exitCode).toBe(1)
    expect(bad.report).toMatchObject({ schema: 1, status: 'FAIL', certified: false })
    expect(bad.report.reasons.join(' ')).toContain('unknown argument')
  })
})

describe('certification lane execution', () => {
  it('parses the last JSON object, rejects malformed/mismatched JSON and blocks missing commands', async () => {
    const fixture = certificationFixture()
    const identity = { testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40), dirty: false }
    const baseLane = {
      id: 'lane-fixture',
      host: 'web',
      platform: process.platform,
      targets: [fixture.target.id],
      requiresArtifact: true,
      command: ['{node}', '-e', ''],
      markers: [],
    }
    const script = (payload: string, exitCode = 0) => [
      '{node}', '-e',
      `process.stdout.write(${JSON.stringify(payload)} + '\\n'); process.exit(${exitCode})`,
    ]
    const passPayload = JSON.stringify({
      schema: 1, targetId: fixture.target.id, status: 'PASS', reasons: [], records: [{ runId: '00000000-0000-4000-8000-000000000001' }],
      certified: true, coverage: { certification: false, certified: 0, targets: 1, verdicts: [{ targetId: fixture.target.id, status: 'PASS', certified: true, recordRunId: '00000000-0000-4000-8000-000000000001' }] },
    })
    const pass = await laneReport(fixture.root, { ...baseLane, command: script(`logs\n${passPayload}`) }, fixture.manifest, identity)
    expect(pass.status).toBe('PASS')
    expect(pass.result.certified).toBe(true)
    expect(pass.result.records).toHaveLength(1)
    expect(pass.result.recordRunId).toBe('00000000-0000-4000-8000-000000000001')

    const mismatch = await laneReport(fixture.root, { ...baseLane, command: script(JSON.stringify({ targetId: 'CT-other', status: 'PASS' })) }, fixture.manifest, identity)
    expect(mismatch.status).toBe('FAIL')
    expect(mismatch.reasons.join(' ')).toMatch(/targetId mismatch/u)

    const malformed = await laneReport(fixture.root, { ...baseLane, command: script('{oops') }, fixture.manifest, identity)
    expect(malformed.status).toBe('FAIL')
    expect(malformed.reasons.join(' ')).toMatch(/malformed lane JSON/u)

    const missing = await laneReport(fixture.root, { ...baseLane, command: [] }, fixture.manifest, identity)
    expect(missing.status).toBe('BLOCKED')
    expect(missing.reasons.join(' ')).toMatch(/no executable command/u)
  }, 30_000)

  it('reports lanes status honestly through main and treats malformed output as FAIL', async () => {
    const root = scratch('cert-lanes-')
    mkdirSync(join(root, 'scripts/acceptance'), { recursive: true })
    mkdirSync(join(root, 'scripts/certification'), { recursive: true })
    mkdirSync(join(root, '.engineering/artifacts/dual/fixture'), { recursive: true })
    mkdirSync(join(root, 'src/compat'), { recursive: true })
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: VERSION }, null, 2)}\n`)
    writeFileSync(join(root, '.gitignore'), '/.engineering/certification/\n/node_modules/\n')
    for (const file of ['model.json', 'certification.json', 'stage-6.json', 'obligations.json', 'certification-profiles.json']) {
      cpSync(join('scripts/acceptance', file), join(root, 'scripts/acceptance', file))
    }
    cpSync(join('scripts/acceptance/cases'), join(root, 'scripts/acceptance/cases'), { recursive: true })
    cpSync('src/compat/dsh-version.ts', join(root, 'src/compat/dsh-version.ts'))
    cpSync('src/compat/auto-review-contract.ts', join(root, 'src/compat/auto-review-contract.ts'))
    const targets = JSON.parse(readFileSync(join(root, 'scripts/acceptance/certification.json'), 'utf8')).targets as Record<string, unknown>[]
    writeFileSync(join(root, '.engineering/artifacts/dual/fixture/manifest.json'), `${JSON.stringify({
      schema: 1, buildKey: HASH('b'), libDigest: HASH('d'), inputDigest: HASH('e'),
      packages: [
        { name: SCOPED, version: VERSION, tarball: 'scoped.tgz', sha256: HASH('1'), bytes: 1 },
        { name: ALIAS, version: VERSION, tarball: 'alias.tgz', sha256: HASH('2'), bytes: 1 },
      ],
    }, null, 2)}\n`)
    const laneFor = (target: Record<string, unknown>, status = 'PASS') => {
      const lane: Record<string, unknown> = {
        id: `lane-${String(target.id)}`,
        host: target.host,
        platform: target.platform,
        targets: [target.id],
        requiresArtifact: true,
        command: [
          '{node}', '-e',
          `const id=process.argv[1]; if(process.argv[2]==='MALFORMED'){process.stdout.write('{oops\\n')} else {process.stdout.write(JSON.stringify({schema:1,targetId:id,status:process.argv[2],reasons:[],records:[],certified:false,coverage:null})+'\\n')}`,
          String(target.id), status,
        ],
        markers: [],
        notes: [`lane fixture for ${String(target.id)}`],
      }
      if (target.host === 'tui') {
        lane.sourceMapping = 'SOURCE_MAPPING_UNVERIFIED'
        lane.notes = [`${String(lane.notes)}; SOURCE_MAPPING_UNVERIFIED`]
      }
      return lane
    }
    const lanesDocument = { schema: 1, lanes: targets.map(target => laneFor(target)) }
    writeFileSync(join(root, 'scripts/certification/lanes.json'), `${JSON.stringify(lanesDocument, null, 2)}\n`)
    initGit(root)

    const capture = async (args: string[]) => {
      const lines: string[] = []
      vi.spyOn(console, 'log').mockImplementation((...values: unknown[]) => { lines.push(values.map(String).join(' ')) })
      const code = await runCertificationMain(args, root)
      vi.restoreAllMocks()
      return { code, text: lines.join('\n'), report: lines.length === 0 ? undefined : JSON.parse(lines.join('\n')) }
    }

    const first = await capture(['--lane', 'lanes', '--json'])
    expect(first.code).toBe(0)
    expect(first.report?.status).toBe('NOT_RUN')
    expect(first.report?.certification).toBe(false)
    expect(first.report?.certifiedTargets).toBe(0)
    expect(first.report?.results).toHaveLength(19)
    const samePlatform = first.report.results.filter((result: Record<string, unknown>) => {
      const target = targets.find(item => item.id === result.targetId) as Record<string, unknown>
      return target.platform === process.platform
    })
    const otherPlatform = first.report.results.filter((result: Record<string, unknown>) => {
      const target = targets.find(item => item.id === result.targetId) as Record<string, unknown>
      return target.platform !== process.platform
    })
    expect(samePlatform.length).toBeGreaterThan(0)
    expect(samePlatform.every((result: Record<string, unknown>) => result.status === 'PASS')).toBe(true)
    expect(samePlatform.every((result: Record<string, unknown>) => result.certified === false && typeof result.certified === 'boolean')).toBe(true)
    expect(otherPlatform.every((result: Record<string, unknown>) => result.status === 'BLOCKED')).toBe(true)

    vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch')
    vi.stubEnv('GITHUB_REF', 'refs/heads/feat/refactor-distribution-certification')
    try {
      const scoped = await capture(['--lane', 'lanes', '--branch-plan', '--json'])
      expect(scoped.report.results).toHaveLength(19)
      for (const target of targets) {
        const row = scoped.report.results.find((r: { targetId: string }) => r.targetId === target.id)
        // Non-CLI targets are covered by the native certification matrix in
        // the same shard; only CLI lanes run here.
        const planned = target.host === 'cli' && target.dshVersion === 'dsh-0.2.2-rc.5'
        if (process.platform === 'win32' && target.id === 'CT-cli-win32-rc5') {
          // Both fixture commands returned PASS without any sealed executions.
          expect(row.commands).toMatchObject([{ name: SCOPED, status: 'PASS' }, { name: ALIAS, status: 'PASS' }])
          expect(row.records).toEqual([])
          expect(row.status).toBe('BLOCKED')
          expect(row.certified).toBe(false)
        } else {
          expect(row.status).toBe(planned ? (target.platform === process.platform ? 'PASS' : 'BLOCKED') : 'NOT_RUN')
        }
      }
      expect(scoped.report.certification).toBe(false)
    } finally { vi.unstubAllEnvs() }

    const required = await capture(['--lane', 'lanes', '--json', '--require-certified'])
    expect(required.code).toBe(1)

    const rc5 = await capture(['--lane', 'lanes', '--profile', 'dsh-0.2.2-rc.5', '--json'])
    expect(rc5.code).toBe(0)
    expect(rc5.report?.profile).toEqual({ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 })
    expect(rc5.report?.targets).toBe(11)
    expect(rc5.report?.results).toHaveLength(11)
    const rc5Expected = targets
      .filter(target => target.id !== 'CT-desktop-linux-rc5')
      .filter(target => target.host === 'tui' ? target.dshVersion === 'tui-0.20.2' : target.dshVersion === 'dsh-0.2.2-rc.5')
      .map(target => String(target.id))
      .sort()
    expect(rc5.report.results.map((result: Record<string, unknown>) => String(result.targetId)).sort()).toEqual(rc5Expected)

    const failDocument = JSON.parse(readFileSync(join(root, 'scripts/certification/lanes.json'), 'utf8'))
    const failIndex = failDocument.lanes.findIndex((lane: Record<string, unknown>) => {
      const target = targets.find(item => item.id === (lane.targets as string[])[0]) as Record<string, unknown>
      return target.platform === process.platform
    })
    failDocument.lanes[failIndex].command[4] = 'FAIL'
    writeFileSync(join(root, 'scripts/certification/lanes.json'), `${JSON.stringify(failDocument, null, 2)}\n`)
    const failed = await capture(['--lane', 'lanes', '--json'])
    expect(failed.code).toBe(1)
    expect(failed.report?.status).toBe('FAIL')

    failDocument.lanes[failIndex].command[4] = 'MALFORMED'
    writeFileSync(join(root, 'scripts/certification/lanes.json'), `${JSON.stringify(failDocument, null, 2)}\n`)
    const malformed = await capture(['--lane', 'lanes', '--json'])
    expect(malformed.code).toBe(1)
    expect(malformed.report?.status).toBe('FAIL')
    expect(JSON.stringify(malformed.report?.results ?? [])).toContain('malformed lane JSON output')
  }, 30_000)
})

describe('certification driver helpers', () => {
  it('parses Web entry URLs and redacts tokens', () => {
    const url = 'http://127.0.0.1:4321/?token=web-secret-token'
    expect(parseWebEntryUrl(`booting...\ndsh web: ${url}\nready\n`)).toBe(url)
    expect(parseWebEntryUrl('no url here')).toBeUndefined()
    expect(redactUrl(url)).not.toContain('web-secret-token')
    expect(decodeURIComponent(redactUrl(url))).toContain('[REDACTED]')
    expect(redactText(`Authorization: Bearer abcdef https://x/?token=zzz ${'sk-abcdefghijklmnop'}`)).not.toMatch(/abcdef|zzz|sk-abcdefghijklmnop/u)
    expect(normalizeVersion('tui:tui-0.20.2')).toBe('0.20.2')
    expect(normalizeVersion('support-matrix')).toBe('support-matrix')
    expect(normalizeVersion('dsh-0.2.2-rc.5')).toBe('0.2.2-rc.5')
  })

  it('verifies synthetic Web/CLI installed identities and composed config rows', () => {
    for (const [name, verify] of [[SCOPED, verifyInstalledPlugin], [ALIAS, verifyCliInstalledPlugin]] as const) {
      const root = scratch()
      const profileDir = join(root, 'profiles', 'web')
      const packageDir = join(profileDir, 'node_modules', ...name.split('/'))
      mkdirSync(packageDir, { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
        dependencies: { [name]: VERSION },
        dsh: { profile: { bundles: [name] } },
      }, null, 2)}\n`)
      writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify({ name, version: VERSION }, null, 2)}\n`)
      expect(verify(profileDir, { name, version: VERSION })).toMatchObject({ ok: true, identity: { name, version: VERSION } })
      expect(verify(profileDir, { name, version: '9.9.9' }).ok).toBe(false)
      rmSync(packageDir, { recursive: true, force: true })
      expect(verify(profileDir, { name, version: VERSION }).ok).toBe(false)
    }
    const dump = [
      '- id: multi-root-compat',
      "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/compat'",
      '- id: multi-root-registry',
      "  name: '@dsh-electron/dsh-plugin-multi-root-workspace/registry'",
      '- id: multi-root-client',
      "  name: '@dsh-electron/dsh-plugin-multi-root-workspace'",
    ].join('\n')
    expect(evaluateDumpConfig(SCOPED, dump)).toEqual({ ok: true, missing: [] })
    expect(evaluateDumpConfig(ALIAS, dump).ok).toBe(false)
    expect(evaluateDumpConfig(SCOPED, dump.replace('multi-root-registry', 'other')).ok).toBe(false)
  })

  it('rejects an artifact whose tarball digest differs from the manifest', async () => {
    const fixture = certificationFixture({ wrongHash: true })
    await expect(validateArtifact({ root: fixture.root, manifest: {
      artifacts: fixture.manifest.packages.map(item => ({
        name: item.name, version: item.version, tarball: join(fixture.root, '.engineering/artifacts/dual/fixture', item.tarball),
        tarballSha256: item.sha256, bytes: item.bytes,
      })),
    }, artifactName: SCOPED })).rejects.toThrow(/sha256 mismatch/u)
  })
})
