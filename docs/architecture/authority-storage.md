---
schema: 1
id: arch-authority-storage
type: architecture
status: current
lang: zh
date: 2026-12-16
---

# 架构：Authority 与存储（S6-2）

## 职责与边界

本页描述 S6-2 已实现的私有包 Authority、SQLite 存储、平台保护、IPC 与组合入口：`packages/authority/`、`packages/adapters/`（`sqlite`、`platform`、`ipc` 三个导出）、`packages/distribution/` 的 `bootstrap` 入口，以及 `packages/application/src/ports.ts` 中随本阶段补充的端口。冻结目标见 [storage-v1](../target/architecture/storage-v1.md)、[core-v1](../target/architecture/core-v1.md)、[ports-v1](../target/architecture/ports-v1.md)、[integration-v1](../target/architecture/integration-v1.md) 与 [behavior-v1](../target/contracts/behavior-v1.md)。

边界：

- 本页记录已经实现且被真实 SQLite、内核 `flock`、Unix 域套接字与 Darwin 文件系统测试验证的结构；尚未接入现有生产入口。`src/` 现有运行时、根包发布 `exports`、DSH 兼容范围与默认关闭状态保持不变，直到 S6-3–S6-5 各自实现并验收。
- 实现遵循 ADR-0061（单写者代际 fencing）、ADR-0068（撤销）、ADR-0069（物理身份）、ADR-0071（迁移与回滚）、ADR-0081（准入式撤销，无逐步骤准入、单槽执行锁或等待全部已准入 I/O）与 ADR-0082（路径授权）；不修改冻结目标或历史 ADR 正文。
- 本层不实现 DSH 执行入口、文件效果适配、PTY/进程围栏、Host 生命周期装配、远端业务或发布制品；这些义务保持未到期 `NOT_RUN`，见[阶段报告](../reports/2026-12-16-stage-6-authority-storage-acceptance.md)。
- 内存端口与共享逻辑合同测试只证明判定与顺序，不构成 Authority、IPC 或平台运行证据；本页不产生 `SUPPORTED`、平台认证或 `certification: false` 以外的结论。

## 组件与依赖

