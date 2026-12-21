---
schema: 1
id: index-docs-plans
type: index
status: current
lang: zh
date: 2026-12-20
---

# 开发计划（Plans）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存任务级实施计划与历史证据：目标、基线、任务依赖、验收、风险与收尾。计划回答“这次任务怎么做、做到什么程度”，不承担当前产品承诺或稳定行为合同；当前方向与里程碑见[路线图](../roadmap/current.md)。

`active/` 是尚未收尾的计划，`completed/` 是已完成计划。四组已关闭的 legacy 计划正文因 schema 与入站链接约束保留在 `active/` 作为历史总账，不属于可执行任务；完成状态以[计划关闭报告](../reports/2026-12-08-plan-closure-batch.md)为准。历史计划的正文保持原样，不因代码演进重写；仍有效的结论迁入需求、架构或合同后，计划只保留执行与证据。已接受 ADR 和冻结目标直接链接 Stage 5D、5E 计划。已关闭的记录保留原路径和目录状态，签认见 `acceptance` 与 `closure_report`。

## 文档索引

[Stage 5F 已验收关闭](../reports/2026-12-14-stage-5f-closeout.md)。Stage 6 进行中，S6-0 至 S6-5 已关闭。见 [S6-5 关闭报告](../reports/2026-12-21-stage-6-features-remote-closure.md)。S6-6 已授权开发，见 [S6-6 制品与认证实施计划](./active/2026-12-21-stage-6-distribution-certification-plan.md)。

