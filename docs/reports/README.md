---
schema: 1
id: index-docs-reports
type: index
status: current
lang: zh
date: 2026-12-08
---

# 验证报告（Reports）

[中文](./README.md) ｜ [English](./README.en.md)

## 用途

本目录保存点时间的验证结果与证据报告：一次执行、一个基线、一组环境。报告记录“当时实际观察到什么”，不承担当前行为合同，也不把一次通过升级为永久承诺。

## 文档索引

- [2026-12-08 验证基线重建：测试盘点、覆盖率与证据矩阵](./2026-12-08-verification-baseline.md)：全仓测试盘点、合同验证映射、覆盖率基线、平台/兼容/制品证据、依赖图门禁与剩余风险；维护者复核 P3 修正后验收（2026-12-08）；覆盖率门禁、Node 26 lane 与 Agent 输出已落地。
- [2026-12-08 技术参考基线重建：交付记录与验收结果](./2026-12-08-technical-reference-rebaseline.md)：TCR-001–013 交付；外部审计与复核轮整改完成；维护者已复核验收（2026-12-08），闭包报告。
- [2026-12-08 领域与合同重建：交付记录与验收结果](./2026-12-08-domain-contract-rebaseline.md)：DCR-001–008 交付、G-DCR-01–05 自检、限制与维护者验收结果。
- [2026-12-08 文档体系重建：批次记录与审计映射](./2026-12-08-documentation-rebaseline.md)：首轮 v2 重建的完成项、新旧映射、验证结果与未完成项。
- [2026-12-08 文档语义审计整改记录](./2026-12-08-documentation-semantic-audit-fixes.md)：48 项 AUD 差异的修订落点与限制。

历史验证证据位于 `docs/reviews/`、`docs/reference/` 与历史计划中，保持原样作为 provenance；新的验证批次按 `report` 模板写入本目录。

## 维护规则

- 报告文件名以执行日期开头，`baseline` 必须是真实的 40 字符提交 SHA，`result` 取 `pass` / `pass-with-limitations` / `fail` / `blocked` / `not-run`。
- 范围、环境、结果与未验证项必须分开写；不得用一次局部通过代表全平台支持。
- 报告是历史记录，不随当前代码更新；后续变化用新报告或合同修订表达。
- 修改后运行 `pnpm docs:check`。
