/**
 * Async children can outlive the launching process. A completed spawnSync
 * result is never an instruction to terminate the PID it once held.
 */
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
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
        const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
        if (Number(fields[1]) !== process.pid || fields[0] === 'Z') return child
        identity = fs.readlinkSync('/proc/self/ns/pid') + ':' + fields[19]
      } catch (error) {
        if (error?.code === 'ENOENT') return child
        throw error
      }
    }
    fs.appendFileSync(file, `${pid} ${started} ${process.pid} ${identity}\n`)
    return child
  }
}
