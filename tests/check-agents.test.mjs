import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const checker = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/check-agents.mjs')

const policy = (overrides = {}) => ({
  version: 1,
  path: 'AGENTS.md',
  maxBytes: 200,
  maxEffectiveLines: 10,
  maxLineBytes: 200,
  tokenEstimate: { method: 'cjk+ceil(non-cjk/4)', warnAbove: 1000 },
  effectiveLineDefinition: 'non-empty lines',
  forbidNestedAgents: true,
  forbidHtmlComments: true,
  scan: {
    root: '.',
    exclude: ['.git', 'node_modules'],
    rejectSymlinks: true,
  },
  ...overrides,
})

const baseline = (overrides = {}) => ({
  ...policy(),
  established: '2026-12-08',
  authorizations: [],
  ...overrides,
})

function makeRepo({
  agents = '# AGENTS.md\n\n## Purpose\n\nShort.\n',
  policyOverrides = {},
  baselineOverrides = {},
  omitBaseline = false,
  extra = {},
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agents-'))
  fs.mkdirSync(path.join(dir, '.agent/docs-policy'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.agent/docs-policy/agents.json'), JSON.stringify(policy(policyOverrides), null, 2))
  if (!omitBaseline) {
    fs.writeFileSync(path.join(dir, '.agent/docs-policy/agents-baseline.json'), JSON.stringify(baseline(baselineOverrides), null, 2))
  }
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), agents)
  for (const [rel, content] of Object.entries(extra)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return dir
}

function run(dir, extraArgs = []) {
  try {
    const out = execFileSync(process.execPath, [checker, '--root', dir, '--json', ...extraArgs], { encoding: 'utf8' })
    return { code: 0, ...JSON.parse(out) }
  } catch (e) {
    return { code: e.status, ...JSON.parse(e.stdout) }
  }
}

test('normal AGENTS.md passes and reports metrics', () => {
  const dir = makeRepo()
  const res = run(dir)
  assert.equal(res.code, 0)
  assert.equal(res.errors.length, 0)
  assert.ok(res.bytes > 0)
  assert.ok(res.effectiveLines > 0)
  assert.ok(res.tokenEstimate > 0)
})

test('exactly at the byte limit passes; one byte over fails', () => {
  const atLimit = 'x'.repeat(200)
  assert.equal(run(makeRepo({ agents: atLimit })).code, 0)
  const over = 'x'.repeat(201)
  const res = run(makeRepo({ agents: over }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('bytes exceeds')))
})

test('effective line limit is hard', () => {
  const res = run(makeRepo({ agents: 'a\nb\nc\n', policyOverrides: { maxEffectiveLines: 2 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('effective lines exceeds')))
})

test('long-line merging is rejected', () => {
  const res = run(makeRepo({ agents: 'x'.repeat(11), policyOverrides: { maxLineBytes: 10 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('longest line')))
})

test('HTML comments are rejected as hidden content', () => {
  const res = run(makeRepo({ agents: '# AGENTS.md\n<!-- hidden -->\n' }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('HTML comments')))
})

test('nested AGENTS.md is rejected to prevent moving forced content', () => {
  const res = run(makeRepo({ extra: { 'packages/app/AGENTS.md': '# nested\n' } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('nested always-loaded file')))
})

test('symlinks are rejected so nested AGENTS.md cannot hide behind a link', () => {
  const dir = makeRepo()
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agents-outside-'))
  fs.writeFileSync(path.join(outside, 'AGENTS.md'), '# nested\n')
  fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const res = run(dir)
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('symlink in AGENTS scan')))
})

test('CR-only line endings cannot bypass the effective line limit', () => {
  const res = run(makeRepo({ agents: 'a\rb\rc\r', policyOverrides: { maxEffectiveLines: 2 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('effective lines exceeds')))
})

test('a leading BOM-only line is not counted as effective content', () => {
  const res = run(makeRepo({ agents: '\uFEFF\na\n', policyOverrides: { maxEffectiveLines: 1 } }))
  assert.equal(res.code, 0)
  assert.equal(res.effectiveLines, 1)
})

test('token estimate is advisory, not a hard failure', () => {
  const res = run(makeRepo({ agents: 'x'.repeat(100), policyOverrides: { tokenEstimate: { method: 'cjk+ceil(non-cjk/4)', warnAbove: 1 } } }))
  assert.equal(res.code, 0)
  assert.equal(res.errors.length, 0)
  assert.equal(res.warnings.length, 1)
})

test('a larger byte budget than the baseline is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { maxBytes: 201 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('maxBytes')))
})

test('a larger effective-line budget than the baseline is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { maxEffectiveLines: 11 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('maxEffectiveLines')))
})

test('a larger per-line budget than the baseline is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { maxLineBytes: 201 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('maxLineBytes')))
})

test('a higher advisory token threshold than the baseline is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { tokenEstimate: { method: 'cjk+ceil(non-cjk/4)', warnAbove: 1001 } } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('tokenEstimate.warnAbove')))
})

test('disabling nested-AGENTS scanning is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { forbidNestedAgents: false } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('forbidNestedAgents')))
})

test('disabling HTML-comment rejection is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { forbidHtmlComments: false } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('forbidHtmlComments')))
})

test('a new scan exclusion is rejected as a narrowed scan', () => {
  const res = run(makeRepo({ policyOverrides: { scan: { root: '.', exclude: ['.git', 'node_modules', 'src'], rejectSymlinks: true } } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('scan.exclude') && e.includes('src')))
})

test('moving the scan root is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { scan: { root: 'docs', exclude: ['.git', 'node_modules'], rejectSymlinks: true } } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('scan.root')))
})

test('disabling symlink rejection is rejected', () => {
  const res = run(makeRepo({ policyOverrides: { scan: { root: '.', exclude: ['.git', 'node_modules'], rejectSymlinks: false } } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation') && e.includes('scan.rejectSymlinks')))
})

test('a recorded authorization permits one explicit relaxation', () => {
  const res = run(makeRepo({
    policyOverrides: { maxBytes: 201 },
    baselineOverrides: {
      authorizations: [{ field: 'maxBytes', value: 201, approvedBy: 'maintainer', date: '2026-12-08', reason: 'verified growth' }],
    },
  }))
  assert.equal(res.code, 0)
  assert.ok(res.warnings.some((w) => w.includes('authorized policy relaxation') && w.includes('maxBytes')))
})

test('a missing policy baseline is rejected', () => {
  const res = run(makeRepo({ omitBaseline: true }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('missing or invalid agents baseline')))
})

test('an invalid policy baseline is rejected', () => {
  const res = run(makeRepo({ baselineOverrides: { version: 2 } }))
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('agents baseline version must be 1')))
})

test('the baseline cannot be weakened against the PR base without authorization', () => {
  const dir = makeRepo({ policyOverrides: { maxBytes: 300 }, baselineOverrides: { maxBytes: 300 } })
  const base = path.join(os.tmpdir(), `dsh-agents-base-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(base, JSON.stringify(baseline(), null, 2))
  const res = run(dir, ['--base-baseline', base])
  assert.equal(res.code, 1)
  assert.ok(res.errors.some((e) => e.includes('policy relaxation against PR base') && e.includes('maxBytes')))
})

test('an authorized baseline change passes the PR-base comparison', () => {
  const dir = makeRepo({
    policyOverrides: { maxBytes: 300 },
    baselineOverrides: {
      maxBytes: 300,
      authorizations: [{ field: 'maxBytes', value: 300, approvedBy: 'maintainer', date: '2026-12-08', reason: 'verified growth' }],
    },
  })
  const base = path.join(os.tmpdir(), `dsh-agents-base-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(base, JSON.stringify(baseline(), null, 2))
  const res = run(dir, ['--base-baseline', base])
  assert.equal(res.code, 0)
  assert.ok(res.warnings.some((w) => w.includes('authorized policy relaxation against PR base')))
})
