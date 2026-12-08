---
schema: 1
id: index-docs-development
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 7d3196004083eea9701675bb823f28e25fe8db962786f092dd7f5c4e1d6c87fc
---

# Development

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds development, testing, build, and release procedures. It answers how to work in this repository and does not repeat requirements, architecture, contracts, or historical decisions.

## Document index

- [Build, test, and release gates](./build-test-release.md): current commands, build/test order, gate responsibilities, and failure handling.
- [Verification gates](./verification-gates.md): coverage thresholds, import-graph checks, Agent test output, browser suites, and CI lanes.
- [Release workflow](./release-workflow.md): release preparation, version bump, tags, npm publishing, and GitHub Release.
- [Historical archive index](../reference/historical-archive.md): fixed-commit entry point for the old development workflow; current commands, gates, and upgrade flow follow the documents above.

Current toolchain facts: pnpm `11.25.0`; TypeScript strict plus tsdown per-entry ESM; gates include oxlint, `imports:check` (source import graph and optional-peer isolation), `tsc --noEmit`, vitest, smoke, packaging, third-party licenses, and documentation checks. Commands follow the workflow above and `package.json`.

## Maintenance

- A process change updates this directory and the `package.json` script descriptions in the same change; never copy command lists into other documents.
- A release change also updates `CHANGELOG.md` / `CHANGELOG.en.md` and the roadmap release index.
- Run `pnpm docs:check` after documentation changes; run the code gates through `verify:all` in `package.json`.
- Chinese is canonical; `index` documents require an English peer whose `source_sha256` matches the Chinese LF bytes.
