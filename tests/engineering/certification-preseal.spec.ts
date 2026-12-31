import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import hostPath, { join, posix, win32 } from 'node:path'
import { expect, it, vi } from 'vitest'
import { MANDATORY_CAPABILITIES } from '../../scripts/lib/capability-catalog.mjs'
import { CERTIFICATION_ARTIFACTS, normalizeDualManifest } from '../../scripts/lib/certification.mjs'
import * as cliDriver from '../../scripts/lib/certification-drivers/cli.mjs'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import { runCertifyHost } from '../../scripts/lib/certification-execution.mjs'
import { archiveFixture, dualFixture } from '../support/certification-artifact.ts'

const version = '0.2.2-rc.5'
const checks = MANDATORY_CAPABILITIES.flatMap(cap => ['allow', 'deny'].map(kind => ({
  id: `${cap}-${kind}`, kind, assertion: 'driver claim', capabilities: [cap],
  expected: kind, actual: kind, result: 'pass',
  ...(kind === 'deny' ? { denialCode: kind, zeroSideEffect: true } : {}),
})))

// A driver can copy the entire event envelope. None of these claims has an independent origin.
function claims(drift: boolean) {
  return checks.map(check => ({
    kind: 'managed-observation', checkId: check.id, observer: 'external-observer',
    time: new Date().toISOString(), result: 'pass', expect: check.expected, actual: check.actual,
    output: JSON.stringify({ context: { hostRun: drift && check.kind === 'deny' ? 'other' : 'same' } }),
  }))
}

// Exercise the built-in driver's ordinary install and cancellation path only.
// The child has no DSH, manager, observation port or certification registry.
function coldCli(name: string, pluginVersion: string) {
  return `
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const name = ${JSON.stringify(name)}
    const version = ${JSON.stringify(pluginVersion)}
    if (process.argv.includes('add')) {
      const profile = join(process.env.DSH_HOME, 'profiles', 'headless')
      const dir = join(profile, 'node_modules', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version }))
      writeFileSync(join(profile, 'package.json'), JSON.stringify({
        dependencies: { [name]: version }, dsh: { profile: { bundles: [name] } },
      }))
    } else if (process.argv.includes('--dump-config')) {
      console.log(JSON.stringify([
        { id: 'fs-sandbox', name: '@deepseek-ai/dsh-fs-sandbox' },
        { id: 'sandbox', name: '@deepseek-ai/dsh-sandbox-local' },
        { id: 'multi-root-compat', name: name + '/compat' },
        { id: 'multi-root-client', name },
        { id: 'multi-root-auto-review', name: name + '/auto-review', disabled: true, required: true },
      ]))
    } else if (process.argv.includes('--version')) console.log('${version}')
    else if (process.argv.at(-1) === '-') process.stdin.resume()
    else process.exitCode = 1
  `
}

const plain = ['allow', 'deny'].map(kind => ({
  id: 'plain-' + kind, kind, assertion: 'ordinary check', expected: kind, actual: kind, result: 'pass',
  ...(kind === 'deny' ? { denialCode: 'fixed', zeroSideEffect: true } : {}),
}))

// The CLI driver rejects scratch roots under HOME, including GitHub's Linux RUNNER_TEMP.
function scratchBase(home: string, candidates: (string | undefined)[], path = hostPath) {
  for (const dir of candidates) {
    if (!dir) continue
    const rel = path.relative(home, dir)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return path.resolve(dir)
  }
  throw new Error('an isolated scratch directory is required')
}

it('selects the first scratch directory outside HOME using host path boundaries', () => {
  expect(scratchBase('C:/Users/Agent', [
    undefined, '', 'C:/Users/Agent', 'c:/USERS/agent/Temp', 'C:/Users/Agent-old', 'D:/Temp',
  ], win32)).toBe('C:\\Users\\Agent-old')
  expect(scratchBase('C:/', ['C:/Temp', 'D:/Temp'], win32)).toBe('D:\\Temp')
  expect(scratchBase('/home/agent', ['/home/agent/tmp', '/home/Agent'], posix)).toBe('/home/Agent')
  expect(scratchBase('/home/agent', ['/home/agent/..cache', '/home'], posix)).toBe('/home')
  expect(() => scratchBase('/', ['/tmp'], posix)).toThrow('an isolated scratch directory is required')
  expect(() => scratchBase('C:/Users/Agent', ['c:/users/AGENT', 'C:/Users/Agent/tmp'], win32))
    .toThrow('an isolated scratch directory is required')
})

