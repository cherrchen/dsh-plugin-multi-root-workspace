---
schema: 1
id: index-docs-architecture
type: index
status: current
lang: en
date: 2026-12-22
source_sha256: c0dd00b289073890ab8b0d575071202a893c63a9d2a4daa4aaf2780d18ec7782
---

# Architecture

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory describes the responsibilities, components, data flow, lifecycle, and failure boundaries of the current implementation. Architecture describes what exists now. It does not hold future designs, plans, or historical trade-offs, and an unimplemented proposal must never be written as current structure.

## Document index

- [Local multi-root workspace](./local-workspace.md): provider replacement, scope, registry, consumers, and failure boundaries.
- [Domain and application core (S6-1)](./domain-application-core.md): pure domain identity/geometry/access/capability rules, application ports, root-management use cases, and view projection.
- [Authority and storage (S6-2)](./authority-storage.md): SQLite transactions/receipts/recovery, platform lease and physical identity, authenticated IPC, Owner/Follower, and migration/Profile foundations in private packages.
- [Managed installation and cold startup](./managed-installation.md) covers private package inspection, reservations, recovery, legacy claims and supervised launches.
- [Execution adapter (S6-3)](./execution-adapter.md): Native Plan A, Enhanced dual providers and kernel dialects, X03–X08 file effects, X09–X13 process/Agent PTY/PTC fences, and `withOperation`/CD-A09 timing in a private package.
- [Lifecycle, composition health and Host assembly (S6-4)](./lifecycle-composition.md): private-package composition health, run binding, capability gates, activation coordination, real Host wiring, per-entry refusal and LC-1 to LC-4 retirement/recovery; root production entries partially delegate per [production wiring architecture](./distribution-production-wiring.md), and formal certification remains NOT_RUN.
- [Root production entries and distribution composition wiring (S6-6A)](./distribution-production-wiring.md): root `src/production/` shared runtime, real Registry admission translation, package-backed production seams for the remaining entries, and retained compatibility adapters; local entry convergence is complete while S6-6 remains BLOCKED.
- [Distribution certification executor, sealed evidence, and capability registry (S6-6E/F/G)](./distribution-certification.md): certification requirement slots and coverage, executor and four Host drivers, sealed records, evidence closure, capability six gates, and formal certification gate; 0/19 certified and capabilities remain UNVERIFIED, S6-6 stays BLOCKED.
- [Managed observation verification and evidence limits](./distribution-managed-observation.md)
- [Features and remote (S6-5)](./features-remote.md): six private feature entries, real Node/Git/SSH/composition wiring, Host routing, independent remote Files/preview authorization, and the Windows initiator.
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