依赖方向：`distribution → {hosts, features, adapters, execution, authority} → application → domain`。`authority` 只依赖 `application`、`domain` 与 Node 内置；`adapters` 只依赖 `application`、`domain`、Node 内置，以及根包已固定版本、仅在 `platform/` 使用的宿主原语 `@deepseek-ai/node-addon-system`。Koffi 由宿主提供并在 `ipc/koffi.ts` 惰性加载，不进入包依赖。

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| S6-2 端口 | [`packages/application/src/ports.ts`](../../packages/application/src/ports.ts) | `AuthorityStore`/`RegistryStorage`、`AuthorityFacade`/`AuthorityControlFacade`、`AuthorityLease`、`PhysicalIdentity`、`AuthorityTransport`、Host 登记/退役、barrier/seal、迁移与 Profile 记录等端口；原有 S6-1 合同保持兼容 |
| SQLite 存储入口 | [`packages/adapters/src/sqlite.ts`](../../packages/adapters/src/sqlite.ts) | 导出 `openSqliteStore`、`SqliteRegistryStore`、`openSqliteIdentityIndex` 与冻结 schema/编解码常量 |
| 冻结 schema 与编解码 | [`schema.ts`](../../packages/adapters/src/sqlite/schema.ts)、[`codec.ts`](../../packages/adapters/src/sqlite/codec.ts) | 按 `storage-v1` 原样建立 `registry.sqlite`/`identity.sqlite` DDL、application id、user_version、DDL 指纹与兼容向量；严格编解码物理锚、远端动作、准入域、计划规范文档、摘要与无损文本 |
| 事务与身份索引 | [`store.ts`](../../packages/adapters/src/sqlite/store.ts)、[`identity.ts`](../../packages/adapters/src/sqlite/identity.ts) | 单连接 `node:sqlite`（WAL、`synchronous=FULL`、外键、`trusted_schema=OFF`、`temp_store=MEMORY`）；BEGIN IMMEDIATE 事务、rev CAS、消费/回执/请求幂等、跨表不变量、恢复/quarantine、`commitsForGen` 与高水位；Profile 绑定唯一性 |
| 平台 Lease 与保护创建 | [`packages/adapters/src/platform.ts`](../../packages/adapters/src/platform.ts)、[`platform/lease.ts`](../../packages/adapters/src/platform/lease.ts)、[`protected-store.ts`](../../packages/adapters/src/platform/protected-store.ts)、[`darwin.ts`](../../packages/adapters/src/platform/darwin.ts) | 真实内核 `flock` 选主（`store.lease` inode 稳定、不按超时抢锁）；专用子进程固定 `umask 077` 创建私有布局；在私有根路径上逐段 lstat/打开前校验并拒绝宽权限/链接/外部 owner/宽 ACL，最终文件独占创建 + `O_NOFOLLOW`（未实现 dirfd 逐段 `mkdirat/openat`，见限制）；Darwin 卷 UUID、FileID、`PATH_FROM_ID` 与挂载归属取证；Linux 共享 POSIX 实现未运行，Windows/物理身份 Linux+Windows 返回 `capability-missing` |
| 认证 IPC | [`packages/adapters/src/ipc.ts`](../../packages/adapters/src/ipc.ts)、[`ipc/{protocol,crypto,native,channel,transport}.ts`](../../packages/adapters/src/ipc/) | `mrw-authority/2`：4 字节大端长度、严格规范 JSON、方向 MAC、seq 缺口语义、请求/应答封闭操作表；双向挑战 transcript 绑定 Profile/Store/epoch/generation/hostRun；Darwin audit token + `sandbox_check_by_audit_token` 实际运行；Linux `SO_PEERCRED/SO_PEERPIDFD` 路径已实现但未运行；Windows named pipe 未实现，返回 `native-unavailable`；安装密钥来自受保护文件或调用方字节，不读环境变量/命令行 |
| Authority Owner | [`packages/authority/src/owner.ts`](../../packages/authority/src/owner.ts) | `createAuthorityOwner`：先取得 Lease 再打开 Store，恢复并递增 gen，单写者处理全部变更；Owner 自用与 Follower 共用 `AuthorityControlFacade`；计划/确认/消费/回执、请求幂等、旧代 `authority-changed`、接管恢复 |
| Authority 内部模块 | [`queue.ts`](../../packages/authority/src/queue.ts)、[`protocol.ts`](../../packages/authority/src/protocol.ts)、[`plans.ts`](../../packages/authority/src/plans.ts)、[`references.ts`](../../packages/authority/src/references.ts)、[`restore.ts`](../../packages/authority/src/restore.ts)、[`admission.ts`](../../packages/authority/src/admission.ts) | Store 顺序器与多键预留、线上请求/应答严格校验与预算收窄、计划规范文档与选择边界摘要、每连接引用/交互/token 绑定、从提交重建 grant/availability 代次与 restore 范围、Host 登记/退役/风险域/barrier 与准入判定 |
| Authority Follower | [`packages/authority/src/follower.ts`](../../packages/authority/src/follower.ts) | `createAuthorityFollower`：不打开数据库，经认证 IPC 使用同一 Façade；惰性绑定 Origin、翻译本地候选/编辑/选择引用、转发交互与确认 token、断连围栏、重连与旧代拒绝、不自动重放 |
| 旧 JSON、迁移与 Profile | [`legacy-json.ts`](../../packages/authority/src/legacy-json.ts)、[`migration.ts`](../../packages/authority/src/migration.ts)、[`profile.ts`](../../packages/authority/src/profile.ts) | 旧本地/远端文档严格只读解码与隔离；`migration` 状态机、旧写者隔离证据、导入/封存、墓碑、冲突与高水位；四维回滚兼容判定与防迁移导出；Identity Index 上 Profile Copy、Rename/Rebind 与连续性证明 |
| 组合根 | [`packages/distribution/src/bootstrap.ts`](../../packages/distribution/src/bootstrap.ts) | `startAuthorityHost`：准备受保护布局、建立 Lease/物理身份/传输，先尝试 Owner；租约被占用时仅以 Follower 身份附加，绝不打开数据库；导出 `authorityStorePaths`、`createAuthorityReferences` |

