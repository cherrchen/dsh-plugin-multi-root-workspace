# Personal SSH remote environments

中文: [ssh-remote-environments.md](./ssh-remote-environments.md)

Personal SSH is experimental and off by default. Once enabled, the Agent can use `remote_copy` and `remote_bash` on registered remote directories. The local DSH Host holds the SSH credentials, which processes running as the same OS user may be able to access.

> [!WARNING]
> **Platform and release prerequisites**:
> - Targets are **Linux** or **macOS** only; Windows targets remain unsupported. Linux and macOS initiators use the existing personal SSH path. The Windows initiator is a separate, default-off experiment: explicitly select native Windows OpenSSH or a trusted WSL distribution, and the backend must pass its own admission checks. This does not imply general Windows platform support.
> - Requires a DSH runtime inside the SSH support matrix (currently `0.2.2-rc.1` through `0.2.3-alpha.2`) with the four matching official SSH optional packages installed (`@deepseek-ai/dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh`, `dsh-sandbox-ssh`).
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

1. The choices are **Not selected (disabled)**, **Windows OpenSSH (no WSL)**, and the exact WSL distributions already registered in trusted Host configuration. The UI does not enumerate arbitrary distributions, probe runtimes automatically, or display/store trusted paths, deployment pins, or SSH credentials.
2. Switching or disabling requires a separate confirmation: it retires the current backend generation and may disconnect active remote connections. The new backend becomes effective only after all of its own independent admission evidence is present. B (Windows OpenSSH) and C (WSL Bridge) never borrow each other's evidence, and failure never falls back automatically.
3. After confirmation, the choice is written through the protected sidecar's scoped RPC and CAS, then the Host/Registry resolves it again. **Saved choice** and **Effective identity** are deliberately different facts: saving is not admission; only the effective identity and backend status reflect the Registry projection.
4. If the UI reports an untrusted or unreadable selection, a distribution without a trusted runtime, insufficient runtime evidence, or a concurrent conflict, repair or refresh as instructed. Do not edit the sidecar by hand or copy another runtime tree.

With personal custody enabled and both protected paths configured, viewing state does not require an effective initiator. Once a backend is effective, aliases are read only as literal entries from that backend's user configuration; Include directives are not expanded. If WSL still runs an old Bridge, its tool capability is unchanged, but the management surface is unavailable. Using the management surface requires explicitly deploying a Bridge that supports it and updating the trusted Host configuration; the Bridge is never upgraded automatically. A saved connection's SFTP directories can be browsed from the active workspace without registering a root, enabling copying, or linking a managed connection first. That request returns only directory names and paths. For managed connections, C uses one-time private files in the guest that are cleaned up after normal completion; cleanup is not guaranteed if the guest terminates abruptly. Scanning, saving, and connection testing require the currently wired backend; WSL also needs a Bridge with the corresponding management capability. Creating, editing, and removing bindings, as well as deleting a connection unused by every workspace, are protected local operations and do not require the backend to be online. Rebinding never inherits the old root registration: register it explicitly again. Local credential generation, private-key import, password custody, and removal are also protected local operations and do not require the backend to be online. On Windows, encrypted-key import uses only the package-owned, fixed-hash one-shot Askpass to remove the passphrase locally; the passphrase never enters argv, stdout/stderr, or diagnostics. This import control does not make a password usable for ordinary connections. Helper installation is available only through the currently wired B/C backend and requires an already usable saved key or host alias; it does not install an access key or make a password-only credential dialable. B managed-config linking is available; B can also install an access key for an already authorized managed private key, and a managed password that fits the one-shot Askpass limits can be used only for that installation flow. The password is not used for ordinary connections, helpers, or tool execution; C linking and model/tool admission for managed-credential environments remain refused. Viewing state or aliases does not open an SSH connection.

## Install the SSH dependencies for the current profile

Installing Multi-root Workspace makes the local workspace features available. After you confirm that you want to enable personal SSH, **Install SSH dependencies** opens automatically if the active profile needs attention. You can close it and check the four packages later in **Manage SSH environments**. If the dependencies are ready, proceed to connection setup.

There are two entries for the repair; either one writes only to the current profile and never asks you to install packages one by one or type a version.

1. **One-click Desktop install (when the launcher supports it)**: the dialog shows **Install and restart**. The Desktop launcher verifies the current Host, profile, and release, stops the Host and waits for it to exit, reuses the same install core as the command below, and restarts the same `desktop` profile with its original configuration. The button reports stopping, installing, restarting, and checking states. Web, older Desktop builds, and launchers without this capability do not show it.
2. **Copy install command (every host)**: click **Copy install command**, fully quit the affected DSH Host, and run it on the machine hosting DSH. The command uses the CLI at the **exact** release shown in the dialog, the exact profile and DSH Home, and runs one `dsh plugin --profile <name> add --save-exact` operation to align all four packages. For Web, use the machine running the Web Host; for Desktop, quit the app completely before running the command for the `desktop` profile. Repeating it is safe: a profile that is already aligned reports **ready** without another write.
3. Restart the Host with the same profile and reopen **Manage SSH environments**. If a dependency message remains, click **Recheck dependencies** and review the state of each package. The check only reads state. When the running Host detects repaired files, it still requires a restart.

Keep the three results apart:

- **Installed**: this command or launcher operation wrote the four packages;
- **Restart required**: the packages on disk are aligned, but this process still uses the dependencies it loaded at startup;
- **Ready**: the current Host resolves all four matching packages, so connection setup can proceed.

After changing DSH versions, run the command shown by the new Host to align all four packages. See the [SSH technical reference](../../reference/ssh-remote-environments.md#host-profile-依赖) for version and deployment details.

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
   - **Linking managed config**: if prompted that the config is not linked, click **Link ~/.ssh/config**. On Windows only B currently supports this operation: the plugin requires the protected derived `ssh_config` in the credential root to match the current configuration byte for byte, and `~/.ssh/config` must be an owner-protected, safely writable regular NTFS file. It writes a private backup in the same directory before prepending one `Include` line; repeating the operation is a no-op. Windows refuses symlinks/reparse points, multiple hard links, unsafe ACLs, and UTF-8 BOM input, and it does not automatically restore after an uncertain write—keep the backup for manual inspection/recovery. The existing POSIX behavior is different: it follows dotfile symlinks, including dangling links, and modifies the link target. Directory browsing uses a dedicated config and does not require linking, but model/tool admission for managed-credential environments remains closed on Windows. The C backend may use a Bridge with the dedicated access-key capability for the same scoped bootstrap, but C linking is not open yet.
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
