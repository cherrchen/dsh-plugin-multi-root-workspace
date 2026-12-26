/** Immutable installation recovery metadata. No roots, grants or capability verdicts. */
import { createHmac } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createInstalledActivation } from './supervisor.ts'
import type { Hash, Id, StoreId } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installationRecovery, prepareProtectedStore, protectedStorePaths, readInstallKey, verifyProtectedStore,
  type ProtectedStorePaths } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import type { ProfileReservation } from './profile-authority.ts'

export type InstallationPlan = Readonly<{
  reservation: ProfileReservation
  medium: Hash
  inspection: Hash
  authorization: Hash
  coordinates: Hash
}>

export type SealRequest = Readonly<{
  primary: Hash
  request: Id
  plan: Id
  digest: Hash
  expectedRevision: string
}>

// The supervisor's private journal has a fixed address so two competing
// random Profile reservations cannot both claim the same legacy medium.
const store = 'profile-reservation-v1' as StoreId
function invalid(): never { throw new Error('installation-continuity-unknown') }

function activationMedia(root: string, plan: InstallationPlan, verify = true) {
  const paths = protectedStorePaths({ root: join(root, 'activation-v1'), store: plan.reservation.profile.store })
  if (verify && !verifyProtectedStore(paths).ok) invalid()
  return [paths.directory, paths.identityDirectory, paths.database, paths.installKey].map((path, index) => {
    const s = lstatSync(path, { bigint: true })
    if (!s.ino || (index < 2 ? !s.isDirectory() : !s.isFile() || s.nlink !== 1n || !s.size)) invalid()
    return [path, s.dev.toString(), s.ino.toString(), s.birthtimeNs.toString(), s.mode.toString(), s.uid.toString()]
  })
}

function authenticate(paths: ProtectedStorePaths, body: string, root: string, plan: InstallationPlan) {
  if (!verifyProtectedStore(paths).ok) invalid()
  const media = [paths.identityDirectory, paths.directory, paths.database, paths.installKey].map(path => {
    const s = lstatSync(path, { bigint: true })
    if (!s.ino || s.isSymbolicLink()) invalid()
    return [path, s.dev.toString(), s.ino.toString(), s.birthtimeNs.toString()]
  })
  const key = readInstallKey(paths.installKey)
  if (!key.ok) invalid()
  try {
    return createHmac('sha256', key.value).update(canonicalJson({ store, media, activation: activationMedia(root, plan), body })).digest('hex')
  } finally { key.value.fill(0) }
}

/** Caller holds the old writer lock. A partial journal is never reinitialized. */
export async function persistInstallationPlan(root: string, plan: InstallationPlan, current: () => boolean) {
  if (!current() || lstatSync(root, { throwIfNoEntry: false })) invalid()
  const prepared = await prepareProtectedStore({ root, store, exclusiveRoot: true })
  if (!prepared.ok || !current()) invalid()
  const paths = prepared.value
  await createInstalledActivation(root, plan.reservation.profile.store)
  if (!current()) invalid()
  const body = canonicalJson(plan)
  // This one-shot, file-bound marker exists only until the target owns
  // its own pristine recovery proof. A lost target can never mint another.
  const initial = installationRecovery(paths, 'reservation-v1:' + sha256Hex(body))
  if (!initial.ok || !initial.value.pristine()) invalid()
  const seal = authenticate(paths, body, root, plan)
  const db = new DatabaseSync(paths.database)
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;
      BEGIN IMMEDIATE;
      CREATE TABLE reservation (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, seal TEXT NOT NULL) STRICT`)
    db.prepare('INSERT INTO reservation VALUES(1,?,?)').run(body, seal)
    if (!current()) invalid()
    db.exec('COMMIT')
  } finally { db.close() }
  if (canonicalJson(readInstallationPlan(root)) !== body) invalid()
}

export function pendingCreation(root: string, record: InstallationPlan) {
  if (!lstatSync(join(root, '.installation-v1'), { throwIfNoEntry: false })) return undefined
  const paths = protectedStorePaths({ root, store })
  const pending = installationRecovery(paths, 'reservation-v1:' + sha256Hex(canonicalJson(record)))
  if (!pending.ok || !pending.value.current()) invalid()
  return { current: pending.value.current, consume: pending.value.consume }
}

export function readInstallationPlan(root: string): InstallationPlan {
  try {
    if (realpathSync.native(root) !== root) invalid()
    const paths = protectedStorePaths({ root, store })
    if (!verifyProtectedStore(paths).ok) invalid()
    const db = new DatabaseSync(paths.database, { readOnly: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      const row = db.prepare('SELECT body, seal FROM reservation WHERE id=1 AND length(CAST(body AS BLOB))<=4096 AND length(seal)=64').get()
      if (!row || typeof row.body !== 'string') invalid()
      const plan = JSON.parse(row.body) as InstallationPlan
      if (canonicalJson(plan) !== row.body || authenticate(paths, row.body, root, plan) !== row.seal) invalid()
      return plan
    } finally { db.close() }
  } catch { return invalid() }
}

/** Pin the verified, write-once journal. Avoid opening a second SQLite
 * connection inside every Authority transaction and lease check. */
export function pinInstallationPlan(root: string, expected: InstallationPlan): () => boolean {
  const paths = protectedStorePaths({ root, store })
  const files = [paths.database, paths.installKey]
  const identity = () => [
    canonicalJson(activationMedia(root, expected, false)),
    ...[root, paths.directory, paths.identityDirectory].map(path => {
      const s = lstatSync(path, { bigint: true })
      if (!s.isDirectory()) invalid()
      return [s.dev, s.ino, s.birthtimeNs, s.mode, s.uid].join(':')
    }),
    ...files.map(path => {
      const s = lstatSync(path, { bigint: true })
      if (!s.isFile() || s.nlink !== 1n) invalid()
      return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.size].join(':')
    }),
  ].join('/')
  const initial = identity()
  if (canonicalJson(readInstallationPlan(root)) !== canonicalJson(expected) || identity() !== initial) invalid()
  return () => {
    try { return identity() === initial } catch { return false }
  }
}

/** Append once while the original installer owns both leases. There is no
 * authority to submit in this row, only a locator for a read-only lookup. */
export function sealRequest(root: string, plan: InstallationPlan, append?: SealRequest, held?: () => boolean): SealRequest | undefined {
  const paths = protectedStorePaths({ root, store })
  if (canonicalJson(readInstallationPlan(root)) !== canonicalJson(plan)) invalid()
  const db = new DatabaseSync(paths.database, { readOnly: !append })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (append) {
      if (!held?.()) invalid()
      db.exec(`PRAGMA synchronous=FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE seal_request (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, seal TEXT NOT NULL) STRICT`)
      const body = canonicalJson({ plan, lookup: append })
      db.prepare('INSERT INTO seal_request VALUES(1,?,?)').run(body, authenticate(paths, body, root, plan))
      if (!held()) invalid()
      db.exec('COMMIT')
    }
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='seal_request' AND type='table'").get()) {
      if (append) invalid()
      return undefined
    }
    const row = db.prepare('SELECT body, seal FROM seal_request WHERE id=1 AND length(CAST(body AS BLOB))<=8192 AND length(seal)=64').get()
    if (!row || typeof row.body !== 'string' || authenticate(paths, row.body, root, plan) !== row.seal) invalid()
    const { lookup } = JSON.parse(row.body) as { lookup: SealRequest }
    if (!lookup || canonicalJson({ plan, lookup }) !== row.body ||
      (append && canonicalJson(lookup) !== canonicalJson(append))) invalid()
    return lookup
  } finally { db.close() }
}
