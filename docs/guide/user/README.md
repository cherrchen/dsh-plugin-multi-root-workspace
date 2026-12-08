---
schema: 1
id: index-docs-guide-user
type: index
status: current
lang: zh
date: 2026-12-08
---

# 用户指南（分功能）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

面向使用者的操作指南：每篇只讲一个功能，说明它解决什么问题、怎么用、有哪些限制。安装步骤见[安装指南](../installation.md)，这里不重复。

## 文档索引

- [命令：管理附加根](./workspace-command.md)
- [访问级别](./access-levels.md)
- [附属根 Skills](./additional-root-skills.md)
- [Worktree 附加根建议](./worktree-suggestions.md)
- [Auto Review 多根审查](./auto-review.md)
- [界面入口与 Files 页签](./ui-entries.md)
- [模型上下文](./model-context.md)
- [个人 SSH 远端环境：连接、绑定与工具（实验性）](./ssh-remote-overview.md)
- [个人 SSH 远端环境：Files 能力（实验性）](./ssh-remote-files.md)
- [历史归档索引](../../reference/historical-archive.md)：旧 SSH 详细指南等归档条目。

## 维护规则

- 一篇只讲一个功能；前提、步骤、可见结果与限制分开写。
- 用户可见行为变化同批更新对应页面；不复制需求、合同或 ADR 正文。
- 中文是 canonical；`guide` 与 `index` 需要英文对，`source_sha256` 必须匹配中文 LF 字节。
- 修改后运行 `pnpm docs:check`。
