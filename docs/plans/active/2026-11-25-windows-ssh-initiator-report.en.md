# Windows SSH Initiator — Phase Delivery Report (English companion)

中文：[2026-11-25-windows-ssh-initiator-report.md](./2026-11-25-windows-ssh-initiator-report.md)（canonical — the Chinese report owns the full history; this companion records the major continuation evidence in natural English）

Canonical semantics live in [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md); milestones in the [plan](./2026-11-25-windows-ssh-initiator.md).

## W2 continuation — product initiator resolution and Host wiring (baseline `5b12f72`)

Environment: Windows 11 x64 native (Git Bash, isolated pnpm shim), Node `v24.22.3`, pnpm `11.25.0`. POSIX comparison ran inside an isolated WSL Ubuntu scratch (`/var/tmp/mrw-wsl/src-w2`, Linux Node `v24.22.3`, pnpm `11.25.0`, frozen deps reused through a `node_modules` symlink). Tests were written before the implementation: the new specs failed first by design (missing resolver, `initiator`/`matchesInitiator`/`remoteInitiator` undefined), then went green. The WSL probe is a test double except where noted.

| Item | Result |
| --- | --- |
| Win32 targeted suite (incl. native probe case) | PASS: `DSH_TEST_WSL_INITIATOR_PATHS='{"Ubuntu":{"node":"<absolute Linux node>","ssh":"<absolute Linux ssh>"},"Debian":{"node":"<absolute Linux node>","ssh":"<absolute Linux ssh>"}}' pnpm exec vitest run tests/windows-ssh-initiator-selection.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/windows-ssh-initiator.spec.ts tests/windows-ssh-personal-config.spec.ts tests/remote-manifest.spec.ts tests/remote-registry.spec.ts tests/remote-protocol.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/command.spec.ts` — 12 files, 217 passed, 104 skipped, 0 failed, exit 0 |
| Native WSL dual-distro preflight | PASS: `resolves both explicitly configured WSL distributions with the native probe` actually ran (not a double): env-injected absolute `node`/`ssh` for `{Ubuntu,Debian}` drives the real `probeWslRuntime` (`wsl --list --quiet` + one `--exec`); each distro produced a frozen `wsl`{distribution,user} identity with `platform-deferred`/`windows-initiator-runtime-unavailable` and no remote-2 client/server. Standalone verbose rerun `DSH_TEST_WSL_INITIATOR_PATHS='<same JSON>' pnpm exec vitest run tests/windows-ssh-initiator-host.spec.ts --reporter=verbose` — 8/8, native case 5.2s, exit 0 |
| Host wiring (real NTFS + real v1 named pipe, double probe) | PASS: two `mountRegistryStack` Contexts share store + personalPath — owner `authority.kind='active'`, follower `'follower'`, same epoch; B→Ubuntu→Debian→unset→B converges per generation on the same digest; an unobserved same-value CAS ABA yields a new frozen reference with an unchanged digest; a `configureRemote` invalidates an in-flight probe (no resurrection); a runtime bound via `bindSshInitiatorRebind` retires exactly once on the first read of a new generation and never rebinds; `icacls` ACL widening → `manifest-untrusted`, malformed sidecar → `invalid-manifest`, malformed personal config → `invalid-manifest` + fixed reason `the protected personal SSH config could not be projected`; after owner death the follower takes over (active + new epoch + re-resolves); `remoteList` applies a pending selection before refusing `remote-unavailable`; `handlePersonalEndpoint` refuses `remote-personal-unavailable` on win32 |
| Resolver units (injected load/probe) | PASS: `tests/windows-ssh-initiator-selection.spec.ts` — non-string/blank path refuses `manifest-untrusted` without touching the store; malformed trusted runtime row/override refuses `wsl-runtime-invalid` before any probe; exact override paths reach the probe verbatim with no prototype fallback; all probe errors map to fixed codes; the post-probe re-read catches revision/selection drift and same-value CAS ABA |
| In-flight `remote_bash` termination | PASS: `tests/remote-exec.spec.ts` two new cases — while a re-admission is blocked inside `withRemoteOperation`, a notified initiator reference change terminates immediately (`terminateOnce('revoked')`, exactly one `handle.terminate`, `status:'unknown',termination:'revoked'` without ACK); an equal-spelling new reference during A makes admission B refuse `admission-changed` with zero spawns |
| WSL Ubuntu scratch POSIX comparison | PASS: `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-personal-ops.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts` — 7 files, 272 passed, 4 skipped, 0 failed, exit 0 (first run had 1 failure `remote-personal-ops` R6 `credential secret is missing`; passed both isolated and in a rerun of the same batch — recorded as a non-reproducing flake, not attributed to code) |
| lint / typecheck / docs:check / `git diff --check` | PASS, each exit 0 |

Review fixes merged and re-verified: non-string `path` and malformed `wslRuntimePaths` rows fail closed (no subprocess); Windows personal-config projection failures carry a fixed reason; the POSIX factory stays strictly identity-free (a defined `initiator` skips construction entirely — `bindSshInitiatorRebind` still retires a runtime if an identity appears late); the exec termination check runs before the `checking` latch; the host spec gained authority/epoch assertions, the follower ABA case, and the configure-token case; `command.spec.ts` win32 expectation updated to `remote-personal-unavailable`.

Refusal/effective matrix (canonical in [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md); translated here for this companion):