## 数据流与生命周期

**启动与选主。** `startAuthorityHost` 先调用 `prepareProtectedStore` 建立或验证 `<root>/stores/store-<sha256(store)>/{registry.sqlite,store.lease}` 与 `<root>/identity/{identity.sqlite,install.key}`，再创建平台 Lease、Darwin 物理身份、SQLite 打开器与认证传输。Owner 路径严格按“取得内核 Lease → 打开 SQLite → 恢复（`quick_check`、索引对账、代际递增）→ 校验并推进 `identity.sqlite` 高水位（超前、同 revision 摘要冲突、有提交但缺高水位或未连续验证的追赶均隔离并拒绝启动）→ 旧 host_run 标为 `uncertain` → 监听端点”顺序；失败时先释放 Store 再释放 Lease，被隔离的 Store 保持封存且不服务写入。若 Lease 已被另一存活进程持有，组合根只创建 Follower 并经认证传输附加；Follower 不接触 SQLite 文件。

**同一业务入口。** `AuthorityControlFacade` 扩展 `AuthorityFacade`，Owner 自用连接与 Follower 连接使用同一组 `refresh/bindOrigin/admit/propose/bindInteraction/approve/submit/cancel/receipt/register/retire/barrier/blocked/resume/bindCandidate/bindEdit/bindSelection` 方法。Application 的根管理用例不知道本地/远端角色差异；角色只决定请求经进程内连接还是认证 IPC 到达 Owner。Follower 在本地请求校验和编码成功后才推进发送序号。`list`、`refresh` 和 `receipt` 复用连接上的 Origin 时核对完整绑定，同一引用的工作区、Agent、cwd 或策略不一致时返回 `session-stale`，由 Host 显式重新绑定。

**写入与幂等。** 每个变更在 Store 顺序器中运行：读取最新快照与观察、在事务外固定物理锚、在事务内重新分类与复核限制、确认目标、生成规范计划与摘要；确认 token 一次性消费并与计划/Profile/Store/代际/操作/目标绑定。提交在同一 BEGIN IMMEDIATE 事务内重读并复核版本、授权、几何、受保护边界与风险域，写 `commits`、`consumption`、`receipt` 并 CAS 推进 rev；回执只存脱敏摘要与主体绑定。Owner 路径提交后再次提交同一已消费 token/请求返回 `capability-used`，按 request id 查询回执返回原回执；直接存储层请求幂等要求规范计划字节一致（含同一 incarnation），带新 incarnation 的再次提交返回 `request-conflict`。旧 generation、旧 lease 主体或旧 nonce 的请求返回 `authority-changed`/`lease-lost`，不写入。`refresh` 只重算分类与发布，不写数据库。

**恢复与越权防护。** 接管时新 Owner 恢复 Store 并在新 gen 下继续；未退役的旧 host_run 标为 `uncertain`，旧连接与旧确认凭证失效。旧代已授予而本代尚未恢复的授权不能直接写：restore 计划以接管时仍在库的 grant incarnation 作为待恢复范围（含可产生附加写的 `inherit`），把规范选择清单写入执行文档，经新一次确认消费后才重新准入；未选项保持锁定，已撤销或目标已变化返回 `revive-target-changed`。风险域登记以 CAS 推进版本；当前缩域/移除路由/缩小使用范围要求整域退役封印覆盖实际路由、版本与绑定（返回 `retirement-required`），尚不支持部分缩域/部分退役与已退役域版本高水位保留（见限制）；ordered-only 域无本地受限路由，退役不要求本地路由封印。收紧提交需要匹配的 barrier 与 blocked 封印，生效期间影响键的准入被阻断，`resume` 依已记录提交或中止基线解除。本层只输出准入权利与拒绝边界，不执行具体 I/O。

