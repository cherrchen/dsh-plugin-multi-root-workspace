---
schema: 1
id: roadmap-current
type: roadmap
status: current
lang: zh
date: 2026-12-21
as_of: 2026-12-21
---
# 当前路线图

## 目标与范围

本路线图描述 DSH Multi-root Workspace 在 2026-12-21 的当前方向。产品身份与能力分层以 [产品定义](../requirements/product-definition.md) 为准；本地多根工作区是核心稳定承诺，SSH 远端环境是可选、实验性能力，目标是未来稳定发布。

“当前里程碑”保留已完成里程碑作为上下文，避免读者只看到未完成项；“后续路线”只列尚未开始或尚未形成计划的方向。发布状态与历史证据仍以进度账本和 `CHANGELOG.md` 为准。

## 阶段与编号

| 阶段 | 含义 |
| --- | --- |
| M | MVP：组合骨架、附加根、注册表、命令与 UI |
| H | 硬化：Registry authority、session 派生权威、兼容契约、附加根指令 |
| B/P | 第二期：根访问级别、工具上限、Files、Skills、LSP 与消费方扩展 |
| G | 多执行环境：SSH 控制面、传输、远端命令与文件能力 |
| D | 文档体系重建：v2 owner、合同、路线图与历史材料处置 |

## 当前里程碑