| Input or observation | Result |
| --- | --- |
| Sidecar missing inside a trusted parent, or explicit `null` | `unset`: no identity, no manifest/digest; Host status `windows-initiator-unset` |
| Malformed sidecar schema | `invalid-manifest`, nothing published |
| Widened sidecar ACL or missing protected parent | `manifest-untrusted`: refused, parent is never created |
| Read race or change during read | `personal-config-conflict`; other read failures `manifest-unreadable` |
| WSL enumeration failed or launcher unavailable | `wsl-probe-unavailable`: read-only exact list only |
| Selected distribution not in the exact list | `wsl-distribution-unavailable`: `--exec` never runs |
| Probe subprocess failed on the selected distribution | `wsl-runtime-probe-failed` |
| Probe returned invalid facts | `wsl-runtime-invalid` |
| Kernel/Node unsupported | `wsl-runtime-incompatible` |
| Post-probe sidecar re-read drifted (incl. same-value CAS ABA) | `personal-config-conflict`: superseded probe is never published |
| Personal-config projection fails under an effective identity | Cleared — no identity/digest: ManifestError code + fixed reason `the protected personal SSH config could not be projected` |
| Verified `windows-openssh` selection | Frozen identity + manifest/digest published; `platform-deferred`/`windows-initiator-runtime-wired` |
| Verified WSL selection without a pin | No manifest/digest; `platform-deferred`/`windows-initiator-runtime-unavailable` |
| Pinned WSL selection whose ACK/re-reads agree | Manifest/digest and wired runtime published; `platform-deferred`/`windows-initiator-runtime-wired` |

## W3-B continuation — backend and transfer review closure (baseline `4d64f2b`)

This section records the final reviewed implementation and evidence; it is not release evidence. Implemented: the `windows-openssh-runtime` backend factory and personal management operations share one Windows argv/artifact source; control/relay/SFTP fault ownership was tightened; Host-gate-anchored `loadHostSshProtocol`/`requireHostSshArtifact` are the only artifact sources; Windows known_hosts mapping fails closed, with fixed default sequences matched only as complete slash/case-equivalent fields; strict `ssh-keygen -F` classification accepts only a clean exit-1 miss, and `SftpClient.fromChild` uses fixed transport diagnostics; `installHelper` loads the Host protocol after verification and records protocol 3 only on success; `runRemoteCopy` now binds admission and transfer I/O to the initiator reference captured at entry, so reference drift (including same-value ABA) interrupts blocked admission/I/O, re-checks immediately before publication, preserves `unknown` for a started hardlink whose ACK is lost, and never replays.

RED evidence: after adding four initiator-reference revocation cases, the focused run failed as designed with 3 failures and 1 pass; after implementation the same focused command passed 4/4 (57 filtered skips), exit 0. A shutdown regression caused by overly broad lifetime checks was fixed by scoping them to the Windows backend; the focused control/runtime/shutdown rerun passed 3 files / 20 tests. The earlier backend batch reached 6 files / 67 passed / 2 skipped. The required 14-file battery was rerun in this slice: 12 files passed, 2 were platform-skipped, 231 tests passed, 202 skipped, 0 failed, exit 0.


The first independent slice landed as local commit `b1c9737`. In its exact staged snapshot the three files (one ADR-0052 paragraph, `transfer.ts`, and `remote-copy.spec.ts`) matched the index blobs byte-for-byte; `git diff --cached --check`, `pnpm lint`, `pnpm typecheck`, and `pnpm docs:check` all exited 0, and `pnpm exec vitest run tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/remote-manifest.spec.ts` passed 2 files with 1 platform-skipped file, 65 passed, 84 skipped, 0 failed, exit 0.
The existing user-mode Ubuntu sshd fixture was restored and left running. This slice did not restart WSL, rebuild the fixture, contact the VPS, or read fixture private keys. The actual run supplied the placeholder fields from the earlier fixture setup (the hostKey is a public fingerprint, not key material, and node was the recorded exact Ubuntu Node release path); the command shape was:

```bash
DSH_TEST_WINDOWS_OPENSSH_FIXTURE='{"config":"<native-fixture-config>","alias":"fixture","node":"<canonical-node>","workspace":"<canonical-workspace>","account":"<fixture-account>","hostname":"127.0.0.1","port":32223,"hostKey":"<fixture-host-key-fingerprint>"}' pnpm exec vitest run tests/windows-openssh-runtime.live.e2e.ts --reporter=verbose
```

Result: 1 file, 8 tests passed, 0 failed, exit 0 (the final complete run took 51.02s and already included the relay SHA-256 assertion). The run proved production-shaped `testConnection`/`installHelper` through the explicit canonical Node (an absent PATH-discovered Node is tolerated), exact Host artifact/tree digests, real backend open/hello identity, heartbeat during an 11 second window, SFTP binary write/read/delete, and a successful close-ACK disposal before a deliberately killed later control generation went stale and an explicit reopen received a fresh generation. Three authenticated TLS relay streams carried 65,537 deterministic bytes with exact length, bytes, and SHA-256, plus the expected stderr and remote exit 0; orderly EOF did not invalidate the generation, post-establishment caller abort did not invalidate it, and a real relay kill did. The exact remote Helper PID was re-verified through `/proc` cmdline before SIGTERM and its exit invalidated control. An injected parent-side stdout cut while the local ssh child stayed alive invalidated control; this is documented as fixture fault injection, not a genuine remote OS failure. A wrong recorded Helper digest refused production-shaped deployment with `helper-hash-mismatch` before any control child spawn. `remote_bash`, upload, and download are independent cases. Each uses the real `mountRegistryStack`, remote domain, admission, endpoint verifier, sandbox, SFTP, and official Helper wire while only the test composition freezes Windows refresh re-entry; each first proves the unchanged production posture (`platform-deferred`, no remote-2 client/server, product personal endpoint refusal). `remote_bash` returned `scope-exited` with `scope: confirmed` and exit 0. Managed Win32 upload and download compared bytes and SHA-256 in both directions, and repeated writes to existing targets failed as `target-exists` without replacement.

Scope remains limited: this is real backend/tool-chain evidence against the isolated Ubuntu-WSL fixture, not product admission approval, Windows remote-2, Electron, ARM64, independent Linux/macOS, macOS-target, or installed CLI/profile acceptance. Before that final complete run, the focused relay rerun after strengthening the SHA-256 assertion also passed 1 test with 7 skips, exit 0. Final canonical gates: `pnpm lint`, `pnpm typecheck`, `pnpm docs:check`, and `git diff --check` each exited 0; docs reported 0 errors/0 warnings, and diff check printed only the existing CRLF notices.

