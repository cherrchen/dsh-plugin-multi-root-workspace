# Windows Host SSH Initiator: OpenSSH and WSL (English companion)

中文：[2026-11-25-windows-ssh-initiator.md](./2026-11-25-windows-ssh-initiator.md)（canonical — this companion covers only the W2 continuation; the Chinese plan owns the full milestone history）

English report: [2026-11-25-windows-ssh-initiator-report.en.md](./2026-11-25-windows-ssh-initiator-report.en.md)

## W2 continuation (baseline `5b12f72`) — product initiator resolution and Host wiring

**Status:** product identity resolution and Host wiring PASS; production runtime generations and remote-admission acceptance on a real backend remain BLOCKED.

What landed:

- `src/remote/initiator/windows-selection.ts` (new): `resolveWindowsInitiator` turns the protected sidecar into an effective identity — `unset` (missing sidecar in a trusted parent or explicit `null`), immediate `B` resolution (no probe), or an exact-distribution WSL probe with a mandatory post-probe sidecar re-read that refuses superseded generations (incl. same-value CAS ABA). Fixed codes/reasons only; no fallback distribution, no raw stderr/paths.
- `src/remote/initiator/wsl-runtime.ts`: new `wsl-runtime-probe-failed` code separates "distribution absent" from "probe subprocess failed".
- `src/remote/plane.ts`: `RemoteConfig.wslRuntimePaths`, serialized `refreshWindowsPersonal` (configure-token invalidation + first-read observer clears to `windows-initiator-resolving`), atomic `publishWindowsPersonal`, every outcome `platform-deferred`; `openOwner`/`connectFollower`/`digestForHello` absent on win32 — no Windows remote-2 hello on the production gated path.
- `src/registry.ts`: the async refresh is wired into configure/init/refresh/background-recovery/releaseAuthority.
- `src/remote/personal-endpoints.ts`: `requirePersonal` refuses `remote-personal-unavailable` on win32.
- `src/remote/initiator/contract.ts` + `src/remote/ssh-environment.ts` + `src/remote/tools.ts`: `retireInitiator` contract and `bindSshInitiatorRebind` — the runtime is bound to the initiator reference captured at construction; a moved reference retires permanently, a manifest move within the same reference rebinds. The POSIX factory is strictly identity-free.
- `src/remote/exec.ts`: the captured initiator reference terminates in-flight commands the instant a notification reports a new reference (even while a re-admission is blocked); admission B compares the same reference.

Evidence: real NTFS + real v1 named-pipe owner/follower convergence (B→Ubuntu→Debian→unset→B, unobserved CAS ABA, ACL widening / malformed sidecar / malformed personal config refusals, owner takeover, configure invalidation, runtime retirement); optional native case drives the real `probeWslRuntime` for two explicitly configured distros via `DSH_TEST_WSL_INITIATOR_PATHS`; WSL Ubuntu Linux scratch POSIX comparison suite green. Full commands and counts: see the [English report](./2026-11-25-windows-ssh-initiator-report.en.md).

Out of scope / unchanged: Windows remote-2 hello and shared authentication, B/C production runtimes, remote admission on a real backend, runtime ACKs, Settings/i18n, ARM64 — production gates and capability semantics unchanged.

## W3-B continuation (baseline `4d64f2b`) — backend and transfer review closure

The canonical backend boundary now lives in ADR-0052: one Windows OpenSSH runtime factory, Host-gate-anchored exact artifacts, shared production-shaped install/test/control/relay/SFTP argv, and generation-scoped fault invalidation. `remote_copy` now binds every admission and transfer I/O step to the initiator reference captured at entry; drift aborts blocked work, guards all three publish branches immediately before submission, keeps a started hardlink with a lost ACK `unknown` and never replays it, and never rolls back a committed publication. Synthetic RED→green evidence is recorded in the report companion. The explicit-fixture live E2E now runs and passes against the real Ubuntu fixture: production-shaped install/open/hello/heartbeat/SFTP, close ACK, control/relay/remote-Helper/injected-stdio generation loss, the 65,537-byte TLS relay checked by length, bytes and SHA-256, no generation loss on caller abort or clean EOF, pre-spawn refusal of a wrong digest, and independent `remote_bash`, managed Win32 upload, and download cases over real Registry admission/verifier/sandbox/SFTP. Exact commands, counts and scope limits are in the report companion. The required final 14-file regression passed 239 tests with 202 platform skips and 0 failures; the final complete live run passed 8 tests in 51.02s. The final narrow review closure additionally closed root-relative/UNC/ADS/control-character known_hosts mapping and sole `@cert-authority` non-direct-key verification; the focused synthetic rerun passed 3 files / 40 tests with 1 skip, the focused live install/hello/heartbeat case passed 1 test with 7 skips, and the new Linux source-only scratch POSIX comparison passed 7 files / 206 tests with 4 skips. This is not product admission approval; Windows admission, remote-2, product endpoints, Electron, and independent Linux/macOS acceptance remain BLOCKED.