- [Stage 5F 全量验证与验收设计主计划](./active/2026-12-14-stage-5f-design.md)
- [Stage 5F 验收模型、用例身份与证据合同](./active/2026-12-14-stage-5f-acceptance-model.md)
- [Stage 5F 追踪矩阵：Delta / INV / 工程不变量 / 执行入口 / 义务](./active/2026-12-14-stage-5f-trace.md) · [需求与验收标准](./active/2026-12-14-stage-5f-trace-requirements.md)
- [Stage 5F-B Core & Security 验收规格](./active/2026-12-14-stage-5f-core-security-acceptance.md)
- [Stage 5F-C Feature Regression 验收规格](./active/2026-12-14-stage-5f-feature-regression-acceptance.md)
- [Stage 5F-D Host & Platform 认证矩阵](./active/2026-12-14-stage-5f-host-platform-matrix.md)
- [Stage 5F-E 工程与制品质量门禁验收规格](./active/2026-12-14-stage-5f-engineering-gates.md)
- [Stage 6 实施与运行取证计划（5F-F）](./active/2026-12-14-stage-6-implementation-plan.md) · [分支增量登记](./active/2026-12-14-stage-6-implementation-plan.md#delta-register)

active：

- [S6-6 制品与认证实施计划](./active/2026-12-21-stage-6-distribution-certification-plan.md)

- [开发路径文档：Multi-root Workspace（历史进度总账）](./active/2026-09-12-multi-root-workspace.md)
- [多 Host 共享 Registry：完整实施与后续演进](./active/2026-10-30-shared-registry-authority.md)
- [Issue #32 多执行环境实施与验证](./active/2026-11-06-multi-environment-gates.md)

已验收关闭 · [Stage 5E 正式签认、冻结清单与 Stage 5F 入口基线](../reports/2026-12-14-stage-5e-freeze.md)

- [Stage 5E 分期范围清单与执行依赖矩阵](./active/2026-12-13-stage-5e-scope.md)
- [Stage 5E 详细设计与决策地图](./active/2026-12-12-stage-5e-design.md) · [追踪矩阵](./active/2026-12-12-stage-5e-trace.md) · [设计义务](./active/2026-12-12-stage-5e-obligations.md)

已验收（保留在 `active/` 作为 5E 输入与 provenance；完成状态以[Stage 5D 验收报告](../reports/2026-12-12-stage-5d-acceptance.md)为准）：

- [Stage 5D：架构决策收口与合同增量](./active/2026-12-12-stage-5d-architecture-decision-closure.md)
- [Stage 5D 合同增量登记表](./active/2026-12-12-stage-5d-contract-delta-register.md)
- [Stage 5D 合同增量说明（执行面）](./active/2026-12-12-stage-5d-contract-delta-specifications.md)
- [Stage 5D 合同增量说明（系统面）](./active/2026-12-12-stage-5d-contract-delta-specifications-system.md)
- [Stage 5D 开放决定登记表](./active/2026-12-12-stage-5d-open-decision-register.md)
- [Stage 5D 验证义务登记表](./active/2026-12-12-stage-5d-verification-obligation-register.md)

历史总账（已关闭，保留在 `active/` 作为 provenance；完成状态见[计划关闭报告](../reports/2026-12-08-plan-closure-batch.md)）：

- [Windows SSH 发起端阶段交付报告](./active/2026-11-25-windows-ssh-initiator-report.md)
- [Windows Host SSH 发起端：OpenSSH 与 WSL](./active/2026-11-25-windows-ssh-initiator.md)
- [SSH 远端 Files 浏览功能对齐](./active/2026-11-28-remote-file-browsing-parity.md)
- [Windows Personal Store 首次初始化与兼容性修复报告](./active/2026-12-06-windows-personal-store-bootstrap-report.md)
- [Windows Personal Store 首次初始化与兼容性修复](./active/2026-12-06-windows-personal-store-bootstrap.md)
- [Windows WSL 直接接入](./active/2026-12-06-windows-wsl-direct-init.md)

这些正文的顶部状态可能早于关闭记录；当前生命周期只以本页与关闭报告为准，正文保留原样作为 provenance。

completed：

- [Stage 6 S6-2 Authority 与存储实施计划](./completed/2026-12-16-stage-6-authority-storage-plan.md)
- [S6-3 执行适配实施计划](./completed/2026-12-19-stage-6-execution-adapter-plan.md)
- [S6-4 生命周期与装配实施计划](./completed/2026-12-19-stage-6-lifecycle-plan.md)
- [S6-5 业务与远端实施计划](./completed/2026-12-20-stage-6-features-remote-plan.md)
- [Rebaseline 收尾与 Legacy 清理（阶段 4.5）](./completed/2026-12-08-rebaseline-closure-and-legacy-cleanup.md)
- [AGENTS.md 精简与 ADR Schema 治理收口](./completed/2026-12-08-agents-adr-governance-consolidation.md)
- [文档重写外部审计：范围与执行计划](./completed/2026-12-08-documentation-rebaseline-external-audit.md)
- [验证基线重建（project-rebaseline）](./completed/2026-12-08-verification-rebaseline.md)
- [技术参考基线重建（project-rebaseline）](./completed/2026-12-08-technical-reference-rebaseline.md)
- [文档体系重建（project-rebaseline）](./completed/2026-12-08-documentation-rebaseline.md)
- [领域模型与行为合同重建（project-rebaseline）](./completed/2026-12-08-domain-contract-rebaseline.md)
- [M1：Bundle 组合与空根直通](./completed/2026-09-12-m1-composition-and-passthrough.md)
- [M2：附加根数据源与多根 provider](./completed/2026-09-12-m2-additional-roots-and-dialect-grants.md)
- [M3：Root 注册表、命令与 Workspace Folders UI](./completed/2026-09-12-m3-root-registry-command-and-ui.md)
- [DSH 兼容性代码契约](./completed/2026-09-15-dsh-compat-contract.md)
- [M4：跨进程 Registry Authority Lease](./completed/2026-09-15-m4-registry-authority-lease.md)
- [Panel RPC：主根由 host session 推导](./completed/2026-09-15-panel-session-derived-authority.md)
- [v0.1.1 评审返工](./completed/2026-09-15-v0.1.1-review-rework.md)
- [B4–B8：第二期 P2 加固](./completed/2026-10-11-b4-b8-p2.md)
- [Files 头部根浏览](./completed/2026-10-12-files-header-root-browsing.md)
- [B9：三态权限与跨 SandboxMode 一致性](./completed/2026-10-13-b9-root-access-and-sandbox-modes.md)
- [分支安全审查与硬链接隔离](./completed/2026-10-16-branch-security-review-and-hardlink-isolation.md)
- [Auto Review 多根上下文适配](./completed/2026-10-18-auto-review-context-adaptation.md)
- [Auto Review 并入主包](./completed/2026-10-20-auto-review-in-package-review.md)
- [Multi-root Skills 实施](./completed/2026-10-23-multi-root-skills.md)
- [F4：Registry 后台恢复与故障诊断](./completed/2026-10-31-f4-background-recovery.md)
- [OPS 实验性保守兜底](./completed/2026-11-01-ops-compatibility-adaptation.md)
- [根授权安全修复](./completed/2026-11-05-root-authorization-security-fixes.md)
- [Workspace Folders Hero 入口](./completed/2026-11-08-workspace-folders-hero-entry.md)
- [工作区菜单入口与对话框复用](./completed/2026-11-08-workspace-menu-folders-dialog.md)
- [Worktree 感知的附加根建议](./completed/2026-11-09-worktree-aware-root-suggestions.md)
- [SSH 远端管理面板抽离](./completed/2026-11-13-ssh-management-dialog.md)
- [附加根 Files 树与主根对齐](./completed/2026-11-14-additional-root-files-parity.md)
- [Auto Review 多基线适配](./completed/2026-11-14-auto-review-multi-baseline.md)
- [附加根 Files code review 修复](./completed/2026-11-14-files-parity-review-fixes.md)
- [Hero 入口自适应宽度](./completed/2026-11-14-hero-entry-adaptive-width.md)
- [附加根搜索 reload 刷新](./completed/2026-11-14-search-reload-refresh.md)
- [Files 页第三方接管提示](./completed/2026-11-15-files-page-takeover-notice.md)
- [Workspace 提示位置与形态（实施）](./completed/2026-11-15-workspace-toast-implementation.md)
- [Workspace 提示位置与形态](./completed/2026-11-15-workspace-toast-placement.md)
- [Worktree 建议 Dialog 视觉重构](./completed/2026-11-15-worktree-dialog-redesign.md)
- [Worktree 发现建议评审修复](./completed/2026-11-15-worktree-review-fixes.md)
- [Worktree 提示关闭按钮](./completed/2026-11-15-worktree-toast-close.md)
- [附加根预览导航树搜索](./completed/2026-11-16-additional-root-preview-navigator-search.md)
- [侧栏 footer 入口几何与共存](./completed/2026-11-16-sidebar-footer-row-alignment-and-coexistence.md)
- [Worktree 清理 UX 收敛](./completed/2026-11-16-worktree-cleanup-panel-ux.md)
- [Files 页头 RootSwitcher 窄宽布局](./completed/2026-11-17-files-rootswitch-narrow-width.md)
- [SSH「添加连接」两步式重构](./completed/2026-11-19-ssh-add-connection-two-step.md)
- [SSH 环境与 Workspace Root 绑定拆分](./completed/2026-11-20-ssh-environments-and-workspace-bindings.md)
- [remote_copy 流式字节预算](./completed/2026-11-22-remote-copy-stream-budget.md)
- [个人 SSH 工具硬化](./completed/2026-11-23-remote-tool-hardening.md)
- [Provider 化文件树与远端根浏览](./completed/2026-11-24-provider-remote-file-tree.md)
- [按 Provider 分派的远端文件预览](./completed/2026-11-27-provider-remote-file-preview.md)

## 维护规则

- 新计划使用 `.agent/templates/plan.md`，状态与目录一致；完成计划要有 `acceptance` 与 `closure_report`。
- 计划中的当前事实在收尾时迁入需求、架构或合同；历史计划正文保持原样。
- 当前里程碑与发布状态以[路线图](../roadmap/current.md)为准；逐版本证据仍可链接历史进度账本。
- 修改后运行 `pnpm docs:check`。