Final narrow review fixes (without restarting the fixture or rerunning the whole live battery): known_hosts mapping now also refuses root-relative paths, forward/backslash UNC, ADS spellings, control characters, and unexpanded `%`/`${` remnants; a Windows non-default field treats only the complete spelling `none` as no file and no longer silently discards POSIX `/dev/null`. Strict B verification now refuses a sole `@cert-authority` marker with fixed `host-identity-unverifiable` before `ssh-keygen -lf`, because a direct server host key is deliberate. Control `dispose()` starts the single close operation and reports generation loss on first entry, and `windowsVerificationExec` uses one concrete input union instead of overloaded double casts. RED evidence: after the exact-message assertions were added and before implementation, `tests/windows-openssh-runtime.spec.ts` failed 7 tests and passed 6. After implementation the required command `pnpm exec vitest run tests/windows-openssh-runtime.spec.ts tests/windows-openssh-control.spec.ts tests/ssh-environment.spec.ts` passed 3 files / 40 tests with 1 skip and 0 failures, exit 0. The focused live run used the same explicit fixture env and ran only `installs exactly`: 1 passed, 7 skipped, 0 failed, exit 0 (31.00s), covering install/open/hello/heartbeat/SFTP/close ACK and explicit reopen.

The POSIX comparison ran in a new Linux source-only scratch without overwriting the old W2 scratch; the dependency tree was reused through symlinks. Linux Node was `v24.22.3` and pnpm was `11.25.0`. Because the reused dependency tree triggered pnpm pre-run verification, this run explicitly set `pnpm_config_verify_deps_before_run=false` and then ran the required command `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts`: 7 files, 206 passed, 4 skipped, 0 failed, exit 0 (11.45s), with only the existing export-condition warning and one PTY notice.


Final pre-commit verification (after `b1c9737`, before the second slice): the new exact-release-drift synthetic case keeps the same `gate.locations` but changes the release to another supported version (`0.2.2-rc.5` for the current pin; `0.2.3-alpha.2` if the pin is rc.5), refusing before any network/deploy ssh command. The two Windows-semantic describe blocks run only on win32; in the Ubuntu POSIX scratch the argv/env cases still run and the Windows-semantic groups skip without faking Windows path semantics. POSIX scratch command `DSH_TEST_FIXTURE_PARENT=/var/tmp pnpm exec vitest run tests/windows-openssh-runtime.spec.ts tests/remote-copy.spec.ts --reporter=verbose`: 2 files passed, 60 passed, 15 skipped, 0 failed, exit 0 (within the runtime spec, 2 argv/env tests passed and 12 Windows-semantic tests skipped).

Final required 14-file Windows directed suite command:

```bash
pnpm exec vitest run tests/windows-ssh-initiator.spec.ts tests/windows-openssh-control.spec.ts tests/windows-openssh-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts tests/remote-copy.spec.ts tests/remote-exec.spec.ts tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-ops.spec.ts tests/remote-registry.spec.ts tests/remote-protocol.spec.ts tests/command.spec.ts
```

Result: 12 files passed, 2 files were platform-skipped, 239 passed, 202 skipped, 0 failed, exit 0 (7.20s; only the existing export-condition warning).

The final complete live fixture run used the actual fields represented by the placeholders above and did not restart or rebuild the fixture. Authentic reporter summary (the stdout-cut case is fixture-injected parent-side stdio fault injection, not a remote OS failure):

```text
✓ installs exactly, opens a real Helper, heartbeats, uses SFTP, and reopens only as a new generation after control loss 29133ms
✓ carries binary stdin/stdout/stderr through three authenticated TLS relay streams and reports relay loss 2153ms
✓ invalidates the control generation when the exact remote Helper process exits 2077ms
✓ invalidates the control generation for an injected stdout cut while the local ssh child remains alive 1158ms
✓ refuses production deployment before spawn when the recorded Helper digest differs 748ms
✓ runs remote bash evidence through real registry admission without changing production gates 3424ms
✓ runs remote upload evidence through real registry admission without changing production gates 3607ms
✓ runs remote download evidence through real registry admission without changing production gates 3461ms
Test Files  1 passed (1)
Tests  8 passed (8)
Duration  51.02s
```

## W3-C slice 1 verification (deployment substrate only)

RED-first evidence: before implementation, the updated `tests/windows-ssh-initiator.spec.ts` run had 21 passed / 9 failed out of 30, exit 1; the new `tests/wsl-deployment.spec.ts` suite failed to load because `wsl-deployment.ts` did not yet exist (1 failed file, 0 tests, exit 1). After implementation the two focused files passed together: 2 files, 39 passed / 0 failed, exit 0.

Artifact evidence: `runtime/wsl-bridge/package-lock.json` is npm lockfileVersion 3 with 72 resolved packages (73 entries including the root), all carrying integrity and registry URLs; `@deepseek-ai/dsh` is absent. `dsh-subprocess-local` and `node-pty@1.2.0-beta.15` enter only through npm's peer closure, and the ignore-scripts Debian generation successfully loaded `node-pty` (`spawn` was a function) through the shipped Linux prebuild. A fake-entry install (`export {}`, not a live Bridge) exited 0 and returned the strict receipt id `57c41f5288f51cac68c232c4db29f823`, treeSha256 `7d72f75d2ea8aa5ec80d07b5451b558baebc5181fc9a60c832d40525092b1d3e`; launch with that pin exited 0 with empty stdout/stderr. This also confirms the actual Windows `wsl.exe` argv path preserves the trusted `node -e` bootstrap bytes. It is not Bridge protocol, ACK, capability, migration, or production admission evidence.

Recorded deviation: npm 11.19.1 refuses literal `--userconfig=/dev/null --globalconfig=/dev/null` as a duplicate config path. The bootstrap therefore keeps userconfig at `/dev/null` and uses an empty owner file inside the fresh generation as globalconfig. The isolation goal is the same, but the spelling is not the originally planned literal command. The tree digest is a Host-held corruption/drift check only; it is not broker attestation and does not claim protection against a same-Linux-UID modification between verification and import.

## W3-C slice 2 verification (synthetic stdio Bridge and control-plane ACK, not live acceptance)

