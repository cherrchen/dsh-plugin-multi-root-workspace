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

- 本页记录已经实现且被真实 SQLite、内核 `flock`、Unix 域套接字及 Darwin/Linux/Windows 平台原生测试验证的结构；受控分支的接入范围见[生产装配](distribution-production-wiring.md)。普通安装仍走原入口。
- 实现遵循 ADR-0061（单写者代际 fencing）、ADR-0068（撤销）、ADR-0069（物理身份）、ADR-0071（迁移与回滚）、ADR-0081（准入式撤销，无逐步骤准入、单槽执行锁或等待全部已准入 I/O）与 ADR-0082（路径授权）；不修改冻结目标或历史 ADR 正文。
- 本层不实现 DSH 执行入口、文件效果适配、PTY/进程围栏、Host 生命周期装配、远端业务或发布制品；这些义务保持未到期 `NOT_RUN`，见[阶段报告](../reports/2026-12-16-stage-6-authority-storage-acceptance.md)。
- 内存端口与共享逻辑合同测试只证明判定与顺序，不构成 Authority、IPC 或平台运行证据；本页不产生 `SUPPORTED`、平台认证或 `certification: false` 以外的结论。

## 组件与依赖

原生 IPC 从 Host 解析 Koffi。同步和异步加载共用按来源去重的入口列表，每个解析结果及其相邻模块入口顺序一致，只缓存通过接口校验的实例。

