---
schema: 1
id: index-docs
type: index
status: current
lang: en
date: 2026-12-12
source_sha256: 86bfd22bd8b09bd608f685fb7e53c062dd5d86efd6ca79c127eeb62dbb23689e
---

# Project documentation

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds the project's long-lived documentation and engineering knowledge. Product identity and capability tiers live in the [product definition](./requirements/product-definition.md); this page is navigation only and does not restate normative content.

Current behavior and commitments belong in requirements / architecture / contracts. Rationale belongs in decisions. Progress and release state belong in the roadmap and CHANGELOG. Point-in-time evidence belongs in reports / reviews. Historical plans stay as written and are never restated as current facts.

## Document index

| Directory | Purpose |
| --- | --- |
| [`requirements/`](./requirements/README.md) | Product definition, capability requirements, acceptance |
| [`target/`](./target/README.md) | TO-BE specifications, separate from current contracts and architecture |
| [`architecture/`](./architecture/README.md) | Current structure, data flow, and boundaries |
| [`contracts/`](./contracts/README.md) | Stable behavior invariants (`INV-*`) and verification maps |
| [`decisions/`](./decisions/README.md) | Architecture Decision Records (historical rationale) |
| [`roadmap/`](./roadmap/README.md) | Current milestones, future direction, release index |
| [`plans/`](./plans/README.md) | Active and completed task plans |
| [`reports/`](./reports/README.md) | Point-in-time verification results and evidence |
| [`reviews/`](./reviews/) | Code, security, and external review records |
| [`development/`](./development/README.md) | Development, testing, and release procedures |
| [`guide/`](./guide/README.md) | User guides and visible limitations |
| [`reference/`](./reference/README.md) | Protocols, APIs, version facts, stable reference |
| [`troubleshooting/`](./troubleshooting/README.md) | Symptoms, diagnosis, cause, resolution |

Repository-level Coding Agent rules live in [`../AGENTS.md`](../AGENTS.md); non-obvious agent knowledge lives in [`../.agent/note/`](../.agent/note/README.md).

## Maintenance

- Read the [Documentation Skill](../.agent/skills/documentation/SKILL.md) and `.agent/docs-policy/schema.json` first, then start from the matching template.
- One fact, one owner; other documents link instead of copying.
- Keep current behavior, future design, and historical evidence separate; never present unverified content as a current commitment.
- Chinese is canonical; `index` and `guide` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
- A legacy document you edit must be migrated to schema v1 and removed from `.agent/docs-policy/legacy.json`; never refresh an old hash.
- `AGENTS.md` keeps only global constraints, safety red lines, task routing, and mandatory process; its budget and scan surface live in `.agent/docs-policy/agents.json`, with the policy floor in `.agent/docs-policy/agents-baseline.json`, enforced by `pnpm docs:check` / `pnpm agents:check`; CI also compares the baseline with the PR base. Do not evade it by merging long lines, hiding content, adding nested `AGENTS.md`, or adding scan exclusions; relaxation needs maintainer authorization recorded in the baseline.
- Run `pnpm docs:check` after changes.
