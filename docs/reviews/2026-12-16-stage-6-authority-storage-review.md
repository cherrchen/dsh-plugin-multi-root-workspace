---
schema: 1
id: review-2026-12-16-stage-6-authority-storage-review
type: review
status: recorded
lang: zh
date: 2026-12-16
baseline: 30325321104978135583b4d66024e04bf389832b
result: pass-with-limitations
---

# Stage 6 S6-2 Authority 与存储独立复核

## 范围与结论

本复核为 S6-2（Authority 与存储）独立复核，Reviewer 不隶属工作包，全程只读，仅新增本文件。输入：[S6-2 计划](../plans/completed/2026-12-16-stage-6-authority-storage-plan.md)、冻结目标 [storage-v1](../target/architecture/storage-v1.md)、[core-v1](../target/architecture/core-v1.md)、[ports-v1](../target/architecture/ports-v1.md)、[integration-v1](../target/architecture/integration-v1.md)、[behavior-v1](../target/contracts/behavior-v1.md)、ADR-0061/0068/0069/0071/0081/0082；工作树未提交的 `packages/adapters/src/{sqlite,platform,ipc}*`、`packages/authority/src/*`、`packages/distribution/src/bootstrap.ts`、`packages/application/src/ports.ts` 与 `tests/{contracts,integration,e2e,support}`；证据治理脚本/数据/测试与 ALIGN（adapters `@deepseek-ai/node-addon-system@0.1.2`、distribution `node` 环境、koffi 宿主加载）。入口基线 `30325321104978135583b4d66024e04bf389832b`，冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d` 未变。

方法：逐行阅读存储 schema/codec/store/identity、Owner/Follower/protocol/plans/references/queue/admission/restore、legacy-json/migration/profile、IPC protocol/crypto/native/channel/transport、platform lease/creation/ACL/Darwin physical identity 与 bootstrap；逐表比对 DDL 与 storage-v1；核对事务/不变量/恢复/高水位、确认与引用绑定、ADR-0081、IPC MAC/seq/握手/peer 认证、创建期权限、迁移/Profile 状态机；核查测试是否使用真实 SQLite/Unix 套接字/`flock`/APFS/ACL 并区分 shared-logic 与运行义务；独立运行聚焦测试、显式阶段退出、日常回归、验收/证据/导入/工作区门禁与 S6-1 回归；重算 1,218 映射、96 条 S6-2 到期映射、6 条新增、448 条下游、定级修正与分母；确认冻结目标/ADR 零改动。复核期间将全部发现送达 Lead，对其整改逐项复跑验证。

**结论：PASS WITH LIMITATIONS（代码行为层面），0 项未关闭阻断级或重大代码/测试缺陷。** 复核推动修复 1 项阻断（高水位回滚校验未接入 Owner 恢复）、1 项高优先缺陷（未知更高版本库在兼容检查前被切换 WAL）、2 项中优先缺陷（`PhysicalIdentity.compare` 非增量签名偏离、接管 e2e 弱断言）及 2 项低优先问题（dispose/start 与 dispose/connect 竞态、`committedPlans` 无界）；发现编号与阶段报告“独立复核与整改”表一致。2 项高优先范围/锚定缺口（部分缩域与部分退役、创建期目录 fd 锚定）与 4 项低优先边界（ordered-only 退役、quarantine 快照回写、迁移/Profile 模块级确认、readMigrationRecord 写锁成本）已登记为 S6-2 限制；生产接入前须补齐或由维护者书面接受。F-12 文档卫生已修复并复跑通过（计划 24,517 字节、架构计数 21/9/26/147、报告 23,193 字节且无占位符、报告 remote 定级修正数更正为 14，`check-docs`/`check-docs-format`/`check-agents` 全通过）。F-13 全量合并覆盖率 `NOT_RUN` 已在报告门禁表如实记录。本地 Darwin/Seatbelt 结果不构成平台认证：严格 peer 正例、Linux/Windows 真实平台、全量合并覆盖率与同提交 CI `gate` 为 `NOT_RUN`；`acceptance:evidence`/`matrix` 保持 `NOT_RUN`、`certification: false`；S6-2 未获维护者接受，未关闭阶段，未启动 S6-3，未替换生产入口。

## 发现

| ID | 严重度 | 状态 | 结论 |
| --- | --- | --- | --- |
| F-01 | 阻塞 | 已修复 | 高水位回滚校验未接入 Owner 启动/恢复 |
| F-02 | 重大 | 已修复 | 未知更高 `user_version` 库在兼容检查前被切换 WAL |
| F-03 | 重大 | 已记录限制 | 部分缩域/部分退役与旧域版本高水位未实现 |
| F-04 | 重大 | 已修复（文档）+限制 | 平台/物理身份范围表述过强；创建期未实现受信目录 fd 锚定 |
| F-05 | 重大 | 已修复 | `PhysicalIdentity.compare` 冻结签名被改为 `PhysicalAnchor` |
| F-06 | 重大 | 已修复 | 接管 e2e 允许旧 Follower 写入成功分支 |
| F-07 | 轻微 | 已记录限制 | ordered-only 域退役不要求本地路由封印 |
| F-08 | 轻微 | 已修复 | 幂等与“重复请求返回原回执”表述不准确 |
| F-09 | 轻微 | 已记录限制 | quarantine 保留为关闭前后快照回写、非原子 |
| F-10 | 轻微 | 已修复 | start/connect 与 dispose 竞态；`committedPlans` 无界 |
| F-11 | 轻微 | 已记录限制 | 迁移/Profile 确认与证据为模块级输入；`readMigrationRecord` 借写事务读取 |
| F-12 | 轻微 | 已修复 | 计划/报告/架构/门禁/计数均已修复 |
| F-13 | 观察 | 已记录（NOT_RUN） | 全量合并覆盖率未完成；专项 branches 低于全局阈值 |

**F-01（阻塞，已修复）** 初态 `verifyHighWater`（`migration.ts:1680`）仅测试调用；`store.ts:2285-2293` 仅在 registry 缺失时查高水位存在；`owner.ts:2473-2533` 恢复（gen+1）→重建→旧 host_run 标 `uncertain`→监听，未校验高水位。回滚库仍可打开并服务，下一次提交先成功落库再在 `advanceHighWater` 失败（`owner.ts:1773-1781`）返回 `outcome-unknown`，违反 storage-v1“高水位超前、同 revision 摘要冲突、已绑定 Store 缺库或索引丢失均隔离”。修复：`owner.ts:15,2521-2532` 在恢复/重建后、标 `uncertain`/监听前调用 `verifyHighWater`，`high-water-write-failed` 映射 `outcome-unknown`，隔离时释放 Store/Lease；新增 Owner 级真实 SQLite 回归 `authority-owner.spec.ts:539-592`（回滚 rev-0 registry、identity 保留 rev-1 高水位→启动拒绝且 `meta.phase='quarantine'`）。复跑 9/9、stage exit 147/147 通过。

**F-02（重大，已修复）** 初态 `openPrivateDatabase` 在核对 `application_id`/`user_version`/DDL 前执行 `configureConnectionPragmas`（WAL/FULL），会把未知更高版本或外部库持久切到 WAL 并生成 sidecar，违反“未知更高版本不开写”。修复：`identity.ts:507-577` 先只读标识/版本/DDL，核对通过后才配置持久 pragma；回归 `sqlite-storage.spec.ts:335-355`（DELETE 模式、`user_version=2`→`store-incompatible`，无 `-wal/-shm`、字节不变、仍为 delete）。复跑 21/21 通过。

**F-03（重大，已记录限制）** storage-v1 迁移表要求“缩域或 retired……仅清已证域”“部分退役保留其余域及版本……缩域后保留旧域版本高水位”。实现 `planRegistration` 对缩域/移除路由/缩小 use 直接 `retirement-required`（`admission.ts:200-216`），`planRetirement` 清空全部 `domains` 并置 `retired`（`admission.ts:262-316`），无部分退役或按域版本高水位；测试命名为 “retirement-required shrink”，属有意简化。计划、架构 `49,72`、报告 `120` 已登记且不宣称支持；须在 S6-3/S6-4 前补齐或由维护者接受。

**F-04（重大，文档已修复+限制登记）** 初态架构页称 Linux/Windows“存储/Lease/IPC/物理身份路径已实现但未运行”，而 `createPhysicalIdentity` 在非 Darwin 返回 `capability-missing`（`darwin.ts:727-748`、`platform/shared.ts:151-166`），Windows IPC 返回 `native-unavailable`；已改为物理身份仅 Darwin、Linux/Windows 物理身份未实现、Linux POSIX Lease/创建与 IPC 已实现未运行、Windows 未实现。创建期：冻结 storage-v1 要求“受信目录 fd 逐段 no-follow、`mkdirat 0700`、打开前后句柄核对”，实现为子进程 `umask 077`＋路径 `lstat`/`realpath`＋最终文件 `O_CREAT|O_EXCL|O_NOFOLLOW` 与 inode/mode/nlink/uid/ACL 复核（`protected-store.ts:302-463,488-729`；SQLite 侧 `identity.ts:234-260,470-590` 亦为路径校验），未实现 fd 链 `mkdirat/openat`，同 UID 替换祖先目录的 TOCTOU 窗口未关闭；原“以 fd 逐段复核”表述已改为限制登记（架构 `49,53,73`、报告 `121`），生产切换前补齐或由维护者接受。

**F-05（重大，已修复）** 初态 `ports.ts:287` 将冻结 ports-v1:93 的 `compare(fd:Anchored, recorded:Hash)` 改为 `recorded: PhysicalAnchor`，是 `ports.ts` 唯一非增量变更且无 ALIGN 记录；S6-1 154/154 通过说明契约测试未捕获。修复：`ports.ts:288-297` 恢复冻结 `compare(fd, recorded: Hash)`，新增增量可选 `compareAnchor?(fd, recorded: PhysicalAnchor)`；`use-cases.ts:630` 提供 `physicalAnchorDigest`；`owner.ts:594-596` 优先 `compareAnchor`、缺失时以摘要回退 `compare`；`darwin.ts:804-880` 同时实现两者，摘要比较含 proof 方法字段；`physical-identity.spec.ts:112-115` 断言冻结签名 `same/changed`。复跑 `physical-identity` 9/9、S6-1 154/154 通过。遗留观察：`compare` 摘要回退对非 Darwin/降级适配器只能证明摘要相等，证明字段一致性由 `compareAnchor` 承担，文档已说明。

**F-06（重大，已修复）** 初态 `authority-process.e2e.ts:245-255` 标题/报告称“旧 Follower 写入被拒”，但 `if (stale.ok) { expect(after.length).toBeLessThanOrEqual(3) }` 允许成功写入分支通过；该用例是唯一真实进程级旧代 fencing 证据。修复：`authority-process.e2e.ts:253-260` 严格断言 `stale.ok === false`、错误码属 `authority-changed|authority-disconnected|authority-unavailable|unknown-outcome`、接管后成员数保持 2；另将命令写入遇 `EPIPE` 映射为拒绝而非未处理异常（`:59-60`）。复跑 e2e 3/3 通过。

**F-07（轻微，已记录限制）** `planRetirement` 对无 local 路由的域跳过封印（`admission.ts:287-295`），`verifyClosingForCommit` 仅要求本地路由域（`admission.ts:596-640`）；架构已说明 ordered-only 域无受控本地执行、由调用/barrier 顺序约束。若后续为 ordered 引入本地消费须同步要求封印。

**F-08（轻微，已修复）** Owner 提交成功后丢弃 plan/token，重复 submit 返回 `capability-used`（回执用 receipt 查询）；直接存储重放仅当重新提交完全相同 `commits.plan` 字节（含 incarnation 效果）时返回旧回执，否则 `request-conflict`（`store.ts:1977-1997`、`owner.ts:1727-1750`、`plans.ts:241-254`）。报告/架构已改为准确表述。

**F-09（轻微，已记录限制）** `closeDatabasePreservingGroup`（`identity.ts:330-360`）关闭前快照 DB/WAL/SHM、关闭后回写；`writeSync` 未处理部分写、回写非原子，也用于不兼容/损坏打开失败路径；已报告登记。隔离后不被服务重开，影响限取证与人工恢复；建议后续不触发 checkpoint 的只读保留或原子暂存。

**F-10（轻微，已修复）** 初态：`owner.dispose` 可在 `doStart` 等待 Lease/打开/恢复/高水位/监听期间返回，随后 doStart 仍安装 listener/store/lease；`follower.dispose` 不等待 `f.connecting`；`o.committedPlans` 无界增长。修复：`owner.ts:2573-2576` 在安装资源前检查 `o.disposing`，`owner.ts:2621-2630` dispose 先等待在飞 `startPromise`；`follower.ts:736-746` dispose 等待 `f.connecting`，`follower.ts:680-683` 附加后见 dispose 即销毁通道；`owner.ts:1782-1786` `committedPlans` 上限 `MAX_COMMITTED_PLANS=4096`（`:181`）最旧淘汰，回执仍在 SQLite。复跑全量聚焦测试通过（报告记录相关 43/43）。

**F-11（轻微，已记录限制）** `advanceMigration`（`migration.ts:744-763,1168,1355`）、`copyProfile`（`profile.ts:187,675-697`）、rename/rebind（`:1075-1093`）绑定调用方给出的 plan/token/选择摘要/退出与连续性证据/旧写者隔离证据，未校验其来自 Owner 交互确认与单次 token；Owner 对 `fork/rebind/migrate/remote-bind` 返回 `capability-unsupported`。报告 `:125` 已记未接线，但须明确 CD-A04 可信交互确认在这些操作上未端到端验证，接线时与 Owner 确认/token 消费打通并补真实旅程。另：`readMigrationRecord`（`migration.ts:981-990`）借 `store.mutate`（BEGIN IMMEDIATE＋不变量扫描）读取迁移行，属写锁/开销观察，不影响正确性。

**F-12（轻微，已修复）文档卫生与门禁** 修复复核：报告 23,193 字节、H2 顺序为范围与结论/验证环境/结果与证据/限制与未验证项/后续事项且无占位符，补入独立复核表；计划 24,517 字节（≤24,576），额外 H2 改为 `### 执行记录`，复核链接修正为 `../../reviews/...`；架构页 `:84,87,88,90` 已更新为 21/9/26/147；报告 `:35,:95` 的 remote 定级修正数已更正为 14（3+4+3+4）；`check-docs` 0 errors、`check-docs-format` 通过 308 份文档、`check-agents` 通过。

