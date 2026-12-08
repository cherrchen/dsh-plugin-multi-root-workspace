---
schema: 1
id: index-docs-requirements
type: index
status: current
lang: zh
date: 2026-12-08
---

# 需求（Requirements）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存产品定义、能力需求、非功能需求与验收标准。需求回答“用户需要什么、产品承诺什么”，不描述实现结构、具体测试映射或历史取舍。

## 文档索引

- [产品定义](./product-definition.md)：产品身份、目标用户、能力分层、非目标与产品级验收。
- [本地多根工作区](./local-workspace.md)：本地核心的用户旅程、功能/非功能需求与验收。
- [SSH 远端环境（可选、实验性）](./remote-environments.md)：个人 SSH、远端工具、Files 能力、Windows 发起端与验收。
- [详细开发需求（历史/审计基线）](./multi-root-workspace.md)：MVP 与第二期的逐条需求、范围与已知限制；保留为不可改写的 legacy 历史材料与外部一致性审计基线。当前行为以产品定义、本地多根需求与合同为准。

## 维护规则

- 产品级承诺只写在产品定义；能力细节写在对应能力需求，避免重复。
- 每条功能需求使用稳定的 `FR-*` ID，每条验收使用 `AC-*` ID；验收必须可观察或可执行。
- 未验证或仅单平台覆盖的内容标明证据限制，不写成完整支持。
- 中文是 canonical；需求文档不要求英文对，除非治理另有规定。
- 修改后运行 `pnpm docs:check`。
