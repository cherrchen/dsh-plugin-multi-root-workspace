---
schema: 1
id: index-docs-guide
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: d79ff799c526ce5fce9bf47804c3c0b87b7de1389cf0923658d0a7f6099f003b
---

# User guide

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory is for people using the plugin. It fills in the "why" and the precise semantics that the README omits. Task-by-task instructions live under [`user/`](./user/README.md); installation, the support matrix, and composition changes are in the [installation guide](./installation.md).

## Document index

- [Installation, support matrix, and composition](./installation.md): four install sources, the exact support matrix, `allowBuilds`, and composition changes.
- [Feature guides](./user/README.md): task-oriented instructions by feature.
- [`/workspace-folders` command and alias](./user/workspace-command.md): command, alias, root management, and refresh semantics.
- [Access levels and root limits](./user/access-levels.md): three-state access, per-tool caps, and the Full-access boundary.
- [Additional-root Skills](./user/additional-root-skills.md): discovery, namespacing, per-root and global switches.
- [Worktree root suggestions](./user/worktree-suggestions.md): activation gate, prompts, confirmation, and cleanup.
- [Auto Review adaptation](./user/auto-review.md): experimental switch and review context.
- [SSH remote environments: connections, bindings, tools](./user/ssh-remote-overview.md) and [Files capabilities](./user/ssh-remote-files.md).
- [UI entries](./user/ui-entries.md): sidebar, hero row, workspace menu, and Files tab.
- [Model-facing behavior](./user/model-context.md): topology, instructions, and Skills visible to the model.
- OPS compatibility (experimental, off by default): the single source for its current scope and indefinitely deferred list is [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md); user-visible limits are in the root README OPS section.

## Maintenance

- A user-visible behavior change updates the matching guide in the same change; never copy requirements, contracts, or ADR bodies into a guide.
- A guide states prerequisites, procedure, visible result, and limitations; mark unverified platforms or combinations explicitly.
- Chinese is canonical; `guide` and `index` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
- Run `pnpm docs:check` after changes.