依赖方向：`distribution → {hosts, features, adapters, execution, authority} → application → domain`。`authority` 只依赖 `application`、`domain` 与 Node 内置；`adapters` 只依赖 `application`、`domain`、Node 内置，以及根包已固定版本、仅在 `platform/` 使用的宿主原语 `@deepseek-ai/node-addon-system`。Koffi 由宿主提供并在 `ipc/koffi.ts` 惰性加载，不进入包依赖。

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| S6-2 端口 | [`packages/application/src/ports.ts`](../../packages/application/src/ports.ts) | `AuthorityStore`/`RegistryStorage`、`AuthorityFacade`/`AuthorityControlFacade`、`AuthorityLease`、`PhysicalIdentity`、`AuthorityTransport`、Host 登记/退役、barrier/seal、迁移与 Profile 记录等端口；原有 S6-1 合同保持兼容 |
| SQLite 存储入口 | [`packages/adapters/src/sqlite.ts`](../../packages/adapters/src/sqlite.ts) | 导出 `openSqliteStore`、`SqliteRegistryStore`、`openSqliteIdentityIndex` 与冻结 schema/编解码常量 |
| 冻结 schema 与编解码 | [`schema.ts`](../../packages/adapters/src/sqlite/schema.ts)、[`codec.ts`](../../packages/adapters/src/sqlite/codec.ts) | 按 `storage-v1` 原样建立 `registry.sqlite`/`identity.sqlite` DDL、application id、user_version、DDL 指纹与兼容向量；严格编解码物理锚、远端动作、准入域、计划规范文档、摘要与无损文本 |
| 事务与身份索引 | [`store.ts`](../../packages/adapters/src/sqlite/store.ts)、[`identity.ts`](../../packages/adapters/src/sqlite/identity.ts) | 单连接 `node:sqlite`（WAL、`synchronous=FULL`、外键、`trusted_schema=OFF`、`temp_store=MEMORY`）；BEGIN IMMEDIATE 事务、rev CAS、消费/回执/请求幂等、跨表不变量、恢复/quarantine、`commitsForGen` 与高水位；Profile 绑定唯一性 |
| 平台 Lease 与保护创建 | [`packages/adapters/src/platform.ts`](../../packages/adapters/src/platform.ts)、[`platform/lease.ts`](../../packages/adapters/src/platform/lease.ts)、[`protected-store.ts`](../../packages/adapters/src/platform/protected-store.ts)、[`darwin.ts`](../../packages/adapters/src/platform/darwin.ts) | POSIX 使用内核 `flock`。保护介质由独立子进程逐段固定目录。Darwin 观察卷 UUID、FileID 与 PATH_FROM_ID，Linux 取证见 [linux.ts](../../packages/adapters/src/platform/linux.ts)。 |
| 认证 IPC | [`packages/adapters/src/ipc.ts`](../../packages/adapters/src/ipc.ts)、[`ipc/{protocol,crypto,native,channel,transport}.ts`](../../packages/adapters/src/ipc/) | `mrw-authority/2`：4 字节大端长度、严格规范 JSON、方向 MAC、seq 缺口语义、请求/应答封闭操作表；双向挑战 transcript 绑定 Profile/Store/epoch/generation/hostRun；Darwin audit token + `sandbox_check_by_audit_token` 实际运行；Linux 使用 `SO_PEERCRED/SO_PEERPIDFD`；Windows 本地命名管道限制同 SID，握手前核对进程句柄、创建时间及有效客户端令牌，复用相同的帧和确认协议；安装密钥来自受保护文件或调用方字节，不读环境变量/命令行 |
| Authority Owner | [`packages/authority/src/owner.ts`](../../packages/authority/src/owner.ts) | `createAuthorityOwner`：先取得 Lease 再打开 Store，恢复并递增 gen，单写者处理全部变更；Owner 自用与 Follower 共用 `AuthorityControlFacade`；计划/确认/消费/回执、请求幂等、旧代 `authority-changed`、接管恢复 |
| Authority 内部模块 | [`queue.ts`](../../packages/authority/src/queue.ts)、[`protocol.ts`](../../packages/authority/src/protocol.ts)、[`plans.ts`](../../packages/authority/src/plans.ts)、[`references.ts`](../../packages/authority/src/references.ts)、[`restore.ts`](../../packages/authority/src/restore.ts)、[`admission.ts`](../../packages/authority/src/admission.ts) | Store 顺序器与多键预留、线上请求/应答严格校验与预算收窄、计划规范文档与选择边界摘要、每连接引用/交互/token 绑定、从提交重建 grant/availability 代次与 restore 范围、Host 登记/退役/风险域/barrier 与准入判定 |
| Authority Follower | [`packages/authority/src/follower.ts`](../../packages/authority/src/follower.ts) | `createAuthorityFollower`：不打开数据库，经认证 IPC 使用同一 Façade；惰性绑定 Origin、翻译本地候选/编辑/选择引用、转发交互与确认 token、断连围栏、重连与旧代拒绝、不自动重放 |
| 旧 JSON、迁移与 Profile | [`legacy-json.ts`](../../packages/authority/src/legacy-json.ts)、[`migration.ts`](../../packages/authority/src/migration.ts)、[`profile.ts`](../../packages/authority/src/profile.ts) | 旧本地/远端文档严格只读解码与隔离；`migration` 状态机、旧写者隔离证据、导入/封存、墓碑、冲突与高水位；四维回滚兼容判定与防迁移导出；Identity Index 上 Profile Copy、Rename/Rebind 与连续性证明 |
| 组合根 | [`packages/distribution/src/bootstrap.ts`](../../packages/distribution/src/bootstrap.ts) | `startAuthorityHost`：核验既有受保护布局、建立 Lease/物理身份/传输，先尝试 Owner；租约被占用时仅以 Follower 身份附加，绝不打开数据库；导出 `authorityStorePaths`、`createAuthorityReferences` |

## 数据流与生命周期

Owner 读取 Store 快照后再次核验 Index 的 Profile、活动状态、定位、锚点、Store 和绑定代次。相同来源的重复绑定保留原对象和版本，来源变化仍使在途观察失效。Follower 的解绑与远端登记读取只发送 session、epoch 与 hostRun。首次连接前可在本地准备候选，断连围栏生效后拒绝新候选、编辑和选择引用。同一连接的 Session 在同一 epoch 内不得更换 WorkspaceKey。换代后保留旧 epoch 墓碑，解绑只撤销该来源的计划。Owner 在异步重验返回后检查绑定、预算与计划，避免失效请求发布视图、签发批准或写入 Store。已经准入的操作仍遵循原撤权时点。见[会话与工作区隔离回归](../../tests/integration/authority-workspace.spec.ts)。

