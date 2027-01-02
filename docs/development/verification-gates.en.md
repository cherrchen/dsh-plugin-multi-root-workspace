---
schema: 1
id: dev-verification-gates
type: development
status: current
lang: en
date: 2027-01-02
source_sha256: 4b3ee3b3db7a0ba0c5bf9db774de3dfc88351352e25e66ea36fa784f0a021023
---

# Verification gates: coverage, dependency graph and Agent output

[中文](./verification-gates.md) ｜ [English](./verification-gates.en.md)

## Purpose and prerequisites

This document owns executable gate conventions: coverage thresholds, dependency graph checks, Agent test output and CI Node platform lanes. The test inventory and evidence belong to the [verification baseline report](../reports/2026-12-08-verification-baseline.md); assertions belong to their contracts and files.

Prerequisites:

- Node `24.22.3` (`0.2.3` line) or the CI `26.13.1` lane; pnpm `11.25.0`.
- `pnpm install --frozen-lockfile` complete; coverage and smoke require `pnpm build`.
- Coverage runs on ubuntu-latest only under the branch baseline below; other version/platform lanes do not repeat measurement.

## Procedure

The [Windows 2025 workflow](../../.github/workflows/s65-windows.yml) triggers only on push to `feat/refactor-features-remote`. Its native job runs full tests, measured test:coverage and the [S6-5 accepted regression](../../scripts/ci/s65/regression.mjs); B/C and portable jobs run isolated QEMU Debian, real WSL2 and protected-NTFS Authority/SQLite/pipe/remote contracts with fixture endpoints. All four upload identity, exit status and redacted assertions. Missing prerequisites or skips are NOT_RUN; failed assertions FAIL. Native `coverage-files.json` and `uncovered-lines.json` keep only repo-relative paths, per-file counts and uncovered start lines. Measurement changes no gate or certification state.

```sh
pnpm test                 # four Node groups, 2 workers by default, groups rerun serially
pnpm test:coverage        # grouped Istanbul JSON → bounded merge → global gate → denominator audit → report
pnpm coverage:denominator # independently audit merged coverage, all production files and static exclusions
pnpm test:browser         # two real Chromium suites (not in Node coverage)
pnpm measure:resources -- --scenario coverage   # repeated resource measurement
pnpm imports:check        # source graph: resolution, runtime cycles, static SSH, optional peer isolation
pnpm test:agent           # Agent output: exit code, counts, duration, failure block, skip reasons, full log
pnpm test:agent -- --coverage   # same, plus coverage
pnpm test:panel-browser   # real Chromium panel layout
pnpm test:remote-tree-browser   # real Chromium remote file tree
pnpm compat:check         # 29 local / 8 SSH / 14 Auto Review match the installed tree
pnpm acceptance:check     # Stage 5F registry: denominator, coverage, expansion, applicability, trace projections
pnpm acceptance:test      # acceptance gate self-test negatives (node --test)
pnpm workspace:check     # eight private packages, frozen exports, dependency direction
pnpm workspace:build     # per-package type checks and declaration/module builds
pnpm coverage:check      # production file classes, named threshold groups and dedicated coverage reasons; exclusions audited separately
pnpm acceptance:evidence # independent run identity, evidence digests and review summary
pnpm acceptance:migration # attest Git tree history paths and bidirectional entry migration (daily regression, fixed to latest accepted stage)
pnpm acceptance:stage-exit --stage "$CANDIDATE_STAGE"  # explicit candidate exit: check due mappings and run shared-logic and runtime obligations
pnpm acceptance:matrix  # exact version/capability/Host/platform/artifact/mode/backend applicability intersection
DSH_WINDOWS_CI=1 node scripts/ci/plan.mjs   # show the CI plan including Windows
```

Boundary: `pnpm verify:all` is the single-machine behavior chain, omitting coverage thresholds, the two browser suites, `compat:check` and the per-version matrix; `pnpm test:coverage` measures coverage only; CI `gate` is full merge/release acceptance. None replaces another; release judgment needs a successful CI `gate` for the same commit.

Stage 6-R iterations use [temporary development checks](./stage-6-remediation-ci.md) to pick focused regressions, dual packages, engineering gates and environment inventory.

The [native Authority job](../../.github/workflows/authority-runtime.yml) checks original registry entries plus the [itemized check](../../scripts/ci/check-authority-runtime.mjs) of three-process revocation and takeover. After one Follower revokes, a bystander Follower requests admission again without refreshing its list. Verify first denial, risk domains across generations, commit and consumption records, receipts, high watermark and selective recovery. Old connections cannot restore admission; the original revocation request queries its receipt once after takeover.