**迁移与 Profile。** 旧 JSON 以严格只读解码进入 `pending` 记录；导入前须有绑定源摘要的旧写者停止与受控安装证据，`mutate` 事务内导入本地/远端登记并复核摘要，损坏/重复项按索引与源摘要隔离且不部分导入；相同确认只在原摘要下幂等，旧 canonical-key 导入到原拼写并留空墓碑，已撤销授权不被旧副本复活；导入并核对后 `seal`。高水位以 `identity.sqlite` 中的 Store 绑定与 receipt 链判定，离群/冲突/quarantine 不被当作可回滚。Profile Copy/Rename/Rebind 提供绑定保留、最低权限筛选、连续性计划与旧 epoch 拒绝，由测试与后续 Host 装配调用。

**平台与传输。** `prepareProtectedStore` 在独立子进程固定 `umask 077` 后创建私有布局，父进程在创建前/后以私有根路径逐段 lstat/打开校验、最终文件 `O_NOFOLLOW` 与 inode 核对，不事后 chmod 补救；外部 owner、宽 ACL、symlink/hardlink、意外 sidecar 或不可证明的私有性均拒绝打开。该遍历目前是路径锚定而非受信目录 fd 逐段 `mkdirat/openat`，保留了祖先被替换的 TOCTOU 窗口（见限制）。物理锚在 Darwin 上记录卷 UUID、FileID、canonical、挂载归属与取证能力位；缺失、替换、重命名后重定向或不可证明分别映射 `missing`/`redirected`/`unprovable`。IPC 端点位于私有目录，握手前核验安装密钥与对端内核身份，双方以 32 字节 nonce 与方向标记做规范 transcript 的 HMAC-SHA256 认证，任何帧的 MAC/seq/规范编码失败即关闭通道；受限对端在严格模式下被拒绝，`allowRestricted` 只用于本机测试模式。

## 失败与安全边界

- **失败闭合。** SQLite 打开核对 application id、user_version、DDL 指纹与兼容向量；不兼容、缺身份索引、被替换/权限不安全、损坏或对账不一致均拒绝并保留 DB/WAL/SHM 整组；quarantine 不删除 WAL 或伪造空库。恢复只在 Lease 持有者内执行。
- **单写者与 fencing。** 只有内核 Lease 持有者打开 `registry.sqlite`；Lease 与选主进程同寿命，不按超时抢锁。所有写入复核 lease 主体、generation、rev 与绑定 epoch；Follower 没有直接写介质的路径。
- **授权与撤销。** 同物理根可在不同 `WorkspaceKey` 获得相互独立的 grant 与 incarnation；降级、撤销与缺失不因路径相同而扩散到其他工作区。未确认的恢复不开放附加写，未选择项保持锁定，已撤销授权不复活；任何路径变化后不沿用旧 grant 授权新对象。
- **不等待已准入 I/O。** 实现遵循 ADR-0081：提交路径只做本地事务与判定，不序列化等待已获准入的执行 I/O，不设单槽执行锁，不在每个执行步骤重新请求准入。
- **传输与密钥。** 帧长度先校验后分配，严格拒绝重复键、未知字段、非规范整数、无效 UTF-8 与超限长度；MAC 覆盖方向、序号与正文，seq 缺口、重复请求 id 或重复帧关闭通道。安装密钥只来自受保护文件或调用方显式字节，不进入环境变量、命令行或日志。
- **物理身份与保护创建。** 不信任可被替换的路径证据：旧文件权限/ACL/链接/owner/挂载异常一律拒绝，不以 chmod 修复；无法证明复用安全时标记 `withheld` 或 `unprovable`，不扩大授权。
- **迁移失败隔离。** 损坏旧项、摘要不符或部分导入不宣告成功；未 sealed 的迁移、非退役 host_run、远端登记或已核验物理锚不能通过防迁移导出降级；高水位离群进入 quarantine 而非回滚。
- **资源有界。** Store 请求上限 256、通道挂起与帧大小有界、控制期预算在每次等待/操作前按单调时钟检查；取消与超时区分，未知结果先查回执、不自动重放，也不以回执推断外部目标已发布。上述上限的准入/执行预算在 S6-3/S6-4 验收。

## 兼容性与限制

