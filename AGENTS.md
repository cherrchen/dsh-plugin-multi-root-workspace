# AGENTS.md

## Purpose

This file is the always-loaded entry point for Coding Agents. It contains only global constraints, safety red lines, task routing, and mandatory process. Product semantics, architecture, technical facts, procedures, and history live in their owners; do not copy them here.

The project is an out-of-tree DSH plugin bundle (`@dsh-electron/dsh-plugin-multi-root-workspace`) that adds N additional workspace roots to a primary root without modifying upstream packages. Current product identity is owned by `docs/requirements/product-definition.md`; current release state by `docs/roadmap/current.md`; user-visible release content by `CHANGELOG.md` / `CHANGELOG.en.md`.

## Start Here

1. Read `docs/README.md` and the owner documents for the task (see Task Routing).
2. Read `.agent/note/README.md`; open a note only when its topic applies.
3. Inspect the current tree, tests, and configuration instead of assuming docs are current.
4. Prefer existing conventions over a parallel structure.
5. Make the smallest coherent change; update the owner documentation in the same change.
6. Run the checks that cover the change. A change with failing gates is incomplete.

## Non-Negotiable Constraints

- **Out-of-tree only.** Do not modify upstream `deepseek-harness` packages. The plugin installs as an external bundle/profile patch.
- **No unauthorized semantic change.** Do not change product behavior, security policy, default-off state, compatibility range, storage format, or public contracts without explicit maintainer authorization.
- **Documentation is part of the implementation.** If behavior, interfaces, safety boundaries, operations, or decisions change, update the owning document in the same change.
- **One fact, one owner.** Link the owner; never duplicate normative text across documents. Current facts belong in requirements/architecture/contracts/reference; rationale in ADRs; evidence in reports/reviews; execution history in plans.
- **Legacy Ratchet.** `.agent/docs-policy/legacy.json` is deletion-only. A legacy file that is edited must be migrated to schema v1 and removed from the manifest; never refresh an old hash.
- **Chinese is canonical.** Follow the Documentation Skill for bilingual pairs, selectors, `source_sha256`, the eight-language root README, and the CHANGELOG pair.
- **Do not weaken gates.** Do not lower thresholds, add exemptions, hide content, merge long lines, or move forced content into another always-loaded file to satisfy a budget.
- **No unauthorized publication.** Do not commit, push, tag, release, or start Target Architecture Design without authorization.
- **Commit messages** must not include `Generated with Devin` or `Co-Authored-By` trailers.
- **No secrets.** Never write credentials, private keys, tokens, or user-specific absolute paths into repository files or logs.

## Safety Red Lines

Read the linked owner before changing authority, roots, sandbox, files, SSH, Worktree, Auto Review, OPS, or compatibility. These bullets are routing aids, not a substitute for the contracts.

1. **Re-resolving is not re-authorizing.** A grant is valid only while the canonical path still equals the recorded grant; a replaced directory or symlink becomes `redirected`. See `docs/contracts/local-authorization.md`.
2. **One write path, serialized.** Registry mutations run their full read → validate → persist sequence inside the per-primary-root queue. Do not read snapshots outside it. See `docs/contracts/root-registry.md`.
3. **One revalidation entry.** `registry.refresh()` re-stats, re-resolves, re-judges, republishes, and writes nothing; listing must be enough to notice a disappeared directory. See `docs/contracts/root-registry.md`.
4. **Panel authority is host-derived.** Every panel request requires a live `sessionId`; the Registry key is the upstream primary spelling from `session.header.cwd`, never a client-supplied root or effective cwd. See `docs/contracts/root-registry.md` and ADR-0008.
5. **Writable set is the only enforcement authorization.** `writableRoots` = read-write roots ∩ effective tool cap; only that set reaches the fs fence, kernel dialects, and Windows root-set SID. See `docs/contracts/local-authorization.md`.
6. **Provider brand gate.** `ctx.fs` and `ctx.sandbox` must carry this plugin's provider brand; a foreign provider makes multi-root rows absent and the scope empty. The maintainer-approved exception is private supervised Native startup with verified installation evidence, exact live native providers, a real tool guard and the same SQLite Authority. Ordinary, Enhanced and remote entries retain the brand requirement. Never warn-and-continue. See `docs/contracts/local-authorization.md` and ADR-0014.
7. **Compatibility gate is a precondition.** An unsupported or mixed installation makes gated rows absent. `multi-root-fs` and `multi-root-sandbox` deliberately do not inject the gate and degrade to upstream providers, keeping `ctx.fs` / `ctx.sandbox` / `permissionPresets` alive. See `docs/contracts/local-authorization.md`, `docs/reference/compatibility-matrix.md`, and ADR-0009.
8. **Session identity is the origin.** `session.header.cwd` is the Registry/scope key; the effective working directory is only an enforcement/path base. Never re-key grants on a moved cwd. See `docs/reference/domain-model.md` and ADR-0012.
9. **Instructions are user context, never system authority.** Additional-root instructions arrive as user messages; removal, disappearance, or redirection requires explicit revocation/withdrawal. See `docs/contracts/agent-context.md` and ADR-0010.
10. **Files node identity is root reference + authorization incarnation.** Path spellings are metadata; never authorize or key state by display strings. See `docs/contracts/files-browsing.md`.
11. **Remote preview is its own authorization and an opaque resource.** It is never inherited from `read` or `directoryListing`, never a local path, and never a second viewer. See `docs/contracts/files-browsing.md`, `docs/architecture/remote-file-preview.md`, and ADR-0053.
12. **Process fence covers agent terminals only.** Wrap public shell/PTC/PTY entry points; a spawn without `DSH_PTY_SESSION_ID` is the user's own terminal and passes through. See `docs/architecture/local-workspace.md` and `docs/reference/platform-capabilities.md`.
13. **OPS adaptation is experimental and version-scoped.** Default off; only explicit `true` on a modern DSH `0.2.*` host enables it; missing settings mean off. See `docs/contracts/ops-compatibility.md` and ADR-0029.
14. **Client graph anchor stays.** The web client scan reads `dsh.client` only from a loader row mounted at the bare package name; subpath rows are never client rows. See `docs/troubleshooting/client-bundle-not-in-boot-graph.md`.
15. **Scope has one write port.** `setAdditionalRoots()` is called only by the Registry; `setRegistryAuthority()` publishes only `available` / `unavailable`. Do not build a second data source. See `docs/architecture/registry-authority-service.md`.

