---
schema: 1
id: guide-worktree-suggestions
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 317b34c357b38f8d71b6690454563c62079bcfab8aadcb598185a394cc865744
---

# Worktree additional-root suggestions

[中文](./worktree-suggestions.md) ｜ [English](./worktree-suggestions.en.md)

[中文](./worktree-suggestions.md)

## Purpose and prerequisites

When the primary root is itself a Git worktree root, the plugin discovers other worktrees of the same repository and offers them as candidates; you confirm before they are registered. If the session is a linked worktree in `workspace-write`, that repository's main checkout also appears as a candidate in the same card.

Discovery reads only Git metadata (`.git` pointer, admin, common config/HEAD/index, and ancestor chain); it starts no Git subprocess and never adds or removes roots automatically. The capability is experimental and off by default.

## Usage

1. Sidebar **Plugins** → Multi-root Workspace detail page → settings card → **Enable Worktree additional-root suggestions**.
2. When candidates exist, a persistent card appears: choose **View** or **Remind later** (until a new worktree appears, 7 days, or 30 days).
3. In the confirmation dialog, review each row's path, detected branch, and access; access defaults to `inherit` and can be changed per row to read-only or read-write; select multiple rows when more than one candidate exists.
4. Registration is workspace-level; other writable sessions in the same workspace also receive the selected access.

## Behavior and limitations

- The close button on the card dismisses only this prompt; it returns after a restart. Choosing **Never ask again** in the confirmation dialog ignores it long-term.
- After dismissing, reopen **Worktree suggestions** next to **Retry** in the Workspace folders dialog.
- The main-checkout row explains its scope: the main checkout source tree, shared config/hooks/refs/objects, and admin data for all worktrees; it may affect other checkouts of the same repository. When the main checkout uses `--separate-git-dir`, the candidate path may be the store's parent directory rather than the actual checkout; the confirmation dialog discloses that ambiguity, so verify the path shown.
- Confirmation revalidates in the serialized queue; a change to the bound directory identity, a Git metadata pointer, or the bound admin HEAD while waiting invalidates that item while other items continue. Only a branch switch of the main checkout's common HEAD does not invalidate an in-flight confirmation (common HEAD is display-only); a change to the bound admin HEAD of a linked primary or a candidate worktree still invalidates it.
- `danger-full-access` sessions show no prompt; `read-only` sessions show only ordinary worktree candidates, never the main checkout.
- Disabling the setting stops discovery, prompts, and dedicated cleanup; already-registered roots remain managed as ordinary roots.
- When a worktree is deleted or moved, the dialog shows a badge but never cleans up automatically. Dedicated cleanup applies only to tracked B worktree roots; manual roots and A main-checkout roots use ordinary Remove. Cleanup is offered only when the registered path is confirmed missing and the registration identity is unchanged; it requires confirmation in an overlay dialog. A new directory at the same path could inherit the old grant before cleanup, and the dialog discloses that risk.

## Troubleshooting

- No suggestions appear: the primary root is not a Git worktree root, the setting is off, or the session is `danger-full-access`.
- A worktree is missing from candidates: it may belong to a different common, be a submodule, a bare derivative, the `--separate-git-dir` main checkout itself, or another inactive layout. Linked worktrees derived from a `--separate-git-dir` main checkout can still appear as B candidates.
- Confirmation registered nothing: the bound directory identity, a Git metadata pointer, or the bound admin HEAD changed while waiting; only a branch switch of the main checkout's common HEAD does not invalidate an in-flight confirmation, while a change to the bound admin HEAD of a linked primary or candidate worktree still does. Reopen the suggestions and confirm again.
- No cleanup entry: only a root confirmed missing with a matching identity is eligible; ordinary Remove remains available.

## Related documents

- [Access levels](./access-levels.md): what the default `inherit` means.
- [Local multi-root requirements](../../requirements/local-workspace.md): FR-LOCAL-013.
- [ADR-0039](../../decisions/ADR-0039-worktree-aware-root-suggestions.md), [ADR-0045](../../decisions/ADR-0045-worktree-cleanup-panel-ui.md).
