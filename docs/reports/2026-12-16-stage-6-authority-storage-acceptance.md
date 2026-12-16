---
schema: 1
id: report-2026-12-16-stage-6-authority-storage-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-16
baseline: 30325321104978135583b4d66024e04bf389832b
result: pass-with-limitations
---

# Stage 6 S6-2 Authority 与存储阶段验收报告（候选）

## 范围与结论

**S6-2 Authority 与存储的候选实现与本地阶段验证通过（PASS WITH LIMITATIONS），尚未取得维护者验收，不构成阶段关闭或生产启用。** 基线为 S6-2 Entry `30325321104978135583b4d66024e04bf389832b`；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d` 与历史签认树 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e` 不变，287 条用例、228 项义务、19 个认证目标、25 项 VOR 与 X01–X13 保持不变。

交付覆盖 S6-2-PRE（证据身份、责任分离、显式阶段退出、到期矩阵）与 S6-2A–F：`packages/adapters` 的真实 SQLite、平台 Lease/保护创建/物理身份与 `mrw-authority/2` IPC；`packages/authority` 的 Owner、Follower、队列/计划/确认/恢复/风险域/准入、迁移与 Profile 基础；`packages/distribution/src/bootstrap.ts` 组合根；`packages/application/src/ports.ts` 的 S6-2 端口。现有 `src/` 生产入口、根包发布面与默认关闭状态未替换；未启动 S6-3。

本地显式阶段退出 `node scripts/check-stage-exit.mjs --stage S6-2` 通过：shared-logic 18/18、真实 runtime obligations 12/12（147 条测试）、96/96 到期映射、6/6 新增入口；S6-2 pending 归零，448 条剩余映射按 S6-3/S6-4/S6-5/S6-6 保留。**同提交 CI `gate` 未本地运行（NOT_RUN）**；`acceptance:evidence`/`acceptance:matrix` 保持 `NOT_RUN`、`certification: false`；本地通过不替代 CI 与维护者验收。独立复核见[2026-12-16 S6-2 独立复核](../reviews/2026-12-16-stage-6-authority-storage-review.md)。

## 验证环境

- 基线/入口：S6-2 Entry `30325321104978135583b4d66024e04bf389832b`；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d`；历史签认树 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`；工作树 HEAD 为文档交接提交 `93639235666825b91b263a48ad4c708016987d8a`，候选提交以该 HEAD 为父提交并包含本报告，未推送（提交 SHA 由 git 记录，不在报告内自引用）。
- 分支 `feat/refactor-authority-storage`；Darwin arm64（macOS 15.8）、Node `v24.22.3`、SQLite 3.54.1（`node:sqlite`）、APFS 临时目录；受 Seatbelt 限制的代理会话（`sandbox_check(self)≠0`）。
- 兼容基线：DSH 开发 pin `0.2.3-alpha.4`；`compat:check` 通过（29 本地 / 8 SSH / 14 Auto Review 与安装树一致）；未修改冻结目标、历史 ADR 正文、根发布 exports 或兼容矩阵。

## 结果与证据

### S6-2-PRE 工程治理

- **实际提交与树绑定**：`acceptance-evidence.mjs` 要求运行登记绑定真实 Git 提交对象（存在、40 位小写、无歧义、类型 commit）与实际树身份；源码运行以 `runtime.testedTree === git rev-parse <testedCommit>^{tree}` 校验，制品另核对 `artifactSourceCommit/Tree`；错树、伪造、缺失、跨提交/跨制品拼接拒绝；`specCommit` 绑定、失败历史与重试保留。
- **责任分离**：运行记录必须声明 `verificationClass`（`shared-logic`/`authority-runtime`/`execution-runtime`/`host-runtime`/`artifact-runtime`）；shared-logic 单列，不计入 `acceptedCases`/`coveredCases`/`coveredCombinations`，不得升级为 Authority、IPC 或平台证据。
- **门禁分离**：`check-entry-migration.mjs` 保持日常回归（`stage=S6-1`、`mode=daily-regression`、`current=S6-2`、`candidate-stage-exit=NOT_RUN`）并拒绝 `--stage`；新增 `check-stage-exit.mjs` 只接受显式 `--stage` 且须等于 `current`，实际执行 shared-logic due 断言与真实运行义务，不写运行证据、不生成认证；负向测试覆盖缺参、已验收/未来/未知阶段、未到期映射、缺入口/测试、失败运行义务、共享逻辑冒充运行义务、默认门禁替代阶段退出等 `node --test` 90 条通过。
- **到期矩阵**：`entry-migration.json` 保留 1,218 条历史映射与全部用例关联；`src/registry-operation.ts`（23）与 `src/profile-isolation.ts`（2）修正为 S6-3，`src/remote/{plane,manifest,capabilities,ssh-environment}.ts`（14）修正为 S6-5；96 条 S6-2 pending 映射落到目标入口与测试（69 条带测试路径、27 条显式 `not-applicable`，测试名 `unresolved`，不虚报标题）；S6-2 声明 10 必需入口、18 due 断言、12 运行义务与证据要求，新增 6 条无历史来源入口。`task-registry.json` 95 任务、0 error、4 既有 warning；`stage-6-engineering-foundation.md` 已同步。