## Task Routing

| Task | Read first | Owner |
| --- | --- | --- |
| Product scope, capability tiers, non-goals | `docs/requirements/product-definition.md` | requirements |
| Local roots, registry, authorization | `docs/contracts/local-authorization.md`, `docs/contracts/root-registry.md`, `docs/architecture/local-workspace.md` | contracts / architecture |
| Additional-root instructions, Skills, LSP | `docs/contracts/agent-context.md`, `docs/architecture/agent-context.md` | contracts / architecture |
| Files, preview, search, download | `docs/contracts/files-browsing.md`, `docs/architecture/file-browsing-providers.md`, `docs/architecture/remote-file-preview.md` | contracts / architecture |
| SSH, remote tools, Windows initiator | `docs/contracts/remote-environments.md`, `docs/architecture/remote-environments.md`, `docs/reference/configuration.md` | contracts / architecture / reference |
| Worktree suggestions and cleanup | `docs/contracts/worktree.md`, ADR-0039, ADR-0045 | contracts / decisions |
| Auto Review | `docs/contracts/auto-review.md`, ADR-0040 | contracts / decisions |
| OPS compatibility | `docs/contracts/ops-compatibility.md`, ADR-0029 | contracts / decisions |
| Compatibility, upstream versions, adapters | `.agent/note/dsh-compat-operating-rules.md`, `docs/reference/compatibility-matrix.md`, `docs/reference/upstream-integration-seams.md`, ADR-0009 | note / reference / decisions |
| Build, test, smoke, release, upgrade | `docs/development/build-test-release.md`, `docs/development/verification-gates.md`, `docs/development/release-workflow.md` | development |
| Symptoms, diagnosis, fixes | `docs/troubleshooting/` | troubleshooting |
| Documentation governance | `.agent/skills/documentation/SKILL.md`, `docs/README.md` | skill / index |
| Historical rationale and evidence | `docs/decisions/`, `docs/reports/`, `docs/reviews/`, `docs/reference/historical-archive.md` | decisions / reports / archive |

## Documentation and Validation

- Follow `.agent/skills/documentation/SKILL.md` and `.agent/docs-policy/schema.json`.
- Run `pnpm docs:check` after documentation changes. It includes the schema/format checker and the AGENTS.md length gate.
- AGENTS.md budget and scan surface are defined in `.agent/docs-policy/agents.json` and floored by `.agent/docs-policy/agents-baseline.json`; `pnpm agents:check` rejects weaker limits, new scan exclusions, or disabled symlink/nested/comment checks, and CI compares the baseline with the PR base. Do not relax the policy or add exemptions without explicit maintainer authorization recorded in the baseline.
- This is the only always-loaded repository file. Do not create nested `AGENTS.md` or move forced content into another auto-loaded file.
- Engineering checks: `pnpm lint`, `pnpm typecheck`, `pnpm test` / `pnpm test:coverage`, `pnpm smoke`, `pnpm pack:check`, `pnpm compat:check`. `pnpm verify:all` covers the local chain but not coverage, browser suites, `compat:check`, or the CI matrix.
- Release acceptance is the CI `gate` for the same commit; a local pass is evidence, not full acceptance.

## Historical Material and Release State

- Accepted ADRs, reviews, reports, and large evidence files are provenance. Do not rewrite accepted ADR bodies; use `amends` / `supersedes` relations.
- Current release state: `docs/roadmap/current.md`. User-visible release content: `CHANGELOG.md` / `CHANGELOG.en.md`. Archived old bodies: `docs/reference/historical-archive.md`.
- Development environment, toolchain, Windows verification, and upgrade procedure: `docs/development/build-test-release.md` and `docs/troubleshooting/windows-deny-broker-packaged-child.md`.
- Do not turn a historical green run into a current platform claim. Mark unrun matrices `NOT_RUN` / `partial`.

## Commit Constraints

- Do not commit, push, tag, or release without authorization.
- Keep commit subjects imperative and scoped; explain behavior and verification in the body.
- Do not add `Generated with Devin` or `Co-Authored-By` trailers.
