---
schema: 1
id: index-docs-reports
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: abfbb43435300bdf159963cadebb9aba392a7f3ed46d76615452bd4a0f1096f9
---

# Reports

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds point-in-time verification results and evidence reports: one run, one baseline, one set of environments. A report records what was actually observed at that time. It does not own current behavior contracts and never turns one passing run into a permanent commitment.

## Document index

- [2026-12-08 domain and contract rebaseline: delivery record and pre-acceptance state](./2026-12-08-domain-contract-rebaseline.md): DCR-001–008 delivery, G-DCR-01–05 self-check, limitations, and pre-acceptance state.
- [2026-12-08 documentation rebaseline: batches and audit map](./2026-12-08-documentation-rebaseline.md): completed v2 work, old-to-new mapping, verification results, and open items.
- [2026-12-08 documentation semantic-audit fixes](./2026-12-08-documentation-semantic-audit-fixes.md): where each of the 48 AUD findings was revised, plus limitations.

Historical verification evidence lives in `docs/reviews/`, `docs/reference/`, and historical plans, preserved as written for provenance. New verification batches use the `report` template and are written here.

## Maintenance

- Report filenames start with the execution date; `baseline` must be a real 40-character commit SHA; `result` is `pass` / `pass-with-limitations` / `fail` / `blocked` / `not-run`.
- Scope, environment, results, and unverified items are separate sections; one partial pass never represents full platform support.
- A report is a historical record and is not updated with current code; later changes use a new report or a contract revision.
- Run `pnpm docs:check` after changes.
