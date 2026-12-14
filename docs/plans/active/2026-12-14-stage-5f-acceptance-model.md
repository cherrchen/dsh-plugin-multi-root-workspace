---
schema: 1
id: plan-2026-12-14-stage-5f-acceptance-model
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: accepted
closure_report: report-2026-12-14-stage-5f-closeout
---

# Stage 5F 验收模型、用例身份与证据合同

## 目标与范围

本文拥有 Stage 5F 的统一验收模型：验收单元、用例身份、追踪键、证据合同、适用性、覆盖规则与自动门禁。机器可读登记位于 `scripts/acceptance/`，逐用例正文只存在于此；人类可读分册只写设计理由、分组与结论，不复制用例断言，避免第二个规范事实源。

模型服务于 Stage 6 的生产实现与真实运行取证：5F 只定义可判定的验收入口、预期结果、证据要求与执行阶段，不产生任何运行证据，不生成 SUPPORTED 声明，不修正冻结正文。

## 基线与非目标

- 入口基线 `053bfd5c504de7522084050d86a0f5a78b555d68`；目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`。15 份冻结目标、有效 ADR-0057–0083 修订链、5E 追踪矩阵与义务表是唯一输入。
- 冻结分母（由门禁逐项核对，不允许缩减）：21 Delta、77 产品 INV（64 RETAIN / 12 AMEND / 1 REPLACE）、6 工程 INV、86 需求与验收 ID（12 PRD、29 FR、23 NFR、22 AC，其中 15 条为分域 AC）、25 VOR、X01–X13。
- 非目标：不修改冻结目标正文、ADR 正文、现行合同与需求；不重开 PoC；不实施生产重构；不启动 Stage 6；不发布制品；不以静态设计替代运行认证。

## 任务与依赖

### 1. 验收单元与身份

一条验收用例是一个可独立执行、可独立观察、可独立判定通过或失败的验收单元。用例全部存放在 `scripts/acceptance/cases/<shard>.json`，ID 语法 `^ACC-[A-Z]{3,8}-[0-9]{3}$`，前缀归属唯一分片：

| 分片 | 工作包 | 用例文件 | 前缀 |
| --- | --- | --- | --- |
| 5F-A | Verification Baseline & Traceability | `5f-a-gov.json` | `ACC-GOV` |
| 5F-B | Core & Security Acceptance | `5f-b-core.json` | `ACC-CORE`、`ACC-EXEC`、`ACC-LIFE` |
| 5F-C | Feature Regression Acceptance | `5f-c-feature.json` | `ACC-CTX`、`ACC-FILES`、`ACC-REMOTE`、`ACC-WORKTREE`、`ACC-REVIEW`、`ACC-OPS` |
| 5F-D | Host & Platform Certification | `5f-d-host.json` | `ACC-HOST`、`ACC-PLAT` |
| 5F-E | Engineering & Artifact Quality Gates | `5f-e-eng.json` | `ACC-ENG`、`ACC-ART` |

用例 ID 一旦发布即为稳定身份；语义变化必须新增用例并在旧用例上标注替代关系，禁止复用旧 ID 表达不同行为。用例不得以“代表性切片”覆盖同类义务：64 条 RETAIN INV、15 条分域 AC 与 6 条工程 INV 各自需要一条可核验的展开用例（见第 4 节）。

### 2. 追踪键

用例通过下列字段连接冻结分母。所有引用必须在 `obligations.json` 中存在，且由门禁校验目标合同、AS-IS 合同与反向映射一致。

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `deltas` | 21 项合同增量 | 引用 AMEND/REPLACE INV 的用例必须同时列出其 Delta |
| `invariants` | 产品与工程 INV | RETAIN 必须同时列出 AS-IS 合同键；所有 INV 必须列出目标合同键 |
| `requirements` | 86 项需求与 AC | 必须列出该需求的目标合同键 |
| `obligations` | 25 项 VOR | 只作义务指向，不替代 INV 与需求 |
| `x_items` | X01–X13 执行入口 | 仅 `kind=x` 的义务；执行类用例必须指向实际入口 |
| `capabilities` | 能力注册表定义 | 只能引用 `model.json` 的 active 集合；retired 能力一律拒绝 |

### 3. 用例结构

每条用例必须包含：`id`、`title`、`shard`、`group`、`contracts`、`applicability`、`evidence`、`verification`；可选 `capabilities`、`x_items`、`targets`。完整示意见 `scripts/acceptance/cases/` 的既有用例。字段语义如下。

- **contracts**：命中的目标合同（`TGT-*`）与 AS-IS 合同（`contract-*`）键；键到路径的映射由 `model.json` 拥有，门禁校验路径存在。
- **applicability**：`modes`（native/enhanced）、`hosts`（web/desktop/tui/cli）、`platforms`（darwin/linux/win32）、`versions`（精确 DSH/TUI 版本或 `support-matrix`）、`artifacts`（`dsh-electron`、`dsh`、`tui-npm`）、`backends`（方言、lease、IPC、传输后端）。取值必须在 `model.json` 枚举内。
- **evidence.level**：`static`、`unit`、`integration`、`e2e`、`live`、`packed`、`ci`、`manual`，表示 Stage 6 取证层级而非 5F 结论。
- **evidence.scope**：`shared-logic`、`per-platform`、`per-host`、`per-artifact`、`per-mode`。后四者要求对应轴恰好一个取值，禁止跨平台、跨 Host、跨制品或跨模式无依据推断。
- **evidence.inherited**：仅 RETAIN INV、15 条分域 AC 与 6 条工程 INV 的展开用例填写 AS-IS 合同验证映射中的证据状态（verified/partial/unverified/not-applicable）；它只是基线参照，不是目标行为的证据。AMEND/REPLACE 与新行为用例不得填写。
- **evidence.target_status**：设计登记在 Stage 5F 及后续阶段始终固定为 `pending`。门禁拒绝任何 pass/verified 目标状态，防止静态证据或历史样本升级为完整运行认证。
- **evidence.implementation / tests**：指向 5F 签认提交中的历史实现与测试入口；Stage 6 才创建的文件写进 `planned_implementation` / `planned_tests`，不得冒充现有入口。
- **verification.preconditions**：可复现的前置条件（组合、模式、平台、制品、注入的屏障或故障点）。
- **verification.assertions**：可判定的预期，`kind` 取 `allow/deny/state/artifact/protocol/side-effect/absence/sequence`；`expect` 写明预期结果；`deny` 必须用 `effect` 写明可观察的“没有发生”（无写入、无 grant、无 marker、无回执、无 spawn）。
- **verification.implementation_stage**：`5f`（仅静态设计核对）、`stage-6`（生产实现与运行取证）、`ci`（同提交 CI 门禁）、`release`（发布门禁）。运行级用例不得排到 `5f`。

### 4. 证据合同

证据按类给出，门禁按 level 强制必含类别：identity（提交、制品摘要、精确版本、HostRun）、environment（Host、平台与内核方言、卷/文件系统、Profile/Store）、observation（独立于被测代码的观察方式）、negative-path（拒绝码与可观察缺席）、retention（原始证据与摘要留存）、reproduction（确定性前置与 CI 车道）、artifact（双制品身份与 Core 字节一致）。`live/e2e/packed/manual` 必须保留原始证据；`ci` 必须可复现；任何 `deny` 断言必须包含 negative-path。用例可在 `evidence.notes` 写明该用例额外的证据形态（如 DB/WAL/SHM 整组、IPC transcript、进程表）。

#### Stage 6 独立运行记录

`scripts/acceptance/` 保存签认规格。运行结果由 S6-0 建立的独立证据登记保存，报告从该登记汇总。不得改写设计的 `target_status`、`inherited`、断言或适用范围来表示通过。规格变动须单独做影响分析、版本化并保留旧版关联。

| 记录维度 | 最小内容与判定 |
| --- | --- |
| 用例与运行身份 | 用例 ID、规格提交、受测提交、运行 ID 与重试序号、阶段、时间、执行入口。记录实际 HostRun、构建及制品摘要，非制品检查注明依据 |
| 实际适用组合 | 认证目标 ID（适用时）、Host、精确 DSH/TUI 版本、平台与架构、模式、制品、后端及变体。每条记录仅代表一次实际组合，未涉及的轴注明原因 |
| 观察与证据 | 对应断言、预期与实际、独立观察、拒绝副作用检查、证据包位置与摘要、复现步骤和复核结论。满足本节按级别及用例指定的证据类别 |
| 结果 | 按用例、运行身份和实际组合联合定位，追加保存 pass / fail / partial 与原因。重试关联前次记录，保留失败与原始证据，不以新结果覆盖旧记录 |

按候选身份将应执行清单与实际记录逐项对账。未执行标 NOT_RUN，未证组合标 UNVERIFIED。缺证、错版、跨制品拼接或尚未复核均不得计为通过。单条 pass 不外推至整条用例、目标或支持矩阵。静态检查只证明设计，shared-logic 只证明共享逻辑。必需组合缺失、失败或部分通过时阻断对应验收，排除项须关联维护者裁决。

#### Monorepo 路径追踪

以签认提交 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e` 校验历史 `implementation` / `tests` 的 Git 树对象。当前门禁仍检查工作树。S6-0 须在首次迁移前接入双向追踪，按用例 ID、入口类型、原路径关联目标包、实现符号、测试路径及测试名、迁移提交与状态。允许拆分或合并，保留全部来源和义务关联。新增入口标明无历史来源的原因。

