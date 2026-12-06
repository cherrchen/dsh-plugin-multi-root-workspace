# Personal SSH remote environments

中文: [ssh-remote-environments.md](./ssh-remote-environments.md)

Personal SSH is experimental and off by default. Once enabled, the Agent can use `remote_copy` and `remote_bash` on registered remote directories. The local DSH Host holds the SSH credentials, which processes running as the same OS user may be able to access.

> [!WARNING]
> **Platform and release prerequisites**:
> - Targets are **Linux** or **macOS** only; Windows targets remain unsupported. Linux and macOS initiators use the existing personal SSH path. The Windows initiator is a separate, default-off experiment: explicitly select native Windows OpenSSH or a trusted WSL distribution, and the backend must pass its own admission checks. This does not imply general Windows platform support.
> - Requires a DSH runtime inside the SSH support matrix (currently `0.2.2-rc.1` through `0.2.3-alpha.4`) with the four matching official SSH optional packages installed (`@deepseek-ai/dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh`, `dsh-sandbox-ssh`).
>
> If a Windows Host reports that SSH is deferred on this platform, this is a support limit, not a credential or Helper installation error. Installing OpenSSH or WSL does not enable SSH in the plugin.

## Remote access boundaries

1. The model accesses remote directories through explicit `remote_copy` and `remote_bash` calls.
2. Every call goes through two-phase Registry admission (preparation + pre-launch/pre-publish recheck).
3. In a `read-only` session, remote writes, remote commands, and transfers targeting a remote destination are refused.
4. A remote binding must be **registered** for the workspace before the model can use it; file publishing stages to a temporary file, verifies, and hardlinks without overwriting existing files.

## Enabling personal SSH

1. Open sidebar **Plugins** → **Multi-root Workspace** detail page.
2. On the settings card, turn on **SSH remote environments** (marked with a warning **Experimental** tag).
3. Read the risk confirmation dialog, check the acknowledgment box, and click **Confirm and enable** (cancelling keeps it off).
4. Open the management UI from either entry point:
   - **Plugin detail page**: once enabled, a **Remote SSH → Manage** button appears at the top of the card (manages global connections without an active session).
   - **Workspace Folders dialog**: click **Folders** at the bottom of the sidebar (or the New Session hero entry) → under **Remote working directories**, click **Manage SSH remotes…**.

## Windows initiator backend (Windows Host only)

On a Windows Host, **SSH settings** contains an additional **Initiator** section. It appears only in the global Settings entry on the plugin detail page; the project-level Workspace Folders dialog does not present it as project state.

1. Choose the backend type first: **Not selected (disabled)**, **Windows OpenSSH (no WSL)**, or **WSL (Linux distribution)**; choosing WSL reveals the distribution picker. Candidates are the distribution installed on this Host plus exact trusted Host rows; system distributions such as `docker-desktop` never appear. The UI does not display or store trusted paths, deployment pins, or SSH credentials.
2. If the chosen distribution has no Bridge yet, a three-step guide appears: run `command -v node ssh npm` inside it and enter the three absolute paths (`npm` is often a symlink; the Host resolves it); confirm so the Host deploys the packaged, version-locked Bridge; then still confirm the switch. Deployment writes only into that distribution and replaces its earlier record; old generations stay on disk and are never cleaned up or upgraded automatically.
3. Switching or disabling requires a separate confirmation: it retires the current backend generation and may disconnect active remote connections. The new backend becomes effective only after all of its own independent admission evidence is present. B (Windows OpenSSH) and C (WSL Bridge) never borrow each other's evidence, and failure never falls back automatically.
4. After confirmation, the choice is written through the protected sidecar's scoped RPC and CAS, then the Host/Registry resolves it again. **Saved choice** and **Effective identity** are deliberately different facts: saving is not admission; only the effective identity and backend status reflect the Registry projection.
5. If the UI reports an untrusted or unreadable selection, a distribution without a trusted runtime, insufficient runtime evidence, or a concurrent conflict, repair or refresh as instructed. Do not edit the sidecar by hand or copy another runtime tree.

