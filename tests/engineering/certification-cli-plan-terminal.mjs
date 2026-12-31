// Isolated foreground process group for the signal transport regression.
// The command service in the child remains a fixture.
import { fork } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'

let interrupts = 0
process.on('SIGINT', () => { interrupts++ })
const [version, candidate, primary] = process.argv.slice(2)
const child = fork(new URL('./certification-cli-plan-child.mjs', import.meta.url),
  [version, 'normal', candidate, primary], { env: {}, timeout: 10_000, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
let result
child.on('message', message => {
  if (message === 'plan-pending') process.stdout.write('plan-pending\n')
  else result = message
})
assert.deepEqual(await once(child, 'close'), [0, null])
assert.equal(interrupts, 1)
assert.deepEqual(result, {
  listeners: 0, trace: ['add', 'cancel', 'settled', 'receipt'],
  result: { version, outcome: 'cancelled', interrupted: true, receipt: 'outcome-unknown', changed: false },
})
console.log('cancelled-once')
