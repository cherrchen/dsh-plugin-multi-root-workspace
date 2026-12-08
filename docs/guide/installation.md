---
schema: 1
id: guide-installation
type: guide
status: current
lang: zh
date: 2026-12-08
---

# 安装、支持矩阵与组合

[中文](./installation.md) ｜ [English](./installation.en.md)

## 用途与前提

本指南面向准备安装本插件的 DSH 用户，说明四种安装来源、精确支持矩阵、`allowBuilds` 的含义，以及安装后组合里实际发生的变化。

前提：你已有可运行的 DSH（CLI profile 或 Desktop），并知道要安装到哪个 profile。插件是 out-of-tree bundle，不修改上游任何包。

## 使用方法

### 选择安装来源

| 来源 | 命令 | 适用情形 |
| --- | --- | --- |
| npm（推荐） | `dsh plugin --profile web add @dsh-electron/dsh-plugin-multi-root-workspace` | 预构建产物，即装即用 |
| tarball | `dsh plugin --profile web add ./dsh-electron-dsh-plugin-multi-root-workspace-<version>.tgz` | 内网或离线交付 |
| GitHub | `dsh plugin --profile web add github:cherrchen/dsh-plugin-multi-root-workspace#v0.1.26` | 从源码构建；需要 `allowBuilds` 表态 |
| 本地源码 | `dsh plugin --profile web add /path/to/repo` | 开发调试；先 `CI=true pnpm install`、`pnpm build` |

`--profile` 按实际启动方式选择；`headless` 等 CLI profile 同理。DSH Desktop 用户在插件管理页输入包名安装，装好后点“立即启用”；随后完全退出 Desktop（含托盘）再启动，不要只热启用。热启用可能与仍在运行的旧 provider 冲突并导致重复注册；若启动报错，重启 Desktop。

Web / CLI 安装或启用后同样需要重启 DSH 进程（停止并重新启动 `dsh` 服务/进程，或重启承载它的 Web Host）；只刷新浏览器页面不会加载新插件行。

从源码安装的完整准备：`git clone` 后在本仓库执行 `CI=true pnpm install`，再 `pnpm build`，最后把仓库路径交给 `dsh plugin add`。如果 `dsh` 不在 PATH 中（例如用源码仓库运行 DSH），把命令里的 `dsh` 换成 `pnpm dsh`。

### 支持矩阵

| DSH 系列 | 受支持版本 |
| --- | --- |
| `0.1.5` | `0.1.5-rc.2` |
| `0.1.6` | `0.1.6-alpha.1`、`0.1.6-alpha.2` |
| `0.1.7` | `0.1.7-alpha.1`、`0.1.7-alpha.2`、`0.1.7-rc.1`、`0.1.7-rc.2` |
| `0.2.0` | `0.2.0-rc.1`、`0.2.0-rc.2` |
| `0.2.1` | `0.2.1-alpha.1` 至 `0.2.1-rc.5` |
| `0.2.2` | `0.2.2-alpha.2`、`0.2.2-alpha.3`、`0.2.2-rc.1` 至 `0.2.2-rc.5` |
| `0.2.3` | `0.2.3-alpha.2`、`0.2.3-alpha.3`、`0.2.3-alpha.4` |

这是精确版本清单，不是 semver 范围。宿主版本不在表内，或 `@deepseek-ai/dsh-*` 核心包混装不同版本时，安全相关行不启动，行为等同未安装；诊断见[版本不在支持矩阵](../troubleshooting/unsupported-dsh-release.md)。原因见 [ADR-0009](../decisions/ADR-0009-dsh-compat-contract.md)。

**SSH 远端环境是更窄的子集**：只有 `0.2.2-rc.1` ～ `0.2.3-alpha.4` 这 8 个版本，且需四个同版可选包（`dsh-ssh`、`dsh-fs-ssh`、`dsh-subprocess-ssh`、`dsh-sandbox-ssh`），默认关闭。旧版本仍支持本地多根，但没有 SSH；详见[SSH 概览](./user/ssh-remote-overview.md)。

### allowBuilds

npm、tarball 与本地路径安装不需要 `allowBuilds`。`koffi` 是可选 peer，由宿主提供；插件运行时只解析宿主副本，不安装第二份。

只有 GitHub 源码来源需要一次表态：`add` 会运行本包的 `prepare`，pnpm 要求 profile 明确允许，并打印一行含来源与 commit 的 exact key。把那一行原样写进 `allowBuilds` 意味着允许该包的构建脚本在你的机器上执行（不在 agent 沙箱内）：

```yaml
allowBuilds:
  '@dsh-electron/dsh-plugin-multi-root-workspace@github:cherrchen/dsh-plugin-multi-root-workspace#<commit>': true
```

键必须带来源与 commit；只写包名对 git 来源不生效。建议锁定版本 ref（如 `#v0.1.26`），不要让推送悄悄改变运行内容。诊断见[安装停在构建授权](../troubleshooting/install-stops-at-build-approval.md)。

## 行为与限制

安装后，`dsh --profile web --dump-config` 的差异是：

- 上游 `fs-sandbox` 与 `sandbox` 两行 `disabled: true`；
- 追加 `# == @dsh-electron/dsh-plugin-multi-root-workspace` 段：compat、fs、sandbox、providers、scope、registry、instructions、lsp、workspace-files、process-fence、command 与 client 载体行。

`bash-sandbox` 保持上游：受限 bash 与 PTY 经 `ctx.sandbox` 取根；Full-access bypass 由 `multi-root-process-fence` 包装公开入口。插件不新增工作区读写工具，不修改上游包。

限制：

- 安装后仍需要在会话中登记附加根；零附加根时行为与未安装一致。
- 精确支持矩阵之外不承诺启动；不要用 `warn` 绕过本地门禁。
- Full-access 的局部拒写在 Windows 需要管理员安装 deny-token broker（Store/MSIX `pwsh` 被拒，用 MSI/ZIP 并调整 PATH；升级插件后重装 broker）；Linux 有拒写边界时需要可用的 bwrap。详见[访问级别](./user/access-levels.md)。
- GitHub 来源的构建发生在你的机器上；`allowBuilds` 是权限表态，不是形式步骤。
- Desktop 的 profile 管理使用其内置 CLI；CLI 与 Desktop 不要同时改同一 profile。

## 故障排查

- 启动报不支持版本或混装：见[版本不在支持矩阵](../troubleshooting/unsupported-dsh-release.md)。
- GitHub 安装停在构建授权：见[安装停在构建授权](../troubleshooting/install-stops-at-build-approval.md)。
- Desktop 安装后插件页缺少 bundle 登记：见[Desktop 安装后缺少 bundle 登记](../troubleshooting/desktop-install-missing-bundle.md)。
- 面板通道 405：见[面板通道 HTTP 405](../troubleshooting/panel-channel-http-405.md)。

## 相关文档

- [用户指南索引](./README.md)：按功能拆分的操作说明。
- [产品定义](../requirements/product-definition.md)：能力分层与平台范围。
- [本地核心架构](../architecture/local-workspace.md)：组合行与 provider 替换。
- [构建、测试与发版门禁](../development/build-test-release.md)：从源码构建、测试与发版门禁。
- [详细开发工作流（历史/审计基线）](../development/plugin-development-workflow.md)：逐版本矩阵与平台细节。
- [发版流程](../development/release-workflow.md)：版本、tag 与发布。
