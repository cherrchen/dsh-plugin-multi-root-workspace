import type { Agent } from '@deepseek-ai/dsh-agent'
import { expect, it } from 'vitest'
import { assemblySession } from '../src/compat/assembly-session.ts'

it('uses only a matching live Session or the exact legacy Agent scope', () => {
  const session = { id: 'same' }
  const agent = { session } as unknown as Agent
  const scoped = { agent, scope: agent }
  expect(assemblySession(scoped)).toBe(session)
  expect(assemblySession({ agent })).toBeUndefined()
  expect(assemblySession({ agent, scope: {} })).toBeUndefined()
  expect(assemblySession({ scope: agent })).toBeUndefined()
  const explicit = { agent, session }
  expect(assemblySession(explicit)).toBe(session)
  for (const conflict of [{ ...session }, null, false]) {
    const request = { ...scoped, session: conflict }
    expect(assemblySession(request)).toBeUndefined()
  }
})