This batch implements the dedicated stdio Bridge wire protocol, the Linux POSIX-manager RPC server, the Windows `SshInitiatorRuntime`, the Linux entry, and control-plane pin/ACK wiring. The Bridge uses the official `SshRpcPeer` only as a length-prefixed JSON codec; it is not a broker or listener. `lib/wsl-bridge.js` is a single file with no relative imports. Only the exact `@deepseek-ai/dsh-ssh/protocol` specifier is inlined; upstream provider packages remain external and resolve from the locked Linux tree. Synthetic server/manager tests cover helper open/health/confinement-ticket/spawn, process started/done/output/terminate/wait/dispose, shared versus owned transfer-SFTP tokens, exact binary SFTP data, lost hardlink-ACK classification, process bounds, ticket TTL/bounds, and 150KB-scale Unicode output with upstream `nextOffset`/`lossy` coordinates.

Control-plane behavior: a no-pin WSL projection publishes no manifest/digest. With a pin, the old slot is revoked first; only after a successful ACK plus a still-current configure token and unchanged re-reads of the protected sidecar revision/choice and personal file identity/digest does the plane publish `windows-initiator-runtime-wired` with the fixed reason `the WSL Bridge runtime is wired; Windows SSH admission remains deferred`. Synthetic Host tests cover owner/follower digest agreement, stable refresh reuse, slot-loss clearing of manifest/digest/identity/runtime, delayed-ACK sidecar-revision and configure-disable races that close without creating remote-2 or personal management capability. The tools layer now has a same-initiator-reference WSL runtime selection branch, but the existing `ready` gate still prevents Windows mounting; the Windows OpenSSH path is unchanged.

The final focused command `node node_modules/vitest/vitest.mjs run tests/wsl-bridge-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts` passed 4 files after the final plane stale-publish review fix: 48 passed, 2 skipped, 0 failed, exit 0. The slice-1 pair also passed 39 tests with 0 failures. The `tsdown` build exited 0; `lib/wsl-bridge.js` had zero relative imports, and emitted host JS had zero runtime external imports of optional `@deepseek-ai/dsh-ssh`. `pack:check` exited 0 through a temporary corepack shim because this shell has no direct `pnpm` command, printing `[pack:check] the packed artifact is complete` (with the pre-existing YAML `!!js` tag warnings). These are synthetic/build results rather than live evidence; the explicit fixture live evidence is recorded in the next section, while distribution migration/reconnect matrices and production admission/remote-2/Settings/Electron/capability acceptance remain closed.

## W3-C live fixture verification (explicit dual-distribution PASS, limited)

The host used Windows Node `v24.22.3` x64. Ubuntu and Debian used independent Linux Bridge trees with the same tree digest `bfa2b5bcbf3eba0fae2dc2bf308360f2a2e628bdaf739715f73b32ad85e74362`; receipt ids were Ubuntu `dae0c923c116cce1b6c95a54451f89b8` and Debian `eb14105f8db14e096bbd34ee093cd53e`. Both installs exited 0. Empty-manifest ACK smoke also exited 0, with manifest digest `7c8ba7d8bccfd0de96172bd773dbad54deaf96b43f6227ced3dbcb836032f420` for Ubuntu and `4512bf90ddb29b39e69fe55bc9ff654471d50e485522895b12e26cfb3bc2f2ae` for Debian. The recorded command shapes are:

```bash
node scripts/initialize-wsl-bridge.mjs Ubuntu <canonical-linux-node> /usr/bin/ssh <canonical-linux-npm-cli-js>
node scripts/initialize-wsl-bridge.mjs Debian <canonical-linux-node> /usr/bin/ssh <canonical-linux-npm-cli-js>
DSH_TEST_WSL_BRIDGE_FIXTURE=$(node tests/support/wsl-bridge-live-setup.mjs '<receipts-json-file>' '<windows-openssh-fixture-config>')
export DSH_TEST_WSL_BRIDGE_FIXTURE
pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose
```

Setup printed one JSON object and exited 0. The first transitional setup only appended two test public keys to the original fixture authorized_keys; the final form does not edit the original 32223 sshd/config/service. It creates a private 0700 directory whose authorized_keys contains only the two newly generated test keys. The final Bridge fixture is a loopback-only user sshd on port 32225: public-key only, `AllowStreamLocalForwarding local`, and suite-only `AllowTcpForwarding local` because this Ubuntu OpenSSH build also applies the local-forwarding permission to Unix-socket connect requests (recorded in a source comment). There is no remote/reverse forwarding and the Bridge itself has no TCP listener; agent/X11/tunnel forwarding stay disabled. The Windows-config Helper install path still uses port 32223. The obsolete 32224 intermediate shape still produced 5 passed / 2 failed in 48.28s, exit 1, with `Received request to connect to path /tmp/dsh-ssh-…/stdout, but the request was denied.`; that failure is classified as insufficient fixture forwarding semantics, not a reason to relax production authentication or forwarding.

The final complete live command exited 0: 1 file, 7 tests passed, 42.24s. Timings: Ubuntu direct+tools 9256ms, Debian direct+tools 14115ms, hostname mismatch 845ms; Host stdout-cut Ubuntu 2064ms and Debian 2148ms; exact `/proc`-argv-verified guest SIGKILL Ubuntu 2060ms and Debian 1684ms. The production plane live configuration used deterministic fixture wrapper `ssh` native paths. The same alias `fixture` resolves to `127.0.0.1` for Ubuntu and `localhost` for Debian; setup validated both with `ssh -G` and `ssh fixture true`. A wrong expected hostname is refused as `host-identity-unverifiable` before Helper/SFTP spawn. This PASS covers real ACK/plane/runtime behavior, official POSIX Helper collected stdout, exact binary SFTP, registry/admission/copy/bash inside the documented test composition, stdout-cut loss, and exact guest SIGKILL loss. It is not full raw stdin streaming, product admission/capability, Settings/Electron, independent Linux host, or distribution-migration matrix evidence. Both localhost endpoints reach the shared Ubuntu fixture/WSL VM and do not replace an independent Linux matrix.