**受控安装。** [安装计划](../../packages/distribution/src/internal/profile-authority.ts)按平台与 Profile 目录原拼写计算 locator 和物理锚，随机分配 Profile、Store、操作和运行标识。安装器核实旧域归属后调用[建库入口](../../packages/distribution/src/internal/provision.ts)。先预留 Index 行，退出索引事务，再取 Store 租约。仅原预留操作可建库。高水位建立后比较预留行并发布 active，保留操作摘要用于首个答复丢失时的重试。空 Index 和空 Store 均须原安装证明才能建表，已预留也不能补建。

**受管安装预留。** 私有入口 [installProfile](../../src/production/installer.ts) 从安装进程的 Profile 取得目录。首次操作要求未占用的目标、独立安装检查及对应的显式批准。在原介质排他锁内先解码认领，再将随机预留、安装检查、认领、地址及介质摘要写入 [受保护安装记录](../../packages/distribution/src/internal/installation-plan.ts)，再进入 Index 预留。安装记录用独立密钥校验内容与介质身份，包含安装时排他创建的激活库及密钥文件身份，不存放授权。受管冷启只打开原激活库；丢失、替换或缺表均拒绝，不能重建空库绕过卸载。只要原介质存在该目录，普通 Registry 在争锁前和持锁打开 JSON 前均拒绝，残缺记录同样拒绝。该检查只约束本版本，不能替代对其他旧写入方的停写与未来排除证明。

旧域安装在原会话和双品牌服务下完成登记，再交互确认。取消后可在新进程提供原操作及相同认领，重新取得旧锁。已发布的相同迁移绑定直接进入严格附着，不重写初始高水位。原批准不继承。预留后首次创建目标须有安装记录目录内的原操作一次性证明。目标已持自身空库证明后、首次建表前消费前者，此后缺库不重建。封存提交前在私有安装记录内一次性追加受认证的查询信息，绑定预留、主根摘要、计划、请求及预期修订。重开时只查原回执和当前管理视图。未查到回执时保留原请求号和未知结果，不再确认或重放。冷启动 [openInstalledSupervisor](../../src/production/installer.ts) 从原记录恢复 Profile 与 Store，重验目录锚、介质、受信检查及当前 Host 能力证据。管理方还须提供已核验的程序摘要。父进程在派生前核对实际入口路径、内容、执行程序路径及两组参数，子进程按实际参数复核。运行期间固定安装记录及密钥的文件身份，失证后停止准入。安装来源、停写证明及用户交互仍依赖可信管理方。验证见[迁移](../../tests/integration/migration.spec.ts)和[受管启动](../../tests/integration/lifecycle-activation.integration.spec.ts)。

**首次建库中断。** 仅独占创建根目录的安装器可写入[私有恢复记录](../../packages/adapters/src/platform/installation-recovery.ts) `.installation-v1`。安装密钥认证原预留操作、介质摘要、目录及文件身份，空库还核对两库变更时间。恢复时不补造缺失介质。首次建表前复核两库仍为空且变更时间一致，打开 Index 后再验介质。建表、预留与消费前均重读安装密钥核对认证值。Store 建表并核实元数据后移除记录。证明缺失、损坏、介质被替换或操作不符时不得认领空库。已预留的重试仍须匹配 Index。

**安装与运行分离。** 受控 Registry 持有显式安装操作时核对配置介质。新装需安装器持续证明无旧域，并实查本地及远端 JSON 均不存在。旧装核对介质、安装摘要与认领后持同一把旧锁，导入、Owner 附着与封存共用只读源，直到 Host 关闭后释放。缺少安装操作时只可附着已绑定 Store。

新装在旧介质上持有排他租约直到 Host 关闭，租约文件保留稳定 inode。绑定介质的安装必须先核验停写证明及原目录、锁和文档。建库前失败时不创建 Store，在预留、租约交接、迁移事务、首次高水位与发布边界复查。预留之后、发布之前失效时不激活绑定。旧装在 Index 的操作标识内绑定迁移操作与源摘要，复用和接管前必须找到对应的合法导入或封存游标。相同代次与修订不能替代此检查。

