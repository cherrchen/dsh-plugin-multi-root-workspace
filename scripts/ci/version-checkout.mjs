// This runs under the version lane's supervised source step, before pnpm install.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'

function checkoutVersion(workspace, destination, sha) {
  if (!isAbsolute(workspace) || pathToFileURL(workspace).host || !/^[a-f0-9]{40}$/u.test(sha)) {
    throw new Error('Invalid local CI source or commit')
  }
  const source = realpathSync.native(workspace)
  const cwd = realpathSync.native(destination)
  if (!existsSync(join(source, '.git')) || readdirSync(cwd).length) throw new Error('Expected a checkout and an empty lane')
  const url = pathToFileURL(source)
  if (url.host) throw new Error('Expected a local CI workspace')

  // Do not inherit a repository, credential helper, URL rewrite or object store.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)))
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.git', 'empty-global-config'),
    GIT_ALLOW_PROTOCOL: 'file', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  })
  const git = (dir, ...args) => execFileSync('git', ['-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false', ...args], {
    cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const identity = dir => {
    const [commit, tree, shallow] = git(dir, 'rev-parse', 'HEAD^{commit}', 'HEAD^{tree}', '--is-shallow-repository').split(/\r?\n/u)
    if (commit !== sha || !/^[a-f0-9]{40}$/u.test(tree) || shallow !== 'false') {
      throw new Error('Unexpected CI commit or incomplete history')
    }
    if (git(dir, 'status', '--porcelain', '--untracked-files=normal')) throw new Error('Dirty initial CI checkout')
    return tree
  }

  const tree = identity(source)
  git(cwd, 'init', '--quiet', '--template=')
  // A local fetch retains the ancestors used by migration checks without
  // sharing mutable refs, configuring a remote or copying checkout metadata.
  git(cwd, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
    '--no-auto-maintenance', url.href, sha)
  git(cwd, 'checkout', '--quiet', '--detach', sha)
  if (identity(cwd) !== tree) throw new Error('Unexpected CI checkout tree')
  return tree
}

const { GITHUB_WORKSPACE, GITHUB_SHA } = process.env
const tree = checkoutVersion(GITHUB_WORKSPACE, process.cwd(), GITHUB_SHA)
console.log('Checked out ' + GITHUB_SHA + ' tree ' + tree)
