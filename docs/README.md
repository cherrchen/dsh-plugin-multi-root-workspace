---
schema: 1
id: index-docs
type: index
status: current
lang: zh
date: 2026-12-12
---

# 项目文档

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存项目的长期文档与工程知识。产品身份与能力分层见[产品定义](./requirements/product-definition.md)；本页只做导航，不重复规范正文。

事实、设计与历史分层如下：当前行为与承诺进入 requirements / architecture / contracts；取舍理由进入 decisions；进度与发布状态进入 roadmap 与 CHANGELOG；点时间证据进入 reports / reviews；历史计划保留原样，不重写为当前事实。

## 文档索引

| 目录 | 用途 |
| --- | --- |
| [`requirements/`](./requirements/README.md) | 产品定义、能力需求与验收标准 |
| [`target/`](./target/README.md) | TO-BE 目标规格，与现行合同和架构隔离 |
| [`architecture/`](./architecture/README.md) | 当前实现结构、数据流与边界 |
| [`contracts/`](./contracts/README.md) | 稳定行为不变量（`INV-*`）与验证映射 |
| [`decisions/`](./decisions/README.md) | Architecture Decision Records（历史取舍） |
| [`roadmap/`](./roadmap/README.md) | 当前里程碑、后续方向与发布索引 |
| [`plans/`](./plans/README.md) | 进行中与已完成的任务计划 |
| [`reports/`](./reports/README.md) | 点时间验证结果与证据报告 |
| [`reviews/`](./reviews/) | 代码、安全与外部评审记录 |
| [`development/`](./development/README.md) | 开发、测试与发布流程 |
| [`guide/`](./guide/README.md) | 用户操作指南与可见限制 |
| [`reference/`](./reference/README.md) | 协议、API、版本事实与稳定参考 |
| [`troubleshooting/`](./troubleshooting/README.md) | 症状、诊断、原因与解决方案 |

Coding Agent 的仓库级规则位于 [`../AGENTS.md`](../AGENTS.md)，非显然的 Agent 知识位于 [`../.agent/note/`](../.agent/note/README.md)。

## 维护规则

- 先读 [Documentation Skill](../.agent/skills/documentation/SKILL.md) 与 `.agent/docs-policy/schema.json`，按模板创建文档。
- 一个事实只有一个 owner；其他文档只链接，不复制。
- 当前行为、未来设计、历史证据必须分离；未验证内容不得写成当前承诺。
- 中文是 canonical；`index` 与 `guide` 需要英文对，`source_sha256` 必须匹配中文 LF 字节。
- 被编辑的 legacy 文档必须迁移为 schema v1，并从 `.agent/docs-policy/legacy.json` 删除其条目；不得刷新旧哈希。
- `AGENTS.md` 只保留全局约束、安全红线、任务路由与必要流程；长度预算与扫描面在 `.agent/docs-policy/agents.json`，最小策略基线在 `.agent/docs-policy/agents-baseline.json`，由 `pnpm docs:check` / `pnpm agents:check` 强制执行，CI 还会对 PR base 复核基线；不得通过合并长行、隐藏内容、嵌套 `AGENTS.md` 或新增扫描排除项规避，放宽策略须维护者授权并记录在基线。
- 修改后运行 `pnpm docs:check`。
