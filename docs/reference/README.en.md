---
schema: 1
id: index-docs-reference
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: b471626af06cde50c99aec3f2878c4fec506c3d632a4ec5def4bbe06ae32d52a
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

**Point-in-time reviews and operational references:**

- [DSH 0.2.1 migration review](./dsh-0.2.1-migration.md), [0.2.2](./dsh-0.2.2-migration.md), [0.2.3](./dsh-0.2.3-migration.md): interface and security reviews for each upstream tag; the current support range is owned by the [compatibility matrix](./compatibility-matrix.md).
- [SSH remote environment reference](./ssh-remote-environments.md): personal SSH configuration, storage, legacy profiles, and diagnostics; current technical facts are owned by the documents above and the [SSH contract](../contracts/remote-environments.md).
- [Multi-environment control plane](./multi-environment-control-plane.md): deployment manifests, remote record domains, IPC, and rejection codes; the team/hardened/broker parts are historical designs.
- [Multi-environment baseline](./multi-environment-baseline.md): G0 evidence entry points, tool seams, and SSH compatibility check points.
- [Additional-root Skills seams](./multi-root-skills-seams.md): Session, native ID, Effective CWD, and Settings seams.
- [Auto Review compatibility](./auto-review-compatibility.md), [Auto Review 0.2.2 migration](./auto-review-0.2.2-migration.md): version seams for the review context.
- [Upstream Workspace research](./multi-root-workspace-research.md): a historical snapshot of the official Workspace / Sandbox / plugin system.

The remaining `.json` / `.txt` / `.patch` files are historical evidence and probe artifacts, preserved as written; they are not current behavior contracts.

## Maintenance

- Record only confirmed, reviewable facts; proposals and future designs belong in plans or ADRs.
- A version review states its applicable range, source, and verification method; outdated conclusions are marked historical.
- Large evidence does not enter narrative prose; link the file and state its limitations.
- One fact has one owner; new references cross-link contracts and architecture instead of copying their prose.
- Run `pnpm docs:check` after changes.