### S6-2A–F 实现与证据

- **SQLite（A）**：按 `storage-v1` 实现 13 张冻结表、application id/user_version/DDL 指纹/兼容向量；单连接 `node:sqlite`（WAL、`synchronous=FULL`、外键、`trusted_schema=OFF`、`temp_store=MEMORY`）。打开时先核对身份/版本/DDL 再启用 WAL 等持久 pragma（未知更高版本或外来库不切换日志模式、不产生 sidecar）；BEGIN IMMEDIATE 提交内复核 gen/rev/phase/owner/nonce、跨表不变量与约束，CAS 推进 rev；回执只存脱敏摘要/actor/digest；重复 request 幂等、token 重放拒绝；恢复执行 `quick_check`/`foreign_key_check`/对账，损坏或对账失败 quarantine 并保留 DB/WAL/SHM，真实磁盘 I/O 失败返回 `outcome-unknown`。验证：`sqlite-storage.spec.ts` 21 条 + `sqlite-recovery.spec.ts` 13 条通过。专项覆盖率：lines 87.2/statements 78.8/functions 96.8/branches 70.1%。
- **Authority（B）**：Owner 先取 Lease 再开 Store、恢复并递增 gen；Store 顺序器支持同主根 FIFO、多键原子预留、不相交键并行、重入拒绝、一致读与排空；计划/摘要、绑定确认凭证一次性消费、请求幂等、旧代 `authority-changed`、结果未知查回执；Owner 自用与 Follower 共用 `AuthorityControlFacade`；VOR-04 同物理根跨 `WorkspaceKey` 独立 grant/incarnation 经真实 SQLite 行级验证；refresh 不写库。接管路径调用 `verifyHighWater`，高水位超前/摘要冲突/缺记录/未连续追赶即隔离拒绝启动，写失败映射 `outcome-unknown`（真实 SQLite 回滚回归通过）。restore 以接管时库内 incarnation 为范围（含 `inherit`）、规范选择清单入执行文档、确认消费后才准入，未选锁定、撤销/变化返回 `revive-target-changed`；风险域 CAS 推进，缩域以 `retirement-required` 要求整域退役封印（部分缩域限制见下）；收紧提交需匹配 barrier/blocked 封印并恢复；遵循 ADR-0081（不逐步骤准入、不设单槽锁、不等待已准入 I/O）。验证：`authority.spec.ts` 26（shared-logic，单列）、`authority-owner.spec.ts` 9、`authority-process.e2e.ts` 3。
- **IPC/Follower（C）**：`mrw-authority/2` 4 字节大端长度 + 32 字节方向 MAC、严格 UTF-8 规范 JSON、封闭操作表、seq 递增/缺口断开、请求/应答绑定 Profile/Store/epoch/generation/hostRun/连接、有界 peers/pending/帧；端点由 Store 派生、socket 0600/目录 0700、不替换存活监听、dispose 只删自绑 inode；Darwin audit token + `sandbox_check_by_audit_token` 实名认证，双向 nonce/方向标记/HMAC-SHA256 transcript、HKDF 域分离，安装密钥不读 env/argv；Follower 不开库、惰性绑定与引用翻译、断连围栏、重连新握手、旧代/迟到应答丢弃、不自动重放。独立进程 e2e 验证旧 Follower 写入被严格拒绝（Store 保持 2 行）、新 Follower 可继续。验证：`ipc-protocol.spec.ts` 20 + `ipc-peer-auth.spec.ts` 12（11 通过/1 跳过）+ e2e 3 + facade 5。
- **迁移/Profile（D）**：旧 JSON 严格只读解码（拒绝重复键、未知字段、非规范整数、`__proto__` 等），三字段授权映射单一枚举；损坏/重复行按索引与源摘要隔离、不部分导入；canonical-key 一次性导入原拼写并留空墓碑；`migration` 状态机（pending/imported/sealed/conflict）、源摘要与旧写者隔离证据、冲突/篡改/失败回滚、撤销不复活、高水位离群不按回滚、四维回滚兼容判定与显式确认防迁移导出；Profile Copy（最低权限、不复制远端/运行时凭证、未确认降只读、确认绑定源 rev+选择摘要）、Rename/Rebind（连续性计划、epoch 单调、旧 epoch/连接拒绝、冲突、崩溃收敛）。验证：`migration.spec.ts` 26（shared-logic）+ 集成 18 + `profile-identity.spec.ts` 7。
- **平台/物理身份（E）**：真实内核 `flock`（单持有者、inode 0600 稳定不删、SIGKILL 释放、SIGSTOP 不抢锁、Windows/跨平台 `capability-missing`）；保护创建以子进程 `umask 077`、私有根路径逐段校验、独占创建与最终文件 `O_NOFOLLOW`/inode 复核，拒绝外部 owner、宽 ACL（真实 `chmod +a`）、链接、意外文件/部分布局/危险祖先，不事后 chmod（dirfd 逐段限制见下）；Darwin 物理身份核对卷 UUID/FileID/canonical/挂载/PATH_FROM_ID，稳定同锚、重命名/替换/重定向/删除分别为 changed/root-missing/missing，beneath 拒绝逃逸/链接/分隔符；冻结 `PhysicalIdentity.compare(fd, recorded: Hash)` 保留，附加 `compareAnchor(fd, PhysicalAnchor)` 做证据方法感知比较，Owner 优先使用；Linux/Windows 物理身份未实现。验证：`platform-lease` 14 + `platform-creation` 17 + `physical-identity` 9。专项覆盖率：platform lines 81.6/branches 68.3%，IPC lines 76.9/branches 59.2%，bootstrap lines 88.5/branches 61.9%。
- **集成（F）**：`startAuthorityHost` 先准备受保护布局、Lease、物理身份与传输，Owner 失败为 `registry-contended` 时仅以 Follower 附加（绝不打开 DB）；Owner 自用与 Follower 共用业务入口执行增删根、访问、别名/排序/Skills、确认/提交/回执、恢复、风险域/barrier 与准入；`authorityStorePaths` 统一 `protectedStorePaths`。验证：`authority-facade.spec.ts` 5 + e2e 3。

