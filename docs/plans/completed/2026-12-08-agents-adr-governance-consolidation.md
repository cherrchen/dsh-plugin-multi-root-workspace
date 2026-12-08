---
schema: 1
id: plan-2026-12-08-agents-adr-governance-consolidation
type: plan
status: completed
lang: zh
date: 2026-12-08
acceptance: accepted
closure_report: report-2026-12-08-stage-4-5-final-closure-and-readiness
---

# AGENTS.md 精简与 ADR Schema 治理收口（阶段 4.5）

## 目标与范围

在 Rebaseline Closure & Legacy Cleanup 阶段内，完成两项治理收口：

1. 把根目录 `AGENTS.md` 从膨胀的工程百科重构为常驻入口：只保留全局强制约束、安全红线、任务路由、必要知识入口与提交约束；详细规则迁入各自 owner。
2. 把全部 legacy ADR 迁移到 schema v1 与统一模板，核实生命周期与 `supersedes` / `amends` 关系，建立按领域组织的 Decision Register，并完成语义等价性审计。

本计划是本次治理任务的协调记录（Decision Map 与证据台账）。规范事实仍写入 owner：AGENTS 预算属于 `.agent/docs-policy/agents.json`，文档治理属于 Documentation Skill，决策历史属于 ADR，当前事实属于 requirements / architecture / contracts / reference。

范围：AGENTS.md、`.agent/docs-policy/agents.json`、`scripts/check-agents.mjs`、`tests/check-agents.test.mjs`、`docs:check` / CI 布线、Documentation Skill、全部 `docs/decisions/ADR-*.md`、ADR 附录、Decision Register、Legacy 条目与统一治理报告。

非范围：产品语义、安全策略、生产行为、兼容范围、目标架构设计、Monorepo 迁移；未经授权不 commit/push/tag/release。

## 基线与非目标

基线：`develop@66522116a167c97daaf2802f944b4d2fb84397db`，加上 Stage 4.5 已完成的未提交文档/测试/CI 变更。开始时 `AGENTS.md` 为 203 行、68,400 bytes、127 非空行、最长行 9,580 bytes，估算约 17,046 tokens；内容主要是文档治理、项目历史、15 条不变量、开发/平台细节与版本叙事。

非目标与诚实边界：

- 不改变任何 Accepted ADR 的决策含义；本轮是一次性保语义格式迁移。
- 不把历史证据、平台 `NOT_RUN` 或历史绿测升级为当前承诺。
- 不通过合并长行、HTML 注释、嵌套 `AGENTS.md` 或另一个强制加载文件规避预算。
- 不提高 ADR 的 24 KiB schema 上限；超限正文拆分到历史参考附录。
- 不在本阶段完成旧/新文档外部一致性审计或平台矩阵重跑。

## 任务与依赖

决策地图（`GC-NNN` 在本计划内单调分配，不复用）：

| ID | 问题 | 类别 | 依赖 | 状态 | 记录 / owner |
| --- | --- | --- | --- | --- | --- |
| GC-001 | AGENTS.md 规模、结构、重复与强制加载面 | AUTO | 无 | applied | §GC-001 |
| GC-002 | AGENTS.md 长度预算与机器可读策略 | AUTO | GC-001 | applied | `.agent/docs-policy/agents.json` |
| GC-003 | AGENTS.md 精简与规则迁移映射 | AUTO | GC-002 | applied | §GC-003；AGENTS.md |
| GC-004 | 长度门禁、测试、docs:check 与 CI | AUTO | GC-002 | applied | `scripts/check-agents.mjs`、`tests/check-agents.test.mjs` |
| GC-005 | ADR 盘点：格式、大小、状态、关系与超限 | AUTO | 无 | applied | §GC-005 |
| GC-006 | 全部 ADR 迁移到 schema v1 | AUTO | GC-005 | applied | `docs/decisions/` |
| GC-007 | 超限 ADR 的附录拆分策略 | AUTO | GC-005 | applied | §GC-007 |
| GC-008 | 按领域的 Decision Register | AUTO | GC-006 | applied | `docs/decisions/README.md` |
| GC-009 | ADR 语义等价性审计与 Legacy 清理 | AUTO | GC-006、GC-008 | applied | 审计记录；`legacy.json` |
| GC-010 | 强制加载面与预算规避检查 | AUTO | GC-003 | applied | `scripts/check-agents.mjs` |
| GC-011 | 统一治理整改报告 | AUTO | GC-001–GC-010 | applied | `docs/reports/2026-12-08-agents-adr-governance-consolidation.md` |
| GC-012 | 维护者验收与最终 AS-IS 基线 | ALIGN | GC-011 | waiting | 阶段报告 |

### GC-001 — AGENTS 规模与结构（applied）

