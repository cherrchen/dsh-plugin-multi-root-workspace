import { mkdirSync, renameSync, rmdirSync, writeSync } from 'node:fs'
import { windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import { LocalReferenceTable } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'

// Probe DELETE access without requesting deletion. Permission errors alone
// are insufficient. Require ERROR_SHARING_VIOLATION on the pinned object.
function checkDeleteSharing(root: string, blocked: boolean) {
  const win = windowsNative()
  const handle = win.create(Buffer.from(root + '\0', 'utf16le'), 0x10000, 7, null, 3, 0x2200000, 0)
  if (handle === -1) {
    const code = win.error()
    if (blocked && code === 32) return
    throw new Error('context-pin-sharing')
  }
  if (!win.close(handle) || blocked) throw new Error('context-pin-sharing')
}

function replaceRoot(root: string, backup: string) {
  renameSync(root, backup)
  try { mkdirSync(root, { mode: 0o700 }) } catch (error) {
    renameSync(backup, root)
    throw error
  }
  return () => {
    rmdirSync(root)
    renameSync(backup, root)
  }
}

/** Exercise the exact ungranted path before any long-lived Host pins it.
 * Keep the original object alive under another name to exclude inode reuse. */
export async function checkRootReplacement(root: string) {
  const refs = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: refs })
  const ref = refs.bind(root)
  const pin = async () => {
    const held = await physical.pin(ref, { signal: AbortSignal.timeout(20_000), deadlineMonoMs: performance.now() + 20_000 })
    if (!held.ok) throw new Error('context-control-pin')
    return held.value
  }
  const original = await pin()
  const anchor = original.anchor
  try {
    if (process.platform === 'win32') checkDeleteSharing(root, true)
    const same = physical.compareAnchor(original, anchor)
    if (!same.ok || same.value !== 'same' || original.canonical !== root) throw new Error('context-control-original')
  } finally { await original.dispose() }
  if (process.platform === 'win32') checkDeleteSharing(root, false)
  const restore = replaceRoot(root, root + '-control')
  try {
    const replacement = await pin()
    try {
      const changed = physical.compareAnchor(replacement, anchor)
      if (replacement.canonical !== root || replacement.object === original.object ||
        !changed.ok || changed.value !== 'changed') throw new Error('context-control-replacement')
    } finally { await replacement.dispose() }
  } finally { restore() }
  writeSync(2, 'context-control unlocked=renamed same-path=different-object anchor=changed\n')
}

/** A blocked NTFS rename is only a sharing check. The caller must separately
 * invalidate the observation and test what actually reaches the Session. */
export function challengePinnedRoot(root: string, suffix: string) {
  const backup = root + suffix
  if (process.platform !== 'win32') return replaceRoot(root, backup)
  try { renameSync(root, backup) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!code || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw error
    checkDeleteSharing(root, true)
    writeSync(2, 'context-pin sharing=32 rename=denied code=' + code + '\n')
    return undefined
  }
  renameSync(backup, root)
  throw new Error('context-pin-moved')
}
