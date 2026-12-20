/**
 * Single owner for coverage threshold values.
 *
 * `vitest.config.ts` applies these thresholds to a direct single-process run;
 * `scripts/merge-coverage.mjs` applies the SAME object to the merged per-group
 * report. Moving the numbers here is what makes "no averaging across groups"
 * mechanically true: the gate only ever sees merged hit counts.
 *
 * The glob keys are the security-critical groups documented in
 * `docs/development/verification-gates.md`. Platform-only modules stay outside
 * them because the coverage lane runs on Linux/macOS, not Windows.
 *
 * @module scripts/lib/coverage-thresholds
 */

/** Global and grouped coverage floors (percent). */
export const COVERAGE_THRESHOLDS = Object.freeze({
  lines: 74,
  statements: 70,
  functions: 73,
  branches: 64,
  '{src/{roots,scope,fs,sandbox,dialects,providers,registry,registry-operation,registry-lease,process-fence}.ts,packages/{domain,application}/src/**/*.{ts,tsx},packages/authority/src/*.ts,packages/adapters/src/{sqlite/*,ipc/channel,ipc/crypto,ipc/native,ipc/protocol,ipc/transport,platform/acl,platform/lease,platform/protected-store,platform/shared,dsh}.ts,packages/distribution/src/{launcher,internal/boot,internal/supervisor}.ts,packages/execution/src/{native,enhanced,runtime,internal/{brand,dialects,errors,file-effects,frame,path,scope,windows-profile}}.ts}': Object.freeze({
    lines: 90,
    statements: 88,
    functions: 90,
    branches: 78,
  }),
  'src/{instructions,skills,lsp,review-context}.ts': Object.freeze({
    lines: 90,
    statements: 86,
    functions: 90,
    branches: 75,
  }),
  'src/{workspace-files,files-search,contract,command}.ts': Object.freeze({
    lines: 88,
    statements: 86,
    functions: 93,
    branches: 78,
  }),
  'src/remote/{files-service,files-contract,transfer,exec,tools,manifest,protocol,plane,records}.ts': Object.freeze({
    lines: 75,
    statements: 73,
    functions: 72,
    branches: 60,
  }),
  'src/client/**/*.{ts,tsx}': Object.freeze({
    lines: 85,
    statements: 82,
    functions: 78,
    branches: 72,
  }),
  'packages/features/src/**/*.ts': Object.freeze({
    lines: 80,
    statements: 72,
    functions: 85,
    branches: 63,
  }),
})

/** The four metric keys every threshold object may carry. */
export const COVERAGE_METRICS = Object.freeze(['lines', 'statements', 'functions', 'branches'])
