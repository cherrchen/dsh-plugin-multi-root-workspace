---
schema: 1
id: plan-2026-12-14-stage-5f-core-security-acceptance
type: plan
status: active
lang: zh
date: 2026-12-14
acceptance: accepted
closure_report: report-2026-12-14-stage-5f-closeout
---

# Stage 5F-B 核心与安全验收规格

## 目标与范围

本文是 Stage 5F-B 工作包的验收规格分册，拥有领域模型与身份、Registry 与 SQLite 事务、Authority 单写者与 IPC、计划绑定确认、迁移与旧 Writer 隔离、根物理身份、三态授权与执行面、bash/pwsh/Job、Agent PTY、PTC 启动与持久复用、组合健康、保护生命周期 LC-1 至 LC-4、异常撤除与冷恢复、卸载重装、崩溃点矩阵与跨 Profile/Store 拒绝的验收设计。

逐用例的规范事实源是 `scripts/acceptance/cases/5f-b-core.json`：本文只写设计理由、分组、覆盖结论与执行边界，不复述断言，避免第二个事实源。用例身份为 `ACC-CORE-*`、`ACC-EXEC-*`、`ACC-LIFE-*`，共 109 条。

## 基线与非目标

入口基线为 `053bfd5c504de7522084050d86a0f5a78b555d68`，目标冻结基线为 `b8b6cc95108d5e6431540e040065c4886e457d2d`，冻结签认见 [5E 冻结报告](../../reports/2026-12-14-stage-5e-freeze.md)，输入分母与义务语义见 [5E 义务登记](./2026-12-12-stage-5e-obligations.md) 与 [5E 追踪矩阵](./2026-12-12-stage-5e-trace.md)。

验收模型、用例身份、追踪键、证据合同与门禁规则由 [验收模型](./2026-12-14-stage-5f-acceptance-model.md) 唯一拥有；机器词表在 `scripts/acceptance/model.json`，义务分母在 `scripts/acceptance/obligations.json`，门禁为 `scripts/check-acceptance.mjs`。本分册不修改这些输入。

非目标：不实施生产重构，不启动 Stage 6，不产生任何运行或平台证据，不生成 SUPPORTED 声明；不改冻结目标、已接受 ADR、现行合同、需求、生产源码与测试源码；不替 5F-D 认证 Host×平台×版本×制品矩阵；不修改 5F-A 拥有的追踪投影。

## 任务与依赖

### 覆盖义务

本分册覆盖 `obligations.json` 中 owner 为 `5F-B` 的全部 94 条义务：16 项 Delta（CD-AM-01 至 07、CD-RP-01、CD-A01/02/03/04/09/10/11/12）、19 条产品 INV（INV-LOCAL-001 至 011、INV-REG-001 至 008）、32 项需求与 AC（PRD-001/002/003/008、NFR-001/002/003/005/006、AC-001/002/003、FR-LOCAL-001/002/003/004/005/006/012/016、NFR-LOCAL-001/002/003/004/005/007、AC-LOCAL-001 至 006）、14 项 VOR（01/02/03/04/05/11/12/14/15/18/20/22/23/24）与 X01–X13。

门禁的 owner 覆盖规则要求每条义务至少被一条本分片用例引用；跨分片引用不转移覆盖责任，因此本文所有义务均由 `5F-B` 用例覆盖。CD-AM-08 只作为 INV-REG-008 的 Delta 反向映射被引用，其 owner 不在本分片。

### 设计与分组理由

