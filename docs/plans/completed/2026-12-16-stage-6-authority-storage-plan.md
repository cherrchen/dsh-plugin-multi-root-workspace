---
schema: 1
id: plan-2026-12-16-stage-6-authority-storage-plan
type: plan
status: completed
lang: zh
date: 2026-12-16
acceptance: accepted
closure_report: report-2026-12-19-stage-6-authority-closure
---

# S6-2 Authority 与存储实施计划

## 目标与范围

把冻结目标 [storage-v1](../../target/architecture/storage-v1.md)、[core-v1](../../target/architecture/core-v1.md)、[ports-v1](../../target/architecture/ports-v1.md) 与 ADR-0057–0083 有效修订链中的 Authority 与存储条款实现为私有包生产代码，并完成 S6-2 到期验收与证据治理。入口基线为 `develop@30325321104978135583b4d66024e04bf389832b`，S6-1 已关闭；冻结目标基线 `b8b6cc95108d5e6431540e040065c4886e457d2d` 不变。

本阶段交付 `packages/authority`、`packages/adapters`（SQLite/Platform/IPC）、`packages/distribution` 的 Authority 组合入口，以及 `packages/application` 的 S6-2 端口扩展；不在本阶段实现具体 DSH 执行入口、文件效果适配、组合健康装配、业务 Host 或发布制品。现有 `src/` 生产入口保持原样，不以新 Authority 替换生产运行入口。

## 基线与非目标

