---
schema: 1
id: index-docs-decisions
type: index
status: current
lang: en
date: 2026-12-12
source_sha256: bc9c8128d0e6ea1256fb9f53f2159988eadb68e63743186cf2d063bcbde3f1ff
---

# Architecture Decision Records

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds architecture and engineering decisions: context, decision, alternatives, and consequences. An ADR records why a choice was made; it does not describe the complete current implementation. Current behavior is owned by requirements, architecture, and contracts. Accepted ADR bodies are historical and are not rewritten as code evolves; later changes use `amends` / `supersedes`.

This page is also the domain-organized Decision Register. It is navigation and relation indexing only; status and relations are owned by each ADR's frontmatter, and decision text is not duplicated here.

## Document index

### Authorization, roots, and Registry

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0001](./ADR-0001-provider-replacement-scope.md) | accepted | amended_by 0017,0058 | Replace only the `fs-sandbox` and `sandbox` provider rows; bash/PTY take roots through `ctx.sandbox` |
| [ADR-0002](./ADR-0002-upstream-coupling-policy.md) | accepted | amended_by 0009,0064 | Package-entry imports only, exact pins, upgrade smoke; no deep imports or range promises |
| [ADR-0004](./ADR-0004-root-registry-persistence-and-validation.md) | accepted | amended_by 0014,0027,0028,0060,0061 | Root registry persistence, validation semantics, and reclassification before mutation |
| [ADR-0007](./ADR-0007-registry-authority-lease.md) | accepted | amended_by 0025,0028,0061 | Cross-process Registry Authority Lease: one storage owner, kernel lease, teardown order |
| [ADR-0008](./ADR-0008-panel-session-derived-authority.md) | accepted | amends 0005 | Panel RPC derives the primary root from a live host session, never a client-named root |
| [ADR-0012](./ADR-0012-session-origin-and-effective-cwd.md) | accepted | amended_by 0017 | Session origin separated from the effective working directory |
| [ADR-0013](./ADR-0013-per-root-and-per-tool-access.md) | accepted | amended_by 0017,0036,0059 | Per-root access levels and per-tool write caps |
| [ADR-0014](./ADR-0014-root-limit-and-provider-conflict.md) | accepted | amends 0004; amended_by 0027,0058,0065 | Additional-root limit, provider brand gate, and fail-closed conflict detection |
| [ADR-0017](./ADR-0017-three-state-root-access-and-sandbox-modes.md) | accepted | amends 0001,0003,0012,0013; amended_by 0027,0036,0059 | Three-state root access and cross-SandboxMode execution consistency |
| [ADR-0024](./ADR-0024-registry-operation-admission.md) | accepted | amended_by 0025,0035,0061,0062 | Registry operation admission and revocation ordering |
| [ADR-0025](./ADR-0025-shared-registry-authority.md) | accepted | amends 0007,0024; amended_by 0026,0035,0061 | Shared Registry authority across hosts |
| [ADR-0026](./ADR-0026-registry-background-recovery.md) | accepted | amends 0025 | Registry authority background recovery and diagnostics |
| [ADR-0027](./ADR-0027-revive-target-and-protected-paths.md) | accepted | amends 0004,0014,0017; amended_by 0028 | Revive never changes the grant target; protected-directory registration boundary |
| [ADR-0028](./ADR-0028-upstream-primary-identity-and-shared-only-registry.md) | accepted | amends 0004,0007,0027; amended_by 0060 | Primary identity follows the upstream spelling; shared-only Registry |
| [ADR-0035](./ADR-0035-unadmitted-confined-spawn.md) | accepted | amends 0024,0025 | Unadmitted confined spawn: mint ledger and external-service admission |
| [ADR-0036](./ADR-0036-approved-escalation-override.md) | accepted | amends 0013,0017 | Approved one-shot Full-access escalation overrides read-only roots and per-tool caps |