**F-13（观察，已记录为 NOT_RUN）** 全量 `run-tests.mjs --coverage` 因环境挂起未完成（报告 `:62` 明确记为 NOT_RUN）；专项 lines 79.22%/statements 71.52%/functions 86.12%/branches 62.92%，branches 低于全局 64%（follower 26.0%、protocol 36.1%、references 54.9% 为主要缺口）；未降阈值或排除文件；`coverage:check` 通过（新包仅入全局分母）。应保留 NOT_RUN 或完成合并运行，不得写成覆盖率门禁通过；若要求新包进更严格分组，在 S6-3 前单独 ALIGN。

## 证据与复现

环境：Darwin arm64（macOS 15.8）、Node `v24.22.3`、`node:sqlite`、APFS 临时目录、Seatbelt 受限会话（`sandbox_check(self)≠0`）。以下为 Reviewer 在整改后独立复跑的结果。

| 命令 | 结果 |
| --- | --- |
| `node node_modules/vitest/vitest.mjs run <14 个 S6-2 测试文件>` | 14 files、199 passed、1 skipped（严格 peer 正例）、0 failed |
| `node scripts/check-stage-exit.mjs --stage S6-2` | PASS；shared-logic 18/18；runtime 12/12、147/147 tests；mappings 96/96、additions 6/6、pending 0；downstream 448（S6-3 118、S6-4 114、S6-5 175、S6-6 41）；evidence NOT_RUN、certification=false；mappings 1218、additions 10、cases 287 |
| `node scripts/check-entry-migration.mjs` | PASS；stage=S6-1、mode=daily-regression、current=S6-2、candidate-stage-exit=NOT_RUN；1218/10/287 |
| `node scripts/check-acceptance.mjs` | PASS；shards 5、cases 287、obligations 228、covered 228；deltas 21、invariants 77、requirements 86、engineering 6、vor 25、x 13；OK |
| `node scripts/check-acceptance-evidence.mjs` | PASS（未运行）；NOT_RUN、certification=false、0/287、acceptedByClass 全 0 |
| `node --test tests/check-acceptance.test.mjs tests/acceptance-evidence.test.mjs tests/acceptance-matrix.test.mjs tests/entry-migration.test.mjs` | 90/90 passed（含缺参/错误阶段/未来阶段/未到期映射/缺入口/失败义务/共享逻辑冒充/默认门禁替代等负向用例） |
| `node node_modules/vitest/vitest.mjs run tests/contracts/domain.spec.ts tests/contracts/application.spec.ts` | 154/154 passed（S6-1 回归） |
| `node scripts/check-import-graph.mjs`；`node scripts/check-workspace.mjs` | PASS；360 源文件，无新增环/unresolved/静态 SSH/optional-peer 泄漏；8 私有包、exports/依赖方向、外部依赖 pin 与根 pin 一致、distribution=node、koffi 仅宿主加载 |
| `node scripts/check-coverage-map.mjs` | PASS；360 文件分类，core-auth 20 等组未变 |
| `node scripts/check-docs.mjs`；`check-agents.mjs`；`check-docs-format.mjs` | docs 0 errors、agents budget passed；format 通过 308 份文档（108 legacy skipped）；计划 24,517 字节、报告 23,193 字节 |
| `git diff --name-only docs/target docs/decisions`；`git diff --check` | 空；冻结目标与 ADR 正文零改动；无空白错误 |
| 独立数据脚本 | S6-2 dueAssertions 18 条全 shared-logic；runtime 12 项 147 测试；requiredEntries 10 条存在；additions 6；mappings 96/96 migrated；修正 23+2→S6-3、3+4+3+4=14→S6-5；分母 287/228/19/15 未变；evidence/matrix NOT_RUN/false |