### ALIGN

1. **adapters 外部依赖**：`workspace-boundaries.json` 为 adapters 增加 `externalDependencies: ["@deepseek-ai/node-addon-system"]`，`workspace-graph.mjs`/`check-workspace.mjs` 校验精确等于根 pin `0.1.2`；`packages/adapters/package.json` 与 `pnpm-lock.yaml` 同步；不新增外部依赖/公共 exports/发布面；Koffi 仍宿主提供并惰性加载。
2. **distribution 环境分类**：`distribution` 从 `universal` 修正为 `node`（组合根引入 node-only 包），`check-workspace` 期待值同步；`client` 仍空边界，待 S6-4/S6-6 按环境拆分。两项不降低门禁，`workspace-boundaries.spec.ts` 18 条通过。

### 验证门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 显式 S6-2 阶段退出 | `node scripts/check-stage-exit.mjs --stage S6-2` | **PASS**：shared 18/18；runtime 12/12、147/147 tests；mappings 96/96、additions 6/6；evidence NOT_RUN；certification=false |
| 日常迁移回归 | `node scripts/check-entry-migration.mjs` | PASS：stage=S6-1、daily-regression、current=S6-2、candidate-stage-exit=NOT_RUN；mappings 1218、additions 10、cases 287 |
| 验收登记/自检 | `node scripts/check-acceptance.mjs`；`node --test tests/check-acceptance.test.mjs tests/acceptance-evidence.test.mjs tests/acceptance-matrix.test.mjs tests/entry-migration.test.mjs` | PASS：5 shards/287 cases/228 obligations covered=228；90/90 |
| 证据/矩阵 | `node scripts/check-acceptance-evidence.mjs`；`node scripts/check-acceptance-matrix.mjs` | PASS（保持未运行）：NOT_RUN、certification=false、0/287；cases 287/targets 19/expansions 6150 |
| S6-2 专项测试 | `node node_modules/vitest/vitest.mjs run <14 个 S6-2 测试文件>` | PASS：14 files、199 passed、1 skipped（严格 peer 正例 NOT_RUN）、0 failed |
| 专项覆盖率 | 同上 + `--coverage`（include：authority src、adapters sqlite/platform/ipc、bootstrap） | 实测 lines 79.22/statements 71.52/functions 86.12/branches 62.92%；未降低或豁免阈值 |
| 覆盖率分类 | `node scripts/check-coverage-map.mjs` | PASS：360 文件分类；新包仅入全局分母，未加入既有安全专项组 |
| 全量覆盖率 | `DSH_PROCESS_CLEANUP=0 node scripts/run-tests.mjs --coverage` | **NOT_RUN（环境限制）**：unit 组写入 222 临时文件后自 11:18 起无进展、>18 分钟挂起，已终止；未取得合并结果，未改阈值 |
| 构建/类型 | `DSH_PROCESS_CLEANUP=0 node scripts/build-workspace.mjs`；`DSH_PROCESS_CLEANUP=0 node scripts/typecheck.mjs` | PASS：8 私有包 build+typecheck；host/client tsconfig 通过 |
| 边界/导入图 | `node scripts/check-workspace.mjs`；`node scripts/check-import-graph.mjs` | PASS：8 包、冻结 exports/依赖方向/外部 pin；360 源文件无新增运行时环/unresolved/静态 SSH/optional peer |
| Lint | `node node_modules/oxlint/bin/oxlint packages/adapters/src packages/authority/src packages/distribution/src packages/application/src tests/contracts tests/integration tests/e2e tests/support scripts` | PASS：0 warnings、0 errors（227 files） |
| 资源/兼容 | `node scripts/check-engineering-registry.mjs`；`node scripts/check-dsh-compat.mjs` | PASS：95 tasks、0 error、4 既有 warning；pin/allowlist/安装树一致 |
| S6-1 回归/边界 | `node node_modules/vitest/vitest.mjs run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts tests/workspace-boundaries.spec.ts tests/engineering/coverage-map.spec.ts` | PASS：4 files、177 tests |
| 文档/空白 | `node scripts/check-docs.mjs`；`check-docs-format.mjs`；`check-agents.mjs`；`git diff --check` | PASS：0 errors；格式通过；AGENTS 预算通过；diff 干净 |
| 同提交 CI gate | GitHub Actions `gate`（releases+verify+node26） | **NOT_RUN**：本地无 CI；需提交后由维护者运行；本报告不把本地通过写成 CI 通过 |