- 阶段输入：S6-2 Entry Baseline `30325321104978135583b4d66024e04bf389832b`；文档交接 HEAD `93639235666825b91b263a48ad4c708016987d8a`；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d`。
- S6-2-PRE 先于实现完成：`testedCommit` 实际 Git 身份校验、shared-logic 与真实 Authority 验收责任分离、显式 S6-2 阶段退出检查与负向测试、本阶段到期义务与入口/测试/证据矩阵固定。
- 非目标：不合并 main；不开展 0.3.0 适配；不提前启用新 Authority；不实现 S6-3 具体执行适配（X02–X13 执行路径）、S6-4 生产装配、S6-5 业务与远端、S6-6 双制品与认证；不修改冻结目标与历史 ADR 正文。
- 保留 287 条验收用例、228 项义务、19 个认证目标、25 项 VOR 与 X01–X13；`acceptance:evidence` 与 `acceptance:matrix` 保持 `NOT_RUN`、`certification: false`。

## 任务与依赖

### 执行组织与写作用域

Lead 负责公共端口、数据模型、事务与协议合同、工作包依赖、审查与最终裁决；实现与专项测试由 Subagent 按不相交写作用域并行完成；独立 Reviewer 复核存储一致性、Authority、IPC、迁移、平台适配与证据治理。

| 工作包 | 实现入口 | 测试入口 | 写作用域 |
| --- | --- | --- | --- |
| S6-2-PRE 证据治理 | `scripts/lib/acceptance-evidence.mjs`、`scripts/lib/acceptance-migration.mjs`、`scripts/check-stage-exit.mjs` | `tests/acceptance-evidence.test.mjs`、`tests/entry-migration.test.mjs`、`tests/check-acceptance.test.mjs`、`tests/engineering/` | 验收脚本、`scripts/acceptance/stage-6.json`、`entry-migration.json`、根 README 无关文档 |
| S6-2-PRE 合同与计划 | `packages/application/src/ports.ts`、本计划 | `tests/contracts/application.spec.ts` | Lead |
| S6-2A SQLite Storage | `packages/adapters/src/sqlite.ts` 及 `packages/adapters/src/sqlite/` | `tests/integration/sqlite-storage.spec.ts`、`tests/integration/sqlite-recovery.spec.ts` | `packages/adapters/src/sqlite*` |
| S6-2B Authority Core | `packages/authority/src/owner.ts`、`packages/authority/src/follower.ts` 及内部模块 | `tests/contracts/authority.spec.ts`、`tests/integration/authority-owner.spec.ts`、`tests/e2e/authority-process.e2e.ts` | `packages/authority/src/` |
| S6-2C IPC & Follower | `packages/adapters/src/ipc.ts`、`packages/authority/src/follower.ts` | `tests/integration/ipc-protocol.spec.ts`、`tests/e2e/authority-process.e2e.ts` | `packages/adapters/src/ipc*`、`packages/authority/src/follower.ts` |
| S6-2D Migration & Profile | `packages/authority/src/migration.ts`、`packages/adapters/src/sqlite/identity.ts`、`packages/adapters/src/sqlite/legacy-json.ts` | `tests/integration/migration.spec.ts`、`tests/integration/profile-identity.spec.ts` | 迁移/身份文件 |
| S6-2E Platform & Physical Identity | `packages/adapters/src/platform.ts` 及 `platform/` 内部模块 | `tests/integration/platform-lease.spec.ts`、`tests/integration/platform-creation.spec.ts`、`tests/integration/physical-identity.spec.ts`、`tests/e2e/authority-process.e2e.ts` | `packages/adapters/src/platform*` |
| S6-2F Integration & Acceptance | `packages/distribution/src/bootstrap.ts`、验收映射、阶段报告 | `tests/contracts/authority.spec.ts`、`tests/e2e/authority-process.e2e.ts`、`tests/integration/authority-facade.spec.ts` | `packages/distribution/src/`、`docs/reports/2026-12-16-*`、验收数据 |
| 独立复核 | 不写生产代码 | 复核记录写入阶段报告 | 只读 + 报告建议 |

写作用域按包组分配；`packages/application`、`vitest.config.ts`、`workspace-boundaries.json`、`scripts/check-workspace.mjs`、`package.json` 由 Lead 统一修改，避免并行冲突。所有平台实现遵循 node-only adapters 的既有约束；不得各自建立第二授权模型或第二事务事实源。

### 有限工程对齐（ALIGN）

1. **adapters 外部依赖声明**：POSIX Store 写 Lease 必须使用内核 `flock`。私有 `adapters` 包需要引用仓库既有固定版本 `@deepseek-ai/node-addon-system@0.1.2`（根包已有 optional peer 与开发 pin，`src/registry-lease.ts` 已在使用），仅用于 `packages/adapters/src/platform/`。这是依赖声明对齐，不引入新外部依赖、不改变公共 exports 或发布面：`workspace-boundaries.json` 为 adapters 增加 `externalDependencies` 字段，`check-workspace` 校验其精确等于根 pin，`pnpm-lock.yaml` 同步 importer。Koffi 仍遵循“宿主提供、不进入包依赖”的既有规则，由 adapters 内部按宿主路径惰性加载。
2. **distribution 环境分类**：S6-0 将空边界 `distribution` 标为 `universal`；S6-2 的 `bootstrap`/`launcher` 组合根实际引入 node-only 的 adapters/authority，故 `workspace-boundaries.json` 将其环境修正为 `node`（`check-workspace`/测试同步）。`client` 仍为空边界；S6-4/6 实现浏览器入口时按“按环境分图”重新拆分，不在本阶段提前实现。
3. **本机测试环境限制**：原候选实施会话的进程受 Seatbelt 限制（`sandbox_check(self)≠0`），子进程继承受限状态，嵌套 `sandbox-exec` 被拒绝。因此严格 peer 认证的正向同用户非受限进程路径在原会话标记 `NOT_RUN`，负向的受限进程拒绝路径可真实执行；跨进程功能测试使用显式 `allowRestricted: true` 的非严格模式并单独标注，不构成平台支持或严格认证声明。接续阶段由专用 CI 在对应平台执行严格正例。

### S6-2-PRE

1. **`testedCommit` 实际身份**：运行登记必须绑定真实 Git 提交对象（存在、全 40 位小写、无歧义、类型为 commit）及该提交的实际树身份；源码运行以 `runtime.testedTree` 等于 `git rev-parse <testedCommit>^{tree}` 校验，制品运行另须 `runtime.artifactSourceCommit` / `runtime.artifactSourceTree` 与受测提交一致；证据包与事件携带同一 runtime 身份，跨提交拼接、伪造、缺失与错树均拒绝。`specCommit` 对当前验收规格的绑定规则保持不变，失败与重试历史继续保留。
2. **责任分离**：阶段 `dueAssertions` 仍只允许 `shared-logic`；S6-2 另设 `runtimeObligations`，把真实 SQLite schema/事务/回执/消费、单写 Lease、双向认证 IPC、代际 fencing、旧 JSON 迁移状态机与物理锚列为独立运行义务，并由显式阶段退出检查实际执行其测试。运行证据登记新增 `verificationClass`，共享逻辑结果单列且不计入 `acceptedCases` / 认证覆盖；`shared-logic` 不得升级为 Authority、IPC 或平台证据。
3. **门禁分离**：默认 `acceptance:migration` 保持日常回归，检查最近已验收阶段；候选阶段退出必须调用 `acceptance:stage-exit --stage S6-2`，不接受以默认门禁代替当前阶段退出检查。负向测试覆盖缺失阶段参数、S6-2 未到期映射、缺失入口、失败运行义务、以共享逻辑测试充当运行义务、以最近已接受阶段冒充当前阶段等。
4. **到期义务固定**：`stage-6.json` 的 S6-2 声明 `requiredEntries`、`dueAssertions`、`runtimeObligations` 与证据要求；`entry-migration.json` 将 S6-2 真正迁移的来源映射到目标包入口与测试。原 `defaultDueStageForSource` 中与本阶段职责不符的来源按实际阶段修正：`src/registry-operation.ts` 与 `src/profile-isolation.ts` 归 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts` 归 S6-5；其余 S6-2 pending 映射在 S6-2 解决。修正须保留全部历史来源与用例关联，不减少验收分母。

