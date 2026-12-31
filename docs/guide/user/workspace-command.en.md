---
schema: 1
id: guide-workspace-command
type: guide
status: current
lang: en
date: 2026-12-23
source_sha256: 124221a1e74479801645b778da34dc05a5ebcd779633dc2743a634701e2cc390
---

# Command: managing additional roots

[中文](./workspace-command.md) ｜ [English](./workspace-command.en.md)

[中文](./workspace-command.md)

## Purpose and prerequisites

`/workspace-folders` is the text entry point for additional roots and works in Web, Desktop, and headless runs. With no arguments it behaves like `list`. `/add-dirs` is a shortcut for `add`. This guide assumes the DSH host is on the support matrix and the plugin is installed; see the [installation guide](../installation.md).

## Usage

```text
/workspace-folders [list]                                                   # list the primary root and additional roots (access and state included)
/workspace-folders add <absolute path> [--inherit|--read-only|--read-write] # no path opens the directory picker; new roots default to inherit
/add-dirs [absolute path] [--inherit|--read-only|--read-write]              # shortcut for /workspace-folders add
/workspace-folders remove <n|path>                                          # n is the number list prints
/workspace-folders revoke <n|path>                                          # revoke the root grant through the same write path as remove
/workspace-folders access <n|path> inherit|read-only|read-write             # switch access
/workspace-folders alias <n|path> [name]                                    # omitting the name clears the alias
/workspace-folders alias-id <n|path> <kebab-case>                           # edit the stable Skills namespace
/workspace-folders skills <n|path> on|off                                   # toggle this root's Skills
/workspace-folders sort <n|path> [before <n|path>]                          # reorder additional roots
/workspace-folders reveal <n|path>                                          # show it in the file manager
/workspace-folders restore <selection>                                      # submit a trusted selection; refused without local interaction
/workspace-folders confirm <plan>                                           # only a trusted Host interaction may confirm a plan
/workspace-folders cancel <plan>                                            # refuse an unknown plan with zero side effects
/workspace-folders isolate-profiles [--apply]                               # inspect (--apply writes) profile import methods
/workspace-folders help                                                     # show the command help
```

### Adding a root

- Without a path, `add` opens the system directory picker (when the host provides one). You can also pass only the access flag, for example `/workspace-folders add --read-only`, and pick the directory afterwards.
- Paths may be quoted and `~` expands to your home directory. The path is canonicalized before registration: a duplicate, a path nested inside an existing root, the workspace root itself, and protected paths such as `$DSH_HOME` or the Registry storage directory are rejected.
- A new root defaults to `inherit`, which follows the session's sandbox mode.

### Referring to a root

`remove`, `revoke`, `access`, `alias`, `alias-id`, `skills`, `sort`, and `reveal` accept `n|path`: the number `list` prints, or the path (quoted if needed).

- `alias` changes the display name only; omitting the name clears it.
- `alias-id` changes the prefix used for Skills. It must be unique, kebab-case, and at most 48 characters.
- `skills` only controls whether the root offers Skills; it does not change write access.
- `access` switches the level; widening (to `inherit` or `read-write`) requires the root to be available right now.
- The TUI keyboard command surface shares the same Registry as Web and Desktop: `confirm`/`restore` never confirm a plan without a trusted local interaction, and `cancel` refuses an unknown plan with a fixed error and no write; these refusals leave the root list and Profile unchanged.

## Behavior and limitations

- `list` shows the primary root and every additional root with its path, display alias, access level, and state, plus the number registered and how many are writable under the current mode.
- When a directory is temporarily missing (`missing`) or replaced by a link pointing elsewhere (`redirected`), the registration stays but access is withheld. Only restoring the original registered canonical target recovers on a later `list` or a **Workspace folders** refresh; to authorize a new target, `remove` and `add` again — a refresh never transfers authorization.
- Command output is always English, because the host-side command handler has no interface language; dialog copy follows the interface language.
- `isolate-profiles` is a read-only check by default: it lists each profile's `packageImportMethod` under `$DSH_HOME` and scans dependency links. With `--apply` it writes `packageImportMethod: copy` into every fixable profile's `pnpm-workspace.yaml`. It never deletes `node_modules` or reinstalls dependencies; existing hard links become copies only after following the reported reinstall steps.

## Troubleshooting

- If you see `invalid-ref: unknown subcommand`, run `/workspace-folders help` to list available subcommands. Ordinary and managed command errors omit input paths, arguments, and exception text. Ordinary commands may include fixed instructions in English. Normal root lists still show registered paths.
- `duplicate` means the root is already registered. Run `/workspace-folders list` to check. After `authority-disconnected`, reconnect and verify the result before retrying to avoid submitting the change twice.

- If you see `Root registry unavailable`, check the installation status, registry configuration, and storage availability. If you confirm that another DSH process holds the registry store, close that process. Once the issue is resolved, run the command again or choose **Retry**.
- A root shows `missing` / `redirected`: only restoring the original registered canonical target recovers on a later `list`; to authorize a new target, `remove` and `add` again — `refresh`/`list` never transfers authorization. The registration is not deleted automatically.
- Widening is refused: the root is not available right now, or the change needs confirmation; restore the root and retry.
- `isolate-profiles` reports INCOMPLETE: some directories/files could not be inspected, so the verdict is invalid and not a clean pass; eliminate or fix the uninspectable items, then rerun.

## Related documents

- [Access levels](./access-levels.md): three-state access, tool caps, and Full-access.
- [Local authorization contract](../../contracts/local-authorization.md): authorization invariants.
- [Root registry contract](../../contracts/root-registry.md): refresh, state, and multi-host.
- [Installation guide](../installation.md): support matrix and composition.
- [ADR-0027](../../decisions/ADR-0027-revive-target-and-protected-paths.md): protected paths and revive targets.