环境说明：受限 Seatbelt 会话中 `spawn-child` 的进程组清理依赖 `ps`/信号返回 `EPERM`，构建/类型编排以 `DSH_PROCESS_CLEANUP=0` 关闭残留清理运行；测试 fixture 自行清理子进程。`tests/engineering/{gate-foundation,engineering-resource-policy}.spec.ts` 的进程监督器用例在该环境因 `spawn EPERM` 失败，与阶段改动无关。

### 独立复核与整改

独立 Reviewer 只读复核存储、Authority、IPC、平台、迁移/Profile、证据门禁与 S6-1 回归并运行聚焦测试；完整记录见[独立复核](../reviews/2026-12-16-stage-6-authority-storage-review.md)。发现与处置：

| 编号 | 级别 | 发现与处置 |
| --- | --- | --- |
| F-01 | 阻塞 | Owner 接管未调用 `verifyHighWater`，回滚库可在高水位超前时打开写入 → **已修复**：`doStart` 恢复/重建后调用，写失败映射 `outcome-unknown`；真实 SQLite 回滚回归（rev0 快照+rev1 高水位）验证拒绝启动并置 quarantine；`authority-owner` 9/9 |
| F-02 | 重大 | 先启用 WAL 等持久 pragma 再检查高版本，可能写入未知更高版本库 → **已修复**：身份/版本/DDL 检查先于持久 pragma；损坏库探测归 `store-corrupt`；DELETE 模式高版本回归（无 sidecar、字节/日志模式不变）；`sqlite-storage` 21/21 |
| F-03 | 重大 | 部分缩域/部分退役与已退役域版本高水位未实现 → **登记限制**：保留整域退役与 `retirement-required`，计划/架构/报告明确记录，不宣称支持；待后续补齐或维护者接受 |
| F-04 | 重大 | 平台/物理身份范围表述过强；保护创建非 dirfd 逐段遍历 → **文档已精确+限制登记**：Darwin 实现、Linux POSIX/IPC 已实现未运行、Linux/Windows 物理身份与 Windows Lease/创建未实现、Windows IPC 未实现；创建期 TOCTOU 残余风险登记为限制，生产切换前补齐或维护者接受 |
| F-05 | 重大 | `PhysicalIdentity.compare` 冻结签名 `recorded: Hash` 被改为 `PhysicalAnchor` → **已修复**：恢复冻结 `compare(fd, Hash)`（锚身份摘要），新增 additive `compareAnchor(fd, PhysicalAnchor)`；Owner 优先 compareAnchor、摘要回退；`physical-identity` 9/9 含冻结签名断言 |
| F-06 | 重大 | 接管 e2e 对旧 Follower 写入保留“成功但 ≤3 行”弱分支 → **已修复**：严格断言 `stale.ok === false`、错误码属 fencing 集合、Store 保持 2 行；EPIPE 映射拒绝；e2e 3/3 无 unhandled error |
| F-07 | 轻微 | ordered-only 域退役不要求本地路由封印 → **记录设计**：无本地受限路由，仅受调用/barrier 顺序约束 |
| F-08 | 轻微 | 幂等/回执描述过度 → **已修正**：Owner 重复提交返回 `capability-used`，查回执返原回执；直接存储层幂等需规范计划字节一致（含 incarnation），否则 `request-conflict` |
| F-09 | 轻微 | quarantine 保留为关闭前后快照恢复、非原子 → **登记限制**，未注入恢复写失败 |
| F-10 | 轻微 | start/connect 与 dispose 竞态可能泄漏句柄；`committedPlans` 无界 → **已修复**：Owner dispose 等待在飞 start 并在 disposing 时拒装资源；Follower dispose 等待 connect，doConnect 见 dispose 即销毁通道；committedPlans 上限 4096（最旧淘汰，回执仍在 SQLite）；相关测试 43/43 |
| F-11 | 轻微 | 迁移/Profile 确认为模块级 API，未接入 Owner 可信交互/token 消费（CD-A04 端到端未运行） → **登记限制**：明确模块级证据与未接线范围，生产切换前接入 Owner 校验；`readMigrationRecord` 借 `mutate` 读取属写锁成本观察，不影响正确性 |

