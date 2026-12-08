---
schema: 1
id: index-docs-architecture
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 834c73386113bb78a01f345157a7e94f4e5c39e81c37f3181d9e77f5d72b4329
---

# Architecture

[中文](./README.md) ｜ [English](./README.en.md)

[中文](./README.md)

## Purpose

This directory describes the responsibilities, components, data flow, lifecycle, and failure boundaries of the current implementation. Architecture describes what exists now. It does not hold future designs, plans, or historical trade-offs, and an unimplemented proposal must never be written as current structure.

## Document index

- [Local multi-root workspace](./local-workspace.md): provider replacement, scope, registry, consumers, and failure boundaries.
- [Registry authority service](./registry-authority-service.md): shared storage across hosts, IPC, takeover, and failure handling.
- [Files browsing providers](./file-browsing-providers.md): local additional-root and SSH remote file trees, preview, search, and download.
- [SSH remote environments](./remote-environments.md): remote control plane, connections/bindings, tools, Files, and the Windows initiator.
- [Remote file preview](./remote-file-preview.md): provider-dispatched read-only preview, resource addresses, and the read pipeline.
- [Historical architecture document (no longer authoritative)](./multi-root-workspace.md): MVP-era design, alternatives, and detailed rationale; retained as immutable legacy historical material and as the baseline for an external old/new consistency audit.

The detailed remote control-plane protocol and historical deployment evidence remain in reference documents and ADRs; the current implementation structure follows the architecture documents above and the `src/remote/` sources.

## Maintenance

- Keep current structure separate from historical or future design; move superseded designs into a historical document or ADR instead of leaving them side by side.
- Name the source entry for every component; data flow and lifecycle must map to actual code.
- Give failure and security boundaries their own section covering refusal, degradation, and unprovable cases.
- Use relative links for source or test references, and every path must exist.
- Run `pnpm docs:check` after changes.