- 精简前：203 行、68,400 bytes、127 非空行、最长行 9,580 bytes、估算 17,046 tokens。
- 主要膨胀：`Current Project State` 的逐版本叙事、15 条不变量、开发/平台/命令细节、文档治理细则。
- 结论：这些内容已有 owner；AGENTS 只需路由与红线。精简后：10,671 bytes、71 非空行、最长行 391 bytes、估算 2,667 tokens。

### GC-002 — 长度预算（applied）

预算写入 `.agent/docs-policy/agents.json`：

| 项 | 硬上限 | 说明 |
| --- | ---: | --- |
| UTF-8 bytes | 16,384 | 约 4k 估算 token，给全局规则留余量 |
| 有效行数 | 180 | 非空行；防止用大量短行堆叠 |
| 单行 bytes | 800 | 防止合并长行规避 |
| HTML 注释 | 禁止 | 防止隐藏内容 |
| 嵌套 `AGENTS.md` | 禁止 | 防止把强制内容转移 |
| Token 估算 | 4,000（仅警告） | 辅助评价，不单独失败 |

理由：16 KiB 约为精简后规模的 1.5 倍，留出合理余量但不鼓励填满；字节与行数双硬门禁覆盖“长行”和“多行”两种膨胀。

### GC-003 — AGENTS 精简与迁移（applied）

- AGENTS 保留：目的与项目一句话、Start Here、不可协商约束、15 条安全红线（带 owner 链接）、任务路由表、文档与验证、历史与发布状态、提交约束。
- 迁入 owner：文档细则 → Documentation Skill；产品/架构/合同/参考 → 各自 owner；版本历史 → CHANGELOG/roadmap/历史账本；开发/平台/升级 → build-test-release、verification-gates、troubleshooting；ADR/评审/证据 → decisions/reports/reviews/archive。

迁移映射：

| 原 AGENTS 内容 | 新 owner |
| --- | --- |
| Purpose / Before Making Changes / Documentation | 新 AGENTS 的 Purpose、Start Here、Documentation and Validation |
| Documentation Locations / Source of Truth | `docs/README.md` 索引与 owner 表；新 AGENTS 的 Task Routing |
| Documentation Maintenance / Validation | Documentation Skill；`pnpm docs:check` |
| Bilingual and multilingual documentation | Documentation Skill（含 CHANGELOG 双语对）；`docs/README.md` |
| Current Project State 与逐版本叙事 | `requirements/product-definition.md`、`roadmap/current.md`、`CHANGELOG.md`、历史进度账本、迁移审查 |
| 15 条不变量 | `contracts/*`、`architecture/*`、ADR-0008/0009/0010/0012/0013/0014/0025/0029/0036/0052/0053；新 AGENTS 的 Safety Red Lines 保留红线与链接 |
| 开发环境、工具链、命令、CI、Windows 验证、升级 | `development/build-test-release.md`、`development/verification-gates.md`、`troubleshooting/windows-deny-broker-packaged-child.md` |
| Scope 写口、进程栅栏、provider 品牌、client 锚点 | `architecture/registry-authority-service.md`、`architecture/local-workspace.md`、`contracts/local-authorization.md`、`troubleshooting/client-bundle-not-in-boot-graph.md` |
| Windows 按 root set 授予、网络/设备路径拒绝、每 OS 强制门禁 | `reference/platform-capabilities.md`、`contracts/local-authorization.md`、`development/verification-gates.md` |
| B1–B3、B4–B8、P2、SSH 与 broker 实验细节 | `contracts/*`、`architecture/*`、ADR-0011/0013/0014/0030–0034/0048/0049、历史计划 |
| Commit 约束 | 新 AGENTS 的 Commit Constraints |

### GC-004 — 长度门禁（applied）

- `scripts/check-agents.mjs` 读取 `.agent/docs-policy/agents.json`，硬检查 bytes、有效行、最长行、HTML 注释、嵌套 AGENTS；token 超限只警告。
- `pnpm agents:check` 接入 `pnpm docs:check`；`pnpm agents:test` 覆盖正常、临界、超限、长行、注释、嵌套与 token 警告。
- CI `releases` job 增加 `pnpm agents:test`；`tests/workflows.spec.ts` 钉住命令序列。

### GC-005 — ADR 盘点（applied）

- 55 份 ADR：ADR-0045 已是 schema v1；其余 54 份为 legacy。
- 8 份超过 24 KiB：ADR-0009、0017、0023、0029、0039、0043、0044、0056。
- 早期 ADR 使用英文 H2；后期使用中文/混合 H2；多份含修订 H2、合并的“备选与后果”、缺失标准章节。
- 关系以正文的“取代/修订/承接”语句为准；迁移时补齐双向关系。

### GC-006 — ADR 迁移（applied）

