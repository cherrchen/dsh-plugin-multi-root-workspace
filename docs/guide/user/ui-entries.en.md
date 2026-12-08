---
schema: 1
id: guide-ui-entries
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 22f56fa7b3dd6ba0e41e0dadc553f4e0b09b0cddc5dffac80d405d9185f3d779
---

# UI entries and the Files tab

[中文](./ui-entries.md) ｜ [English](./ui-entries.en.md)

[中文](./ui-entries.md)

## Purpose and prerequisites

Besides the command, additional roots can be managed from the UI. The sidebar entry and the Files tab read the same registration data, so changes show up immediately in commands and on the model side. This guide assumes the host provides the relevant slots; when an older host lacks a slot, that entry is silently absent.

## Usage

### Sidebar and New Session page

- The **Workspace folders** entry at the bottom of the sidebar (English UI: **Folders**) opens the Workspace folders dialog: add or remove roots, edit display alias and access, toggle Skills per root, copy paths, reveal in the file manager, retry, and open Worktree suggestions.
- From DSH `0.2.1-alpha.3`, the New Session workspace row also has the same entry on its right. It has no chevron and shows only an icon in a narrow window; it disappears after the first message, while the sidebar entry remains.

### Workspace row menu

The workspace row's `…` menu and context menu both contain **Manage workspace folders…**:

- If the current session belongs to that workspace, the dialog opens directly.
- Otherwise, the workspace's blank page is opened or reused first; once it becomes the current session, the dialog opens.

### Files tab

- The header root switcher moves between the primary root and additional roots, still showing the selected root's full path.
- With an additional root selected, the tree, open file, open in app, context menu, auto refresh, and workspace search all act on that root. Opening an additional-root file preview retargets the preview Folder navigator to the file's root; older hosts without the slot keep native behavior.
- Switching back to the primary root restores the native view.

## Behavior and limitations

- If another plugin takes over the whole Files page, the root switcher is temporarily unavailable; root management still works from the sidebar **Workspace folders** entry, and returns when the takeover ends.
- When an older host lacks the Files header structure or context-menu capability, the matching entry silently degrades; the plugin never fakes native controls.
- Dialog copy follows the interface language; command output is always English.
- Preview, search, and download on additional-root rows appear according to host capability and binding switches; not every host has them.

## Troubleshooting

- No **Workspace folders** entry in the sidebar: the plugin is not installed, the compatibility gate failed, or the host lacks the `sidebar.footer.action` slot.
- No entry on the New Session page: the host is below `0.2.1-alpha.3`, or the session is not blank.
- The Files tab cannot switch roots: check whether a third-party plugin took over the Files page, or the host lacks the structure.
- Dialog operations succeed but the list does not update: run `list` or choose **Retry**; in a multi-host setup, confirm Registry authority is available.

## Related documents

- [`/workspace-folders` command](./workspace-command.md): the equivalent text entry.
- [Access levels](./access-levels.md): semantics of the row access menu.
- [Files browsing contract](../../contracts/files-browsing.md): root switching, node identity, and degradation.
- [ADR-0005](../../decisions/ADR-0005-out-of-tree-client-transport.md), [ADR-0037](../../decisions/ADR-0037-conversation-hero-workspace-folders-entry.md), [ADR-0044](../../decisions/ADR-0044-sidebar-footer-row-alignment-and-coexistence.md).