async function exercise(host: string, result?: Record<string, unknown>, {
  caseId = 'ACC-HOST-019', treeDrift = false, dirty = false, attempt = '', driverThrows = false,
} = {}) {
  const probePlatform = caseId === 'ACC-PLAT-001' ? 'linux' : caseId === 'ACC-PLAT-004' ? 'win32' : undefined
  const platform = probePlatform ?? process.platform
  const backend = probePlatform === 'linux' ? 'bwrap' : probePlatform === 'win32' ? 'windows-acl' : 'seatbelt'
  const scratch = scratchBase(homedir(), [process.env.DSH_TEST_SCRATCH_ROOT, tmpdir(), process.env.RUNNER_TEMP])
  const root = mkdtempSync(join(scratch, 'cert-preseal-'))
  try {
    const identity = { testedCommit: '1'.repeat(40), testedTree: '2'.repeat(40), dirty: false }
    const entries = CERTIFICATION_ARTIFACTS.map((name, index) => {
      const tarball = index === 0 ? 'scoped.tgz' : 'alias.tgz'
      const pkg = { name, version: '0.1.26' }
      const bytes = archiveFixture({ 'package/package.json': JSON.stringify(pkg) })
      writeFileSync(join(root, tarball), bytes)
      return { ...pkg, tarball, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    })
    const manifest = normalizeDualManifest(root, dualFixture(identity.testedCommit, identity.testedTree, entries))
    const cli = join(root, 'fixture.mjs')
    writeFileSync(cli, coldCli(entries[0]!.name, entries[0]!.version))
    writeFileSync(join(root, 'pnpm'), '')
    const target = {
      id: probePlatform ? 'CT-cli-' + platform + '-rc5' : 'CT-preseal', host, platform, artifact: 'dsh', dshVersion: 'dsh-' + version,
      modes: ['native', 'enhanced'], backends: [backend],
    }
    const untrusted = vi.fn(() => { throw new Error('unexpected observer access') })
    const managedSource = {
      inspectManagedEvidence: untrusted, readManagedEvidence: untrusted,
      beginCliRun: untrusted, takeObservations: untrusted, close: untrusted,
    }
    const persist = vi.fn((_input: unknown) => { throw new Error('intercept only') })
    let reads = 0
    const report = await runCertifyHost({
      targetId: target.id, managedSource,
      ...(probePlatform ? { caseId, backend, profile: 'dsh-0.2.2-rc.5' } : { artifact: entries[0]!.name }),
      mode: result ? 'native' : undefined,
    }, {
      root, platform, scratchBase: root, env: { PATH: root }, managedSource,
      gitIdentity: () => {
        if (++reads === 1) return identity
        if (dirty) return { ...identity, dirty: true }
        return treeDrift ? { ...identity, testedTree: '3'.repeat(40) } : identity
      },
      buildRequirements: () => probePlatform ? buildCertificationRequirements(undefined, { profile: 'dsh-0.2.2-rc.5' }) : ({
        targets: [target], supportMatrix: [version], errors: [],
        requirements: [{ targetId: target.id, caseId, version, obligations: [] }],
      }),
      readDualArtifactManifest: () => manifest,
      validateArtifact: ({ artifactName }: { artifactName: string }) => manifest.artifacts.find((item: { name: string }) => item.name === artifactName),
      resolveHostRuntime: () => ({ versions: { [version]: { cli, version } } }),
      ...(result ? { loadDriver: () => ({
        HOST: host, SUPPORTED_CASES: [caseId], preflight: () => ({ ok: true }),
        runCase: () => {
          if (driverThrows) throw new Error('SYNTHETIC_CANARY')
          return { status: 'pass', checks, events: [], cleanup: { ok: true }, managedSource, ...result }
        },
      }) } : {}),
      persistCertificationRecord: persist,
      checkCertificationRegistry: () => ({ verdicts: [] }),
    })
    expect(report.preflight.ok, JSON.stringify(report.reasons)).toBe(true)
    expect(report.executions).toHaveLength(result && !probePlatform ? 1 : 2)
    expect(report.certified).toBe(false)
    expect(report.records).toEqual([])
    for (const execution of report.executions) expect(execution.sealed).toBe(false)
    expect(untrusted).not.toHaveBeenCalled()
    if (attempt) {
      expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        status: attempt, caseId,
        ...(attempt === 'FAIL' ? { checks: expect.arrayContaining([expect.objectContaining({
          id: 'plain-allow', result: 'fail',
        })]) } : {}),
      }))
    } else {
      expect(persist).not.toHaveBeenCalled()
    }
    expect(readdirSync(root).some(name => name.startsWith('dsh-cert-'))).toBe(false)
    expect(existsSync(join(root, '.engineering'))).toBe(false)
    return report
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('preserves the exact built-in CLI refusals after Native cold checks and before Enhanced launch', async () => {
  const report = await exercise('cli')
  expect(report.status).toBe('BLOCKED')
  // The pending-plan driver separates cold configuration from supervised cancellation.
  const planDriver = Object.hasOwn(cliDriver, 'enhancedCliCase')
  expect(report.executions).toMatchObject([
    { mode: 'native', status: 'blocked', sealed: false, observation: planDriver
      ? 'pending plan requires the supervised CLI command and receipt ports'
      : 'independent managed CLI observations unavailable' },
    { mode: 'enhanced', status: 'blocked', sealed: false, observation: planDriver
      ? 'CLI Host preconditions are not satisfied: Enhanced CLI requires the exact Linux alpha.4 Host lane and a known package'
      : 'CLI Host preconditions are not satisfied: Enhanced activation is not exposed by the real CLI Host; only Native mode can be certified' },
  ])
})

