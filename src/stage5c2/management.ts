// @ts-nocheck
/**
 * dsh-plugin-multi-root-workspace — management plane (shared by Native and
 * Enhanced modes).
 *
 * R4 Final Closure evidence fixture ("Single Artifact, Dual Activation
 * Modes"). It consumes the shared Round 4 Core (experiments/round4-shared) and
 * never copies its authorization store:
 *   - Profile identity: shared Core host-derived ProfileContext (profileContext).
 *   - Live authority: ONE owner handle (or an authenticated follower) for the
 *     whole host; no per-operation owner.
 *   - Application use cases: capability-gated grantRoot/revokeRoot/setSetting
 *     through that one handle; ordinary settings never authorize.
 *   - UI adapter: host settings namespace "multiRoot" + human "/multi-root"
 *     command (never a model-invocable tool).
 *
 * Native Mode: the default bundle patch inserts only management rows, so
 * ctx.fs/ctx.sandbox stay native; an admitted read-write root is applied to the
 * live Session through the public ctx.sandboxPolicy.registerWritableRoot seam.
 * Enhanced Mode: composition is done pre-composition by the launcher-owned
 * overlay (activation/host.patch.yml); this row then reports effective mode and
 * keeps the same use cases/authority.
 */
import z from '@deepseek-ai/schemastery'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { core } from './core-api.ts'
import { openOrProvisionProfile } from './provision.ts'
import {
  ACTIVATION_SCHEMA, historyPath, readEffective, readUninstalledMarker,
  uninstalledPath, ensureActivationDir,
} from './activation.ts'
import { artifactDigest, artifactRootFrom, coreSha256 } from './digest.ts'
import { inspectProfileConflicts } from './profile-inspect.ts'
import { markMirrorRefresh } from './settings.ts'

export const name = 'dsh-plugin-multi-root-workspace'
export const inject = ['commands']

export const Config = z.object({
  logDir: z.string().default(''),
  artifactName: z.string().default('dsh-plugin-multi-root-workspace'),
  requiredCoreSchema: z.natural().default(2),
})

const PKG_ROOT = artifactRootFrom(import.meta.url)
const BRAND_FS = Symbol.for('stage5c2.enhanced.fs')
const BRAND_SANDBOX = Symbol.for('stage5c2.enhanced.sandbox')
const CLAIM = Symbol.for('stage5c2.management.claim')
const CORE_SETTING_NS = 'multiRoot'
const UI_NAMESPACE = 'multi-root'
const DESIRED_KEY = 'desiredMode'
const PROTECTED_KEY = 'protectedPaths'
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'move', 'delete', 'bash', 'terminal_send'])
const PROCESS_TOOLS = new Set(['bash', 'terminal_send'])
const MODES = new Set(['native', 'enhanced'])

const SUPPORTED_CONTRACT = 'native-contract-unsupported'

function sha256 (value) { return createHash('sha256').update(value).digest('hex') }

