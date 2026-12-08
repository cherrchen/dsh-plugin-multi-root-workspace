---
schema: 1
id: index-docs-development
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 67271dca34823680f00bd36ff74ed645b7514540a69fd33ef0e02927201819e8
---

# Development

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds development, testing, build, and release procedures. It answers how to work in this repository and does not repeat requirements, architecture, contracts, or historical decisions.

## Document index

- [Plugin development workflow (detailed version)](./plugin-development-workflow.md): environment, toolchain, build, test, smoke, runtime support matrix, and upstream upgrade flow; retained as a historical reference; its §3.1 coverage thresholds (statements 64 / branches 59 / functions 68 / lines 68) are superseded by [Verification gates](./verification-gates.md).
- [Verification gates](./verification-gates.md): coverage thresholds, import-graph checks, Agent test output, and the Node 26 CI lane.
- [Release workflow](./release-workflow.md): release preparation, version bump, tags, npm publishing, and GitHub Release.

Current toolchain facts: pnpm `11.25.0`; TypeScript strict plus tsdown per-entry ESM; gates include oxlint, `imports:check` (source import graph and optional-peer isolation), `tsc --noEmit`, vitest, smoke, packaging, third-party licenses, and documentation checks. Commands follow the workflow above and `package.json`.

## Maintenance

- A process change updates this directory and the `package.json` script descriptions in the same change; never copy command lists into other documents.
- A release change also updates `CHANGELOG.md` / `CHANGELOG.en.md` and the roadmap release index.
- Run `pnpm docs:check` after documentation changes; run the code gates through `verify:all` in `package.json`.
- Chinese is canonical; `index` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
