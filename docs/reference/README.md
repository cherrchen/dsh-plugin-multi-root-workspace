---
schema: 1
id: index-docs-reference
type: index
status: current
lang: zh
date: 2026-12-08
---

# 技术参考（Reference）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存稳定的技术事实：协议、API、schema、上游版本审查、部署清单与可复现取证入口。参考文档描述“事实是什么”，不写提案、计划或未确定的设想。

当前技术事实的 owner 是下列 schema v1 文档；旧格式文档只作为点时间审查、运行细节或历史证据，不再单独承担“当前支持矩阵”“当前平台能力”或“当前协议”的权威。

## 文档索引

**当前技术事实：**

- [领域模型](./domain-model.md)：Workspace 身份、Session origin、本地根登记/授予/成员/拒绝边界、Registry authority 与本地/远端根的领域边界。
- [上游集成接缝](./upstream-integration-seams.md)：正式 API、内部接口、结构探测、fork、workaround 与打包契约的分类，以及最危险的漂移点。
- [兼容矩阵](./compatibility-matrix.md)：29 个精确 DSH 发布、SSH 8 发布下限、Auto Review 14 发布联合集、开发 pin、能力子集与 CI 车道。
- [平台能力](./platform-capabilities.md)：macOS/Linux/Windows/WSL 的内核沙箱、Full-access 围栏、SSH 发起端/目标端与远端 Files 的证据边界。
- [持久化与迁移](./persistence-and-migrations.md)：Registry 域、authority、Worktree sidecar、远端 grant、个人 SSH 存储、版本与迁移。
- [协议与接口](./protocols-and-interfaces.md)：Registry IPC、面板 RPC、Workspace Files、Remote Files、SSH Helper、SFTP、remote-2 与 manifest。
- [配置参考](./configuration.md)：行配置键、默认值、实时 Settings、优先级、隐藏/实验字段与失败行为。
- [实现依赖](./implementation-dependencies.md)：构建面、模块依赖图、实际循环、禁止图、安全关键路径与技术债。
- [工程资源治理](./engineering-resource-governance.md)：任务清单、统一策略、进程/证据生命周期、制品复用、测量与基线门禁。
- [Stage 6 工程基础](./stage-6-engineering-foundation.md)：私有 workspace、包依赖图、覆盖映射、独立验收证据、历史树追踪与精确矩阵。

**点时间审查与运行参考：**

- [DSH 0.2.1 迁移审查](./dsh-0.2.1-migration.md)、[0.2.2](./dsh-0.2.2-migration.md)、[0.2.3](./dsh-0.2.3-migration.md)：各上游 tag 的接口与安全契约审查；当前支持范围以[兼容矩阵](./compatibility-matrix.md)为准。
- [多执行环境基线](./multi-environment-baseline.md)：G0 取证入口、工具接缝与 SSH 兼容检查落点。
- [Auto Review 0.2.2 迁移](./auto-review-0.2.2-migration.md)：审查上下文的版本接缝。
- [历史归档索引](./historical-archive.md)：阶段 4.5 归档的旧 SSH 参考、控制面、Skills 接缝、Auto Review 兼容性、上游调研与旧需求/架构/开发/指南；含固定提交检索方式与保留的历史总账。
- ADR 历史附录：超限 ADR 的详细证据、实现与修订历史，当前决策仍以 ADR 正文为准。[ADR-0009](./adr-0009-history.md)、[ADR-0017](./adr-0017-amendments.md)、[ADR-0023](./adr-0023-details.md)、[ADR-0029](./adr-0029-details.md)（[实现](./adr-0029-implementation.md)、[评审](./adr-0029-review.md)）、[ADR-0039](./adr-0039-lifecycle.md)（[安全](./adr-0039-security.md)、[UI](./adr-0039-ui.md)、[证据](./adr-0039-evidence.md)、[历史](./adr-0039-history.md)）、[ADR-0043](./adr-0043-investigation.md)、[ADR-0044](./adr-0044-geometry.md)、[ADR-0056](./adr-0056-upstream.md)（[实现](./adr-0056-implementation.md)）。

其余 `.json` / `.txt` / `.patch` 文件是历史证据与探针产物，保持原样；不作为当前行为合同。

## 维护规则

- 只记录已确认、可复核的事实；提案与未来设计放入计划或 ADR。
- 版本审查必须写明适用版本范围、来源与验证方式；过期结论标明历史状态。
- 大体积证据不进入叙述正文；用文件链接引用，并说明其限制。
- 同一事实只保留一个 owner；新 reference 与合同/架构交叉链接，不复制正文。
- 修改后运行 `pnpm docs:check`。
