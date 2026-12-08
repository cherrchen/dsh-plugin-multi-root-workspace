---
schema: 1
id: index-docs-contracts
type: index
status: current
lang: zh
date: 2026-12-08
---

# 合同（Contracts）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存稳定的行为合同与可执行验证映射。每个合同用 `INV-*` 标识一条可观察的不变量，并在“验证映射”表中给出实现入口、测试入口与证据状态。合同描述“系统必须始终怎样”，不描述计划、目标设计或历史取舍；取舍理由属于 `docs/decisions/`。

## 文档索引

- [本地授权合同](./local-authorization.md)：主根与附加根的身份、三态访问级别、工具写上限、fs fence、内核沙箱、Full-access 负授权与受保护目录。
- [根注册表合同](./root-registry.md)：持久化、校验、状态分类、mutation 顺序、多 Host authority 与面板/命令共享校验。
- [Agent 上下文合同](./agent-context.md)：拓扑快照、指令投递/撤销、Skills 命名空间与 LSP 路由。
- [Files 浏览合同](./files-browsing.md)：节点身份、本地接管、远端浏览/预览/搜索/下载与失效二分。
- [SSH 远端合同](./remote-environments.md)：开关与挂载、个人凭据边界、准入、复制/命令与 Windows 发起端。

尚未迁移的合同（例如 Auto Review、OPS、客户端 UI）暂由历史需求/架构文档、ADR 与用户指南承载；新合同按能力域逐批建立，不复制同一事实。

## 维护规则

- 新增或修改合同前，先阅读 [Documentation Skill](../../.agent/skills/documentation/SKILL.md) 与 `.agent/docs-policy/schema.json`。
- 每个 `INV-*` 必须唯一，验证映射表头固定为“ID | 行为断言 | 实现入口 | 测试入口 | 证据状态”。
- 实现入口与测试入口使用仓库内相对链接；被引用的文件必须真实存在。
- 证据状态取 `verified` / `partial` / `unverified` / `not-applicable`。未实际运行或只覆盖部分平台的，标为 `partial` 并写明限制。
- 运行 `pnpm docs:check` 验证结构；合同语义仍需人工复核。
