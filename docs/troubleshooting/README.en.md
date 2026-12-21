# Troubleshooting

中文：[README.md](./README.md)

## What Belongs Here

Verified problem-solving experience with recurring value. Each entry typically includes:

- Symptoms;
- Root cause;
- Diagnostics;
- Verified solution.

## What Does Not Belong Here

Do not log every one-off error.

Only issues that are expected to recur and are costly to diagnose are worth recording.

## Current State

- [Client bundle missing from the web boot graph: bundle patch mounts only subpath rows](./client-bundle-not-in-boot-graph.md) (Chinese) — root cause and fix for the silently absent footer slot registration.
- [Panel reports "cannot connect to the dsh main process" (HTTP 405)](./panel-channel-http-405.md) (Chinese) — root cause and fix for the channel registration silently swallowed by cordis service resolution.
- [Registering a remote directory reports `NO_CIPHER_MATCH`](./ssh-stream-cipher-boringssl.md) (Chinese) — Electron/BoringSSL lacks the upstream GCM-PSK suite, so the Host fails while creating the local TLS context; the plugin adds a ChaCha20-PSK fallback on both sides.
- [The SSH section only shows "The operation failed."](./ssh-panel-operation-failed.md) (Chinese) — a Schemastery volatile field leaked as the `custodyMode` object, so the whole remote view failed to parse.
- [Adding an additional workspace root only reports "The operation failed." or has no usable picker](./folder-add-operation-failed.md) (Chinese) — when the Host mounts only the `browse` directory-picker backend, the legacy `uiWorkspace.pickDirectory()` rejects with `directory-picker/unavailable`; the panel now renders the upstream `directory.browser` Factory and falls back to manual path entry when it is unavailable or fails.
- [Root registry owned by another DSH process](./registry-owned-by-another-process.md) (Chinese) — fail-closed lease when two processes share `$DSH_HOME`, and how the waiter takes over.
- [Skills long polling exhausts the browser connection pool](./skills-changes-connection-pool.md) (Chinese) — the HAR signature of concurrent per-session `skillsChanges` requests, why ordinary APIs queue behind them, and the active-session single-watch fix.
- [The installed DSH release is not on the support matrix](./unsupported-dsh-release.md) (Chinese) — the `unsupported` / `mixed` / `incomplete` verdicts, why the providers then never start, and the manual process for promoting a new release.
- [The install stops at build approval](./install-stops-at-build-approval.md) (Chinese) — why a GitHub source install (or an npm / tarball install of `0.1.20` or earlier) fails on a build script, and how to answer the one `allowBuilds` decision it leaves behind; npm / tarball installs no longer need it in `0.1.21`.
- [DSH Desktop install leaves the bundle unregistered](./desktop-install-missing-bundle.md) (Chinese) — the Plugins page writes only `dependencies`, hot enabling collides with the old providers, and the bundled CLI's `remove` + `add` recovery.
- [Files-tab root switcher degraded](./files-switcher-degraded.md) (Chinese) — the upstream `data-files-*` hooks are not slot contract; how to inspect the three degradation states when the switcher falls back to a plain menu.
- [Launcher reports profile-core-mixed / profile-core-copy](./profile-core-mixed.md) (Chinese) — why older releases shipped shared upstream packages as `dependencies` and installed a second singleton into the profile, and how to fix it.

- [Socket / CVE dependency alerts](./dependency-security-alerts.md) (Chinese) — direct dependency patches, upstream exact pins, and the limits of Host-level overrides.
- [Enabling personal SSH on Windows reports an untrusted remote configuration path or permissions](./windows-personal-store-untrusted.md) (Chinese) — the shared `storages` inherited ACL collides with the protected personal-store contract; the plugin-owned store directory, first-start initialization, legacy-store migration, diagnostics, and WSL Link recovery.

## Naming Convention

Use lowercase kebab-case, for example:

```text
<symptom-or-topic>.md
```
