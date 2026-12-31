import type { Agent } from '@deepseek-ai/dsh-agent'

type Assembly = { readonly agent?: Agent | undefined; readonly scope?: unknown }

/** Older assemblies expose only the Agent and its scope. An explicit Session
 * must agree by reference, even when the scope would otherwise suffice. */
export function assemblySession(request: Assembly): Agent['session'] | undefined {
  const { agent } = request
  if (!agent) return undefined
  const session = agent.session
  const supplied = 'session' in request ? request.session : undefined
  if (supplied !== undefined) return supplied === session ? session : undefined
  return request.scope === agent ? session : undefined
}
