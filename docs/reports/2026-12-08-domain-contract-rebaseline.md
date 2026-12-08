---
schema: 1
id: report-2026-12-08-domain-contract-rebaseline
type: report
status: recorded
lang: zh
date: 2026-12-08
baseline: 94b5d3fb834465cf390c79c9e3bd05cc5f8d3541
result: pass-with-limitations
---

# 领域与合同重建：交付记录与验收结果

## 范围与结论

本报告记录 2026-12-08 Domain & Contract Rebaseline 的交付、验证与限制。结论：DCR-001–008 已全部落实，领域模型、8 份行为合同与 PRD/FR/NFR 双向追踪已建立；AC 由需求侧验收表链接合同验证/证据；G-DCR-01–05 自检通过（部分带限制），G-DCR-06 已由维护者验收（2026-12-08）。本报告仍记录平台与 live 证据的限制。

外部审计（2026-12-08）的原始结论为**需修订后再验收**：0 项 Critical/High、15 项 Medium、6 项 Low；整改记录见[审计结论与处置](../reviews/2026-12-08-domain-contract-rebaseline-audit.md)。M-01–M-15（含 M-14）、L-01–L-06 与复核轮 R-01–R-04 均已修复；外部审计已完成，维护者已于 2026-12-08 验收整改，验收提交为 `develop@22c16446`。本报告此后只记录该阶段的最终状态与移交事项，不再把验收写成待办。

## 验证环境

- 基线：`develop@94b5d3fb834465cf390c79c9e3bd05cc5f8d3541`；本轮改动均为工作树变更，未提交。
- 环境：Darwin arm64，Node `v24.18.0`，pnpm `11.25.0`。该 Node 低于 `0.2.3` 行上游 `engines`，本轮只把它作为单元测试环境，不声明平台矩阵覆盖。
- 文档门禁：`pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`。
- 代码证据：本轮只运行与合同直接相关的聚焦测试；未运行全量 `pnpm test`、平台矩阵、live SSH、Windows/WSL 或浏览器端到端。

## 结果与证据

### 交付物

| 交付 | 内容 |
| --- | --- |
| [领域模型](../reference/domain-model.md) | Workspace 身份、Session origin/effective cwd、Primary Root、本地根登记/授予/成员/拒绝边界、Registry authority、根引用、本地/远端根边界、Worktree、Environment/Connection |
| [本地授权合同](../contracts/local-authorization.md) | 新增 INV-LOCAL-011（Workspace 身份与成员归属）；拒绝表补共享与改名行 |
| [根注册表合同](../contracts/root-registry.md) | INV-REG-003 交叉引用 Workspace 身份，不重复正文 |
| [Worktree 合同](../contracts/worktree.md) | 新增 9 条 `INV-WORKTREE-*` 与验证映射 |
| [Auto Review 合同](../contracts/auto-review.md) | 新增 8 条 `INV-REVIEW-*` 与验证映射 |
| [OPS 兼容合同](../contracts/ops-compatibility.md) | 新增 8 条 `INV-OPS-*` 与验证映射 |
| 需求追踪 | PRD/AC、FR/NFR 表增加“合同 / 证据”列；8 份合同列出覆盖需求（PRD/FR/NFR 双向）；AC 保持需求侧证据链接，不反向进入合同 |
| 协调记录 | [本阶段计划](../plans/completed/2026-12-08-domain-contract-rebaseline.md) 与 Decision Map DCR-001–008 |
| 上一阶段收尾 | 11 份英文子目录索引去重、合同英文索引补齐、过时状态与路线图修正 |

### G-DCR 自检

