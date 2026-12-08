---
schema: 1
id: index-docs
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: f09f48a9b2fd1132158ed355e1a96d070bd3d3e79d8183ab871599192e17c94d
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
- `AGENTS.md` keeps only global constraints, safety red lines, task routing, and mandatory process; its budget lives in `.agent/docs-policy/agents.json` and is enforced by `pnpm docs:check` / `pnpm agents:check`. Do not evade it by merging long lines, hiding content, or adding nested `AGENTS.md`.
- Run `pnpm docs:check` after changes.
