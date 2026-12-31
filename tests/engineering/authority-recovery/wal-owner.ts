// Test process only. Stop on the synchronous return path of a real COMMIT,
// before the Owner can deliver a response to the submitting Follower.
import { writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const [target, phase, request] = process.argv.slice(3)
const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql: string) {
  exec.call(this, sql)
  if (sql !== 'COMMIT' || this.prepare('PRAGMA database_list').get()?.file !== target) return
  const matched = phase === 'store'
    ? this.prepare('SELECT 1 FROM commits WHERE request=? AND rev=1').get(request!)
    : this.prepare('SELECT 1 FROM high_water WHERE rev=1').get()
  if (!matched) return
  writeSync(1, JSON.stringify({ paused: phase }) + '\n')
  // The parent verifies the pinned and current snapshots before killing us.
  // Fail closed if the parent disappears. The timeout never counts as a hit.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
  process.exit(2)
}
await import('../../support/authority-host-child.ts')
