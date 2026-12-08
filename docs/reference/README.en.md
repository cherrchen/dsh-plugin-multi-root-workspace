---
schema: 1
id: index-docs-reference
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 8d6f1fb0717f61be9595877d75089afc44f2141726392c067af6c6f5f7081e8c
---

# Reference

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds stable technical facts: protocols, APIs, schemas, upstream version reviews, deployment manifests, and reproducible evidence entry points. Reference documents describe what is true; they do not hold proposals, plans, or unsettled ideas.

## Document index

- [Domain model](./domain-model.md): Workspace identity, Session origin, local root registration/grant/membership/deny boundaries, Registry authority, and the local/remote root boundary.
- [DSH 0.2.1 migration review](./dsh-0.2.1-migration.md): interfaces, security invariants, and Worktree constraints of the upstream tags.
- [DSH 0.2.2 migration review](./dsh-0.2.2-migration.md): interfaces and security contracts from `0.2.1-rc.4` through `0.2.2`.
- [DSH 0.2.3 migration review](./dsh-0.2.3-migration.md): the `0.2.3` line's interfaces, client re-sync, and tool registry changes.
- [Upstream Workspace research](./multi-root-workspace-research.md): a historical snapshot of the official Workspace / Sandbox / plugin system.
- [Multi-environment baseline](./multi-environment-baseline.md): G0 evidence entry points, tool seams, and SSH compatibility check points.
- [Multi-environment control plane](./multi-environment-control-plane.md): deployment manifests, remote record domains, IPC, and rejection codes.
- [SSH remote environment reference](./ssh-remote-environments.md): configuration, personal store, legacy profiles, and diagnostics.
- [Additional-root Skills seams](./multi-root-skills-seams.md): Session, native ID, Effective CWD, and Settings seams.
- [Auto Review compatibility](./auto-review-compatibility.md), [Auto Review 0.2.2 migration](./auto-review-0.2.2-migration.md): version seams for the review context.

The remaining `.json` / `.txt` / `.patch` files are historical evidence and probe artifacts, preserved as written; they are not current behavior contracts.

## Maintenance

- Record only confirmed, reviewable facts; proposals and future designs belong in plans or ADRs.
- A version review states its applicable range, source, and verification method; outdated conclusions are marked historical.
- Large evidence does not enter narrative prose; link the file and state its limitations.
- Run `pnpm docs:check` after changes.