At the slice-2 boundary, remote cleanup after channel or Bridge death remained unproven. A Bridge `close` ACK confirmed only that the local Linux runtime finished its shutdown sequence; it did not confirm remote Helper cleanup. Without remote confirmation, cleanup remained unknown. At that time, remote SSH/SFTP hardlink ACK uncertainty remained synthetic; owner/follower ACK re-read, late ACK, and sidecar ABA remained synthetic Host evidence; and no WSL global shutdown, distribution terminate+restart, cleanup deletion, push, or commit had been performed. The fixture daemon and generated data were left in place. The later closure evidence is recorded in the W3-C closure section rather than by rewriting this historical result. The POSIX Ubuntu source-only scratch ran exactly `tests/remote-manifest.spec.ts tests/remote-personal.spec.ts tests/remote-personal-stat-cache.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts` with `DSH_TEST_FIXTURE_PARENT=/var/tmp node ./node_modules/vitest/vitest.mjs run ... --reporter=dot`: 7 files, 206 passed, 4 skipped, exit 0. There is still no independent POSIX matrix. Matrix effect: L5b remains BLOCKED for independent Host/Electron and production admission despite the limited fixture PASS; L5d is PASS only for the explicit dual selected-alias fixture. The deployment CLI re-exports `WslRuntimeError` and preserves fixed probe/deployment codes; after the final Host runtime stalled-output fix, `tests/wsl-bridge-runtime.spec.ts` passed 13 tests with exit 0.

After the final Host change, the runs reused the saved fixture JSON without redeploying the guests. The targeted `pnpm exec vitest run` covered 16 files (14 passed, 2 skipped): 273 passed, 202 skipped, 0 failed, exit 0. The rerun of `pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose` passed all 7 tests in 1 file, 56.31s, exit 0. `pnpm lint`, `pnpm typecheck`, `pnpm docs:check`, and `git diff --check` all exited 0.

## W3-C closure verification (baseline 4306e46)

This section is the canonical evidence record for the W3-C closure slice; durable policy belongs to [ADR-0052](../../decisions/ADR-0052-windows-ssh-initiator.md). The W3-C live results are copied from the frozen safe transcript `$TEMP/wsl-w3c-evidence/live-full-final.txt`, which preserves the safe evidence lines and final counters but is not byte-complete raw stdout; the final gate counters come from the corresponding gate transcripts in the same evidence directory. No test was rerun for this document. The fixture sshd services on 32223 and 32225 were left running. `$TEMP`, receipt/config placeholders, and support wrappers are explicit test composition only; they do not expose personal credentials, raw argv, or private host paths.

The final live command and gate commands were:

```bash
unset MSYS_NO_PATHCONV
export PATH="$TEMP/dsh-pnpm-shim.vtqW8x:$PATH"
DSH_TEST_WSL_BRIDGE_FIXTURE="$(cat "$TEMP/wsl-fix-final.json")" \
  DSH_TEST_WSL_BRIDGE_TERMINATE=Debian \
  pnpm exec vitest run tests/wsl-bridge-runtime.live.e2e.ts --reporter=verbose
pnpm exec vitest run tests/wsl-bridge-runtime.spec.ts tests/windows-ssh-initiator-host.spec.ts tests/windows-ssh-initiator.spec.ts tests/wsl-deployment.spec.ts tests/remote-exec.spec.ts tests/remote-copy.spec.ts tests/ssh-environment.spec.ts tests/ssh-environment-shutdown.spec.ts --reporter=dot
pnpm lint
pnpm typecheck
pnpm docs:check
git diff --check
```

The final live run passed 1 file / 22 tests in 238.68s with exit 0. The targeted regression passed 7 files with 1 file skipped: 113 passed, 82 skipped, 6.21s, exit 0, with only the pre-existing dynamic-export Vite warning. `pnpm lint`, `pnpm typecheck`, `pnpm docs:check`, and `git diff --check` each exited 0.

### Lifecycle fault matrix

The clock starts at fault injection and ends at the first successful independent SSH response proving that the exact process exited. It is therefore an observation upper bound, not a shutdown duration. Each `PID:starttick` pair comes from the matching `W3C-OBSERVE` line, and every matching-helper record had `probeErrors=0`.

| Event/distro | ACK-only (no Helper) | Idle Helper | In flight |
| --- | --- | --- | --- |
| exact Bridge SIGKILL Ubuntu | PASS, N/A | 25268:2984275 / 798 ms | 25419:2985047 / 740 ms |
| exact Bridge SIGKILL Debian | PASS, N/A | 25613:2987933 / 690 ms | 25704:2988629 / 672 ms |
| stdout cut Ubuntu | PASS, direct runtime explicit rebind only, no Helper (original test) | 25816:2989305 / 524 ms | NOT_RUN |
| stdout cut Debian | PASS, direct runtime explicit rebind only, no Helper (original test) | 25911:2989922 / 488 ms | NOT_RUN |
| Debian terminate | PASS, N/A | 26074:2993230 / 10,555 ms | 26248:2995969 / 10,643 ms |
| Ubuntu terminate | NOT_RUN | NOT_RUN | NOT_RUN |
| WSL global shutdown | NOT_RUN | NOT_RUN | NOT_RUN |

All 11 new lifecycle cases (SIGKILL in three states on both distributions, stdout-cut idle Helper on both distributions, and Debian terminate in three states) recorded `loss=windows-initiator-runtime-unavailable/wsl-bridge-unavailable close=wsl-bridge-close-local-unknown noLaunchBeforeRefresh=true recovered=true`. The plane stayed `platform-deferred`; standard tool admission rejected `remote-unavailable` without running the callback body; the old runtime remained permanently ineligible; a `done` that was pending before an actual loss rejected; and nothing replayed. The two stdout-cut ACK-only rows are the original direct-runtime explicit-rebind cases and are not counted among those 11 new lifecycle cases.

The initial read-only `wsl.exe --list --verbose` exited 0 with Ubuntu `Running`, Debian `Stopped`, and `docker-desktop` `Stopped`, all version 2; ports 32223 and 32225 were listening. The run reused the previously validated setup-generated fixture. Temporary configs were not hand-combined, and no fresh rebuild is claimed here; the setup and rebuild workflow remains the one documented in the preceding fixture section. Three `wsl.exe --terminate Debian` invocations each exited 0. In each case Ubuntu stayed `Running` before termination, after the loss, and after explicit refresh, while Debian moved `Running/2 -> Stopped/2 -> Running/2`. Endpoints were verified independently and both ports connected. Recovery used Helper open for the ACK-only case and SFTP realpath for the other two. This is positive restart/recovery evidence after explicit refresh, not automatic reconnection evidence. Neither sshd service ever went down, so both were intentionally left untouched and were not rebuilt.