Darwin runs four supplemental regressions in one job with an independent short directory and `DSH_NATIVE_AUTHORITY=1`. [Reopen tests](../../tests/engineering/authority-recovery/reopen.e2e.ts) cover normal Owner shutdown and forced termination. [WAL tests](../../tests/engineering/authority-recovery/wal.e2e.ts) terminate the Owner after business or identity DB commit and before receipt delivery, checking target-frame backfill and the unique receipt. Each file appears once in `runtime-results/darwin-recovery.json`; each of the four titles has exactly one `passed`. Missing, duplicate or skipped entries block the job. Results change no frozen registry or certification.

Before extending them, Linux must re-verify short socket paths, termination signals, lease release and WAL read-back on an independent ext4 volume; Windows must verify process exit status, named-pipe close ordering, SQLite path matching and WAL/SHM shared-handle reclamation in a private NTFS directory. Both must independently verify commit time and recovery; Darwin `SIGKILL` results cannot be extrapolated.

The Linux S6-4 and S6-5 regression steps each load the [volume script](../../scripts/ci/authority-volume.sh) in the Bash process executing tests. It points `DSH_AUTHORITY_FIXTURE_ROOT` at an independent ext4 volume and unmounts on step exit. Later steps cannot reuse the prior mount or environment.

The S6-5 [Windows cross-process fixture](../../tests/support/remote-binding-child.ts) keeps the installed environment's default platform list, verifying an independent Authority process reads back an empty grant after platform denial. The [offline composition test](../../tests/contracts/features-remote.spec.ts) separately verifies mounting is refused when initiator evidence is missing in a mock explicitly supporting `win32`. Mocks are not Windows real-machine evidence.

The Linux full coverage lane mounts a unique-UUID temporary ext4 volume for Authority fixtures and runs real Owner, Facade and physical-identity cases. CI mounts it at an independent `/var/tmp` point to avoid inherited ACLs; managed Native primary/additional roots use it, the additional root outside DSH temporary write permission. The child preloads only tsx/esm; other tests keep temp dirs. The Windows managed-write fixture puts both roots in one dedicated directory (not a contiguous-USN temp drive); both pass physical identity verification. It rejects the default-group-owner sidecar, verifies the positive test-process-user case, and restores. Git fixture preparation uses the same 30-second budget; reclamation/timeout assertions unchanged. Windows [process reclamation](../../scripts/lib/process-supervisor.mjs) ends directly on ESRCH; unclear probes use the process snapshot.

Coverage thresholds (owner: `scripts/lib/coverage-thresholds.mjs`; direct single-process Vitest and the merged gate read the same object):

| Scope | Lines | Statements | Functions | Branches |
| --- | ---: | ---: | ---: | ---: |
| Global | 74 | 70 | 73 | 64 |
| core-auth (roots/scope/fs/sandbox/dialects/providers/registry/operation/lease/process-fence, private domain/application/authority, execution shared modules, SQLite, IPC channel/protocol/auth/transport, platform Lease/media/ACL and shared checks) | 90 | 88 | 90 | 78 |
| context (instructions/skills/lsp/review-context) | 90 | 86 | 90 | 75 |
| workspace-files (workspace-files/files-search/contract/command) | 88 | 86 | 93 | 78 |
| remote-core (files-service/files-contract/transfer/exec/tools/manifest/protocol/plane/records) | 75 | 73 | 72 | 60 |
| client (Node-observable parts) | 85 | 82 | 78 | 72 |
| features-s65 (S6-5 `packages/features/src/**/*.ts` six private feature domains and internal protocols) | 80 | 72 | 85 | 63 |

The six S6-5 features private entries and internal protocols enter features-s65; real Node filesystem, Git metadata, OpenSSH/SFTP, Windows initiator ports and the unique composition root remain in the global denominator and are covered by adapter integration, Host runs and three-platform stage-exit evidence; the POSIX coverage lane does not mark Windows ports measured.
Execution Native, Enhanced, runtime and shared internal implementations enter core-auth, including cross-platform windows-profile. Under `packages/execution/src`, Windows-proprietary broker, deny, preflight, native bindings and path guards remain in the global denominator. The standalone entry `windows-runner.ts` is accounted separately by the [existing exclusion list](../../scripts/lib/coverage-denominator.mjs). Dedicated execution evidence for these files comes from the Windows native lane and independent no-broker job.

Thresholds are lower bounds about 1–2 points below the 2026-12-08 baseline, not targets. Platform-proprietary files (Windows personal/initiator/ACL, `registry-lease-win32`, `wsl-bridge-entry`) and standalone process entries do not enter group thresholds; conditional Windows CI, browser configs or smoke cover them, and the Linux coverage lane cannot fake them as measured.

