---
schema: 1
id: index-docs-troubleshooting
type: index
status: current
lang: zh
date: 2026-12-08
---

# 故障排查（Troubleshooting）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存已复现、具有重复价值的故障处理经验：症状、适用范围、诊断、原因与解决方案。一次性报错不在此登记。

## 文档索引

- [client bundle 不进 web 启动图](./client-bundle-not-in-boot-graph.md)：footer 槽位注册静默失效的根因与修复。
- [面板报“无法连接到 dsh 主进程”（HTTP 405）](./panel-channel-http-405.md)：通道注册被 cordis 服务解析吞掉。
- [远端目录报 `NO_CIPHER_MATCH`](./ssh-stream-cipher-boringssl.md)：Electron/BoringSSL 的 PSK 套件回退。
- [面板 SSH 区块只显示“操作失败”](./ssh-panel-operation-failed.md)：volatile 字段泄漏导致视图解析失败。
- [根目录登记被另一个 DSH 进程占用](./registry-owned-by-another-process.md)：共享 `$DSH_HOME` 的 lease 与接管。
- [DSH 版本不在支持矩阵上](./unsupported-dsh-release.md)：`unsupported` / `mixed` / `incomplete` 判定与提升流程。
- [安装停在构建授权](./install-stops-at-build-approval.md)：`allowBuilds` 的来源与恢复。
- [DSH Desktop 安装后缺少 bundle 登记](./desktop-install-missing-bundle.md)：重复注册与 remove/add 恢复。
- [Files 页签根选择器退化](./files-switcher-degraded.md)：`data-files-*` 钩子失效的三态目检。
- [启动器报 profile-core-mixed / profile-core-copy](./profile-core-mixed.md)：共享上游包双份单例。
- [历史归档索引](../reference/historical-archive.md)：旧依赖告警等归档条目；当前安全策略以 `SECURITY.md` 与依赖审计为准。
- [Windows 首次启用个人 SSH 报存储不可信](./windows-personal-store-untrusted.md)：受保护存储目录、初始化与迁移。
- [Windows deny broker：打包应用子进程令牌不一致](./windows-deny-broker-packaged-child.md)：Store 版 `pwsh.exe` 别名、fail-closed 诊断与本地验证。

## 维护规则

- 每条记录按模板写清症状、适用范围、诊断、原因、解决方案与可选验证/回退。
- 只记录已复现的问题；未确认原因的内容先放在计划或 issue，不写成故障条目。
- 引用源码、命令与错误码时必须具体；不记录凭据、文件内容或用户隐私。
- 修改后运行 `pnpm docs:check`。