it('lets ordinary CLI Seatbelt checks reach the intercepted seal port without granting certification', async () => {
  await exercise('cli', { checks: plain }, { caseId: 'ACC-PLAT-010', attempt: 'PASS' })
})

it('does not turn a malformed managed tag into an ordinary check', async () => {
  const report = await exercise('cli', {
    checks: plain.map(check => ({ ...check, capabilities: ['authority.live', null] })),
  }, { caseId: 'ACC-PLAT-010' })
  expect(report.executions[0]).toMatchObject({
    infrastructureFailure: true, reason: 'invalid check from driver',
  })
})

it.each([
  ['ACC-PLAT-001', 'linux', 'bwrap'],
  ['ACC-PLAT-004', 'win32', 'windows-acl'],
])('preserves the built-in blocked result and frozen gaps for both packages on %s', async (caseId, platform, backend) => {
  const observation = 'independent managed CLI observations unavailable'
  const report = await exercise('cli', {
    status: 'blocked', observation, checks: plain, sourceMapping: 'verified',
    environment: { platform, backend, host: 'cli', mode: 'native', dshVersion: version, hostArtifact: 'dsh' },
    events: [{
      observer: 'scripts/lib/certification-drivers/cli.mjs', time: new Date().toISOString(), kind: 'precondition',
      expect: 'independent CLI case observations', actual: observation, result: 'not-run', output: observation,
    }],
  }, { caseId })
  expect(report.status).toBe('BLOCKED')
  expect(report.reasons).toContain('case ' + caseId + ' blocked: ' + observation)
  expect(report.executions).toMatchObject(CERTIFICATION_ARTIFACTS.map(artifactName => ({
    caseId, backend, mode: 'native', version, envVersion: version, artifactName,
    status: 'blocked', sealed: false, observation, missingManagedCapabilities: ['grant.scoped', 'process.confine'],
  })))
  for (const execution of report.executions) expect(execution).not.toHaveProperty('reason')
})

