/** Exit-time V8 metrics hook; enabled only by the resource measurement wrapper. */
const fs = require('node:fs')
const v8 = require('node:v8')
process.once('exit', () => {
  if (!process.env.DSH_RESOURCE_METRICS_DIR) return
  const memory = process.memoryUsage()
  const heap = v8.getHeapStatistics()
  const cpu = process.cpuUsage()
  const record = { pid: process.pid, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, externalBytes: memory.external, arrayBufferBytes: memory.arrayBuffers, cpuMs: (cpu.user + cpu.system) / 1000, heapLimitBytes: heap.heap_size_limit }
  try { fs.writeFileSync(`${process.env.DSH_RESOURCE_METRICS_DIR}/${process.pid}.json`, JSON.stringify(record)) } catch { /* measurement cleanup */ }
})
