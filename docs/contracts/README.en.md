---
schema: 1
id: index-docs-contracts
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 31d7438de4f484e09af45f06887ea8eb53cfa61ac78e021bcd9c63141c74b94c
---

# Contracts

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds stable behavior contracts and their executable verification maps. Each contract identifies an observable invariant with `INV-*` and records implementation, test entry points, and evidence status in the verification map. A contract states how the system must always behave; it does not describe plans, target designs, or historical trade-offs. Those belong in `docs/decisions/`.

## Document index

- [Local authorization contract](./local-authorization.md): identity of the primary and additional roots, three-state access, per-tool write caps, the fs fence, kernel sandboxes, the Full-access negative boundary, and protected paths.
- [Root registry contract](./root-registry.md): persistence, validation, state classification, mutation ordering, multi-Host authority, and the command/panel shared validation.
- [Agent context contract](./agent-context.md): topology snapshot, instruction delivery and withdrawal, Skills namespaces, and LSP routing.
- [Files browsing contract](./files-browsing.md): node identity, local takeover, remote browsing/preview/search/download, and the invalidation split.
- [SSH remote contract](./remote-environments.md): switch and mounting, personal credential boundary, admission, copy/exec, and the Windows initiator.
- [Worktree contract](./worktree.md): read-only discovery, candidate ownership, explicit registration, prompt lifecycle, main-checkout authorization, and dedicated cleanup.
- [Auto Review contract](./auto-review.md): default-off activation, the exact joint contract, read-only context, reviewer instruction isolation, and fallback.
- [OPS compatibility contract](./ops-compatibility.md): default-off activation, version scope, conservative refusals, execution-protection lifecycle, and deferred scope.
- [Engineering resource governance contract](./engineering-resource-governance.md): task registration, shared budgets, bounded processing, owned process cleanup, evidence identity, and baseline acceptance.

The stable client-interaction invariants are owned by the root registry contract (panel authority and endpoint shapes) and the Files browsing contract (takeover and invalidation); the remaining UI entry, width, and localization details belong to architecture, ADRs, and user guides. Session/Workspace identity is owned by the local authorization contract and the domain model, and compatibility by INV-LOCAL-008 / INV-REMOTE-003 plus the reference documents.

## Maintenance

- Read the [Documentation Skill](../../.agent/skills/documentation/SKILL.md) and `.agent/docs-policy/schema.json` before adding or changing a contract.
- Every `INV-*` must be unique, and the verification table header is fixed: ID | Behavior assertion | Implementation | Test entry | Evidence status.
- A requirement may be guaranteed jointly by several contracts from different angles; each contract owns only its own invariants, the requirement table lists the applicable contracts, and the same rule is never copied into multiple contracts.
- Implementation and test entries use repository-relative links, and every referenced file must exist.
- Evidence status is `verified` / `partial` / `unverified` / `not-applicable`. Mark anything not actually run, or only partly covered by platform, as `partial` and state the limitation.
- Run `pnpm docs:check` for structure; contract semantics still require human review.
