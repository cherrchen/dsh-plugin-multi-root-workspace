---
schema: 1
id: plan-2026-12-14-stage-5f-design
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: accepted
closure_report: report-2026-12-14-stage-5f-closeout
---

# Stage 5F 全量验证与验收设计主计划

## 目标与范围

Stage 5E 已正式关闭（PASS WITH LIMITATIONS），15 份目标冻结，11/11 架构设计义务关闭，E-G01–10 全部通过。维护者批准启动全量 Stage 5F：严格消费冻结目标、有效 ADR 修订链与既有验证基线，建立统一验收模型与机器可核验的验收登记，覆盖全部原始验证义务，设计 Stage 6 的实施与退出条件。

本轮授权范围：验收设计、计划编制、必要的验收治理工具（机器可读登记与自动完整性门禁）。不实施生产重构，不启动 Stage 6，不冻结新的架构版本，不发布制品，不重开同类 PoC，不改变产品范围，不降低覆盖率、平台与制品门禁。

交付物：

| 交付物 | 位置 | 负责 |
| --- | --- | --- |
| 主计划（本文）与验收模型 | `docs/plans/active/2026-12-14-stage-5f-*.md` | Lead / 5F-A |
| 机器可读验收登记与证据合同 | `scripts/acceptance/`（model、obligations、cases、certification） | 全体，Lead 整合 |
| 全量追踪矩阵 | 两份 `2026-12-14-stage-5f-trace*.md`（由登记生成） | Lead / 5F-A |
| Core & Security 验收规格 | `2026-12-14-stage-5f-core-security-acceptance.md` | 5F-B |
| Feature Regression 验收规格 | `2026-12-14-stage-5f-feature-regression-acceptance.md` | 5F-C |
| Host & Platform 认证矩阵 | `2026-12-14-stage-5f-host-platform-matrix.md` + `certification.json` | 5F-D |
| 工程与制品门禁规格 | `2026-12-14-stage-5f-engineering-gates.md` | 5F-E |
| Stage 6 实施计划 | `2026-12-14-stage-6-implementation-plan.md` | Lead / 5F-F |
| 最终验收报告与 Stage 6 Readiness | `docs/reports/2026-12-14-stage-5f-acceptance.md` | Lead |

## 基线与非目标

