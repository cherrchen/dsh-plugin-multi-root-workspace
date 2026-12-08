---
schema: 1
id: guide-additional-root-skills
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: e021e1bd820ab8d6349a19fabd077198a5b19e09092bc11981c6c5af6797eeb8
---

# Additional-root Skills

[中文](./additional-root-skills.md) ｜ [English](./additional-root-skills.en.md)

[中文](./additional-root-skills.md)

## Purpose and prerequisites

The plugin discovers Skills under each additional root and namespaces them so they do not collide with the primary root or other roots. This guide assumes additional roots are registered; the Skills switch and access level are independent.

## Usage

Place a Skill under either directory in an additional root:

- `.dsh/skills`
- `.agents/skills`

A Skill's name and description are visible on the first model step; its body loads only when actually invoked, so it does not consume context up front.

Invocation:

- Primary root: `/skill-name`
- Additional root: `/alias-id:skill-name`, for example `/payments:deploy`
- The Slash menu completes it, or you can type it manually.
- The model calls the native `skill` tool. Tool logs may show an internal ID; that is normal, and the human menu shows only the namespaced reference.

## Behavior and limitations

- Newly registered `inherit` / `read-write` roots enable Skills by default; `read-only` roots start disabled.
- In the **Workspace folders** dialog, the skill button on each row toggles that root; the state updates only after a successful save.
- The global switch is in sidebar **Plugins** → Multi-root Workspace detail page → settings card → **Enable additional-root Skills**, on by default. Disabling stops new discovery and invocation but keeps each root's own choice; re-enabling restores it.
- Primary-root Skills, instructions, LSP, file browsing, and sandbox access are unaffected by this global switch.
- The display Alias is presentation only; changing it does not change `aliasId`. `aliasId` is the stable invocation prefix, edited with `/workspace-folders alias-id <n|path> <kebab-case>`; it must be unique and at most 48 characters.
- Enabling Skills on a read-only root grants no write access.

## Troubleshooting

- A Skill does not appear in the Slash menu: confirm it is under `.dsh/skills` or `.agents/skills`, and both the root and global switches are on.
- Invocation reports a namespace conflict: only an illegal or duplicate `aliasId` is a configuration error; same-named Skills across roots coexist under their namespaces, and a native internal-ID collision follows the native winner.
- The Skill body is not loaded: bodies load on demand; confirm the model actually called the native `skill` tool.
- A Skill write fails on a read-only root: expected; Skills do not change the access level.

## Related documents

- [Agent context contract](../../contracts/agent-context.md): Skills discovery, namespacing, and switches.
- [Local multi-root requirements](../../requirements/local-workspace.md): FR-LOCAL-010.
- [ADR-0023](../../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md).
