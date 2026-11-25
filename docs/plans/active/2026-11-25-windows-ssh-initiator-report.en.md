# Windows SSH Initiator — Phase Delivery Report (English companion)

中文：[2026-11-25-windows-ssh-initiator-report.md](./2026-11-25-windows-ssh-initiator-report.md)（canonical — the Chinese report owns the full history; this companion covers only the W2 continuation at baseline `5b12f72`）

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
| `windows-openssh` or a verified WSL selection | Frozen identity + manifest/digest published; status `platform-deferred`/`windows-initiator-runtime-unavailable` |

## Limitations (unchanged release gates)

This slice verifies product identity resolution and Host wiring only. Still NOT verified / BLOCKED: B/C production runtime backends — every enabled resolution outcome stays `platform-deferred`, and only a successful projection carries `windows-initiator-runtime-unavailable`; Windows remote-2 hello / shared authentication (`openOwner`/`connectFollower`/`digestForHello` absent on win32); remote admission against a real Windows backend, runtime ACKs, Settings/i18n, ARM64, and macOS comparison. The trusted-row `wslRuntimePaths`/`personalPath` overrides were exercised inside the source Host stack (fixture-injected override paths reached the probe verbatim); the installed Windows CLI/Electron profile was not exercised for this W2 delta (overrides remain trusted-row only, no automatic repair). No real SSH E2E PASS.

Delivery: this W2 continuation (working-tree changes from baseline `5b12f72`) ships as one local commit with subject `feat(ssh): resolve the Windows initiator on the Host`; no push, PR, merge, tag, version bump, npm publish, or formal Release.