`pnpm test:coverage` runs `unit`, `integration`, `e2e` and `runtime` each in a separate Vitest process via `scripts/run-tests.mjs`, writing Istanbul `coverage-final.json` (not raw V8). `scripts/merge-coverage.mjs` streams per-file hits, gates globally once, then renders; group thresholds apply after merge. Missing files or failed groups fail; mapping conflicts name the group and first difference. `--no-report`/`--report-only` split rendering; formal acceptance keeps HTML/JSON/summary/LCOV. `DSH_COVERAGE_MERGE=0` is debugging-only. `DSH_TEST_MAX_WORKERS` defaults to `2`, `DSH_HEAVY_CONCURRENCY` to `1`; concurrency does not change thresholds.

CI:

- The [matrix plan](../../scripts/ci/plan.mjs) chooses by PR target branch or push/manual branch. develop and `feat/refactor-*` test only DSH `0.2.2-rc.5`. main, PRs to main, other branches and unknown sources keep 29 exact versions. Both cover ubuntu-latest, ubuntu-22.04 and macos-latest; `DSH_WINDOWS_CI=1` adds Windows. Triggers are in [CI](../../.github/workflows/ci.yml).
- The [per-version lane](../../scripts/ci/run-group.mjs) [checks out from the local workspace](../../scripts/ci/version-checkout.mjs) the target commit and ancestors within each version's 42-minute budget. Windows non-coverage tests temporarily cache Node compilation per version. Source and copy start clean with identical commit and tree. The copy has an independent Git dir and detached HEAD, inheriting no config or remotes. Changes after version redirection remain real working-tree differences and cannot serve as clean-candidate certification.
- Refactor branches use rc.5 for coverage, browser, Authority and Node 26; others use the development pin. Build tools, lockfile, license manifest and the unique candidate dual package are still verified against the development pin. Runtime installs the exact version in a temporary checkout and rechecks resolution, without changing the support table. Each refactor image must run the production composition integration suite; installed behavior smoke must confirm the Worktrees row joins shared composition.
- `releases` installs Playwright Chromium then runs `pnpm test:panel-browser` and `pnpm test:remote-tree-browser` in order; both are real browser evidence and excluded from Node coverage.
- `releases` also runs `pnpm resources:check`, static `pnpm resources:gate -- --static`, and on PRs an independent resource ratchet comparison against PR Base. That proves static resource governance only; dynamic resource evidence joins via the Development Pin lane after maintainers accept the budget and cannot be replaced by green CI.
- `node26` runs the branch baseline's `compat:check`, `imports:check`, `typecheck`, `build`, `test` and `smoke` on `ubuntu-latest` / Node `26.13.1`; `pnpm test` uses the same grouped runner, not the 29-version matrix. Node 26 provides type stripping only; child fixture parameter properties use the dev-only `tsx` loader (see `tests/support/node-ts.ts`); the lane sets `NODE_OPTIONS=--no-experimental-webstorage` so Node 26 WebStorage does not shadow jsdom `window.localStorage`. `tests/helper-entry-integrity.spec.ts` runs on both Node lanes: the fixture keeps pnpm links and copies real dsh-ssh; Node 26 is not skipped.
- `kernel:probe`, three smoke suites, `pack:check` and `smoke:packed` are mandatory per-OS gates; Windows runs them natively through pwsh, never substituting POSIX results.
- Final `gate` recomputes the branch plan and checks per-version reports plus `releases`, `verify`, `node26`, `platform`, `authority` and `s66`. Green refactor regression does not claim full-version support; release still needs the same-commit main full gate.

## Checks and expected results

Joint activation uses two independent installs: context-joint-mode verifies cross-feature directories and revocation; context-activity-mode verifies Review replay, late results and authorization generations across sessions (21 and 7 changes, separate runs). Linux caps each at 60 seconds; macOS/Windows cap each phase at 60 seconds. Directory phases: review, directory, request, revocation clearance; activity phases: review, tool dispatch, re-authorization, same-number conflict, replay clearance. The parent checks the same Host's completion markers in order; missing markers fail. Outer limits are 240 and 300 seconds; deadlines and CI budgets unchanged. Windows dual-package smoke deploys CLI/config in runner temp to avoid short-path alias module identity. Without independent managed CLI observation, certification stays blocked.