真实性与责任分离：`contracts/authority.spec.ts` 26 条用内存 fake（shared-logic 单列，不充当 Authority/平台证据）；其余集成/e2e 使用真实 SQLite/Unix 套接字/`flock`/APFS/ACL/子进程；`sqlite-recovery.spec.ts:451-538` 以真实 `RLIMIT_FSIZE` 触发 COMMIT 失败并验证 `outcome-unknown`、隔离与重开对账；`platform-lease.spec.ts:209-252` 真实 SIGSTOP 保锁不超时；`platform-creation.spec.ts:374-418` 真实 `chmod +a` ACL 拒绝；`authority-process.e2e.ts` 真实独立进程；严格正例 1 条 `NOT_RUN` 且未列入 runtimeObligations；未发现 mock/共享逻辑冒充运行证据。`tests/support/authority-host.ts` 仅替换 Host 内存上下文，仍驱动真实 bootstrap/SQLite/Lease/传输。

## 限制

- 仅本地 Darwin/Seatbelt 工作树；同提交 CI `gate`、Linux/Windows 真实运行、严格非受限 peer 正例、全量合并覆盖率未运行/未完成（NOT_RUN），不得据此宣称平台认证。
- 已登记限制：部分缩域/部分退役与旧域版本高水位（F-03）；创建期残余 TOCTOU（F-04）；ordered-only 域退役无本地封印（F-07）；隔离取证组回写非原子（F-09）；迁移/Profile 确认与证据为模块级输入（F-11）；F-13 全量覆盖率 NOT_RUN。
- 本层只输出准入权利与拒绝边界，不执行 DSH 文件/进程效果；Owner 对 `fork/rebind/migrate/remote-bind` 与 SSH `Env` 返回 `capability-unsupported`；Copy/Rename/Rebind 与迁移以独立模块经真实 SQLite 测试；barrier/blocked/resume 为内存态；未接入生产入口。
- `acceptance:evidence`/`matrix` 保持 `NOT_RUN`、`certification: false`；阶段报告为候选，`stage-6.json` 的 `current`/`accepted` 未改，未推送/发布/启动 S6-3。
- 全量合并覆盖率（F-13）未完成，专项 branches 低于全局阈值；报告已如实记为 NOT_RUN，不得以专项子集替代全量覆盖结论。

