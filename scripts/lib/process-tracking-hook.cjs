/**
 * Async children can outlive the launching process. A completed spawnSync
 * result is never an instruction to terminate the PID it once held.
 */
const procStatGone = require('./proc-stat-gone.cjs')
const cp = require('node:child_process')
const fs = require('node:fs')
const file = process.env.DSH_PROCESS_TRACKING_FILE
if (file) {
  const spawn = cp.spawn
  cp.spawn = function (...args) {
    const child = spawn.apply(this, args)
    const pid = child.pid
    if (!Number.isSafeInteger(pid) || pid <= 0) return child
    const started = Date.now()
    let identity = '-'
    if (process.platform === 'linux') {
      // Sandbox-local PIDs must not be looked up in the outer namespace.
      // Keep the kernel birth tick as well as elapsed-time corroboration.
      let stat
      try {
        stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT' || procStatGone(pid, error)) return child
        throw error
      }
      const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
      if (Number(fields[1]) !== process.pid || fields[0] === 'Z') return child
      identity = fs.readlinkSync('/proc/self/ns/pid') + ':' + fields[19]
    }
    fs.appendFileSync(file, `${pid} ${started} ${process.pid} ${identity}\n`)
    return child
  }
}