function readJsonFile (path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function writePrivateJson (path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
}

function versionOf (root) {
  const manifest = readJsonFile(join(root, 'package.json'))
  return { name: manifest?.name ?? null, version: manifest?.version ?? null }
}

/**
 * Attested-IPC endpoint. The socket lives in a short, uid-private directory so
 * macOS `sun_path` (104 bytes) cannot truncate an arbitrarily deep DSH_HOME.
 */
function coreSocketPath (storeId) {
  if (process.platform === 'win32') return '\\\\.\\pipe\\LOCAL\\dsh-multi-root-' + storeId.slice(0, 32)
  // Use /tmp, not os.tmpdir(): macOS returns a long per-user path that exceeds
  // sun_path's 104-byte limit once the store id is appended.
  const dir = process.platform === 'win32' ? '' : join('/tmp', 'dsh-multi-root-' + process.getuid())
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = statSync(dir)
  if (!info.isDirectory() || Number(info.uid) !== process.getuid() || (Number(info.mode) & 0o077) !== 0) {
    throw new Error('unsafe multi-root IPC directory: ' + dir)
  }
  return join(dir, storeId.slice(0, 32) + '.sock')
}

export function apply (ctx, config) {
  const profile = ctx.get('profileContext')
  const logDir = config.logDir !== '' ? config.logDir : (process.env.STAGE5C2_LOG_DIR ?? '')
  const journal = (event, data) => {
    if (logDir === '') return
    try {
      mkdirSync(logDir, { recursive: true })
      appendFileSync(join(logDir, 'management.log'), JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, data: data ?? {} }) + '\n')
    } catch {}
  }
  const self = versionOf(PKG_ROOT)
  const state = {
    phase: 'starting', detail: null, role: null, core: null, coreCtx: null,
    profileView: null, owner: null, follower: null, socketPath: null,
    profile, home: profile?.home ?? null, profileName: profile?.name ?? null,
    storeId: null, installedDigest: null, effective: null, reinstallPending: false,
    statusCache: null, restrictions: new Map(), bindings: new Map(), bindingRevision: new Map(), claimed: false,
    uninstalledMarker: null, coreSha256: null, inertCode: null, inertDetail: null,
  }
  const setPhase = (phase, detail, code) => {
    state.phase = phase
    state.detail = detail ?? null
    state.inertCode = code ?? null
    journal('phase', { phase, detail: detail ?? null, code: code ?? null })
  }
  const settingsPath = () => state.home === null || state.profileName === null ? null : historyPath(state.home, state.profileName)
  // Production default is full kernel attestation. The explicit test seam is
  // never set by product code and is recorded in every evidence run.
  const peerPolicy = () => {
    if (process.env.DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED === '1') {
      journal('peer-policy-relaxed-for-test-harness', { uid: process.getuid() })
      return core.kernel.PEER_POLICY.labChildren(process.getuid())
    }
    return core.kernel.PEER_POLICY.strict(process.getuid())
  }

  // ── service surface (available immediately; every method waits for ready) ──
  let resolveReady
  const ready = new Promise(resolve => { resolveReady = resolve })
  const service = {
    namespace: UI_NAMESPACE,
    fields: [
      'desiredMode', 'effectiveMode', 'pendingRestart', 'activationGeneration', 'status',
    ],
    ready,
    status: async () => await statusView(),
    settingsView: async () => await settingsView(),
    hostOperation: async (op, args) => await hostOperation(op, args ?? {}),
    commandLine: async (agent, line) => await dispatchCommand(agent, line),
    evaluateAccess: async request => await evaluateAccess(request ?? {}),
    sandboxPolicyFor: async policy => await sandboxPolicyFor(policy),
  }
  // One management/Core claim per host process: a second copy of the single
  // artifact is deduped SYNCHRONOUSLY before it can provide a conflicting
  // service or open a second Core authority.
  if (profile !== undefined && profile !== null) {
    const existingClaim = globalThis[CLAIM]
    if (existingClaim !== undefined) {
      journal('duplicate-artifact-refused', { existing: existingClaim, profileName: profile.name })
      setPhase('inert', 'a second copy of the single artifact tried to run in the same host/profile (deduped before any Core activation)', 'duplicate-artifact-copy')
      ctx.effect(() => () => {}, 'multi-root.management.duplicate-noop()')
      return service
    }
    globalThis[CLAIM] = { profileName: profile.name, version: self.version, pid: process.pid }
    state.claimed = true
  }
  ctx.provide('multiRoot', service)
  journal('management-applied', { version: self.version, pid: process.pid })

  // ── human-command surface: registered through ctx.commands only ─────────────
  const _commandDisposer = ctx.commands.register({
    name: 'multi-root',
    description: 'Multi-root workspace management (human command): status, grant/revoke durable roots through the shared Core, choose desired Native/Enhanced mode. Never a model-invocable tool.',
    input: { hint: 'status | grant <absolute-dir> [read-only|read-write] [key=<key>] | revoke <key|absolute-dir> | mode native|enhanced | protected add|remove <absolute-dir> | migrate [legacy-json] | confirm-reinstall' },
    handler: async ({ agent, rawInput }) => {
      await ready.catch(() => {})
      return await dispatchCommand(agent, rawInput)
    },
  })

  // ── unsupported-contract denial surface (Native Mode) ──────────────────────
  const _preExecute = ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec?.agent?.session
    if (session !== undefined && session !== null) {
      // Bind against the EXACT Session object the upstream tool will resolve
      // its policy from. sessions.list() may expose a different proxy, and a
      // registration keyed by that proxy is invisible to bash/PTY.
      await ensureSessionBinding(session)
    }
    const restriction = session === undefined ? undefined : state.restrictions.get(String(session.id))
    if (restriction !== undefined && WRITE_TOOLS.has(exec.name)) {
      journal('native-contract-refused-tool', { tool: exec.name, code: restriction.code, sessionId: String(session.id) })
      return { kind: 'deny', reason: restriction.code + ': ' + restriction.message + ' requiredMode=' + restriction.requiredMode + '. Enable Enhanced Mode with /multi-root mode enhanced, then run bin/activate.mjs and bin/launch-enhanced.mjs.' }
    }
    if (session !== undefined && session !== null && PROCESS_TOOLS.has(exec.name) && effectiveMode().mode === 'enhanced' && state.phase === 'ready') {
      // The upstream process path may skip sandboxPolicyFor under full access;
      // evaluate the same fail-closed process policy here before any bash/PTY
      // can run with an unexpressible read-only/protected boundary.
      try { await sandboxPolicyFor(currentPolicy(session)) } catch (error) {
        journal('enhanced-process-policy-refused', { tool: exec.name, code: error?.code ?? null, message: String(error?.message ?? error), sessionId: String(session.id) })
        return { kind: 'deny', reason: String(error?.message ?? error) }
      }
    }
    return next()
  })

  // ── session binding lifecycle ──────────────────────────────────────────────
  const _onCreated = ctx.on('session/created', session => { void ready.then(() => bindSession(session)).catch(() => {}) })
  const _onDisposed = ctx.on('session/disposed', session => { disposeBindings(String(session.id)) })

  // ── bootstrap (async, fail-safe) ───────────────────────────────────────────
  const bootstrap = async () => {
    try {
      if (profile === undefined || profile === null) { setPhase('inert', 'no profileContext: this artifact only runs inside a DSH profile host', 'not-a-profile-host'); return }
      if (!process.env.DSH_HOME) process.env.DSH_HOME = profile.home
      state.core = core
      const prepared = await openOrProvisionProfile(profile)
      const coreCtx = prepared.ctx
      state.coreCtx = coreCtx
      state.profileView = prepared.profile
      state.storeId = prepared.profile.storeId
      state.installedDigest = artifactDigest(PKG_ROOT)
      journal('identity-ok', { storeId: state.storeId, profileName: profile.name, installedDigest: state.installedDigest })
      state.coreSha256 = coreSha256(PKG_ROOT)
      journal('core-hash', { coreSha256: state.coreSha256 })
      // provider-replacing / legacy package coexistence is refused BEFORE Core activation
      const conflict = inspectProfileConflicts(profile.dir, config.artifactName)
      if (conflict.conflicts.length > 0) {
        setPhase('inert', 'a legacy/provider-replacing package coexists in this Profile; the management plane refuses to activate the shared Core', 'legacy-package-conflict')
        state.inertDetail = conflict
        journal('legacy-package-conflict', conflict)
        return
      }
      // artifact/Core compatibility gate (before any Core activation): a v?? artifact
      // that requires a different Core schema refuses instead of mixing generations.
      const projection = core.authority.projectionSnapshot(coreCtx)
      journal('core-schema', { required: Number(config.requiredCoreSchema ?? 1), actual: Number(projection.schema), protocol: projection.protocol })
      if (Number(config.requiredCoreSchema ?? 1) !== Number(projection.schema)) {
        setPhase('inert', 'this artifact requires Core schema ' + Number(config.requiredCoreSchema ?? 1) + ' but the installed shared Core is schema ' + Number(projection.schema) + '; refusing mixed generations', 'core-schema-unsupported')
        return
      }
      state.uninstalledMarker = readUninstalledMarker(profile.home, profile.name)
      state.reinstallPending = state.uninstalledMarker !== null
      // ONE live owner for the whole host; a second host becomes an authenticated follower
      const authority = core.authority
      try {
        state.owner = await authority.openOwner(coreCtx, { ownerId: 'stage5c2-host-' + process.pid })
        state.role = 'owner'
        const stateDir = join(profile.home, 'host', 'multi-root')
        mkdirSync(stateDir, { recursive: true, mode: 0o700 })
        // macOS sun_path is 104 bytes; the isolated Lab home is too deep for a
        // socket there, so the endpoint lives in the platform temp dir and a
        // 0600 pointer file under the profile home publishes it.
        const socketPath = coreSocketPath(state.storeId)
        if (process.platform !== 'win32') { try { if (existsSync(socketPath)) unlinkSync(socketPath) } catch {} }
        try {
          await state.owner.serve({ socketPath, policy: peerPolicy() })
          state.socketPath = socketPath
          writePrivateJson(join(stateDir, profile.name + '.sock.path'), {
            schema: 2, socketPath, pid: process.pid, profileName: profile.name,
            storeId: state.storeId, generation: state.owner.info?.generation ?? null,
            serving: true, servedAt: new Date().toISOString(),
          })
        } catch (error) {
          journal('serve-error', { code: error?.code ?? null, message: String(error?.message ?? error) })
        }
        journal('owner-opened', { generation: state.owner.info?.generation ?? null, socketPath })
      } catch (error) {
        const code = error?.code ?? null
        journal('owner-open-refused', { code, message: String(error?.message ?? error) })
        if (code === 'owner-active' || code === 'owner-stale-live-pid' || code === 'authority-busy') {
          // bounded rediscovery: a host may be restarting/handing over, so re-read
          // the 0600 pointer and retry the challenge-bound attach instead of
          // trusting one stale endpoint.
          const pointerFile = join(profile.home, 'host', 'multi-root', profile.name + '.sock.path')
          let attached = false
          let lastError = null
          const deadline = Date.now() + 15000
          while (!attached && Date.now() < deadline) {
            const pointer = readJsonFile(pointerFile)
            const socketPath = typeof pointer?.socketPath === 'string' ? pointer.socketPath : join(profile.home, 'host', 'multi-root', profile.name + '.sock')
            if (existsSync(socketPath)) {
              try {
                state.follower = trackFollower(await authority.connectFollower({ ctx: coreCtx, socketPath, policy: peerPolicy() }))
                const status = await state.follower.request('status', {})
                state.role = 'follower'
                state.socketPath = socketPath
                attached = true
                journal('follower-attached', { generation: status?.generation ?? null, storeId: status?.storeId ?? null, retried: true })
                break
              } catch (followerError) {
                lastError = followerError
                journal('follower-attach-retry', { code: followerError?.code ?? null, message: String(followerError?.message ?? followerError) })
                try { if (state.follower !== null) await state.follower.close() } catch {}
                state.follower = null
              }
            }
            await new Promise(resolve => setTimeout(resolve, 400))
          }
          if (!attached) {
            setPhase('inert', 'another live owner exists and the authenticated follower channel is unavailable', lastError?.code ?? 'authority-unavailable')
            return
          }
        } else {
          setPhase('inert', 'the shared Core authority is unavailable: ' + String(error?.message ?? error), code ?? 'authority-unavailable')
          return
        }
      }
      setPhase('ready', state.role === 'owner' ? 'live owner' : 'authenticated follower', null)
      await refreshStatus()
      if (!state.reinstallPending) await refreshSessions()
      await refreshStatus()
      setTimeout(() => { void syncSettingsMirror() }, 0)
      startAuthorityWatch()
      journal('ready', { desired: state.statusCache?.desiredMode, effective: effectiveMode(), generation: state.statusCache?.activationGeneration ?? null, reinstallPending: state.reinstallPending })
    } catch (error) {
      journal('bootstrap-error', { code: error?.code ?? null, message: String(error?.message ?? error) })
      setPhase('inert', 'shared Core unavailable: ' + String(error?.message ?? error), error?.code ?? 'core-unavailable')
    } finally {
      resolveReady()
      void appendHistory('phase', { phase: state.phase, detail: state.detail })
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────────
  const appendHistory = async (event, data) => {
    if (state.home === null || state.profileName === null || state.globalDisabled === true) return
    try {
      ensureActivationDir(state.home)
      appendFileSync(settingsPath(), JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, data: data ?? {} }) + '\n')
    } catch {}
  }
  // history writer must not be able to wedge dispose on a removed home
  state.globalDisabled = false

  const effectiveMode = () => {
    const fs = ctx.get('fs'); const sandbox = ctx.get('sandbox')
    const brandedFs = fs !== undefined && fs !== null && (fs[BRAND_FS] === true)
    const brandedSandbox = sandbox !== undefined && sandbox !== null && (sandbox[BRAND_SANDBOX] === true)
    return { mode: brandedFs === true || brandedSandbox === true ? 'enhanced' : 'native', brandedFs, brandedSandbox,
      fsProvider: fs?.constructor?.name ?? null, sandboxProvider: sandbox?.constructor?.name ?? null }
  }

  const statusView = async () => {
    await ready
    if (state.phase === 'starting') return { namespace: UI_NAMESPACE, status: 'starting', desiredMode: null, effectiveMode: null, pendingRestart: false, activationGeneration: 0 }
    if (state.phase === 'inert') {
      return {
        namespace: UI_NAMESPACE, status: 'inert', statusDetail: state.detail, code: state.inertCode,
        desiredMode: null, effectiveMode: effectiveMode().mode, pendingRestart: false, activationGeneration: 0,
        installed: { name: self.name, version: self.version, digest: state.installedDigest },
        coreSha256: state.coreSha256, artifactRoot: PKG_ROOT, restrictions: [...state.restrictions.values()],
      }
    }
    await refreshStatus()
    return state.statusCache
  }

  const settingsView = async () => {
    const view = await statusView()
    return {
      namespace: UI_NAMESPACE,
      fields: [
        { id: 'desiredMode', label: 'Desired mode', kind: 'select', options: [{ value: 'native', label: 'Native (default)' }, { value: 'enhanced', label: 'Enhanced (controlled cold start)' }], value: view.desiredMode ?? 'native' },
        { id: 'effectiveMode', label: 'Effective mode (this host)', kind: 'text', value: view.effectiveMode ?? null },
        { id: 'pendingRestart', label: 'Restart required', kind: 'boolean', value: view.pendingRestart === true },
        { id: 'activationGeneration', label: 'Activation generation', kind: 'text', value: String(view.activationGeneration ?? 0) },
        { id: 'status', label: 'Status', kind: 'text', value: view.status === 'ready' ? 'ready (' + (view.running?.role ?? '') + ')' : String(view.status) },
      ],
      authoritative: 'Core',
    }
  }

  const authorityStatus = async () => {
    if (state.role === 'owner') return await state.owner.status()
    if (state.role === 'follower') return await state.follower.request('status', {})
    throw new Error('no live Core role')
  }

  const refreshStatus = async () => {
    if (state.role === null) return
    const live = await authorityStatus()
    const eff = effectiveMode()
    const desired = live.settings?.[CORE_SETTING_NS + ':' + DESIRED_KEY] ?? 'native'
    const effective = readEffective(state.home, state.profileName)
    const usableActivation = effective !== null && effective.schema === ACTIVATION_SCHEMA && effective.mode === 'enhanced'
    const activationGeneration = usableActivation ? Number(effective.generation ?? 0) : 0
    const protectedPaths = parseProtected(live.settings?.[CORE_SETTING_NS + ':' + PROTECTED_KEY])
    let legacyMigration = null
    const legacyPath = join(state.home, 'storages', 'multi_root_workspace.json')
    if (existsSync(legacyPath)) {
      try {
        const preview = core.authority.previewLegacyMigration(legacyPath)
        legacyMigration = { path: legacyPath, sourceHash: preview.sourceHash, entries: preview.entries.length, planDigest: preview.planDigest, migrated: false }
      } catch (error) {
        legacyMigration = { path: legacyPath, error: String(error?.message ?? error), code: error?.code ?? null }
      }
    }
    state.statusCache = {
      namespace: UI_NAMESPACE,
      status: state.phase === 'ready' ? 'ready' : state.phase,
      statusDetail: state.detail,
      desiredMode: desired,
      effectiveMode: eff.mode,
      pendingRestart: desired !== eff.mode,
      activationGeneration,
      installed: { name: self.name, version: self.version, digest: state.installedDigest },
      artifactRoot: PKG_ROOT,
      running: {
        role: state.role, profileName: state.profileName, storeId: live.storeId, pid: process.pid,
        revision: live.revision, authorityGeneration: live.generation, protocol: live.protocol, schema: live.schema,
        fsProvider: eff.fsProvider, sandboxProvider: eff.sandboxProvider, brandedFs: eff.brandedFs, brandedSandbox: eff.brandedSandbox,
        artifactDigest: state.installedDigest, coreSha256: state.coreSha256,
      },
      grants: Object.fromEntries(Object.entries(live.grants ?? {}).map(([key, grant]) => [key, {
        ...grant,
        storedAccess: grant.access,
        nativeEffectiveAccess: core.effectiveAccess(grant.access, 'workspace-write'),
        enhancedEffectiveAccess: grant.access === 'inherit' ? 'session' : grant.access,
      }])),
      protectedPaths,
      legacyRegistry: legacyMigration,
      restrictions: [...state.restrictions.values()],
      reinstallConfirmationRequired: state.reinstallPending,
      uninstalledMarker: state.uninstalledMarker,
      activation: usableActivation
        ? { mode: 'enhanced', generation: Number(effective.generation ?? 0), activationId: effective.activationId ?? null, consumedAt: effective.consumedAt ?? null, artifactDigest: effective.artifactDigest ?? null, coreSha256: effective.coreSha256 ?? null }
        : { mode: 'native', generation: 0, activationId: null },
      restartGuidance: desired !== eff.mode ? guidanceFor(desired, eff.mode) : null,
      socketPath: state.socketPath,
      coreSha256: state.coreSha256,
    }
    return state.statusCache
  }

  const guidanceFor = (desired, effective) => {
    const home = state.home ?? '<DSH_HOME>'
    const p = state.profileName ?? '<profile>'
    if (desired === 'enhanced' && effective === 'native') {
      return {
        action: 'restart-required', requiredMode: 'enhanced', to: 'enhanced',
        steps: [
          'Exit this host normally (no provider swap happens in a running process).',
          'node ' + JSON.stringify(join(PKG_ROOT, 'bin', 'activate.mjs')) + ' --home ' + JSON.stringify(home) + ' --profile ' + p + '   (prechecks + durable intent)',
          'node ' + JSON.stringify(join(PKG_ROOT, 'bin', 'launch-enhanced.mjs')) + ' --home ' + JSON.stringify(home) + ' --profile ' + p + '   (consumes the intent, then boots the host with the launcher-owned activation overlay)',
        ],
        cancel: 'node ' + JSON.stringify(join(PKG_ROOT, 'bin', 'activate.mjs')) + ' --home ' + JSON.stringify(home) + ' --profile ' + p + ' --cancel',
      }
    }
    if (desired === 'native' && effective === 'enhanced') {
      return {
        action: 'restart-required', requiredMode: 'native', to: 'native',
        steps: ['Exit this host normally.', 'Relaunch the pinned DSH host WITHOUT the activation overlay (the default artifact patch is native-safe).', 'If a pending activation intent exists, cancel it: node ' + JSON.stringify(join(PKG_ROOT, 'bin', 'activate.mjs')) + ' --home ' + JSON.stringify(home) + ' --profile ' + p + ' --cancel'],
      }
    }
    return null
  }

  const parseProtected = value => {
    if (typeof value !== 'string' || value === '') return []
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : [] } catch { return [] }
  }

  // ── settings mirror (UI adapter): NEVER an authorization source ───────────
  // Keeps the serving `multiRoot` namespace's five fields equal to the live Core
  // state so the pinned TUI /settings shows desired/effective/pending/generation.
  // The mirror write goes through the host settings service; edits coming back
  // from the settings UI are routed to the Core use case by settings.mjs.
  let mirrorRunning = false
  let mirrorQueued = false
  const syncSettingsMirror = async () => {
    if (mirrorRunning) { mirrorQueued = true; return }
    const settingsSvc = ctx.get('settings')
    if (settingsSvc === undefined || typeof settingsSvc.describe !== 'function' || typeof settingsSvc.update !== 'function') return
    const view = state.statusCache
    if (view === null) return
    const desired = {
      desiredMode: view.desiredMode ?? 'native',
      effectiveMode: view.effectiveMode ?? 'native',
      pendingRestart: view.pendingRestart === true,
      activationGeneration: Number(view.activationGeneration ?? 0),
      status: view.status === 'ready' ? 'ready' : String(view.status ?? 'starting'),
    }
    mirrorRunning = true
    try {
      const rows = settingsSvc.describe()
      const row = Array.isArray(rows) ? rows.find(item => item.ns === UI_NAMESPACE) : undefined
      if (row === undefined) { journal('settings-mirror-namespace-missing', { ns: UI_NAMESPACE }); return }
      const current = row.value ?? {}
      const same = current.desiredMode === desired.desiredMode && current.effectiveMode === desired.effectiveMode &&
        current.pendingRestart === desired.pendingRestart && Number(current.activationGeneration) === desired.activationGeneration && current.status === desired.status
      if (same) return
      markMirrorRefresh()
      await settingsSvc.update(UI_NAMESPACE, desired, row.revision)
      journal('settings-mirror-updated', { desired, revision: row.revision })
    } catch (error) {
      journal('settings-mirror-error', { message: String(error?.message ?? error) })
    } finally {
      mirrorRunning = false
      if (mirrorQueued) { mirrorQueued = false; setTimeout(() => { void syncSettingsMirror() }, 0) }
    }
  }

  const currentPolicy = (session) => {
    try {
      const policy = ctx.get('sandboxPolicy')
      if (policy === undefined) return { mode: 'workspace-write', workspaceRoot: process.cwd() }
      return policy.resolve(session === undefined ? {} : { session })
    } catch (error) {
      return { mode: 'workspace-write', workspaceRoot: process.cwd(), resolveError: String(error?.message ?? error) }
    }
  }

  // ── live authority evaluation for the Enhanced-Mode branded providers ──────
  // Every answer comes from the LIVE owner/follower authority (status + admit),
  // never from an on-disk display projection; a missing role or an authority
  // error is fail-closed.
  const admitRoot = async (key, sessionMode) => {
    if (state.role === 'owner') return await state.owner.admit({ root: key, ...(sessionMode === undefined ? {} : { sessionMode }) })
    if (state.role === 'follower') return await state.follower.request('admit', { root: key, ...(sessionMode === undefined ? {} : { sessionMode }) })
    throw new Error('no live Core role')
  }

  const evaluateAccess = async ({ targetKey, mode, workspaceRoot } = {}) => {
    await ready
    if (state.phase !== 'ready') return { ok: false, allowed: false, code: state.inertCode ?? 'core-unavailable' }
    const brands = effectiveMode()
    if (brands.brandedFs !== brands.brandedSandbox) {
      journal('provider-brand-mismatch-refused', { brandedFs: brands.brandedFs, brandedSandbox: brands.brandedSandbox })
      return { ok: false, allowed: false, code: 'provider-brand-mismatch' }
    }
    if (typeof targetKey !== 'string' || targetKey === '') return { ok: false, allowed: false, code: 'invalid-argument' }
    const authority = await authorityStatus()
    const grants = authority.grants ?? {}
    const protectedPaths = parseProtected(authority.settings?.[CORE_SETTING_NS + ':' + PROTECTED_KEY])
    const under = (root) => typeof root === 'string' && (targetKey === root || targetKey.startsWith(root + '/'))
    if (mode === 'danger-full-access') {
      const blocked = protectedPaths.find(root => under(root))
      if (blocked !== undefined) return { ok: true, allowed: false, code: 'protected-home', path: blocked, revision: authority.revision }
      // An explicit read-only grant is not widened by a full-access session.
      const readOnly = Object.entries(grants).find(([, value]) => value?.access === 'read-only' && typeof value.canonicalPath === 'string' && under(value.canonicalPath))
      if (readOnly !== undefined) return { ok: true, allowed: false, code: 'read-only-grant', root: readOnly[0], path: readOnly[1].canonicalPath, revision: authority.revision }
      return { ok: true, allowed: true, code: 'full-access', revision: authority.revision }
    }
    if (mode === 'read-only') {
      // Only a stored read-write grant survives a read-only standing session
      // as a fixed writable root. `inherit` resolves to read-only here.
      for (const [key, value] of Object.entries(grants)) {
        if (value?.access !== 'read-write' || typeof value.canonicalPath !== 'string') continue
        if (!under(value.canonicalPath)) continue
        const admission = await admitRoot(key, mode)
        if (admission.allowed === true && admission.effectiveAccess === 'read-write') return { ok: true, allowed: true, code: 'granted-read-write', root: key, access: value.access, effectiveAccess: admission.effectiveAccess, revision: admission.revision }
        return { ok: true, allowed: false, code: admission.code ?? 'not-granted', root: key, revision: admission.revision }
      }
      return { ok: true, allowed: false, code: 'read-only-standing-session', revision: authority.revision }
    }
    if (typeof workspaceRoot === 'string' && workspaceRoot !== '' && under(workspaceRoot)) {
      return { ok: true, allowed: true, code: 'workspace-write', revision: authority.revision }
    }
    for (const [key, value] of Object.entries(grants)) {
      if (typeof value?.canonicalPath !== 'string') continue
      if (core.effectiveAccess(value.access, mode) !== 'read-write') continue
      if (!under(value.canonicalPath)) continue
      const admission = await admitRoot(key, mode)
      if (admission.allowed === true && admission.effectiveAccess === 'read-write') return { ok: true, allowed: true, code: 'granted-read-write', root: key, access: value.access, effectiveAccess: admission.effectiveAccess, revision: admission.revision }
      return { ok: true, allowed: false, code: admission.code ?? 'not-granted', root: key, revision: admission.revision }
    }
    return { ok: true, allowed: false, code: 'not-granted', revision: authority.revision }
  }

  // Bash/PTY policy widening for Enhanced Mode: the live Core grants are the
  // writable set. `inherit` resolves against the policy being confined; an
  // explicit read-only grant is never widened (under full access it forces a
  // workspace-write policy so process writes cannot bypass it).
  const sandboxPolicyFor = async (policy) => {
    if (state.phase !== 'ready') throw new Error('multi-root Enhanced Mode: the shared Core authority is not ready (fail closed)')
    const brands = effectiveMode()
    if (brands.brandedFs !== brands.brandedSandbox) throw new Error('multi-root Enhanced Mode: mixed fs/sandbox provider composition cannot enforce the shared authorization (fail closed)')
    if (brands.mode !== 'enhanced') return policy
    // No catch-and-continue: an unavailable authority must abort the confine,
    // not run the original (unwidened) policy as if nothing happened.
    const authority = await authorityStatus()
    const protectedPaths = parseProtected(authority.settings?.[CORE_SETTING_NS + ':' + PROTECTED_KEY])
    const grants = []
    const readOnlyPaths = []
    for (const [key, value] of Object.entries(authority.grants ?? {})) {
      if (typeof value?.canonicalPath !== 'string') continue
      if (value.access === 'read-only') { readOnlyPaths.push(value.canonicalPath); continue }
      if (core.effectiveAccess(value.access, policy.mode) !== 'read-write') continue
      const admission = await admitRoot(key, policy.mode)
      if (admission?.allowed === true && admission?.effectiveAccess === 'read-write') grants.push(value.canonicalPath)
    }
    // A process policy must never silently widen a stored read-only/protected
    // boundary. Where the upstream policy cannot express the negative rule for
    // the effective process mode, refuse the process execution (fail closed);
    // the file tools still evaluate the same boundary per write.
    if (policy.mode === 'danger-full-access' && (readOnlyPaths.length > 0 || protectedPaths.length > 0)) {
      throw new Error('multi-root Enhanced Mode: a full-access process policy cannot express the stored read-only/protected negative authorization; refusing the process policy (fail closed)')
    }
    if (policy.mode === 'workspace-write') {
      const bases = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? []), ...grants].filter(base => typeof base === 'string' && base !== '')
      const overlaps = readOnlyPaths.some(readOnly => bases.some(base => readOnly === base || readOnly.startsWith(base + '/') || base.startsWith(readOnly + '/')))
      if (overlaps) throw new Error('multi-root Enhanced Mode: a read-only grant overlaps a writable process root; the upstream process policy cannot express the negative boundary (fail closed)')
    }
    if (policy.mode === 'read-only' && grants.length > 0) return { ...policy, mode: 'workspace-write', workspaceRoot: grants[0], additionalWritableRoots: grants.slice(1) }
    if (policy.mode === 'workspace-write' && grants.length > 0) return { ...policy, additionalWritableRoots: [...new Set([...(policy.additionalWritableRoots ?? []), ...grants])] }
    return policy
  }

  const nativeContractRefusal = (op, args, session) => {
    if (effectiveMode().mode === 'enhanced') return null
    const policy = currentPolicy(session)
    if (op === 'grant' && args.access !== 'read-only' && policy.mode === 'read-only') {
      return {
        code: SUPPORTED_CONTRACT, requiredMode: 'enhanced',
        message: 'requiredMode=enhanced: a fixed read-write/inherit additional root under a read-only standing session cannot be expressed by the native contract; no grant was written and nothing was relaxed. Enable Enhanced Mode: run /multi-root mode enhanced, then bin/activate.mjs and bin/launch-enhanced.mjs.',
      }
    }
    if (op === 'grant' && args.access === 'read-only' && policy.mode === 'danger-full-access') {
      return {
        code: SUPPORTED_CONTRACT, requiredMode: 'enhanced',
        message: 'requiredMode=enhanced: an explicit read-only grant under a danger-full-access standing session cannot be expressed by the native contract; no grant was written and nothing was relaxed. Enable Enhanced Mode: run /multi-root mode enhanced, then bin/activate.mjs and bin/launch-enhanced.mjs.',
      }
    }
    if (op === 'protected') {
      return {
        code: SUPPORTED_CONTRACT, requiredMode: 'enhanced',
        message: 'requiredMode=enhanced: an explicit deny/protectedHome set under a full-access or native standing session cannot be expressed by the native contract; no setting was written. Enable Enhanced Mode: run /multi-root mode enhanced, then bin/activate.mjs and bin/launch-enhanced.mjs.',
      }
    }
    return null
  }


  // ── capability-gated use cases (shared by the human command and the settings adapter) ──
  const mintCapability = (op, planDigest) => core.capability.issueCapability(state.home, {
    kind: 'ui', storeId: state.storeId, profileName: state.profileName,
    ops: [op], planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'host:management-plane',
  })

  const callUseCase = async (coreOp, args, capability, requestId) => {
    if (state.role === 'owner') {
      if (coreOp === 'grant-root') return await state.owner.grantRoot({ ...args, capability, requestId })
      if (coreOp === 'revoke-root') return await state.owner.revokeRoot({ ...args, capability, requestId })
      if (coreOp === 'set-setting') return await state.owner.setSetting({ ...args, capability, requestId })
      throw new Error('unknown core operation ' + coreOp)
    }
    return await state.follower.request(coreOp, args, { capability, requestId })
  }

  const mutate = async (coreOp, args) => {
    // The capability is bound to the exact normalized plan the Core will
    // commit. A grant path is re-realpath-ed first so a symlink spelling cannot
    // produce a digest mismatch after the Core resolves it.
    let planArgs = args
    if (coreOp === 'grant-root') {
      let canonical
      try { canonical = realpathSync.native(args.path) } catch (error) {
        return { ok: false, code: 'invalid-argument', message: 'grant path is not a usable directory: ' + String(error?.message ?? error), result: null }
      }
      planArgs = { ...args, path: canonical }
    }
    const planDigest = core.digestOf({ op: coreOp, args: planArgs })
    const capability = mintCapability(coreOp, planDigest)
    journal('capability-minted', { op: coreOp, oneShot: true, planDigest })
    const requestId = 'stage5c2-' + sha256(coreOp + ':' + JSON.stringify(planArgs) + ':' + Date.now() + ':' + Math.random()).slice(0, 24)
    try {
      const result = await callUseCase(coreOp, planArgs, capability, requestId)
      if (result?.ok === false) {
        journal('use-case-refused', { op: coreOp, code: result?.code ?? null, message: result?.message ?? null })
        return { ok: false, code: result?.code ?? 'use-case-failed', message: result?.message ?? 'the Core refused the mutation', result: null }
      }
      journal('use-case-committed', { op: coreOp, revision: result?.revision ?? null, requestId })
      return { ok: true, code: null, result }
    } catch (error) {
      journal('use-case-refused', { op: coreOp, code: error?.code ?? null, message: String(error?.message ?? error) })
      return { ok: false, code: error?.code ?? 'use-case-failed', message: String(error?.message ?? error), result: null }
    } finally {
      await refreshStatus().catch(() => {})
      setTimeout(() => { void syncSettingsMirror() }, 0)
    }
  }

  const resolveGrant = (args) => {
    const grants = state.statusCache?.grants ?? {}
    if (typeof args.key === 'string' && args.key !== '') return { key: args.key, path: null }
    if (typeof args.path === 'string' && args.path !== '') {
      let physical = resolve(args.path)
      try { physical = realpathSync.native(physical) } catch {}
      const hit = Object.entries(grants).find(([, value]) => value?.canonicalPath === args.path || value?.canonicalPath === physical)
      if (hit !== undefined) return { key: hit[0], path: args.path }
      return { key: null, path: args.path }
    }
    return { key: null, path: null }
  }

  const hostOperation = async (op, args) => {
    await ready
    if (state.phase !== 'ready') return { ok: false, code: state.inertCode ?? state.phase, message: state.detail, result: null }
    if (op === 'status') return { ok: true, code: null, result: await statusView() }
    if (op === 'settings') return { ok: true, code: null, result: await settingsView() }
    if (op === 'activation-info') return { ok: true, code: null, result: { effectiveMode: effectiveMode(), activation: state.statusCache?.activation ?? null, desiredMode: state.statusCache?.desiredMode ?? null, pendingRestart: state.statusCache?.pendingRestart === true } }
    if (op === 'grant') {
      const path = typeof args.path === 'string' ? args.path : ''
      if (!isAbsolute(path)) return { ok: false, code: 'invalid-argument', message: 'grant requires an absolute directory path', result: null }
      const access = args.access === 'inherit' ? 'inherit' : args.access === 'read-only' ? 'read-only' : 'read-write'
      const refusal = nativeContractRefusal('grant', { access }, args.session)
      if (refusal !== null) {
        state.restrictions.set('host:last-refusal', { ...refusal, op: 'grant', path })
        journal('native-contract-refused', { op: 'grant', path, access, code: refusal.code })
        return { ok: false, ...refusal, result: null }
      }
      const key = typeof args.key === 'string' && args.key !== '' ? args.key : 'mr-' + sha256(path).slice(0, 12)
      const result = await mutate('grant-root', { key, path: resolve(path), access })
      if (result.ok) { await refreshSessions().catch(() => {}); await appendHistory('grant', { key, path: resolve(path), access }) }
      return result
    }
    if (op === 'revoke') {
      const target = resolveGrant(args)
      if (target.key === null) return { ok: false, code: 'not-granted', message: 'no grant matches ' + String(args.key ?? args.path ?? ''), result: null }
      const result = await mutate('revoke-root', { key: target.key })
      if (result.ok) { await refreshSessions().catch(() => {}); await appendHistory('revoke', { key: target.key }) }
      return result
    }
    if (op === 'mode') {
      const mode = args.mode
      if (!MODES.has(mode)) return { ok: false, code: 'invalid-argument', message: 'mode must be native or enhanced', result: null }
      const result = await mutate('set-setting', { namespace: CORE_SETTING_NS, key: DESIRED_KEY, value: mode })
      if (result.ok) await appendHistory('mode-desired', { mode })
      if (result.ok) result.guidance = guidanceFor(mode, effectiveMode().mode)
      return result
    }
    if (op === 'protected') {
      const action = args.action === 'remove' ? 'remove' : 'add'
      const path = typeof args.path === 'string' ? args.path : ''
      if (!isAbsolute(path)) return { ok: false, code: 'invalid-argument', message: 'protected requires an absolute path', result: null }
      const refusal = nativeContractRefusal('protected', { action, path }, args.session)
      if (refusal !== null) {
        journal('native-contract-refused', { op: 'protected', path, action, code: refusal.code })
        return { ok: false, ...refusal, result: null }
      }
      const prior = parseProtected((await authorityStatus()).settings?.[CORE_SETTING_NS + ':' + PROTECTED_KEY])
      const next = action === 'add' ? [...new Set([...prior, resolve(path)])] : prior.filter(item => item !== resolve(path))
      const result = await mutate('set-setting', { namespace: CORE_SETTING_NS, key: PROTECTED_KEY, value: JSON.stringify(next) })
      if (result.ok) await appendHistory('protected', { action, path: resolve(path), paths: next })
      return result
    }
    if (op === 'migrate') {
      const legacyPath = typeof args.path === 'string' && args.path !== ''
        ? resolve(args.path)
        : join(state.home, 'storages', 'multi_root_workspace.json')
      let preview
      try { preview = core.authority.previewLegacyMigration(legacyPath) } catch (error) {
        return { ok: false, code: error?.code ?? 'legacy-source-invalid', message: String(error?.message ?? error), result: null }
      }
      const capability = core.capability.issueCapability(state.home, {
        kind: 'ui', storeId: state.storeId, profileName: state.profileName,
        ops: ['migrate-legacy-v1'], planDigest: preview.planDigest, oneShot: true, ttlMs: 60_000,
        issuedBy: 'host:management-plane:migrate',
      })
      const requestId = 'stage5c2-migrate-' + preview.sourceHash.slice(0, 16)
      try {
        const result = state.role === 'owner'
          ? await state.owner.migrateLegacyV1({ legacyPath, capability, requestId })
          : await state.follower.request('migrate-legacy-v1', { legacyPath, capability, requestId }, { capability, requestId })
        journal('registry-migrated', { sourceHash: preview.sourceHash, entries: preview.entries.length, revision: result?.revision ?? null })
        await refreshStatus()
        await refreshSessions()
        return { ok: true, code: null, result, preview: { sourceHash: preview.sourceHash, entries: preview.entries.length, planDigest: preview.planDigest } }
      } catch (error) {
        journal('registry-migration-refused', { code: error?.code ?? null, message: String(error?.message ?? error) })
        return { ok: false, code: error?.code ?? 'migration-failed', message: String(error?.message ?? error), preview: { sourceHash: preview.sourceHash, entries: preview.entries.length }, result: null }
      }
    }
    if (op === 'confirm-reinstall') {
      if (!state.reinstallPending) return { ok: false, code: 'not-pending', message: 'no uninstall confirmation is pending', result: null }
      const result = await mutate('set-setting', { namespace: CORE_SETTING_NS, key: 'reinstallConfirmation', value: new Date().toISOString() })
      if (result.ok) {
        try { unlinkSync(uninstalledPath(state.home, state.profileName)) } catch {}
        state.reinstallPending = false
        state.uninstalledMarker = null
        await refreshStatus().catch(() => {})
        await refreshSessions().catch(() => {})
        await appendHistory('reinstall-confirmed', {})
      }
      return result
    }
    return { ok: false, code: 'unknown-op', message: 'unknown management operation ' + op, result: null }
  }

  // ── live enforcement binding (Native Mode) ─────────────────────────────────
  const disposeBindings = (sessionId) => {
    const entries = state.bindings.get(sessionId)
    state.bindingRevision.delete(sessionId)
    if (entries === undefined) return
    for (const entry of entries) { try { entry.dispose() } catch {} }
    state.bindings.delete(sessionId)
    state.restrictions.delete(sessionId)
  }

  const ensureSessionBinding = async (session) => {
    if (state.phase !== 'ready' || state.reinstallPending) return
    const sessionId = String(session.id)
    const revision = Number(state.statusCache?.running?.revision ?? -1)
    if (state.bindingRevision.get(sessionId) === revision && state.bindings.has(sessionId)) return
    await bindSession(session)
    state.bindingRevision.set(sessionId, revision)
  }

  const bindSession = async (session) => {
    if (session === undefined || session === null || state.phase !== 'ready') return
    const sessionId = String(session.id)
    disposeBindings(sessionId)
    if (state.reinstallPending) return
    const grants = state.statusCache?.grants ?? {}
    const policy = currentPolicy(session)
    const writableStored = Object.entries(grants).filter(([, value]) => value?.access !== 'read-only')
    const protectedPaths = state.statusCache?.protectedPaths ?? []
    const explicitlyReadOnly = Object.entries(grants).filter(([, value]) => value?.access === 'read-only')
    const enhanced = effectiveMode().mode === 'enhanced'
    if (policy.mode === 'workspace-write') {
      const policySvc = ctx.get('sandboxPolicy')
      const disposers = []
      for (const [key, value] of writableStored) {
        if (typeof value?.canonicalPath !== 'string') continue
        // Live permission: re-admit through the owner/follower on every bind.
        // A cached grant snapshot is never enough to widen a native session.
        let admission
        try { admission = await admitRoot(key, policy.mode) } catch (error) {
          journal('native-admit-failed', { sessionId, key, code: error?.code ?? null })
          continue
        }
        if (admission?.allowed !== true || admission?.effectiveAccess !== 'read-write') {
          journal('native-admit-denied', { sessionId, key, code: admission?.code ?? null })
          continue
        }
        try {
          const disposer = policySvc.registerWritableRoot(session, value.canonicalPath)
          disposers.push({ dispose: typeof disposer === 'function' ? disposer : () => {} })
        } catch (error) {
          journal('register-writable-root-refused', { sessionId, path: value.canonicalPath, message: String(error?.message ?? error) })
        }
      }
      if (disposers.length > 0) state.bindings.set(sessionId, disposers)
      state.bindingRevision.set(sessionId, Number(state.statusCache?.running?.revision ?? -1))
      journal('session-bound', { sessionId, mode: policy.mode, roots: disposers.length, enhanced })
      return
    }
    if (policy.mode === 'read-only' && writableStored.length > 0 && !enhanced) {
      state.restrictions.set(sessionId, {
        code: SUPPORTED_CONTRACT, requiredMode: 'enhanced', op: 'session-bind',
        message: 'this Session stands at read-only but the shared Core holds a read-write/inherit grant (' + writableStored.map(([key]) => key).join(',') + '). The native contract cannot enforce a fixed writable root under a read-only standing session; new write operations are refused explicitly.',
      })
      journal('native-contract-refused-session', { sessionId, roots: writableStored.length })
      return
    }
    if (policy.mode === 'danger-full-access' && (protectedPaths.length > 0 || explicitlyReadOnly.length > 0) && !enhanced) {
      state.restrictions.set(sessionId, {
        code: SUPPORTED_CONTRACT, requiredMode: 'enhanced', op: 'session-bind',
        message: 'the shared Core holds an explicit negative boundary (protected=' + protectedPaths.join(',') + '; read-only=' + explicitlyReadOnly.map(([key]) => key).join(',') + ') but this Session stands at danger-full-access under Native Mode, which cannot express a negative authorization; new write operations are refused explicitly.',
      })
      journal('native-contract-refused-session', { sessionId, protected: protectedPaths.length, readOnly: explicitlyReadOnly.length })
    }
  }

  // ── live authority watchdog: loss must withdraw enforcement immediately ────
  let authorityWatch = null
  let recovering = false
  // Evidence-only barrier: holds promotion AFTER the old owner is gone but
  // BEFORE this host can acquire the lease, so the stale-permission window is
  // observable deterministically instead of being raced by promote-on-close.
  // Inert unless the evidence driver sets the environment variable.
  const awaitTestTakeoverBarrier = async () => {
    const dir = process.env.STAGE5C2_TEST_TAKEOVER_BARRIER
    if (typeof dir !== 'string' || dir === '') return
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'ready.json'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + '\n')
    const go = join(dir, 'go')
    const deadline = Date.now() + 30_000
    while (!existsSync(go)) {
      if (Date.now() > deadline) throw new Error('stage5c2 evidence takeover barrier timed out')
      await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
    }
  }
  const recoverAuthority = async (cause) => {
    if (recovering || state.globalDisabled === true) return
    recovering = true
    journal('authority-watch-recover', { cause: String(cause?.code ?? cause?.message ?? cause), role: state.role })
    try {
      for (const sessionId of [...state.bindings.keys()]) disposeBindings(sessionId)
      state.restrictions.clear()
      if (state.follower !== null) { try { await state.follower.close() } catch {} ; state.follower = null }
      if (state.owner !== null) { try { await state.owner.closeServer() } catch {} ; try { await state.owner.dispose({ reason: 'authority-watch' }) } catch {} ; state.owner = null }
      // The kernel lease decides whether this process may take over. A second
      // live host keeps the lease, so this path becomes a follower instead.
      await awaitTestTakeoverBarrier()
      try {
        state.owner = await core.authority.openOwner(state.coreCtx, { ownerId: 'stage5c2-host-' + process.pid })
        state.role = 'owner'
        const socketPath = coreSocketPath(state.storeId)
        if (process.platform !== 'win32') { try { if (existsSync(socketPath)) unlinkSync(socketPath) } catch {} }
        await state.owner.serve({ socketPath, policy: peerPolicy() })
        state.socketPath = socketPath
        writePrivateJson(join(state.home, 'host', 'multi-root', state.profileName + '.sock.path'), {
          schema: 2, socketPath, pid: process.pid, profileName: state.profileName,
          storeId: state.storeId, generation: state.owner.info?.generation ?? null,
          serving: true, servedAt: new Date().toISOString(),
        })
        setPhase('ready', 'live owner (recovered)', null)
        journal('authority-watch-owner', { generation: state.owner.info?.generation ?? null })
      } catch (ownerError) {
        journal('authority-watch-owner-refused', { code: ownerError?.code ?? null })
        const pointerFile = join(state.home, 'host', 'multi-root', state.profileName + '.sock.path')
        const pointer = readJsonFile(pointerFile)
        if (pointer !== null && typeof pointer.socketPath === 'string' && existsSync(pointer.socketPath)) {
          state.follower = trackFollower(await core.authority.connectFollower({ ctx: state.coreCtx, socketPath: pointer.socketPath, policy: peerPolicy() }))
          state.role = 'follower'
          state.socketPath = pointer.socketPath
          setPhase('ready', 'authenticated follower (recovered)', null)
          journal('authority-watch-follower', { generation: (await state.follower.request('status', {}))?.generation ?? null })
        } else {
          setPhase('inert', 'the live Core authority was lost and no owner/follower endpoint can be re-established (fail closed)', cause?.code ?? 'authority-lost')
          return
        }
      }
      await refreshStatus()
      await refreshSessions()
      await syncSettingsMirror()
    } catch (error) {
      journal('authority-watch-recovery-failed', { code: error?.code ?? null, message: String(error?.message ?? error) })
      setPhase('inert', 'the live Core authority was lost and recovery failed (fail closed): ' + String(error?.message ?? error), error?.code ?? 'authority-lost')
      for (const sessionId of [...state.bindings.keys()]) disposeBindings(sessionId)
    } finally {
      recovering = false
    }
  }
  const trackFollower = (follower) => {
    if (follower === null || follower === undefined) return follower
    try { follower.onClose?.(() => { void recoverAuthority(new Error('follower-disconnected')) }) } catch {}
    try {
      void follower.subscribe?.().catch(() => {})
      follower.onEvent?.((event) => {
        if (event?.type !== 'committed') return
        // Revoke/grant propagation: withdraw every Native writable-root
        // registration synchronously in the event turn, so a write issued
        // after the owner's commit response cannot use the stale registration.
        // The following refresh re-binds from the committed authority.
        for (const sessionId of [...state.bindings.keys()]) disposeBindings(sessionId)
        state.restrictions.clear()
        void refreshStatus().then(() => refreshSessions()).catch(error => {
          journal('follower-commit-refresh-failed', { code: error?.code ?? null, message: String(error?.message ?? error) })
        })
      })
    } catch {}
    return follower
  }

  const startAuthorityWatch = () => {
    if (authorityWatch !== null) return
    authorityWatch = setInterval(() => {
      if (state.globalDisabled === true || state.phase !== 'ready' || recovering) return
      void authorityStatus().then(() => {
        // A successful status is the live proof; refresh the projection FIRST
        // (bindSession reads grants from statusCache), then rebind so a grant
        // added/revoked by another Host takes effect here without a session
        // event. This is the Native-Mode live-permission fix.
        return refreshStatus().then(() => refreshSessions())
      }).catch(error => recoverAuthority(error))
    }, 2500)
    if (typeof authorityWatch.unref === 'function') authorityWatch.unref()
    ctx.effect(() => () => { if (authorityWatch !== null) { clearInterval(authorityWatch); authorityWatch = null } }, 'multi-root.authority-watch()')
  }

  const refreshSessions = async () => {
    if (state.phase !== 'ready' || state.reinstallPending) return
    let sessions = []
    try { sessions = ctx.get('sessions')?.list?.() ?? [] } catch {}
    for (const session of sessions) await bindSession(session)
    // sessions created before 'ready' are also released from restrictions when a grant is revoked
    for (const sessionId of [...state.restrictions.keys()]) {
      if (!sessions.some(session => String(session.id) === sessionId)) state.restrictions.delete(sessionId)
      else if (Object.keys(state.statusCache?.grants ?? {}).length === 0) {
        const session = sessions.find(item => String(item.id) === sessionId)
        if (session !== undefined && currentPolicy(session).mode === 'workspace-write') state.restrictions.delete(sessionId)
      }
    }
  }

  // ── human command dispatch ─────────────────────────────────────────────────
  const dispatchCommand = async (agent, line) => {
    await ready
    const parts = String(line ?? '').trim().split(/\s+/u).filter(Boolean)
    if (parts[0] === 'status' || parts.length === 0) {
      const view = await statusView()
      return { kind: 'success', text: JSON.stringify(view) }
    }
    if (parts[0] === 'grant') {
      const path = parts[1]
      const access = parts[2] === 'inherit' ? 'inherit' : parts[2] === 'read-only' ? 'read-only' : 'read-write'
      const keyPart = parts.find(part => part.startsWith('key='))
      const result = await hostOperation('grant', { path, access, key: keyPart?.slice(4), session: agent?.session })
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') }
      return { kind: 'success', text: 'multi-root: granted ' + path + ' (' + access + ') revision=' + result.result?.revision }
    }
    if (parts[0] === 'revoke') {
      const target = parts[1]
      const result = await hostOperation('revoke', target?.startsWith('mr-') ? { key: target } : { path: target })
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') }
      return { kind: 'success', text: 'multi-root: revoked ' + target + ' revision=' + result.result?.revision }
    }
    if (parts[0] === 'mode') {
      const result = await hostOperation('mode', { mode: parts[1] })
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') }
      const guidance = result.guidance
      return { kind: 'success', text: 'multi-root: desired mode = ' + parts[1] + (guidance === null ? ' (effective mode already matches)' : '; RESTART REQUIRED: ' + guidance.steps.join(' | ')) }
    }
    if (parts[0] === 'protected') {
      const result = await hostOperation('protected', { action: parts[1], path: parts[2] })
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') }
      return { kind: 'success', text: 'multi-root: protected ' + parts[1] + ' ' + parts[2] }
    }
    if (parts[0] === 'migrate') {
      const result = await hostOperation('migrate', { path: parts[1] })
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') + (result.preview ? ' (source entries=' + result.preview.entries + ', plan=' + result.preview.planDigest.slice(0, 12) + ')' : '') }
      return { kind: 'success', text: 'multi-root: migrated legacy registry revision=' + (result.result?.revision ?? '?') + ' entries=' + (result.preview?.entries ?? '?') + ' (sourceHash=' + (result.preview?.sourceHash?.slice(0, 16) ?? '?') + ')' }
    }
    if (parts[0] === 'confirm-reinstall') {
      const result = await hostOperation('confirm-reinstall', {})
      if (!result.ok) return { kind: 'error', text: result.code + (result.message ? ': ' + result.message : '') }
      return { kind: 'success', text: 'multi-root: reinstall confirmed; existing Core grants may be enforced again for this Profile' }
    }
    return { kind: 'error', text: 'usage: status | grant <abs> [read-only|read-write] [key=<k>] | revoke <key|abs> | mode native|enhanced | protected add|remove <abs> | migrate [legacy-json] | confirm-reinstall' }
  }

  // ── settings adapter: TUI section (registered inside the Cordis fiber) ─────
  // `tuiSettingsSections.register` requires a live activation context. A
  // deferred timer would run outside the fiber; ctx.inject gives the callback
  // the scoped context once the TUI service is present, and stays pending in a
  // headless host (no section, no error).
  let settingsSectionDisposer = null
  ctx.inject(['tuiSettingsSections'], (scope) => {
    const sections = scope.get('tuiSettingsSections')
    if (sections === undefined || typeof sections.register !== 'function') {
      journal('settings-section-unavailable', {})
      return
    }
    try {
      settingsSectionDisposer = sections.register({
        ns: UI_NAMESPACE,
        title: 'Multi-root Workspace',
        page: { id: 'multi-root', title: 'Multi-root Workspace' },
        fields: [
          { path: ['desiredMode'], label: 'Desired mode', kind: 'select', options: [{ value: 'native', label: 'Native (default)' }, { value: 'enhanced', label: 'Enhanced (controlled cold start)' }], hint: 'Persist the desired mode through the shared Core use case; a running host never swaps providers. Restart guidance is shown by /multi-root mode.' },
          { path: ['effectiveMode'], label: 'Effective mode (this host)', kind: 'text', hint: 'Measured from the actually composed providers; never edited by hand.' },
          { path: ['pendingRestart'], label: 'Restart required', kind: 'boolean', hint: 'Derived: desired mode differs from this host effective mode.' },
          { path: ['activationGeneration'], label: 'Activation generation', kind: 'text', hint: 'Enhanced Mode activation generation consumed by the controlled cold start.' },
          { path: ['status'], label: 'Status', kind: 'text', hint: 'Live owner/follower role, revision and activation diagnostics.' },
        ],
      })
      journal('settings-section-registered', { ns: UI_NAMESPACE })
    } catch (error) {
      journal('settings-section-error', { message: String(error?.message ?? error) })
    }
  })

  // ── dispose: withdraw live enforcement + durable uninstall marker ─────────
  const dispose = async (reason) => {
    journal('dispose-start', { reason, role: state.role, phase: state.phase })
    for (const sessionId of [...state.bindings.keys()]) disposeBindings(sessionId)
    state.restrictions.clear()
    if (settingsSectionDisposer !== null) { try { settingsSectionDisposer() } catch {} }
    try {
      if (state.owner !== null) await state.owner.dispose({ reason: 'plugin-dispose:' + String(reason ?? '') })
    } catch (error) { journal('owner-dispose-error', { message: String(error?.message ?? error) }) }
    try {
      const pointerFile = join(profile.home, 'host', 'multi-root', profile.name + '.sock.path')
      const pointer = readJsonFile(pointerFile)
      if (pointer === null || pointer.pid === process.pid) { if (existsSync(pointerFile)) unlinkSync(pointerFile) }
      if (state.socketPath !== null) { try { if (existsSync(state.socketPath)) unlinkSync(state.socketPath) } catch {} }
    } catch {}
    try { if (state.follower !== null) await state.follower.close() } catch {}
    // durable uninstall / disable marker (only when the artifact is actually gone or deselected)
    if (state.claimed) {
      try {
        const manifest = readJsonFile(join(profile.dir, 'package.json')) ?? {}
        const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
        const dependencies = Object.keys(manifest.dependencies ?? {})
        const artifactName = config.artifactName
        const installed = existsSync(join(profile.dir, 'node_modules', artifactName, 'package.json'))
        const remaining = bundles.includes(artifactName) && dependencies.includes(artifactName) && installed
        if (!remaining) {
          writePrivateJson(uninstalledPath(state.home, state.profileName), {
            schema: 1, profileName: state.profileName, storeId: state.storeId,
            artifact: { name: self.name, version: self.version, digest: state.installedDigest },
            uninstalledAt: new Date().toISOString(), reason: 'bundle-removed-or-deselected',
            removedFrom: { bundleSelected: bundles.includes(artifactName), dependencyPresent: dependencies.includes(artifactName), installedPresent: installed },
            coreActivationRefusedUntilUserConfirmation: true,
            grantsAtUninstall: Object.keys(state.statusCache?.grants ?? {}).length,
          })
          journal('uninstalled-marker-written', { storeId: state.storeId })
        }
      } catch (error) { journal('uninstalled-marker-error', { message: String(error?.message ?? error) }) }
    }
    if (state.claimed) delete globalThis[CLAIM]
    state.globalDisabled = true
    journal('disposed', { reason })
  }
  ctx.effect(() => () => dispose('plugin-dispose'), 'multi-root.management.cleanup()')

  journal('management-registered', { command: 'multi-root', service: 'multiRoot' })
  void bootstrap()
  return service
}