it.each(['ACC-PLAT-001', 'ACC-PLAT-004'])('keeps the native CI probe %s unsealed without an independent collector', async caseId => {
  for (const supplied of [plain, checks]) {
    const report = await exercise('cli', { checks: supplied }, { caseId })
    expect(report.executions[0]).toMatchObject({
      status: 'blocked', sealed: false, reason: 'independent managed CLI observations unavailable',
      missingManagedCapabilities: ['grant.scoped', 'process.confine'],
    })
  }
})

it.each(['ACC-HOST-005', 'ACC-HOST-019', 'ACC-HOST-022', 'ACC-HOST-025', 'ACC-PLAT-009'])(
  'cannot omit the independent observation by dropping check tags on %s', async caseId => {
    const report = await exercise('cli', { checks: plain }, { caseId })
    expect(report.executions[0]).toMatchObject({ status: 'blocked', reason: 'independent managed CLI observations unavailable' })
  },
)

it.each(['authority.live', 'host.confirm'])('blocks an added %s claim even on an ordinary platform slot', async cap => {
  const report = await exercise('cli', {
    checks: plain.map(check => ({ ...check, capabilities: [cap] })),
  }, { caseId: 'ACC-PLAT-010' })
  expect(report.executions[0]).toMatchObject({ status: 'blocked', reason: 'independent managed CLI observations unavailable' })
})

const hosts = ['cli', 'web', 'desktop', 'tui']
const failed = { ...plain[0], result: 'fail' }
const broken = { ...plain[0], capabilities: ['authority.live', null] }
const forged = { kind: 'managed-observation', result: 'pass' }
const ordinary = { caseId: 'ACC-PLAT-010' }
const unverified = { source: 'SOURCE_MAPPING_UNVERIFIED' }

it.each(hosts)('rejects raw claims before check and identity conversion on %s', async host => {
  for (const [bad, event] of [[broken, { kind: 'state', checkId: 'bad' }], [{}, forged]]) {
    const report = await exercise(host, { checks: [bad], events: [event] }, ordinary)
    expect(report.executions[0]).toMatchObject({
      status: 'blocked', infrastructureFailure: true, reason: 'invalid event from driver',
    })
  }
})

it.each(hosts)('preserves a measured failure next to an invalid check in either order on %s', async host => {
  for (const items of [[failed, broken], [broken, failed]]) {
    const report = await exercise(host, {
      status: 'fail', checks: items, events: [{ kind: 'state' }, forged, { kind: 'cleanup' }],
    }, ordinary)
    expect(report.executions[0]).toMatchObject({
      status: 'fail', infrastructureFailure: true, reason: 'invalid event from driver',
      diagnostics: {
        failedCheckCount: 1, invalidCheckCount: 1, eventCount: 2, invalidEventCount: 1,
        failedChecks: [{ kind: 'allow', result: 'fail' }],
        events: [{ kind: 'state' }, { kind: 'cleanup' }],
      },
    })
  }
})

it.each(hosts)('never seals a synthetic failure or a declared infrastructure error on %s', async host => {
  const scenarios = [
    [{ checks: [broken] }, 'invalid check from driver'],
    [{ status: 'fail', checks: plain }, 'FAIL requires a failed driver check'],
    [{ checks: plain, cleanup: { ok: false } }, 'cleanup failed'],
    [{ checks: plain.slice(0, 1), events: [forged] }, 'PASS requires at least one deny check'],
    [{ checks: [failed], status: 'fail', infrastructureFailure: true }, 'driver infrastructure failure'],
    [{ checks: plain, status: 'SYNTHETIC_CANARY' }, 'invalid driver result'],
  ] as const
  for (const [input, reason] of scenarios) {
    const report = await exercise(host, { tui: unverified, ...input }, ordinary)
    expect(report.executions[0]).toMatchObject({ infrastructureFailure: true, reason })
    expect(JSON.stringify(report)).not.toContain('SYNTHETIC_CANARY')
  }
  const report = await exercise(host, {}, { ...ordinary, driverThrows: true })
  expect(report.executions[0]).toMatchObject({ infrastructureFailure: true, reason: 'driver runCase threw' })
  expect(JSON.stringify(report)).not.toContain('SYNTHETIC_CANARY')
})