按 4 个互不重叠批次迁移：0001–0014、0015–0028、0029–0042、0043–0056。每份 ADR 保留原编号、标题、日期、状态、背景、决策、备选、拒绝理由、后果与修订历史；只改变 frontmatter、H2 结构和 H3 层级。

同时修正已实现但曾为 `proposed` 的 6 份 ADR（ADR-0048、ADR-0052–ADR-0056）为 `accepted`，在状态说明中保留原 Proposed 日期与实现/发布证据；ADR-0048 的 broker 仍不随公开包发布，ADR-0056 仍为实验性、默认关闭。

### GC-007 — 超限 ADR 附录（applied）

schema 的 ADR 上限是 24,576 bytes，不提高。超限 ADR 的核心决策留在 ADR，详细证据/实现/历史拆到 `docs/reference/adr-XXXX-*.md`（schema v1 `reference`，`status: historical`），每份附录 ≤32,768 bytes。ADR 保留摘要与链接；决策含义、拒绝理由与关键约束不迁出 ADR。

### GC-008 — Decision Register（applied）

`docs/decisions/README.md` 增加按领域组织的 Decision Register：授权与根、兼容与适配、Agent 上下文、Files 与 UI、SSH 与远端、Auto Review、OPS、Worktree、平台与安全。每行给出 ADR、状态、关系与一句话决策；不复制 ADR 正文。

### GC-009 — 语义审计与 Legacy 清理（applied）

逐份对比迁移前后：标题、日期、状态、决策、备选、后果、关键约束、修订历史是否等价；关系是否双向且无**有向** `amends` / `supersedes` 循环（修订链允许，例如 A 修订 B、C 再修订 A）；超限拆分是否保留核心。审计通过后从 `legacy.json` 删除全部 ADR 条目；不得刷新旧哈希。

### GC-010 — 强制加载面（applied）

`scripts/check-agents.mjs` 拒绝根目录之外的 `AGENTS.md`；AGENTS 预算只作用于根文件。Documentation Skill 与 `docs/README.md` 写明：不得把强制内容转移到另一个常驻加载文件。

## 验收与验证

| Gate | 通过条件 |
| --- | --- |
| G-GC-01 | AGENTS 显著精简，职责明确，原有效约束有迁移映射 |
| G-GC-02 | 预算机器可读，bytes/行数/长行/注释/嵌套检查可执行，测试覆盖正常/临界/超限 |
| G-GC-03 | `docs:check` 与 CI 执行 AGENTS 门禁 |
| G-GC-04 | 全部 ADR 符合 schema v1，ADR Legacy 条目清零 |
| G-GC-05 | 关系双向、无有向 `amends`/`supersedes` 循环、状态与 `superseded_by` 一致 |
| G-GC-06 | 超限 ADR 核心 ≤24 KiB，附录 ≤32 KiB，决策含义不变 |
| G-GC-07 | Decision Register 按领域组织且不复制正文 |
| G-GC-08 | 文档链接、Schema、Legacy Ratchet、lint、测试与工程门禁通过 |
| G-GC-09 | 统一治理整改报告经维护者验收 |

## 风险与回滚

- 迁移丢失决策含义：以原文逐段保留、只改标题层级为原则；语义审计逐份对比，发现差异即回退该 ADR。
- 超限拆分把核心约束移出 ADR：只移动证据/实现/历史细节，核心决策、拒绝理由与关键约束留在 ADR。
- 预算通过合并长行/隐藏内容规避：单行上限、HTML 注释禁止、嵌套 AGENTS 禁止。
- 关系推断错误：以正文显式语句为准；审计时检查双向与状态。
- 回滚：按文件还原；本轮不改变生产代码或发布状态。

## 文档影响

- `AGENTS.md`、`.agent/docs-policy/agents.json`、`scripts/check-agents.mjs`、`tests/check-agents.test.mjs`、`package.json`、`.github/workflows/ci.yml`、`tests/workflows.spec.ts`。
- `.agent/skills/documentation/SKILL.md`、`docs/README.md` / `.en.md`。
- `docs/decisions/ADR-*.md`、`docs/decisions/README.md`、`docs/reference/adr-*.md`。
- `docs/reports/2026-12-08-agents-adr-governance-consolidation.md`（统一整改报告）。
- `.agent/docs-policy/legacy.json`（仅删除已迁移 ADR 条目）。

## 收尾

当前状态：维护者已验收（2026-12-08），本计划关闭为 `completed`。GC-001–GC-012 已落实；55 份 ADR 全部为 schema v1，8 份超限 ADR 拆入 15 份历史附录，54 条 ADR Legacy 条目清零；AGENTS 预算、扫描面与 Policy Ratchet 已接入 `docs:check` 与 CI。最终证据见[Stage 4.5 最终收尾与 Readiness](../../reports/2026-12-08-stage-4-5-final-closure-and-readiness.md)。未 push/tag/release。
