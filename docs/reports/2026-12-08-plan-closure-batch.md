---
schema: 1
id: report-2026-12-08-plan-closure-batch
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 66522116a167c97daaf2802f944b4d2fb84397db
result: pass-with-limitations
---

# 计划关闭批次：Windows 发起端、个人存储、WSL 与远端 Files

## 范围与结论

本报告关闭四组已发版计划，并记录其完成状态与遗留限制：

1. Windows Host SSH 发起端（OpenSSH / WSL）计划与交付报告。
2. Windows Personal Store 首次初始化与兼容性修复计划与报告。
3. Windows WSL 直接接入计划。
4. SSH 远端 Files 浏览功能对齐计划。

结论：四组工作均已合入 `main` 并随 `v0.1.25` / `v0.1.26` 线发版；没有生产代码在本阶段被修改。由于 schema v1 的 `completed` 计划要求 frontmatter、`acceptance: accepted`、`closure_report` 与 ≤24 KiB，而这些 legacy 正文体量大且被不可改写的 ADR/历史计划引用，本报告按维护者 2026-12-08 的决定，保留正文在 `docs/plans/active/` 作为历史总账，并由本报告与路线图记录完成状态。

## 验证环境

- 仓库基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`。
- 环境：Darwin arm64；Node `24.22.3`；pnpm `11.25.0`；DSH 开发 pin `0.2.3-alpha.4`。
- 证据来源：各计划与报告正文、`CHANGELOG.md` / `CHANGELOG.en.md`、GitHub PR 记录、ADR-0054/0056、验证基线报告。
- 本阶段本机验证：`verify:all`、覆盖率门禁、两个 Chromium 套件与 `compat:check` 全部通过；未重跑 Windows/WSL/Electron/live SSH 矩阵。

## 结果与证据

| 计划 | 发版证据 | 已接受范围 | 遗留限制 |
| --- | --- | --- | --- |
| [Windows Host SSH 发起端：OpenSSH 与 WSL](../plans/active/2026-11-25-windows-ssh-initiator.md) + [交付报告](../plans/active/2026-11-25-windows-ssh-initiator-report.md) | PR #88 合入；随 `v0.1.26-beta.1` / `v0.1.26` 发版 | B（Windows OpenSSH）与 C（WSL Bridge）独立证据链、Settings 选择、受保护侧车、真实后端与工具往返；W4/W5 判定 PASS | Electron、macOS/ARM64 完整矩阵、独立安装进程、Windows 远端目标仍 `NOT_RUN` / 不支持 |
| [Windows Personal Store 首次初始化与兼容性修复](../plans/active/2026-12-06-windows-personal-store-bootstrap.md) + [报告](../plans/active/2026-12-06-windows-personal-store-bootstrap-report.md) | PR #89 合入；随 `v0.1.26-beta.2` / `v0.1.26` 发版 | 普通 Windows 安装首次读取、首次写、重启恢复、受保护目录初始化、受信 legacy 迁移、path-free 诊断 | 浏览器点击级 UI、真实 SSH 连接管理与托管凭据 Link、WSL Bridge pin/生产准入、独立 Linux/macOS 原生回归、非 NTFS 卷未实测 |
| [Windows WSL 直接接入](../plans/active/2026-12-06-windows-wsl-direct-init.md) | PR #91 合入；随 `v0.1.26-beta.3` / `v0.1.26` 发版 | 设置内只读枚举用户发行版、两级选择、Host 侧 Bridge 部署、受保护部署记录、重新部署 | C8 端到端探针 `NOT_RUN`，维护者 2026-12-06 决定不补；C Link 与 managed 凭据既有限制不变 |
| [SSH 远端 Files 浏览功能对齐](../plans/active/2026-11-28-remote-file-browsing-parity.md) | PR #84 合入；随 `v0.1.25` 发版 | 行右键菜单、侧栏/浮窗打开、路径复制、有界下载、根内搜索；P8 判定 PASS WITH LIMITATIONS | Desktop 原生另存为未实测；真实 Desktop 宿主、Linux/Windows 原生门禁与完整跨版本 CI 未在本机执行 |

共同边界：

- SSH 仍是实验性、默认关闭；Windows 远端目标不支持。
- 本报告不把历史绿测升级为当前 HEAD 的跨平台通过。
- 四份正文保留在 `active/` 是 provenance，不是可执行任务；当前状态以本报告与[路线图](../roadmap/current.md)为准。

## 限制与未验证项

- 未重跑 Windows/WSL 实机、Electron/GUI、live SSH、Desktop 原生保存对话框与独立 OS 进程矩阵。
- 未修改四份历史正文；其顶部状态可能早于后续章节，阅读时以报告后段、CHANGELOG 与本报告为准。
- 本报告不改写四份历史正文；归档已按 RC-010–RC-013 应用（墓碑 + 固定提交），见[历史归档索引](../reference/historical-archive.md)与[Legacy 盘点](./2026-12-08-legacy-disposition-inventory.md)。
- 本报告不构成 SSH 稳定化（RM-0005）或 Windows 目标支持的授权。

## 后续事项

1. 共享 Registry 的 TUI soak 与多环境稳定化仍保持 active；不得因本批次关闭而视为完成。
2. Windows/WSL、Electron、macOS/ARM64 与独立进程矩阵仍按平台证据清单逐项补齐。
3. 历史正文归档已按 RC-010–RC-013 应用：11 份 Superseded 旧正文改为墓碑，4 份计划正文保留为历史总账；后续删除或归档变更需维护者授权。
