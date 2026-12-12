[中文](./README.md) ｜ [English](./README.en.md)

# Stage 5C.2 evidence index

Artifact identity: `dist/stage5c2/READY.json` (copied to `results/READY.json`).
Tarballs: `dist/stage5c2/*.tgz`; hashes in `dist/stage5c2/SHA256SUMS` and `results/SHA256SUMS.artifacts`.
Full file hashes: `results/SHA256SUMS` (results subtree) and `SHA256SUMS` (this directory tree).

| Evidence | Meaning |
| --- | --- |
| `results/final-native/` | Real DSH rc.5 Native host: self-contained install, real historical `multi_root_workspace.json` migration, read-only contract refusal, grant -> write/edit -> bash allow -> root-out deny -> revoke -> deny |
| `results/final-enhanced/` | Enhanced controlled cold start, branded fs/sandbox, workspace-write/read-only fixed grant/protected full-access, path replacement `redirected`, real tool allow/deny |
| `results/lifecycle/` | scoped install + dump-config, 0.2.0 -> 0.2.1 upgrade preserving store/grants, remove/reinstall confirmation, bad Core schema inert, dual-name conflict |
| `results/takeover/` | Second host as follower; after SIGKILL of the owner the follower promotes (same storeId, generation advances) and keeps granting/writing/revoking |
| `results/pty/` | Real `terminal_open` (shell backend), `terminal_send` writes to a granted root, external path gets `Operation not permitted`, `terminal_read`, `terminal_close` |
| `results/tui/`, `results/tui-settings-result.json`, `results/tui-follower-result.json` | Pinned TUI in a real PTY: Settings edit/persistence/restart, Owner/Follower revisions, `inherit` command and no-capability refusal |
| `results/transaction/` | SIGKILL after COMMIT/before notify and during migration: durable commit/receipt, `migration-pending` fail-closed, retry completion, different-source conflict |
| `results/recovery/` | Bad activation overlay/missing dependency is reported loudly; branded providers still enforce; the same artifact recovers Native with store/grant intact |
| `results/hmr/` | Real unrelated-plugin v1.0.0 -> v2.0.0 HMR in the same host (profile reload, no restart) |
| `results/equivalence/` | scoped/unscoped lib/bin bytes and normalized patch/manifest equivalence |
| `results/safety-transaction/` | Pre-COMMIT SIGKILL atomic rollback; one-shot capability not consumed; stale generation `authority-changed`; DB/WAL/SHM 0600 |
| `results/safety-takeover/` | Deterministic takeover barrier: `FS_SANDBOX_DENIED` after owner death and before promotion; same storeId/generation+1 after release |
| `results/safety-enhanced/` | Unreadable `grants` table injection: real write/bash/PTY all fail closed, no marker |
| `results/safety-composition/` | Mixed/partial provider composition: `provider-brand-mismatch`, `allowed=false`, no widening |
| `results/safety-workspace/` | Two sessions' primaries are isolated; read-only grant still denies write; own primary recovers after revoke |
| `results/safety-web/`, `results/safety-tui/` | Separated Web-profile and TUI hosts; Desktop-only behavior `NOT_RUN` |
| `results/capability-final.json` | Missing/mismatched capability rejected; plan digest mandatory |
| `results/fencing-final.json` | One-shot capability consumed exactly once; disposed owner refused; DB/WAL/SHM/lease 0600 |
| `results/identity-concurrency.json` | Four child processes register four Profiles without losing identities |
| `results/fork-final.json` | Rename/rebind/fork identity and FR-03 revoked grant exclusion |
| `results/inv-dispositions.tsv` | All 77 INV IDs: R (direct Stage 5C.2), A (AS-IS regression only), N (not mounted/not re-evidenced) |
| `handoff/` | Native Linux, native Windows, real Desktop/TUI, and PTY-positive handoff; **NOT_RUN** here |

Reproduce the core lanes:

```sh
node evidence/stage5c2/harness/capability-lane.mjs "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/fork-lane.mjs       "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/fencing-lane.mjs    "$PWD/dist/stage5c2/build/unscoped"
node evidence/stage5c2/harness/identity-concurrency-lane.mjs "$PWD/dist/stage5c2/build/unscoped"
```

Safety-revalidation commands are listed in the Chinese evidence index; the Final Closure report keeps the host/lifecycle/PTY/TUI commands. The TUI PTY driver is the Lab SP-28B driver (read-only reference, not an artifact runtime dependency). Handoff lanes are not passes; run them on the native target and record the command output there.
