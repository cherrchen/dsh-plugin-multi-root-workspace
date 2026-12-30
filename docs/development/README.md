---
schema: 1
id: index-docs-development
type: index
status: current
lang: zh
date: 2026-12-30
---

# 开发流程（Development）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存开发、测试、构建与发布流程。它回答“如何在本仓库工作”，不重复需求、架构、合同或历史决策。

## 文档索引

- [构建、测试与发版门禁](./build-test-release.md)：当前常用命令、构建与测试顺序、门禁职责与失败处理。
- [验证门禁](./verification-gates.md)：覆盖率阈值、分组采集与合并、依赖图检查、Agent 测试输出、浏览器套件与 CI 车道。
- [Stage 6 测试设施](./stage-6-testing.md)：平台安全脚手架、真实子进程 harness 与同提交基础证据门禁。
- [Stage 6 外部实证清单](./stage-6-external.md)说明现场排期、人工观察与单次 Vitest 报告核对。
- [Stage 6-R 临时开发检查](./stage-6-remediation-ci.md)说明专项回归、双包、工程门禁和环境清单的触发与复核。
- [Stage 6-R 临时工程检查](./stage-6-remediation-engineering.md)说明工程专项、环境清单与原生平台回归。
- [工程资源治理](../reference/engineering-resource-governance.md)：工程任务清单、统一资源策略、进程/证据生命周期、制品复用与基线门禁。
- [资源测量指南](./resource-measurement.md)：逐任务测量场景、资源身份、采样限制、候选基线与回归门禁。
- [发版流程](./release-workflow.md)：发版准备、版本号变更、tag、npm 发布与 GitHub Release。
- [历史归档索引](../reference/historical-archive.md)：旧开发工作流的固定提交入口；当前命令、门禁与升级流程以上述文档为准。

当前工具链事实：pnpm `11.25.0`；TypeScript strict + tsdown 逐入口 ESM；门禁包括 oxlint、`imports:check`（源码依赖图与 optional peer 隔离）、`tsc --noEmit`、vitest、冒烟、打包、第三方许可与文档检查。详细命令以上述工作流与 `package.json` 为准。

## 维护规则

- 流程变化必须同批更新本目录与 `package.json` 脚本说明；不要在其他文档复制命令清单。
- 发布相关变更同时更新 `CHANGELOG.md` / `CHANGELOG.en.md` 与路线图的发布索引。
- 文档修改后运行 `pnpm docs:check`；代码门禁按 `package.json` 的 `verify:all` 执行。
- 中文是 canonical；`index` 文档需要英文对，`source_sha256` 必须匹配中文 LF 字节。