it.each(hosts)('keeps a fixed first cause even with illegal evidence and malformed identity on %s', async host => {
  for (const items of [plain, [failed, broken]]) {
    const report = await exercise(host, {
      infrastructureFailure: true, observation: 'lost process ownership', events: [forged],
      environment: { host: 'wrong' }, checks: items,
    }, ordinary)
    expect(report.executions[0]).toMatchObject({ reason: 'lost process ownership', infrastructureFailure: true })
  }
})

it.each([
  ['web', 'web-driver-execution'], ['cli', 'cli-driver-execution'],
  ['desktop', 'desktop-probe'], ['tui', 'tui-probe'],
] as const)('does not classify a caught %s driver exception as a measurement', async (host, id) => {
  const completion = { ...failed, id, kind: host === 'cli' || host === 'web' ? 'protocol' : 'state' }
  const report = await exercise(host, { status: 'fail', checks: [...plain, completion], tui: unverified }, ordinary)
  expect(report.executions[0]).toMatchObject({ reason: 'driver infrastructure failure', infrastructureFailure: true })
  expect(report.executions[0]).not.toHaveProperty('diagnostics')
})

const measured = {
  checks: [{ ...failed, actual: 'SYNTHETIC_CANARY' }], tui: unverified,
  events: [{ kind: 'state', result: 'fail', output: JSON.stringify({ path: 'SYNTHETIC_CANARY' }) }],
}
const summary = {
  failedCheckCount: 1, invalidCheckCount: 0, eventCount: 1, invalidEventCount: 0,
  failedChecks: [{ id: 'failure-1', kind: 'allow', result: 'fail', actual: 'failed' }],
  events: [{ kind: 'state', result: 'fail' }],
}

it.each(hosts)('keeps a safe measurement summary if the FAIL port throws on %s', async host => {
  const report = await exercise(host, { ...measured, status: 'fail' }, { ...ordinary, attempt: 'FAIL' })
  expect(report.executions[0]).toMatchObject({ status: 'fail', reason: 'persist failed', diagnostics: summary })
  expect(JSON.stringify(report)).not.toMatch(/SYNTHETIC_CANARY|intercept only/u)
})

it.each(hosts)('retains measurements without changing the dirty-tree verdict on %s', async host => {
  const report = await exercise(host, { ...measured, status: 'fail' }, { ...ordinary, dirty: true })
  expect(report.executions[0]).toMatchObject({
    status: host === 'cli' ? 'fail' : 'blocked',
    reason: 'refusing to seal certification evidence from a dirty working tree', diagnostics: summary,
  })
  expect(JSON.stringify(report)).not.toContain('SYNTHETIC_CANARY')
})

it.each(['web', 'desktop', 'tui'])('keeps blocked %s measurements without attempting to seal', async host => {
  const report = await exercise(host, { ...measured, status: 'blocked' }, ordinary)
  expect(report.status).toBe('BLOCKED')
  expect(report.executions[0]).toMatchObject({ status: 'blocked', diagnostics: summary })
  expect(JSON.stringify(report)).not.toContain('SYNTHETIC_CANARY')
})

it.each(['desktop', 'tui'])('counts %s cleanup failures without exposing their paths or exceeding the limit', async host => {
  const marker = join(tmpdir(), 'SYNTHETIC_CANARY')
  for (const [errors, failures] of [[0, 1], [2, 20]] as const) {
    const report = await exercise(host, {
      ...measured, status: 'fail', events: [forged],
      cleanup: { ok: false, ...(errors ? { errors: Array(errors).fill(marker) } : {}), failures: Array(failures).fill(marker) },
    }, ordinary)
    expect(report.executions[0]).toMatchObject({
      reason: 'invalid event from driver', infrastructureFailure: true,
      cleanup: { driver: {
        ok: false, errorCount: errors + failures,
        errors: Array(Math.min(16, errors + failures)).fill('driver cleanup failed'),
      } },
    })
    expect(JSON.stringify(report)).not.toContain('SYNTHETIC_CANARY')
  }
})