| Gate | 状态 | 证据与限制 |
| --- | --- | --- |
| G-DCR-01 Domain Model Closure | pass-with-limitations | 核心身份、所有权、生命周期已定义；DCR-001 由维护者选定 A。Auto Review/OPS/客户端领域对象按合同边界不纳入领域模型；Workspace 身份的 B/C 未来语义未被接受，仅作为候选保留 |
| G-DCR-02 Contract Coverage | pass-with-limitations | 8 份合同覆盖本地核心、Agent 上下文、Files、SSH、Worktree、Auto Review、OPS；Client 的稳定不变量由根注册表与 Files 合同拥有，Compatibility 由 INV-LOCAL-008 / INV-REMOTE-003 与 reference 拥有。远端线协议与部分 UI 细节仍在 reference/指南；部分证据行标为 `partial` |
| G-DCR-03 Cross-domain Consistency | pass | Workspace/Session/根/环境术语已统一；主根身份、授权集合、远端绑定与 Worktree 不互相矛盾；安全边界未被削弱 |
| G-DCR-04 Traceability | pass-with-limitations | PRD/FR/NFR 与合同双向；AC 由需求侧验收表链接合同验证/证据，不反向进入合同。例外：NFR-LOCAL-006（8 语言 UI）由 AC-LOCAL-008 与用户指南承载。平台、live 与部分组合仍未运行，证据状态保留 `partial` |
| G-DCR-05 Documentation Governance | pass | `docs:check` 86 checked / 175 legacy skipped；`docs:format:test` 8/8；legacy 哈希 175/175 未刷新；未改 schema/templates；索引与 owner 一致 |
| G-DCR-06 Maintainer Acceptance | pass | 维护者 2026-12-08 验收；外部复核完成，R-01–R-04 已修复 |

### 验证结果

- `pnpm docs:check`：通过，86 份 v2 checked / 175 份 legacy skipped。
- `pnpm docs:format:test`：8/8 通过。
- `git diff --check`：通过。
- 编辑过的需求、合同、领域模型与计划：本地链接 0 缺失。
- Legacy ratchet：175 个条目的文件哈希全部匹配。
- 聚焦测试：14 文件、361 passed / 9 skipped。
  - `tests/scope.spec.ts`、`tests/registry.spec.ts`、`tests/shared-registry.spec.ts`：3 文件、149 passed。
  - Worktree、Auto Review、OPS：11 文件、212 passed / 9 skipped（`worktrees-*`、`auto-review/loader`、`auto-review/current/context`、`auto-review/overlap`、`ops-*`）。
  - 审计修订复核：`tests/ssh-environment.spec.ts`、`tests/worktrees-discovery.spec.ts`、`tests/auto-review/ops-context.spec.ts`：3 文件、68 passed；`tests/windows-openssh-runtime.spec.ts`：3 passed / 35 skipped（平台 lane 跳过）。
- 未运行：全量 `pnpm test`、macOS/Linux/Windows 内核矩阵、live SSH/SFTP、Windows/WSL 实机、浏览器端到端、打包/安装验收。

## 限制与未验证项

- 本轮没有生产代码、测试断言、默认权限或兼容范围变更；文档交付不构成运行时验收。
- Node `24.18.0` 低于 `0.2.3` 行上游 `engines`；聚焦测试只证明当前环境下的单元行为。
- 以下合同行仍为 `partial`，依赖平台、live 或真实组合：INV-LOCAL-004/006/009、INV-FILES-003/007、INV-REMOTE-005/006/007/009、INV-REVIEW-007、INV-OPS-003/005/008、INV-WORKTREE-006。
- 历史平台与版本证据未被重跑；本报告不把历史绿测升级为所有平台、版本与账户形态的永久证据。
- Auto Review、OPS 与客户端交互的领域对象未纳入领域模型；其行为由合同拥有，不能据此推断未来架构。
- Workspace 身份的 B（canonical 目录/持久实体）与 C（会话作用域）未获接受；若未来重启，需要新的安全与迁移设计。
- 上一阶段旧需求/旧架构的外部一致性审计仍待维护者安排；旧文档保持 legacy，不改写、不刷新哈希。

## 后续事项

