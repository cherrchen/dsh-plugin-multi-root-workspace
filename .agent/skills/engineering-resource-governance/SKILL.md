---
name: engineering-resource-governance
description: Register and govern engineering tasks, resource budgets, bounded processing, process ownership, evidence identity, and resource baselines. Use when adding or changing build, test, docs, CI, probe, packaging, measurement, or other engineering entrypoints.
---

# Engineering Resource Governance

Read `AGENTS.md`, `docs/reference/engineering-resource-governance.md`, and `docs/contracts/engineering-resource-governance.md`. The Documentation Skill remains mandatory for documentation changes.

## Required workflow

1. Add or update the task in `scripts/engineering/task-registry.json`; cover package scripts, verify subtasks, CI commands, and internal helpers. Declare class, level, profile, dependencies, outputs, side effects, measurement, acceptance role, and platforms.
2. Resolve concurrency, timeout, log/file/cache budgets from `scripts/lib/resource-policy.mjs`. Do not hardcode workers, version lanes, or package-manager concurrency in orchestration.
3. Use `runCommand` / `runLocalBin` for long-lived or high-resource children. Give browsers, servers, watchers, profiles, and temporary directories explicit owners. Verify cleanup; Windows claims require real Windows evidence.
4. Stream large files and logs. Keep only compact indexes, bounded tails, structured counts, and necessary diagnostics in memory. Preserve validation scope and diagnostics.
5. Reuse computation or evidence only when identity and obligations match. Typecheck reuse cannot replace declaration emit or packed-consumer verification. Cache hits must validate content, configuration, platform, and output.
6. Isolate test evidence by run, group, platform, and version lane. Missing, stale, failed, incomplete, or mismatched evidence fails closed. Never overwrite a shared case report.
7. Add a measurement scenario for new resource hotspots. Record unavailable internal metrics as `null`, not zero. Run `pnpm resources:check`; use `pnpm resources:gate` for candidate measurements.
8. Never auto-update historical baselines, raise tolerances, or mark candidate budgets accepted. Maintainer authorization is required for baseline relaxation.

Interactive, install, release, live external, and side-effectful tasks are explicitly invoked, never implicitly run by acceptance or measurement batches.
