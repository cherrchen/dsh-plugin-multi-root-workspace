---
schema: 1
id: plan-2026-12-14-stage-6-implementation-plan
type: plan
status: blocked
lang: zh
date: 2026-12-14
acceptance: pending
---

# Stage 6 实施与运行取证计划（5F-F）

## 目标与范围

把 Stage 5E 冻结设计实现为生产代码，并按 Stage 5F 验收登记完成真实运行取证。S6-0 至 S6-5 已验收关闭（见 [S6-5 关闭报告](../../reports/2026-12-21-stage-6-features-remote-closure.md)）；S6-6 [已通过 rc.5 三平台认证并验收关闭](../../reports/2026-12-25-stage-6-distribution-certification-closure.md)，独立产品验收已有部分复核记录。输入为 15 份冻结目标、ADR-0057–0083 有效修订链、25 项 VOR 的 Stage 6 执行责任、X01–X13 入口、`scripts/acceptance/` 验收登记与 `scripts/acceptance/certification.json` 认证目标。

5F-F 的计划交付已验收。S6-0 工程基础已验收，结果见[阶段报告](../../reports/2026-12-14-stage-6-foundation-acceptance.md)；S6-1 领域与应用经主体与最终整改验收通过（PASS WITH LIMITATIONS），见[领域与应用阶段报告](../../reports/2026-12-15-stage-6-domain-application-acceptance.md)与[最终整改及阶段关闭报告](../../reports/2026-12-15-stage-6-remediation.md)。S6-2 已关闭，见[关闭报告](../../reports/2026-12-19-stage-6-authority-closure.md)。Stage 6 [整体验收受阻](../../reports/2026-12-25-stage-6-overall-acceptance.md)，分期退出、兼容迁移与发布分别验收。

## 基线与非目标