- **生产入口未替换。** 本页所有入口位于私有包，根包 `exports`、`main/types`、DSH 兼容矩阵与现有 `src/` 运行时未变；S6-2 不构成生产启用或发布。
- **平台范围。** 真实运行与专项测试在 Darwin arm64（Node 24.22.3、APFS、真实 `flock`、Unix 域套接字与 Darwin 文件系统）执行。精确状态：Darwin 的 SQLite/Lease/保护创建/物理身份/双向认证 IPC 已实现并运行；Linux 的 POSIX Lease/保护创建与 `SO_PEERCRED/SO_PEERPIDFD` IPC 路径共享实现但未运行（`NOT_RUN`）；Linux 物理身份与 Windows Lease/保护创建/物理身份未实现，返回 `capability-missing`（`NOT_RUN`）；Windows named pipe 未实现，返回 `native-unavailable`（`NOT_RUN`）。不降级、不模拟证据。
- **严格 peer 正例与宿主限制。** 本实施会话的进程受 Seatbelt 限制，严格非受限同用户正向认证无法在本机执行，标为 `NOT_RUN`；受限对端拒绝、真实可达同用户子进程（显式非严格测试模式）、MAC/seq/过载负向路径实际运行。非受限 CI/终端需单独复核。
- **未接线范围。** Owner 通用协议目前对 `fork/rebind/migrate/remote-bind` 变更种类与 SSH `Env` 准入返回 `capability-unsupported`；Profile Copy/Rename/Rebind 与迁移状态机以独立模块实现并由真实 SQLite 测试覆盖，完整 Host 旅程、受控安装/旧版 Host 与四维回退切换留待 S6-6。执行效果、Host 生命周期与远端业务分别留待 S6-3、S6-4、S6-5。
- **风险域与退役限制。** 风险域登记支持新增/变更域版本与整域退役；任何缩域、移除路由或缩小使用范围都以 `retirement-required` 要求整域退役封印，尚未实现部分缩域/部分退役及已退役域版本高水位保留。ordered-only 域无本地受限路由，退役不要求本地路由封印，仅受调用/barrier 顺序约束。缩减域支持在 S6-3/S6-4 前补齐或由维护者明确接受。
- **创建期与物理身份限制。** 保护创建/校验以私有根路径逐段校验、子进程 `umask 077`、独占创建与最终文件 `O_NOFOLLOW` 实现，尚未实现受信目录 fd 逐段 `mkdirat/openat` 的完全无竞争遍历，保留了祖先目录被替换的 TOCTOU 窗口；物理身份仅 Darwin，Linux/Windows 未实现。两者在阶段报告中登记为 S6-2 限制；在切换生产入口前须补齐或由维护者接受残余风险。
- **幂等与证据保留限制。** Owner 提交后重复提交返回 `capability-used`，回执经 request id 查询获得；直接存储层幂等比较规范计划字节，含新 incarnation 的再次提交返回 `request-conflict`。Quarantine 保留采用关闭前后 DB/WAL/SHM 快照恢复，恢复写非原子，部分写失败可能损坏保留证据；测试覆盖正常隔离路径，未注入恢复写失败。
- **回执查询范围。** 回执按 Store/Profile 内 request id 查询，同 Profile 的其他 Host 可在知道 request id 时查询同一 Store 的脱敏回执；回执不存凭证原文，提交 actor 仍记录在 commit 中。该范围需在 S6-4 Host 装配与后续认证中复核是否满足最小可见性。
- **覆盖率分组。** 新私有包只进入全局覆盖率分母，未加入既有 `core-auth` 安全专项分组（该组仍覆盖既有 `src/` 关键模块与 `packages/{domain,application}`，阈值 90/88/90/78 未变）。S6-2 测试的专项测量中组合 branches 62.92% 略低于全局 64%，follower 26.0%、protocol 36.1%、references 54.9% 最低；未通过降低阈值或豁免文件掩盖，补齐计划见阶段报告。
- **测试环境说明。** 组合根与集成测试在受限宿主使用显式 `allowRestricted: true` 模式与临时目录，只证明真实 SQLite/进程/Lease/IPC 行为，不构成严格认证或平台支持声明；测试支撑文件不是正式运行登记。
- **依赖对齐。** `adapters` 声明 `@deepseek-ai/node-addon-system@0.1.2` 仅用于平台 Lease；`distribution` 环境分类为 `node`。两者为有限工程 ALIGN，见[实施计划](../plans/active/2026-12-16-stage-6-authority-storage-plan.md)。
- **已接受阶段与后续。** S6-2 候选实现需经独立复核与维护者验收后，才可能更新 `stage-6.json` 的已接受阶段并固定同提交 CI 证据；本地同提交 CI gate 在受限环境为 `NOT_RUN`。运行证据登记 `acceptance:evidence`/`acceptance:matrix` 保持 `NOT_RUN` 与 `certification: false`。

