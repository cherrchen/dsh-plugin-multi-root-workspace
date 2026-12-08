---
schema: 1
id: index-docs-contracts
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 1a97807ba8fba743ae10af4c67d255a7d8b48cb05e7a8caa81014d73fad5d237
---

# Contracts

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory holds stable behavior contracts and their executable verification maps. Each contract identifies an observable invariant with `INV-*` and records implementation, test entry points, and evidence status in the verification map. A contract states how the system must always behave; it does not describe plans, target designs, or historical trade-offs. Those belong in `docs/decisions/`.

## Document index

- [Local authorization contract](./local-authorization.md): identity of the primary and additional roots, three-state access, per-tool write caps, the fs fence, kernel sandboxes, the Full-access negative boundary, and protected paths.

Contracts not yet migrated (for example Auto Review, OPS, and client UI) are still carried by historical requirements/architecture documents, ADRs, and user guides. New contracts are established capability by capability and never duplicate the same fact.

## Maintenance

- Read the [Documentation Skill](../../.agent/skills/documentation/SKILL.md) and `.agent/docs-policy/schema.json` before adding or changing a contract.
- Every `INV-*` must be unique, and the verification table header is fixed: ID | Behavior assertion | Implementation | Test entry | Evidence status.
- Implementation and test entries use repository-relative links, and every referenced file must exist.
- Evidence status is `verified` / `partial` / `unverified` / `not-applicable`. Mark anything not actually run, or only partly covered by platform, as `partial` and state the limitation.
- Run `pnpm docs:check` for structure; contract semantics still require human review.