### Compatibility and adaptation

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0003](./ADR-0003-dialect-grant-widening.md) | accepted | amended_by 0017 | Dialect grants use observed cloning, structural recognition, and fail-loud on mismatch |
| [ADR-0009](./ADR-0009-dsh-compat-contract.md) | accepted | amends 0002; amended_by 0064 | DSH compatibility becomes a code contract: exact allowlist, startup gate, `src/compat/` adapters |

### Agent context

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0010](./ADR-0010-additional-root-instruction-scope.md) | accepted | none | Additional-root instructions are user messages, top-level and nested, with a shared budget and explicit revocation |
| [ADR-0011](./ADR-0011-multi-root-workspace-consumers.md) | accepted | amended_by 0015,0016 | LSP, Windows ACL, and the file tree share the multi-root scope |
| [ADR-0023](./ADR-0023-multi-root-skill-discovery-and-invocation.md) | accepted | none | Additional-root Skill discovery, namespacing, and on-demand invocation |

### Files and client UI

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0005](./ADR-0005-out-of-tree-client-transport.md) | accepted | amended_by 0006,0008,0063 | Out-of-tree client transport: Connection RPC + `sidebar.footer.action` |
| [ADR-0006](./ADR-0006-client-ui-host-tokens.md) | accepted | amends 0005; amended_by 0044 | Client UI mirrors host native styling with host tokens and zero literal colors |
| [ADR-0015](./ADR-0015-files-tab-plugin-owned-browsing.md) | accepted | amends 0011; amended_by 0016 | Files-tab root selector and plugin-owned portal rendering |
| [ADR-0016](./ADR-0016-files-tab-native-tree-fork.md) | accepted | amends 0011,0015 | Additional-root tree is a byte-for-byte fork of the upstream Files tree |
| [ADR-0037](./ADR-0037-conversation-hero-workspace-folders-entry.md) | accepted | none | Workspace Folders entry on the new-session Hero row |
| [ADR-0038](./ADR-0038-workspace-menu-folders-dialog.md) | accepted | none | Workspace context menu reuses the Workspace Folders dialog |
| [ADR-0041](./ADR-0041-additional-root-workspace-search.md) | accepted | amended_by 0043 | Additional-root workspace search: plugin channel endpoints and structural gating |
| [ADR-0042](./ADR-0042-additional-root-row-context-menus.md) | accepted | none | Additional-root Files row context menus and viewer dimming |
| [ADR-0043](./ADR-0043-additional-root-preview-navigator-search.md) | accepted | amends 0041 | Workspace search in the additional-root preview navigator |
| [ADR-0044](./ADR-0044-sidebar-footer-row-alignment-and-coexistence.md) | accepted | amends 0006 | Sidebar footer entry host-row geometry and same-slot coexistence |
| [ADR-0046](./ADR-0046-files-header-rootswitch-shrink-priority.md) | accepted | none | Files-header RootSwitcher narrow-width shrink priority |
| [ADR-0050](./ADR-0050-add-affordance-and-wizard-kit.md) | accepted | none | Workspace panel “Add” collapses to one button; a wizard kit carries remote registration |

### Worktree

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0039](./ADR-0039-worktree-aware-root-suggestions.md) | accepted | amended_by 0045 | Worktree-aware additional-root suggestions, Git metadata authorization, and deletion lifecycle |
| [ADR-0045](./ADR-0045-worktree-cleanup-panel-ui.md) | accepted | amends 0039 | Workspace Folders panel Worktree cleanup UI and invalid-row convergence |

