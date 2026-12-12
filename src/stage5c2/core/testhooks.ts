// @ts-nocheck
/**
 * Deterministic crash/pause injection points for SP-27 evidence.
 *
 * Disabled unless R4_TEST_HOOKS=1. Crash points stop the process with SIGKILL
 * at a named protocol phase (after the durable write of that phase); pause
 * points publish a barrier "ready" file and wait for a "go" file so a parent
 * test driver can SIGSTOP/SIGKILL the exact in-flight transaction. No sleeps
 * are used as the ordering argument.
 */
import { releaseBarrier, waitForFile, atomicWriteFile, nowIso } from './util.ts';

export const hooksEnabled = () => process.env.R4_TEST_HOOKS === '1';

export function crashAt(point) {
  if (!hooksEnabled()) return;
  if (process.env.R4_CRASH_AT === point) {
    process.kill(process.pid, 'SIGKILL');
  }
}

export async function pauseAt(point, dir, { timeoutMs = 30000 } = {}) {
  if (!hooksEnabled()) return { paused: false };
  if (process.env.R4_PAUSE_AT !== point || !dir) return { paused: false };
  const ready = dir + '.' + point + '.ready';
  const go = dir + '.' + point + '.go';
  atomicWriteFile(ready, JSON.stringify({ point, pid: process.pid, at: nowIso() }) + '\n');
  const ok = await waitForFile(go, timeoutMs);
  return { paused: true, released: ok !== null, ready, go };
}

export { releaseBarrier };