`planned_implementation` / `planned_tests` 仅为计划。迁移完成后，目标入口须在受测提交真实存在，测试须可发现并关联实际运行。历史树不可读取、映射缺失或目标失效时检查失败。未到期的入口显式列为待迁移，到期仍缺失则阻断阶段退出。不得删历史路径、放宽存在性检查或用占位文件通过门禁。

### 5. 覆盖、展开与判定

- 每个冻结义务由且仅由其 owner 分片中的至少一条用例覆盖；跨分片引用允许，但不转移覆盖责任。
- 64 条 RETAIN INV、15 条分域 AC 与 6 条工程 INV 需要展开用例：同时给出 AS-IS 合同、现有实现入口、现有测试入口、继承证据状态与平台范围，逐条建立“合同 + INV / AC / 工程 INV”键；工程 INV 的 inherited 同样只是基线参照。
- 用例只定义预期，不记录通过；Stage 6 按第 4 节独立登记真实结果并生成报告。
- 禁止行为：缩减分母、合并 ID、以单条正负路径代替同类、拿历史绿测冒充实测、把设计静态核对写成运行认证、把不适用的组合标为 N/A 而无裁决记录。

### 6. 门禁

`node scripts/check-acceptance.mjs` 校验模型与义务登记、用例结构与引用、分母冻结、owner 覆盖、展开完整性、适用性轴与证据类别、认证目标覆盖，以及两份追踪投影的新鲜度。`--shard <5F-X>` 只校验单分片（供并行工作包自检），`--write-trace` 重生成 `docs/plans/active/2026-12-14-stage-5f-trace.md` 与 `2026-12-14-stage-5f-trace-requirements.md` 的表格块，`--json` 输出机器可读诊断。门禁必须一并拒绝：悬空引用、重复 ID、前缀错配、未覆盖义务、缺展开、未知能力、跨轴推断、证据类别缺失、deny 无副作用声明、target_status 非 pending。

