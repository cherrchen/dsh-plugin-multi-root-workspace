---
schema: 1
id: plan-2026-12-14-stage-5f-engineering-gates
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: accepted
closure_report: report-2026-12-14-stage-5f-closeout
---

# Stage 5F-E 工程与制品质量门禁验收规格

## 目标与范围

本文拥有 Stage 5F-E（Engineering & Artifact Quality Gates）的验收设计：分片范围、用例身份与分组、证据合同、义务覆盖与结论。机器可读用例在 [5f-e-eng.json](../../../scripts/acceptance/cases/5f-e-eng.json)，逐用例前置条件与断言只在 JSON 登记中维护，本文不复制断言，避免第二个规范事实源。

本分片覆盖 obligations.json 中 owner=5F-E 的 15 条义务：CD-A06、CD-A07、CD-A08，INV-ENGINEERING-RESOURCE-001 至 INV-ENGINEERING-RESOURCE-006，NFR-007、NFR-LOCAL-008、AC-007，VOR-13、VOR-19、VOR-25。共 33 条用例：ACC-ENG-001 至 ACC-ENG-021、ACC-ART-001 至 ACC-ART-012。

5F 只定义可判定的验收入口、预期结果与证据要求，不产生运行证据，不生成 SUPPORTED 声明，不实施生产重构，也不修正冻结正文。

## 基线与非目标

输入基线：入口提交 `053bfd5c504de7522084050d86a0f5a78b555d68`，冻结目标提交 `b8b6cc95108d5e6431540e040065c4886e457d2d`，证据见 [Stage 5E 冻结报告](../../reports/2026-12-14-stage-5e-freeze.md)。义务语义见 [Stage 5E 义务登记](./2026-12-12-stage-5e-obligations.md) 与 [范围与执行依赖](./2026-12-13-stage-5e-scope.md)；验收模型由 [Stage 5F 验收模型](./2026-12-14-stage-5f-acceptance-model.md) 单一拥有。

AS-IS 合同为 [工程资源治理合同](../../contracts/engineering-resource-governance.md)，其验证映射提供本分片 6 条工程 INV 的实现入口、测试入口与 inherited 状态。

非目标：不修改冻结目标正文、accepted ADR 正文、现行合同、需求正文、生产源码与测试源码；不实施 Stage 6 生产实现；不重跑版本矩阵、浏览器、Windows 或 live 取证；不发布；不改 model.json、obligations.json 与门禁脚本。

## 任务与依赖

### 分组

| 组 | 用例 | 设计职责 |
| --- | --- | --- |
| 覆盖率非回退 | ACC-ENG-001 至 ACC-ENG-003 | 阈值单一 owner 与现行分组阈值、命中数合并与缺组冲突、首次生产文件入分母与零临时豁免 |
| Import Graph 与边界 | ACC-ENG-004 至 ACC-ENG-006、ACC-ENG-021 | 新增运行时环与未解析导入、浏览器 Node/SSH/optional peer 禁止边、缓存身份与规则重算、Monorepo 私有 exports 与 peer 边界 |
| 资源治理展开 | ACC-ENG-007 至 ACC-ENG-012 | 6 条工程 INV 逐条展开，包含 AS-IS 合同、实现入口、测试入口、inherited 与平台范围 |
| 能力注册表六关 | ACC-ENG-013 至 ACC-ENG-018 | Schema、Completeness、Evidence、Condition、Consistency、Regression |
| 最小侵入 | ACC-ENG-019 至 ACC-ENG-020 | 上游零修改与精确 allowlist、SandboxMode 三值与 approval 语义差分等价 |
| 双制品与 packed | ACC-ART-001 至 ACC-ART-012 | 双 staging 归一清单、自包含、exports、单 Core 身份、四维迁移与回滚、packed 安装、零可执行 Hook、发布合取、负向消费、双发行回归、制品身份 |

### 依赖与顺序

6 条工程 INV 的 inherited 取合同验证映射：001 partial、002 verified、003 partial、004 partial、005 partial、006 verified；实现入口与测试入口同样取自该映射，工程门禁的扫描面覆盖 src/ 与 scripts/。

能力注册表、双 staging、四维迁移与 packed 负向矩阵在 Stage 6 才创建实现，这些用例只用 planned_implementation 与 planned_tests 标注，不冒充现有入口。

5F-D 拥有的 certification.json 与 targets 轴不在本分片使用，避免未声明 target 引用；跨分片义务引用不转移覆盖责任。

5F-A 的追踪投影在五份分片齐备后由 `node scripts/check-acceptance.mjs --write-trace` 生成，本文不手改表体。

### 覆盖

