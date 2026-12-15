import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { assertPortContract } from '../support/process-harness.ts'

describe('fake and real port contract harness', () => {
  it('marks a fake port adapter NOT_RUN rather than a fake pass', async () => {
    const result = await assertPortContract({ fake: true, port: 45678 })
    assert.equal(result.status, 'NOT_RUN')
    assert.match(result.reason, /not a runtime assertion/u)
  })

  it('binds the requested real loopback port in a child and proves cleanup by rebinding', async () => {
    const port = 45679
    const result = await assertPortContract({
      port,
      fixture: `
        import net from 'node:net'
        const port = Number(process.argv[1])
        const server = net.createServer(socket => socket.end())
        server.listen(port, '127.0.0.1', () => {
          console.log('PORT_BIND:' + server.address().port)
          server.close()
        })
        server.on('error', error => { console.error(error.message); process.exitCode = 2 })
      `,
    })
    assert.equal(result.status, 'PASS')
    assert.equal(result.port, port)
    assert.match(result.stdout.text, /^PORT_BIND:45679$/mu)
  })

  it('fails when the fixture cannot bind or does not produce port evidence', async () => {
    await assert.rejects(assertPortContract({
      port: 45680,
      fixture: 'console.log("no bind")',
    }), /did not bind/u)
  })
})
