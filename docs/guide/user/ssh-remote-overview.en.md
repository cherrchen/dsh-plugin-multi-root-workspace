---
schema: 1
id: guide-ssh-remote-overview
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 98849e2ae5538ea4a9bb08d18142df2e95383551d063ac3f1e5eab20861239da
---

# Personal SSH remote environments: connections, bindings, and tools

[中文](./ssh-remote-overview.md) ｜ [English](./ssh-remote-overview.en.md)

[中文](./ssh-remote-overview.md)

## Purpose and prerequisites

Personal SSH is experimental and off by default. When enabled, the Agent can use `remote_copy` and `remote_bash` on registered remote directories. The local DSH Host holds the SSH credentials; processes under the same OS account may reach them.

Prerequisites:

- Remote targets support **Linux / macOS** only; Windows targets are unsupported.
- The host must be on the SSH support matrix (currently `0.2.2-rc.1` through `0.2.3-alpha.4`) with the four matching official SSH optional packages installed.
- The Windows initiator is a separate, default-off experimental admission surface: you must explicitly choose Windows OpenSSH or a trusted WSL distribution, and each backend becomes effective only after its own evidence is complete.

## Usage

### Enabling

1. Sidebar **Plugins** → **Multi-root Workspace** detail page.
2. Turn on **SSH remote environments** (experimental tag), read the risk confirmation, and accept.
3. Open the management UI from **SSH remote → Manage** or **Workspace folders → Manage SSH remotes**.

### Windows initiator (Windows hosts only)

1. Choose the backend type: unset (disabled), Windows OpenSSH (no WSL), or WSL (Linux distribution); for WSL, then choose the distribution. Candidates are installed user distributions plus exactly registered trusted distributions; system distributions never appear.
2. If the chosen distribution has no Bridge, follow the three-step guide: enter absolute paths for `node` / `ssh` / `npm`; the Host deploys the version-locked Bridge from the package, and you still confirm the switch.
3. Switching is two-stage: if deployment/proof fails before the switch is confirmed, no new record is written and the old generation continues; once the switch is confirmed the old generation retires immediately and active connections may drop, and a new generation whose proof fails stays unavailable without falling back. B (Windows OpenSSH) and C (WSL Bridge) never borrow each other's evidence.
4. "Saved selection" is not "admitted"; rely on the current effective identity and backend status shown by the UI. Do not hand-edit the sidecar or copy another user's runtime directory.

| Capability | B: Windows OpenSSH | C: WSL Bridge |
| --- | --- | --- |
| Managed credential Link | Validates the protected derived configuration; the user `config` must be an ordinary NTFS file with a safe ACL, no reparse point, no extra hard links, and no UTF-8 BOM | Only a Bridge that currently supports Link publishes the required managed material into the selected distribution's private Linux filesystem; other distributions are not synchronized |
| Access key/password bootstrap | Native OpenSSH plus a one-shot protected Askpass; the password is 1–4096 bytes of valid UTF-8 and contains no NUL, CR, or LF | Requires a Bridge with the access-key capability; a Bridge without it is unavailable |
| Old Bridge | Not applicable | Can keep running already supported tools, but has no management UI or Files; explicitly deploy a new Bridge, with no automatic upgrade |
| Files | Reuses the owned SFTP channel | Requires the new Bridge's Files capability; each endpoint gets an independent token and SFTP channel |
| Guest temporary files | Not applicable | Managed browsing uses a one-shot private guest file; it is cleaned up on normal completion, but cleanup is not guaranteed after an abnormal abort |

Link backs up the user config first, then writes one `Include` at the first line; if the result is uncertain it keeps the backup and does not restore automatically. POSIX follows dotfile symlinks (including dangling links) and modifies the link target; Windows does not follow reparse points. Managed `ssh_config`, `known_hosts`, and `askpass.sh` live in the protected credential root.

### Installing, upgrading, and restarting dependencies

After enabling, if the profile's four SSH packages are not ready, the dependency dialog opens:

- `ssh-deps-missing` / `ssh-deps-partial`: one-click install or repair;
- `ssh-deps-version`: upgrade to the current Host's exact version, writing only the current profile;
- without one-click support, copy the command, fully exit the Host, and run it on the DSH machine;
- whenever the profile was actually written, the UI enters the restart guide; after restarting, choose "I restarted, recheck".

Distinguish four results: first install/repair complete (the missing/incomplete four packages are written at the current Host exact version), upgrade/realign complete (old packages are realigned after a Host upgrade), restart required (disk is aligned but the current process still runs the old dependencies), and dependencies ready (the Host resolves four matching packages). Whenever the profile was actually written, `ssh-deps-restart` also enters the restart guide; Desktop shows **Restart Host** only when it has the capability, otherwise it shows no fake button and you fully exit and restart before choosing "I restarted, recheck". `ssh-deps-private`, `ssh-deps-resolution`, `ssh-host-unsupported`, and `ssh-host-platform` cannot be fixed in one click; follow the in-UI diagnosis.

### Configuring connections

1. **Prepare credentials**: use a local `~/.ssh/config` host alias, or plugin-managed credentials (generate ed25519, import a private key, save a password). Managed private keys stay in the protected local credential root; Windows can import passphrase-protected keys through a one-shot Askpass.
2. **Add a connection**: fill in display name, remote platform, and `user@host:port`; with an alias, the port is resolved by `ssh -G`. Choose "Scan and test connection", select one host-key fingerprint, and save.
3. **Connection settings**: install an access key, Link managed credentials into `~/.ssh/config`, install the Helper, and enable command execution/file transfer as needed.

