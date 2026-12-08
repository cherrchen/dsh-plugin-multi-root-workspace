---
schema: 1
id: guide-model-context
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: ea45922ba6bb39a7dc15a2f7a9a1525c12a72c91465345fe85b4df983edd3085
---

# Model context

[中文](./model-context.md) ｜ [English](./model-context.en.md)

[中文](./model-context.md)

## Purpose and prerequisites

The plugin adds no tools; it gives the model the workspace topology and additional-root instruction files so the Agent knows which directories are available. This guide assumes additional roots are registered; topology and instructions apply only to authorized members.

## Usage

The plugin does this automatically; no user action is needed:

- Available primary and additional-root directories and their access mode enter the system prompt; the information updates when authorization changes.
- An additional root's own `AGENTS.md` / `CLAUDE.md` enters the model context: the top-level file before the first step; a subdirectory's file after this session successfully runs `read` / `write` / `edit` and touches that directory. Failed calls do not count.

## Behavior and limitations

- The model needs no extra introspection tool to know which directories it can read or write.
- Delivery state is in process memory; after a resume the same instructions may be delivered again.
- The primary root and user-global instruction chain remain DSH's responsibility; the plugin does not inject them twice, nor `$DSH_HOME` or ancestor directories.
- Instructions are user context, not system authority; they cannot grant write access the Agent was not given.
- When a root is removed, disappears, or becomes `redirected`, an explicit revocation is injected; when a delivered file disappears, an explicit withdrawal is injected.
- All additional roots share one byte budget; over-budget content is truncated or skipped by the budget.

## Troubleshooting

- The model cannot see an additional root: confirm the root is available and the current Session's scope includes it.
- A subdirectory instruction does not appear: confirm this session had a successful `read` / `write` / `edit` in that directory; failed calls do not trigger discovery.
- Instructions repeat after a resume: this is a known limitation; delivery state is in-process.
- Instruction content conflicts with permissions: authorization wins; an instruction file cannot widen access.

## Related documents

- [Agent context contract](../../contracts/agent-context.md): topology, instructions, revocation, and budget invariants.
- [Local multi-root requirements](../../requirements/local-workspace.md): FR-LOCAL-007/008.
- [ADR-0010](../../decisions/ADR-0010-additional-root-instruction-scope.md).