**旧域。** [只读源](../../src/production/legacy-source.ts)逐次调用安装侧核验，要求同一介质、旧锁、非空显式认领和摘要。POSIX 旧锁不截断文件，拒绝符号链接与多链接。迁移先导入，再发布绑定。未 sealed 时禁止使用附加授权。安装者须持续排除旧写入方，持锁本身不能证明未来启动已受控。

**受控重开。** [安装桥接](../../src/production/installed-authority.ts)将原介质目录、文档内容和文件身份的摘要纳入已有 Identity Index 操作标识，Profile 迁移保留该约束。POSIX 还绑定旧锁文件身份，Windows 延用原命名内核对象。旧开发检出中不含此约束的测试库不能自动认领。已安装的 Owner 先取得 Store 租约，再非阻塞取得原域锁，失败时不推进任期。Follower 不竞争旧锁，握手绑定同一介质摘要。运行中复核文件身份、旧锁和目录，SQLite 恢复、计划提交及内部变更在 COMMIT 前重验租约，失效则回滚。离线期间的旧程序排除仍需可信安装器保证。

**启动与选主。** `startAuthorityHost` 先调用 `verifyProtectedStore` 验证 `<root>/stores/store-<sha256(store)>/{registry.sqlite,store.lease}` 与 `<root>/identity/{identity.sqlite,install.key}`，再创建平台 Lease、按宿主选择物理身份提供者、SQLite 打开器与认证传输。Owner 路径严格按“取得内核 Lease → 按 locator 核对 active、Profile、物理锚、Store、epoch 及高水位存在性 → 打开 SQLite 并核对 Store epoch → 恢复（`quick_check`、索引对账、代际递增）→ 校验并推进 `identity.sqlite` 高水位（超前、同 revision 摘要冲突、有提交但缺高水位或未连续验证的追赶均隔离并拒绝启动）→ 旧 host_run 标为 `uncertain` → 监听端点”顺序；失败时先释放 Store 再释放 Lease，被隔离的 Store 保持封存且不服务写入。若 Lease 已被另一存活进程持有，组合根只创建 Follower 并经认证传输附加；Follower 只核验布局，不打开 SQLite 连接。组合根将 Profile、locator、锚、Store 和 epoch 的摘要绑定到任期密钥，两个 Host 各自报告健康摘要。Owner 对附着再验 Index、租约及 Store 元数据。

**私有管理投影。** 经维护者授权，在 Authority v2 的封闭操作表新增只读 `management`。Owner 在同一工作区队列、同次读取和物理重判内按成员顺序组合登记时路径、别名、Skills、时间及授权实例。Owner 自用与 Follower 共用严格解码，跨 Store、HostRun、代次、修订、行序或成员重复均拒绝。原 `list` 和 `refresh` 仍只返回精简视图。旧端不认识新操作时拒绝，禁止回读 JSON 拼装。

**私有执行投影。** 仅本地调用可使用 Authority v2 的 `execution`。Owner 在同次排队准入内返回调用、来源、模式、能力摘要、准入和逐成员执行行。双方[严格解码](../../packages/authority/src/protocol.ts)，校验代次、修订、授权实例、目标权限及拒绝边界，重算快照摘要及绑定完整来源（包括有效工作目录）和调用的私有摘要。公开 `admit` 仍仅返回 Admission。该投影不进入命令、面板或公开 MemberView。

**同一业务入口。** `AuthorityControlFacade` 扩展 `AuthorityFacade`，Owner 自用连接与 Follower 连接使用同一组 `refresh/bindOrigin/admit/propose/bindInteraction/approve/submit/cancel/receipt/register/retire/barrier/blocked/resume/bindCandidate/bindEdit/bindSelection` 方法。Application 的根管理用例不知道本地/远端角色差异；角色只决定请求经进程内连接还是认证 IPC 到达 Owner。Follower 在本地请求校验和编码成功后才推进发送序号。`list`、`refresh` 和 `receipt` 复用连接上的 Origin 时核对完整绑定，同一引用的工作区、Agent、cwd 或策略不一致时返回 `session-stale`，由 Host 显式重新绑定。

