/** Private launcher state, separate from both Registry and identity databases. */
import { fork } from 'node:child_process'
import { closeSync, fstatSync, openSync, lstatSync, realpathSync, readSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Hash, Id, Profile, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { prepareProtectedStore, protectedStorePaths, verifyProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { HostKind, StartupClaim } from '../launcher.ts'
import type { ManagedHost } from '../bootstrap.ts'
import { validateEnhancedPair } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { parseCanonicalU64 } from '@dsh-plugin-multi-root-workspace/domain'
import { inheritedAuthorityConsumed, liveBoots, receiveAuthority } from './boot.ts'
import { observeChildExit, receiveExitControl } from './managed-exit.ts'

import { checkedPin, issueEvidence, matchesEvidence, verifyInstalledModes, verifyLaunchEvidence, type EvidencePin } from './launch-evidence.ts'

type Installation = Readonly<{ evidencePin?: EvidencePin; enhancedEvidencePin?: EvidencePin; install: Hash; coreDigest: Hash; overlayDigest: Hash; artifact: Hash }>
type AuthorityAddress = Readonly<{ journalDigest?: Hash; program?: Hash; root: string; endpointDirectory: string; locator: Hash; config: Hash; health: Hash; maxAdditionalRoots?: number }>
type Launch = Installation & {
  authorityAddress?: AuthorityAddress
  profile: Profile
  host: HostKind
  mode: 'native' | 'enhanced'
  desiredVersion?: U64
  claim?: StartupClaim
}
type Handoff = Launch & { catalogBytes?: string; management?: ReturnType<typeof observeChildExit>['address'] }
type Receipt = { follower?: boolean; run: Id; pid: number; phase: 'prepared' | 'assembled' | 'opening' | 'started' | 'ready' | 'clean' | 'failed' }
type Session = {
  run: Id
  ready: Promise<boolean>
  exited: Promise<boolean>
  stop(): Promise<boolean>
}

export type SupervisorOptions = {
  /** Private parent, outside the shared Authority layout. */
  root: string
  profile: Profile
  host: HostKind
  entry: string
  /** Protected coordinates of an already installed Profile. No installation or migration authority. */
  authorityAddress?: AuthorityAddress
  args?: readonly string[]
  execArgv?: readonly string[]
  /** Resolve exactly one compatible installation and validate the actual patch. */
  inspect(): Installation | undefined
  /** Canonical catalog bytes. The separate protected inspection pins their digest. */
  readVerifiedCatalog?(): string
  /** Both callbacks belong to the trusted management surface, never to the child. */
  desiredEnhancedVersion?(): U64 | undefined
  confirmRestart?(plan: Readonly<Installation & {
    profile: Profile; host: HostKind; version: U64; expires: number; mode: 'enhanced'
  }>): Promise<boolean>
  /**
   * A trusted management callback, never the panel's confirmation flag. The
   * third argument is a frozen projection of the exact Profile, Host and
   * phase the supervisor commits to; a reinstall also names the prior plan
   * and the digest of its receipt. Callbacks taking only action and plan
   * remain structurally valid.
   */
  confirm(action: 'uninstall' | 'reinstall', plan: Id, scope: Readonly<{
    profile: Profile['id']
    store: Profile['store']
    bindingEpoch: Profile['bindingEpoch']
    host: HostKind
    phase: 'uninstall' | 'resume-uninstall' | 'reinstall'
    priorPlan?: string
    priorReceiptSha256?: string
  }>): Promise<boolean>
}

// The management verifier supplies the expected digest independently. No
// program arguments are written to the activation journal or to diagnostics.
export function inspectHostProgram(entry: string, args: readonly string[], execArgv: readonly string[]) {
  try {
    if (![...args, ...execArgv].every(item => typeof item === 'string' && !item.includes('\0')) ||
      realpathSync.native(entry) !== entry || !lstatSync(entry).isFile()) throw new Error()
    const fd = openSync(entry, 'r')
    try {
      const pinned = fstatSync(fd, { bigint: true })
      if (!pinned.isFile()) throw new Error()
      const digest = createHash('sha256')
      const buffer = Buffer.alloc(64 * 1024)
      let total = 0n
      while (total < pinned.size) {
        const size = readSync(fd, buffer)
        if (!size) throw new Error()
        digest.update(buffer.subarray(0, size))
        total += BigInt(size)
      }
      const after = lstatSync(entry, { bigint: true })
      if (!after.isFile() || after.dev !== pinned.dev || after.ino !== pinned.ino || total !== pinned.size ||
        after.ctimeNs !== pinned.ctimeNs || after.size !== total || realpathSync.native(entry) !== entry) throw new Error()
      return sha256Hex(canonicalJson({ entry, content: digest.digest('hex'), args, execArgv, executable: process.execPath }))
    } finally { closeSync(fd) }
  } catch { throw new Error('installation-continuity-unknown') }
}

let received = false

/** The fork's inherited IPC endpoint is the only source of a supervised boot. */
export async function serveManagedChild(
  assemble: (input: Launch & { boot?: object; generation?: U64; activation?: Id }) =>
    Promise<{ host: ManagedHost; start?(): Promise<void>; release(): Promise<void> }>,
): Promise<void> {
  if (received || !process.send || !process.connected) throw new Error('private-launch-required')
  received = true
  const wire = await new Promise<Handoff | undefined>(resolve => {
    const clear = () => {
      clearTimeout(timer)
      process.off('disconnect', lost)
      process.off('message', receive)
    }
    const lost = () => {
      clear()
      resolve(undefined)
    }
    const receive = (message: Handoff) => {
      clear()
      resolve(message)
    }
    const timer = setTimeout(() => {
      lost()
      if (process.connected) process.disconnect()
    }, 15_000)
    process.once('disconnect', lost)
    process.once('message', receive)
  })
  if (!wire) {
    process.exitCode = 1
    return
  }
  const { catalogBytes, management, ...launch } = wire
  let releaseControl: (() => void) | undefined
  const run = launch.profile.run
  const report = (phase: Receipt['phase'], follower = false) => new Promise<void>((resolve, reject) => {
    process.send!({ phase, run, pid: process.pid, follower }, (error: Error | null) => error ? reject(error) : resolve())
  })
  const stop = Promise.withResolvers<void>()
  let stopped = false
  const supervised = () => !stopped && process.connected
  const lost = () => { stopped = true; stop.resolve() }
  const onStop = (message: { stop?: Id }) => { if (message?.stop === run) lost() }
  process.on('message', onStop)
  process.once('disconnect', lost)
  if (!process.connected) lost()
  try {
    const claim = launch.claim
    if ((launch.mode === 'enhanced') !== Boolean(claim)) throw new Error('claim-mode-mismatch')
    if (claim) {
      const boot = Object.freeze(claim.boot)
      liveBoots.set(boot, {
        claim: Object.freeze(claim), artifact: launch.artifact, store: launch.profile.store,
        profile: launch.profile.id, epoch: launch.profile.bindingEpoch, host: launch.host, consumed: false,
      })
    }
    const address = launch.authorityAddress
    if (address?.program && address.program !== inspectHostProgram(process.argv[1]!, process.argv.slice(2), process.execArgv)) {
      throw new Error('installation-continuity-unknown')
    }
    if ((catalogBytes !== undefined) !== (launch.evidencePin !== undefined) || (launch.evidencePin && !address)) {
      throw new Error('capability-evidence-invalid')
    }
    const authorize = async (phase: 'prepared' | 'assembled' | 'ready' | 'opening' = 'prepared') => {
      const answer = Promise.withResolvers<boolean>()
      const receive = (m: { approved?: Id; phase?: string }) => { if (m?.approved === run && m.phase === phase) answer.resolve(true) }
      const timeout = setTimeout(() => answer.resolve(false), 15_000)
      process.on('message', receive)
      try {
        await report(phase)
        if (!await Promise.race([answer.promise, stop.promise.then(() => false)]) || !supervised()) {
          throw new Error('installation-changed')
        }
      } finally {
        clearTimeout(timeout)
        process.off('message', receive)
      }
    }
    const connection = sha256Hex(randomUUID())
    const ticket = launch.evidencePin && address ? issueEvidence({
      mode: launch.mode, profile: launch.profile, hostKind: launch.host, install: launch.install, artifact: launch.artifact,
      config: address.config, connection,
    }, verifyLaunchEvidence(launch.evidencePin, catalogBytes, launch), authorize, supervised) : undefined
    if (management) {
      if (!ticket || !address?.journalDigest || !address.program) throw new Error('installation-continuity-unknown')
      releaseControl = receiveExitControl(ticket, management)
    }
    if (address) {
      if (claim && (!ticket || !address.journalDigest || !address.program || !launch.desiredVersion ||
        !parseCanonicalU64(launch.desiredVersion).ok)) throw new Error('managed-provider-binding-required')
      receiveAuthority({
        ...(claim && { enhanced: Object.freeze({ boot: claim.boot, generation: claim.generation, activation: claim.activation,
          coreDigest: launch.coreDigest, overlayDigest: launch.overlayDigest, version: launch.desiredVersion! }) }),
        ...(ticket ? { ticket } : {}),
        ...(address.journalDigest && { journalDigest: address.journalDigest }),
        ...(address.maxAdditionalRoots !== undefined && { maxAdditionalRoots: address.maxAdditionalRoots }),
        root: address.root, endpointDirectory: address.endpointDirectory, locator: address.locator,
        config: address.config, health: address.health, hostKind: launch.host, profile: launch.profile,
        install: launch.install, artifact: launch.artifact, activation: launch.profile.bindingEpoch,
        connection,
      })
    }
    const instance = await assemble({
      ...launch,
      ...(claim ? { boot: claim.boot, generation: claim.generation, activation: claim.activation } : {}),
    })
    try {
      if (address && (!inheritedAuthorityConsumed() || !instance.host.authority || instance.host.profile.id !== launch.profile.id ||
        instance.host.profile.store !== launch.profile.store || instance.host.profile.bindingEpoch !== launch.profile.bindingEpoch ||
        instance.host.profile.anchor !== launch.profile.anchor)) throw new Error('assembly-mismatch')
      if (ticket && !matchesEvidence(ticket, instance.host)) throw new Error('assembly-mismatch')
      const state = instance.host.currentState()
      if (instance.host.binding.hostRun !== run || instance.host.hostKind !== launch.host
        || !state.ready || state.effective !== launch.mode) throw new Error('assembly-mismatch')
      if (claim) {
        const pair = validateEnhancedPair(instance.host.providers.fs, instance.host.providers.sandbox)
        if (!liveBoots.get(claim.boot)?.consumed || !pair.ok || pair.value.boot !== claim.boot
          || pair.value.activation !== claim.activation || pair.value.generation !== claim.generation
          || pair.value.artifact !== launch.artifact) throw new Error('provider-pair-mismatch')
      }
      if (ticket) {
        await authorize('assembled')
        await authorize('ready')
        if (!instance.host.currentState().ready) throw new Error('assembly-lost')
        await authorize('opening')
        if (!instance.host.currentState().ready || !supervised()) throw new Error('assembly-lost')
        await instance.start?.()
        if (supervised()) await report('started', instance.host.authority?.role === 'follower')
      } else await report('ready')
      await stop.promise
    } finally {
      try { await instance.host.dispose() } finally { await instance.release() }
    }
    if (process.connected) await report('clean')
  } catch {
    process.exitCode = 1
    if (process.connected) await report('failed')
  } finally {
    releaseControl?.()
    process.off('message', onStop)
    process.off('disconnect', lost)
    if (launch.claim) liveBoots.delete(launch.claim.boot)
    if (process.connected) process.disconnect()
  }
}

type ActivationMedia = { root: string; store: Profile['store'] }

async function initializeActivation(media: ActivationMedia, exclusiveRoot = false) {
  const paths = await prepareProtectedStore({ ...media, exclusiveRoot })
  if (!paths.ok) throw new Error(paths.error.code)
  const db = new DatabaseSync(paths.value.database)
  try {
    db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runs (
      run TEXT PRIMARY KEY, owner TEXT NOT NULL, host TEXT NOT NULL,
      installation TEXT NOT NULL, phase TEXT NOT NULL, pid INTEGER, successor TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS intents (
      generation INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      predecessor TEXT NOT NULL, version TEXT NOT NULL, expires INTEGER NOT NULL,
      installation TEXT NOT NULL, state TEXT NOT NULL, claimedBy TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS removal (
      owner TEXT PRIMARY KEY, plan TEXT UNIQUE NOT NULL, installation TEXT NOT NULL,
      phase TEXT NOT NULL, receipt TEXT, restorePlan TEXT UNIQUE
    );
    CREATE TABLE IF NOT EXISTS consumed (plan TEXT PRIMARY KEY);
  `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// Only the installer can create the activation database of an installed Profile.
export async function createInstalledActivation(root: string, store: Profile['store']) {
  const db = await initializeActivation({ root: join(root, 'activation-v1'), store }, true)
  db.close()
}

function openExistingActivation(media: ActivationMedia) {
  const paths = protectedStorePaths(media)
  if (!verifyProtectedStore(paths).ok || !lstatSync(paths.database).size) throw new Error('installation-continuity-unknown')
  const db = new DatabaseSync(paths.database)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL')
    const schema = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('runs','intents','removal','consumed')").get()
    if (schema?.n !== 4) throw new Error('installation-continuity-unknown')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

// A confirmed phase alone does not establish the two independent plan
// consumptions. Use the same predicate for cold starts and live observations.
const confirmedRemoval = `removal.phase='confirmed' AND typeof(removal.receipt)='text' AND length(removal.receipt)>0
  AND removal.restorePlan IS NOT NULL AND removal.restorePlan!=removal.plan
  AND EXISTS (SELECT 1 FROM consumed WHERE consumed.plan=removal.plan)
  AND EXISTS (SELECT 1 FROM consumed WHERE consumed.plan=removal.restorePlan)`

/** Read only the activation state for the original supervised run. Retirement
 * and receipt queries do not use this business gate. Never create a missing DB. */
export function installedRunCurrent(root: string, profile: Profile, host: HostKind, journalDigest: Hash): boolean {
  try {
    const paths = protectedStorePaths({ root: join(root, 'activation-v1'), store: profile.store })
    const db = new DatabaseSync(paths.database, { readOnly: true })
    try {
      // A peer may be publishing its startup receipt. Wait only for a
      // short SQLite lock handoff, never reuse an earlier policy decision.
      db.exec('PRAGMA busy_timeout=100; PRAGMA trusted_schema=OFF')
      const row = db.prepare(`SELECT installation FROM runs
        WHERE run=? AND owner=? AND host=? AND phase IN ('starting','active','serving')
        AND NOT EXISTS (SELECT 1 FROM removal WHERE owner=runs.owner AND NOT (${confirmedRemoval}))`)
        .get(profile.run, JSON.stringify([profile.id, profile.store]), host)
      if (typeof row?.installation !== 'string') return false
      const installed = JSON.parse(row.installation)
      return installed.journalDigest === journalDigest && installed.bindingEpoch === profile.bindingEpoch && installed.host === host
    } finally { db.close() }
  } catch { return false }
}

/** Owns the actual child handles. A recorded PID alone never proves exit. */
export async function openLaunchSupervisor(options: SupervisorOptions) {
  const { host } = options
  // Pin the trusted confirmation callback before the first await; the
  // management surface keeps the original receiver for the whole lifecycle.
  const confirmOperation = options.confirm.bind(options)
  const address = options.authorityAddress ? Object.freeze({ ...options.authorityAddress }) : undefined
  const entry = options.entry
  const args = [...(options.args ?? [])]
  const execArgv = [...(options.execArgv ?? [])]
  const checkProgram = () => {
    if (address?.program && address.program !== inspectHostProgram(entry, args, execArgv)) {
      throw new Error('installation-continuity-unknown')
    }
  }
  checkProgram()
  const profile = Object.freeze({ ...options.profile })
  const media = { root: join(options.root, 'activation-v1'), store: profile.store }
  const activation = address?.journalDigest ? protectedStorePaths(media) : undefined
  const pinned = activation && lstatSync(activation.database, { bigint: true, throwIfNoEntry: false })
  if (activation && !pinned) throw new Error('installation-continuity-unknown')
  const db = address?.journalDigest ? openExistingActivation(media) : await initializeActivation(media)
  const mediaCurrent = () => {
    if (!db.isOpen) return false
    if (!activation) return true
    if (!pinned || !verifyProtectedStore(activation).ok) return false
    const current = lstatSync(activation.database, { bigint: true })
    return current.dev === pinned.dev && current.ino === pinned.ino
  }
  // Removal remains in force across binding epoch changes.
  const owner = JSON.stringify([profile.id, profile.store])
  // The LC-1 operator scope is a frozen projection of the closure Profile and
  // Host, never of a caller-supplied object. A reinstall binds the retired
  // plan and the digest of its receipt, not the raw receipt text.
  const removalScope = (phase: 'uninstall' | 'resume-uninstall' | 'reinstall',
    prior?: { plan: string; receipt: string }) => Object.freeze({
    profile: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, host, phase,
    ...(prior && { priorPlan: prior.plan, priorReceiptSha256: sha256Hex(prior.receipt) }),
  })
  const transaction = <T>(body: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const inspect = () => {
    const current = options.inspect()
    checkProgram()
    if (!current) throw new Error('installation-continuity-unknown')
    const { install, coreDigest, overlayDigest, artifact } = current
    const pin = current.evidencePin
    const overlay = current.enhancedEvidencePin
    if (overlay !== undefined && (!pin || !address?.journalDigest || !address.program)) throw new Error('capability-evidence-invalid')
    if ((pin !== undefined) !== (options.readVerifiedCatalog !== undefined) || (pin && !address)) {
      throw new Error('capability-evidence-invalid')
    }
    return { install, coreDigest, overlayDigest, artifact, bindingEpoch: profile.bindingEpoch,
      ...(address?.program && { host, program: address.program, journalDigest: address.journalDigest }),
      ...(overlay !== undefined ? { enhancedEvidencePin: checkedPin(overlay) } : {}),
      ...(pin !== undefined ? { evidencePin: checkedPin(pin) } : {}),
      ...(address ? { authorityDigest: sha256Hex(JSON.stringify([address.root, address.endpointDirectory, address.locator, address.config,
        ...(address.maxAdditionalRoots === undefined ? [] : [address.maxAdditionalRoots])])) } : {}) }
  }
  const removal = () => db.prepare('SELECT * FROM removal WHERE owner=?').get(owner)
  // Only verified installer launches can vary the Host-specific program
  // and context. The package, catalog bytes, Profile and Authority stay fixed.
  const compatible = (previous: unknown, installation: string) => {
    if (previous === installation) return true
    if (!address?.journalDigest || !address.program || typeof previous !== 'string') return false
    try {
      const shared = (bytes: string) => {
        const { host: kind, program, evidencePin, enhancedEvidencePin, ...common } = JSON.parse(bytes) as ReturnType<typeof inspect>
        if (!evidencePin || !kind || !program || !common.journalDigest) throw new Error('installation-continuity-unknown')
        const { packageName, version, dsh, catalog } = checkedPin(evidencePin)
        if (enhancedEvidencePin) checkedPin(enhancedEvidencePin)
        return { kind, value: canonicalJson({ ...common, packageName, version, dsh, catalog }) }
      }
      const before = shared(previous)
      const now = shared(installation)
      return before.kind !== now.kind && before.value === now.value
    } catch { return false }
  }
  const checkActive = (installation: string) => {
    const row = removal()
    if (row && (!compatible(row.installation, installation) ||
      !db.prepare(`SELECT 1 FROM removal WHERE owner=? AND ${confirmedRemoval}`).get(owner))) throw new Error('installation-inert')
    if (row?.installation === installation) return
    const latest = db.prepare('SELECT installation FROM runs WHERE owner=? ORDER BY rowid DESC LIMIT 1').get(owner)
    if (latest && !compatible(latest.installation, installation)) throw new Error('installation-continuity-unknown')
    const prior = db.prepare('SELECT installation FROM runs WHERE owner=? AND host=? ORDER BY rowid DESC LIMIT 1').get(owner, host)
    if (prior && prior.installation !== installation) throw new Error('installation-continuity-unknown')
  }
  const sessions = new Map<Id, Session>()
  const followers = new Set<Id>()
  let closing: Promise<void> | undefined
  const activePeer = (run: Id) => db.prepare(`SELECT run FROM runs WHERE owner=? AND run!=?
    AND phase IN ('starting','active','serving','stopping') LIMIT 1`).get(owner, run)
  const requireDesired = (version: U64) => {
    if (!parseCanonicalU64(version).ok || options.desiredEnhancedVersion?.() !== version) throw new Error('desired-version-changed')
  }
  const start = (intent?: { id: Id; version: U64 }): Session => {
    if (closing || !db.isOpen) throw new Error('supervisor-closing')
    const installation = inspect()
    const snapshot = JSON.stringify(installation)
    const run = randomUUID() as Id
    if (address && intent && !installation.enhancedEvidencePin) throw new Error('managed-provider-binding-required')
    const catalogBytes = options.readVerifiedCatalog?.()
    if (installation.evidencePin) verifyInstalledModes(installation.evidencePin, installation.enhancedEvidencePin, catalogBytes, { ...installation, host })
    const launch: Launch = { ...installation,
      ...(intent && { desiredVersion: intent.version }),
      ...(intent && installation.enhancedEvidencePin && { evidencePin: installation.enhancedEvidencePin }),
      ...(address ? { authorityAddress: address } : {}), profile: { ...profile, run }, host, mode: intent ? 'enhanced' : 'native' }
    const launchRow = transaction(() => {
      checkActive(snapshot)
      if (address?.journalDigest && db.prepare("SELECT run FROM runs WHERE owner=? AND phase='stopping'").get(owner)) {
        throw new Error('retirement-incomplete')
      }
      if (!intent && db.prepare(`SELECT id FROM intents WHERE state='pending' AND expires>?
        AND predecessor IN (SELECT run FROM runs WHERE owner=? AND host=?)`).get(Date.now(), owner, host)) {
        throw new Error('pending-activation')
      }
      if (intent) {
        requireDesired(intent.version)
        const now = Date.now()
        const row = db.prepare(`UPDATE intents SET state='claimed', claimedBy=?
          WHERE id=? AND version=? AND state='pending' AND expires>? AND installation=?
          AND predecessor IN (SELECT run FROM runs WHERE owner=? AND host=? AND phase='clean' AND successor IS NULL)
          RETURNING generation,predecessor`).get(run, intent.id, intent.version, now, snapshot, owner, host)
        if (!row) throw new Error('intent-not-claimable')
        db.prepare('UPDATE runs SET successor=? WHERE run=?').run(run, row.predecessor!)
        const claimId = randomUUID() as Id
        const bootNonce = sha256Hex(randomUUID())
        const generation = String(row.generation) as U64
        launch.claim = {
          ...installation, claimId, intentId: intent.id, run, generation, bootNonce,
          activation: randomUUID() as Id, boot: { claimId, bootNonce, generation },
          targetMode: 'enhanced', profileId: profile.id, claimedAtMs: now,
        }
      }
      // Authority attachment precedes approval. Do not let another child
      // depend on an Owner which can still fail its startup handshake.
      if (address?.journalDigest && db.prepare("SELECT run FROM runs WHERE owner=? AND phase IN ('starting','active')").get(owner)) {
        throw new Error('activation-in-progress')
      }
      return db.prepare("INSERT INTO runs(run,owner,host,installation,phase) VALUES(?,?,?,?,'starting')")
        .run(run, owner, host, snapshot).lastInsertRowid
    })
    let child
    try {
      checkProgram()
      child = fork(entry, args, {
        execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      })
    } catch (error) {
      db.prepare("UPDATE runs SET phase='uncertain' WHERE run=?").run(run)
      throw error
    }
    const ready = Promise.withResolvers<boolean>()
    const exited = Promise.withResolvers<boolean>()
    let stopping = false
    let phase = 'starting'
    let savedPid: number | null = null
    let pending: 'prepared' | 'assembled' | undefined = 'prepared'
    let active = false
    let approved = false
    let serving = false
    let failed = false
    let cleaned = false
    let abortTimer: NodeJS.Timeout | undefined
    const abortHandoff = () => {
      if (!sessions.has(run) || abortTimer) return
      failed = stopping = true
      ready.resolve(false)
      // A timeout can only report failure. Keep the starting row and the
      // process handle until the child's exit or close event.
      abortTimer = setTimeout(() => exited.resolve(false), 15_000)
      if (!active && !approved) {
        try { if (child.kill()) return } catch { /* Close IPC below. */ }
      }
      try { if (child.connected) child.disconnect() } catch { /* No clean receipt. */ }
    }
    const session: Session = {
      run, ready: ready.promise, exited: exited.promise,
      stop() {
        if (!stopping && child.connected) {
          // Reserve the exit before sending stop. A concurrent start either
          // owns a run already or observes the pending Owner exit.
          if (address?.journalDigest && serving && !followers.has(run)) {
            const reserved = transaction(() => {
              if (activePeer(run)) return false
              return db.prepare("UPDATE runs SET phase='stopping' WHERE run=? AND owner=? AND phase IN ('active','serving')")
                .run(run, owner).changes === 1
            })
            if (!reserved) return Promise.resolve(false)
            phase = 'stopping'
          }
          stopping = true
          child.send({ stop: run }, error => { if (error) ready.resolve(false) })
        }
        return exited.promise
      },
    }
    sessions.set(run, session)
    const witness = activation && pinned && address?.journalDigest && address.program && installation.evidencePin
      ? observeChildExit({
        run, child, install: installation.install, stopping: () => stopping,
        scope: sha256Hex(canonicalJson({ owner, anchor: profile.anchor, epoch: profile.bindingEpoch,
          journal: address.journalDigest, authority: installation.authorityDigest, install: installation.install,
          artifact: installation.artifact, catalog: installation.evidencePin.catalog })),
        current() {
          // During uninstall the business policy is intentionally closed.
          // The original supervised media, program and process must remain.
          if (!approved || !active || !serving || failed || !child.pid || sessions.get(run) !== session ||
            !mediaCurrent() || JSON.stringify(inspect()) !== snapshot || options.readVerifiedCatalog?.() !== catalogBytes ||
            savedPid !== child.pid || (phase !== 'active' && phase !== 'serving')) return false
          return !!db.prepare(`SELECT run FROM runs WHERE rowid=? AND run=? AND owner=? AND host=? AND pid=?
            AND installation=? AND phase=? AND successor IS NULL`).get(launchRow, run, owner, host, savedPid, snapshot, phase)
        },
      }) : undefined
    child.on('message', (message: Receipt) => {
      if (message?.run !== run || message.pid !== child.pid) return
      if (pending && message.phase === pending && !active && !failed && !stopping && installation.evidencePin) {
        try {
          if (JSON.stringify(inspect()) !== snapshot || options.readVerifiedCatalog?.() !== catalogBytes) throw new Error('installation-changed')
          checkActive(snapshot)
          if (intent) requireDesired(intent.version)
          pending = pending === 'prepared' ? 'assembled' : undefined
          child.send({ approved: run, phase: message.phase }, err => {
            if (err) { failed = true; ready.resolve(false); void session.stop() }
          })
        } catch {
          failed = true
          ready.resolve(false)
          void session.stop()
        }
        return
      }
      if (message.phase === 'ready' && !active && !failed) {
        try {
          if (stopping || (installation.evidencePin && pending)) throw new Error('installation-not-approved')
          if (JSON.stringify(inspect()) !== snapshot || options.readVerifiedCatalog?.() !== catalogBytes) throw new Error('installation-changed')
          checkActive(snapshot)
          if (intent) requireDesired(intent.version)
          if (!address?.journalDigest) {
            db.prepare("UPDATE runs SET phase='active' WHERE run=?").run(run)
            phase = 'active'
          }
        } catch {
          failed = true
          ready.resolve(false)
          void session.stop()
          return
        }
        active = true
        if (!installation.evidencePin) ready.resolve(true)
        else child.send({ approved: run, phase: 'ready' }, error => {
          if (error) { failed = true; ready.resolve(false); void session.stop() }
        })
      }
      // Final veto before publishing commands or letting the Host serve.
      // A successful start notification cannot retroactively veto business.
      if (message.phase === 'opening' && active && !approved && !failed && !stopping && installation.evidencePin) {
        try {
          if (JSON.stringify(inspect()) !== snapshot || options.readVerifiedCatalog?.() !== catalogBytes) throw new Error('installation-changed')
          transaction(() => {
            checkActive(snapshot)
            if (intent) requireDesired(intent.version)
            if (address?.journalDigest && db.prepare(`UPDATE runs SET phase='active'
              WHERE run=? AND owner=? AND installation=? AND phase='starting'`).run(run, owner, snapshot).changes !== 1) {
              throw new Error('activation-state-lost')
            }
          })
          phase = 'active'
          approved = true
          child.send({ approved: run, phase: 'opening' }, error => {
            if (error) { failed = true; ready.resolve(false); void session.stop() }
          })
        } catch {
          failed = true
          ready.resolve(false)
          void session.stop()
        }
      }
      if (message.phase === 'started' && active && approved && !failed && !stopping && installation.evidencePin) {
        if (serving) return
        try {
          if (message.follower === true) followers.add(run)
          serving = true
          if (address?.journalDigest) {
            // This only releases the attachment barrier for later processes.
            // A failed release cannot undo an already committed activation.
            try {
              if (db.prepare(`UPDATE runs SET phase='serving'
                WHERE run=? AND owner=? AND installation=? AND phase='active'`).run(run, owner, snapshot).changes !== 1) {
                throw new Error('activation-state-lost')
              }
              phase = 'serving'
            } catch {
              checkActive(snapshot)
              if (!db.prepare(`SELECT run FROM runs WHERE run=? AND owner=? AND installation=? AND phase='active'`)
                .get(run, owner, snapshot)) throw new Error('activation-state-lost')
            }
          }
          witness?.serving(message.follower === true)
          ready.resolve(true)
        } catch {
          failed = true
          ready.resolve(false)
          void session.stop()
        }
      }
      if (message.phase === 'clean' && active && stopping) cleaned = true
      if (message.phase === 'failed') failed = true
    })
    child.on('error', () => { failed = true; ready.resolve(false) })
    let finishing = false
    const finish = async (code: number | null, signal: NodeJS.Signals | null) => {
      if (finishing || sessions.get(run) !== session) return
      finishing = true
      clearTimeout(abortTimer)
      const exitedCleanly = () => !failed && cleaned && stopping && active && phase !== 'starting' &&
        !!savedPid && savedPid === child.pid && code === 0 && signal === null &&
        !child.connected && !child.killed && child.exitCode === 0 && child.signalCode === null
      let clean = exitedCleanly()
      try {
        if (witness) {
          try { clean = await witness.closed(clean) } catch { clean = false }
        }
        // The manager may have waited for a different process. Never reuse
        // an earlier check or update a replacement activation or successor.
        clean = transaction(() => {
          if (sessions.get(run) !== session || !mediaCurrent()) return false
          if (clean && address?.journalDigest) {
            try {
              clean = approved && JSON.stringify(inspect()) === snapshot && options.readVerifiedCatalog?.() === catalogBytes
            } catch { clean = false }
          }
          if (sessions.get(run) !== session || !mediaCurrent()) return false
          clean = clean && exitedCleanly()
          const written = db.prepare(`UPDATE runs SET phase=? WHERE rowid=? AND run=? AND owner=? AND host=?
            AND pid IS ? AND installation=? AND phase=? AND successor IS NULL`)
            .run(clean ? 'clean' : 'uncertain', launchRow, run, owner, host, savedPid, snapshot, phase)
          return clean && written.changes === 1 && !!db.prepare(`SELECT run FROM runs WHERE rowid=? AND run=? AND owner=?
            AND host=? AND pid=? AND installation=? AND phase='clean' AND successor IS NULL`)
            .get(launchRow, run, owner, host, savedPid, snapshot)
        })
      } catch {
        clean = false
      }
      if (sessions.get(run) === session) {
        followers.delete(run)
        sessions.delete(run)
      }
      ready.resolve(false)
      exited.resolve(clean)
    }
    // Disconnecting IPC before the child opens its receive loop can omit
    // close. Only a failed handoff may finish on exit without a drained IPC.
    child.once('exit', (code, signal) => { if (abortTimer) finish(code, signal) })
    child.once('close', finish)
    if (child.pid) {
      try {
        const saved = db.prepare(`UPDATE runs SET pid=? WHERE run=? AND owner=? AND host=?
          AND installation=? AND phase='starting' AND pid IS NULL`).run(child.pid, run, owner, host, snapshot)
        if (saved.changes !== 1) throw new Error('activation-state-lost')
        savedPid = child.pid
        child.send(catalogBytes === undefined ? launch : { ...launch, catalogBytes,
          ...(witness && { management: witness.address }) }, error => {
          if (error) abortHandoff()
        })
      } catch {
        abortHandoff()
      }
    }
    return session
  }
  // Once closing is durable, no new run may attach. Retire connected
  // Followers before stopping the process serving their retire requests.
  // Unknown roles never count as Followers. This is scheduling only, not
  // evidence of clean exit, which is checked again in finishRemoval.
  const drain = async (owned: readonly Session[]) => {
    const stop = async (batch: readonly Session[]) => {
      const results = await Promise.all(batch.map(session => session.stop()))
      if (!results.every(Boolean)) throw new Error('retirement-incomplete')
    }
    if (!address?.journalDigest) return stop(owned)
    const last = owned.filter(session => !followers.has(session.run))
    await stop(owned.filter(session => followers.has(session.run)))
    // Session.stop reserves the Owner exit against live peers. Uncertain
    // historical runs block a removal receipt, not ordinary process cleanup.
    if (last.length > 1) throw new Error('retirement-incomplete')
    await stop(last)
  }
  const consume = (plan: Id) => {
    if (db.prepare('INSERT INTO consumed VALUES(?)').run(plan).changes !== 1) throw new Error('retirement-incomplete')
  }
  const consumed = (plan: string) => !!db.prepare('SELECT 1 FROM consumed WHERE plan=?').get(plan)
  const pending = () => db.prepare(`SELECT 1 FROM intents WHERE state='pending'
    AND predecessor IN (SELECT run FROM runs WHERE owner=?) LIMIT 1`).get(owner)
  const requireClosing = (plan: Id, snapshot: string) => {
    const row = removal()
    if (row?.plan !== plan || row.phase !== 'closing' || row.installation !== snapshot ||
      row.receipt !== null || row.restorePlan !== null || !consumed(plan) || pending()) {
      throw new Error('retirement-incomplete')
    }
  }
  // Both receipt forms are issued only after all runs have closed. A local
  // batch names the runs this manager actually stopped. Reconciliation after
  // a management restart commits to the entire ordered history.
  const retirementReceipt = (plan: string, snapshot: string, stopped: unknown, at: unknown) => {
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || !consumed(plan) || pending() ||
      db.prepare("SELECT 1 FROM runs WHERE owner=? AND phase!='clean'").get(owner) ||
      !db.prepare('SELECT 1 FROM runs WHERE owner=? AND installation=?').get(owner, snapshot)) {
      throw new Error('retirement-incomplete')
    }
    if (stopped !== undefined) {
      const known = db.prepare('SELECT 1 FROM runs WHERE run=? AND owner=? AND installation=?')
      if (!Array.isArray(stopped) || !stopped.length || new Set(stopped).size !== stopped.length ||
        stopped.some(run => typeof run !== 'string' || !known.get(run, owner, snapshot))) throw new Error('retirement-incomplete')
      return JSON.stringify({ plan, runs: stopped, at })
    }
    const hash = createHash('sha256')
    let count = 0
    for (const item of db.prepare('SELECT run FROM runs WHERE owner=? ORDER BY rowid').iterate(owner)) {
      if (typeof item.run !== 'string') throw new Error('retirement-incomplete')
      hash.update(JSON.stringify(item.run) + '\n')
      count++
    }
    return JSON.stringify({ plan, reconciled: { count, digest: hash.digest('hex') }, at })
  }
  const verifyReceipt = (plan: string, installation: string, receipt: string) => {
    let parsed: { runs?: unknown; at?: unknown } | null
    try { parsed = JSON.parse(receipt) } catch { throw new Error('retirement-incomplete') }
    if (retirementReceipt(plan, installation, parsed?.runs, parsed?.at) !== receipt) throw new Error('retirement-incomplete')
  }
  const retired = () => {
    const row = removal()
    if (row?.phase !== 'uninstalled' || row.restorePlan !== null || typeof row.plan !== 'string' ||
      typeof row.installation !== 'string' || typeof row.receipt !== 'string') throw new Error('retirement-incomplete')
    const { plan, installation, receipt } = row
    verifyReceipt(plan, installation, receipt)
    return { plan, installation, receipt }
  }
  const finishRemoval = (plan: Id, snapshot: string, stopped?: readonly Id[]) => transaction(() => {
    requireClosing(plan, snapshot)
    if (JSON.stringify(inspect()) !== snapshot ||
      !db.prepare('SELECT 1 FROM runs WHERE owner=? AND host=? AND installation=?').get(owner, host, snapshot)) {
      throw new Error('retirement-incomplete')
    }
    const receipt = retirementReceipt(plan, snapshot, stopped, Date.now())
    const updated = db.prepare("UPDATE removal SET phase='uninstalled',receipt=? WHERE owner=? AND plan=? AND phase='closing' AND receipt IS NULL")
      .run(receipt, owner, plan)
    if (updated.changes !== 1) throw new Error('retirement-incomplete')
    const saved = retired()
    if (saved.plan !== plan || saved.installation !== snapshot || saved.receipt !== receipt) throw new Error('retirement-incomplete')
    return receipt
  })
  const requesting = new Set<Id>()
  const transitioning = new Set<Id>()
  const request = async (run: Id, version: U64, expires: number) => {
    if (!sessions.has(run) || requesting.has(run) || !Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error('invalid-intent')
    const installation = inspect()
    if (address) {
      if (!installation.enhancedEvidencePin || !installation.evidencePin) throw new Error('managed-provider-binding-required')
      verifyInstalledModes(installation.evidencePin, installation.enhancedEvidencePin, options.readVerifiedCatalog?.(), { ...installation, host })
    }
    requireDesired(version)
    const snapshot = JSON.stringify(installation)
    const id = randomUUID() as Id
    requesting.add(run)
    try {
      const plan = Object.freeze({ ...installation, profile: Object.freeze({ ...profile, run }), host, version, expires, mode: 'enhanced' as const })
      if (await options.confirmRestart?.(plan) !== true) throw new Error('confirmation-required')
      transaction(() => {
        requireDesired(version)
        if (JSON.stringify(inspect()) !== snapshot) throw new Error('installation-continuity-unknown')
        checkActive(snapshot)
        const row = db.prepare("SELECT run FROM runs WHERE run=? AND owner=? AND host=? AND phase=? AND installation=?")
          .get(run, owner, host, address?.journalDigest ? 'serving' : 'active', snapshot)
        if (!row || !sessions.has(run) || expires <= Date.now()) throw new Error('invalid-intent')
        if (address?.journalDigest && !followers.has(run) && activePeer(run)) throw new Error('retirement-incomplete')
        db.prepare("UPDATE intents SET state='cancelled' WHERE predecessor=? AND state='pending'").run(run)
        db.prepare("INSERT INTO intents(id,predecessor,version,expires,installation,state) VALUES(?,?,?,?,?,'pending')")
          .run(id, run, version, expires, snapshot)
      })
      return Object.freeze({ id, version })
    } finally {
      requesting.delete(run)
    }
  }
  return {
    start,
    async request(run: Id, version: U64, expires: number) {
      if (transitioning.has(run)) throw new Error('invalid-intent')
      return request(run, version, expires)
    },
    async activateEnhanced(run: Id, version: U64, expires: number) {
      const predecessor = sessions.get(run)
      if (!predecessor || transitioning.has(run)) throw new Error('invalid-intent')
      transitioning.add(run)
      let intent: Awaited<ReturnType<typeof request>> | undefined
      try {
        intent = await request(run, version, expires)
        if (!await predecessor.stop()) throw new Error('unclean-predecessor')
        const successor = start(intent)
        if (!await successor.ready) {
          await successor.stop()
          throw new Error('activation-failed')
        }
        return successor
      } finally {
        transitioning.delete(run)
        if (intent) db.prepare("UPDATE intents SET state='cancelled' WHERE id=? AND state='pending'").run(intent.id)
      }
    },
    cancel(id: Id) {
      return db.prepare(`UPDATE intents SET state='cancelled' WHERE id=? AND state='pending'
        AND predecessor IN (SELECT run FROM runs WHERE owner=? AND host=?)`).run(id, owner, host).changes === 1
    },
    removal,
    async uninstall(plan: Id) {
      const snapshot = JSON.stringify(inspect())
      if (await confirmOperation('uninstall', plan, removalScope('uninstall')) !== true) {
        throw new Error('confirmation-required')
      }
      if (!sessions.size || JSON.stringify(inspect()) !== snapshot) throw new Error('retirement-incomplete')
      transaction(() => {
        checkActive(snapshot)
        consume(plan)
        const marked = db.prepare(`INSERT INTO removal(owner,plan,installation,phase) VALUES(?,?,?,'closing')
          ON CONFLICT(owner) DO UPDATE SET plan=excluded.plan,installation=excluded.installation,
          phase='closing',receipt=NULL,restorePlan=NULL`).run(owner, plan, snapshot)
        if (marked.changes !== 1) throw new Error('retirement-incomplete')
        db.prepare("UPDATE intents SET state='cancelled' WHERE state='pending' AND predecessor IN (SELECT run FROM runs WHERE owner=?)").run(owner)
        requireClosing(plan, snapshot)
      })
      const owned = [...sessions.values()]
      await drain(owned)
      return finishRemoval(plan, snapshot, owned.map(session => session.run))
    },
    async resumeUninstall(plan: Id) {
      const snapshot = JSON.stringify(inspect())
      const check = () => {
        requireClosing(plan, snapshot)
        if ((!address?.journalDigest && sessions.size) ||
          db.prepare("SELECT run FROM runs WHERE owner=? AND phase NOT IN ('clean','active','serving')").get(owner)) {
          throw new Error('retirement-incomplete')
        }
      }
      check()
      if (await confirmOperation('uninstall', plan, removalScope('resume-uninstall')) !== true) {
        throw new Error('confirmation-required')
      }
      if (JSON.stringify(inspect()) !== snapshot) throw new Error('retirement-incomplete')
      check()
      await drain([...sessions.values()])
      return finishRemoval(plan, snapshot)
    },
    async reinstall(plan: Id) {
      const prior = retired()
      const expected = JSON.stringify(inspect())
      if (await confirmOperation('reinstall', plan, removalScope('reinstall', prior)) !== true) {
        throw new Error('confirmation-required')
      }
      transaction(() => {
        if (expected !== JSON.stringify(inspect())) throw new Error('installation-continuity-unknown')
        const current = retired()
        if (current.plan !== prior.plan || current.installation !== prior.installation || current.receipt !== prior.receipt) {
          throw new Error('retirement-incomplete')
        }
        consume(plan)
        const updated = db.prepare(`UPDATE removal SET phase='confirmed',restorePlan=?,installation=?
          WHERE owner=? AND plan=? AND phase='uninstalled' AND installation=? AND receipt=?`)
          .run(plan, expected, owner, prior.plan, prior.installation, prior.receipt)
        if (updated.changes !== 1) throw new Error('confirmation-consumed')
        if (!db.prepare(`SELECT 1 FROM removal WHERE owner=? AND plan=? AND restorePlan=? AND installation=?
          AND receipt=? AND ${confirmedRemoval}`).get(owner, prior.plan, plan, expected, prior.receipt)) {
          throw new Error('retirement-incomplete')
        }
        verifyReceipt(prior.plan, prior.installation, prior.receipt)
      })
    },
    close() {
      if (closing) return closing
      if (!db.isOpen) return Promise.resolve()
      closing = Promise.resolve().then(async () => {
        const local = [...sessions.values()]
        if (address?.journalDigest && local.length) await drain(local)
        else await Promise.all(local.map(session => session.stop()))
        if (db.isOpen) db.close()
      }).finally(() => { closing = undefined })
      return closing
    },
  }
}
