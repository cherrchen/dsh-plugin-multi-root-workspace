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

- [2026-12-12 Stage 5C.2 Final Closure](./2026-12-12-stage-5c2-final-closure.md)：三态授权、HMR、事务/迁移恢复、Native 失权撤权、PTY、TUI 与双发行等价性；Web+TUI 链路 BLOCKED 与平台保留项。
- [2026-12-12 Stage 5C.2 Safety Gate Revalidation](./2026-12-12-stage-5c2-safety-gate-revalidation.md)：COMMIT 前回滚、旧代际拒绝、接管屏障、Enhanced 策略异常 fail-closed、Provider 组合品牌门禁、Web/TUI 分离。
- [2026-12-12 工程资源治理综合整改与收尾](./2026-12-12-engineering-resource-governance-closure.md)：全部工作包、整改前后测量、负向与平台证据、候选基线及收尾就绪度。
- [2026-12-11 工程资源治理：实施、资源对比与验收](./2026-12-11-engineering-resource-governance.md)：统一并发策略、构建/声明阶段、测试分组、覆盖率合并、制品复用、整改前后资源对比与完整验收结果。
- [2026-12-11 Stage 5C.2 生产集成 PoC 验证报告](./2026-12-11-stage-5c2-production-integration.md)：自包含 Core、Single Artifact/Dual Modes、双发行、真实 Host/工具/TUI、Identity/Fork/Migration、限制与 Stage 5D Readiness。
- [2026-12-08 Stage 4.5 最终收尾与 Target Architecture Design Readiness](./2026-12-08-stage-4-5-final-closure-and-readiness.md)：审计复核、ADR 接受范围、计划关闭、AGENTS Policy Ratchet、最终门禁、AS-IS 基线与技术债/平台/Worktree 输入。
- [2026-12-08 AGENTS.md 精简与 ADR Schema 治理：统一整改报告](./2026-12-08-agents-adr-governance-consolidation.md)：AGENTS 预算与门禁、55 份 ADR 迁移、Decision Register、语义审计与验证结果。
- [2026-12-08 Rebaseline 收尾与 Legacy 清理：阶段验收报告](./2026-12-08-rebaseline-closure-acceptance.md)：AS-IS 基线、归档/计划关闭/Note 迁移、验证结果与 Target Architecture 准入条件。
- [2026-12-08 计划关闭批次：Windows 发起端、个人存储、WSL 与远端 Files](./2026-12-08-plan-closure-batch.md)：四组已发版计划的完成状态、证据与遗留限制。
- [2026-12-08 Legacy 文档处置盘点（阶段 4.5）](./2026-12-08-legacy-disposition-inventory.md)：175 条 legacy 的分类、替代 owner、残余知识、入站引用与建议处置；已执行；当前 Ratchet 108 条，删除与归档记录见「执行结果」。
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
