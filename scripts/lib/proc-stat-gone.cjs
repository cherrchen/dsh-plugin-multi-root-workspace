// A procfs stat entry can disappear during either open or read. Never retry
// against a replacement PID. A live PID or an ambiguous probe retains the
// original stat error, including failures on unrelated paths.
module.exports = function procStatGone(pid, error) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || error?.code !== 'ESRCH') return false
  if (error.syscall !== 'read' &&
      !(error.syscall === 'open' && error.path === '/proc/' + pid + '/stat')) return false
  try { process.kill(pid, 0) } catch (probe) {
    return probe?.code === 'ESRCH' && probe.syscall === 'kill'
  }
  return false
}
