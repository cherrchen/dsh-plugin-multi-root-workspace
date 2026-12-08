---
schema: 1
id: index-docs-guide
type: index
status: current
lang: zh
date: 2026-12-08
---

# 用户指南

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录面向使用本插件的 DSH 用户，补上 README 省略的“为什么”与“具体语义”。按功能拆分的操作说明位于 [`user/`](./user/README.md)；安装、支持矩阵与组合变化见[安装指南](./installation.md)。

## 文档索引

- [安装、支持矩阵与组合](./installation.md)：四种安装来源、精确支持矩阵、`allowBuilds` 与组合变化。
- [分功能用户指南](./user/README.md)：按功能拆分的操作说明。
- [`/workspace-folders` 命令与别名](./user/workspace-command.md)：命令、别名、根管理与刷新语义。
- [访问级别与数量上限](./user/access-levels.md)：三态权限、per-tool 封顶、Full-access 边界。
- [附加根 Skills](./user/additional-root-skills.md)：发现、命名空间、逐根与全局开关。
- [Worktree 附加根建议](./user/worktree-suggestions.md)：激活门禁、提示、确认与清理。
- [Auto Review 适配](./user/auto-review.md)：实验性开关与审查上下文。
- [SSH 远端环境：连接、绑定与工具](./user/ssh-remote-overview.md)与[Files 能力](./user/ssh-remote-files.md)。
- [界面入口](./user/ui-entries.md)：侧栏、Hero、工作区菜单与 Files 页签。
- [模型侧行为](./user/model-context.md)：拓扑、指令与 Skills 的模型可见内容。
- OPS 兼容（实验性、默认关闭）：当前范围与“无限期延后清单”的唯一真源是 [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md)；用户可见限制见根 README 的 OPS 段。

## 维护规则

- 用户可见行为变化必须同批更新对应指南；不在指南中复制需求、合同或 ADR 正文。
- 指南必须写清前提、操作步骤、可见结果与限制；未验证的平台或组合明确标注。
- 中文是 canonical；`guide` 与 `index` 需要英文对，`source_sha256` 必须匹配中文 LF 字节。
- 修改后运行 `pnpm docs:check`。