`ACC-CORE` 55 条承载共享领域与安全控制面：身份 7 条（WorkspaceKey、SessionOrigin、Profile、Root/Membership/Grant、跨 Store 拒绝）、Registry 5 条（单写路径、状态编码、mutation 前重分类、命令与面板共享校验）、存储 5 条（首次私有创建跨平台、有界资源、高水位）、Authority 3 条与 IPC 3 条（单写者、唯一 authority、帧与 peer 认证、重放与 fencing）、确认 4 条（计划摘要、一次性消费、敏感动作、接管恢复）、授权 8 条（三态 Effective、空根直通、工具封顶、Full 负授权、受保护路径、03B 否决、切换中断、AC-LOCAL-001）、根身份 6 条（18A 与替换、重挂载、删除复用）、迁移 7 条（兼容门禁、默认 Native、通知、旧 JSON、旧 Writer、四维回滚、恢复不复活）、恢复 4 条（崩溃点）、Host 3 条（共享校验、跨 Host 共享授权、诊断）。

`ACC-EXEC` 36 条承载执行面：模式划分与能力 allowlist 2 条（001–002）、分域 AC 与 18B/矩阵 4 条（010–013）、X03–X08 文件效果 6 条（014–019）、X09–X13 进程与持久执行 6 条（020–025）、Admission-based Revocation 与在途/失权负路径 3 条（030–032）、X01/X02 2 条（033–034）、逐次准入与旧权限隔离 3 条（035–037）、不完整组合与能力拒绝 3 条（040–042）、三平台方言 3 条（050–052）、Full 执行边界 1 条（053）、Enhanced 方言替换与无残留增权与 03B 执行 3 条（060、062、063）。

`ACC-LIFE` 18 条承载生命周期：组合健康与五轴状态 5 条（001–005）、X01 在控与异常撤除 1 条（010）、LC-1 至 LC-4 4 条（011–014）、异构 Host 与 epoch 失效 3 条（020–022）、卸载重装 3 条（030–032）、接管与显式冷恢复 2 条（033–034）。

分组的判据是“一个副作用边界”：领域与事务组固定谁在什么前提下可写，执行组固定写入与启动在哪一层被拒，生命周期组固定保护何时生效、结束与恢复。同一义务可以出现在多条用例中，但每条用例是独立验收单元，前置条件、组合、后端、注入点与错误码不同。

### 展开与证据策略

按 AR-07，6 条 RETAIN INV（INV-LOCAL-005/006/010、INV-REG-002/003/006）与 6 条分域 AC（AC-LOCAL-001 至 006）必须同时给出 AS-IS 合同键、现有实现入口、现有测试入口、inherited 证据状态与平台范围。本分册用 11 条用例承载 12 个展开单元：ACC-CORE-015 同时覆盖 INV-REG-002 与 AC-LOCAL-004，其余逐一对应；inherited 状态取自现行合同验证映射（`verified` / `partial`），只作基线参照。

证据等级使用 `integration` 83 条、`e2e` 25 条、`manual` 1 条；证据范围使用 `shared-logic` 92 条、`per-platform` 9 条、`per-mode` 8 条。`manual` 只用于 LC-3 被迫失控的实机观测。所有用例的 `target_status` 为 `pending`，运行取证与断言结论留给 Stage 6。

全部 109 条用例均给出真实存在的实现入口与测试入口（如 `src/registry.ts`、`src/registry-operation.ts`、`src/registry-lease.ts`、`src/authority/native.ts`、`src/fs.ts`、`src/process-fence.ts`、`src/scope.ts`、`src/roots.ts`、`src/compat/tool-context.ts` 及对应 `tests/*.spec.ts`）；5 条用例另写 `planned_implementation` 指向 Stage 6 才创建的安全模块，不冒充现有入口。109 条用例共含 193 条 `deny` 断言，每条都写明错误码与可观察缺席（无写入、无 grant、无 marker、无 receipt、无 spawn、无 admit）。

格式、契约、证据等级与运行阶段由门禁逐条核对；用例 ID 一旦发布即为稳定身份，后续语义变化必须新增用例。

### X01–X13 与 VOR 入口

