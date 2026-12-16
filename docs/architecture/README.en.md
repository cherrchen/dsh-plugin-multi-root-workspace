---
schema: 1
id: index-docs-architecture
type: index
status: current
lang: en
date: 2026-12-16
source_sha256: 36a655bf68031bcfd2de5d4e8707f23a4f72e047e7e7239728f67ed8d3b45a00
---

# Architecture

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory describes the responsibilities, components, data flow, lifecycle, and failure boundaries of the current implementation. Architecture describes what exists now. It does not hold future designs, plans, or historical trade-offs, and an unimplemented proposal must never be written as current structure.

## Document index

- [Local multi-root workspace](./local-workspace.md): provider replacement, scope, registry, consumers, and failure boundaries.
- [Domain and application core (S6-1)](./domain-application-core.md): pure domain identity/geometry/access/capability rules, application ports, root-management use cases, and view projection.
- [Authority and storage (S6-2)](./authority-storage.md): SQLite transactions/receipts/recovery, platform lease and physical identity, authenticated IPC, Owner/Follower, and migration/Profile foundations in private packages; not yet wired into production entry points.
- [Registry authority service](./registry-authority-service.md): shared storage across hosts, IPC, takeover, and failure handling.
- [Files browsing providers](./file-browsing-providers.md): local additional-root and SSH remote file trees, preview, search, and download.
- [SSH remote environments](./remote-environments.md): remote control plane, connections/bindings, tools, Files, and the Windows initiator.
- [Remote file preview](./remote-file-preview.md): provider-dispatched read-only preview, resource addresses, and the read pipeline.
- [Historical archive index](../reference/historical-archive.md): fixed-commit entry points for the MVP-era architecture, requirements, and development documents; no longer authoritative.

The detailed remote control-plane protocol and historical deployment evidence remain in reference documents and ADRs; the current implementation structure follows the architecture documents above and the `src/remote/` sources.

## Maintenance

- Keep current structure separate from historical or future design; move superseded designs into a historical document or ADR instead of leaving them side by side.
- Name the source entry for every component; data flow and lifecycle must map to actual code.
- Give failure and security boundaries their own section covering refusal, degradation, and unprovable cases.
- Use relative links for source or test references, and every path must exist.
- Run `pnpm docs:check` after changes.
