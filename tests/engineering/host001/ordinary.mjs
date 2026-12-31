import { spawn, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import * as host from '@deepseek-ai/dsh-app-boot'
import { parseWebEntryUrl } from '../../../scripts/lib/certification-drivers/web.mjs'
import { browse, id, stage } from './play.mjs'
if (!process.env.HOME?.startsWith('/private/tmp/h001-')) throw Error('use browser.mjs')
const base = mkdtempSync(join(process.env.HOME, 'ordinary-'))
const home = join(base, 'home'), cwd = join(base, 'ws'), dir = join(home, 'profiles/web')
const cli = realpathSync('node_modules/@deepseek-ai/dsh/lib/bin.js')
const out = { version: host.getDshRuntimeVersion(), step: 'setup' }
const tgz = resolve(process.argv[2])
let child, done
try {
  mkdirSync(cwd)
  host.initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  out.digest = stage(dir, tgz)
  const manifest = host.readProfileManifest('web', dir)
  host.writeProfileBundles(dir, { ...manifest, dependencies: { [id]: 'file:' + tgz } }, [...manifest.dsh.profile.bundles, id])
  const env = { PATH: process.env.PATH, HOME: base, DSH_HOME: home, TMPDIR: base, DSH_TELEMETRY_DISABLED: '1', DSH_MULTI_ROOT_COMPAT: 'enforce', npm_config_offline: 'true' }
  const dump = spawnSync(process.execPath, [cli, '--profile', 'web', '--dump-config'], { cwd, env, encoding: 'utf8' })
  out.config = dump.status === 0 && dump.stdout.includes("name: '" + id + "'")
  out.step = 'web'
  child = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let buf = '', auth
  for (const stream of [child.stdout, child.stderr]) stream.on('data', c => { buf += c; auth ??= parseWebEntryUrl(buf) })
  done = new Promise(resolve => child.on('close', (code, signal) => { out.exit = { code, signal }; resolve() }))
  for (let i = 0; !out.exit && !auth && i < 250; i++) await new Promise(r => setTimeout(r, 100))
  if (!auth) { out.issue = buf.match(/ERR_[A-Z_]+|EPERM|EACCES|ENOTFOUND|EADDRINUSE|MODULE_NOT_FOUND/gu)?.slice(-5); throw Error('no-web') }
  await browse(auth, base, out)
} catch (e) { out.error = e.name; out.location = e.stack?.match(/(play|ordinary)\.mjs:\d+/u)?.[0]; out.kind = e.message.match(/EPERM|EACCES|ENOTFOUND|EADDRINUSE|ERR_[A-Z_]+|Target closed|Executable doesn't exist|Timeout/gu)?.slice(0, 2) }
finally {
  if (child && !out.exit) { child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 6000); await done; clearTimeout(timer) }
  rmSync(base, { recursive: true, force: true })
  out.passed = !!(out.control && out.config && out.exit?.code === 0 && out.errors.length === 0)
  if (!out.passed) process.exitCode = 1
  console.log(JSON.stringify(out))
}