### 入口迁移与到期矩阵

- `entry-migration.json`：1,218 条历史 mappings 保留（已迁移 96、S6-2 pending 0、总计 pending 448）；10 条 additions（S6-1 4 + S6-2 6：authority `./owner`/`./follower`，adapters `./sqlite`/`./platform`/`./ipc`，distribution `./bootstrap`）。
- 96 条 S6-2 映射：`src/registry.ts`(56)、`src/authority/protocol.ts`(10)、`src/registry-lease*`(9)、`src/compat/authority-storage.ts`(6)、`src/authority/recovery.ts`(5)、`src/authority/native.ts`(6)、`src/authority/native-win32.ts`(4)，指向对应目标入口；69 条带测试路径并显式 `testNameStatus: unresolved`，27 条留待后续阶段执行/装配/制品用例而 `not-applicable`。
- 责任修正保持：`src/registry-operation.ts`+`src/profile-isolation.ts`→S6-3（25）；`src/remote/{plane,manifest,capabilities,ssh-environment}.ts`→S6-5（14）。S6-2 关闭只解决映射与阶段退出，`acceptance:evidence` 仍 `0/287`，matrix 全部 `NOT_RUN`。

## 限制与未验证项

- **平台覆盖**：真实运行均在 Darwin arm64（APFS/真实 `flock`/Unix 域套接字/Darwin 物理身份）。Linux POSIX Lease/保护创建与 `SO_PEERCRED/SO_PEERPIDFD` IPC 已实现未运行（`NOT_RUN`）；Linux 物理身份与 Windows Lease/创建/物理身份未实现，返回 `capability-missing`（`NOT_RUN`）；Windows named pipe 未实现（`native-unavailable`，`NOT_RUN`）。不降级、不模拟。
- **严格 peer 正例**：受限宿主下严格非受限同用户正向认证被跳过（1 skipped，`NOT_RUN`），未列入运行义务；受限对端拒绝、真实子进程（显式 `allowRestricted: true` 测试模式）、MAC/seq/过载/超时/密钥负向实际通过；非受限 CI/终端须复核。
- **受限环境**：`spawn-child` 清理 `EPERM`，构建/类型以 `DSH_PROCESS_CLEANUP=0` 运行；SIGSTOP 采用行为证据（暂停期间 stdin 未处理、租约仍占）而非 `ps`；全量 `run-tests --coverage` 因环境挂起未完成（`NOT_RUN`）；`tests/engineering` 2 个进程监督器用例因环境失败，与改动无关。
- **风险域缩域/部分退役**：仅支持整域登记、变更、整域退役；缩域/移除路由/缩小使用范围返回 `retirement-required`，部分缩域/部分退役与已退役域版本高水位未实现；ordered-only 域退役无本地路由封印。不宣称缩域支持。
- **创建期目录锚定**：采用子进程 `umask 077`、私有根路径逐段校验、独占创建与最终文件 `O_NOFOLLOW`/inode 复核；未实现受信目录 fd 逐段 `mkdirat/openat`，祖先替换 TOCTOU 窗口未完全关闭，生产切换前须补齐或维护者接受。
- **未接线/端到端**：Owner 对 `fork/rebind/migrate/remote-bind` 与 SSH `Env` 返回 `capability-unsupported`；Profile Copy/Rename/Rebind 与迁移为模块级 API，由调用方提供计划/token/隔离或连续性证据，未接入 Owner 可信交互/token 消费（CD-A04 端到端未运行）；完整旧 Host 受控安装/旧写者隔离真实旅程与高水位写失败注入留待后续；S6-3 执行、S6-4 Host、S6-5 远端、S6-6 制品/四维回退未开始。
- **幂等/证据保留/回执**：Owner 重复提交返回 `capability-used`；直接存储层幂等需规范计划字节一致，含新 incarnation 再提交返回 `request-conflict`；`committedPlans` 上限 4096，最旧淘汰后回执仍可经 SQLite 查询；quarantine 快照恢复非原子，写失败未注入。回执按 Store/Profile 内 request id 可查，同 Profile 其他 Host 知悉 id 时可读脱敏回执（actor 记于 commit）；barrier 为内存态，接管后清空且未退役 host_run 标 `uncertain`；受保护创建/ACL/外部 owner/非 APFS/卷重挂等 Darwin 分支因本机权限或环境保持 `NOT_RUN`。
- **覆盖率**：新私有包未加入既有 `core-auth` 专项分组（90/88/90/78 未变）；只入全局分母，专项组合 branches 62.92% 略低于全局 64%，follower 26.0%、protocol 36.1%、references 54.9% 最低；未降低阈值或豁免文件；全量合并覆盖率因环境未完成（`NOT_RUN`）。
- **验收状态**：本报告为候选记录；S6-2 未获维护者接受，`stage-6.json` 的 `current`/`accepted` 未改；未推送/发布/启动 S6-3；同提交 CI gate、维护者裁决及可能要求的缩域/创建锚定/覆盖率/端到端补齐仍待完成。`acceptance:evidence`/`matrix` 保持 `NOT_RUN`、`certification: false`；矩阵展开数按 S6-1 修正后口径 6,150（历史 18,640 为修正前口径；cases 287、targets 19、VOR 25、X01–X13 不变）。

## 后续事项

1. 维护者审阅候选报告、代码与复核记录；经授权后推送本地候选提交并运行同提交 CI `gate`，以该记录固定 S6-2 验收；本报告不代替该步骤。
2. 生产入口切换前补齐或明确接受：部分缩域/部分退役与旧版本高水位、dirfd 逐段创建/校验、迁移/Profile 的 Owner 可信交互/token 接线、非 Darwin 平台实现与严格 peer 正例复核。
3. 若要求新私有包纳入严格专项覆盖率分组，先在 S6-3 前补齐 follower/protocol/references 缺口并单独提交分组 ALIGN；不降低既有阈值或缩减分母。
4. S6-2 被接受并更新 `stage-6.json` 前不启动 S6-3、不替换生产入口、不修改冻结目标或历史 ADR 正文；S6-3 起依次实现执行适配、Host 生命周期/生产装配、远端业务与 S6-6 认证/制品，继续遵守 ADR-0081 与证据分离规则。
