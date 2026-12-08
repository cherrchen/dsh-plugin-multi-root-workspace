---
schema: 1
id: guide-access-levels
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 5060ab8830008068f927e3251ed38a28bcd21b3fac924baa0aaeac1da15792ad
---

# Access levels

[中文](./access-levels.md) ｜ [English](./access-levels.en.md)

[中文](./access-levels.md)

## Purpose and prerequisites

Each additional root has its own access level. The level decides write access only; it never limits reading. New roots default to `inherit`. This guide assumes at least one additional root is registered; see the [`/workspace-folders` command](./workspace-command.md) for registration.

## Usage

| Access level | `workspace-write` session | `read-only` session | `danger-full-access` session |
| --- | --- | --- | --- |
| `inherit` | writable | refused | unrestricted |
| `read-only` | refused | refused | refused (including Full-access) |
| `read-write` | writable | writable | writable |

Ways to switch:

- Command: `/workspace-folders access <n|path> inherit|read-only|read-write`.
- Dialog: open the access menu on a row in **Workspace folders** and choose a level. Widening asks for confirmation.
- Widening (to `inherit` or `read-write`) requires the root to be available; restore a `missing` or `redirected` root first.

## Behavior and limitations

- An access change constrains only later calls and new processes. Running processes and persistent terminals keep the access they started with; restart the terminal to pick up a change.
- When you approve `danger-full-access` for a single tool call, that call may write an otherwise read-only additional root and is not limited by a per-tool cap. It applies to that call only; while a deny boundary exists or the Registry is unavailable, the `$DSH_HOME` protection and the unavailable-Registry downgrade still apply.
- **`$DSH_HOME` protection does not depend on escalation.** Under Full-access, any deny boundary (a registered read-only root, a tool-capped member, or an unavailable Registry authority) appends canonical `$DSH_HOME` to the deny set; non-escalated calls are protected too, and deny wins when the primary root sits inside home. One-shot escalation cannot lift it.
- **Windows Full-access partial denial** requires an administrator-installed deny-token broker shipped with the package; Store/MSIX `pwsh.exe` is refused, so use MSI/ZIP PowerShell ahead of the WindowsApps alias in PATH; reinstall the broker after upgrading the plugin.
- **Linux Full-access with a deny boundary** needs a usable bubblewrap even when upstream chooses Landlock, to express "everything writable except these roots"; without bwrap the combination fails closed before launch.
- A primary root accepts at most 16 additional roots. The host's `maxAdditionalRoots` setting can raise the limit to 64; new additions beyond the limit are refused, while existing registrations stay.
- The host may permanently cap a tool for all additional roots with `toolAccess` on the `multi-root-scope` row. For example, `{ bash: 'read-only' }` keeps bash from writing any additional root while it can still write the primary root.
- Enabling Skills on a read-only root grants no write access; the Skills switch and the access level are independent.
- Read-only is a write restriction, not read isolation; reads still follow native DSH fs semantics.
- Windows kernel enforcement is partial; network and device paths cannot become additional roots.

## Troubleshooting

- A root marked `missing` or `redirected` cannot be widened: restore the directory, then run `/workspace-folders list` or refresh the panel.
- A read-only root still refuses writes under `danger-full-access`: this is intentional; only the one-shot approval for a single call lifts that call's refusal.
- One tool cannot write an additional root while others can: check whether `toolAccess` caps that tool.
- A terminal can still write after an access change: it keeps its startup snapshot; restart the terminal or start a new process.

## Related documents

- [Local authorization contract](../../contracts/local-authorization.md): three-state access, tool caps, and Full-access invariants.
- [Local multi-root requirements](../../requirements/local-workspace.md): FR-LOCAL-003/005.
- [`/workspace-folders` command](./workspace-command.md): registration, removal, and refresh.
- [ADR-0013](../../decisions/ADR-0013-per-root-and-per-tool-access.md), [ADR-0017](../../decisions/ADR-0017-three-state-root-access-and-sandbox-modes.md), [ADR-0036](../../decisions/ADR-0036-approved-escalation-override.md).