### S6-2A SQLite Storage

实现 `identity.sqlite` 与每 Store 独立 `registry.sqlite`，采用 `node:sqlite` 单连接、WAL、`synchronous=FULL`、`foreign_keys=ON`、`trusted_schema=OFF`、`temp_store=MEMORY`，禁用扩展。冻结 DDL（`binding`、`meta`、`host_run`、`workspace`、`root`、`member`、`access_grant`、`remote_grant`、`commits`、`consumption`、`receipt`、`migration`、`export_decision`）按 `storage-v1.md` 原样实现；严格编解码拒绝多余字段、未知 provider、非法 digest 长度与无效枚举。`application_id`、`user_version`、DDL 指纹与兼容向量在打开时核对，且核对发生在启用 WAL 等持久化 pragma 之前，未知更高版本或外来库不切换日志模式、不产生 -wal/-shm；未知更高版本不开写。写入经 `BEGIN IMMEDIATE`，条件 CAS `meta.rev`、唯一约束、外键与跨表不变量（每成员恰一授权、无孤儿、alias 唯一、回执匹配）在提交前复核；提交成功后写入 `commits` / `consumption` / `receipt`，回执只存脱敏结果与摘要。恢复路径执行 `quick_check`、`foreign_key_check` 与 rev/回执对账；Owner 接管在开始服务或提交前调用 `verifyHighWater` 核对 `identity.sqlite` 高水位与提交/回执链，超前、同 revision 摘要冲突、有提交但缺高水位或未连续验证的追赶均隔离并拒绝启动；损坏、同步能力未知或对账失败即 `quarantine` 并保留 DB/WAL/SHM 整组（保留采用关闭前后快照恢复，非原子写失败风险见“阶段限制”）。直接消费 S6-1 `RootAggregate` 与领域判定，不建立第二套授权模型。`identity.sqlite` 存 Profile 绑定与高水位，损坏/缺失不得以空库冒用旧 StoreId。

### S6-2B Authority Core

实现 Owner：争用 Store 内核 Lease、恢复并推进 gen/rev、单写者打开 SQLite、Store 顺序器与 Workspace FIFO、多键有序预订、计划生成与摘要、绑定确认凭证、一次性消费、commit/receipt、重放与请求冲突、旧代 `authority-changed`、结果未知查回执。刷新只重算分类与发布、不写库；变更在 Owner 事务内重读最新成员与拒绝边界、重分类、复核确认与限制后提交。实现 Root/Membership/Grant/RemoteGrant 的实际读写与三态授权语义；保留 `WorkspaceKey` 原始拼写与同物理根跨 Workspace 的独立 grant/incarnation。实现 host_run 登记、退役、风险域与 barrier/blocked/resume 的 Authority 侧顺序，以及 `admit` 准入判定、代际与配额校验；随交付提供执行层所需端口，不实现执行入口。风险域已支持部分缩域与退役，逐项核对撤销封印、隔离剩余域并保留版本高水位。ordered-only 域无本地受限路由，退役不要求本地路由封印，仅受调用/barrier 顺序约束。实现接管后的恢复：以接管时仍在库的 grant incarnation 标识待恢复范围（含 `inherit`），restore 计划保存规范选择清单并绑定新 gen/最新 rev，确认消费后才允许重新准入；不复活已撤销授权，不转移旧 PTY 归属。严格遵循 ADR-0081 admission-based revocation：不恢复逐步骤准入、单槽执行锁或等待已准入 I/O。