## 代码与验证入口

- 端口：[`packages/application/src/ports.ts`](../../packages/application/src/ports.ts)。
- 存储：[`packages/adapters/src/sqlite.ts`](../../packages/adapters/src/sqlite.ts)；测试 [`tests/integration/sqlite-storage.spec.ts`](../../tests/integration/sqlite-storage.spec.ts)（21 条）与 [`sqlite-recovery.spec.ts`](../../tests/integration/sqlite-recovery.spec.ts)（13 条）。
- 平台：[`packages/adapters/src/platform.ts`](../../packages/adapters/src/platform.ts)；测试 [`platform-lease.spec.ts`](../../tests/integration/platform-lease.spec.ts)（14 条）、[`platform-creation.spec.ts`](../../tests/integration/platform-creation.spec.ts)（17 条）、[`physical-identity.spec.ts`](../../tests/integration/physical-identity.spec.ts)（9 条）。
- IPC：[`packages/adapters/src/ipc.ts`](../../packages/adapters/src/ipc.ts)；测试 [`ipc-protocol.spec.ts`](../../tests/integration/ipc-protocol.spec.ts)（20 条）与 [`ipc-peer-auth.spec.ts`](../../tests/integration/ipc-peer-auth.spec.ts)（12 条，其中严格正例 1 条在本机 `NOT_RUN`）。
- Authority：[`packages/authority/src/owner.ts`](../../packages/authority/src/owner.ts)、[`follower.ts`](../../packages/authority/src/follower.ts)；共享合同 [`tests/contracts/authority.spec.ts`](../../tests/contracts/authority.spec.ts)（26 条）、真实适配集成 [`tests/integration/authority-owner.spec.ts`](../../tests/integration/authority-owner.spec.ts)（9 条）、独立进程 [`tests/e2e/authority-process.e2e.ts`](../../tests/e2e/authority-process.e2e.ts)（3 条）。
- 迁移与 Profile：[`legacy-json.ts`](../../packages/authority/src/legacy-json.ts)、[`migration.ts`](../../packages/authority/src/migration.ts)、[`profile.ts`](../../packages/authority/src/profile.ts)；测试 [`tests/contracts/migration.spec.ts`](../../tests/contracts/migration.spec.ts)（26 条）、[`tests/integration/migration.spec.ts`](../../tests/integration/migration.spec.ts)（18 条）、[`profile-identity.spec.ts`](../../tests/integration/profile-identity.spec.ts)（7 条）。
- 组合根：[`packages/distribution/src/bootstrap.ts`](../../packages/distribution/src/bootstrap.ts)；测试 [`tests/integration/authority-facade.spec.ts`](../../tests/integration/authority-facade.spec.ts)（5 条）。
- 显式阶段退出：`node scripts/check-stage-exit.mjs --stage S6-2`（shared-logic 18/18，runtime obligations 12/12、147 条测试，映射 96/96、新增 6/6）；日常回归：`node scripts/check-entry-migration.mjs`（保持 S6-1）。完整证据、测量限制与逐项命令见[阶段验收报告](../reports/2026-12-16-stage-6-authority-storage-acceptance.md)。
- 覆盖率分组与门禁：`packages/authority` 与 `packages/adapters` 的新增源码纳入全局覆盖率分母；私有 `domain`/`application` 继续由 `core-auth` 专项分组以既有阈值（90/88/90/78）约束，不降低或缩减既有组。专项实测与全局合并结果见阶段报告。