| ID | 阶段 | 状态 | 优先级 | 计划 | 证据或下一步 |
| --- | --- | --- | --- | --- | --- |
| RM-0001 | M | completed | P0 | [M3 根注册表与 UI](../plans/completed/2026-09-12-m3-root-registry-command-and-ui.md) | 本地多根 MVP 已发版并完成旅程验收；详见历史计划 |
| RM-0002 | H | completed | P0 | [DSH 兼容契约](../plans/completed/2026-09-15-dsh-compat-contract.md) | 精确版本 allowlist、provider 行门禁与空根直通成立 |
| RM-0003 | B/P | completed | P1 | [B4–B8 第二期](../plans/completed/2026-10-11-b4-b8-p2.md) | 三态访问级别、工具上限、Files、Skills 与 LSP 已交付 |
| RM-0004 | G | active | P1 | [多执行环境实施计划](../plans/active/2026-11-06-multi-environment-gates.md) | 个人 SSH 已实施并随 v0.1.24 线发版；仍为实验性、默认关闭 |
| RM-0005 | G | planned | P2 | 另行立项 | SSH 远端环境由实验性走向稳定发布；时间、范围与验收门槛未定 |
| RM-0006 | D | completed | P0 | [文档体系重建](../plans/completed/2026-12-08-documentation-rebaseline.md) | 维护者已验收（2026-12-08）；闭包报告 [report-2026-12-08-documentation-rebaseline](../reports/2026-12-08-documentation-rebaseline.md) |
| RM-0013 | D | completed | P0 | [领域模型与行为合同重建](../plans/completed/2026-12-08-domain-contract-rebaseline.md) | 维护者已验收（2026-12-08）；闭包报告 [report-2026-12-08-domain-contract-rebaseline](../reports/2026-12-08-domain-contract-rebaseline.md) |
| RM-0014 | D | completed | P0 | [技术参考基线重建](../plans/completed/2026-12-08-technical-reference-rebaseline.md) | 维护者已复核验收（2026-12-08）；外部审计 1 High/11 Medium/8 Low 与复核轮 R-L-01–R-L-03 已整改；闭包报告 [report-2026-12-08-technical-reference-rebaseline](../reports/2026-12-08-technical-reference-rebaseline.md) |
| RM-0015 | D | completed | P0 | [验证基线重建](../plans/completed/2026-12-08-verification-rebaseline.md) | 维护者复核 P3 修正后验收（2026-12-08）；闭包报告 [report-2026-12-08-verification-baseline](../reports/2026-12-08-verification-baseline.md) |
| RM-0016 | D | active | P0 | [Stage 5D 架构决策收口](../plans/active/2026-12-12-stage-5d-architecture-decision-closure.md) | 已验收 PASS WITH LIMITATIONS（`a83a7cd9`）；19 accepted ADR、77 INV（64/12/1）、21 项增量、25 条义务；归档与 5E Entry Baseline 见 [验收报告](../reports/2026-12-12-stage-5d-acceptance.md) |
| RM-0017 | D | active | P0 | [Stage 5E 目标架构详细设计](../plans/active/2026-12-12-stage-5e-design.md) | 已关闭，PASS WITH LIMITATIONS，11/11，E-G10 PASS。[15 份正式冻结](../reports/2026-12-14-stage-5e-freeze.md)于 b8b6cc95 |
| RM-0018 | D | active | P0 | [Stage 5E 原签认 S01–08](../plans/active/2026-12-13-stage-5e-scope.md) | 已关闭。保留 develop@acc24e137 的原签认，差异已纳入全量验收 |
| RM-0019 | D | active | P0 | [Stage 5E 执行依赖 X01–13](../plans/active/2026-12-13-stage-5e-scope.md#执行依赖矩阵) | 设计追踪已关闭。X01 撤除失败保留，X02 限定样本，X13 仅静态。S6-3 已关闭，Windows Full、Linux PTY/PTC 已有原生执行证据，正式运行证据与分项认证仍为 `NOT_RUN` |
| RM-0020 | D | active | P0 | [Stage 5F 验收设计](../plans/active/2026-12-14-stage-5f-design.md) | 已签认关闭，PASS WITH LIMITATIONS。[关闭与交接](../reports/2026-12-14-stage-5f-closeout.md) |
| RM-0021 | D | active | P0 | [Stage 6 实施与取证](../plans/active/2026-12-14-stage-6-implementation-plan.md) | S6-0 已通过验收（`70deb156`）；S6-1 已通过验收并关闭（整改候选 `297a9d99`），见[最终整改及阶段关闭报告](../reports/2026-12-15-stage-6-remediation.md)；S6-2 Authority 与存储已以 PASS WITH LIMITATIONS 关闭（候选 `0b97afcc`，关闭提交 `21ee18ee`），见[关闭报告](../reports/2026-12-19-stage-6-authority-closure.md)。S6-3 执行适配以 PASS WITH LIMITATIONS 关闭（整改提交 `0c023a57`），见[关闭报告](../reports/2026-12-19-stage-6-execution-adapter-closure.md)。[S6-4 生命周期与装配](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)以 PASS WITH LIMITATIONS 关闭（整改提交 `9b781872`），见[关闭报告](../reports/2026-12-20-stage-6-lifecycle-closure.md)。S6-5 业务与远端以 PASS WITH LIMITATIONS 关闭（候选 `6e9312d9`），见[关闭报告](../reports/2026-12-21-stage-6-features-remote-closure.md)。S6-6 已授权开发，PRE、双制品/生产接线/升级回滚与可执行认证/能力注册表设施已推进，见 [S6-6 计划](../plans/active/2026-12-21-stage-6-distribution-certification-plan.md)、[最终审计报告](../reports/2026-12-22-stage-6-distribution-certification-final-audit.md)、[剩余入口收敛报告](../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md)与[自审记录](../reviews/2026-12-22-stage-6-distribution-certification-production-entry-convergence-review.md)；本轮完成剩余入口 package 生产 seam 与兼容适配器收敛，保留 JSON Storage/Authority、上游 WorkspaceFiles、native Skills provider、durable replay 与 remote control-plane 适配边界；当前 0/19 认证、0/559 槽位、能力 0 SUPPORTED / 55 UNVERIFIED，dirty 树无正式封存记录，S6-6 仍为 BLOCKED，正式认证仍为 NOT_RUN；2026-12-24 引入 rc.5 profile（12 目标/233 槽位）与真实 Host 驱动/CI 整改，进展见[收敛报告](../reports/2026-12-24-stage-6-distribution-certification-rc5-convergence.md)，S6-6 仍为 BLOCKED。 |
| RM-0009 | D | completed | P0 | [Rebaseline 收尾与 Legacy 清理](../plans/completed/2026-12-08-rebaseline-closure-and-legacy-cleanup.md) | 维护者已验收（2026-12-08）；阶段 4.5 关闭三份计划，AGENTS Policy Ratchet、审计复核与最终门禁完成；AS-IS 收口提交 `2bca40ecc37eb48478d568f5e5027207caa7256f`；证据 [最终收尾与 Readiness](../reports/2026-12-08-stage-4-5-final-closure-and-readiness.md)、[阶段验收报告](../reports/2026-12-08-rebaseline-closure-acceptance.md)、[审计记录](../reviews/2026-12-08-documentation-rebaseline-external-audit.md)、[整改记录](../reports/2026-12-08-documentation-rebaseline-audit-remediation.md) |

## 后续路线

| ID | 阶段 | 状态 | 优先级 | 计划 | 证据或下一步 |
| --- | --- | --- | --- | --- | --- |
| RM-0007 | B/P | planned | P3 | 另行立项 | `*.dsh-workspace.json` 工作区文件导入/导出；当前 Registry 存储是唯一数据源 |
| RM-0008 | G | planned | P3 | 另行立项 | 原生透明远端执行（G6）；须逐消费者验证，当前不做 cwd 猜测 |
| RM-0010 | B/P | planned | P3 | 另行立项 | Registry observer 语义：区分 grant change / metadata change，并隔离 listener 异常 |
| RM-0011 | B/P | planned | P3 | 另行立项 | 收紧 TOCTOU 文档表述；与 DSH 本地 path-based sandbox 保持同一 threat model |
| RM-0012 | B/P | planned | P3 | 另行立项 | SDK API 与上游通用 Filesystem Scope Seam；政策放开后再评估 |

## 依赖与风险

- RM-0017–0020 沿用 RM-0016 的原位归档方式，active 反映计划路径。5E、5F 均已关闭，25 项 VOR 的运行责任保留。main 持续适配，develop 以 DSH `0.2.2-rc.5` 为重构基线。后续迁移见 [Delta Register](../plans/active/2026-12-14-stage-6-implementation-plan.md#delta-register)。

- 精确支持矩阵仍是所有能力的前置条件；不在 allowlist 或核心包混装的宿主上，安全相关行不启动。
- SSH 稳定化依赖既有关卡、平台矩阵、外部评审与维护者签收；“未来稳定发布”是方向，不是日期或版本承诺。
- Windows 远端目标不受支持；Windows 发起端仍按实验性能力单独计量。
- 文档迁移不得把历史计划中的点时间断言升级为当前承诺；未运行的行为不标为已验证。

## 历史与发布索引

- develop 保留 `v0.1.26` 版本快照。main 已记录 `v0.1.27`，见 [main 变更记录](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/blob/c7058be9ad874eceabce10ff5c510c426b749e16/CHANGELOG.md)。本分支用户可见变更见 [CHANGELOG](../../CHANGELOG.md)。
- AS-IS 基线：`develop@e06d73b64c748b963df9c5b0ee6b77f1ba9bd7cb` 加阶段 4.5 收口提交 `2bca40ecc37eb48478d568f5e5027207caa7256f`；入口与剩余缺口见 [Stage 4.5 最终收尾与 Readiness](../reports/2026-12-08-stage-4-5-final-closure-and-readiness.md)。
- 历史进度、平台证据与逐版本发布状态：[进度总账](../plans/active/2026-09-12-multi-root-workspace.md)。
- 早期里程碑计划：[M1](../plans/completed/2026-09-12-m1-composition-and-passthrough.md)、[M2](../plans/completed/2026-09-12-m2-additional-roots-and-dialect-grants.md)、[M3](../plans/completed/2026-09-12-m3-root-registry-command-and-ui.md)。