With personal custody enabled and both protected paths configured, viewing state does not require an effective initiator. Once a backend is effective, aliases are read only as literal entries from that backend's user configuration; Include directives are not expanded. If WSL still runs an old Bridge, its tool capability is unchanged, but the management surface is unavailable. Using the management surface requires explicitly deploying a Bridge that supports it and updating the trusted Host configuration; the Bridge is never upgraded automatically. A saved connection's SFTP directories can be browsed from the active workspace without registering a root, enabling copying, or linking a managed connection first. That request returns only directory names and paths. For managed connections, C uses one-time private files in the guest that are cleaned up after normal completion; cleanup is not guaranteed if the guest terminates abruptly. Scanning, saving, and connection testing require the currently wired backend; WSL also needs a Bridge with the corresponding management capability. Creating, editing, and removing bindings, as well as deleting a connection unused by every workspace, are protected local operations and do not require the backend to be online. Rebinding never inherits the old root registration: register it explicitly again. Local credential generation, private-key import, password custody, and removal are also protected local operations and do not require the backend to be online. On Windows, encrypted-key import uses only the package-owned, fixed-hash one-shot Askpass to remove the passphrase locally; the passphrase never enters argv, stdout/stderr, or diagnostics. This import control does not make a password usable for ordinary connections. Helper installation is available only through the currently wired B/C backend and requires an already usable saved key or host alias; it does not install an access key or make a password-only credential dialable. B managed-config linking is available; B can also install an access key for an already authorized managed private key, and a managed password that fits the one-shot Askpass limits can be used only for that installation flow. The password is not used for ordinary connections, helpers, or tool execution; C linking and model/tool admission for managed-credential environments are not accepted as verified; where applicable they require explicit C linking and current-generation proof, and remain refused when that proof is absent. Viewing state or aliases does not open an SSH connection.

## Install, upgrade, and restart the SSH dependencies for the current profile

Installing Multi-root Workspace makes the local workspace features available. After you confirm that you want to enable personal SSH, the matching dependency repair dialog opens if the active profile needs attention. You can close it and check the four packages later in **Manage SSH environments**. If the dependencies are ready, proceed to connection setup.

The flow has three separate stages: **install or upgrade**, **restart the Host**, and **check again**. The four packages are written only to the current profile; you never install them one by one or type a version.

1. **One-click install / repair / upgrade (when the Host supports it)**:
   - `ssh-deps-missing` shows **Install SSH runtime**;
   - `ssh-deps-partial` shows **Repair SSH runtime**;
   - `ssh-deps-version` opens the dedicated **SSH runtime upgrade required** dialog with the current profile, the Host's exact DSH release, the current state of all four packages, and the target version. The upgrade writes only this profile's dependencies; it does not change workspaces, SSH connections, credentials, or bindings. Do not close the Host while **Upgrade SSH runtime** is running. A failure leaves a retryable error summary.
   - **Later** only closes the prompt; it does not repair the profile, and the management surface keeps a prominent upgrade entry. The same profile, Host release, and four-package state is not auto-shown repeatedly. If any of those facts changes, the prompt may appear again.
2. **Copy command (the fallback when one-click install is unavailable)**: click **Copy install command** or **Copy upgrade command**, fully quit the affected DSH Host, and run the command on the machine hosting DSH. The command uses the CLI at the **exact** release shown in the dialog, the exact profile and DSH Home, and runs one `dsh plugin --profile <name> add --save-exact` operation to align all four packages. Repeating it is safe: a profile that is already aligned reports **ready** without another write.
3. **Restart and check again**: whenever the operation really wrote the profile — initial install, completion, or upgrade — the UI enters restart guidance. A Desktop launcher with restart capability shows **Restart Host**. Without that capability, no pretend restart button is shown: fully quit and restart the current DSH Host, then click **I restarted; check again**. The `ssh-deps-restart` state itself enters the same guidance instead of showing install or upgrade buttons again.

