---
schema: 1
id: plan-2026-12-14-stage-6-implementation-plan
type: plan
status: planned
lang: zh
date: 2026-12-14
acceptance: pending
---

# Stage 6 实施与运行取证计划（5F-F）

## 目标与范围

把 Stage 5E 冻结设计实现为生产代码，并按 Stage 5F 验收登记完成真实运行取证。本文只规划，不启动；执行须维护者另行授权。输入为 15 份冻结目标、ADR-0057–0083 有效修订链、25 项 VOR 的 6 执行责任、X01–X13 入口、`scripts/acceptance/` 验收登记与 `scripts/acceptance/certification.json` 认证目标。

Stage 6 的完成定义不是“代码合并”，而是：登记中每条适用用例有可复现证据、分母未缩减、门禁全绿、双制品通过同一提交 CI `gate`、且维护者另行批准发布。

## 基线与非目标

- 入口基线：Stage 5F 最终提交（以验收报告 `baseline` 为准）；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d`。
- 目标基线运行时：DSH `0.2.2-rc.5`（精确 allowlist 起点）、开发 pin `0.2.3-alpha.4`、TUI `0.20.2`（`SOURCE_MAPPING_UNVERIFIED` 须在发布前另行裁定）。
- 非目标：不修改冻结正文；不恢复已放弃的安全强化；不以全拒绝、状态改名、授予用户同意或永久削减能力消除缺口；不以单一平台、版本、制品或历史绿测外推；不在无证据时生成 SUPPORTED。
- Stage 6 仍受“生产实现与真实执行”约束：任何“设计可判定”不得在报告中写成运行认证。

## 任务与依赖

### 阶段划分与顺序

| 阶段 | 内容 | 前置 | 退出条件（映射验收用例） |
| --- | --- | --- | --- |
| S6-0 工程基线 | 按目标树建立 `packages/` 私有包、workspace 依赖方向、导入图门禁、Task Registry/Resource Policy 接线、双进程与故障注入测试设施、平台 lane 脚手架 | 5F 完成 | `imports:check`、`resources:check`、`acceptance:check` 绿；无产品行为 |
| S6-1 领域与应用 | domain（Key、几何、三态、权限、能力纯函数）、application 端口/用例/视图、确认计划与消费、配置约束 | S6-0 | 不触 I/O 的纯函数与内存端口用例；INV-LOCAL/REG 语义用例在设计层可判定 |
| S6-2 Authority 与存储 | SQLite schema/事务/回执/消费、单写 Lease、双向内核认证 IPC、代际 fencing、创建期保护、旧 JSON 迁移状态机、物理锚 | S6-1 | VOR-04/11/12/14/15/18/21；strict peer 人工路径与 Windows peer 认证、崩溃点矩阵、umask/ACL、双进程接管、迁移隔离、同物理根跨 WorkspaceKey 授权独立用例 |
| S6-3 执行适配 | Native 方案 A 单次文件增量（X02）、Enhanced 双 Provider 与方言（INV-LOCAL-004）、文件效果 X03–X08、bash/pwsh/Job（X09）、Agent PTY（X10/11）、PTC（X12/13）、withOperation 与 CD-A09 时序 | S6-1、S6-2 的准入/事务接口 | VOR-01/03/05/06/07/23；Linux 与 Windows 原生安全适配、真实拒绝无 marker/grant、旧权限不另用、结果未知不重放、原生错误保留 |
| S6-4 生命周期与装配 | 组合健康、状态机、冷启 claim、按入口拒绝、LC-1–LC-4 退役、显式冷恢复、能力解析与六关 | S6-3 的拒绝入口 | VOR-02/20/22/24；invalid-composition 真实拒绝、显式恢复、卸载/重装无残留授权 |
| S6-5 业务与远端 | Files/Search/Preview、Context/Skills/LSP、Worktree、Auto Review、OPS、SSH 个人模式与 Windows 发起端 | S6-4 的装配与能力 | VOR-16/17；64 RETAIN INV 与 15 分域 AC 的正负、配置、开关、清理、等价性用例 |
| S6-6 制品与认证 | 双完整制品、packed 安全、能力注册表生成与六关、认证矩阵执行、证据归档、CI `gate` 归并 | S6-1–S6-5 | VOR-08/09/10/13/19/25；Desktop 与 TUI 真实交互和清理、同提交 CI gate、双制品一致、零临时豁免、TUI 制品与源码映射分别记录 |

阶段顺序不可跳：S6-1/2 的端口与事务语义是 S6-3 的前提；S6-4 的拒绝入口是任何“保护生效”声明的前提；S6-6 的认证只消费既有证据，不补造证据。

### 模块职责与并行边界

按[目标装配图](../../target/architecture/integration-v1.md#目标树和公共面)建立 `domain / application / authority / execution / features / adapters / hosts / distribution` 包组；`distribution` 是唯一 composition root。并行边界：

- 可并行：存储与 Authority（S6-2）在 `application` 端口冻结后与执行适配（S6-3，对 fake 端口）并行；特征域（S6-5）在 S6-1 后按 Files/Context/Skills/LSP 与 Worktree/Review/OPS/SSH 两条线并行，但共享 `application` 端口版本。
- 串行：跨包公共面变更、`domain` 判定、`application` 端口签名、组合根与启动顺序、任何影响 `compositionEpoch` 的改动。VOR-04 的 WorkspaceKey 隔离由 `domain` 键控判定与 `authority` 事务共同保证，两侧都不允许出现第二数据源。
- 写作用域：每个包组一个 owner；`scripts/acceptance/` 由验收 owner 维护；证据报告按阶段独立目录，禁止跨阶段拼贴。
- 平台 lane：Darwin/Linux/Windows 各自独立执行与归档，禁止以 POSIX 结果代替 Windows，禁止以容器代替原生 Linux/Windows 语义。

### 测试设施

| 设施 | 用途 | 覆盖义务 |
| --- | --- | --- |
| 端口契约测试（fake 与真实 Adapter 同组断言） | 证明端口前后条件、取消、释放；fake 不能为平台签证 | E-03 全部端口 |
| 双进程 Authority harness | 同一 Store 的 owner/follower、双向认证、断连、接管、gen 递增 | VOR-02/15/21 |
| 崩溃点注入 | BEGIN 前/中、WAL 提交后、通知丢失、迁移中断、并发 mutation | VOR-11 |
| 拒绝点探针 | 真实工具/直接服务/旧引用/PTY/PTC 的首个拒绝位置与零副作用观测 | VOR-01/03/23、X01–X13 |
| 物理身份夹具 | APFS/Linux handle/Windows FileId 与 reparse、卷重挂载、防复用 | VOR-18、VOR-06/07 |
| 平台安全 lane | Seatbelt、bwrap/Landlock、Windows root-set/Job 的原生正负路径 | VOR-05/06/07 |
| 浏览器与 TUI 套件 | Web 真实交互、TUI 全功能全配置与清理 | VOR-08/09 |
| packed 消费者 | 双制品安装、导出、拒绝未公开子路径、负向 packed 用例 | VOR-13/19 |
| 能力注册表生成器与六关 | 从证据生成注册表并校验结构/完整/证据/条件/一致/回归 | VOR-25 |

证据必须满足验收模型的证据合同：identity、environment、observation、negative-path、retention、reproduction、artifact 按 level 强制；用例 `target_status` 只有在证据包归档并复核后才可更新。

### 发布前验收路径

1. 候选提交冻结 → 2. 同提交 CI `gate`（`releases`/`verify`/`node26` 全绿）→ 3. 双制品 packed 与认证矩阵（精确版本、平台、后端、TUI 制品分别记录）→ 4. 能力注册表六关 → 5. 验收登记覆盖检查与缺口清零（零临时豁免、零未运行必需项）→ 6. 维护者发布授权。任何一包失败阻断整批声明；任一未证组合保持 UNVERIFIED，不进入支持声明。

## 验收与验证

- Stage 6 退出以 `scripts/acceptance/` 登记为准：每条用例的 `target_status` 由 pending 变为 pass/partial/fail 时必须附带证据包与身份；禁止只改状态无证据。
- 阶段验收报告逐阶段记录：执行环境、artifact/commit 身份、正负路径、证据位置与摘要、未运行项；跨阶段不复用不同身份证据。
- 最终发布前检查：分母未缩减、明显缺口清零、真实平台与真实 Host 责任覆盖、无残留增权、跨 Host 保护语义、TUI 与 Desktop 专属行为独立证明、迁移与回滚门禁通过。
- 发布后仍保留 NOT_RUN/partial 矩阵的如实披露；不得把一次绿测写成永久承诺。

## 风险与回滚

- 原生接缝不可兑现：按 E-03 最小宿主需求与 CD-AM-02 返回 `native-contract-unsupported`，不得用 Session 登记、临时根或改模式补齐；必需变体无解时回到维护者 ALIGN。
- 平台语义差异：以能力注册表分平台分项，不接受“全拒绝冒充可用”或“容器样本冒充原生”。
- 证据膨胀：测试设施与证据归档按任务登记与预算治理，禁止无界快照；分组覆盖率阈值不因迁包降低。
- 回滚：按 ADR-0071 四维兼容（存储 schema、授权语义、Authority 协议、激活契约）判断；不兼容不自动切换，不复活已撤销授权；旧 JSON 只读存证。

## 文档影响

实现期同步更新 `docs/architecture/`、`docs/contracts/` 验证映射、`docs/reference/` 与阶段报告；冻结目标在整体交付后按目标治理转历史，未整体交付前逐条跟踪已实现条款。

## 收尾

Stage 6 未启动。本计划与验收登记、Host/平台矩阵、工程门禁规格一起构成发布前验收路径；启动须维护者另行授权。
