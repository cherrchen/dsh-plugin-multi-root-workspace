---
schema: 1
id: index-docs-development
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 741c9b02bc31bccbfbf8ca413829687005683c0515d02a2d7a48ab14c759c0ba
---

# Development

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory holds development, testing, build, and release procedures. It answers how to work in this repository and does not repeat requirements, architecture, contracts, or historical decisions.

## Document index

- [Plugin development workflow (detailed version)](./plugin-development-workflow.md): environment, toolchain, build, test, smoke, runtime support matrix, and upstream upgrade flow; retained as an immutable detailed historical reference and as the baseline for an external old/new consistency audit.
- [Release workflow](./release-workflow.md): release preparation, version bump, tags, npm publishing, and GitHub Release.

Current toolchain facts: pnpm `11.25.0`; TypeScript strict plus tsdown per-entry ESM; gates include oxlint, `tsc --noEmit`, vitest, smoke, packaging, third-party licenses, and documentation checks. Commands follow the workflow above and `package.json`.

## Maintenance

- A process change updates this directory and the `package.json` script descriptions in the same change; never copy command lists into other documents.
- A release change also updates `CHANGELOG.md` / `CHANGELOG.en.md` and the roadmap release index.
- Run `pnpm docs:check` after documentation changes; run the code gates through `verify:all` in `package.json`.
- Chinese is canonical; `index` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