**受管目录与限额。** [安装桥接](../../src/production/installed-authority.ts)固定启动时的附加根上限和保护目录（已配置的 DSH Home、旧域锁目录、Store 与 IPC 目录），Owner 与 Follower 在握手时核对同一组边界。显式限额同时绑定安装计划和受管启动地址。Owner 在列举、提案、事务和执行投影中用主根当前物理目录判定重叠，WorkspaceKey 仍取会话主根原拼写。主根无法解析时拒绝判定。Owner 与 Follower 各自复核当前 Scope 的 Home 配置。读取不能仅凭业务未就绪改写高水位故障的 `outcome-unknown`。配置漂移时拒绝新业务，退役和原请求查询仍按固定目录校验，不依赖已卸载的 Scope 行。

**写入与幂等。** 每个变更在 Store 顺序器中运行：读取最新快照与观察、在事务外固定物理锚、在事务内重新分类与复核限制、确认目标、生成规范计划与摘要；确认 token 一次性消费并与计划/Profile/Store/代际/操作/目标绑定。提交在同一 BEGIN IMMEDIATE 事务内重读并复核版本、授权、几何、受保护边界与风险域，核对提交者登记版本，收紧授权时经 SQLite 私有事务视图重读全部 Host 风险域并验证屏障与封闭证明，再写 `commits`、`consumption`、`receipt` 并 CAS 推进 rev；回执只存脱敏摘要与主体绑定。Owner 路径提交后再次提交同一已消费 token/请求返回 `capability-used`，按 request id 查询回执返回原回执；直接存储层请求幂等要求规范计划字节一致（含同一 incarnation），带新 incarnation 的再次提交返回 `request-conflict`。旧 generation、旧 lease 主体或旧 nonce 的请求返回 `authority-changed`/`lease-lost`，不写入。`refresh` 只重算分类与发布，不写数据库。

**成员顺序。** 删除或撤销成员后，位置可能不连续。Owner 追加新成员时，在同一事务中按当前工作区的既有顺序依次编号，只更新位置发生变化的成员，再将新成员放到末尾。显式排序复用 `persistOrder`，保留原成员身份与授权代次。

**恢复与越权防护。** 接管时新 Owner 恢复 Store 并在新 gen 下继续；未退役的旧 host_run 标为 `uncertain`，旧连接与旧确认凭证失效。旧代已授予而本代尚未恢复的授权不能直接写：restore 计划以接管时仍在库的 grant incarnation 作为待恢复范围（含可产生附加写的 `inherit`），把规范选择清单写入执行文档，经新一次确认消费后才重新准入；未选项保持锁定，已撤销或目标已变化返回 `revive-target-changed`。风险域登记以 CAS 推进版本；缩域或部分退役按实际移除的路由、版本和绑定校验封印，保留未退役域语义及已结束版本的高水位；ordered-only 域无本地受限路由，退役不要求本地路由封印。收紧提交需要匹配的 barrier 与 blocked 封印，生效期间影响键的准入被阻断，`resume` 依已记录提交或中止基线解除。本层只输出准入权利与拒绝边界，不执行具体 I/O。

**提交回执与高水位。** Registry 事务完成后，Owner 必须成功推进 Identity Index 高水位才能正常确认。若推进失败，保留可查询的原回执并返回 `outcome-unknown`。当前 Owner 停止提供依赖 Store 快照的视图、变更与执行准入，其他请求不携带该提交的请求号。重新选主时按[恢复约束](../target/architecture/storage-v1.md)验证连续提交与历史摘要后才能追平。受管变更与安装迁移在提交应答丢失时还要核对同代管理视图是否已覆盖回执修订，不能仅凭回执报告成功或自动重提。

**迁移与 Profile。** 旧 JSON 以严格只读解码进入 `pending` 记录；导入前须有绑定源摘要的旧写者停止与受控安装证据，`mutate` 事务内导入本地/远端登记并复核摘要，损坏/重复项按索引与源摘要隔离且不部分导入；相同确认只在原摘要下幂等，旧 canonical-key 导入到原拼写并留空墓碑，已撤销授权不被旧副本复活；组合根经 `migrationSource` 提供受控来源。Owner 对 `migrate` 预留整个 Store，在提案、批准与提交时核对源和隔离证明，事务内重读导入行并复算摘要，同步封存、消费与写入回执。高水位以 `identity.sqlite` 中的 Store 绑定与 receipt 链判定，离群/冲突/quarantine 不被当作可回滚。Profile Copy/Rename/Rebind 提供绑定保留、最低权限筛选、连续性计划与旧 epoch 拒绝，由测试与后续 Host 装配调用。