| 义务 | 覆盖用例 |
| --- | --- |
| CD-A06 | ACC-ART-001、ACC-ART-002、ACC-ART-003、ACC-ART-004、ACC-ART-005、ACC-ART-006、ACC-ART-011、ACC-ART-012、ACC-ENG-021 |
| CD-A07 | ACC-ENG-013、ACC-ENG-014、ACC-ENG-015、ACC-ENG-016、ACC-ENG-017、ACC-ENG-018 |
| CD-A08 | ACC-ENG-001、ACC-ENG-002、ACC-ENG-003、ACC-ENG-004、ACC-ENG-005、ACC-ENG-006、ACC-ART-008、ACC-ART-009、ACC-ART-010 |
| INV-ENGINEERING-RESOURCE-001 | ACC-ENG-007 |
| INV-ENGINEERING-RESOURCE-002 | ACC-ENG-008 |
| INV-ENGINEERING-RESOURCE-003 | ACC-ENG-009 |
| INV-ENGINEERING-RESOURCE-004 | ACC-ENG-010 |
| INV-ENGINEERING-RESOURCE-005 | ACC-ENG-011 |
| INV-ENGINEERING-RESOURCE-006 | ACC-ENG-012 |
| NFR-007 | ACC-ENG-019、ACC-ENG-021 |
| NFR-LOCAL-008 | ACC-ENG-020 |
| AC-007 | ACC-ART-007、ACC-ART-010 |
| VOR-13 | ACC-ENG-002、ACC-ART-001、ACC-ART-002、ACC-ART-003、ACC-ART-011 |
| VOR-19 | ACC-ENG-001、ACC-ENG-002、ACC-ENG-003、ACC-ART-008、ACC-ART-009、ACC-ART-010 |
| VOR-25 | ACC-ENG-013、ACC-ENG-014、ACC-ENG-015、ACC-ENG-016、ACC-ENG-017、ACC-ENG-018 |

### 证据合同

- 证据等级按用例语义取 unit、integration、e2e、packed、ci；每个等级补齐 model.json 的必含类别，凡 deny 断言一律带 negative-path。
- packed 级用例保留两包 tarball SHA-256、归一清单、独立 verifier 结果与 packed 负向行为原始证据；e2e 级迁移用例保留 Store 向量、回执与墓碑。
- 所有 target_status 固定 pending；不使用 inherited 之外的 AS-IS 结论，AMEND 与新行为用例不填 inherited。
- 平台范围统一声明 darwin、linux、win32；单平台结果不外推，Windows 与 Linux 的独立取证要求写进前置条件或断言。

## 验收与验证

门禁命令：`node scripts/check-acceptance.mjs --shard 5F-E` 校验分母、引用、适用性轴、证据类别、deny effect、owner 覆盖与展开完整性；`node scripts/check-docs.mjs` 校验本文元数据、H2 顺序与链接；JSON 合法性与字节预算单独核对。

结论：33 条用例已通过结构、引用、适用性轴、证据类别、deny effect 与 15/15 owner 义务覆盖检查，`--shard 5F-E` 复跑为 `covered=15` + `[acceptance] OK`。写作期间暴露的两处验收模型与门禁不一致已由 Lead 在整合期按最小修复处理（见风险与回滚），本分片数据未因修复改变。

反例约束：删除任一义务引用触发 coverage 错误；引用不存在路径触发 missing path；target_status 非 pending 触发拒绝；deny 缺 effect 或缺 negative-path 触发拒绝；per-platform scope 跨平台声明触发单值错误。

## 风险与回滚

- 已修复规则一（工程 INV inherited）：check-acceptance.mjs 的 needsExpansion 现计入 `kind="eng"` 的引用，工程 INV 展开用例可且必须填写 inherited；修复由 Lead 在整合期完成，`--shard 5F-E` 复跑零 error。
- 已修复规则二（packed artifact 证据类）：model.json 的 axes.evidenceClasses 已包含 `artifact`，与 mandatoryByLevel.packed 对齐，packed 级用例合法；本分片未使用 packed 是取证分层选择（packed 负例由 5F-E 的 ART 用例覆盖）。
- 证据升级：target_status 固定 pending，packed 与 manual 保留原始证据，静态通过不表述为动态资源验收或运行认证。
- 跨轴推断：证据 scope 统一 shared-logic，平台范围只在 CI 车道声明；单平台通过不写成跨平台结论。
- 回滚：删除本规格与 5f-e-eng.json 即回退本分片，不影响合同、测试、门禁与发布流程。

## 文档影响

新增本规格与 [5f-e-eng.json](../../../scripts/acceptance/cases/5f-e-eng.json)；不改验收模型、义务表、门禁、合同与目标正文。5F-A 负责把本分片覆盖并入追踪投影，5F-E 不维护第二份表格。

## 收尾

5F-E 用例设计与覆盖登记完成：33 条用例覆盖 15/15 owner 义务，6 条工程 INV 均有展开用例，证据合同与平台范围已声明。两处验收模型与门禁不一致已由 Lead 修复，本分片与全量门禁复跑零 error。Stage 6 未启动，运行证据为空。