## 处置与复核

复核于 2026-12-16 11:43 CST 前后完成首轮发现、送达 Lead 并逐项复核整改；Lead 已修复全部阻断/重大代码与测试缺陷并登记其余缺口。状态与关闭条件：

| 发现 | 处置 | 复核/关闭条件 |
| --- | --- | --- |
| F-01 | 已修复 | `owner.ts:2521-2532`＋回归 `authority-owner.spec.ts:539`；stage exit 147/147、9/9 通过 |
| F-02 | 已修复 | `identity.ts:507-577`＋回归 `sqlite-storage.spec.ts:335`；21/21 通过 |
| F-03 | 已记录限制 | 计划/架构/报告登记；生产接入前补齐或维护者书面接受，移除相反表述 |
| F-04 | 文档修复+限制 | 非 Darwin 范围改为未实现/未运行；创建期 TOCTOU 登记；生产切换前补齐或接受 |
| F-05 | 已修复 | 冻结 `compare(fd, Hash)` 恢复＋增量 `compareAnchor`；Owner 锚优先/摘要回退；`physical-identity` 9/9、S6-1 154/154 |
| F-06 | 已修复 | e2e 严格断言旧 Follower 写入被拒且成员数 2；e2e 3/3 通过（EPIPE 待处理） |
| F-07/F-09/F-11 | 已记录限制 | 架构/报告已登记；ordered 本地消费、取证回写、Owner 确认/token 接线在后续阶段补齐 |
| F-08 | 已修复 | 报告/架构准确描述重复 submit→`capability-used`、receipt 查原回执与直接重放条件 |
| F-10 | 已修复 | Owner dispose 等待在飞 start 并拒装资源；Follower dispose 等待 connect；`committedPlans` 上限 4096；复跑聚焦测试通过 |
| F-12 | 已修复 | 计划 24,517、报告 23,193、架构 21/9/26/147、链接与 remote 计数（14）修正；docs/format/agents 全通过 |
| F-13 | 已记录 | 报告门禁表记为 NOT_RUN（环境限制），未降阈值；不得声称覆盖率门禁通过 |

F-12 门禁修复与 F-13 登记均已完成；结论为“代码、测试与证据行为通过，0 项未关闭阻断级，文档门禁全部通过，剩余仅已登记限制与 NOT_RUN 项”。维护者签认前须以修复后的同提交工作树复跑 `check-stage-exit --stage S6-2`、聚焦 14 文件、S6-1 回归、`check-docs`/`check-docs-format`/`check-agents`、`workspace:check`/`imports:check` 与 `git diff --check`，并核对 F-12/F-13 最终状态；超出上述范围应重新复核。Reviewer 未修改生产代码、测试或验收数据，仅新增并更新本文件，未 commit/push/tag/release。
