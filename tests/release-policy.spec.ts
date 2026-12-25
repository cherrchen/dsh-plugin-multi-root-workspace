import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { notesBase, releasePolicy } from '../scripts/release-policy.mjs'

it.each([
  ['0.1.32', 'v0.1.32', 'develop'],
  ['0.1.32', 'v0.1.31', 'main'],
  ['0.1.032', 'v0.1.032', 'main'],
  ['0.1.32-beta.1', 'v0.1.32-beta.1', 'main'],
  ['0.2.0-beta.1', 'v0.2.0-beta.1', 'develop'],
  ['0.2.0', 'v0.2.0', 'main'],
  ['0.1.32+build', 'v0.1.32+build', 'main'],
])('rejects %s / %s on %s', (version, tag, branch) => {
  expect(() => releasePolicy(version, tag, branch)).toThrow()
})

it('requires an explicit first baseline and preserves the entire stable promotion range', () => {
  const line = releasePolicy('0.1.0', 'v0.1.0')
  expect(notesBase(line, '0.1.0', [])).toBeNull()
  expect(() => notesBase(line, '0.1.2', [])).toThrow()
  const promotion = { first: '0.2.0', baseline: 'v0.1.31' }
  expect(notesBase(promotion, '0.2.0', ['v0.1.31', 'v0.2.0-beta.9'])).toBe('v0.1.31')
  expect(() => notesBase(promotion, '0.2.0', ['v0.2.0-beta.9'])).toThrow()
})

it('dry-runs release preparation, channel and notes offline in a forked repository', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-policy-'))
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GITHUB_REF: 'refs/tags/v0.1.12', RELEASE_PHASE: 'B' },
  }).trim()
  const git = (...args: string[]) => run('git', ...args)
  const script = (name: string, ...args: string[]) => run(process.execPath, 'scripts/' + name + '.mjs', ...args)
  const tag = (name: string) => git('tag', '-a', name, '-m', name)
  try {
    mkdirSync(join(cwd, 'scripts'))
    for (const name of ['release-policy', 'bump-version', 'release-channel', 'release-notes']) {
      const path = 'scripts/' + name + '.mjs'
      copyFileSync(path, join(cwd, path))
    }
    git('init', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.org')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'tag.gpgsign', 'false')
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      version: '0.1.9', repository: { url: 'https://github.com/example/test' },
    }, null, 2))
    git('add', '.')
    git('commit', '-m', 'initial')
    tag('v0.1.9')
    git('checkout', '-b', 'develop')
    expect(() => script('bump-version', '0.2.0-beta.1')).toThrow()
    expect(() => script('bump-version', 'patch')).toThrow()
    expect(git('status', '--porcelain')).toBe('')
    git('commit', '--allow-empty', '-m', 'unmerged')
    tag('v0.1.11')
    git('checkout', 'main')
    expect(() => script('bump-version', '0.1.10', '--pre', 'beta')).toThrow()
    expect(() => script('bump-version', '0.1.8')).toThrow()
    expect(() => script('bump-version', 'minor')).toThrow()
    expect(() => script('bump-version', 'prerelease', '--pre', 'beta')).toThrow()
    expect(git('status', '--porcelain')).toBe('')
    script('bump-version', 'patch', '--tag')
    git('commit', '--allow-empty', '-m', 'feat: retained change')
    tag('v0.2.0-beta.1')
    tag('v0.1.99')
    git('tag', 'v0.1.12')
    expect(() => script('release-channel')).toThrow()
    git('tag', '-d', 'v0.1.12')
    script('bump-version', '0.1.12')
    git('commit', '-am', 'candidate')
    git('tag', 'v0.1.12')
    expect(() => script('release-channel')).toThrow(/annotated/)
    git('tag', '-d', 'v0.1.12')
    tag('v0.1.12')
    expect(script('release-channel')).toBe('branch=main\ntag=latest\nprerelease=false')
    const notes = script('release-notes', 'v0.1.12')
    expect(notes).toContain('v0.1.10...v0.1.12')
    expect(notes).toContain('retained change')
    expect(notes).not.toContain('unmerged')
    git('commit', '--allow-empty', '-m', 'different SHA')
    expect(() => script('release-channel')).toThrow(/annotated/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 30000)
