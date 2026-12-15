import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { parseFoundationEvidenceLine } from '../../scripts/ci/check-foundation.mjs'
import { REQUIRED_COMMANDS } from '../../scripts/ci/platform-lanes.mjs'

describe('foundation evidence JSON parser', () => {
  it('rejects duplicate command keys in compact JSON without confusing nested values', () => {
    const sha = 'a'.repeat(40)
    const commands = Object.fromEntries(REQUIRED_COMMANDS.map(command => [command, { status: 'success', sha, platform: 'linux' }]))
    const valid = JSON.stringify({ schemaVersion: 1, complete: true, sha, platform: 'linux', commands })
    assert.equal(parseFoundationEvidenceLine(valid).commands['coverage:check'].sha, sha)
    const key = `${JSON.stringify('acceptance:check')}:${JSON.stringify(commands['acceptance:check'])}`
    const duplicate = valid.replace(key, `${key},${key}`)
    assert.throws(() => parseFoundationEvidenceLine(duplicate), /Duplicate foundation command/u)
  })
})
