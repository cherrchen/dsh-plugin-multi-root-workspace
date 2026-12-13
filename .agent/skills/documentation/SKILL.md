---
name: documentation
description: Create, update, migrate, and verify repository documentation. Use when a task changes a documented behavior, interface, safety boundary, compatibility contract, operational procedure, or engineering decision, or when editing docs, Agent notes, and documentation policy.
---

# Documentation

Read [AGENTS.md](../../../AGENTS.md) first. Use this single `documentation` skill; do not create a parallel docs skill. Format contract: [schema.json](../../docs-policy/schema.json). Templates: [templates](../../templates/). Gate: `pnpm docs:check`.

## 1. Find the owner before writing

Open `docs/README.md`, the directory index, and the owning document. Update the single owner instead of duplicating facts; cross-reference with relative links.

| Need to record | Owner |
| --- | --- |
| Product scope, requirements, acceptance criteria | `docs/requirements/` |
| Current implementation structure and data flow | `docs/architecture/` |
| Stable behavior invariants (`INV-*`) and verification map | `docs/contracts/` |
| Why a design was chosen or rejected (historical record) | `docs/decisions/` |
| Cross-phase direction, `RM-*` milestones, release index | `docs/roadmap/` |
| Task-level execution plan and acceptance | `docs/plans/active/` |
| Completed or cancelled plan history | `docs/plans/completed/` or `docs/plans/archived/` |
| Point-in-time verification results and evidence | `docs/reports/` |
| Code/security review findings at a pinned commit | `docs/reviews/` |
| Developer build, test, and release procedures | `docs/development/` |
| End-user tasks and visible limitations | `docs/guide/` |
| Protocol, API, schema, upstream version facts | `docs/reference/` |
| Symptoms, diagnosis, root cause, fix | `docs/troubleshooting/` |
| Non-obvious durable agent knowledge (Chinese-only) | `.agent/note/` |

Directory `README.md` is navigation only. Never put planned designs in `architecture/` or `contracts/`. A stable release does not imply every feature is stable or cross-platform.

## 2. Write from templates without filler prose

1. Copy the matching template from `.agent/templates/` and replace all `{{...}}` placeholders.
2. One topic per file, one H1, and H2s matching `schema.json` order. **Required H2s** cannot be omitted or empty; **optional H2s** may be omitted when unnecessary—never write filler prose like "暂无/N/A".
3. Cite concrete symbol names, commands, config keys, error codes, and relative source/test links. Keep raw logs/JSON out of narrative docs.
4. Chinese is canonical. `index` and `guide` require English peers with `source_sha256` matching the canonical Chinese LF bytes. `.agent/note/` is Chinese-only by default. Keep root `README*.md` 8-language contract untouched.
5. Every Chinese/English paired document carries the same selector line immediately under the H1, in both language files:

```text
[中文](<zh-path>) ｜ [English](<en-path>)
```

Use the full-width `｜` with one space on each side; both links are relative to the file. Do not use the old `English: [..]` / `中文: [..]` prefixes. The root `README*.md` files keep their 8-language selector instead. Legacy files keep their historical selector until they are migrated; do not edit them only to change formatting.

## 3. Refactor & lifecycle invariants

- **Refactor baseline**: Trace current code and tests first. Lock observable invariants in `docs/contracts/` (`INV-*`) before changing structure. Never silently redefine a contract to mask a bug; report conflicts for maintainer adjudication.
- **ADR**: Accepted ADRs are immutable historical records (24 KiB max). Use `supersedes`/`superseded_by` for full replacement, `amends`/`amended_by` for partial amendments. Never reuse retired ADR IDs.
- **Plan & Report**: `completed` plans require `acceptance: accepted` (or `not-required`) and `closure_report` pointing to a `docs/reports/` record with a real 40-char `baseline` SHA.
- **Legacy Ratchet**: `.agent/docs-policy/legacy.json` is deletion-only after bootstrap. If you edit a legacy file, migrate it to schema v1 and delete its entry from `legacy.json`. Never refresh old hashes or weaken lint/CI rules.

## 4. Validate and report

1. Run `pnpm docs:check` (runs `scripts/check-docs.mjs`, `scripts/check-docs-format.mjs`, and `scripts/check-agents.mjs`). Use `--json` for machine-readable diagnostics.
2. If modifying schema, templates, or checker, run `node --test tests/check-docs-format.test.mjs` and add positive/negative fixtures.
3. If modifying `AGENTS.md`, the budget policy, or the length checker, run `pnpm agents:test`.
4. Report: changed files, validation command outputs, unresolved conflicts, and remaining legacy count.

### AGENTS.md budget and policy ratchet

`AGENTS.md` is the only always-loaded repository file. Its budget is machine-readable in `.agent/docs-policy/agents.json` and enforced by `pnpm agents:check` (also part of `docs:check`): UTF-8 bytes, effective non-empty lines, longest line, HTML comments, symlinks, and nested `AGENTS.md` files are hard checks; the token estimate is advisory.

`.agent/docs-policy/agents-baseline.json` is the policy floor. The checker rejects any policy weaker than the baseline, including a larger limit, a changed path or scan root, a new `scan.exclude` entry, or a disabled anti-evasion check. A deliberate relaxation needs a baseline `authorizations` entry with `field`, `value`, `approvedBy`, `date`, and `reason`; CI's PR-only step compares the baseline with the PR base. Do not self-authorize.

Keep `AGENTS.md` to global constraints, safety red lines, task routing, and mandatory process. Move task tutorials, product semantics, architecture, technical facts, procedures, and history to their owners. Do not evade the budget by merging long lines, hiding content in comments, or moving forced content into another always-loaded file.

### CHANGELOG pair

`CHANGELOG.md` / `CHANGELOG.en.md` are one bilingual pair. Update both in the same change; the Chinese edition is canonical.

## 5. Target specifications

Use [target.md](../../templates/target.md) only under `docs/target/contracts/` for TGT behavior or `docs/target/architecture/` for implementation design. Reference one behavior owner per delta. Keep current facts in the AS-IS owners. Use unique Chinese `<slug>-v1.md` documents (24 KiB limit) and paired directory indexes. Link decisions and verification obligations. Archived plans still in active remain read-only inputs.

Start with `draft`. After explicit maintainer acceptance, set `frozen` and record the accepted draft commit in `freeze_base` (40 hex digits). Review that commit, acceptance record and body equality in the diff. Lint checks metadata and lineage only. Never edit frozen bodies. To revise, create the next numbered draft in the same directory, setting `previous_target` to the preceding document ID. Mark that predecessor `historical` when freezing its successor. Preserve the freeze reference. Only after implementation acceptance, transfer verified facts and test mappings into the current owners, update references and retire the corresponding target as historical in the same change. For partial delivery, track realized clauses in the plan until the whole target retires. No automatic promotion.
