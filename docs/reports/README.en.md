---
schema: 1
id: index-docs-reports
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: ac62222862754c350e88eeb43b780aa14ea80f5a8ad1d96b25a428bf8a64ca4e
---

# Reports

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds point-in-time verification results and evidence reports: one run, one baseline, one set of environments. A report records what was actually observed at that time. It does not own current behavior contracts and never turns one passing run into a permanent commitment.

## Document index

- [2026-12-12 Stage 5C.2 Final Closure](./2026-12-12-stage-5c2-final-closure.md): three-state grants, HMR, transaction/migration recovery, Native authority-loss withdrawal, PTY, TUI and dual-distribution equivalence; the Web+TUI chain is BLOCKED and platform items remain unverified.
- [2026-12-12 Stage 5C.2 Safety Gate Revalidation](./2026-12-12-stage-5c2-safety-gate-revalidation.md): pre-COMMIT rollback, stale-generation refusal, takeover barrier, Enhanced policy-exception fail-closed, provider-composition brand gate, and separated Web/TUI verification.
- [2026-12-12 Engineering resource governance closure](./2026-12-12-engineering-resource-governance-closure.md): comprehensive remediation, before/after measurements, negative and platform evidence, candidate baselines, and readiness.
- [2026-12-11 Engineering resource governance: implementation, resource comparison, and acceptance](./2026-12-11-engineering-resource-governance.md): the shared concurrency policy, build/declaration stages, test groups, coverage merge, artifact reuse, before/after resources, and full acceptance results.
- [2026-12-11 Stage 5C.2 production integration PoC verification report](./2026-12-11-stage-5c2-production-integration.md): self-contained Core, single artifact/dual modes, dual distribution, real Host/tools/TUI, identity/fork/migration, limitations, and Stage 5D readiness.
- [2026-12-08 Stage 4.5 final closure and Target Architecture Design readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md): audit recheck, ADR acceptance scope, plan closure, AGENTS policy ratchet, final gates, AS-IS baseline, and debt/platform/Worktree inputs.
- [2026-12-08 AGENTS.md rebaseline and ADR schema governance: unified remediation report](./2026-12-08-agents-adr-governance-consolidation.md): AGENTS budget and gate, 55-ADR migration, Decision Register, semantic audit, and verification results.
- [2026-12-08 rebaseline closure and legacy cleanup: stage acceptance report](./2026-12-08-rebaseline-closure-acceptance.md): AS-IS baseline, archiving/plan closure/note migration, verification results, and Target Architecture entry conditions.
- [2026-12-08 plan closure batch: Windows initiator, personal store, WSL, and remote Files](./2026-12-08-plan-closure-batch.md): completion status, evidence, and remaining limitations for four released plan groups.
- [2026-12-08 legacy disposition inventory (Stage 4.5)](./2026-12-08-legacy-disposition-inventory.md): classification, replacement owners, residual knowledge, inbound references, and recommended disposition for 175 legacy entries; deletion and archiving await maintainer authorization.
- [2026-12-08 verification rebaseline: test inventory, coverage, and evidence matrix](./2026-12-08-verification-baseline.md): repository-wide test inventory, contract verification map, coverage baseline, platform/compatibility/artifact evidence, import-graph gate, and remaining risks; accepted by the maintainer after the P3 recheck (2026-12-08); coverage gates, the Node 26 lane, and Agent output are in place.
- [2026-12-08 technical reference rebaseline: delivery record and acceptance result](./2026-12-08-technical-reference-rebaseline.md): TCR-001–013 delivery; the external audit and recheck findings are remediated; maintainer recheck accepted on 2026-12-08; closure report.
- [2026-12-08 domain and contract rebaseline: delivery record and acceptance result](./2026-12-08-domain-contract-rebaseline.md): DCR-001–08 delivery, G-DCR-01–05 self-check, limitations, and the maintainer acceptance result.
- [2026-12-08 documentation rebaseline: batches and audit map](./2026-12-08-documentation-rebaseline.md): completed v2 work, old-to-new mapping, verification results, and open items.
- [2026-12-08 documentation semantic-audit fixes](./2026-12-08-documentation-semantic-audit-fixes.md): where each of the 48 AUD findings was revised, plus limitations.

Historical verification evidence lives in `docs/reviews/`, `docs/reference/`, and historical plans, preserved as written for provenance. New verification batches use the `report` template and are written here.

## Maintenance

- Report filenames start with the execution date; `baseline` must be a real 40-character commit SHA; `result` is `pass` / `pass-with-limitations` / `fail` / `blocked` / `not-run`.
- Scope, environment, results, and unverified items are separate sections; one partial pass never represents full platform support.
- A report is a historical record and is not updated with current code; later changes use a new report or a contract revision.
- Run `pnpm docs:check` after changes.