**平台与传输。** POSIX 下 `prepareProtectedStore` 在独立子进程固定 `umask 077` 后创建私有布局，父进程在创建前/后以私有根路径逐段 lstat/打开校验、最终文件 `O_NOFOLLOW` 与 inode 核对，不事后 chmod 补救；外部 owner、宽 ACL、symlink/hardlink、意外 sidecar 或不可证明的私有性均拒绝打开。创建子进程从根目录 fd 逐段 `openat`，以 `mkdirat` 创建缺失目录，核对名字与句柄的 dev/ino 后同步父目录。Linux 检查 default ACL，无法核对时拒绝创建。物理锚在 Darwin 上记录卷 UUID、FileID、canonical、挂载归属与取证能力位；缺失、替换、重命名后重定向或不可证明分别映射 `missing`/`redirected`/`unprovable`。IPC 端点位于私有目录，握手前核验安装密钥与对端内核身份，双方以 32 字节 nonce 与方向标记做规范 transcript 的 HMAC-SHA256 认证，任何帧的 MAC/seq/规范编码失败即关闭通道；受限对端在严格模式下被拒绝，`allowRestricted` 只用于本机测试模式。

## 失败与安全边界

- **失败闭合。** SQLite 打开核对 application id、user_version、DDL 指纹与兼容向量，对象清单只过滤字面 `sqlite_` 前缀；不兼容、缺身份索引、被替换/权限不安全、损坏或对账不一致均拒绝并保留 DB/WAL/SHM 整组；quarantine 不删除 WAL 或伪造空库。恢复只在 Lease 持有者内执行。
- **单写者与 fencing。** 只有内核 Lease 持有者打开 `registry.sqlite`；Lease 与选主进程同寿命，不按超时抢锁。所有写入复核 lease 主体、generation、rev 与绑定 epoch；Follower 没有直接写介质的路径。
- **授权与撤销。** 同物理根可在不同 `WorkspaceKey` 获得相互独立的 grant 与 incarnation；降级、撤销与缺失不因路径相同而扩散到其他工作区。未确认的恢复不开放附加写，未选择项保持锁定，已撤销授权不复活；任何路径变化后不沿用旧 grant 授权新对象。`remote_grant` 的入站选择、提交事务与 SSH 准入均复核 `binding-v1:` 目标结构和记录摘要，缺少绑定证明的旧目标只能重新确认。
- **不等待已准入 I/O。** 实现遵循 ADR-0081：提交路径只做本地事务与判定，不序列化等待已获准入的执行 I/O，不设单槽执行锁，不在每个执行步骤重新请求准入。
- **传输与密钥。** 帧长度先校验后分配，严格拒绝重复键、未知字段、非规范整数、无效 UTF-8 与超限长度；MAC 覆盖方向、序号与正文，seq 缺口、重复请求 id 或重复帧关闭通道。安装密钥只来自受保护文件或调用方显式字节，不进入环境变量、命令行或日志。
- **物理身份与保护创建。** 不信任可被替换的路径证据：旧文件权限/ACL/链接/owner/挂载异常一律拒绝，不以 chmod 修复；无法证明复用安全时标记 `withheld` 或 `unprovable`，不扩大授权。
- **接管与封存。** Owner 在恢复前核对 active 绑定。SQLite 在任期递增前拒绝 Index 任期超前，跨十进制位数的 revision 按数值核验连续回执。登记并发认领时在写事务内核对来源，已导入或封存后拒绝另起操作。存在绑定或高水位时拒绝初始化空 Registry，已有非空 Registry 时拒绝初始化空 Index。快照同事务读取迁移行，普通读取、准入和计划遇未封存记录即拒绝。受控迁移计划仍可封存，直接封存也必须匹配导入游标和隔离摘要，重放同时核对计划与确认摘要。