Helper prerequisites: a Linux/macOS remote, Node.js ≥ 24.9.0, a runnable `npm`, and a writable `~/.dsh-helper/<version>`; on the Windows initiator the current backend must be wired and a usable saved key or host alias must exist.

### Binding a directory to the workspace

Connections are global to the plugin; directory bindings are per current workspace and must be created from a workspace panel with a live session.

1. Sidebar **Workspace folders** → Remote work directories → **Manage remote root bindings**.
2. **Add binding**: choose a connection, enter an absolute remote path or browse via SFTP; enable allowed actions (read/write/execute) and local transfer pairings as needed.
3. **Confirm registration**: review the summary and choose "Register into workspace"; registration actually connects and validates the directory's existence and real path (no symlink redirection).

Remove all workspace bindings before deleting a connection, or you get `environment-in-use`. After permission or deployment changes the binding becomes `withheld`; choose "Register" from the row's `…` menu to recover.

### Windows online/offline management boundary

- **No SSH dial**: connection status/alias, binding add/edit/remove, unreferenced connection deletion, and local credential CRUD (generate/import/delete) only read/write protected local config and open no SSH connection.
- **Requires a wired backend**: scanning host keys, saving a connection, testing a connection, and installing/checking the Helper need the current Windows OpenSSH or WSL Bridge; WSL also needs a Bridge that supports the matching management capability.
- **Settings channel**: the plugin detail Settings management needs no live session and can manage global connections/credentials, but refuses Workspace bindings and browsing; bindings must be created from a workspace panel with a live session.

### Windows personal store

Windows personal config defaults to `$DSH_HOME/storages/multi_root_workspace.remote/personal.json` (a plugin-private protected subdirectory); POSIX keeps the historical layout. A missing store reads as empty; only the first save creates the protected directory, and the shared `storages` inherited ACL is never adopted or rewritten. An untrusted or corrupt store fails closed with path-free diagnostics.

The old default `storages/multi_root_workspace.remote-personal.json` migrates once only when `legacyPersonalPath` is configured and passes the trust check, preserving the old file; an explicit custom `personalPath` is never migrated. A WSL managed Link must be re-Linked after a store migration or reset. See [Windows personal store troubleshooting](../../troubleshooting/windows-personal-store-untrusted.md).

### Using remote tools

The model reaches registered remote directories only through `remote_copy` and `remote_bash`.

- The local primary root is `local:primary` (omit `environmentId`); additional roots use their registered `aliasId`; remote endpoints must name both `environmentId` and the binding `rootId`.
- `relativePath` is a normalized relative path to one regular file under the root; it must not start with `/` or contain `.`/`..` segments.
- Copy handles one regular file whose destination must not exist; the destination is created 0600, does not preserve mtime/executable bits, and is never overwritten. Archive multiple files before copying.
- `remote_bash` gives stdout and stderr a 64 KiB preview budget each; `maxOutputBytes` can raise it within deployment limits. Redirect large output into an authorized remote root and read it in chunks.
- Failure results carry a stable `code`, `message`, and `hint`; `unknown`, `admitted-may-start`, or `scope: "unconfirmed"` require reconciliation before deciding whether to retry. `reconcileId` identifies the operation.

## Behavior and limitations

- Every call passes two ordered Registry admissions (preparation, then execution/publication recheck); a `read-only` session refuses remote writes, command execution, and copying to the remote.
- Remote directories must be registered first; publication uses temporary staging + verification + atomic hard link (no overwrite).
- Only personal custody is open; team and hardened broker tiers are not published and cannot be used as a fallback. Old team/broker configuration stays disabled; remove `mode` / `manifestPath` / `team` / `broker` fields before reconfiguring as personal. See the [configuration reference](../../reference/configuration.md) and [persistence and migrations](../../reference/persistence-and-migrations.md) for the full fields.
- Windows personal-store first initialization and legacy migration are described above; an untrusted store is never auto-repaired.
- Windows targets are unsupported; the Windows initiator and WSL onboarding are experimental.
- Turning off **SSH remote environments** unmounts the remote tools and shuts the control plane; started operations finish under admission and cleanup rules.

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| `owner-without-remote-protocol` / another instance holds the store | Another DSH instance without SSH holds the `$DSH_HOME` store lock; exit it and refresh |
| `endpoint-unverifiable` | Confirm the host is on the support matrix and all four SSH packages match |
| `ssh-config-not-linked` | Managed credentials exist but are not linked; choose "Link to ~/.ssh/config" |
| `access-key-reconcile-required` | Verify `authorized_keys` on the original host using the key id in the error, then retry |
| Helper install fails | Review the failing stage and guidance; if the remote may have changed, inspect the install directory and npm logs first |
| `helper-outdated` | Reinstall the Helper on that connection; registered roots stay valid |
| `unknown` + `reconcileId` | No automatic retry; reconcile on the remote first |
| `invalid-arguments` | Rejected before Registry admission and SSH/SFTP I/O; fix the field named by `message`/`hint` |

## Related documents

- [SSH remote Files capabilities](./ssh-remote-files.md): browse, preview, search, and download.
- [SSH remote contract](../../contracts/remote-environments.md): execution invariants and verification map.
- [SSH remote requirements](../../requirements/remote-environments.md): user journeys and acceptance.
- [SSH remote architecture](../../architecture/remote-environments.md): control plane, connections, and tools.
- [Configuration reference](../../reference/configuration.md) and [protocols and interfaces](../../reference/protocols-and-interfaces.md): current configuration, RPC, and error codes.
- [Historical archive index](../../reference/historical-archive.md): fixed-commit entry points for the old SSH reference and old detailed guide.
