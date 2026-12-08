---
schema: 1
id: guide-installation
type: guide
status: current
lang: en
date: 2026-12-08
source_sha256: 505dc75dea9ed98d51759f74debf8970a90d129c021c4e175cd62f143a747633
---

# Installation, support matrix, and composition

[中文](./installation.md) ｜ [English](./installation.en.md)

[中文](./installation.md)

## Purpose and prerequisites

This guide is for DSH users preparing to install the plugin. It covers the four install sources, the exact support matrix, what `allowBuilds` authorizes, and what changes in the composition after installation.

Prerequisites: a working DSH (CLI profile or Desktop), and the profile you want to install into. The plugin is an out-of-tree bundle and modifies no upstream package.

## Usage

### Choose an install source

| Source | Command | Use case |
| --- | --- | --- |
| npm (recommended) | `dsh plugin --profile web add @dsh-electron/dsh-plugin-multi-root-workspace` | Prebuilt artifact, ready to use |
| tarball | `dsh plugin --profile web add ./dsh-electron-dsh-plugin-multi-root-workspace-<version>.tgz` | Intranet or offline delivery |
| GitHub | `dsh plugin --profile web add github:cherrchen/dsh-plugin-multi-root-workspace#v0.1.26` | Builds from source; requires an `allowBuilds` decision |
| Local source | `dsh plugin --profile web add /path/to/repo` | Development; run `CI=true pnpm install` and `pnpm build` first |

Choose `--profile` to match how you start DSH; the same applies to `headless` and other CLI profiles. DSH Desktop users install from the plugin manager by package name, then choose **Enable now**; fully exit Desktop (including tray) and start it again instead of hot-enabling. Hot-enabling can collide with an old provider still running and duplicate registrations; restart Desktop if startup reports an error.

Web/CLI installation or enablement also requires restarting the DSH process (stop and start the `dsh` service/process, or restart the Web Host carrying it); refreshing the browser page alone does not load the new plugin rows.

Full source install: `git clone`, run `CI=true pnpm install` and `pnpm build` in this repository, then pass the repository path to `dsh plugin add`. If `dsh` is not on PATH (for example when DSH runs from a source checkout), replace `dsh` with `pnpm dsh`.

### Support matrix

| DSH line | Supported releases |
| --- | --- |
| `0.1.5` | `0.1.5-rc.2` |
| `0.1.6` | `0.1.6-alpha.1`, `0.1.6-alpha.2` |
| `0.1.7` | `0.1.7-alpha.1`, `0.1.7-alpha.2`, `0.1.7-rc.1`, `0.1.7-rc.2` |
| `0.2.0` | `0.2.0-rc.1`, `0.2.0-rc.2` |
| `0.2.1` | `0.2.1-alpha.1` through `0.2.1-rc.5` |
| `0.2.2` | `0.2.2-alpha.2`, `0.2.2-alpha.3`, `0.2.2-rc.1` through `0.2.2-rc.5` |
| `0.2.3` | `0.2.3-alpha.2`, `0.2.3-alpha.3`, `0.2.3-alpha.4` |

This is an exact-release list, not a semver range. If the host release is not listed, or core `@deepseek-ai/dsh-*` packages mix versions, the security-related rows do not start and behavior equals an uninstalled plugin. See [release outside the support matrix](../troubleshooting/unsupported-dsh-release.md) for diagnosis, and [ADR-0009](../decisions/ADR-0009-dsh-compat-contract.md) for the rationale.

**SSH remote environments are a narrower subset**: only `0.2.2-rc.1` through `0.2.3-alpha.4` (8 releases), with four matching optional packages (`dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh`, `dsh-sandbox-ssh`), off by default. Older hosts still support local multi-root but have no SSH; see the [SSH overview](./user/ssh-remote-overview.md).

### allowBuilds

npm, tarball, and local-path installs do not need `allowBuilds`. `koffi` is an optional peer supplied by the host; at runtime the plugin resolves only the host copy and never installs a second one.

Only the GitHub source needs a decision: `add` runs this package's `prepare`, pnpm requires an explicit profile allowance, and it prints an exact key containing the source and commit. Writing that line into `allowBuilds` authorizes the package's build script to run on your machine (outside the agent sandbox):

```yaml
allowBuilds:
  '@dsh-electron/dsh-plugin-multi-root-workspace@github:cherrchen/dsh-plugin-multi-root-workspace#<commit>': true
```

The key must include the source and commit; a package name alone does not apply to a git source. Prefer a version ref (such as `#v0.1.26`) so a later push cannot silently change what runs. See [install stops at build approval](../troubleshooting/install-stops-at-build-approval.md).

## Behavior and limitations

After installation, `dsh --profile web --dump-config` differs as follows:

- upstream `fs-sandbox` and `sandbox` rows show `disabled: true`;
- a `# == @dsh-electron/dsh-plugin-multi-root-workspace` section is appended with compat, fs, sandbox, providers, scope, registry, instructions, lsp, workspace-files, process-fence, command, and the client carrier row.

`bash-sandbox` stays upstream: confined bash and PTY obtain roots through `ctx.sandbox`; the Full-access bypass is wrapped by `multi-root-process-fence` at the public entry points. The plugin adds no workspace read/write tools and modifies no upstream package.

Limitations:

- You still register additional roots in a session; with zero additional roots, behavior equals an uninstalled plugin.
- Startup is not promised outside the exact support matrix; do not use `warn` to bypass the local gate.
- Full-access partial denial on Windows needs an administrator-installed deny-token broker (Store/MSIX `pwsh` is refused; use MSI/ZIP and adjust PATH; reinstall the broker after upgrading the plugin); Linux needs a usable bwrap when a deny boundary exists. See [access levels](./user/access-levels.md).
- A GitHub-source build runs on your machine; `allowBuilds` is a permission decision, not a formality.
- Desktop manages its profile through its bundled CLI; do not change the same profile from CLI and Desktop at once.

## Troubleshooting

- Unsupported release or mixed install: see [release outside the support matrix](../troubleshooting/unsupported-dsh-release.md).
- GitHub install stops at build approval: see [install stops at build approval](../troubleshooting/install-stops-at-build-approval.md).
- Desktop installs without a bundle registration: see [Desktop install missing bundle](../troubleshooting/desktop-install-missing-bundle.md).
- Panel channel HTTP 405: see [panel channel HTTP 405](../troubleshooting/panel-channel-http-405.md).

## Related documents

- [User guide index](./README.md): task-oriented instructions.
- [Product definition](../requirements/product-definition.md): capability tiers and platform scope.
- [Local core architecture](../architecture/local-workspace.md): composition rows and provider replacement.
- [Build, test, and release gates](../development/build-test-release.md): building, testing, and release gates from source.
- [Detailed development workflow (historical/audit baseline)](../development/plugin-development-workflow.md): per-version matrix and platform detail.
- [Release workflow](../development/release-workflow.md): versions, tags, and publishing.
