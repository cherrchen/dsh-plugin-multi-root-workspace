---
schema: 1
id: guide-ssh-remote-files
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 6178f2c770edecd5e9e81590184c27beefaf70393e5595578723e716aa470f9a
---

# Personal SSH remote environments: Files capabilities

[中文](./ssh-remote-files.md) ｜ [English](./ssh-remote-files.en.md)

[中文](./ssh-remote-files.md)

## Purpose and prerequisites

Registered remote roots can be browsed, previewed, searched, and downloaded read-only in the Files tab. These capabilities are controlled by the binding's merged **Workspace file features** switch, off by default, and available only when **Read** is also allowed.

Prerequisites: connection and binding created and registered per the [SSH overview](./ssh-remote-overview.md); the remote SSH service provides the SFTP v3 subsystem. Both pure SFTP and Helper connections can enable it; a Helper connection additionally completes an independent SFTP v3 path check.

## Usage

### Enabling

In any binding editor, enable **Workspace file features**: the `+ → Add remote workspace directory` binding step, the add/edit form in **This project's binding**, or **Modify capabilities** in the row's `…` menu. This is one merged switch that enables browse, preview, search, and download together; it is available only while **Read** is also checked.

It is a **deployment assertion**: you declare the remote target file name/object mapping, all ancestors, mounts, symlinks, and hardlink origins stay stable during browse, preview, search, and download — not merely the path spelling. SFTP v3 has no inode/fd-bound or ABA protection, so a same-named real directory replaced between operations may still be reached; the deployment owns that guarantee. The Host manifest remains authoritative; the binding still records four assertions, while the UI presents them as one feature.

An existing `read + directoryListing` binding shows the switch as on; keeping it on and saving again writes all four capabilities even if only the local transfer pairing changed. A registered binding that previously enabled only some capabilities enters `withheld` and takes effect after re-registration. Toggling changes the binding identity: after saving, the binding becomes `withheld`; choose **Register** from the `…` menu to complete a real connection check and recover.

### Browsing

- Select the remote binding as the current root in the Files tab (the menu row looks like `out · Build Box (device) · /srv/root · SSH`) and expand directories level by level.
- Names containing spaces, Unicode, or literal backslashes are displayed verbatim.
- File and directory rows have a context menu that copies the entry's absolute remote path (assembled from the server-advertised root path under the latest authorization view).
- No watch, polling, or automatic relist; directories list on expand or manual refresh.
- "Open in app", writes, and remote file modification are unsupported.

### Preview

When enabled, remote file rows open a read-only preview:

- Tabs show the same colored icons as native by file type, a path header, and Markdown/code/plain-text view switching.
- Source view supports line numbers, copy, and wrap; refresh and a directory navigator are available; the navigator resizes and switches between wide/medium/narrow layouts.
- Markdown uses restricted rendering: no images, links, or arbitrary markup; over-limit or non-text types show "preview unsupported".
- Preview is read-only: no editing, writeback, watch, polling, diff, LSP, or open-in-app; authorization loss expires it immediately. When preview is enabled, the remote file row context menu also offers **Open in sidebar** and **Open in floating panel** before **Copy path**, using the same read-only channel; float requires the host `float`/`dock` controller.

### Search

When enabled, the Files page and the preview navigator search the remote root by file name or relative path:

- A query without `/` matches file names by lowercase substring; a query with `/` matches the root-relative path. Directories are not direct hits; they appear only as ancestors of matching files.
- Hidden-item display, exclusion rules, and a gitignore switch are supported; remote exclusion rules preserve literal backslashes and cap at 64 enabled rules.
- Only in-root `.rgignore`, `.ignore`, `.gitignore`, and `.git/info/exclude` are read; the last two apply only inside their Git repository; global/user ignore config, symlinks, and special files are not read.
- Traversal depth, directory/entry counts, duration, ignore-file bytes, result count, and response size are bounded: traversal/ignore budget, unreadable subtrees, or listing drift mark "incomplete"; only hit-count/encoding limits mark "truncated"; the flags are distinct and never abort the search.
- Result rows open directly (when preview is enabled), copy paths, and mark the currently previewed file.

### Download

When enabled, a remote file row's context menu shows **Download file**:

- Sequential pull over the owned SFTP channel in 256 KiB frames; 16 MiB per file, at most 2 in flight, 120 s overall and 12 s idle caps.
- A cancellable progress notice appears; cancellation is a normal path and reports no error.
- Complete bytes are verified with sha256 on both Host and client before the native save flow: Desktop's item is **Save as**, Web's is **Download**; directory rows show no download item.
- **Handoff is irreversible**: once bytes go to the browser or native dialog the UI cannot recall them and stops reading remote data; a Web response means the download started, not that it was written to disk; the native name is only a basename sanitized of Windows-illegal characters, and the remote absolute path is never written or shown locally. Failure or cancellation produces no verified local file, but handed-off bytes cannot be recalled.

## Behavior and limitations

- Browse, preview, search, and download share the same deployment assertion and the same **Workspace file features** switch; they do not inherit as independent capabilities.
- A metadata authorization lease runs during browsing: it checks only the token and registration state and performs no remote file I/O. Re-registration, token rotation, binding change/removal, or environment/connection loss invalidates the remote tree immediately and falls back to the primary root; hiding the tab or switching sessions releases the lease.
- Failures appear as inline row errors (permission, remote timeout) and never clear the whole tree; only authorization-class changes end the browse.
- When the host does not issue a capability (older runtime, missing native save service, or binding not enabled), the entry is absent; on hosts outside the SSH support matrix a setting can be saved but has no effect, and no re-check is needed after upgrading.
- Remote preview, search, and download do not alter the remote tools' object authorization; Helper object authorization and the browse-only SFTP path check remain independent.

## Troubleshooting

- Remote row not selectable: the binding lacks `read` or `directoryListing`, or the Host did not issue the capability.
- Binding becomes `withheld` after enabling: expected identity change; choose **Register** from the `…` menu.
- Remote tree suddenly falls back to the primary root: authorization generation changed, the binding changed/was removed, or the connection dropped; reselect the root and register as prompted.
- Preview says "preview unsupported": non-text type, over 2 MiB, or over the render budget.
- Search marks "incomplete"/"truncated": traversal/ignore budget versus result budget; narrow the scope or add exclusions and retry.
- No download item: binding not enabled, host lacks the native save service, or the runtime is unsupported.
- Download fails or is cancelled: no verified local file is produced, but once bytes were handed to the browser/native dialog they cannot be recalled, and a Web download that started is not necessarily on disk. Start again.

## Related documents

- [SSH overview](./ssh-remote-overview.md): connections, bindings, tools, and dependencies.
- [Files browsing contract](../../contracts/files-browsing.md): node identity, double admission, invalidation split, and budgets.
- [Files browsing architecture](../../architecture/file-browsing-providers.md): components, sequence, and degradation.
- [SSH remote contract](../../contracts/remote-environments.md): execution invariants.
