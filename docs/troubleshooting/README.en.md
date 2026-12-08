---
schema: 1
id: index-docs-troubleshooting
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 463cc5b9be5f169c9709865b1e5f123d97aa56dfbcdd1c797898dd6452c24535
---

# Troubleshooting

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory holds reproduced, recurring failure knowledge: symptoms, applicability, diagnosis, cause, and resolution. One-off errors are not recorded here.

## Document index

- [Client bundle missing from the web boot graph](./client-bundle-not-in-boot-graph.md): root cause and fix for silent footer-slot registration failure.
- [Panel reports it cannot connect to the dsh main process (HTTP 405)](./panel-channel-http-405.md): channel registration swallowed by cordis service resolution.
- [Remote directory reports `NO_CIPHER_MATCH`](./ssh-stream-cipher-boringssl.md): PSK cipher fallback for Electron/BoringSSL.
- [Panel SSH section only shows "operation failed"](./ssh-panel-operation-failed.md): volatile field leakage breaking view parsing.
- [Root registration owned by another DSH process](./registry-owned-by-another-process.md): shared `$DSH_HOME` lease and takeover.
- [DSH version outside the support matrix](./unsupported-dsh-release.md): `unsupported` / `mixed` / `incomplete` verdicts and promotion flow.
- [Install stops at build approval](./install-stops-at-build-approval.md): the `allowBuilds` source and recovery.
- [DSH Desktop installs without a bundle registration](./desktop-install-missing-bundle.md): duplicate registration and remove/add recovery.
- [Files tab root switcher degrades](./files-switcher-degraded.md): three-state inspection when `data-files-*` hooks fail.
- [Launcher reports profile-core-mixed / profile-core-copy](./profile-core-mixed.md): duplicate singleton copies of shared upstream packages.
- [Socket / CVE dependency alerts](./dependency-security-alerts.md): dependency patches, upstream pins, and override boundaries.
- [Windows first personal SSH enable reports an untrusted store](./windows-personal-store-untrusted.md): protected store directory, initialization, and migration.

## Maintenance

- Each record follows the template: symptoms, applicability, diagnosis, cause, resolution, and optional verification/rollback.
- Record only reproduced problems; unconfirmed causes stay in a plan or issue, not a troubleshooting entry.
- Cite exact sources, commands, and error codes; never record credentials, file content, or user privacy.
- Run `pnpm docs:check` after changes.
