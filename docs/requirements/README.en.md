---
schema: 1
id: index-docs-requirements
type: index
status: current
lang: en
date: 2026-12-08
source_sha256: 17bcfa2fd147ae18117a0aeb80d6484bd5026f5b42bed2e51afcc4e7be886a45
---

# Requirements

[中文](./README.md) ｜ [English](./README.en.md)

## Purpose

This directory holds the product definition, capability requirements, non-functional requirements, and acceptance criteria. Requirements answer what users need and what the product promises; they do not describe implementation structure, test mappings, or historical trade-offs.

## Document index

- [Product definition](./product-definition.md): product identity, target users, capability tiers, non-goals, and product-level acceptance.
- [Local multi-root workspace](./local-workspace.md): user journeys, functional and non-functional requirements, and acceptance for the local core.
- [SSH remote environments (optional, experimental)](./remote-environments.md): personal SSH, remote tools, Files capabilities, the Windows initiator, and acceptance.
- [Historical archive index](../reference/historical-archive.md): fixed-commit entry points for the old requirements, architecture, and development documents; current behavior follows the product definition, local requirements, and contracts.

## Maintenance

- Product-level commitments belong only in the product definition; capability detail belongs in the matching capability requirements, without duplication.
- Every functional requirement uses a stable `FR-*` ID and every acceptance item an `AC-*` ID; acceptance must be observable or executable.
- Mark unverified or single-platform coverage with its evidence limits; never present it as full support.
- Chinese is canonical; requirements documents do not require an English peer unless governance says otherwise.
- Run `pnpm docs:check` after changes.
