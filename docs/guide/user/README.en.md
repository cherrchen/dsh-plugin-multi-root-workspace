---
schema: 1
id: index-docs-guide-user
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: ce00fa0a7c94cbadd3bd2eb7e90e93940fa176276f6e5bfac2d3107697a3d525
---

# User guides (by feature)

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

User-facing how-to guides: each page covers one feature — what it solves, how to use it, and what limits apply. Installation steps live in the [installation guide](../installation.md) and are not repeated here.

## Document index

- [Command: managing additional roots](./workspace-command.en.md)
- [Access levels](./access-levels.en.md)
- [Additional-root Skills](./additional-root-skills.en.md)
- [Worktree root suggestions](./worktree-suggestions.en.md)
- [Auto Review with multiple roots](./auto-review.en.md)
- [UI entries and the Files tab](./ui-entries.en.md)
- [Model context](./model-context.en.md)
- [Personal SSH remote environments: connections, bindings, tools (experimental)](./ssh-remote-overview.en.md)
- [Personal SSH remote environments: Files capabilities (experimental)](./ssh-remote-files.en.md)
- [Historical archive index](../../reference/historical-archive.md): archived items such as the old detailed SSH guide.

## Maintenance

- One page covers one feature; keep prerequisites, procedure, visible result, and limitations separate.
- A user-visible behavior change updates the matching page; never copy requirements, contracts, or ADR bodies.
- Chinese is canonical; `guide` and `index` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
- Run `pnpm docs:check` after changes.
