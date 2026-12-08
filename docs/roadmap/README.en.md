---
schema: 1
id: index-docs-roadmap
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: cbc56d9d5f1b2850bc2cd5630caf9823dbf8f93f66754ed16dad99d7408c62ba
---

# Roadmap

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory holds cross-phase direction, milestone state, and the release index. The roadmap answers where the project is and what comes next. It does not repeat execution detail from individual plans or copy historical evidence from completed work.

## Document index

- [Current roadmap](./current.md): current milestones, future direction, dependencies and risks, release index.

## Maintenance

- Milestone IDs use `RM-NNNN` and are unique within one roadmap document.
- The current-milestone table header is fixed: ID | Phase | Status | Priority | Plan | Evidence or next step.
- A completed milestone must link to an actual plan, and the plan status must agree with the milestone status.
- Detailed release evidence remains in the historical progress ledger and `CHANGELOG.md`; the roadmap keeps only the current judgment and links.
- Run `pnpm docs:check` after changes.