- **迁移失败隔离。** 损坏旧项、摘要不符或部分导入不宣告成功；未 sealed 的迁移、非退役 host_run、远端登记或已核验物理锚不能通过防迁移导出降级；高水位离群进入 quarantine 而非回滚。
- **资源有界。** Store 请求上限 256、通道挂起与帧大小有界、控制期预算在每次等待/操作前按单调时钟检查；取消与超时区分，未知结果先查回执、不自动重放，也不以回执推断外部目标已发布。上述上限的准入/执行预算在 S6-3/S6-4 验收。

## 兼容性与限制

- **生产入口未替换。** 受控接入仍限私有组合，根包 `exports`、`main/types`、DSH 兼容矩阵保持不变；S6-2 不构成生产启用或发布。
- **平台范围。** Linux 仅尝试 ext4。在同一 mount namespace 以 mount ID 定位设备，核对受信 udev 唯一 UUID、块设备与原路径的完整 export handle。mount ID 不进入持久摘要。缺少这些证据时拒绝。Windows x64 的受保护布局限固定 NTFS 卷。[windows.ts](../../packages/adapters/src/platform/windows.ts) 以当前 SID 的受保护 DACL 创建目录和文件，固定父目录句柄并核验 reparse、链接数及 FileIdInfo。Lease 独占打开已有文件，SQLite 只使用预建介质并检查 sidecar。[NTFS 物理锚](../../packages/adapters/src/platform/ntfs.ts) 要求卷 GUID、完整 FileIdInfo 和可读 USN 日志。仅在日志代际与目标 USN 同时匹配时通过，否则保留不确定状态或拒绝。
- **严格 peer。** 本地 Seatbelt 允许显式测试模式。专用 CI 要求严格同用户认证，按实际运行平台分别取证。
- **管理操作。** Owner 从受控来源重建迁移封存计划。[Profile 计划](../../packages/authority/src/profile-plan.ts)只接受 Owner 本地管理端解析的选择。复制的确认消费和回执在目标 Store，改名与重绑在原 Store。Identity Index 单独按阶段发布，跨库没有原子提交。预留摘要绑定目标及确认，发布前比较预留行。中断后从接收库核对回执。提交前中断须匹配原预留和退出证明、确认没有提交及回执，以新请求重新确认，禁止自动恢复旧 locator。Fork 的预留重试还要求源版本、选择、目标空库、原操作者和状态摘要一致，目标库重启后使用新批准置换预留。旧 Owner 在请求与排队执行时核对 active 绑定。离线[反迁移](../../packages/authority/src/rollback.ts)要求单独的计划与确认，Store 检查运行已退役、迁移已封存，在写入 commit 后同事务落决策、消费和回执。Host UI、生产切换、remote-bind 和 SSH 执行未接线。
- **风险域与退役。** 登记缩小使用范围或移除路由时，`sealed` 必须精确覆盖旧域。退役可通过 `keys` 选择域，剩余域保留原版本，全部结束才记录退役证明。仅含 ordered 路由的域也要提供空本地路由清单的封印。行版本作为持续高水位，重加分配更高版本。未登记 grant/both 域不能取得该工作区准入。实际 DSH 撤防未接线。
- **创建期限制。** POSIX 通过目录 fd 逐段创建，Windows 以受保护 DACL 创建并固定父目录。独立 Lease 和 SQLite 建库也经受保护入口。打开 Store 或 Index 前，在受保护目录内用实际驱动创建独占探测库，检查自动 journal、WAL、SHM，再复核业务库文件组。共享 Index 隔离时禁止把旧快照写回原路径。SQLite 仍按名打开，无法证明介质安全时拒绝。普通工作区文件操作保持原有边界。
- **幂等与证据保留限制。** Owner 提交后重复提交返回 `capability-used`，回执经 request id 查询获得；直接存储层幂等比较规范计划字节，含新 incarnation 的再次提交返回 `request-conflict`。Quarantine 保留采用关闭前后 DB/WAL/SHM 快照恢复，恢复写非原子，部分写失败可能损坏保留证据；测试覆盖正常隔离路径，未注入恢复写失败。
- **回执查询范围。** 回执按 Store/Profile 内 request id 查询，同 Profile 的其他 Host 可在知道 request id 时查询同一 Store 的脱敏回执；回执不存凭证原文，提交 actor 仍记录在 commit 中。该范围需在 S6-4 Host 装配与后续认证中复核是否满足最小可见性。
- **覆盖率分组。** Registry 与 Lease 对应源码按[验证门禁](../development/verification-gates.md)归入 core-auth，保留原生产文件与阈值。
- **测试环境说明。** 组合根与集成测试在本机受限宿主使用显式 `allowRestricted: true` 模式与临时目录，只证明真实 SQLite/进程/Lease/IPC 行为；专用 CI 在三平台以严格同用户模式运行并保留运行记录，两者都不构成产品认证。测试支撑文件不是正式运行登记。
- **依赖对齐。** `adapters` 声明 `@deepseek-ai/node-addon-system@0.1.2` 仅用于平台 Lease；`distribution` 环境分类为 `node`。两者为有限工程 ALIGN，见[实施计划](../plans/completed/2026-12-16-stage-6-authority-storage-plan.md)。
- **已接受阶段与后续。** S6-2 已关闭，见[复核及关闭报告](../reports/2026-12-19-stage-6-authority-closure.md)。正式运行认证仍为 NOT_RUN。

