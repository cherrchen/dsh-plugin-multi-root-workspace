---
schema: 1
id: index-docs-reference
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: dbe4c6cd726bc79aa041c57ebcbd9936889854d401ac58180844fb0468d47b7e
---

# Reference

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds stable technical facts: protocols, APIs, schemas, upstream version reviews, deployment manifests, and reproducible evidence entry points. Reference documents describe what is true; they do not hold proposals, plans, or unsettled ideas.

Current technical facts are owned by the schema v1 documents below. Legacy-format documents serve only as point-in-time reviews, operational detail, or historical evidence; they no longer independently own the current support matrix, platform capabilities, or protocols.

## Document index

**Current technical facts:**

- [Domain model](./domain-model.md): Workspace identity, Session origin, local root registration/grant/membership/deny boundaries, Registry authority, and the local/remote root boundary.
- [Upstream integration seams](./upstream-integration-seams.md): classification of public APIs, internal interfaces, structural probes, forks, workarounds, and packaging contracts, plus the most dangerous drift points.
- [Compatibility matrix](./compatibility-matrix.md): 29 exact DSH releases, the 8-release SSH floor, the 14-release Auto Review joint set, development pins, capability subsets, and CI lanes.
- [Platform capabilities](./platform-capabilities.md): kernel sandboxes on macOS/Linux/Windows/WSL, the Full-access fence, SSH initiators/targets, and the evidence boundary for remote Files.
- [Persistence and migrations](./persistence-and-migrations.md): Registry domains, authority, Worktree sidecar, remote grants, personal SSH stores, versions, and migrations.
- [Protocols and interfaces](./protocols-and-interfaces.md): Registry IPC, panel RPC, Workspace Files, Remote Files, SSH Helper, SFTP, remote-2, and the manifest.
- [Configuration](./configuration.md): loader keys, defaults, live Settings, precedence, hidden/experimental fields, and failure behavior.
- [Implementation dependencies](./implementation-dependencies.md): build faces, module dependency graph, actual cycles, forbidden graphs, security-critical paths, and technical debt.
- [Engineering resource governance](./engineering-resource-governance.md): task registry, shared resource policy, process and evidence lifecycle, artifact reuse, measurement, and baseline gates.
- [Stage 6 engineering foundation](./stage-6-engineering-foundation.md): private workspace, package dependency graph, coverage mapping, independent acceptance evidence, historical-tree tracing, and the exact matrix.

**Point-in-time reviews and operational references:**

- [DSH 0.2.1 migration review](./dsh-0.2.1-migration.md), [0.2.2](./dsh-0.2.2-migration.md), [0.2.3](./dsh-0.2.3-migration.md): interface and security reviews for each upstream tag; the current support range is owned by the [compatibility matrix](./compatibility-matrix.md).
- [Multi-environment baseline](./multi-environment-baseline.md): G0 evidence entry points, tool seams, and SSH compatibility check points.
- [Auto Review 0.2.2 migration](./auto-review-0.2.2-migration.md): version seams for the review context.
- [Historical archive index](./historical-archive.md): old SSH reference, control plane, Skills seams, Auto Review compatibility, upstream research, and old requirements/architecture/development/guides archived in Stage 4.5; includes fixed-commit retrieval and retained historical ledgers.
- ADR history appendices: detailed evidence, implementation, and revision history for oversized ADRs; the ADR body remains the decision source. [ADR-0009](./adr-0009-history.md), [ADR-0017](./adr-0017-amendments.md), [ADR-0023](./adr-0023-details.md), [ADR-0029](./adr-0029-details.md) ([implementation](./adr-0029-implementation.md), [review](./adr-0029-review.md)), [ADR-0039](./adr-0039-lifecycle.md) ([security](./adr-0039-security.md), [UI](./adr-0039-ui.md), [evidence](./adr-0039-evidence.md), [history](./adr-0039-history.md)), [ADR-0043](./adr-0043-investigation.md), [ADR-0044](./adr-0044-geometry.md), [ADR-0056](./adr-0056-upstream.md) ([implementation](./adr-0056-implementation.md)).

The remaining `.json` / `.txt` / `.patch` files are historical evidence and probe artifacts, preserved as written; they are not current behavior contracts.

## Maintenance

- Record only confirmed, reviewable facts; proposals and future designs belong in plans or ADRs.
- A version review states its applicable range, source, and verification method; outdated conclusions are marked historical.
- Large evidence does not enter narrative prose; link the file and state its limitations.
- One fact has one owner; new references cross-link contracts and architecture instead of copying their prose.
- Run `pnpm docs:check` after changes.