### S6-2C IPC & Follower

实现 `mrw-authority/2`：4 字节大端长度、严格 UTF-8 规范 JSON（拒绝重复键/未知字段/非规范整数/重复 ID）、32 字节方向 MAC、逐帧 seq 与长度校验、每方向 seq 递增与缺口断开；端点由 Store locator 派生；请求/响应按封闭操作表与严格结构校验，绑定 Profile、Store、gen、Session 与真实连接；错误分别映射 `peer-rejected`/`profile-mismatch`/`store-mismatch`/`authority-changed`/`session-stale`/`capability-unsupported-on-host`。POSIX 内核 peer 认证：Darwin audit token + `sandbox_check_by_audit_token` 实际运行；Linux `SO_PEERCRED`+`SO_PEERPIDFD`、NoNewPrivs 与受限状态路径已实现，按运行环境分别取证；双方 32 字节 nonce、方向标记与规范 transcript 的 HMAC-SHA256 双向认证，密钥来自受保护安装域、HKDF 域分离，不经环境变量/命令行/UI。Windows named pipe 在握手前验证双方进程与令牌。Follower 经认证 IPC 使用同一 `AuthorityFacade`，不打开/写入数据库；处理重连、旧代请求、迟到响应、断连、取消、订阅与连接退役；内存 Transport 只作共享合同测试。

### S6-2D Migration & Profile

实现旧 JSON 只读存证与严格解码、`migration` 状态机（`pending`/`imported`/`sealed`/`conflict`）与源摘要/游标/证据摘要；导入前核对旧域锁与介质、原写者停止及受控安装；零值或多值授权字段、重复/损坏旧项按索引与源摘要隔离，保留原件，不得部分导入后宣告成功；相同 op+摘要续跑，不同来源 `legacy-conflict`；旧 canonical-key 一次性导入到原拼写 key 并保留空墓碑；导入本地与远端登记、复核计数、消费确认后 `sealed`；撤销项与旧 revision 不复活。实现 Identity Index 的 Profile Copy/Rename/Rebind 与身份连续性判定：rebind 推进 `bindingEpoch`、废旧连接、保留旧 epoch 拒绝；复制/分叉不复制不符合条件的授权、旧运行凭证或秘密；`kernel-selection` 之外不自动迁移损坏记录。提供四维回滚兼容判定所需的存储与协议基础（schema/user_version/兼容向量、授权语义版本、协议版本、激活契约字段），完整四维回退旅程留待 S6-6。

### S6-2E Platform & Physical Identity

POSIX 以受信目录 fd 和专用子进程固定 `umask 077`，逐段创建和复核私有布局，Lease 由内核 `flock` 持有。Windows 采用受保护 DACL、独占句柄和 NTFS 介质检查。开库前后核验驱动和实际文件组。物理锚按 APFS、ext4、NTFS 各自能力判断。缺失、重定向和无法证明均不授予新权限。能力和证据限制见[架构说明](../../architecture/authority-storage.md)。

### S6-2F Integration & Acceptance

在 `distribution/bootstrap` 把 Application `AuthorityFacade` 接入真实 SQLite、Platform、IPC 与 Owner/Follower：Owner 自用与 Follower 共用同一业务入口；本地 Owner 与 Follower 语义一致；同 Store 唯一 Authority、跨 WorkspaceKey 授权独立、确认/消费/回执一致、代际/fencing/接管/失权恢复、真实 SQLite/IPC/Lease/物理身份与迁移隔离均以真实测试验证；VOR-04/11/12/14/15/18/21 中属本阶段的责任明确，依赖 S6-3/S6-4 的执行与生命周期义务保持未到期。

### 任务到期矩阵