- 入口基线：[Stage 6 Entry Baseline](../../reports/2026-12-14-stage-5f-closeout.md#stage-6-entry-baseline) 为 `develop@d7f94f2740ce29b075cd5be1dcaafa8759240038`。5F 主体验收提交为 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`，原报告的 `baseline` 仅标识 5F 开始前的输入；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d`。
- S6-2 入口基线：`develop@30325321104978135583b4d66024e04bf389832b`（S6-1 正式关闭提交，包含阶段签认与迁移提交固化）。
- 目标基线运行时：DSH `0.2.2-rc.5`（重构行为对照）、现有开发 pin `0.2.3-alpha.4`、TUI `0.20.2`（`SOURCE_MAPPING_UNVERIFIED` 须在发布前另行裁定）。
- 非目标：不修改冻结正文；不恢复已放弃的安全强化；不以全拒绝、状态改名、授予用户同意或永久削减能力消除缺口；不以单一平台、版本、制品或历史绿测外推；不在无证据时生成 SUPPORTED。
- Stage 6 仍受“生产实现与真实执行”约束：任何“设计可判定”不得在报告中写成运行认证。

## 任务与依赖

### 分支与验收边界

| 验收 | 范围与退出依据 |
| --- | --- |
| develop 重构 | 固定 DSH `0.2.2-rc.5` 做原生对照与重构回归，保留全量义务、各能力精确版本子集及独立 Host 责任。现有开发 pin 不改变对照基线。按阶段交付可复现证据，逐项列明后续兼容和发布责任 |
| 后续兼容适配 | main 持续常规适配。重构完成后按下表逐项甄别有效增量，经 DSH Adapter 迁移上游差异，同步测试、精确矩阵、peer 与必要文档。不得整支合并、直接覆盖核心或沿用 main 绿测签认 develop |
| 最终发布 | 按候选提交重新核对完整有效支持范围、Delta 处置与全部必需组合，执行下文发布前验收。基线通过不免除后续适配，适配通过不授权发布 |

### Delta Register

本表只跟踪分支差异，独立于冻结的 21 项合同 Delta。首次核对从共同祖先 `65b3e3d57426fc4d87d7980392583f644d5fd777` 至 main 的 MD-03。兼容维护者在 main 适配后、重构验收和发布候选前按上次核对点至新 SHA 增量盘点，记录来源、影响、处置、目标提交与验证证据。未决项保留并阻断相关兼容或发布签认。被替代、已等价或无需迁移须记录理由与复核依据。

| ID | main 来源 | 影响与验证入口 | 处置 | 目标提交与证据 |
| --- | --- | --- | --- | --- |
| MD-01 | `7ae3937c29724327668b0245167582ae5f9cfbfa` | DSH 0.3.0-alpha.1 / rc.1，工具目标 host/environment、sessionData 代际、peer 与本地/SSH/Auto Review 子集。核对非本地拒绝、上下文、Review、精确版本 CI 与 packed | 待重构后由 DSH Adapter 迁移和复验 | 未迁移，NOT_RUN |
| MD-02 | `240616e9a3674476580c34838cc14955cf82b5de` | v0.1.27 发布准备，核对 MD-01 对应的支持说明和治理差异 | 待按迁移实况同步有效内容，保留原发布历史 | 未同步，NOT_RUN |
| MD-03 | `c7058be9ad874eceabce10ff5c510c426b749e16` | v0.1.27 包版本，核对候选制品元数据 | 仅作 main 发布追踪，候选版本由发布流程决定 | 不移植历史版本号，依据为该提交的 package.json 差异 |
| MD-04 | `56aa5a49`、`25b575d0`、`9afc4998`、`22f4fcf2` | DSH 0.3.0-rc.2 至 rc.5，逐版核对 Adapter、peer、能力子集与 packed | 与 MD-01 串联，保持重构对照不变 | 待迁移评估，NOT_RUN |
| MD-05 | `1ce64e57` | 仅浏览 Host 的上游目录选择器 Factory，验证选取、取消和拒绝 | 客户端核对等价行为 | 待复验，NOT_RUN |
| MD-06 | `318b6d81` | skillsChanges 仅轮询活跃会话，验证切换与清理时连接释放 | Skills 负责人核对生命周期 | 待复验，NOT_RUN |
| MD-07 | `60815ca4`、`4ac82da1`、`ea459fa6`、`960b1c67`、`7a4976aa`、`8af579b5`、`5d89b203`、`1ca9bab1` | v0.1.28–31 发布准备及版本提交 | 同 MD-02/03，保留历史，按有效差异同步说明 | 不移植版本号，说明待核对 |

2026-12-25 增量核对截止 main@`1ca9bab1c2132c12f960bd283d0f7396a2ea38a7`，自 MD-03 起共 14 个第一父链提交。

### 阶段划分与顺序

共七个阶段，S6-0 为工程准备，S6-1 至 S6-6 为六个后续阶段。

| 阶段 | 内容 | 前置 | 退出条件（映射验收用例） |
| --- | --- | --- | --- |
| S6-0 工程基线 | 按目标树建立 `packages/` 私有包、workspace 依赖方向、导入图门禁、Task Registry/Resource Policy 接线、双进程与故障注入测试设施、平台 lane 脚手架 | 5F 关闭且维护者另行授权 | 下列四项交接检查通过，`imports:check`、`resources:check`、`acceptance:check` 绿，无产品行为变更 |
| S6-1 领域与应用 | domain（Key、几何、三态、权限、能力纯函数）、application 端口/用例/视图、确认计划与消费、配置约束 | S6-0 | 不触 I/O 的纯函数与内存端口用例；INV-LOCAL/REG 语义用例在设计层可判定 |
| S6-2 Authority 与存储 | SQLite schema/事务/回执/消费、单写 Lease、双向内核认证 IPC、代际 fencing、创建期保护、旧 JSON 迁移状态机、物理锚 | S6-1 | VOR-04/11/12/14/15/18/21；strict peer 人工路径与 Windows peer 认证、崩溃点矩阵、umask/ACL、双进程接管、迁移隔离、同物理根跨 WorkspaceKey 授权独立用例 |
| S6-3 执行适配 | Native 方案 A 单次文件增量（X02）、Enhanced 双 Provider 与方言（INV-LOCAL-004）、文件效果 X03–X08、bash/pwsh/Job（X09）、Agent PTY（X10/11）、PTC（X12/13）、withOperation 与 CD-A09 时序 | S6-1、S6-2 的准入/事务接口 | VOR-01/03/05/06/07/23；Linux 与 Windows 原生安全适配、真实拒绝无 marker/grant、旧权限不另用、结果未知不重放、原生错误保留 |
| S6-4 生命周期与装配 | 组合健康、状态机、冷启 claim、按入口拒绝、LC-1–LC-4 退役、显式冷恢复、能力解析与六关 | S6-3 的拒绝入口 | VOR-02/20/22/24；invalid-composition 真实拒绝、显式恢复、卸载/重装无残留授权 |
| S6-5 业务与远端 | Files/Search/Preview、Context/Skills/LSP、Worktree、Auto Review、OPS、SSH 个人模式与 Windows 发起端 | S6-4 的装配与能力 | VOR-16/17；64 RETAIN INV 与 15 分域 AC 的正负、配置、开关、清理、等价性用例 |
| S6-6 制品与认证 | 双完整制品、packed 安全、能力注册表生成与六关、认证矩阵执行、证据归档、CI `gate` 归并 | S6-1–S6-5 | VOR-08/09/10/13/19/25；Desktop 与 TUI 真实交互和清理、同提交 CI gate、双制品一致、零临时豁免、TUI 制品与源码映射分别记录 |

阶段顺序不可跳：S6-1/2 的端口与事务语义是 S6-3 的前提；S6-4 的拒绝入口是任何“保护生效”声明的前提；S6-6 的认证只消费既有证据，不补造证据。

### S6-0 交接与退出检查

S6-0 已建立以下设施，阶段结果与限制见[验收报告](../../reports/2026-12-14-stage-6-foundation-acceptance.md)。证据与路径按[验收模型](./2026-12-14-stage-5f-acceptance-model.md#4-证据合同)执行。

1. 建立独立运行登记、证据包校验与结果汇总。以夹具验证重试留痕、错身份、缺证、拒绝路径和静态证据隔离。夹具不得计入认证。
2. 首次移包前接入历史树与目标入口映射，CI 获取可验证的签认树。用迁移、拆分和缺失入口夹具证明检查有效，保留 287 用例及 228 项义务。
3. 按验收范围展开[19 个抽样目标](./2026-12-14-stage-5f-host-platform-matrix.md)和其他必需组合。将 `support-matrix` 解析为该基线对应的精确版本清单，按能力子集、用例与目标的适用交集列出模式、平台、Host、制品和实际后端变体。单列无 CT 的必需用例。校验无漏项、无重复、无跨轴外推，保留未运行项与排除依据。
4. 将 `acceptance:check`、`acceptance:test`、路径与矩阵检查及证据校验接入 CI 并由同提交 `gate` 汇总。验证错误与缺失必需任务都会阻断。按阶段检查到期结果，后续未到期项保留 NOT_RUN，发布前检查全部必需项。

### S6-1 实施与退出检查

S6-1 在维护者授权下完成，范围与证据见[领域与应用阶段报告](../../reports/2026-12-15-stage-6-domain-application-acceptance.md)。

1. S6-1-PRE 完成四项工程衔接：覆盖率 `core-auth` 分组随 Domain/Application 迁移且阈值/分母不降；独立运行证据按精确认证目标与轴组合关联并保留失败历史；建立 S6-x 阶段计划、到期与退出检查；删除私有包无效 `main`/`types` 并保持冻结根 exports。
2. S6-1A–D 实现纯 Domain（身份、路径几何、根/成员/授权、分类、三态访问、工具上限、范围投影、能力规则）与纯 Application（端口、配置约束、根命令/计划/绑定确认、Authority Facade 用例、视图），不触 I/O、DSH、Cordis、SQLite 或 Host UI。
3. S6-1E 交付 `tests/contracts/domain.spec.ts`、`tests/contracts/application.spec.ts`、内存端口测试支撑、入口迁移 additions 与阶段退出检查；本地合同、构建、类型、lint、验收门禁与专项覆盖率通过。
4. S6-1 主体提交 `3cfc003e9575ea4bfa4db4df68f1feea906d5233` 与最终整改候选 `297a9d99da0cc2caa03e295a3e721a48c7216aa2` 经维护者验收（PASS WITH LIMITATIONS），结果见[最终整改及阶段关闭报告](../../reports/2026-12-15-stage-6-remediation.md)。关闭提交 `30325321104978135583b4d66024e04bf389832b` 将 `stage-6.json` 的 `current` 更新为 `S6-2`、`accepted` 固化为 S6-0/S6-1，并把 4 条 S6-1 additions 的 `migrationCommit` 固定为 `297a9d99`；此为 S6-2 的进入基线。

### S6-2 进入与前置检查（S6-2-PRE）

S6-2 已完成以下前置检查。入口基线固定为 S6-1 正式关闭提交 `develop@30325321104978135583b4d66024e04bf389832b`；范围仍限定为冻结目标的 Authority 与存储，不扩大 S6-1 语义、不改写冻结目标或 ADR 正文。进入实现与运行取证前的要求如下：

1. **`testedCommit` 实际身份校验**：S6-1 证据校验只要求 `testedCommit` 为 40 位小写 SHA 并与证据包/事件内身份一致；S6-2-PRE 须扩展为实际 Git 身份校验（提交存在、无歧义且与实际受测树或制品身份一致），并补充伪造、缺失、错树与跨提交拼接拒绝用例；`specCommit` 的验收规格绑定规则保持不变。
2. **共享逻辑断言与真实 Authority 验收责任分离**：S6-2 的 `shared-logic` 到期断言只证明纯 Domain/Application 与端口逻辑，不能替代或升级为 Authority 运行验收；真实 Authority 验收必须由实际 SQLite schema/事务/回执/消费、单写 Lease、双向认证 IPC、代际 fencing、旧 JSON 迁移状态机和物理锚的真实运行证据承担。阶段退出与证据登记须区分两类责任，禁止以共享逻辑测试或内存端口结果冒充 Authority 验收。
3. **保留全部未完成运行义务**：287 条验收用例、228 项义务、19 个认证目标、25 项 VOR、X01–X13 与 S6-2–S6-6 pending 迁移义务保持原登记；`acceptance:evidence` 与 `acceptance:matrix` 继续为 `NOT_RUN`、`certification: false`，不得生成 `SUPPORTED`、平台认证或跨轴外推。S6-2-PRE 只补证据身份与责任边界，不升级任何未运行项。
4. **范围与契约**：承接已验收的 Application 端口与 Domain 判定；实现 Authority 与存储时按本计划阶段表退出条件补齐精确用例、真实平台与迁移证据，跨阶段义务保持显式 pending。

### S6-3 执行适配实施、阶段边界与候选验证

S6-3 已完成整改并通过验收，入口基线为 S6-2 正式关闭提交 `develop@21ee18ee93c36c6242cbfd3dafb4b80c9534ab76`。本阶段交付 `packages/execution` 的 Native 方案 A（X02）、Enhanced 双 Provider 与内核方言、文件效果 X03-X08、进程/Agent PTY/PTC 围栏 X09-X13 及 `withOperation`/CD-A09 时序；详细工作包、风险与逐项验证见 [S6-3 实施计划](../completed/2026-12-19-stage-6-execution-adapter-plan.md)与[候选验收报告](../../reports/2026-12-19-stage-6-execution-adapter-acceptance.md)。

**S6-3-PRE 核对结果。** 15 份冻结目标（13 份架构 + 2 份合同）与 ADR-0057–0083 修订链保持冻结；ADR-0078/0080 保留 superseded 历史，有效链以 ADR-0077/0079/0081/0082/0083 等 accepted 决定为准。Stage 5F 登记保持 287 用例、228 义务、19 认证目标、25 VOR 与 X01–X13；DSH 重构对照 `0.2.2-rc.5` 与开发 pin `0.2.3-alpha.4` 未变。`stage-6.json` 的 S6-3 登记 7 对必需入口/测试、28 条 shared-logic 到期断言、4 项运行义务（31 条运行测试）、8 条平台原生观察与 `execution-runtime`/`platform-fs`/`real-process` 证据要求；`entry-migration.json` 将 118 条到期 S6-3 pending 映射迁移至 `packages/execution` 入口与测试路径，新增 4 条无历史来源入口（`native.ts`、`enhanced.ts`、`runtime.ts`、`windows-runner.ts`），保留 1,218 条历史映射、14 条 additions 与全部用例关联。路线图 `RM-0021` 同步 S6-2 关闭与 S6-3 关闭状态。

**S6-3 与 S6-4 责任边界。** S6-3 拥有每入口执行适配、操作帧、文件效果、进程/Agent PTY/PTC 围栏及适配器自身的失败闭合；S6-4 拥有真实 DSH Host/Session/dispatch 接线、provider 行门禁、组合健康与 Ready 状态、显式冷恢复与生产装配。S6-3 不声明保护生效、不替换 `src/` 生产入口；S6-4 已获授权并完成。

**原候选验证（修订版见[复核记录](../../reviews/2026-12-19-stage-6-execution-adapter-review.md)）。** `pnpm acceptance:stage-exit --stage S6-3` 本地通过：shared-logic 28/28；运行义务 4/4、26/26 条测试通过；118/118 到期映射与 4/4 新增入口；下游 330 条 pending 映射保持 `NOT_RUN`（S6-4 114、S6-5 175、S6-6 41）。`acceptance:check`、`acceptance:test`（91/91）、`acceptance:evidence`、`acceptance:matrix`、`acceptance:migration`、`typecheck`、`lint`、`workspace:check`、`workspace:build`、`imports:check`、`compat:check`、`resources:check`、`coverage:check`、`test:coverage`（4/4 组，阈值未变）与 `docs:check` 通过。VOR-01/03/05/06/07/23 的本阶段责任按共享逻辑、真实本地文件与进程执行、PTY/PTC 夹具与平台条件观察分别记录；Darwin Seatbelt 正负路径本机通过，Linux bwrap 与 Windows ACL runner 平台测试在本机按平台跳过而在候选提交 `b167b9e9` 的 [同提交 CI run 50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153)（attempt 2，41/41 作业与 `gate` 成功）对应平台车道实际通过。正式运行证据仍为 NOT_RUN（0/287）、`certification: false`。

**S6-4 实施与关闭。** S6-4 在授权基线 `feat/refactor-lifecycle-composition@53202fff7084a678eef3d1bdb3ab0b324e84d6f6` 上实现组合健康、运行绑定、能力六关、激活协调、真实 Host 装配、逐入口拒绝与 LC-1 至 LC-4 退役/恢复，并完成 114 条映射、6 条 additions、14 条 shared-logic 断言、4 项 host-runtime 运行义务与三平台 CI 阶段退出接线。结果与限制见[实施与验证报告](../../reports/2026-12-19-stage-6-lifecycle-composition-implementation.md)与[S6-4 实施计划](../completed/2026-12-19-stage-6-lifecycle-plan.md)。整改提交 `9b781872` 已以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../../reports/2026-12-20-stage-6-lifecycle-closure.md)。

**S6-5 实施与关闭。** [业务与远端实施计划](../completed/2026-12-20-stage-6-features-remote-plan.md)已完成。候选 `6e9312d9` 以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../../reports/2026-12-21-stage-6-features-remote-closure.md)。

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

测试设施产出独立证据包，按验收模型复核并关联实际运行记录。

### 发布前验收路径

1. 候选提交冻结 → 2. 同提交 CI `gate`（`releases`/`verify`/`node26` 全绿）→ 3. 双制品 packed 与认证矩阵（精确版本、平台、后端、TUI 制品分别记录）→ 4. 能力注册表六关 → 5. 验收登记覆盖检查与缺口清零（零临时豁免、零未运行必需项）→ 6. 维护者发布授权。任何一包失败阻断整批声明；任一未证组合保持 UNVERIFIED，不进入支持声明。

## 验收与验证

- 阶段退出核对设计登记、到期组合与独立运行记录，按本阶段范围逐条判定。设计登记始终保持 `pending`。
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

S6-0 至 S6-6 已关闭。[产品补证与关闭复审](../../reports/2026-12-25-stage-6-product-recheck.md)记录独立运行证据缺口及复核条件。整体签认保持 pending，冻结目标继续有效。