- 工作入口 `feat/verification-acceptance-design@053bfd5c504de7522084050d86a0f5a78b555d68`；目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`；入口报告 `docs/reports/2026-12-14-stage-5e-freeze.md`；全量签认报告 `docs/reports/2026-12-14-stage-5e-full-acceptance.md`。
- 输入分母（冻结，不允许缩减）：21 Delta；77 产品 INV（64 RETAIN / 12 AMEND / 1 REPLACE）；6 工程 INV；86 需求与验收 ID（12 PRD / 29 FR / 23 NFR / 22 AC，其中 15 条为分域 AC）；25 VOR；X01–X13；15 份冻结目标；ADR-0057–0083 有效修订链。
- 有效裁决：ADR-0081（admission-based revocation）、ADR-0082（路径授权）、ADR-0083（保护生命周期）为现行裁决，不恢复 EXP-03B/B1/D1 等已放弃的安全强化要求。
- 非目标：不修改 15 份冻结正文与 accepted ADR 正文；不修改现行合同与需求；不重跑实验；不以静态证据或限定实验补齐运行认证；不以代表性切片代替全量展开；不把“尚无未来生产结果”当作阻塞 5F 的理由。
- 若发现冻结设计实质不可实现、矛盾或不可验收，只提交最小 ALIGN 由维护者裁决，不擅自修改冻结正文。

## 任务与依赖

### 工作包与边界

| 工作包 | 范围 | 依赖 | 主要交付 |
| --- | --- | --- | --- |
| 5F-A | 统一验收模型、用例身份、证据合同、适用性、追踪机制、分母冻结与门禁 | 5E 冻结输入 | 验收模型文档、model/obligations、追踪投影、5F-A 治理用例 |
| 5F-B | 领域、Registry、SQLite、Authority、IPC、确认、迁移、根身份、三态授权、Native/Enhanced 执行、生命周期与异常恢复 | 5F-A 格式 | `5f-b-core.json` 与核心安全规格 |
| 5F-C | Files/Search/Preview、Context、Skills、LSP、Worktree、Auto Review、OPS、SSH 的正负路径、配置、状态、错误、默认开关、清理与等价性 | 5F-A 格式 | `5f-c-feature.json` 与业务回归规格 |
| 5F-D | Native/Enhanced × Web/Desktop/TUI/CLI × Darwin/Linux/Windows × 精确 DSH 版本 × 后端 × 制品的适用性矩阵；TUI 全功能全配置 | 5F-A 格式 | `5f-d-host.json`、`certification.json` 与宿主平台矩阵 |
| 5F-E | 覆盖率非回退、Import Graph、Monorepo 边界、资源治理、能力注册表六关、双制品一致性、packed 安全、迁移回滚门禁 | 5F-A 格式 | `5f-e-eng.json` 与工程门禁规格 |
| 5F-F | Stage 6 分期、实施顺序、模块职责、测试设施、并行边界、阶段退出与发布前验收路径 | 5F-A–5F-E 结论 | Stage 6 实施计划 |

### 验收模型与登记

验收模型由[验收模型与证据合同](./2026-12-14-stage-5f-acceptance-model.md)唯一拥有：验收单元、`ACC-` 用例身份、五类追踪键、证据合同、适用性轴、覆盖与展开规则、门禁行为。机器可读登记位于 `scripts/acceptance/`：`model.json`（词表与冻结分母）、`obligations.json`（228 条义务与 owner）、`cases/*.json`（逐用例）、`certification.json`（Host/平台/版本/制品认证目标）。人类可读分册只写理由、分组与结论并引用 case ID，不复制断言，避免第二个规范事实源。

### 组织与文件所有权

Lead 负责 5F-A、公共格式、任务分派、交叉复核、整合与 5F-F；5F-B 至 5F-E 由独立 Subagent 在公共格式确定后并行完成；收尾由独立 Reviewer 复核。写作用域互斥：每个 Subagent 只写自己的 case 分片、certification 与其规格文档；`model.json`、`obligations.json`、`scripts/check-acceptance.mjs`、追踪投影与主计划由 Lead 独占。任何子任务不得独立修改冻结合同、降低验收标准或改动分母；需要变更格式时回报 Lead 统一处理。

### 门禁与命令

- `pnpm acceptance:check`：分母冻结、228 条义务 owner 覆盖、64 RETAIN / 15 分域 AC / 6 工程 INV 展开、引用完整、能力非 retired、适用性单值约束、认证目标覆盖、追踪投影新鲜度。
- `pnpm acceptance:test`：门禁自身的正负夹具（删除义务/用例、篡改分母、悬空引用、缺失路径、跨轴推断、缺证据类别、deny 无 effect、target_status 非 pending、投影过期）。
- `pnpm docs:check`、`pnpm docs:format:check`、`pnpm agents:check`、`pnpm resources:check`、`pnpm lint`、`git diff --check`。
- `pnpm verify:all` 新增 `acceptance` 与 `acceptance-test` 两步（本地统一链），CI 由同一提交的 `gate` 承担最终验收。

## 验收与验证

Stage 5F 自身的验收门禁（5F-G01–G08）必须逐项成立，证据写入最终报告：

| 门禁 | 判定条件 | 证据 |
| --- | --- | --- |
| 5F-G01 分母完整、零孤立 | 21/77/6/86/25/13/15 逐项等于冻结值；228 条义务全部有 owner 分片用例 | `acceptance:check` 输出与追踪投影 |
| 5F-G02 可判定性 | 每条用例有前置条件、至少一条带明确预期与层级的断言；deny 写明可观察缺席与错误码 | 登记统计 + Reviewer 抽查 |
| 5F-G03 展开完整 | 64 RETAIN INV、15 分域 AC、6 工程 INV 全部展开（AS-IS 合同 + 现有实现入口 + 现有测试入口 + 继承证据 + 平台范围） | 门禁 expansion 检查 |
| 5F-G04 安全与真实责任 | 安全负路径、失败、恢复、原生等价性与真实平台义务在 5F-B/5F-D 中有对应入口；X01/02/13、跨 Host、旧权限隔离、无残留增权有专项 | 5F-B/5F-D 规格 + 用例引用 |
| 5F-G05 无合同漂移/缩减/升级 | 冻结正文与 ADR 正文未改；全部 target_status=pending；无新 SUPPORTED；历史反例与限制原样保留 | git 差异 + 门禁 + 文档评审 |
| 5F-G06 Stage 6 可执行 | Stage 6 计划包含分期、顺序、模块职责、测试设施、并行边界、阶段退出条件与整体发布前路径 | Stage 6 计划与映射 |
| 5F-G07 文档门禁 | docs/format/agents/resources/lint/diff 检查零错误（保留既有 warning） | 命令输出 |
| 5F-G08 新门禁自证 | `acceptance:check` 通过，`acceptance:test` 负例全部如期失败，`verify:all` 已接线 | 命令输出 |

## 风险与回滚

- 大量用例与登记可能掩盖缺口：以 owner 覆盖、展开完整性、分母冻结与任务分派互斥阻断；Reviewer 独立抽查“断言是否可判定”。
- 跨平台/版本/制品推断：`evidence.scope` 单值约束与认证目标覆盖检查阻断；5F-D 区分共享逻辑、真实平台义务与 Host 独有行为。
- 证据升级：`target_status=pending`、inherited 仅限 RETAIN INV / 分域 AC / 工程 INV 的展开用例、Stage 6 负责任何运行结论。
- 第二事实源：Markdown 只保留生成投影与理由，投影过期即门禁失败。
- ALIGN：本轮未发现必须修改冻结正文的实质问题；若 Reviewer 发现，按最小 ALIGN 提交维护者，不自行修改。
- 回滚：删除 5F 新增登记、门禁与文档不影响现有合同、测试与发布流程；冻结输入保持只读。

## 文档影响

新增主计划、验收模型、两份追踪投影、四份规格/矩阵、Stage 6 计划与验收报告；更新 `docs/plans/README.md`、`docs/reports/README.md`、`docs/development/verification-gates.md`、`scripts/engineering/task-registry.json`、`package.json`、`scripts/verify-all.mjs`；不修改冻结目标、ADR、现行合同与需求正文。

## 收尾

维护者已接受 5F 主体成果，结论为 PASS WITH LIMITATIONS。5F-A 至 5F-F 六个工作包已交付，其中五个分片保存验收用例，5F-F 交付七阶段实施计划。Stage 6 需另行授权。
