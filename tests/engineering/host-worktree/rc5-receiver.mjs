// H30 regression: run the REAL managed-directory receiver() against a chosen
// DSH install tree (rc.5 or alpha.4) and verify the private fs adapter seams:
//   * LocalFileSystem.Config stays callable and produces the cwd default
//   * the inner service's `files` borrow is harmless when absent (rc.5) and
//     present (0.2.3-alpha.4)
//   * legitimate list/stat/read/readBytes ops pass the guarded reader
//   * a throw during construction OR mount releases BOTH isolated contexts
//
// Run:  node tests/engineering/host-worktree/rc5-receiver.mjs
//   or  DSH_PROBE_ROOT=/path/to/rc5/install node tests/engineering/host-worktree/rc5-receiver.mjs
// Loopback only: temp dirs, in-process services, no network.
import { stripTypeScriptTypes } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const dshRoot = process.env.DSH_PROBE_ROOT ?? repo
const out = []
const check = (name, ok, detail = '') => {
  out.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) process.exitCode = 1
}

// ---- Stage: real transpiled source + real rc.5/alpha.4 packages ------------
const stage = mkdtempSync(join(tmpdir(), 'h30-rcv-'))
let ws
try {
  mkdirSync(join(stage, 'stubs'), { recursive: true })
  mkdirSync(join(stage, 'node_modules/@deepseek-ai'), { recursive: true })

  // Track every Context the adapter constructs so teardown is observable.
  const cordisIndex = join(dshRoot, 'node_modules/@deepseek-ai/cordis/lib/index.js')
  mkdirSync(join(stage, 'node_modules/@deepseek-ai/cordis'), { recursive: true })
  writeFileSync(join(stage, 'node_modules/@deepseek-ai/cordis/package.json'),
    JSON.stringify({ name: '@deepseek-ai/cordis', version: 'probe', type: 'module', exports: { '.': './index.mjs' } }))
  writeFileSync(join(stage, 'node_modules/@deepseek-ai/cordis/index.mjs'), [
    `import * as real from ${JSON.stringify(pathToFileURL(cordisIndex).href)}`,
    `export * from ${JSON.stringify(pathToFileURL(cordisIndex).href)}`,
    `export const __contexts = []`,
    `export class Context extends real.Context {`,
    `  constructor() {`,
    `    super(); __contexts.push(this)`,
    `    const inner = this.fiber.dispose.bind(this.fiber)`,
    `    this.__disposes = 0`,
    `    this.fiber.dispose = async () => { this.__disposes++; return inner() }`,
    `  }`,
    `}`,
  ].join('\n'))
  for (const pkg of ['dsh-fs-local', 'dsh-api-workspace-files', 'dsh-typert-protocol']) {
    symlinkSync(join(dshRoot, `node_modules/@deepseek-ai/${pkg}`),
      join(stage, `node_modules/@deepseek-ai/${pkg}`), 'junction')
  }

  // Real source, types stripped; only sibling imports are stubbed.
  const stubNames = {
    'method-wrapper': ['wrapMethod'],
    'installed-authority': ['installedAuthority'],
    'managed-display': ['watchRevision'],
    'root-gate': ['installedFileSource', 'readInstalledRoots', 'recheckLiveSession', 'resolveRootLiveSession', 'rootOriginOf'],
  }
  for (const [file, names] of Object.entries(stubNames)) {
    writeFileSync(join(stage, `stubs/${file}.mjs`),
      names.map(n => `export function ${n}() { throw new Error('probe-stub: ${n} must not run on the receiver path') }`).join('\n'))
  }
  let source = stripTypeScriptTypes(readFileSync(join(repo, 'src/production/managed-directory.ts'), 'utf8'), { mode: 'strip' })
  source = source.replace(/from '(\.\.?\/)([^']+)\.ts'/g, (_m, _pre, base) => `from './stubs/${base}.mjs'`)
  source += '\nexport { receiver }\n'
  writeFileSync(join(stage, 'managed-directory.mjs'), source)

  const { receiver } = await import(pathToFileURL(join(stage, 'managed-directory.mjs')).href)
  const pkg = name => pathToFileURL(join(stage, `node_modules/@deepseek-ai/${name}/lib/index.js`)).href
  const { Context, __contexts } = await import(pathToFileURL(join(stage, 'node_modules/@deepseek-ai/cordis/index.mjs')).href)
  const { LocalFileSystem } = await import(pkg('dsh-fs-local'))
  const { WorkspaceFiles } = await import(pkg('dsh-api-workspace-files'))
  const fsLocal = requirePkgVersion('dsh-fs-local')
  check('imports resolved', typeof receiver === 'function' && typeof LocalFileSystem === 'function' && typeof WorkspaceFiles === 'function', `dsh-fs-local@${fsLocal}`)

  function requirePkgVersion(name) {
    try { return JSON.parse(readFileSync(join(dshRoot, `node_modules/@deepseek-ai/${name}/package.json`), 'utf8')).version }
    catch { return '?' }
  }
  // On cordis 4.1/4.2 the ROOT fiber's dispose() is restart(): it unloads all
  // fiber-owned provisions (fs, workspaceFiles) then reloads nothing. A leaked
  // context never called dispose, so assert BOTH: dispose() ran once AND the
  // service bindings are gone.
  const gone = (ctx, name) => { try { return ctx[name] === undefined } catch { return true } }
  const disposed = ctx => (ctx.__disposes ?? 0) >= 1 && gone(ctx, 'fs') && gone(ctx, 'workspaceFiles')

  // ---- Seam 1: LocalFileSystem.Config -------------------------------------
  ws = mkdtempSync(join(tmpdir(), 'h30-ws-'))
  const root = realpathSync(ws)
  mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub/inner.txt'), 'member\n')
  writeFileSync(join(root, 'file.txt'), 'hello h30\n')
  const cfg = LocalFileSystem.Config({ cwd: root })
  check('LocalFileSystem.Config callable', cfg?.cwd === root && Number.isSafeInteger(cfg.diffBasisMaxBytes))

  // ---- Seam 2: inner service construction + files presence ----------------
  const probeCtx = new Context()
  const inner = new LocalFileSystem(probeCtx, cfg)
  const files = Reflect.get(inner, 'files')
  let fsOnCtx = 'THREW'
  try { fsOnCtx = probeCtx.fs } catch { /* accessor may throw when undeclared */ }
  check('inner LocalFileSystem constructs on a bare Context', inner instanceof LocalFileSystem)
  check('fs registered on the context', fsOnCtx === inner || typeof fsOnCtx === 'object', String(fsOnCtx).slice(0, 60))
  out.push(`INFO inner.files = ${files === undefined ? 'undefined (rc.5 self-contained methods)' : typeof files}`)

  // ---- Real receiver: legitimate ops through the guarded reader ------------
  const hostCtx = new Context()
  const service = new WorkspaceFiles(hostCtx, WorkspaceFiles.Config({}))
  check('upstream WorkspaceFiles constructs', service instanceof WorkspaceFiles)

  const signal = AbortSignal.timeout(15000)
  const dir = join(root, 'sub')
  const dirRoute = { root, target: dir, physical: () => realpathSync(dir), regular: () => false, admitted: async read => read() }
  const n0 = __contexts.length
  const r = await receiver(service, dirRoute, signal)
  check('receiver mounts backend', r.backend instanceof WorkspaceFiles)
  check('receiver created isolated+peer contexts', __contexts.length - n0 === 2, `${__contexts.length - n0} contexts`)

  const scope = { workspaceRoot: root }
  const listing = await r.backend.list(scope, dirRoute.target, signal)
  check('list on member dir returns entries', Array.isArray(listing?.entries) && listing.entries.some(e => e.name === 'inner.txt'), JSON.stringify(listing?.entries?.map(e => e.name)))

  // File read via the installed-port content hand-off.
  const fileTarget = join(root, 'file.txt')
  const fileRoute = { root, target: fileTarget, physical: () => realpathSync(fileTarget), regular: () => true, admitted: async read => read() }
  const text = 'hello h30\n'
  const rf = await receiver(service, fileRoute, signal, { text })
  const page = await rf.backend.read(scope, fileRoute.target, {}, signal)
  check('read returns admitted content', String(page?.text).includes('hello h30') && page?.eof === true, JSON.stringify(page))
  const stat = await rf.backend.stat(scope, fileRoute.target, signal)
  check('stat on member file', stat?.version !== undefined && stat?.bytes === 10, JSON.stringify(stat))

  const bytes = new TextEncoder().encode(text)
  const rb = await receiver(service, fileRoute, signal, { bytes })
  const got = await rb.backend.readBytes(scope, fileRoute.target, {}, signal)
  check('readBytes returns admitted bytes', Buffer.from(got?.data ?? []).equals(Buffer.from(bytes)), `${got?.data?.length} bytes`)

  const window = service.resolveWindow({ offset: 0, length: 5 }, fileRoute.target)
  const windowBytes = new TextEncoder().encode('hello')
  const rw = await receiver(service, fileRoute, signal, { bytes: windowBytes, window })
  const slice = await rw.backend.readBytes(scope, fileRoute.target, { range: { offset: 0, length: 5 } }, signal)
  check('readByteRange returns admitted window', Buffer.from(slice?.data ?? []).toString() === 'hello', JSON.stringify(slice?.data?.length))

  // ---- Denials ------------------------------------------------------------
  const denied = async call => {
    try { await call(); return 'NO-THROW' } catch (e) { return e?.code ?? String(e) }
  }
  check('list outside route denied', await denied(() => r.backend.list(scope, join(root, 'file.txt'), signal)) === 'workspace-file/outside-workspace')
  check('foreign root spelling denied', await denied(() => r.backend.list({ workspaceRoot: dirname(root) }, dirRoute.target, signal)) === 'workspace-file/outside-workspace')

  // ---- live(): post-live directory ops deny, stat stays admitted -----------
  {
    const rl = await receiver(service, dirRoute, signal)
    rl.live()
    check('listDir denied after live()', await denied(() => rl.backend.list(scope, dirRoute.target, signal)) === 'workspace-file/outside-workspace')
    check('resolve denied after live()', await denied(() => rl.backend.stat(scope, fileRoute.target, signal)) === 'workspace-file/outside-workspace')
    await rl.dispose()
  }

  // ---- Seam 3: disposal on all throw paths --------------------------------
  await r.dispose(); await rf.dispose(); await rb.dispose(); await rw.dispose()
  check('happy-path dispose releases both contexts', __contexts.slice(n0).every(disposed), `${__contexts.slice(n0).filter(disposed).length}/${__contexts.length - n0} disposed`)

  const nThrow = __contexts.length
  const thrownConfig = await receiver(service, { ...dirRoute, root: 42 }, signal).catch(e => e)
  check('bad Config input throws', thrownConfig instanceof Error, String(thrownConfig).slice(0, 80))
  check('construction throw releases both contexts', __contexts.slice(nThrow).every(disposed) && __contexts.length === nThrow + 2,
    `${__contexts.slice(nThrow).filter(disposed).length}/${__contexts.length - nThrow}`)

  const svc2ctx = new Context()
  const svc2 = new WorkspaceFiles(svc2ctx, WorkspaceFiles.Config({}))
  Object.defineProperty(svc2, 'config', { configurable: true, get() { throw new Error('probe: mount config failure') } })
  const nMount = __contexts.length
  const thrownMount = await receiver(svc2, dirRoute, signal).catch(e => e)
  check('mount throw propagates', thrownMount instanceof Error && thrownMount.message === 'probe: mount config failure', String(thrownMount).slice(0, 80))
  check('mount throw releases both contexts', __contexts.slice(nMount).every(disposed) && __contexts.length === nMount + 2,
    `${__contexts.slice(nMount).filter(disposed).length}/${__contexts.length - nMount}`)

  await probeCtx.fiber.dispose(); await hostCtx.fiber.dispose(); await svc2ctx.fiber.dispose()
  check('probe contexts disposed', disposed(probeCtx) && disposed(hostCtx) && disposed(svc2ctx))
} finally {
  rmSync(stage, { recursive: true, force: true })
  if (ws) rmSync(ws, { recursive: true, force: true })
}
console.log(out.join('\n'))
console.log(`RESULT ${process.exitCode === 1 ? 'FAIL' : 'PASS'}`)
