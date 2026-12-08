---
schema: 1
id: index-docs-development
type: index
status: current
lang: zh
date: 2026-12-08
---

# 开发流程（Development）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存开发、测试、构建与发布流程。它回答“如何在本仓库工作”，不重复需求、架构、合同或历史决策。

## 文档索引

- [插件开发工作流（详细版）](./plugin-development-workflow.md)：环境、工具链、构建、测试、冒烟、运行时支持矩阵与上游升级流程；保留为历史参考，其中 §3.1 的覆盖率阈值（statements 64 / branches 59 / functions 68 / lines 68）已被[验证门禁](./verification-gates.md)取代，不再有效。
- [验证门禁](./verification-gates.md)：覆盖率阈值、依赖图检查、Agent 测试输出与 Node 26 CI 车道。
- [发版流程](./release-workflow.md)：发版准备、版本号变更、tag、npm 发布与 GitHub Release。

当前工具链事实：pnpm `11.25.0`；TypeScript strict + tsdown 逐入口 ESM；门禁包括 oxlint、`imports:check`（源码依赖图与 optional peer 隔离）、`tsc --noEmit`、vitest、冒烟、打包、第三方许可与文档检查。详细命令以上述工作流与 `package.json` 为准。

## 维护规则

- 流程变化必须同批更新本目录与 `package.json` 脚本说明；不要在其他文档复制命令清单。
- 发布相关变更同时更新 `CHANGELOG.md` / `CHANGELOG.en.md` 与路线图的发布索引。
- 文档修改后运行 `pnpm docs:check`；代码门禁按 `package.json` 的 `verify:all` 执行。
- 中文是 canonical；`index` 文档需要英文对，`source_sha256` 必须匹配中文 LF 字节。