## 验收与验证

- 正例：完整登记在 5 个分片上全部通过 `pnpm acceptance:check`，分母逐项等于冻结值，228 条义务全部有 owner 覆盖，64 条 RETAIN、15 条分域 AC 与 6 条工程 INV 全部展开。
- 反例（由 `tests/check-acceptance.test.mjs` 覆盖）：删除一条义务、删除一条用例、篡改分母、未知引用、失效路径、跨平台推断、缺证据类别、deny 无 effect、target_status 写成 pass、追踪投影过期，均必须使门禁失败。
- 覆盖结论以门禁输出为准，不以人工表格为准；追踪投影由登记生成，`--write-trace` 之外不得手改表体。

## 风险与回滚

- 分母缩减风险：由冻结分母常量与逐 kind 计数锁住，任何选项都不得放宽。
- 证据升级风险：`target_status=pending` 与 inherited 的适用范围规则阻止历史证据冒充目标证据。
- 跨轴推断风险：`evidence.scope` 的单值约束与认证目标覆盖检查阻止把单平台结果外推到平台/版本/制品矩阵。
- 第二事实源风险：逐用例断言只在 JSON 登记中维护，Markdown 只保留生成投影与理由；投影过期即门禁失败。
- 回滚：删除 5F 新增登记与门禁不影响现有合同、测试与发布流程；已冻结目标与 ADR 正文保持只读。

## 文档影响

新增本文、机器可读登记与门禁；更新 `docs/plans/README.md`、`docs/development/verification-gates.md`、`scripts/engineering/task-registry.json` 与 `package.json`；不修改冻结目标、ADR、现行合同与需求正文。

## 收尾

模型与门禁先行，5F-B 至 5F-E 在本文格式下并行产出用例与分册；5F-A 交出验收基线、追踪投影与完整性证据。Stage 6 未启动，运行证据为空。
