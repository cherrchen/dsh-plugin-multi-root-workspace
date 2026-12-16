---
schema: 1
id: plan-2026-12-16-stage-6-authority-storage-plan
type: plan
status: planned
lang: zh
date: 2026-12-16
acceptance: pending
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
3. **本机测试环境限制**：本次实施会话的进程受 Seatbelt 限制（`sandbox_check(self)≠0`），子进程继承受限状态，嵌套 `sandbox-exec` 被拒绝。因此严格 peer 认证的正向同用户非受限进程路径在本会话只能标记 `NOT_RUN`，负向的受限进程拒绝路径可真实执行；跨进程功能测试使用显式 `allowRestricted: true` 的非严格模式并单独标注，不构成平台支持或严格认证声明。真实严格正路径在未受限的 CI/终端环境中执行。

### S6-2-PRE

1. **`testedCommit` 实际身份**：运行登记必须绑定真实 Git 提交对象（存在、全 40 位小写、无歧义、类型为 commit）及该提交的实际树身份；源码运行以 `runtime.testedTree` 等于 `git rev-parse <testedCommit>^{tree}` 校验，制品运行另须 `runtime.artifactSourceCommit` / `runtime.artifactSourceTree` 与受测提交一致；证据包与事件携带同一 runtime 身份，跨提交拼接、伪造、缺失与错树均拒绝。`specCommit` 对当前验收规格的绑定规则保持不变，失败与重试历史继续保留。
2. **责任分离**：阶段 `dueAssertions` 仍只允许 `shared-logic`；S6-2 另设 `runtimeObligations`，把真实 SQLite schema/事务/回执/消费、单写 Lease、双向认证 IPC、代际 fencing、旧 JSON 迁移状态机与物理锚列为独立运行义务，并由显式阶段退出检查实际执行其测试。运行证据登记新增 `verificationClass`，共享逻辑结果单列且不计入 `acceptedCases` / 认证覆盖；`shared-logic` 不得升级为 Authority、IPC 或平台证据。
3. **门禁分离**：默认 `acceptance:migration` 保持日常回归，检查最近已验收阶段；候选阶段退出必须调用 `acceptance:stage-exit --stage S6-2`，不接受以默认门禁代替当前阶段退出检查。负向测试覆盖缺失阶段参数、S6-2 未到期映射、缺失入口、失败运行义务、以共享逻辑测试充当运行义务、以最近已接受阶段冒充当前阶段等。
4. **到期义务固定**：`stage-6.json` 的 S6-2 声明 `requiredEntries`、`dueAssertions`、`runtimeObligations` 与证据要求；`entry-migration.json` 将 S6-2 真正迁移的来源映射到目标包入口与测试。原 `defaultDueStageForSource` 中与本阶段职责不符的来源按实际阶段修正：`src/registry-operation.ts` 与 `src/profile-isolation.ts` 归 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts` 归 S6-5；其余 S6-2 pending 映射在 S6-2 解决。修正须保留全部历史来源与用例关联，不减少验收分母。

### S6-2A SQLite Storage

实现 `identity.sqlite` 与每 Store 独立 `registry.sqlite`，采用 `node:sqlite` 单连接、WAL、`synchronous=FULL`、`foreign_keys=ON`、`trusted_schema=OFF`、`temp_store=MEMORY`，禁用扩展。冻结 DDL（`binding`、`meta`、`host_run`、`workspace`、`root`、`member`、`access_grant`、`remote_grant`、`commits`、`consumption`、`receipt`、`migration`、`export_decision`）按 `storage-v1.md` 原样实现；严格编解码拒绝多余字段、未知 provider、非法 digest 长度与无效枚举。`application_id`、`user_version`、DDL 指纹与兼容向量在打开时核对，且核对发生在启用 WAL 等持久化 pragma 之前，未知更高版本或外来库不切换日志模式、不产生 -wal/-shm；未知更高版本不开写。写入经 `BEGIN IMMEDIATE`，条件 CAS `meta.rev`、唯一约束、外键与跨表不变量（每成员恰一授权、无孤儿、alias 唯一、回执匹配）在提交前复核；提交成功后写入 `commits` / `consumption` / `receipt`，回执只存脱敏结果与摘要。恢复路径执行 `quick_check`、`foreign_key_check` 与 rev/回执对账；Owner 接管在开始服务或提交前调用 `verifyHighWater` 核对 `identity.sqlite` 高水位与提交/回执链，超前、同 revision 摘要冲突、有提交但缺高水位或未连续验证的追赶均隔离并拒绝启动；损坏、同步能力未知或对账失败即 `quarantine` 并保留 DB/WAL/SHM 整组（保留采用关闭前后快照恢复，非原子写失败风险见“阶段限制”）。直接消费 S6-1 `RootAggregate` 与领域判定，不建立第二套授权模型。`identity.sqlite` 存 Profile 绑定与高水位，损坏/缺失不得以空库冒用旧 StoreId。

### S6-2B Authority Core

实现 Owner：争用 Store 内核 Lease、恢复并推进 gen/rev、单写者打开 SQLite、Store 顺序器与 Workspace FIFO、多键有序预订、计划生成与摘要、绑定确认凭证、一次性消费、commit/receipt、重放与请求冲突、旧代 `authority-changed`、结果未知查回执。刷新只重算分类与发布、不写库；变更在 Owner 事务内重读最新成员与拒绝边界、重分类、复核确认与限制后提交。实现 Root/Membership/Grant/RemoteGrant 的实际读写与三态授权语义；保留 `WorkspaceKey` 原始拼写与同物理根跨 Workspace 的独立 grant/incarnation。实现 host_run 登记、退役、风险域与 barrier/blocked/resume 的 Authority 侧顺序，以及 `admit` 准入判定、代际与配额校验；随交付提供执行层所需端口，不实现执行入口。当前风险域支持整域登记、变更与整域退役：任何缩域/移除路由/缩小使用范围以 `retirement-required` 要求整域退役封印，尚不支持部分缩域/部分退役与已退役域版本高水位保留（S6-2 限制）；ordered-only 域无本地受限路由，退役不要求本地路由封印，仅受调用/barrier 顺序约束。实现接管后的恢复：以接管时仍在库的 grant incarnation 标识待恢复范围（含 `inherit`），restore 计划保存规范选择清单并绑定新 gen/最新 rev，确认消费后才允许重新准入；不复活已撤销授权，不转移旧 PTY 归属。严格遵循 ADR-0081 admission-based revocation：不恢复逐步骤准入、单槽执行锁或等待已准入 I/O。

### S6-2C IPC & Follower

实现 `mrw-authority/2`：4 字节大端长度、严格 UTF-8 规范 JSON（拒绝重复键/未知字段/非规范整数/重复 ID）、32 字节方向 MAC、逐帧 seq 与长度校验、每方向 seq 递增与缺口断开；端点由 Store locator 派生；请求/响应按封闭操作表与严格结构校验，绑定 Profile、Store、gen、Session 与真实连接；错误分别映射 `peer-rejected`/`profile-mismatch`/`store-mismatch`/`authority-changed`/`session-stale`/`capability-unsupported-on-host`。POSIX 内核 peer 认证：Darwin audit token + `sandbox_check_by_audit_token` 实际运行；Linux `SO_PEERCRED`+`SO_PEERPIDFD`、NoNewPrivs 与受限状态路径已实现但未运行；双方 32 字节 nonce、方向标记与规范 transcript 的 HMAC-SHA256 双向认证，密钥来自受保护安装域、HKDF 域分离，不经环境变量/命令行/UI。Windows named pipe 本阶段未实现，返回 `native-unavailable`（不降级）。Follower 经认证 IPC 使用同一 `AuthorityFacade`，不打开/写入数据库；处理重连、旧代请求、迟到响应、断连、取消、订阅与连接退役；内存 Transport 只作共享合同测试。

### S6-2D Migration & Profile

实现旧 JSON 只读存证与严格解码、`migration` 状态机（`pending`/`imported`/`sealed`/`conflict`）与源摘要/游标/证据摘要；导入前核对旧域锁与介质、原写者停止及受控安装；零值或多值授权字段、重复/损坏旧项按索引与源摘要隔离，保留原件，不得部分导入后宣告成功；相同 op+摘要续跑，不同来源 `legacy-conflict`；旧 canonical-key 一次性导入到原拼写 key 并保留空墓碑；导入本地与远端登记、复核计数、消费确认后 `sealed`；撤销项与旧 revision 不复活。实现 Identity Index 的 Profile Copy/Rename/Rebind 与身份连续性判定：rebind 推进 `bindingEpoch`、废旧连接、保留旧 epoch 拒绝；复制/分叉不复制不符合条件的授权、旧运行凭证或秘密；`kernel-selection` 之外不自动迁移损坏记录。提供四维回滚兼容判定所需的存储与协议基础（schema/user_version/兼容向量、授权语义版本、协议版本、激活契约字段），完整四维回退旅程留待 S6-6。

### S6-2E Platform & Physical Identity

POSIX 在专用子进程固定 `umask 077` 后独占创建 DB/lease/identity/install.key，父进程在创建前逐段检查路径（canonical/owner/mode/无链接）、对最终文件以 `O_NOFOLLOW`/独占创建并复核 inode/mode/owner/nlink，拒绝外部 owner、宽 ACL、符号链接、nlink>1、默认 ACL 扩权与无法证明私有 sidecar 的驱动；禁止事后 chmod 补救。**S6-2 限制**：创建/校验尚未实现基于受信目录 fd 的逐段 `mkdirat/openat` 无竞争遍历（当前为私有根路径校验 + 最终文件 O_NOFOLLOW + 子进程 umask），保留了冻结合同要求关闭的祖先目录替换 TOCTOU 窗口；该残余风险在阶段报告登记，须在 S6-3/S6-4 切换生产入口前补齐或由维护者明确接受。POSIX 写 Lease 使用内核 `flock`（复用仓库既有 `@deepseek-ai/node-addon-system/flock`），Lease 与选主进程同寿命，不按超时抢锁、不删除锁文件；Windows 与跨平台请求返回 `capability-missing`（不创建锁文件，未实现 Win32 锁）。**物理身份本阶段仅实现 Darwin**（真实 APFS 卷 UUID、完整 FileID、canonical、挂载归属与 `PATH_FROM_ID` 能力位；缺失/替换/重命名/不可证明映射 `missing`/`redirected`/`unprovable`）；Linux（mount namespace/fs UUID/export handle）与 Windows（Volume GUID/FileIdInfo/reparse/大小写）物理身份未实现，返回 `capability-missing` 并登记 `NOT_RUN`。只读刷新换 `availabilityEpoch`、不造新 grant、不跨越接管恢复确认；提供创建期保护、双进程竞争、Owner 异常退出、接管与崩溃恢复的正负路径，本机 Darwin 执行真实证据。

### S6-2F Integration & Acceptance

在 `distribution/bootstrap` 把 Application `AuthorityFacade` 接入真实 SQLite、Platform、IPC 与 Owner/Follower：Owner 自用与 Follower 共用同一业务入口；本地 Owner 与 Follower 语义一致；同 Store 唯一 Authority、跨 WorkspaceKey 授权独立、确认/消费/回执一致、代际/fencing/接管/失权恢复、真实 SQLite/IPC/Lease/物理身份与迁移隔离均以真实测试验证；VOR-04/11/12/14/15/18/21 中属本阶段的责任明确，依赖 S6-3/S6-4 的执行与生命周期义务保持未到期。

### 任务到期矩阵

| 用例/义务 | 用例或范围 | S6-2 责任 | 到期证据与阶段 |
| --- | --- | --- | --- |
| VOR-04 / ACC-CORE-002 | 同物理根跨 WorkspaceKey 授权独立 | 存储与 Owner 事务、独立 grant/incarnation、降权/撤权/换链互不影响 | 真实 SQLite + Owner/Follower 集成；S6-2 运行义务 |
| VOR-11 / ACC-CORE-070–073 | 完整事务故障时序 | BEGIN 前/中、消费未提交、WAL 已提交/通知丢失/损坏 quarantine、持锁不抢 | 真实 SQLite/WAL 崩溃点与进程测试；S6-2 运行义务 |
| VOR-12 / ACC-CORE-014/019/020 | 创建期保护 | Darwin 真实创建、危险旧文件拒绝、Lease 私有；Linux/Windows 实现与真实平台未运行如实记录 | Darwin 实际运行；Linux/Windows 实现 + NOT_RUN 限制 |
| VOR-14 / ACC-CORE-005/063/064/066 | 迁移与兼容回滚 | 旧 JSON 只读导入状态机、旧 Writer 隔离、四维兼容存储与协议基础、高水位隔离 | 真实旧 JSON 迁移测试；完整旧 Host 旅程留待 S6-6 |
| VOR-15 / ACC-CORE-007/025/033 | 跨 Profile/Store 拒绝、恢复写权限 | Owner 会话/连接绑定、跨 Store/旧代拒绝、restore 计划与消费 | 真实双进程 IPC + SQLite；S6-2 运行义务 |
| VOR-18 / ACC-CORE-050–055 | 物理身份与重验 | 物理锚 pin/compare/重挂载/替换/缺失/不可证明分类与目录授权锚重验 | Darwin 真实文件系统样本；卷重挂/Windows reparse 等未运行项登记 NOT_RUN |
| VOR-21 / ACC-PLAT-007–009 | strict peer 与平台认证 | 内核 peer 认证、双向 transcript、受限拒绝；Darwin 实际运行，Linux/Windows 未运行登记 | Darwin 实际进程测试；Linux/Windows NOT_RUN |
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

- **平台与依赖**：本机仅 Darwin；Linux/Windows 未运行项保持 NOT_RUN，不以代码存在或 POSIX 结果认证。`flock` 复用根包既有 `@deepseek-ai/node-addon-system` 0.1.2，经有限 ALIGN 声明，不新增外部依赖或公共入口。`shared-logic`、内存端口与静态检查不得写成运行证据。
- **阶段限制（候选验收登记，完整清单见阶段报告）**：
  - 风险域仅支持整域退役；部分缩域/部分退役与已退役域版本高水位未实现，缩域返回 `retirement-required`；ordered-only 域退役无本地路由封印。
  - 创建/校验未实现 dirfd 逐段 `mkdirat/openat`，祖先替换 TOCTOU 残余风险须在生产接入前补齐或由维护者接受。
  - 物理身份仅 Darwin；Linux POSIX Lease/创建与 `SO_PEERCRED/PIDFD` IPC 已实现未运行；Linux/Windows 物理身份与 Windows Lease/创建/命名管道未实现（`capability-missing`/`native-unavailable`）。
  - Owner 对 `fork/rebind/migrate/remote-bind` 与 SSH `Env` 返回 `capability-unsupported`；Profile/迁移为模块级 API，未接入 Owner 可信交互/token 消费与 Host 生命周期。
  - 回执按 Store/Profile 内 request id 可查；Owner 重复提交返回 `capability-used`、查回执返原回执；直接存储层幂等需规范计划字节一致，否则 `request-conflict`。quarantine 快照恢复非原子；`committedPlans` 上限 4096。
  - 新私有包仅入全局覆盖率分母，未加入既有安全专项分组；专项 branches 62.92% 低于全局 64%（follower/protocol/references 最低），未降阈值；全量合并覆盖率因环境未完成（NOT_RUN）。
- **回滚**：新 Authority 不替换生产入口；阶段候选仅本地提交，未经授权不推送、不关闭 S6-2、不启动 S6-3、不发布。

## 文档影响

新增本计划、[阶段报告](../../reports/2026-12-16-stage-6-authority-storage-acceptance.md)、[Authority 与存储架构](../../architecture/authority-storage.md)与[独立复核](../../reviews/2026-12-16-stage-6-authority-storage-review.md)；更新相关参考与索引；冻结目标与历史 ADR 正文保持只读。

## 收尾

维护者授权推送 feature 分支并运行 CI。[整改交接](../../reports/2026-12-16-stage-6-authority-remediation.md)记录后续进展。S6-2 未关闭，不启动 S6-3。
