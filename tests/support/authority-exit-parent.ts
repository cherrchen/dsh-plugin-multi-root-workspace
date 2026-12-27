/** Separate installation manager. It never owns the active Owner's process handle. */
import { once } from 'node:events'
import { openInstalledSupervisor } from '../../src/production/launcher.ts'
import { ensureWindowsUserOwner } from './windows.ts'

type Options = Parameters<typeof openInstalledSupervisor>[0]
type Fixture = Pick<Options, 'dir' | 'root' | 'legacyRoot' | 'endpointDirectory' | 'config' | 'health' |
  'maxAdditionalRoots' | 'entry' | 'args' | 'execArgv' | 'host'> & {
  observed: ReturnType<Options['inspect']>
  catalog: string
}

if (!process.connected || !process.send) throw new Error('test manager requires parent')
ensureWindowsUserOwner()
const [{ observed, catalog, ...options }] = await once(process, 'message') as [Fixture]
const manager = await openInstalledSupervisor({
  ...options,
  budget: { signal: AbortSignal.timeout(30_000), deadlineMonoMs: performance.now() + 30_000 },
  inspect: () => observed,
  readVerifiedCatalog: () => catalog,
  confirm: async () => false,
})
try {
  const child = manager.start()
  const ready = await child.ready
  const clean = await child.stop()
  process.send({ run: child.run, ready, clean })
} finally {
  try { await manager.close() } finally { process.disconnect() }
}
