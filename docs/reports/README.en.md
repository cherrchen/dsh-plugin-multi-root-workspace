---
schema: 1
id: index-docs-reports
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 747cee5ef91f289109b3064c86a83b2f54bcc7edfa334aa8cadf38261e2afab6
---

# Reports

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds point-in-time verification results and evidence reports: one run, one baseline, one set of environments. A report records what was actually observed at that time. It does not own current behavior contracts and never turns one passing run into a permanent commitment.

## Document index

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