X01 由 ACC-LIFE-010 与 ACC-EXEC-033 覆盖，区分在控拒绝、异常撤防与显式冷恢复；X02 由 ACC-EXEC-034 覆盖 rc.5 与开发版的单次文件增量差异；X03–X08 依次由 ACC-EXEC-014 至 019 覆盖 Enhanced 文件效果；X09 由 ACC-EXEC-020 覆盖 bash/pwsh/Job；X10/X11 由 ACC-EXEC-021/022 覆盖 Agent PTY 启动与后续输入；X12/X13 由 ACC-EXEC-023/024/025 覆盖 PTC 首次启动、持久复用与持久环境隔离。

VOR-01 由 ACC-EXEC-030 至 032 与 ACC-EXEC-062 覆盖；VOR-02 由 ACC-LIFE-020；VOR-03 由 ACC-EXEC-040 与 ACC-LIFE-010；VOR-04 由 ACC-CORE-002；VOR-05 由 ACC-EXEC-012 与 017；VOR-11 由 ACC-CORE-070 至 073；VOR-12 由 ACC-CORE-014/019/020；VOR-14 由 ACC-CORE-063/064/066；VOR-15 由 ACC-CORE-007/025/033；VOR-18 由 ACC-CORE-051 至 055 与 ACC-EXEC-013；VOR-20 由 ACC-LIFE-030 至 032；VOR-22 由 ACC-LIFE-003/034；VOR-23 由 ACC-EXEC-041/042；VOR-24 由 ACC-CORE-046/062。

### 与 5F-D 的边界

平台×Host×版本×制品的认证目标由 5F-D 的 `certification.json` 与矩阵拥有，本分册不引用认证目标 ID。9 条 `per-platform` 用例（Darwin APFS 与 Seatbelt、Linux 文件句柄与 bwrap/Landlock、Windows DACL、卷身份与 root-set SID、各平台创建期保护）只界定“该平台语义需要一条可判定验收单元”，不构成平台认证通过；其余共享逻辑用例的跨平台断言由 5F-D 在真实矩阵上分证。Native 与 Enhanced 的 Host 装配、TUI 与 Desktop 专属行为同样归 5F-D。

## 验收与验证

自检以门禁输出为准：`node scripts/check-acceptance.mjs --shard 5F-B` 返回 `OK`（cases=109、obligations=228、covered=95），本分片 94 条义务全部有 owner 覆盖，12 个展开单元全部命中，无反例；`JSON.parse` 校验用例文件合法；`node scripts/check-docs.mjs` 零 error；本文字节数低于 20000。

覆盖结论：5F-B 的义务分母、展开完整性、证据类别、适用性单值约束与 target_status 由门禁机械核对；用例断言的运行结果按模型规则留待 Stage 6 写回证据报告，5F 登记不因 Stage 6 结果改写，除非影响分析触发新版本。

遗留边界：X02 仅沿用分版限定样本（开发版 write/edit、rc.5 仅 write），X13 仍为静态设计与接口设计，EXP-03B 异常撤除与 SG-03 状态反例保留原结论，均未因本分册升级为运行证据；LC-3 的实机观测以 `manual` 等级登记。

## 风险与回滚

主要风险是用例断言不可判定、跨平台或跨模式无依据外推、历史证据冒充目标证据、以及分册复制第二事实源。缓解方式分别是：`deny` 强制 `effect` 与 `negative-path` 证据类别、`evidence.scope` 单值约束与 5F-D 认证矩阵分离、`target_status=pending` 与 inherited 仅限展开用例、断言只存 JSON 且本文只引用 case ID。

若后续发现断言不满足可判定性，按模型规则新增用例并标记替代关系，不删除既有 case ID；回滚为删除本分册与 `5f-b-core.json`，不影响现行合同、测试与发布流程。

## 文档影响

新增本文与 `scripts/acceptance/cases/5f-b-core.json`；不改冻结目标、ADR、现行合同、需求、生产源码与测试源码。追踪投影由 Lead 用 `--write-trace` 生成，本分册不手改表体。

## 收尾

5F-B 的验收设计与机器登记已完成复核，运行证据为空，Stage 6 未启动。
