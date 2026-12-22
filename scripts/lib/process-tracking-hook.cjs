/** Record child PIDs only when the supervising measurement owns a tracking file. */
const cp = require('node:child_process')
const fs = require('node:fs')
const file = process.env.DSH_PROCESS_TRACKING_FILE
if (file) {
  const record = pid => { if (pid) fs.appendFileSync(file, `${pid} ${Date.now()}\n`) }
  const spawn = cp.spawn
  cp.spawn = function (...args) {
    const child = spawn.apply(this, args)
    record(child.pid)
    return child
  }
  const spawnSync = cp.spawnSync
  cp.spawnSync = function (...args) {
    const result = spawnSync.apply(this, args)
    record(result.pid)
    return result
  }
}
