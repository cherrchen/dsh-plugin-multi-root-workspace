---
schema: 1
id: plan-2026-12-08-documentation-rebaseline-external-audit
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-stage-4-5-final-closure-and-readiness
---

# 文档重写外部审计:范围与执行计划

## 目标与范围

本计划定义外部审计的范围、证据包、检查清单与验收口径。审计对象是 2026-12-08 完成的文档重写与治理收口，不是产品功能或目标架构。

审计目标：

1. 当前规范事实是否只有一个 owner，且不读 legacy 正文也能独立理解。
2. 历史材料是否只作为证据保留，当前 Agent 阅读路径不依赖它们。
3. Legacy Ratchet、AGENTS.md 长度预算、ADR Schema 与关系图是否真实有效。
4. 验证报告是否如实区分“直接断言入口存在”和“实际运行通过”。
5. 清理与治理改动是否引入新的矛盾、失效链接、错误状态或绕过路径。

审查参考基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`。审计对象是该基线上的未提交工作树。审计开始与结束必须固定同一快照；若工作树漂移，重新冻结基线，不把新旧混合结果当作同一结论。

## 基线与非目标

基线：

- 代码基线：`66522116a167c97daaf2802f944b4d2fb84397db`。
- 审计快照：该基线上的工作树补丁、已跟踪文件哈希与未跟踪文件清单；建议在仓库外保存。
- 关键入口：[文档索引](../../README.md)、[产品定义](../../requirements/product-definition.md)、[合同索引](../../contracts/README.md)、[决策索引](../../decisions/README.md)、[技术参考索引](../../reference/README.md)、[当前路线图](../../roadmap/current.md)、[阶段验收报告](../../reports/2026-12-08-rebaseline-closure-acceptance.md)、[治理报告](../../reports/2026-12-08-agents-adr-governance-consolidation.md)、[Legacy 盘点](../../reports/2026-12-08-legacy-disposition-inventory.md)、[归档索引](../../reference/historical-archive.md)。
- 治理入口：[AGENTS.md](../../../AGENTS.md)、[Documentation Skill](../../../.agent/skills/documentation/SKILL.md)、[Schema](../../../.agent/docs-policy/schema.json)、[Legacy Ratchet](../../../.agent/docs-policy/legacy.json)、[AGENTS 预算](../../../.agent/docs-policy/agents.json)。

非目标：

- 不重跑 Linux/Windows/WSL 原生矩阵、live SSH、Electron/GUI、独立 OS 进程矩阵。
- 不重新裁决产品决策、安全策略、兼容范围或 ADR 的接受与否。
- 不设计目标架构，不评估 Monorepo 迁移，不修改生产代码。
- 不要求把 16 条 `partial` 合同不变量变为 `verified`。

## 任务与依赖

审计按下列顺序执行；后项依赖前项的快照与分类结果。

| ID | 检查面 | 要回答的问题 |
| --- | --- | --- |
| AUD-01 | 快照与无漂移 | 开始/结束 HEAD、已跟踪/未跟踪哈希是否一致；审计是否只新增自己的 review |
| AUD-02 | 当前 owner | requirements / architecture / contracts / reference / development / guide / roadmap 是否各有一个规范 owner |
| AUD-03 | 知识独立性 | 不读 legacy 正文，能否理解产品、领域、合同、架构、配置、操作与限制 |
| AUD-04 | 矛盾与重复 | 当前文档之间是否有冲突数值、重复规范或同一事实多 owner |
| AUD-05 | 链接与索引 | 目录索引、owner 表、中英文对、相对链接与锚点是否有效 |
| AUD-06 | 墓碑 | 11 份墓碑是否指向正确 owner；是否仍承载规范正文或失效锚点 |
| AUD-07 | 历史可追溯 | 固定 commit 是否能读取每份归档正文；入站链接是否落到正确位置 |
| AUD-08 | Legacy Ratchet | 是否只删除条目、未刷新旧哈希、未扩白名单；条目哈希是否匹配 |
| AUD-09 | Legacy 计数 | 175 → 108 的每一步是否有 archive/migrate/delete 依据；未迁移条目是否被误删 |
| AUD-10 | 计划生命周期 | 4 组关闭是否有 PR/CHANGELOG/实现证据；active 计划是否有真实待办 |
| AUD-11 | Agent Note | 当前 note 是否独立；AGENTS 是否仍依赖 legacy 测量正文 |
| AUD-12 | AGENTS 约束迁移 | 旧 AGENTS 的每条有效规则是否在新 owner 中有落点；有无弱化或丢失 |
| AUD-13 | AGENTS 预算 | bytes / 有效行 / 单行 / HTML 注释 / 嵌套 AGENTS / 符号链接 / CR-only / BOM 是否被门禁覆盖 |
| AUD-14 | ADR Schema | 55 份 ADR 的 frontmatter、必需 H2 顺序、状态、id/date 与大小是否合规 |
| AUD-15 | ADR 语义 | 迁移前后决策、背景、备选、拒绝理由、后果与修订历史是否等价；拆分是否只移动证据 |
| AUD-16 | ADR 状态与关系 | `supersedes` / `amends` 是否双向、无环、目标存在；6 份追溯接受是否有实现/发版证据 |
| AUD-17 | Decision Register | 9 个领域是否覆盖 55 份 ADR；状态与 frontmatter 是否一致；是否复制决策正文 |
| AUD-18 | 合同与验证 | 77 条 `INV-*` 是否唯一；61/16 状态是否有直接入口；验证映射链接是否存在 |
| AUD-19 | 兼容与平台 | 29/8/14 是否与 `compat:check` 一致；平台/live 的 `NOT_RUN`/`partial` 是否如实标注 |
| AUD-20 | 工程证据 | `docs:check`、`agents:test`、`format:test`、`verify:all`、覆盖率、浏览器、`compat:check` 是否可复现；报告是否选择性引用 |

关键依赖：

- AUD-01 的快照哈希是其余检查的基准；快照漂移后，所有结论重新采样。
- AUD-09 依赖 AUD-06/AUD-08：先确认墓碑与哈希，再对账删除数。
- AUD-15/AUD-16 依赖 AUD-14：先确认 Schema，再做语义与关系比较。
- AUD-20 依赖 AUD-18/AUD-19：先确认合同与兼容数字，再核对运行证据。

## 验收与验证

审计交付物：`docs/reviews/2026-12-08-documentation-rebaseline-external-audit.md`，按 review schema 记录范围、发现、证据与复现、限制、处置与复核。

每条发现必须包含：

- ID、严重度（Critical / High / Medium / Low）、文件与行。
- 问题与影响；是否阻断“当前知识独立可用”。
- 可复现命令或最小 fixture。
- 建议处置；是否可记录为例外。

结论口径：

- **通过**：无 Critical/High，Medium 全部修复或有维护者明确例外，Low 的例外留痕。
- **需修订后通过**：存在未修复的 High 或 Medium，或 Low 的累计影响不可接受。
- **不通过**：存在 Critical，或当前知识仍不可独立使用。

验收门槛：

1. 审计者只读，不修改被审文档；发现进入后续修订计划。
2. 维护者逐条接受、驳回或记录例外；不得用“文档门禁通过”替代语义整改。
3. 修复后重新冻结快照，复跑 `pnpm docs:check`、`pnpm agents:test`、`pnpm docs:format:test`、`pnpm compat:check`，并逐条执行审计复现命令。
4. High 全部修复且 Medium 有修复或明确例外，方可改为“通过”。

已知边界，不应作为新发现重复报告，除非发现其证据发生变化：

- 16 条 `partial` 合同不变量。
- Windows/Linux/WSL/Electron/live SSH 的平台 `NOT_RUN`。
- `develop@66522116` 无远端 CI 记录；最近 `main` 成功属于 `v0.1.26`。
- ADR-0029 的历史状态表述；ADR-0039 的附录拆分；ADR-0043/0044 接近 24 KiB 上限。
- 本轮未重跑全量测试、覆盖率或浏览器套件。

## 风险与回滚

- 审计期间工作树漂移：以 AUD-01 的哈希清单为准；漂移后重新冻结，不把新旧混合结果当作同一快照。
- 只读约束被破坏：审计者不得改被审文档；发现写入即判定该轮审计无效，重新采样。
- 结论越权：审计结论不替代维护者的产品、安全或兼容决定；涉及这些内容的提案走 ADR 与维护者对齐。
- 回滚：整改以文档、检查器、Schema 与测试为主；按文件还原即可，不涉及发布或生产行为。

## 文档影响

- 本计划：审计范围、检查清单与验收口径。
- `docs/reviews/`：审计结果与逐项复现证据。
- `docs/reports/`：整改记录与最终验证结果。
- `docs/roadmap/current.md`：审计状态与最终 AS-IS commit。
- 被审文档：审计期间不改；发现进入后续修订计划。

## 收尾

当前状态：维护者已验收（2026-12-08），本计划关闭为 `completed`。第一轮外部审计（1 High / 7 Medium / 7 Low）与 F-01–F-15 有限复核已完成；F-11 为已接受 Low 例外。发现处置见[整改记录](../../reports/2026-12-08-documentation-rebaseline-audit-remediation.md)，最终门禁与 AS-IS 基线见[Stage 4.5 最终收尾与 Readiness](../../reports/2026-12-08-stage-4-5-final-closure-and-readiness.md)。未 push/tag/release。