Ubuntu terminate and WSL global shutdown were not run because either action would kill the installed Ubuntu fixture observer and could affect unrelated WSL workloads. The scoped Debian terminate is downgraded evidence: it is neither a VM shutdown nor an independent host, and it must not be described as taking down every WSL session or proving cleanup through VM exit.

### Observer method and first-run facts

After the official Helper completed its handshake under the isolated OpenSSH fixture, the observer opened a fresh multiplex-off authenticated session through the Ubuntu fixture wrapper. It first discovered exactly one added process by exact node/helper argv and start tick, then verified that the same exact `PID:starttick` identity was alive immediately before injection. Thereafter it polled only `/proc/<pid>/stat`: disappearance, replacement with a different start tick, or an exited/zombie state counted as exit. The deadline was the 30-second lease plus a 2-second allowance. An unsuccessful probe never counted as absence. This method does not attribute the cause of exit and makes no guarantee outside this fixture. No personal material was used.

The synthetic normal/malformed/lost local ACK and deferred-tool no-redial evidence is separate. The filtered RED run exited 1 with the four expected failures (three missing diagnostics and one extra factory call). The filtered GREEN run passed 4 tests with 25 skips and exit 0. The two-file regression passed 28 tests with 1 skip and exit 0. The first complete 18-case lifecycle run passed 17 tests, failed 1, and exited 1: the Ubuntu in-flight SIGKILL case failed before injection because its independent SSH probe timed out at 10 seconds. After the observer was tightened, the targeted rerun passed 1 test with 21 skips and exit 0, observing exit in 734ms; the later complete 22-case run passed fully. One filtered run also timed out in the setup Helper-install hook for 180 seconds before reaching any selected test ID; after a read-only fixture-health check, the retry passed 4 tests with 18 skips and exit 0. That setup timeout is not attributed to a root cause and is not reported as a product assertion result.

### Generation switching, pins, and owner/follower ACK evidence

Four fixture generation switches ran. For `Ubuntu→Debian`, `Debian→Ubuntu`, and `Ubuntu→windows-openssh`, the old process outcome was `flight=lost` (the RPC result rejected). For `windows-openssh→Debian`, it was `flight=terminated` (a non-successful exit result, not proof of remote resource cleanup). In every step the old runtime was stale, ineligible, and non-rebindable, while the new generation used a fresh, frozen initiator identity reference. Standard admission rejected `remote-unavailable` in all four states. Endpoint changes were explicit fixture config edits, not automatic migration. The alias `fixture` resolved to `127.0.0.1` for Ubuntu and `localhost` for Debian; B used port 32223 and the WSL Bridge used 32225.

A foreign pin was tested for each distribution: `eligible=false children=1 crossFallback=false`. The first launch argv began with `--distribution` for the selected distribution, and no launch targeted the other distribution. A correct explicit pin plus ACK newly establishes a runtime; credentials and known_hosts are not migrated. Coverage lives in [tests/wsl-bridge-runtime.live.e2e.ts](../../../tests/wsl-bridge-runtime.live.e2e.ts); durable generation-retention rules live in ADR-0052.

```text
W3C-PIN distro=Ubuntu foreign=Debian eligible=false children=1 crossFallback=false
W3C-PIN distro=Debian foreign=Ubuntu eligible=false children=1 crossFallback=false
W3C-SWITCH from=Ubuntu to=Debian old=stale flight=lost digest=05f329a89316 admission=remote-unavailable
W3C-SWITCH from=Debian to=Ubuntu old=stale flight=lost digest=8327b466df37 admission=remote-unavailable
W3C-SWITCH from=Ubuntu to=windows-openssh old=stale flight=lost digest=7709b55a1701 admission=remote-unavailable
W3C-SWITCH from=windows-openssh to=Debian old=stale flight=terminated digest=b99579e8df03 admission=remote-unavailable
W3C-ACK-REREAD kind=sidecar-aba owner=personal-config-conflict follower=personal-config-conflict retired=true
W3C-ACK-REREAD kind=config-revision owner=personal-config-conflict follower=personal-config-conflict retired=true
```

The owner/follower late-ACK evidence ran in one Windows process with two real Host contexts, real NTFS, and a real local v1 named pipe. The v1 snapshot, roles, and epoch were verified. Post-wire-ACK consumption was deliberately held at the test seam. In both the sidecar `Ubuntu→Debian→Ubuntu` CAS phase and the independent config-revision mutation phase, owner and follower each refused with `personal-config-conflict`; both captured runtimes retired and no projection was published. Explicit fresh ACKs then converged on the same digest with distinct runtime/identity references and no remote-2. Raw-wire delayed/cancelled ACK timing and configure-disable races remain synthetic; cross-process Host timing was not run.

Real no-replace behavior and real SFTP success already existed, but interrupt-after-submit/before-hardlink-reply uncertainty remains synthetic. A random cut cannot place the fault exactly on the correct SFTP acknowledgement boundary, while a deterministic fault proxy would change the fixture protocol and instrumentation. The standing semantics therefore remain: uncertain outcome is `unknown`, never replayed, and a committed outcome is not rolled back.

## W4 scope 1 continuation: Windows remote-2 authenticated transport

Environment: native Windows 11 x64 Git Bash, Node `v24.22.3`, pnpm `11.25.0` through the isolated shim. Native Windows pipe availability was real and available; no Windows case in the new file skipped. The test uses production `mountRegistryStack` assembly in independent Node child processes, not an installed Host or Electron. The Personal branch injects neither a fake endpoint verifier nor a deployment-manifest loader. The personal store is initialized only through the real protected `saveWindowsInitiatorSelection` CAS; the absent environment file keeps the existing production empty-manifest semantics. No SSH credential was read or written and the existing SSH/WSL fixtures were not touched. Test A asserts that the Vitest parent and the two Host child process IDs are all distinct; Test B also asserts that the successor second follower did not reuse either initial Host PID.