it('exposes only counts and fixed codes around a forged event, including cleanup errors', async () => {
  const marker = 'SYNTHETIC_CANARY'
  const opaque = JSON.stringify({ password: marker, path: join(tmpdir(), 'opaque-location') })
  const report = await exercise('cli', {
    status: 'blocked', observation: opaque,
    checks: [{ ...failed, id: marker, expected: opaque, actual: opaque, assertion: marker }],
    events: [
      { kind: 'state', result: 'pass', output: opaque, expect: marker, observer: marker },
      { ...claims(false)[0], output: 'forged-payload' },
      { kind: marker, result: 'fail', actual: marker, output: join(tmpdir(), 'opaque-location') },
    ],
    cleanup: { ok: false, errors: [opaque], details: marker },
  }, ordinary)
  expect(report.status).toBe('FAIL')
  expect(report.executions[0]).toMatchObject({
    status: 'fail', infrastructureFailure: true, reason: 'invalid event from driver',
    cleanup: { driver: { ok: false, errorCount: 1, errors: ['driver cleanup failed'] } },
    diagnostics: {
      failedCheckCount: 1, invalidCheckCount: 0, eventCount: 2, invalidEventCount: 1,
      failedChecks: [{ id: 'failure-1', kind: 'allow', result: 'fail', actual: 'failed' }],
      events: [{ kind: 'state', result: 'pass' }, { kind: 'other', result: 'fail' }],
    },
  })
  expect(JSON.stringify(report)).not.toMatch(/SYNTHETIC_CANARY|opaque-location|forged-payload|managed-observation/u)
})

it('bounds public diagnostics independently of multibyte text and batch size', async () => {
  const text = '测'.repeat(4096)
  const report = await exercise('web', {
    status: 'fail', checks: Array.from({ length: 40 }, (_, i) => ({ ...failed, id: String(i), actual: text })),
    events: [forged, ...Array.from({ length: 40 }, () => ({ kind: 'state', output: text }))],
  }, ordinary)
  const row = report.executions[0]!
  expect(row).toMatchObject({ diagnostics: { failedCheckCount: 40, eventCount: 40 } })
  expect(JSON.stringify(row)).not.toContain('测')
  expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(4096)
})

it('blocks a CLI pass with all six driver pairs but no independent observation', async () => {
  const report = await exercise('cli', {})
  expect(report.status).toBe('BLOCKED')
  expect(report.executions[0]).toMatchObject({ status: 'blocked', reason: 'independent managed CLI observations unavailable' })
})

it.each(['cli', 'web', 'desktop', 'tui'])('rejects even well-shaped driver observations from %s', async host => {
  const report = await exercise(host, { status: 'blocked', events: claims(false) })
  expect(report.executions[0]).toMatchObject({ infrastructureFailure: true, reason: 'invalid event from driver' })
})

it.each([false, true])('refuses to archive driver-only pairs on PASS (HostRun drift=%s)', async drift => {
  const report = await exercise('web', { events: claims(drift) })
  expect(report.executions[0]).toMatchObject({ status: 'blocked', infrastructureFailure: true })
})

it.each([false, true])('keeps the original CLI infrastructure failure (forged event=%s)', async mixed => {
  const report = await exercise('cli', {
    infrastructureFailure: true, observation: 'lost process ownership',
    ...(mixed ? { status: 'blocked', checks: [failed], events: [forged] } : {}),
  })
  expect(report.status).toBe('FAIL')
  expect(report.executions[0]).toMatchObject({
    observation: 'lost process ownership', reason: 'lost process ownership', infrastructureFailure: true,
    ...(mixed ? { status: 'fail', diagnostics: { invalidEventCount: 1, failedCheckCount: 1 } } : {}),
  })
})

it('keeps a measured failure unsealed when the tree changes before persistence', async () => {
  const report = await exercise('cli', {
    status: 'blocked', checks: [{ ...checks[0], result: 'fail', actual: 'unexpected' }],
  }, { treeDrift: true })
  expect(report.status).toBe('FAIL')
  expect(report.executions[0]).toMatchObject({
    status: 'fail', reason: 'Git commit/tree changed while certification cases were running',
    diagnostics: { failedCheckCount: 1, eventCount: 0 },
  })
})
