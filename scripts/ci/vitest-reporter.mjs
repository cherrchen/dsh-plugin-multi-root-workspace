import { atomicWriteJson, reporterIdentity } from '../lib/test-evidence.mjs'

/** Save comparable, identity-bound case outcomes and failure details atomically. */
export default class CaseReporter {
  onTestRunEnd(modules) {
    const identity = reporterIdentity()
    const cases = modules.flatMap(module => Array.from(module.children.allTests(), test => {
      const { state, note, errors } = test.result()
      return {
        file: module.relativeModuleId,
        name: test.fullName,
        state,
        ...(note && { note }),
        ...(state === 'failed' && {
          failure: errors.map(error => [error?.message, error?.stack].filter(Boolean).join('\n')).join('\n\n'),
        }),
      }
    }))
    // A child that never reaches this hook leaves no report. The owner's
    // bounded reader treats that absence as failure, never as a partial pass.
    atomicWriteJson(process.env.DSH_CI_VITEST_REPORT, { schemaVersion: 1, identity, complete: true, cases })
  }
}
