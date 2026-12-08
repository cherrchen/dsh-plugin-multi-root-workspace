---
schema: 1
id: index-agent-note
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 56d98d71bad7488a7dd8af7000aedb8b7adfcf1d0298036dc32af67f2bdc70ff
---

# Agent Notes

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds project knowledge a future Coding Agent is likely to rediscover at high cost. It contains only durable, non-obvious facts: no chat logs, scratchpads, temporary TODOs, or task diaries.

## Document index

Current knowledge:

- [DSH compatibility operating rules](./dsh-compat-operating-rules.md): the single support-matrix source, gated rows and tests, `confine` shape preservation, structural probes, the upgrade lane, and journey-smoke traps.

Historical measurements and point-in-time material (preserved as written; not current rules):

- [DSH compatibility contract (historical measurements)](./dsh-compat-contract.md): per-release observations from 0.1.5 → 0.2.3 and the quiet traps.
- [SSH remote binding capability checklist](./remote-binding-capability-checklist.md): the end-to-end checklist for adding a binding capability and the commonly missed spots.
- [Windows deny broker packaged child](./windows-deny-broker-packaged-child.md): the historical MSIX alias token-mismatch diagnosis; the current entry is `docs/troubleshooting/windows-deny-broker-packaged-child.md`.

## Maintenance

- New notes use `.agent/templates/note.md`; one topic per file, Chinese is canonical, and a formal note needs an English peer with a matching `source_sha256`.
- Keep current rules separate from historical measurements: preserve historical measurements as written and never refresh old hashes; write current rules as schema v1 notes.
- When knowledge duplicates a `docs/` owner, keep one home and link the owner for current protocols, configuration, or behavior.
- Run `pnpm docs:check` after changes.