RED first, before production changes:

```bash
pnpm exec vitest run tests/windows-remote-multiprocess.e2e.ts --reporter=verbose
```

The RED run exited 1: one file failed and both tests failed. The first case had `undefined` as the follower remote-transport epoch where the v1 epoch `b43f5c3c-f12e-48a7-90c6-4291e2ba4a53` was expected; the second direct remote hello failed in `connectWindows` with `registry authority pipe is not ready`. These are exactly the old absent win32 `connectFollower`/`openOwner` guards.

After implementation the first run of the same command exited 0: one file passed, both tests passed, 8.32s. The focused green gates were:

```bash
pnpm exec vitest run tests/windows-remote-multiprocess.e2e.ts tests/windows-ssh-initiator-host.spec.ts tests/remote-multiprocess.e2e.ts --reporter=verbose
pnpm lint
pnpm typecheck
pnpm docs:check
git diff --check
```

The combined vitest run exited 0: two files passed and one file platform-skipped; 14 tests passed and 6 skipped. The skips were the five POSIX `remote-multiprocess.e2e.ts` cases on win32 plus the optional native WSL probe whose fixture environment was not injected; they are not POSIX or WSL evidence. `pnpm lint`, `pnpm typecheck`, `pnpm docs:check`, and `git diff --check` each exited 0.

Test A proved: with both Hosts on the same protected personalPath, the owner was active and the follower shared its v1 epoch; both projected the same digest, and the follower's remote-2 client epoch equaled that v1 epoch. A direct `RemoteClient` hello with the wrong digest rejected `config-digest-mismatch`. The correct digest completed hello at the same epoch, while `remote-snapshot` explicitly rejected `remote-unavailable`. The public `remote-op` also rejected `remote-unavailable`, the status stayed `platform-deferred`/`windows-initiator-runtime-wired`, no remote grant domain file existed, and ordinary v1 add/list still synchronized one root.

Test B kept a real direct client connected to the old publication as the later disconnection witness, initially with `isClosed=false`. The review enhancement was added after the original RED→green record and does not rewrite that record: the owner child’s harness-only `hold-event-loop` control writes `entered` and then synchronously stops the owner event loop (with a 4s internal deadline; it is not production code, a transport mock, or a remote-2 endpoint change). The parent opened the real remote-2 pipe with `connectNative` and used real `send` to post an actual frame with `epoch:null`, `method:'hello'`, and `args:[old digest]`. After posting the frame it performed the real protected sidecar CAS `windows-openssh → null → windows-openssh` with no Host refresh between the writes, and the inner finally wrote `release`. Once the owner resumed, it authenticated that in-flight frame against the post-CAS facts; the parent received the matching-id `{type:'error',code:'config-digest-mismatch'}`, and the hold returned true within its bound. A separate new hello carrying the old digest was also refused as `config-digest-mismatch` before an explicit owner refresh, while the old pipe still had `isClosed=false`. After both Hosts refreshed, their projected digests were equal (the same-byte ABA necessarily kept the same digest), the v1 epoch was unchanged, the follower adopted the remote-2 epoch again, and the old pipe client disconnected. After the real owner child exited, the follower acquired the v1 lease with a new epoch; a direct client completed hello at that epoch with the correct digest, and a separate second follower adopted the same successor epoch. The closing check still found no remote grant domain file.

Coverage boundary: this is cross-process Windows evidence for the source-tree Registry over a real NTFS protected store, a real v1 named pipe, and a real remote-2 named pipe. It also proves one deterministic in-flight hello boundary: real hello bytes were posted while the owner event loop was synchronously stopped and were authenticated only after the protected CAS, producing the new-fact refusal. It is not a complete in-flight fault matrix and does not cover in-flight tool/operation/admission; it is also not installed-Host, Electron, WSL-side C production-runtime, independent Linux/macOS/ARM64, real-SSH-backend, or production admission/capability evidence. The single x64 Windows host result must not be generalized into platform-matrix status.

## W4 release assessment inputs

Baseline `9f4c6ff`; Windows 11 x64, Node `24.22.3`, pnpm `11.25.0`. These results cover the current Windows environment, not the historical W4 runs or independent platforms.

| Evidence | Result |
| --- | --- |
| L6: sequential gates | `compat:check`, `lint`, `typecheck`, `build`, `licenses:check`, `docs:check`, `pack:check`, and `smoke:packed` all exited 0. The tar inventory had 365 entries. `dsh plugin add` installed the artifact in an isolated `DSH_HOME` without a koffi build approval prompt. The packed battery passed 122 cases and skipped one: only MSIX `pwsh` was available, so there was no usable Windows ACL runner. |
| L1–L3: full and focused suites | `pnpm test` exited 0: 164 files passed and 26 skipped; 2520 tests passed and 542 skipped. The focused SSH suite exited 0: 33 files passed and 12 skipped; 398 tests passed and 303 skipped. A skip is not acceptance. See W4 scope 1 for the cross-process remote-2 and in-flight hello evidence. |
| L5a: B, Windows Node to same-VM fixture | `tests/windows-openssh-runtime.live.e2e.ts` exited 0, 8/8 in 51.32s. The fixture exercised Helper, TLS-PSK, SFTP, loss and digest refusal, and `remote_bash`, upload and download in the existing test composition. The production journey was NOT_RUN. |
| L5b/d/e: C, Windows Node to same-VM fixture | `tests/wsl-bridge-runtime.live.e2e.ts` exited 0, 22/22 in 201.49s. It exercised the same alias in two distributions, Bridge ACK, Helper/SFTP in each, stdout cut, exact SIGKILL, foreign pin, generation switches and late ACK re-read. All three scoped Debian terminate cases reached the fault and recovered after explicit refresh. Two Host contexts in one process also proved same-epoch remote-2 after real C ACKs and rejection of `remote-snapshot`. This does not prove cross-process C product behavior or complete remote cleanup. Focused NTFS checks do not fill the skipped packed ACL lane. |
| L4 / L5c / independent targets | Independent Linux, macOS, ARM64 and Windows B/C to macOS were NOT_RUN. A target in the same VM does not fill the independent Linux lane. |

