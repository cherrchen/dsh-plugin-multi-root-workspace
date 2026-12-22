import { describe, expect, it } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  providerKey,
  type FilesProviderIdentity,
} from '../src/client/files-tree/provider.ts'
import { touchedPathOfToolCall } from '../src/compat/instruction-activity.ts'
import { SSH_PEER_PACKAGES } from '../src/compat/dsh-version.ts'
import { fileNodeIdentity } from '../packages/features/src/files.ts'
import { touchedPathOfToolCall as packageTouchedPathOfToolCall } from '../packages/features/src/context.ts'
import { DEFAULT_REQUIRED_SSH_PACKAGES } from '../packages/features/src/remote.ts'

const identity = (patch: Partial<FilesProviderIdentity> = {}): FilesProviderIdentity => ({
  sessionId: 'session-compat' as SessionId,
  root: { kind: 'additional', rootId: 'root-a' },
  incarnation: 'inc-1',
  ...patch,
})

describe('production compatibility adapters', () => {
  it('keys providers through the package fileNodeIdentity without display paths', () => {
    const cases: FilesProviderIdentity[] = [
      identity(),
      identity({ root: { kind: 'primary' } }),
      identity({ root: { kind: 'remote', environmentId: 'env-a', rootId: 'root-a' } }),
      identity({ incarnation: 'inc-2' }),
      identity({ sessionId: 'session-other' as SessionId }),
    ]
    for (const id of cases) {
      const expected = fileNodeIdentity({
        sessionId: id.sessionId,
        root: id.root.kind === 'primary' ? 'primary' : id.root,
        incarnation: id.incarnation,
      })
      expect(providerKey(id)).toBe(expected)
    }
    expect(new Set(cases.map(providerKey)).size).toBe(cases.length)
  })

  it('delegates fs touch extraction to the package context helper', () => {
    const args = [
      '{"file_path":"/tmp/x"}',
      '{"file_path":" /tmp/x "}',
      '{"filePath":"/tmp/y"}',
      '{"path":"/tmp/z"}',
      '{"file_path":"  "}',
      '{"file_path":7}',
      '{"content":"/tmp/x"}',
      'not json',
    ]
    for (const tool of ['read', 'write', 'edit', 'bash']) {
      for (const value of args) {
        expect(touchedPathOfToolCall(tool, value)).toBe(packageTouchedPathOfToolCall(tool, value))
      }
    }
    expect(touchedPathOfToolCall('read', '{"path":"/tmp/z"}')).toBe('/tmp/z')
  })

  it('keeps the static SSH peer allowlist aligned with the package constant', () => {
    expect([...SSH_PEER_PACKAGES]).toEqual([...DEFAULT_REQUIRED_SSH_PACKAGES])
  })
})