- `pnpm test:coverage` merges after all four groups pass and prints global and group summaries. Below any threshold, failed group or missing raw file exits 1, naming the specific glob.
- After the merge gate passes, run `coverage:denominator`. From `analyzeCoverageMap()`'s production list, split `required` and `excluded` by the development pin's static exclusion rules; their sum must equal `total`. Every required file must appear in the merged Istanbul report; zero hits still count. Static exclusions (standalone entries, upstream copies, inactive Auto Review generations) must be real production files and do not count even if present. Missing required files, records outside the list, stale exclusions or non-empty exemptions fail. `vitest.config.ts` and the audit share [coverage denominator rules](../../scripts/lib/coverage-denominator.mjs).
- `pnpm imports:check` outputs source files, reachable modules and known runtime cycles; new runtime cycles, unresolved relative imports, Host barrel static optional peers (including subpaths), runner non-Node builtin static imports (`isBuiltin`, both bare and `node:`) or browser Node builtin static imports exit 1.
- `pnpm test:agent` matches Vitest exit code; success prints only exit code, files/tests, duration, skip reasons and log path; failure adds the `Failed Tests` block (up to 160 lines), full output in `.test-logs/`.
- `pnpm test:panel-browser` and `pnpm test:remote-tree-browser` exit 0; the former covers panel dialog layout and scrolling, the latter remote root menus, tree drawing, expansion RPC and withheld-row disabled state.
- `compat:check` prints 29/8/14 and pin; mismatch exits 1.
- `acceptance:check` verifies the frozen denominator under `scripts/acceptance/`, 228 obligation owner coverages, 64 RETAIN INV / 15 domain AC / 6 engineering INV expansions, capability and contract references, single-value applicability, target/case Host, platform, version, artifact matching and mode intersection, target coverage and freshness of both trace projections; failure exits 1 naming the ID. `--shard <5F-X>` checks one package. `--write-trace` and `--render-trace` accept only fully validated inputs. Design entries stay `pending`. Stage 6 run records and migration tracking are in the [acceptance model](../plans/active/2026-12-14-stage-5f-acceptance-model.md#4-证据合同).
- `pnpm acceptance:migration` is daily regression: it checks only the latest accepted stage (S6-6), prints `mode=daily-regression`, `current=S6-6` and `candidate-stage-exit=NOT_RUN`, rejects `--stage`, and never declares the current stage complete. Candidate exit must explicitly run `pnpm acceptance:stage-exit --stage <S6-x>` (target equals `stage-6.json`'s `current`); after migration/stage exit it executes `dueAssertions` (`shared-logic` only) and `runtimeObligations` (real SQLite/process/IPC/platform tests), checking new entries' test names are covered. It is read-only, emits no `SUPPORTED`/certification; shared-logic cannot become runtime evidence. Evidence registration declares `verificationClass`; accepted/covered/composite counts exclude `shared-logic`, listed separately. See [engineering foundation reference](../reference/stage-6-engineering-foundation.md).
- S6-4 lifecycle regression filters Vitest cases by registered `runtimeObligations` titles within the same 120-second budget. Each registered file/title combo must have exactly one passing result; missing, duplicate or skipped results fail. The full suite runs separately.
- Local `verify:all` runs `acceptance:check`, `acceptance:test`, `acceptance:evidence`, `acceptance:migration`, `acceptance:matrix`, `coverage:check`, `workspace:check` and `workspace:build` in order. `acceptance:test` copies the registry and injects one defect to verify rejection: deleted obligation/case, tampered denominator, dangling reference, missing path, cross-axis inference, missing evidence category, deny without effect, non-pending target_status or stale projection. Stage 6 records, historical trees and exact matrix rules are in [engineering foundation reference](../reference/stage-6-engineering-foundation.md); static checks are not runtime certification.
- `pack:check` rechecks static SSH/optional peer isolation and chunk integrity on packed products; `check:production-isolation` further verifies real packed members, reachable graph, hidden hooks/conditional exports, environment allowlist, dynamic targets and production/test graph isolation across three metafiles; `smoke:packed:dual:behavior` and `verify:packed:lifecycle` run the behavior battery and real install/upgrade/rollback/uninstall/reinstall/failure-recovery/residue verification on both real tgz files.
- `certification:certify` runs real packed install/runtime/Host probes on exact targets in a clean worktree and seals per-case records; dirty trees and commit/tree/artifact/tarball SHA-256/byte/runtime mismatches fail. Scope is fixed by `scripts/acceptance/certification-profiles.json`: `full` is frozen 19 targets/559 slots (main and audits), `dsh-0.2.2-rc.5` is refactor 11 targets/215 slots; `--profile` or `DSH_CERT_MATRIX_PROFILE` selects, CI sets the latter on refactor branches, and frozen input digest or count mismatch fails closed. `certification:run --lane artifact|status|lanes` runs artifact checks, status or frozen 19 lanes in `scripts/certification/lanes.json` (by profile); missing prerequisites output `BLOCKED`/`NOT_RUN`/`UNVERIFIED`, never PASS. `certification:check` verifies target and slot coverage; `--require-certified` succeeds only when all profile targets are certified.
- `capabilities:generate` / `capabilities:check` derive contexts/evidence only from sealed PASS records bound to current commit/tree and current dual-artifact manifest, run schema/completeness/evidence/condition/consistency/regression six gates and keep four verdicts; without evidence, `capabilities:generate --allow-not-run` generates 0 SUPPORTED / UNVERIFIED honestly and `capabilities:check` is expected to fail. TUI `SOURCE_MAPPING_UNVERIFIED` contexts never produce `SUPPORTED`/`CONDITIONAL`; only after CI verifies the exact tarball's npm provenance via `scripts/ci/verify-tui-provenance.mjs` may TUI records be `verified`.
- The TUI certification driver decodes UTF-8 continuously through the PTY session, retains incomplete bytes across frames and flushes once on exit. Regression covers byte-by-byte prompts and multilingual text, session isolation and exit events.
- `certification:gate` (`scripts/check-formal-certification.mjs`) is read-only: clean commit/tree, current dual manifest, all profile targets certified, six gates green, evidence links traceable; dirty trees, missing manifests, partial certification, forged sources or unproved `UNSUPPORTED` fail. `scripts/ci/verify-s66-evidence.mjs` verifies three platforms at the same commit, required artifact and consistent lane/coverage/capability/formal reports; partial targets need sealed references; forged `certification=true`, cross-commit/missing/stale or `SUPPORTED` under failing gates fail; `--aggregate` recomputes coverage, six gates and formal; refactored profile passes `--require-certified`; incomplete certification fails. Manual dispatch runs `run-native-certification.mjs` in rc.5 `s66`, merging shards; smoke/artifact gates reject inconsistent manifests. `assertCliProbe` verifies commit, dual packages, runtime and runner; only verified-input, prerequisite-success, uncancelled missing-observation rejection continues lanes, native matrix (prepare must succeed) and reports; identity/install/cancel errors stop execution and keep archives; probe, shard and gate failures stay explicit; gate diagnoses missing shards, keeps originals; complete failure report may upload.

## Failure handling

- Acceptance registry failure: fix the registry or projection at the error; never delete cases, merge IDs, loosen `model.json` or skip `--shard`. Denominator and evidence contracts change only by maintainer-authorized ALIGN changes.
- Candidate stage exit failure: do not bypass with daily `acceptance:migration`, an accepted stage, a future stage or omitting `--stage`; complete due mappings, new entries and tests and make `dueAssertions` and `runtimeObligations` actually execute and pass. Do not list shared logic, in-memory ports or mocked platform results as runtime obligations, and do not fake strict paths unavailable on the restricted host; keep them `NOT_RUN`, listed separately in the stage report.
- Coverage drop: add tests or confirm a platform-proprietary path first; never lower thresholds, exclude files or expand mocks for the number. If exclusion is truly needed, record reason and alternative evidence in this document, `scripts/lib/coverage-thresholds.mjs` and `vitest.config.ts`.
- Group set change: `scripts/lib/test-groups.mjs` must keep a complete, mutually exclusive partition of default includes; new `.integration.spec.ts` or `.live.e2e.ts` suffixes are auto-absorbed.
- New runtime cycle: regression by default; a truly necessary cycle must update `KNOWN_RUNTIME_CYCLES` in `scripts/check-import-graph.mjs` and be recorded in [implementation dependencies](../reference/implementation-dependencies.md); never pass silently.
- Optional peer entering the static graph: minimal-composition loadability regression; switch to dynamic `import()` or move code to an independent build surface.
- Node 26 lane failure: first determine upstream `engines`/API change or plugin code; never loosen `engines` or skip tests.
- Interrupted tests' `.dsh-smoke` dirs may be safely deleted; `.test-logs/` is ignored and may be kept as failure evidence.

## Related documents

- [Verification baseline report](../reports/2026-12-08-verification-baseline.md): test inventory, coverage baseline, platform gaps and residual risks.
- [Implementation dependencies](../reference/implementation-dependencies.md): module graph, known runtime cycles and forbidden imports.
- [Compatibility matrix](../reference/compatibility-matrix.md): 29/8/14 and CI lanes.
- [Historical archive index](../reference/historical-archive.md): fixed-commit entry for old development workflows; old coverage thresholds no longer apply.