Initial live runs found connection refused on 32223/32225: B exited 1 with 8 failures; C exited 1 during setup and ran none of its 22 cases, including terminate. The original 32223 fixture was restarted unchanged after validating its configuration, fingerprint and `sshd -t`; 32225 was rebuilt only with `tests/support/wsl-bridge-live-setup.mjs` and the existing receipts, with no personal credentials or changes to the original configuration. After restoration the RED results were B 5 passed/3 failed and C 7 passed/15 failed: the old harness asserted that there was no remote-2 server. The tests now assert transport presence without a grant table and, for C, prove follower epoch agreement and non-hello refusal. Both live reruns then passed (C with `DSH_TEST_WSL_BRIDGE_TERMINATE=Debian`). Only acceptance assertions changed; production admission did not. The admitted-tool fixture still uses the pre-existing test composition and does not qualify as the product journey. Older POSIX SSH/Broker live suites that require separately authorized targets were not run.

**Installed Desktop.** The ASAR and bundled `dsh-desktop-host` are `0.2.2-rc.5`, within the exact Host contract. The executable reported Electron `44.7.0`, Node `24.21.0`, win32 x64. The packaged `dsh plugin --profile desktop add <tarball>` exited 0 with the dependency, bundle registration and installed files present and no build approval. The scratch profile had isolated `DSH_HOME`, HOME, APPDATA, LOCALAPPDATA and temp. The same Electron executable ran the bundled `dsh-desktop-host` entry point with the installed app's arguments and `ELECTRON_RUN_AS_NODE`, not standalone Node/web. The real Host reported loopback readiness and the plugin's client injection. An isolated trusted profile and protected sidecar selected B with an empty manifest and no SSH dial. v1 and remote-2 matched epochs, `remote-snapshot` returned `remote-unavailable`, and the Host acknowledged shutdown and exited 0. An earlier probe failed the v1 worktree-path check; using the same path spelling as the profile resolved that probe without a Host change. `desktop-product-telemetry` failed validation without isolated configuration and `product-analytics` waited for that service; neither is marked active. The GUI shell was not launched: its packaged entry registers the `dsh:` protocol, which was not changed on the current account. The bundled project lacks the four optional SSH packages; no install of those packages or Desktop TLS handshake was attempted. The complete Electron × B/C SSH cells remain NOT_RUN; neither this load result nor the Node fixture fills them.

| Product journey | Current status |
| --- | --- |
| First Settings selection of B or C and activation after restart | NOT_RUN: the eight-language selection and scoped Settings endpoint were not delivered. The Desktop empty-manifest probe used a trusted scratch profile and sidecar, not Settings. |
| B ↔ C and WSL distribution switch | NOT_RUN: generation retirement was exercised in a fixture, not the product path. |
| Invalid selection and disappeared distribution | NOT_RUN: fixture refusal and loss coverage did not exercise Settings. |
| Multiple Hosts open at once | PARTIAL: distinct B source processes, C Host contexts in one process, and the installed Desktop owner have distinct real pipe evidence. Installed dual-Host production admission was not run. |
| `remote_bash` and `remote_copy` | NOT_RUN in product. Both fixture backends ran the tools without production authorization. |
| Unbind, delete, rebind | NOT_RUN: Windows `requirePersonal` still refuses the legacy POSIX file and credential paths. |

**Reviews and release inputs.** This batch checked authentication wiring, ABA and epoch tests, Windows protected re-reads, the B SSH/TLS-PSK fixture, and the C WSL pin/ACK boundary. The five independent sign-offs (security, concurrency/generation, Windows file safety, SSH/TLS/PSK and WSL trust) are not complete; this is not a claim that no High/Critical findings remain. The production gates for B and C stay shut: `classifySshCapability`, `configure` admission state, and `requirePersonal` are unchanged. ADR-0052 records the requirements for opening each backend separately. W4 stays BLOCKED; the user decides the disposition of missing independent platforms or targets. No support statement, version or CHANGELOG changed and nothing was pushed, submitted as a PR, tagged or released.

## Limitations (unchanged release gates)

The W3-C closure evidence narrows the lifecycle gap but does not open the release gates, and the W4 scope 1 transport evidence does not either. Windows remote-2 now has only authenticated transport evidence: the owner second listener, live v1/digest hello, and ABA peer retirement. There is still no remote grant domain, every non-hello RPC rejects `remote-unavailable`, and a hello is not tool/personal readiness. Still BLOCKED: production admission and capability, Windows remote-2 scope 2, product personal management (`requirePersonal` is still rejected by design), Settings/i18n/Electron, independent Linux/macOS/ARM64 acceptance, installed-profile verification, a complete production migration/reconnect matrix, and remote cleanup or rollback beyond exit of the exact observed Helper process instance. Upstream and POSIX behavior and assertions are unchanged, and nothing was released or pushed. The trusted-row `wslRuntimePaths`/`personalPath` overrides were exercised inside the source Host stack, but the installed Windows CLI/Electron profile was not exercised (overrides remain trusted-row only, with no automatic repair). The fixture-backed Windows OpenSSH backend/tool E2E, the WSL fixture closure evidence, and the W4 scope 1 transport evidence are not production admission evidence.

Delivery: this W2 continuation (working-tree changes from baseline `5b12f72`) ships as one local commit with subject `feat(ssh): resolve the Windows initiator on the Host`; no push, PR, merge, tag, version bump, npm publish, or formal Release.

The W3-C closure work (working-tree changes from baseline `4306e46`: close/loss/refresh semantics, live lifecycle/switch/pin/ACK evidence, and this documentation) is local-commit delivery only; no hash is invented here. The commit subject is `fix(ssh): close the WSL Bridge lifecycle evidence gaps`. No push, PR, merge, tag, version bump, npm publish, or formal Release was performed.

The W4 scope 1 working-tree batch (Windows remote-2 authenticated transport, tests, and documentation) is local-only delivery; no hash is invented here. No push, PR, merge, tag, version bump, npm publish, or formal Release was performed.