已完成：本计划已移入 `docs/plans/completed/`，`acceptance: accepted`，本报告为 `closure_report`；G-DCR-06 已由维护者于 2026-12-08 验收；外部审计的整改与 R-01–R-04 复核已完成。领域模型与 8 份合同是当前 owner，但领域模型不是已批准的目标架构。

移交后续阶段：

1. 需要平台/live 证据的合同行进入 Verification Rebaseline；不得以文档 Lint 代替运行时验收。
2. 任何未来语义变更（Workspace 身份 B/C、统一根模型、Registry 新存储等）须另行对齐并走决策记录。
3. 目标架构、Monorepo package 边界与实施重构不在本报告范围；须由后续阶段单独授权。
4. 上一阶段旧文档保持 legacy，不改写、不刷新哈希；如发现差异，按新 owner 修订。

### 外部审计范围（2026-12-08，已完成）

**审计对象。** 基线 `develop@94b5d3fb834465cf390c79c9e3bd05cc5f8d3541` 的工作树变更；目标是本阶段的文档交付，不包含生产代码变更。审计在提交前以 `git diff` 加未跟踪文档为对象；验收提交 `develop@22c16446` 是审计后整改的不可变快照。审计本身已于 2026-12-08 完成，结论与逐项处置见[审计记录](../reviews/2026-12-08-domain-contract-rebaseline-audit.md)。

**范围内。**

1. 领域模型：Workspace 身份、Session origin/effective cwd、Primary Root、本地登记/授予/成员/拒绝边界、Registry authority、根引用、本地/远端根边界、Worktree、Environment/Connection。
2. 新合同：`worktree.md`、`auto-review.md`、`ops-compatibility.md` 的范围、`INV-*`、拒绝表、验证映射与证据状态。
3. 修订合同：`local-authorization.md` 的 INV-LOCAL-011 与拒绝表；`root-registry.md` 的 INV-REG-003 交叉引用。
4. 追踪：PRD/AC、FR/NFR 表的“合同 / 证据”列；合同的“覆盖需求”行；链接是否真实、是否双向。
5. 治理与索引：`reference` / `contracts` / `reports` 索引；11 份英文子目录 README 去重；上一阶段计划与路线图状态；legacy ratchet 未刷新。
6. 计划与报告：Decision Map DCR-001–008、G-DCR 自检、限制与未验证项。
7. 上一阶段旧/新一致性（RB-008）：旧需求/旧架构与新 owner 的差异，重点是身份、授权、Files、SSH、Worktree、OPS 与 Auto Review。

**审计问题。**

- 每项当前陈述是否与 `src/`、`tests/`、已接受 ADR 一致？包括默认值、错误码、上限、生命周期与负向行为。
- 是否区分 `Current Fact`、`Existing Commitment`、`Implementation Detail`、`Technical Debt` 与未来语义？B/C Workspace 身份是否仍为未接受候选？
- 是否把实现细节提升为产品承诺，或遗漏安全边界与失败关闭？
- `INV-*` 是否唯一、稳定；验证映射的测试是否存在且适用；`verified` / `partial` 是否诚实，是否把“测试存在”写成“已运行”？
- 需求 → 合同 → 实现 → 证据是否双向且无重复真源；是否有需求无合同/证据，或合同无需求来源？
- 领域模型、需求、合同、架构与 ADR 之间是否有未处理矛盾？
- Legacy 是否被编辑或刷新哈希；是否新增重复 owner？
- 英文索引的 `source_sha256` 与结构是否一致？

**证据入口。** `pnpm docs:check`、`pnpm docs:format:test`、`git diff --check`；聚焦测试 14 文件、361 passed / 9 skipped；关键源码、测试与 ADR 见本报告“结果与证据”。

**不在范围。** 平台/live 运行时证据、全量测试、目标架构、代码重构、未来语义 B/C、新功能与发布。文档 Lint 不等于语义批准。

**输出要求。** 每条发现给出严重度、文件/符号、证据、期望 vs 实际与建议；分类为语义缺陷、合同缺口、追踪缺口、证据夸大或治理问题。旧文档不改写，只报告差异。