## 代码与验证入口

- 端口：[`packages/application/src/ports.ts`](../../packages/application/src/ports.ts)。
- 存储：[`packages/adapters/src/sqlite.ts`](../../packages/adapters/src/sqlite.ts)；测试 [`tests/integration/sqlite-storage.spec.ts`](../../tests/integration/sqlite-storage.spec.ts)与 [`sqlite-recovery.spec.ts`](../../tests/integration/sqlite-recovery.spec.ts)。
- 平台：[`packages/adapters/src/platform.ts`](../../packages/adapters/src/platform.ts)；测试 [`platform-lease.spec.ts`](../../tests/integration/platform-lease.spec.ts)、[`platform-creation.spec.ts`](../../tests/integration/platform-creation.spec.ts)、[`physical-identity.spec.ts`](../../tests/integration/physical-identity.spec.ts)。
- IPC：[`packages/adapters/src/ipc.ts`](../../packages/adapters/src/ipc.ts)；测试 [`ipc-protocol.spec.ts`](../../tests/integration/ipc-protocol.spec.ts)与 [`ipc-peer-auth.spec.ts`](../../tests/integration/ipc-peer-auth.spec.ts)（12 条；严格正例 1 条在本机受限宿主 `NOT_RUN`，专用 CI 三平台通过）。
- Authority：[`packages/authority/src/owner.ts`](../../packages/authority/src/owner.ts)、[`follower.ts`](../../packages/authority/src/follower.ts)；共享合同 [`tests/contracts/authority.spec.ts`](../../tests/contracts/authority.spec.ts)、真实适配集成 [`tests/integration/authority-owner.spec.ts`](../../tests/integration/authority-owner.spec.ts)、独立进程 [`tests/e2e/authority-process.e2e.ts`](../../tests/e2e/authority-process.e2e.ts)。
- 迁移与 Profile：[`legacy-json.ts`](../../packages/authority/src/legacy-json.ts)、[`migration.ts`](../../packages/authority/src/migration.ts)、[`profile.ts`](../../packages/authority/src/profile.ts)；测试 [`tests/contracts/migration.spec.ts`](../../tests/contracts/migration.spec.ts)、[`tests/integration/migration.spec.ts`](../../tests/integration/migration.spec.ts)、[`profile-identity.spec.ts`](../../tests/integration/profile-identity.spec.ts)。
- 组合根：[`packages/distribution/src/bootstrap.ts`](../../packages/distribution/src/bootstrap.ts)；测试 [`tests/integration/authority-facade.spec.ts`](../../tests/integration/authority-facade.spec.ts)。
- 在 S6-2 受测提交上复现阶段退出时运行 `node scripts/check-stage-exit.mjs --stage S6-2`。CI 的 [Authority 车道](../../.github/workflows/authority-runtime.yml)逐项核对三平台正例及跨进程接管并保留运行记录。
- 覆盖率按 [coverage-thresholds.mjs](../../scripts/lib/coverage-thresholds.mjs) 核验。
