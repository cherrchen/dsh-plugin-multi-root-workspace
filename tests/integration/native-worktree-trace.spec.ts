import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { bucket, countCalls, coverageOptions, hotSites, summarize } from '../support/native-worktree-trace.ts'

it('reports only fixed site labels and source positions for nested timing samples', () => {
  const nodes = ['file:///private/packages/authority/src/owner.ts', 'node:fs', 'secret'].map((url, i) => ({
    id: i + 1, children: i < 2 ? [i + 2] : [],
    callFrame: { functionName: 'private', scriptId: '1', lineNumber: i, columnNumber: 0, url },
  }))
  expect(hotSites({ nodes, startTime: 0, endTime: 10, samples: [1, 2, 3], timeDeltas: [2, 3, 5] }))
    .toEqual({ authority1: 2, 'authority1/fs2': 8 })
})

it('attributes each sample to its closest known caller without exposing paths', () => {
  expect(bucket('file:///private/fixture/packages/adapters/src/platform/ntfs.ts', 'sample')).toBe('ntfs')
  expect(bucket('file:///secret/ntfs.ts', 'sample')).toBeUndefined()
  expect(bucket('file:///fixture/packages/adapters/src/platform/ntfs.ts', 'pin')).toBe('physical')
})

it('counts function entries only and discards arbitrary names and URLs', () => {
  const fn = (functionName: string) => ({ functionName, isBlockCoverage: false,
    ranges: [3, 2].map(count => ({ count, startOffset: 0, endOffset: 10 })) })
  expect(countCalls([{ scriptId: '1', url: 'file:///private/packages/adapters/src/platform/ntfs.ts',
    functions: [fn('sample'), fn('sample'), fn('secret')] }])).toEqual({ sample: 6 })
})

it('conserves sample deltas across checkpoints and nested physical calls', () => {
  const nodes = ['pin', 'sample', 'private', '(idle)'].map((functionName, i) => ({
    id: i + 1, children: i < 2 ? [i + 2] : [],
    callFrame: { functionName, scriptId: '1', lineNumber: 0, columnNumber: 0,
      url: i < 2 ? 'file:///private/packages/adapters/src/platform/ntfs.ts' : '' },
  }))
  expect(summarize({ nodes, startTime: 1, endTime: 11, samples: [1, 3, 4], timeDeltas: [2, 3, 5] },
    [{ step: 'register', us: 0 }, { step: 'reoffer', us: 5 }])).toEqual([
    { step: 'register', samples: 1, sampledUs: { physical: 2 } },
    { step: 'reoffer', samples: 2, sampledUs: { ntfs: 3, idle: 5 } },
  ])
})

it('keeps NTFS pinning separate from Windows handle operations', () => {
  const scripts = ['ntfs', 'windows'].map(name => ({
    scriptId: name, url: 'file:///fixture/packages/adapters/src/platform/' + name + '.ts',
    functions: [{ functionName: 'pin', isBlockCoverage: false,
      ranges: [{ startOffset: 0, endOffset: 1, count: 2 }] }],
  }))
  expect(countCalls(scripts)).toEqual({ pin: 2, 'windows.pin': 2 })
})

it('does not count async resumptions as new admissions', () => {
  // A second precise coverage session would reset Vitest's counters in this isolate.
  const count = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { Session } from 'node:inspector/promises'
    const session = new Session()
    session.connect()
    try {
      await session.post('Profiler.enable')
      await session.post('Profiler.startPreciseCoverage', JSON.parse(process.argv[1]))
      async function worktreeAdmissionProbe() {
        await Promise.resolve()
        await Promise.resolve()
      }
      await worktreeAdmissionProbe()
      const { result } = await session.post('Profiler.takePreciseCoverage')
      const probe = result.flatMap(script => script.functions).find(fn => fn.functionName === 'worktreeAdmissionProbe')
      process.stdout.write(String(probe?.ranges[0]?.count))
    } finally { session.disconnect() }
  `, JSON.stringify(coverageOptions)], { encoding: 'utf8', timeout: 5_000 })
  expect(count).toBe('1')
})