| 用例/义务 | 用例或范围 | S6-2 责任 | 到期证据与阶段 |
| --- | --- | --- | --- |
| VOR-04 / ACC-CORE-002 | 同物理根跨 WorkspaceKey 授权独立 | 存储与 Owner 事务、独立 grant/incarnation、降权/撤权/换链互不影响 | 真实 SQLite + Owner/Follower 集成；S6-2 运行义务 |
| VOR-11 / ACC-CORE-070–073 | 完整事务故障时序 | BEGIN 前/中、消费未提交、WAL 已提交/通知丢失/损坏 quarantine、持锁不抢 | 真实 SQLite/WAL 崩溃点与进程测试；S6-2 运行义务 |
| VOR-12 / ACC-CORE-014/019/020 | 创建期保护 | 私有介质、危险旧文件拒绝、Lease 与实际驱动 sidecar | 三平台专用作业，按驱动与卷限定 |
| VOR-14 / ACC-CORE-005/063/064/066 | 迁移与兼容回滚 | 旧 JSON 只读导入状态机、旧 Writer 隔离、四维兼容存储与协议基础、高水位隔离 | 真实旧 JSON 迁移测试；完整旧 Host 旅程留待 S6-6 |
| VOR-15 / ACC-CORE-007/025/033 | 跨 Profile/Store 拒绝、恢复写权限 | Owner 会话/连接绑定、跨 Store/旧代拒绝、restore 计划与消费 | 真实双进程 IPC + SQLite；S6-2 运行义务 |
| VOR-18 / ACC-CORE-050–055 | 物理身份与重验 | 物理锚 pin/compare/重挂载/替换/缺失/不可证明分类与目录授权锚重验 | APFS、ext4 重挂、NTFS reparse 等实测，未覆盖的卷能力保持 NOT_RUN |
| VOR-21 / ACC-PLAT-007–009 | strict peer 与平台认证 | 内核 peer 认证、双向 transcript、受限拒绝 | 三平台专用进程样本，完整认证保持 NOT_RUN |
| ACC-CORE-001/004/006/010–026/030–032/061/065/080/081 | Authority、存储、确认、队列、风险域、诊断 | 除后续执行/装配/业务部分外的 Authority 与存储实现 | 共享逻辑断言 + Authority 运行义务；依赖 S6-3/S6-4 部分保持 NOT_RUN |
| ACC-CORE-018/021/022/023/024 | 预算、单写者、唯一 Authority、协议、认证 | 实现与测试 | 真实 IPC/进程 + 共享逻辑 |
| ACC-EXEC-*、ACC-LIFE-*、ACC-HOST-*、ACC-WORKTREE-* | 执行、生命周期、Host、业务 | 仅迁移来源 `src/registry.ts` 等至 Authority 目标；用例本身执行/装配/业务责任留待 S6-3–S6-5 | 映射在本阶段解决，用例运行证据保持 NOT_RUN |
| ACC-REMOTE-* / ACC-PLAT-017/018 | 远端业务与能力 | 不属本阶段；映射归 S6-5 | 保持 pending S6-5 |
| ACC-ART-004/005/006 | 制品与认证 | 只提供存储/协议兼容基础；完整制品、CI gate 与认证归 S6-6 | 保持 NOT_RUN / pending S6-6 |
| ACC-CORE-005/064 旧 Writer | 旧版再入与旧 Writer | 提供迁移 sealed/pending 隔离与旧介质拒绝；真实旧版 Host 安装清单留待 S6-6 | 阶段限制如实登记 |

