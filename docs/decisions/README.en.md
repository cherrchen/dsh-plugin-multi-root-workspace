---
schema: 1
id: index-docs-decisions
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 22f4c77894c5d6d4a7313eaf0ecc5fefa9181824cee7cf292ce03249b9bbefab
---

# Architecture Decision Records

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory holds the historical record of architecture and engineering decisions: context, decision, alternatives, and consequences. An ADR explains why a choice was made; it does not describe the full current implementation. Current behavior follows requirements, architecture, and contracts. Accepted ADR bodies are historical records and are not rewritten as code evolves; later changes use `amends` / `supersedes`.

## Document index

| ADR | Topic |
| --- | --- |
| [ADR-0001](./ADR-0001-provider-replacement-scope.md) | Replace only the `fs-sandbox` and `sandbox` provider rows |
| [ADR-0002](./ADR-0002-upstream-coupling-policy.md) | Upstream coupling: entry imports, exact pins, upgrade smoke |
| [ADR-0003](./ADR-0003-dialect-grant-widening.md) | Dialect grant widening: observe and clone, structural detection, fail loud |
| [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md) | Root registry persistence and validation |
| [ADR-0005](./ADR-0005-out-of-tree-client-transport.md) | Out-of-tree client transport and mount point |
| [ADR-0006](./ADR-0006-client-ui-host-tokens.md) | Client UI mirrors host styling with host tokens |
| [ADR-0007](./ADR-0007-registry-authority-lease.md) | Cross-process Registry authority lease |
| [ADR-0008](./ADR-0008-panel-session-derived-authority.md) | Panel primary root derived from the host session |
| [ADR-0009](./ADR-0009-dsh-compat-contract.md) | DSH compatibility as a code contract |
| [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) | Additional-root instruction scope and phasing |
| [ADR-0011](./ADR-0011-multi-root-workspace-consumers.md) | LSP, Windows ACL, and file tree share the multi-root scope |
| [ADR-0012](./ADR-0012-session-origin-and-effective-cwd.md) | Session origin separated from the effective working directory |
| [ADR-0013](./ADR-0013-per-root-and-per-tool-access.md) | Per-root access and per-tool write caps |
| [ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md) | Root limit and provider conflict detection |
| [ADR-0015](./ADR-0015-files-tab-plugin-owned-browsing.md) | Files tab root selector and plugin-owned portal rendering |
| [ADR-0016](./ADR-0016-files-tab-native-tree-fork.md) | Additional-root tree forks the native Files tree byte-for-byte |
| [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) | Three-state root access across sandbox modes (B9) |
| [ADR-0018](./ADR-0018-windows-ambient-write-denial.md) | Windows Full-access partial write denial (B9) |
| [ADR-0019](./ADR-0019-windows-token-attributes-and-conditional-acls.md) | Windows token attributes and conditional deny ACLs (B9) |
| [ADR-0020](./ADR-0020-windows-normal-deny-groups.md) | Windows normal deny-only groups and partial denial |
| [ADR-0021](./ADR-0021-auto-review-context-companion.md) | Optional Auto Review fork and multi-root context |
| [ADR-0022](./ADR-0022-auto-review-loader-entry.md) | Optional in-package Auto Review loader entry |
| [ADR-0023](./ADR-0023-multi-root-skill-discovery-and-invocation.md) | Additional-root Skill discovery, namespacing, and on-demand invocation |
| [ADR-0024](./ADR-0024-registry-operation-admission.md) | Registry operation admission and revocation ordering |
| [ADR-0025](./ADR-0025-shared-registry-authority.md) | Shared Registry authority across hosts |
| [ADR-0026](./ADR-0026-registry-background-recovery.md) | Registry authority background recovery and diagnostics |
| [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md) | Revive never changes the grant target; protected-path registration |
| [ADR-0028](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md) | Upstream primary spelling is identity; shared-only Registry |
| [ADR-0029](./ADR-0029-ops-file-authorization-and-activity-adapter.md) | OPS file authorization, unified bridge, and activity adaptation |
| [ADR-0030](./ADR-0030-environment-and-root-identity.md) | Local and remote roots within one session |
| [ADR-0031](./ADR-0031-filesystem-routing.md) | Single filesystem entry with environment dispatch |
| [ADR-0032](./ADR-0032-upstream-ssh-backend.md) | Use the official DSH SSH stack as each POSIX environment backend |
| [ADR-0033](./ADR-0033-remote-command-and-sandbox.md) | Explicit remote build environments and committable isolation |
| [ADR-0034](./ADR-0034-binary-transfer.md) | Cross-environment source and binary transfer |
| [ADR-0035](./ADR-0035-unadmitted-confined-spawn.md) | Unadmitted confined spawn: mint ledger and service admission |
| [ADR-0036](./ADR-0036-approved-escalation-override.md) | Approved one-shot Full-access escalation overrides read-only roots and caps |
| [ADR-0037](./ADR-0037-conversation-hero-workspace-folders-entry.md) | Workspace Folders entry on the New Session hero row |
| [ADR-0038](./ADR-0038-workspace-menu-folders-dialog.md) | Workspace context menu reuses the Workspace Folders dialog |
| [ADR-0039](./ADR-0039-worktree-aware-root-suggestions.md) | Worktree-aware root suggestions, Git metadata authorization, and cleanup |
| [ADR-0040](./ADR-0040-auto-review-multi-baseline.md) | Auto Review multi-baseline support contract |
| [ADR-0041](./ADR-0041-additional-root-workspace-search.md) | Additional-root workspace search: plugin channel and structural gating |
| [ADR-0042](./ADR-0042-additional-root-row-context-menus.md) | Additional-root Files row context menus and viewer dimming |
| [ADR-0043](./ADR-0043-additional-root-preview-navigator-search.md) | Workspace search in the preview navigator tree |
| [ADR-0044](./ADR-0044-sidebar-footer-row-alignment-and-coexistence.md) | Sidebar footer entry geometry and slot coexistence |
| [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md) | Worktree cleanup UI and stale-row convergence |
| [ADR-0046](./ADR-0046-files-header-rootswitch-shrink-priority.md) | Files header RootSwitcher narrow-width shrink order |
| [ADR-0048](./ADR-0048-credential-broker.md) | Local credential broker under a separate OS account |
| [ADR-0049](./ADR-0049-ssh-custody-modes.md) | Three SSH custody modes |
| [ADR-0050](./ADR-0050-add-affordance-and-wizard-kit.md) | Single add button and wizard kit for remote registration |
| [ADR-0051](./ADR-0051-ssh-stream-psk-boringssl-fallback.md) | BoringSSL PSK fallback for forwarded SSH streams |
| [ADR-0052](./ADR-0052-provider-file-browsing.md) | Provider-dispatched file tree browsing |
| [ADR-0053](./ADR-0053-provider-remote-file-preview.md) | Provider-dispatched remote file preview |
| [ADR-0054](./ADR-0054-remote-file-browsing-parity.md) | SSH remote Files browsing parity |
| [ADR-0055](./ADR-0055-merged-workspace-file-opt-ins.md) | Merge four stable-path assertions into one workspace file features switch |
| [ADR-0056](./ADR-0056-windows-ssh-initiator.md) | Native Windows Host SSH initiator |

Status and supersession follow each ADR's Status section. A numbering gap means the ID was not used and is never reused. Decision discussion in historical plans, reviews, and large evidence stays as written and is not migrated into ADR bodies.

## Maintenance

- New decisions use `.agent/templates/adr.md` and schema v1; accepted ADRs are not rewritten, and later changes use `amends` / `superseded_by`.
- One decision per file; an ADR does not carry current implementation detail, which links to plans, architecture, or contracts.
- Chinese is canonical; ADRs do not require an English peer.
- Run `pnpm docs:check` after changes.
