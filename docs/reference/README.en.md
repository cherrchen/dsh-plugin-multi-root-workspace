# Reference

中文：[README.md](./README.md)

## What Belongs Here

Stable reference material, such as:

- Configuration reference;
- API reference;
- Schemas;
- Protocols;
- File formats.

## What Does Not Belong Here

- Proposals or target designs;
- Brainstorming and scratch discussions;
- Development plans;
- Unsettled ideas.

Only established, relatively stable factual reference content belongs here.

## Current State

- [multi-environment-baseline.md](./multi-environment-baseline.md) (Chinese) — Reproducible G0 evidence collection, public tool seams, SSH compatibility check integration points, and the pending managed-SFTP primitive inventory.
- [multi-environment-control-plane.md](./multi-environment-control-plane.md) (Chinese) — G1a remote control plane: deployment manifest format, the remote grant domain, the `remote-1` IPC entry, Host-side admission and denial codes.
- [multi-root-skills-seams.md](./multi-root-skills-seams.md) (Chinese) — Verified Session, native-ID, effective-cwd, file parsing, Settings and Web seams for additional-root Skills, with a reproducible architecture probe.
- [auto-review-compatibility.md](./auto-review-compatibility.md) (Chinese) — Review context, source roles, tool scheduling order, and external integration seams in Auto Review `0.2.1-rc.2`.
- [auto-review-0.2.2-migration.md](./auto-review-0.2.2-migration.md) (Chinese) — Release topology, source-generation deltas, consumed seam changes, and the multi-baseline grouping for Auto Review after `0.2.1-rc.2` through `0.2.2-rc.5`.
- [multi-root-workspace-research.md](./multi-root-workspace-research.md) — Snapshot research of the upstream repository's Workspace / Sandbox / plugin system (master `c291e7961a`; §8 covers the supplementary research on the no-upstream-changes mechanism).

## Naming Convention

Use lowercase kebab-case, for example:

```text
<topic>.md
```

- [dsh-0.2.1-migration.md](./dsh-0.2.1-migration.md) — Interface and security review of three upstream tags, with Worktree constraints.
- [dsh-0.2.2-migration.md](./dsh-0.2.2-migration.md) — Interface and security review of DSH 0.2.1-rc.4, 0.2.1-rc.5, and the 0.2.2 releases (sessionProjections injection, the tool-executor split, additionalWritableRoots, and the Node 24 requirement, rc.2's SandboxPreparationError, registerWritableRoot, workspaceFiles.search, and the dsh-error shared base, and rc.3's New-session HOC slot, the workspace.picker Factory, and the optional experimental dsh-deepseek-chat-import bundle).
- [dsh-0.2.3-migration.md](./dsh-0.2.3-migration.md) — Interface and security review of the DSH `0.2.3` line: alpha.2's Session-workspace-root security impact, the `workspace-root/change` event, the two cordis root APIs, client-fork deltas, Node 24.22.3 and the Auto Review joint-set expansion; alpha.3's tool registries, `writeBytes`, side sessions, React 19, dynamic Client packages and Slot DOM roots (`alpha.1` source comparison retained; that release cannot launch and is not in the contract).
- [dsh-0.3.0-migration.md](./dsh-0.3.0-migration.md) — Interface and security review of the DSH `0.3.0` line: the same-source `alpha.1`/`rc.1` pair, the `dsh-tools` environment→host rename and its fail-open risk, Session state moving into `ctx.sessionData`, the projection registry's provider injection, the SSH isolated stack and the Auto Review joint set, OPS staying `0.2.*`, and the sandboxed-test noise; the `rc.2` increment (documentation rework and the Computer Use promotion, with no behavioral change to a consumed seam and no adapter branch) the `rc.3` increment (Computer Use on by default, approval timeouts and the narrowed chat preset, again with no consumable behavioral seam to adapt), and the `rc.4` increment (the bash tool's runtime `description` argument becomes optional and a terminal call card model sees it, with no behavior change to a seam this plugin consumes and no adapter branch), and the `rc.5` increment (pwsh accepts an omitted `description` at execution time and shell call cards treat a command promoted to a background job as statusless, again with no behavior change to a consumed seam and no adapter branch; exact support ships with `v0.1.31`).