`src/registry-operation.ts` 与 `src/profile-isolation.ts` 的 pending 映射修正为 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts` 修正为 S6-5；其余 S6-2 pending 映射映射到 S6-2 目标入口与测试。全部历史映射、用例与义务保留。

## 验收与验证

候选阶段退出必须显式运行 `acceptance:stage-exit --stage S6-2`：到期映射全部解决、必需入口/测试存在、`dueAssertions`（shared-logic）与 `runtimeObligations`（真实 SQLite/进程/IPC/平台）实际执行通过、未到期映射保持 pending；日常回归另跑 `acceptance:check`、`test`、`evidence`、`matrix`。

候选提交前须通过 `workspace:check`、`workspace:build`、`imports:check`、`typecheck`、`lint`、`coverage:check`、`resources:check`、专项与专项覆盖率（私有包不低于既有组阈值）、`docs:check`、`git diff --check`；报告区分通过/受限/失败/未运行与后续到期义务，本地无同提交 CI gate 记 NOT_RUN。

### 执行记录（候选，2026-12-16）

- 候选实现位于分支 `feat/refactor-authority-storage`，工作树 HEAD 为文档交接提交 `93639235666825b91b263a48ad4c708016987d8a`（入口提交 `30325321104978135583b4d66024e04bf389832b` 之后仅文档交接）；候选提交包含本计划、阶段报告与复核记录，为本地提交，未推送、未发布。
- 工作包 A–F 与 PRE 全部落地；显式 `acceptance:stage-exit --stage S6-2` PASS（shared 18/18；runtime 12/12、147 测试；96/96 映射、6/6 新增；下游 448 pending NOT_RUN）；日常回归保持 S6-1；14 个测试文件 199 passed、1 skipped（严格 peer 正例 NOT_RUN）；构建/类型、workspace/imports、lint、验收登记（90 条）、资源/兼容与文档门禁通过；专项覆盖率 lines 79.22/statements 71.52/functions 86.12/branches 62.92%（全量合并因环境挂起 NOT_RUN，见报告）。
- 独立复核整改：高水位校验接入 Owner 接管、SQLite 兼容性核对先于 WAL/持久 pragma（含真实 SQLite 回归）；冻结 `PhysicalIdentity.compare(fd, Hash)` 恢复并添加 `compareAnchor`；e2e 旧 Follower fencing 严格断言；start/connect 与 dispose 竞态修复、`committedPlans` 上限 4096。其余缺口（部分缩域/部分退役、dirfd 逐段遍历、非 Darwin 物理身份、模块级迁移/Profile 确认接线、quarantine 快照恢复等）如实登记为阶段限制；复核见[独立复核](../../reviews/2026-12-16-stage-6-authority-storage-review.md)。

## 风险与回滚

- **2026-12-18 接续。** 上述执行记录描述原候选。交接点为 `034c64b3`，专用运行 49782503939 三平台通过。后续运行 50245273138 验证了 `7aa636a8` 的 Windows 受限令牌、junction、大小写和 USN 变化，以及 Linux 独立命名空间重挂与重复 UUID 拒绝。支持范围见[架构说明](../../architecture/authority-storage.md)。
- **本轮复核。** 独立 Lease、SQLite 与 Index 共用保护创建，按平台检查实际驱动的 sidecar。已验证部分退役后的剩余域隔离、重启与旧版本拒绝。Profile 预留、接收库确认消费、回执和 Index 发布分步恢复。Fork 提交前中断需在原预留下重新确认。Windows 受监督子进程在恢复执行前加入 Job，取消由监督进程负责清理。反迁移单独确认，写出旧格式的外部动作不能由 Store 回执代证。
- **退出。** 复核共享核心授权分组随迁、完整四组覆盖率、显式阶段退出、原生附件与同提交 CI。维持原门槛、基线和后续阶段映射。独立断言观察与正式认证分开登记。
- **完整 CI 失败收尾。** 运行 `50295072227`（`f1a0f902`）在 Linux 覆盖率车道因未挂载 ext4 使 Authority 用例跳过，Core Auth 语句覆盖降至 87.61%；Windows 各版本车道因进程默认组所有者生成 sidecar 被私有性检查拒绝，以及冷启动 Git 夹具超过 10 秒钩子预算而失败。现行覆盖率车道挂载临时 ext4，测试前保留默认所有者拒绝，再核验当前用户所有的新 sidecar；夹具预算调整为 30 秒。阈值、断言与路径/身份/Peer 拒绝规则不变。
- **最终候选。** 最终整改候选 `2276a1c6670396890003f09a47713aada4597e77` 的专用运行 `50321403758` 三平台通过（Linux 126/10、macOS 133/3、Windows 20/0）；完整 CI `50321420647` 的 41 个作业与 `gate` 全部成功。显式阶段退出 156 项运行测试全通过；Linux 覆盖率车道 Global 80.88/76.52/79.54/71.72、Core Auth 92.65/88.45/95.56/83.43，四组真实 hit counts 合并，原阈值与 Accepted Budget 未变。证据见[最终整改验收补充报告](../../reports/2026-12-18-stage-6-authority-final-remediation.md)。该候选之后的排序修复与验收见收尾。

- **回滚。** 不切换生产入口，不以数据库旧副本回退。限当前 feature 分支，待维护者审查，不关闭 S6-2、不启动 S6-3、不发布。

## 文档影响

新增本计划、[阶段报告](../../reports/2026-12-16-stage-6-authority-storage-acceptance.md)、[最终整改验收补充报告](../../reports/2026-12-18-stage-6-authority-final-remediation.md)、[Authority 与存储架构](../../architecture/authority-storage.md)与[独立复核](../../reviews/2026-12-16-stage-6-authority-storage-review.md)；更新相关参考与索引；冻结目标与历史 ADR 正文保持只读。

## 收尾

S6-2 经追加排序修复和同提交复核后以 PASS WITH LIMITATIONS 关闭，见[关闭报告](../../reports/2026-12-19-stage-6-authority-closure.md)。S6-3 未启动。
