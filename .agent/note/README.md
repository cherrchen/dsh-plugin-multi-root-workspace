---
schema: 1
id: index-agent-note
type: index
status: current
lang: zh
date: 2026-12-08
---

# Agent 笔记（note）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存后续 Coding Agent 很可能需要重新发现、且重新发现成本较高的项目知识。这里只放非显然的持久事实，不放聊天记录、scratchpad、临时 TODO 或任务流水账。

## 文档索引

当前知识：

- [DSH 兼容性操作规则](./dsh-compat-operating-rules.md)：支持矩阵唯一真源、门控行与测试、`confine` 保形、结构探测、升级车道与 journey smoke 陷阱。

历史测量与点时间材料（保留原文，不作为当前规则）：

- [DSH 兼容性契约（历史测量）](./dsh-compat-contract.md)：0.1.5 → 0.2.3 的逐版本实测与安静陷阱。
- [SSH 远端绑定能力新增清单](./remote-binding-capability-checklist.md)：新增绑定能力的全层清单与反复漏改点。
- [Windows deny broker 打包子进程](./windows-deny-broker-packaged-child.md)：MSIX 别名令牌不一致的历史诊断；当前条目已迁入 `docs/troubleshooting/windows-deny-broker-packaged-child.md`。

## 维护规则

- 新笔记使用 `.agent/templates/note.md`，一个主题一篇，中文 canonical；正式笔记需要英文对与匹配的 `source_sha256`。
- 当前规则与历史测量分开：历史测量保留原文，不刷新旧哈希；当前规则写入 schema v1 note。
- 与 `docs/` 的 owner 重复的知识只保留一处；需要当前协议、配置或行为时链接对应 owner。
- 修改后运行 `pnpm docs:check`。