### SSH and remote

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0030](./ADR-0030-environment-and-root-identity.md) | accepted | none | Local and remote roots inside one Session |
| [ADR-0031](./ADR-0031-filesystem-routing.md) | accepted | none | One filesystem entry with in-environment dispatch |
| [ADR-0032](./ADR-0032-upstream-ssh-backend.md) | accepted | none | Use the official DSH SSH composition as each POSIX environment's backend |
| [ADR-0033](./ADR-0033-remote-command-and-sandbox.md) | accepted | none | Explicit remote build environment and the isolation that can be promised |
| [ADR-0034](./ADR-0034-binary-transfer.md) | accepted | none | Cross-environment copy of source and binary artifacts |
| [ADR-0048](./ADR-0048-credential-broker.md) | accepted | none | Host SSH credentials in a separate OS account |
| [ADR-0049](./ADR-0049-ssh-custody-modes.md) | accepted | none | Three SSH credential custody modes |
| [ADR-0051](./ADR-0051-ssh-stream-psk-boringssl-fallback.md) | accepted | none | BoringSSL PSK suite fallback for forwarded SSH streams |
| [ADR-0052](./ADR-0052-provider-file-browsing.md) | accepted | amended_by 0054 | Provider-dispatched file-tree browsing |
| [ADR-0053](./ADR-0053-provider-remote-file-preview.md) | accepted | amended_by 0054 | Provider-dispatched remote file preview |
| [ADR-0054](./ADR-0054-remote-file-browsing-parity.md) | accepted | amends 0052, 0053 | SSH remote Files browsing parity |
| [ADR-0055](./ADR-0055-merged-workspace-file-opt-ins.md) | accepted | none | SSH bindings merge four stable-path assertions into one Workspace file features switch |
| [ADR-0056](./ADR-0056-windows-ssh-initiator.md) | accepted | none | Native Windows Host SSH initiator |

### Auto Review

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0021](./ADR-0021-auto-review-context-companion.md) | accepted | amended_by 0022,0040 | Optional Auto Review fork and current multi-root context |
| [ADR-0022](./ADR-0022-auto-review-loader-entry.md) | accepted | amends 0021; amended_by 0040 | Optional in-package Auto Review loader entry |
| [ADR-0040](./ADR-0040-auto-review-multi-baseline.md) | accepted | amends 0021,0022 | Auto Review multi-baseline support contract |

### OPS

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0029](./ADR-0029-ops-file-authorization-and-activity-adapter.md) | accepted | none | OPS file-write fallback, unified authorization bridge, and additional-root file activity adapter; default off and version-scoped |

### Platform and Windows security

| ADR | Status | Relations | Decision |
| --- | --- | --- | --- |
| [ADR-0018](./ADR-0018-windows-ambient-write-denial.md) | rejected | none | Windows Full-access partial write denial (disproved by native regression) |
| [ADR-0019](./ADR-0019-windows-token-attributes-and-conditional-acls.md) | superseded | superseded_by 0020 | Windows token security attributes and conditional deny ACLs (write denial not achieved) |
| [ADR-0020](./ADR-0020-windows-normal-deny-groups.md) | accepted | supersedes 0019 | Windows normal deny-only groups and partial write denial |

### Stage 5D target architecture (2026-12-12)

ADR-0057–0075 (19 accepted) are mapped by domain in the [Stage 5D decision map](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md); this page does not duplicate them.

**Retrospective acceptance scope (2026-12-08).** ADR-0048 and ADR-0052–ADR-0056 were Proposed and are retrospectively accepted on implementation and release evidence; bodies are unchanged. Scope follows each ADR status note: ADR-0048's broker has live evidence, but the public build only offers personal custody; team/hardened/broker tiers stay disabled and unshipped. ADR-0052–ADR-0055 shipped on the `v0.1.25` line; ADR-0054's native Desktop save dialog is untested. ADR-0056 shipped on `v0.1.26` but stays experimental, default-off, matrix `NOT_RUN`. ADR-0029's acceptance is limited to the default-off experimental fallback and Phase A live; its earlier "remains unaccepted" sentence is Proposed-era history.

## Maintenance

- New decisions use `.agent/templates/adr.md` and schema v1; accepted ADR bodies are not rewritten; use `amends` / `superseded_by`.
- One decision per file; an ADR does not own current implementation description; link plans, architecture, or contracts for detail.
- The Decision Register is domain navigation and relation indexing only; status, relations, and decision text are owned by the ADR and are not duplicated here.
- ADRs that were implemented while still marked Proposed were retrospectively accepted on 2026-12-08 (ADR-0048, ADR-0052–ADR-0056); each ADR's status note preserves the original Proposed date and the implementation/release evidence.
- Chinese is canonical; ADRs do not require an English peer.
- Run `pnpm docs:check` after changes.
