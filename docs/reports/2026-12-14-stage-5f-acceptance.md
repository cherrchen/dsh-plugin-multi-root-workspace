---
schema: 1
id: report-2026-12-14-stage-5f-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: 053bfd5c504de7522084050d86a0f5a78b555d68
result: pass-with-limitations
---

# Stage 5F 全量验收报告与 Stage 6 Readiness

## 范围与结论

**Stage 5F 全量验证与验收设计已交付，维护者已签认主体提交 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`，结论 PASS WITH LIMITATIONS。** 本轮按授权只做验收设计、计划编制与必要的验收治理工具：建立统一验收模型与机器可读登记，覆盖 21 Delta、77 产品 INV（64 RETAIN / 12 AMEND / 1 REPLACE）、6 工程 INV、86 需求与验收 ID（12 PRD / 29 FR / 23 NFR / 22 AC）、25 VOR、X01–X13 与 15 条分域 AC；交付 Host/平台矩阵、工程门禁规格、Stage 6 实施计划与 5F-A–5F-F 分册。

**5F-G01–G08 全部成立；Stage 6 启动仍需单独授权**：分母完整且零孤立义务，用例可判定，展开完整，安全负路径与真实平台责任有入口，无合同漂移/覆盖缩减/证据升级，Stage 6 可执行，文档与新增门禁全绿，新门禁负例自证。

**本报告不产生运行认证**：Stage 6 未启动，全部用例 `target_status=pending`，25 项 VOR 的 Stage 6 执行责任保留，EXP-03B FAIL、SG-03 状态反例、X13 静态限制、TUI 来源未证与平台矩阵 NOT_RUN 原样保留。

## 验证环境

- 入口基线 `feat/verification-acceptance-design@053bfd5c504de7522084050d86a0f5a78b555d68`；目标冻结基线 `b8b6cc95108d5e6431540e040065c4886e457d2d`；输入为 [5E 冻结尾注](./2026-12-14-stage-5e-freeze.md) 与 [RB-025 全量签认](./2026-12-14-stage-5e-full-acceptance.md)。
- 冻结 15 份目标正文、accepted ADR 正文（ADR-0057–0083）、现行合同与需求在 5F 期间零改动：`git diff b8b6cc95108d5e6431540e040065c4886e457d2d -- <15 份目标>` 与 `git diff 053bfd5c... -- docs/target docs/decisions docs/contracts docs/requirements` 均为空。
- 验收登记与门禁：`scripts/acceptance/{model,obligations,certification}.json`、`scripts/acceptance/cases/*.json`、`scripts/check-acceptance.mjs`、`tests/check-acceptance.test.mjs`；门禁通过 `pnpm acceptance:check` / `acceptance:test` 接入 `verify:all`。
- 文档门禁：`docs:check` 0 error / 0 warning，`check-docs-format` 全数通过，AGENTS 预算通过；`resources:check` 0 error（保留 4 项既有手动测量 warning），`oxlint` 0 error（保留 2 项既有 `require-yield` warning），`git diff --check` 通过。

## 结果与证据

### 交付物清单

| 交付物 | 位置 |
| --- | --- |
| 主计划与验收模型 | [主计划](../plans/active/2026-12-14-stage-5f-design.md)、[验收模型与证据合同](../plans/active/2026-12-14-stage-5f-acceptance-model.md) |
| 机器可读验收登记 | `scripts/acceptance/model.json`（词表/能力/证据合同/冻结分母）、`obligations.json`（228 条义务）、`certification.json`（19 个认证目标）、`cases/5f-*.json` |
| 全量追踪矩阵 | [Delta/INV/工程不变量/执行入口/义务](../plans/active/2026-12-14-stage-5f-trace.md)、[需求与验收标准](../plans/active/2026-12-14-stage-5f-trace-requirements.md)（`--write-trace` 生成，过期即门禁失败） |
| Core & Security 规格 | [5F-B](../plans/active/2026-12-14-stage-5f-core-security-acceptance.md) |
| Feature Regression 规格 | [5F-C](../plans/active/2026-12-14-stage-5f-feature-regression-acceptance.md) |
| Host 与平台认证矩阵 | [5F-D](../plans/active/2026-12-14-stage-5f-host-platform-matrix.md) + `certification.json` |
| 工程与制品门禁规格 | [5F-E](../plans/active/2026-12-14-stage-5f-engineering-gates.md) |
| Stage 6 实施计划 | [5F-F](../plans/active/2026-12-14-stage-6-implementation-plan.md) |
| 独立复核 | [首轮复核意见](../reviews/2026-12-14-stage-5f-verification-review.md)（PASS WITH LIMITATIONS，F-01–F-08）与[整改复核](../reviews/2026-12-14-stage-5f-verification-recheck.md)（PASS WITH LIMITATIONS，整改后无阻塞） |

### 登记规模与覆盖

| 维度 | 结果 |
| --- | --- |
| 用例总数 | 287 条（5F-A 12、5F-B 109、5F-C 90、5F-D 43、5F-E 33），5 个互斥分片 |
| 冻结分母 | Delta 21/21、产品 INV 77/77、RETAIN 64/64、AMEND 12/12、REPLACE 1/1、工程 INV 6/6、需求与 AC 86/86、分域 AC 15/15、VOR 25/25、X 13/13 |
| owner 覆盖 | 228/228 条义务各有至少一条 owner 分片用例；跨分片引用不转移覆盖责任 |
| 展开（AR-07） | 64/64 RETAIN INV、15/15 分域 AC、6/6 工程 INV 均具备 AS-IS 合同、现有实现入口、现有测试入口、inherited 状态与平台范围 |
| 断言与拒绝 | 1030 条断言，其中 deny 390 条且 100% 带可观察 `effect`（无写入/无 grant/无 marker/无 receipt/无 spawn/无 admit 等） |
| 证据分层 | integration 167、e2e 50、unit 19、static 12、ci 12、live 12、packed 8、manual 7；scope：shared-logic 232、per-platform 29、per-host 14、per-mode 8、per-artifact 4 |
| 继承基线 | 仅 RETAIN INV、分域 AC 与工程 INV 展开用例填 inherited：verified 59、partial 26；其余 202 条为 AMEND/REPLACE 或新行为，禁止继承 |
| 认证矩阵 | 4 Host × 3 平台 × 4 种版本取值（3 个精确版本及 `support-matrix`） × 3 制品 × 12 后端，19 个目标全部被 5F-D 用例引用 |
| 未来入口隔离 | 24 条用例含 `planned_implementation`、25 条含 `planned_tests`（并集 30 条），均不冒充现有入口 |

### 验收模型要点

- **用例身份**：`ACC-<PREFIX>-<NNN>`，前缀唯一归属分片；用例稳定 ID，语义变化新增用例，不复用旧 ID。
- **追踪键**：increment/invariant/requirement/obligation/execution-entry/capability 六类引用由门禁校验存在性、目标合同与 AS-IS 合同、Delta↔INV 反向映射。
- **证据合同**：identity / environment / artifact / observation / negative-path / retention / reproduction 七类，按 level 强制必含；`target_status` 固定 pending，任何 pass/verified 目标状态被拒绝。
- **适用性**：per-platform / per-host / per-artifact / per-mode 要求对应轴恰一值，认证目标 `CT-*` 全覆盖检查；未列入目标的组合一律 UNVERIFIED，不得推断。
- **单一事实源**：逐用例断言只在登记中维护，两份追踪投影由登记生成，过期即失败。

### 5F 门禁判定

| 门禁 | 判定 | 证据 |
| --- | --- | --- |
| 5F-G01 分母完整、零孤立 | PASS | `acceptance:check`：`covered=228`、各 kind 计数等于冻结值 |
| 5F-G02 可判定性 | PASS | 287 条用例均有前置条件与断言；390 条 deny 全带 effect；无不可判定表述 |
| 5F-G03 展开完整 | PASS | expansion 检查覆盖 64 RETAIN、15 分域 AC、6 工程 INV |
| 5F-G04 安全与真实责任 | PASS | X01/02/13、旧权限隔离、无残留增权、跨 Host、恢复有专项；5F-D 区分共享逻辑/平台义务/Host 独有 |
| 5F-G05 无漂移/缩减/升级 | PASS | 冻结正文与 ADR 正文零改动；target_status=pending；无 SUPPORTED |
| 5F-G06 Stage 6 可执行 | PASS | 7 个阶段（S6-0 至 S6-6）、顺序、模块职责、测试设施、并行边界、退出条件与发布前路径 |
| 5F-G07 文档门禁 | PASS | docs/format/agents/resources/lint/diff 全绿（保留既有 4 项手动测量与 2 项 lint warning） |
| 5F-G08 新门禁自证 | PASS | `acceptance:test` 负例逐类拒绝；`verify:all` 已接线 |

### 独立复核

独立 Reviewer 首轮复核（`docs/reviews/2026-12-14-stage-5f-verification-review.md`）结论 **PASS WITH LIMITATIONS（0 阻塞 / 8 非阻塞）**；整改后第二轮复核（`docs/reviews/2026-12-14-stage-5f-verification-recheck.md`）结论 **PASS WITH LIMITATIONS（0 阻塞；F-01–F-08 六项确认修复、两项 PARTIAL 已在终稿修复；新增 N-01/N-02 已修复）**。全部发现均已处置：

| 发现 | 处置 |
| --- | --- |
| F-01 5F-E 分册残留“等待裁决 / 仅余 14 个 error” | 已按门禁修复后的实测重写结论、规则冲突与收尾段 |
| F-02 12 条义务目标合同与冻结 5E 投影不一致 | 已按冻结投影改正（NFR-007、NFR-LOCAL-008 → TGT-HOST；AC-LOCAL-004/005/006/007 → IDENTITY/AUTHORITY/DISTRIBUTION/HOST；6 条工程 INV → TGT-ENG），并新增门禁 `frozen-projection` 检查逐条比对冻结追踪投影，防止再次漂移 |
| F-03 验收模型 inherited 规则与门禁口径冲突 | 模型 §3、§5 已补充 6 条工程 INV 的展开与 inherited 规则 |
| F-04 报告引用未定义门禁 ID、planned 并集计数、ACC-GOV-005 悬空 planned | 已限定为 5F-G01–G08 并写明后续动作；planned 并集终值为 30；ACC-GOV-005 删除已存在的 planned_implementation |
| F-05 trace 文档 LaTeX 转义残留 | 已改为行内代码 `pnpm acceptance:check` |
| F-06 model.json 悬空 `$schema` | 已删除该字段 |
| F-07 Stage 6 计划缺 VOR-04 | S6-2 退出条件与串行边界已补 VOR-04 的 WorkspaceKey 授权独立责任 |
| F-08 12 份文件缺末尾换行 | 已统一为单个末尾换行（含 8 份既有文件）；`tests/check-acceptance.test.mjs` 在整改复核后补齐 |
| N-01 主计划/报告 inherited 表述未含工程 INV | 两处已改为“RETAIN INV / 分域 AC / 工程 INV 展开用例” |
| N-02 门禁 expansion 提示未列工程 INV | 错误提示已改为“RETAIN / domain-AC / engineering expansion case” |

复核的保留限制不变：5F 无运行证据；`acceptance:check` 与 `acceptance:test` 本轮只接入本地 `verify:all`，CI `gate` 未执行；冻结字节一致与人工复核类检查（分域 AC 的 AS-IS 合同、冻结目标正文）仍为人工结论。

### 合并前复查

- 补齐 ACC-OPS-012 的四份现行合同引用。门禁检查分域 AC 是否引用现行合同，具体合同与断言的对应关系仍需人工核对。
- 修正认证矩阵的版本口径，补列阶段退出条件中的 VOR-06/07/08/09/21。义务、用例、断言、认证目标与运行状态均未改变。
- 门禁拒绝缺失模型、失效的顶层路径、错列的义务引用和超出适用范围的认证目标。只有全量登记校验通过后才能生成追踪投影。`verify:all` 同时运行登记检查与门禁自测。
- 将验收任务登记在 `docs:check` 之后，保留 `docs` 资源测量的原入口。

### 冻结输入完整性

主体提交改动仅限 `docs/plans/active/`、`docs/reports/`、`docs/reviews/`（复核）、`docs/development/verification-gates.md`、`scripts/acceptance/`、`scripts/check-acceptance.mjs`、`tests/check-acceptance.test.mjs`、`scripts/engineering/task-registry.json`、`scripts/verify-all.mjs`、`package.json` 与两个目录索引。15 份冻结目标、ADR 正文、现行合同、需求与生产/测试源码无修改；新增测试文件不属于对既有测试的改写。主体提交已进入 develop，无未裁决的合同漂移。

### Stage 6 Readiness

- 实施计划给出 S6-0 至 S6-6 的分期、顺序、模块职责（domain/application/authority/execution/features/adapters/hosts/distribution）、测试设施与阶段退出条件，可直接承接 25 项 VOR 与 X01–X13。
- 每项 VOR 的 5F 验收入口、平台/发布阻塞与 Stage 6 执行责任在登记与分册中可查；X01/02/13 与三态授权、原生等价、真实平台责任均有可判定用例。
- Readiness 结论：**S6-0 READY，待授权**；Stage 6 启动仍需维护者单独授权，生产实现与真实运行取证未开始。

## 限制与未验证项

- 本轮无目标行为运行证据：全部用例 `pending`，不存在目标行为的 pass/partial；按 `implementation_stage` 分为 5F 静态 12、Stage 6 实施 246、CI 22、发布 7。执行阶段与证据等级分别统计，后续运行结果独立登记。
- 25 项 VOR 全部保留运行责任；EXP-03B 异常撤除仍为 FAIL，SG-03 状态虚报、V2 Session 关联缺失、V3 旧策略写入后停测仍为反例；X13 仅源码静态路径。
- CLI 默认只认证 Native；唯一 CLI Enhanced 目标为 `CT-cli-linux-alpha4`，依据 ADR-0063 第 7 项（Enhanced Desired Mode 与重启引导入口只在 Web/Desktop/TUI 提供）。若维护者要求 CLI×Enhanced 全矩阵，需另行裁决后新增目标。
- 平台与 Host 矩阵为认证目标声明，不是运行结果：Darwin/Linux/Windows 原生 lane、Desktop/TUI 真实交互、Windows B/C、WSL、真实 SSH 与 TUI npm 制品来源映射均 NOT_RUN 或 UNVERIFIED。
- ADR-0083 LC-3 剩余风险保留：宿主完全撤走相关控制后独立原生 Full 仍可能写入登记为只读的目录；其他 Host 的有效保护与无残留增权要求不变。
- `SOURCE_MAPPING_UNVERIFIED`、Desktop overlay 传递未知、OPS 延期范围、Auto Review 精确子集等限制按原判保留。
- 认证目标矩阵为抽样目标（19 个），未列入的 Host×平台×版本×制品组合保持 UNVERIFIED；未跨轴推断，也未宣称完整组合支持。

## 后续事项

[正式关闭与 S6-0 交接](./2026-12-14-stage-5f-closeout.md)固定 Stage 6 入口。本文 `baseline` 保留 5F 入口身份。

维护者另行授权后，按[实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)进入 S6-0。执行结果按[证据合同](../plans/active/2026-12-14-stage-5f-acceptance-model.md#4-证据合同)独立记录。重构验收、后续兼容适配与最终发布验收分别判定。