Keep the four outcomes apart:

- **Initial install / completion finished**: missing or partial packages were written at the current Host's exact version;
- **Upgrade / realignment finished**: older packages left behind by a Host upgrade were realigned to the current Host's exact version;
- **Restart required**: the packages on disk are aligned, but this process still uses the dependencies it loaded at startup;
- **Ready**: the current Host resolves all four matching packages, so connection setup can proceed.

`ssh-deps-private`, `ssh-deps-resolution`, `ssh-host-unsupported`, and `ssh-host-platform` cannot be repaired in one click; use the diagnostic in the dialog to inspect the installation source, Host platform, and release. See the [SSH technical reference](../../reference/ssh-remote-environments.md#host-profile-依赖) for version and deployment details.

## Set up connections and directory bindings

With the profile ready, configure connections and bindings in the GUI. No root access, separate system account, or deployment manifest is required.

### Step 1: Prepare credentials (pick one)

- **Option A: Use an existing `~/.ssh/config` host alias**
  - Ensure your `~/.ssh/config` has a `Host <alias>` block (`HostName`, `User`, `IdentityFile`, etc.) and that your `~/.ssh/known_hosts` contains **exactly one** matching host key entry.
- **Option B: Use plugin-managed credentials**
  1. In **SSH settings**, select **SSH keys** in the sidebar (or click **Manage credentials** while adding a connection).
  2. Click **Add credential** and, in the dialog that opens, pick a method first, then fill in its fields:
     - **Generate key**: enter a label; the plugin generates an ed25519 keypair. Click the **Copy public key** icon on the credential card and append it to `~/.ssh/authorized_keys` on the remote host.
     - **Import private key**: enter a label and paste a private key, then ensure the corresponding public key is authorized on the remote host. Windows accepts unencrypted keys and can also import passphrase-protected keys through the package-owned, fixed-hash one-shot Askpass; the passphrase reaches that fixed helper only through a one-shot protected file reference. A wrong passphrase or a missing/tampered artifact fails with the fixed import error. Private-key material stays inside the protected local credential root (owner ACLs on Windows, private permissions on POSIX).
     - **Save password**: enter a label and password. Windows stores it in the protected local credential root; it is not ordinary dial-up authentication and cannot be used for helpers or tool execution. On the native Windows OpenSSH backend, a password that fits the one-shot Askpass limits can be used for the one-time bootstrap in **Install access key** below: 1–4096 bytes of valid UTF-8 with no NUL, CR, or LF. Other byte shapes refuse before generation or dialing; use the private-key flow instead.

### Step 2: Add a connection

1. Select **Remote connections** in the sidebar and click **Add connection** below the list.
2. **Step 1 (Connection and host key)**:
   - Choose **SSH host alias** or **Managed credential**, fill in display name, remote platform (`Linux` / `macOS`), and `user@hostname:port` (when using an alias, host/port/user are resolved automatically by `ssh -G` during scanning).
   - Click **Scan and test connection**, pick one of the scanned host-key fingerprints in the same step, then click **Confirm and save**; click **Back** to return to the form.
3. **Step 2 (Connection setup)**:
   - **Install access key**: on Windows this is supported for a managed-credential connection on the native Windows OpenSSH backend or a WSL Bridge backend with the dedicated access-key capability. Click **Install access key** so the plugin logs in once with the saved original private key, or with a conforming saved password through a one-shot protected Askpass file reference; the password never enters argv, the ordinary runtime environment, or persistent remote configuration. The flow writes only the complete generated `dsh-<id>` public-key line to remote `authorized_keys`; repeating it is a no-op. If the result is uncertain or exact rollback cannot be proven, use the key ID in the error to inspect the remote authorization manually. This does not open ordinary password login; Linux/macOS keeps its existing password flow.
   - **Linking managed config**: if prompted that the config is not linked, click **Link ~/.ssh/config**. B verifies its protected derived config on Windows; the user config must be a regular NTFS file with a safe ACL, no reparse point, no additional hard links, and no UTF-8 BOM. C uses the active Bridge's Link capability to publish only the required managed material into the selected distribution's private Linux filesystem; it does not synchronize other distributions. Link backs up the user config before prepending the Include. If the outcome is uncertain, it leaves the backup in place rather than restoring automatically. POSIX behavior is unchanged: it follows dotfile symlinks (including dangling links) and applies the edit to the target. The binding form's directory picker uses a dedicated management config and does not require Link; on Windows, Files and tools using a managed credential require a fresh Link proof for the active backend.
   - **Install helper** (recommended; required for command execution and object-identity verification): available only through the currently wired Windows OpenSSH or WSL Bridge backend, using an already usable saved key or host alias. It does not install an access key and does not make a password-only credential dialable. Optionally click **Detect Node**, then click **Install helper**; the plugin installs the exact host- or current-Bridge-matching `@deepseek-ai/dsh-ssh` version under `~/.dsh-helper/<version>` and writes an entry script that re-verifies the whole installed dependency file set on every launch (requires remote Node.js 24.9.0 or later at a normalized absolute path, a working npm, and a writable installation directory). After remote verification, the Host must still commit the record through the protected local CAS before the connection state shows the helper; WSL also needs a current Bridge with that management capability. If the remote PATH selects an older version, enter the absolute path to the newer Node executable in the connection card's installation form. Successful installation by itself does not open model/tool admission for managed-credential environments.
   - Check **Allow command execution** (requires the helper) and/or **Allow file transfer**, then click **Finish**.

### Step 3: Bind a directory to the workspace and register

Connections are plugin-global, while directory bindings belong to each workspace. **This step requires the Workspace Folders panel with an active session**:

1. Open **Folders** from the sidebar and click **Manage remote Root bindings** in the **Remote working directories** section.
2. Click **Add binding** and complete the two guided steps:
   - **Bind directory**: pick an existing SSH connection; enter a normalized absolute POSIX path (for example `/srv/work/app`), or click **Browse…** to pick a directory over read-only SFTP; check **Allowed actions**: `read`, `write`, `execute` (`execute` requires a connection with the helper installed and exec enabled); if using `remote_copy` between local and remote roots, check **Allow copying files to the remote host** / **Allow copying files to the local machine** for `primary` or any available additional root. Click **Next** to save the binding.
   - **Confirm and register**: review the environment, path, actions, and transfer summary, then click **Register to workspace**. Registration connects to the remote host to verify the directory exists and is not redirected via symlinks. Once the pane shows **Registered**, the endpoint is available to the model.

> [!TIP]
> Before deleting a connection, unbind all workspace bindings referencing it — in the bindings dialog, or via **Remove** in the remote row's `…` menu (in personal mode, remove revokes the registration and unbinds at once) — `environment-in-use` otherwise. If editing permissions or updating the connection marks an endpoint **Withheld**, click **Register** again from the `…` menu. To change a bound directory's path, actions, or local transfers, click **Edit** in that row's `…` menu — it opens the bindings dialog directly into that binding's edit form.

## Browsing a remote directory in the Files tab (optional)

A registered binding can also appear in the **Files tab's root-switcher menu**, letting you browse the remote directory level by level just like a local additional root. This is an off-by-default, per-binding opt-in. Both pure-SFTP connections and connections with a Helper installed can enable it; a Helper connection is admitted through an independent SFTP v3 path verification and this does not weaken the Helper object authorization used by `remote_bash` / `remote_copy`.

On a Windows Host, Files also works with the active Windows OpenSSH backend or a WSL Bridge that provides the Files capability. Older Bridges can still run their existing tools but do not provide remote Files; explicitly deploy a new trusted Bridge generation. Managed credentials must pass the current generation's Link check.

### Enabling it

Tick **Workspace file features** in any binding-editing surface: the binding step of **+ → Add remote working directory**, **Add binding** in the project bindings dialog, an existing binding's **Edit** form, or **Edit capabilities** in the remote row's `…` menu. It is one merged switch that enables browsing, preview, search, and download together; it is available only when **read** is also ticked.

This is a **deployment assertion**: you declare that the paths on the remote machine are stable while you browse, preview, search, and download. Host-side manifest validation stays authoritative — the binding still records the four assertions separately; the interface simply presents them as one feature. The remote SSH server must also provide the SFTP v3 subsystem. Installing the Helper no longer blocks enabling; a Helper connection completes both the Helper object verification and the browsing-only SFTP path verification during registration, and fails registration if either fails.

If an older binding had **List in Files** enabled, the new switch appears on. Saving with the switch still on writes all four settings, even if you only changed a local transfer pairing. If a registered binding previously enabled only some of the features, it moves to **Withheld**, and all four features take effect after you register it again.

Toggling the checkbox **changes the binding's identity**: after saving, the binding enters the `withheld` state; click **Register** in the row's `…` menu to complete a real connection check and restore it. For a Helper connection, registration performs both the Helper object verification used by `remote_bash` / `remote_copy` and the independent SFTP path verification used only for browsing.

### Supported and unsupported actions

- **Supported**: selecting the remote binding as the current root in the Files tab (the menu row reads like `out · Build Box (device) · /srv/root · SSH`), expanding level by level to browse names and types; names containing spaces, Unicode or a literal backslash are displayed verbatim. File and directory rows have a context menu that copies the entry's absolute remote path (spelled from the server-advertised root path under the latest authorization view).
- **Unsupported**: "open in app" and writing or modifying remote files. Opening/previewing, save-as and workspace search are enabled together by the same **Workspace file features** switch, described below.
- **No watching**: the remote tree does no filesystem watching, no polling and no automatic re-listing. Directories are listed on demand — on expansion or a manual refresh.

### Refresh and invalidation

File features use the configured remote path. If a remote application replaces `/srv/work/app` with another real directory at the same path between operations, a later operation can read the new directory once the host's path and authorization checks pass. The `stable-path` assertion requires the relevant paths to stay stable for the duration of each operation. See [ADR-0055](../../decisions/ADR-0055-merged-workspace-file-opt-ins.md#决策).

While browsing, the plugin holds an **authorization metadata lease** with the host (it only re-checks the token and the registration state — it produces no remote file I/O). The remote tree invalidates immediately and falls back to the primary root when any of these happen: re-registration, token replacement, binding edit or removal, remote environment or connection loss. Re-selecting browses under the new authorization. Hiding the tab or switching sessions releases the lease at once; reopening re-validates authorization rather than reusing cached listings.

Failures (for example permission denied or a remote timeout) render as an in-row error without emptying the tree; only authorization-class changes end the current browse.

### Previewing remote files (optional)

With **Workspace file features** enabled, remote file rows in the Files tab open a read-only preview. Preview shares the one switch and the one deployment assertion with browsing, search, and download, and likewise requires **read**.

The preview is read-only and follows the regular file viewer's interaction model: the tab carries the same colored file-type icon as the host, the header shows the path, Markdown/code/plain-text views can be selected, source view supports line numbers, copying and line wrapping, and the refresh and folder navigator controls sit at the right. The navigator can be resized like the host one and moves between wide, overlay and narrow layouts. Markdown is still a bounded subset (no images, links or arbitrary markup); anything larger than the size limit or not text shows "cannot be previewed". The host's open-in-app handoff is intentionally absent. The folder navigator inside the preview is read-only too — it does not watch the remote and never caches beyond the grant; when authorization lapses the preview expires immediately and the file must be reopened from Files.

Like browsing, this feature is part of the **deployment assertion** — saving moves the binding to `withheld` and it takes effect only after re-registration. The preview transport covers the same host versions as SSH remote browsing; on a host outside the SSH support matrix the setting can be saved but the host never issues the preview capability, so file rows stay inert, and upgrading later needs no re-ticking.

With preview enabled, a remote file row's context menu also offers **Open in sidebar** and **Open in floating panel** ahead of the copy-path item (same order as the native row menu); both ride the same read-only preview channel and grant nothing new.

### Searching file names and paths inside a remote root (optional)

With **Workspace file features** enabled, the Files tab (and the preview's folder navigator) searches the remote root by file name or relative path, like a local root. Search shares the one switch and the one deployment assertion with browsing, preview, and download, and likewise requires **read**.

The search is a bounded traversal on the managed SFTP channel: a query without `/` matches file **names** as a lowercase substring, a query with `/` matches the root-relative path; directories never match directly and appear only as ancestors of matched files. Search settings let you show hidden entries, set exclusions, and respect ignore files. Remote exclusions preserve literal backslashes in file names. You can enable up to 64 rules at a time. Previously saved rules above that limit remain in the list with their switches off. Search reads only in-root `.rgignore`, `.ignore`, `.gitignore` and `.git/info/exclude`. The last two apply within their own Git repository. Hidden entries explicitly allowed by ignore rules can still match. Search skips global and per-user ignore files, symlinks, and special files.

Traversal depth, directory and entry counts, duration and the ignore-file budget are all capped, as are the result count and the encoded answer size: hitting a traversal/ignore bound marks the answer "incomplete", hitting a result bound marks it "truncated" — the two flags are distinct and neither aborts the search. Result rows can be opened directly (with preview enabled), right-clicked to copy their path, and mark the currently previewed file.

Like browsing and preview, this feature is part of the **deployment assertion**. You can register a new binding in the same wizard. Editing a registered binding moves it to `withheld` until you re-register it. When the host does not issue the search capability — a runtime older than the surface's version floor, or a binding without the tick — the Files tab shows no search entry; on a host outside the SSH support matrix the setting can be saved but stays inert, and upgrading later needs no re-ticking.

### Downloading remote files to this client (optional)

With **Workspace file features** enabled, a remote file row's context menu gains a **Download file** item. Download shares the one switch and the one deployment assertion with browsing, preview, and search, and likewise requires **read**.

The download pulls sequential 256 KiB frames over the managed SFTP channel: a single file caps at 16 MiB, at most 2 transfers run at once, and the whole transfer is bounded by 120 s total and 12 s idle — exceeding either fails or aborts it. A cancellable progress notice shows while bytes stream; cancelling is normal and reports no error. Only after the host and the client have both verified the sha256 of the complete bytes does the native save pipeline take over — Desktop shows a save-as dialog (overwrite confirmation belongs to the OS dialog), Web issues a browser download (the answer means "download started", not "saved"). **The handoff is irreversible**: once the bytes reach the browser or the native dialog the UI cannot recall them and fetches nothing further; the suggested name is only a basename sanitized of Windows-forbidden characters, and no remote absolute path is written to or shown on the local side. Directory rows never offer the item.

Like the other features, this is part of the **deployment assertion**. You can register a new binding in the same wizard. Editing a registered binding moves it to `withheld` until you re-register it. When the host does not issue the download capability — a runtime older than the surface's version floor, a host without the native save service, or a binding without the tick — the menu shows no download item; on a host outside the SSH support matrix the setting can be saved but stays inert, and upgrading later needs no re-ticking.

## Using the remote tools

The model reaches a registered remote directory only through `remote_copy` and `remote_bash`. Both copy endpoints take the same fields, and an **omitted** `environmentId` means the local workspace: the local primary root is `local:primary` (omit `environmentId`, use `rootId` `primary`), an additional root uses its registered `aliasId` (for example `docs`), and a remote endpoint must name `environmentId` explicitly with the `rootId` registered in the bindings dialog. `relativePath` is a normalized relative POSIX path to one regular file inside the root; it may not start with `/` or contain `.` or `..` segments.

One upload and one download call:

```json
{"from":{"rootId":"primary","relativePath":"dist/app.tar"},
 "to":{"environmentId":"build","rootId":"app","relativePath":"in/app.tar"}}
```

```json
{"from":{"environmentId":"build","rootId":"app","relativePath":"out/app.tar"},
 "to":{"rootId":"primary","relativePath":"dist/app.tar"}}
```

A copy handles one regular file and the destination must not exist: the target is created with mode 0600, the source mtime and executable bit are not preserved, and an existing file is never overwritten. To move several files, pack them inside an authorized root first (for example `tar -cf dist/app.tar -C dist .`), copy the archive as one file, and unpack it on the destination side.

`remote_bash` gives stdout and stderr a 64 KiB preview budget each by default, including JSON escaping. Pass `maxOutputBytes` to request a larger preview within the connection limit. `totalBytes` is the raw byte count, and `droppedBytes` counts raw bytes omitted from the preview. A count is `null` when it cannot be determined exactly. For large output, redirect to a file inside an authorized remote root, for example with `command > /srv/work/build.log 2>&1`. Read the file in sections with `remote_bash` (`sed -n '1,200p' …` or `tail -n 200 …`) or copy it back.

Failures carry a stable `code`, a short `message`, and a `hint`. Endpoint errors can list up to six compatible candidates per direction, including eligible local roots. For `unknown`, `admitted-may-start`, or `scope: "unconfirmed"`, verify the remote state before deciding whether to retry. An `unknown` result includes a `reconcileId` to help reconcile the operation.

## Disabling SSH and troubleshooting

Turn off **SSH remote environments** in the plugin settings to shut down the remote tools and control plane. To reuse a profile from an earlier broker experiment, see the [configuration migration notes](../../reference/ssh-remote-environments.md#停用的旧配置).

### Common errors and diagnostics

- **`owner-without-remote-protocol`**: another DSH instance without the SSH remote plane enabled (for example, an unpatched Desktop instance) holds the `$DSH_HOME` storage lease. Quit that instance and refresh.
- **`endpoint-unverifiable`** — Check that the Host uses a supported DSH release and has all four matching SSH packages installed.
- **`ssh-config-not-linked`** (Personal mode): a managed credential environment exists, but the generated config is not yet linked into `~/.ssh/config`. Click **Link ~/.ssh/config** under **Remote connections**.
- **`access-key-reconcile-required`**: installation or rollback could not be confirmed. Use the key ID in the error message to check `authorized_keys` on the original SSH host before retrying.
- **Helper installation failed**. The connection screen shows the stage, what to do next, and expandable technical details. If remote files may have changed, check the server’s installation directory and npm logs first. If the remote Helper was verified and Host registration is unconfirmed, reload the connection state before deciding whether to reinstall. See [SSH troubleshooting](../../troubleshooting/ssh-panel-operation-failed.md#helper-安装诊断).
- **`helper-outdated`**: the recorded helper on a desktop Host has no BoringSSL transport entry; click **Install helper** again on that connection card. Registered Roots stay valid and do not need re-registration.
- **`unknown` result with `reconcileId`**: connection dropped after a remote command started or after sending a file publish request. Tools never auto-retry to avoid duplicate execution or overwrites; reconcile on the remote host or in the Broker audit log using `reconcileId`.
- **`invalid-arguments`**: the tool refused structurally invalid arguments before Registry admission and any SSH/SFTP I/O; `message` names the offending field (for example `"to.relativePath" is required`). Fix the fields named by `hint` and retry.

For protocol schemas, full refusal codes, and architectural invariants, see the [SSH remote environments reference](../../reference/ssh-remote-environments.md) and the [control plane reference](../../reference/multi-environment-control-plane.md).
