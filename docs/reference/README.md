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

## 文档索引

- [领域模型](./domain-model.md)：Workspace 身份、Session origin、本地根登记/授予/成员/拒绝边界、Registry authority 与本地/远端根的领域边界。
- [DSH 0.2.1 迁移审查](./dsh-0.2.1-migration.md)：上游 tag 的接口、安全不变量与 Worktree 约束。
- [DSH 0.2.2 迁移审查](./dsh-0.2.2-migration.md)：`0.2.1-rc.4` 至 `0.2.2` 的接口与安全契约。
- [DSH 0.2.3 迁移审查](./dsh-0.2.3-migration.md)：`0.2.3` 行的接口、客户端复刻与工具注册表变化。
- [上游 Workspace 调研](./multi-root-workspace-research.md)：官方仓库 Workspace / Sandbox / 插件体系的历史快照。
- [多执行环境基线](./multi-environment-baseline.md)：G0 取证入口、工具接缝与 SSH 兼容检查落点。
- [多执行环境控制面](./multi-environment-control-plane.md)：部署清单、远端记录域、IPC 与拒绝码。
- [SSH 远端环境参考](./ssh-remote-environments.md)：配置、个人存储、遗留 profile 与诊断。
- [附加根 Skills 接缝](./multi-root-skills-seams.md)：Session、原生 ID、Effective CWD 与 Settings 接缝。
- [Auto Review 兼容性](./auto-review-compatibility.md)、[Auto Review 0.2.2 迁移](./auto-review-0.2.2-migration.md)：审查上下文的版本接缝。

其余 `.json` / `.txt` / `.patch` 文件是历史证据与探针产物，保持原样；不作为当前行为合同。

## 维护规则

- 只记录已确认、可复核的事实；提案与未来设计放入计划或 ADR。
- 版本审查必须写明适用版本范围、来源与验证方式；过期结论标明历史状态。
- 大体积证据不进入叙述正文；用文件链接引用，并说明其限制。
- 修改后运行 `pnpm docs:check`。
