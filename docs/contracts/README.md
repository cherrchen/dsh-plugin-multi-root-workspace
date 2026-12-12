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
- [Worktree 合同](./worktree.md)：只读发现、候选归属、显式登记、提示生命周期、主 checkout 授权与专用清理。
- [Auto Review 合同](./auto-review.md)：默认关闭、精确联合合同、只读上下文、reviewer 指令隔离与回退。
- [OPS 兼容合同](./ops-compatibility.md)：默认关闭、版本范围、保守拒绝、执行保护生命周期与延期范围。
- [工程资源治理合同](./engineering-resource-governance.md)：任务登记、统一预算、有界处理、进程回收所有权、证据身份与基线接受边界。

客户端交互的稳定不变量已分别由根注册表（面板权威与端点形状）与 Files 浏览（接管与失效）拥有；其余 UI 入口、宽度与本地化细节由架构、ADR 与用户指南承载。Session/Workspace 身份由本地授权合同与领域模型承载，Compatibility 由 INV-LOCAL-008 / INV-REMOTE-003 与参考文档承载。

## 维护规则

- 新增或修改合同前，先阅读 [Documentation Skill](../../.agent/skills/documentation/SKILL.md) 与 `.agent/docs-policy/schema.json`。
- 每个 `INV-*` 必须唯一，验证映射表头固定为“ID | 行为断言 | 实现入口 | 测试入口 | 证据状态”。
- 一个需求可由多份合同从不同角度共同保证；每份合同只拥有自己的不变量，需求表列出适用合同，不把同一规范复制到多份合同。
- 实现入口与测试入口使用仓库内相对链接；被引用的文件必须真实存在。
- 证据状态取 `verified` / `partial` / `unverified` / `not-applicable`。未实际运行或只覆盖部分平台的，标为 `partial` 并写明限制。
- 运行 `pnpm docs:check` 验证结构；合同语义仍需人工复核。
