---
schema: 1
id: report-2026-12-18-stage-6-authority-final-remediation
type: report
status: recorded
lang: zh
date: 2026-12-18
baseline: 2276a1c6670396890003f09a47713aada4597e77
result: pass-with-limitations
---

# S6-2 最终整改验收补充报告

## 范围与结论

**技术整改结论为 PASS WITH LIMITATIONS：最终整改候选 `2276a1c6670396890003f09a47713aada4597e77` 通过本轮同提交自动门禁，建议维护者据此验收 S6-2，并保留正式运行认证为 `NOT_RUN`。** 完整 CI [50321420647](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50321420647) 的 41 个作业全部成功，`gate` 验证 116 个镜像×精确版本结果、3 个平台安全结果和同提交 Authority 结果；专用 Authority Runtime [50321403758](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50321403758) 三平台通过；显式 S6-2 阶段退出为 `PASS`（156 项运行测试，0 失败）。本次未更改 `stage-6.json` 的 `current`/`accepted`，未合并 `main`、未启动 S6-3、未发布制品。

本次从[交接报告](./2026-12-16-stage-6-authority-remediation.md)接续，保留[原验收记录](./2026-12-16-stage-6-authority-storage-acceptance.md)与[独立复核](../reviews/2026-12-16-stage-6-authority-storage-review.md)。分支为 `feat/refactor-authority-storage`。整改入口 `23ce6d052a129e91331fdae4556178b4be1639b1`，交接时远端与本地均为 `034c64b3177632b22678bdf994b116060bfe945c`，树 `a6228976c7542570e1d4fb01fa6e3b961b5ce90e`，工作树干净。接续工作集中于 Handoff 未验证边界、重启/真实事务/并发/故障路径、覆盖率分组随迁和同提交运行证据，未重新实现此前已通过的模块，也未重做已经解决的原生路径夹具实验。

受测实施候选为 `2276a1c6670396890003f09a47713aada4597e77`，树 `90f247ba450119495b8713eed945aeb2421a4f60`。完整 CI 与专用运行均指向该提交。本报告、索引以及计划和架构的最终状态文字是在该候选之后提交的纯文档增量，可用 `git diff --name-only 2276a1c6..HEAD` 核对；没有用文档提交替换受测代码证据。未替换生产入口，未推进 accepted、合并或发布。

## 验证环境

本地 macOS arm64、Node 24.22.3、pnpm 11.25.0，工程验证在允许监督子进程的环境串行运行。专用运行使用 GitHub Actions 的 Linux x64、macOS arm64 与 Windows x64 及 Node 24.22.3。DSH 重构基线为 0.2.2-rc.5。仓库既有开发 pin 为 0.2.3-alpha.4，兼容矩阵保持原值。完整矩阵的各版本与 Node 环境以对应作业记录为准。

## 结果与证据

### 历史检查点

下表数字为通过数 / 跳过数，仅限对应提交的 Authority Runtime。保留 [49781245375](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49781245375) 的重复 UUID 及 [49781626939](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49781626939) 的 Windows 非规范拼写失败。未重做已通过的原生路径夹具修复，路径、Peer 和身份拒绝规则保持严格。

| 受测提交与运行 | Linux | macOS | Windows | 观察范围 |
| --- | --- | --- | --- | --- |
| [034c64b3 · 49782503939](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/49782503939) | 109 / 10 | 117 / 2 | 8 / 0 | 已核三份日志和附件。NTFS、命名管道、Lease、ext4、APFS 正例 |
| [7aa636a8 · 50245273138](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50245273138) | 110 / 10 | 117 / 3 | 10 / 0 | 新增受限令牌、junction、大小写、USN、重挂与重复 UUID |
| [fe5d8eed · 50291076140](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50291076140) | 121 / 10 | 128 / 3 | 19 / 0 | SQLite、回执与进程监督。Windows 早退的测试不计为直接子进程清理证明 |
| [e3d981d8 · 50292642189](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50292642189) | 125 / 10 | 132 / 3 | 19 / 0 | 专用通过；同提交完整 CI 50292642200 取消，未作为通过证据 |
| [2276a1c6 · 50321403758](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50321403758) | 126 / 10 | 133 / 3 | 20 / 0 | 最终候选；完整 CI 50321420647 同时通过 |

此外，`f1a0f902` 的专用运行 `50294563742` 通过；其完整 CI `50295072227` 失败，失败原因和修复记录见下文。`50292642200` 是已取消的完整 CI，不能作为通过证据。

### R01–R08 与复核处置

沿用交接前的 Win32 句柄、内核 Lease、Peer、目录 fd、部分退役和 Owner 确认接线。实现边界由[架构说明](../architecture/authority-storage.md)维护。以下按观察对象列出本轮增量。

| 工作项 | 处置与提交 | 可复核结果及限制 |
| --- | --- | --- |
| R01 | `7aa636a8`、`2276a1c6`，Windows 令牌、DACL、管道与独占 Lease | 实际受限令牌被拒，普通令牌可打开的私有文件在受限身份下写入打开报拒绝访问。双端核验后完成往返。持锁子进程阻止竞争，退出后重新获取 |
| R02 | `7aa636a8`、`2276a1c6`，ACC-CORE-051–053 | APFS 目录句柄、NTFS 完整身份及 USN、ext4 export handle。NTFS 覆盖 junction、大小写变化、原名恢复后连续性不足和删除重建。Linux 在私有挂载命名空间重挂同一临时卷并独立采样，重复 UUID 拒绝，权限不足不报缺失。未证明任意卷或任意设备迁移 |
| R03 | `fe5d8eed`、`e3d981d8`、`2276a1c6`，ACC-CORE-014/019/020 | 独立 Lease 和 SQLite 共用受保护创建。用实际驱动探测 journal/WAL/SHM。POSIX 在 000、022、077 下核对两库首开、恢复、重开时的 uid、0600、单链接和关闭清理。Windows 在两代恢复时检查真实两库 WAL/SHM 及安全描述符。SQLite 按名打开边界保留 |
| R04 | `fe5d8eed`，Owner、admission 与真实 SQLite | 提交前后核对 active 绑定、Host 身份和登记版本。部分退役与准入排序，保留域继续有效。重启拒绝旧登记和被重加域旧版本，较新版本登记后才重新准入。未执行 DSH 工具 |
| R05 | `fe5d8eed`、`e3d981d8`、`2276a1c6`，ACC-CORE-004/005/063 | 退出及连续性、摘要、目标和确认绑定。真实 SQLite 触发器在提交前或 Index 发布时中断，分别验证重新确认与按回执恢复。空及非空 Fork 只写一次。迁移与反迁移独立确认，事务内写消费、决策及回执，重开核对。接收库提交与 Index 发布分步完成，未声称跨库原子性或外部写出成功 |
| R06 | `fe5d8eed`、`e3d981d8`，专项随迁与拒绝测试 | 加入 Follower、协议、SQLite、IPC 和共享平台保护。跨分片帧读取回归发现偏移错误并修复。分组合并数据见下文 |
| R07 | `7aa636a8` 至 `2276a1c6`，显式阶段退出及原生观察 | [阶段登记](../../scripts/acceptance/stage-6.json)关联到期义务、平台、测试文件、具名断言和冻结断言摘要。运行时检查实际结果须唯一且 passed，分别记录原生观察和正式用例覆盖 |
| R08 | `fe5d8eed`、`e3d981d8`、`2276a1c6`，Job Object 与进程监督 | 正常退出、退出码 7、真实退出码 124 和超时分别检查后代 PID 消失。直接命令和 shell 受监督。启动期取消、执行中取消由监督进程收尾，根进程退出码不代表回收成功 |

原复核 F-01/02/05/06/08/10/12 的修复保留。原 F-03 的部分缩域、部分退役与版本高水位由后续 R04 实现并验证；原 F-04 的目录 fd 创建和三平台实现由 R01/R03 补齐，SQLite 仍按名打开，无法证明介质安全时拒绝；原 F-11 的迁移/Profile 确认与 Owner 消费接线由 R05 补齐，完整 Host 旅程仍留待后续阶段；原 F-13 由 R06 的干净覆盖率车道补齐。F-07 的 ordered-only 域没有本地受限路由，F-09 的隔离快照回写仍非原子，均继续登记为限制。接续期间的独立 Reviewer 只读复查指出独立创建入口、截断前身份检查、共享 Index 回写覆盖并发提交及 Windows sidecar 丢失风险；这些已在 `fe5d8eed` 统一保护入口、先核验对象再截断并停止共享 Index 原位回写。Reviewer 还复核了登记连续性、实时绑定、预留与回执；针对 `f1a0f902` 修复的 Fork 提交前恢复路径和 Windows 入 Job 前取消，复查未发现新增阻断项。复核为只读检查；Fork 夹具重开目标库时源 Owner 仍存活，启动期取消未精确截停在 StartSuspended 与 Assign 两次系统调用之间，未恢复执行的进程在该窗口仅有代码审查依据。最终候选 `2276a1c6` 未改产品实现，只调整 CI、测试夹具与文档。

### 最终候选的完整 CI 与原生证据

完整 CI [50321420647](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50321420647) 的 `headSha` 为 `2276a1c6670396890003f09a47713aada4597e77`，41 个作业全部成功。`gate` 作业确认 `authority` 结果成功，验证 116 个镜像×精确版本结果（4 个镜像 × 29 个 DSH 版本）和 3 个 platform safety 结果；release 基础门禁覆盖 `lint`、`docs:check`、`compat:check`、`resources:check`、`workspace:check/build`、`acceptance:check/test/evidence/migration/matrix`、`coverage:check` 与静态资源治理。verify 车道覆盖 Node 22.19.0、24.9.0、24.22.3；Linux 覆盖率车道从干净 checkout 使用独立临时 ext4 卷执行 `test:coverage`。Node 26.13.1 车道执行 `imports:check`、`typecheck`、`build`、`test` 和 `smoke`。专用运行 [50321403758](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50321403758) 的 `windows`、`posix (ubuntu-latest)`、`posix (macos-latest)` 三个作业全部成功。

专用运行附件为 Linux `17236563398`、macOS `17236638736`、Windows `17237748189`；完整 CI 内同提交 `authority` 调用附件为 Linux `17237619180`、macOS `17238262478`、Windows `17237217694`。两组附件均保留至 2027-03-18。逐份核对 artifact SHA-256、`identity.txt` 的 commit/tree、运行时 `[platform,arch,node]`、Vitest JSON、`native-observations.json`；macOS 另含 `stage-exit.json`。Linux x64 / v24.22.3 为 126 通过 / 10 跳过，macOS arm64 / v24.22.3 为 133 / 3，Windows x64 / v24.22.3 为 20 / 0；注册的原生观察分别为 17 / 16 / 10，6 个进程生命周期标题均通过，macOS 阶段退出动态测试 156 项、0 失败。

Linux 的 10 条跳过来自 8 条 APFS 物理身份用例、1 条 Darwin ACL 用例和 1 条 Darwin 受限子进程内核认证拒绝用例；macOS 的 3 条跳过为非 Darwin Authority 拒绝夹具 1 条和 Linux ext4 专项 2 条；Windows 无跳过。跳过未计入通过或认证，未在其他平台补计。复现时在候选提交以 `pnpm install --frozen-lockfile` 安装，按[专用工作流](../../.github/workflows/authority-runtime.yml)配置真实权限、Linux 临时 ext4 卷与 `DSH_NATIVE_AUTHORITY=1`，核对上述文件、artifact 摘要和具名测试。专用运行附件 SHA-256 为 Linux `sha256:39287cc6a7c761675940095fca34e359947503f44056f63f1c017f43795fb97c`、macOS `sha256:e96b8b25919de62509872c2fd4eb11eb26d87601b65bd3d2d3a61767f5f29560`、Windows `sha256:055e060b7d81a372f0f7c40405eb0078f172b6423eb9409e7fe3701b0e8aa63a`；完整 CI 对应附件为 `sha256:d6db2a628c9462355291d1afc7f7f23280e5ac54ab8d3b3783a5cf70f801cfbb`、`sha256:5df484ccfab08eb2ad943be7fdd7da615c8e56ac359f4f05d2a2eafc66614b7f`、`sha256:bebed54b4cf75d40671c1644b4683d6213fbef4e337e24a848820d232d2f2dc0`。

### 覆盖率与工程门禁

交接时 unit 失败的诊断值和沙箱进程退出超时见交接报告。正常进程监督下 resource-governance 13/13 通过。`fe5d8eed` 四组通过后 Core Auth 语句仅 12760/14578（87.53%），未过门槛。补测迁移失败、确认和恢复后，`e3d981d8` 本地 Global 为 79.86/75.59/78.48/70.83%，Core Auth 为 92.60/88.48/95.40/83.39%。下表单独记录最终候选。

`50295072227` 的失败由本次 `2276a1c6` 修复：Linux 覆盖率车道此前未挂载 ext4，使 Authority Owner/Facade 跳过并令 Core Auth 语句降至 87.61%；Windows 默认组所有者生成的 sidecar 被私有性拒绝，测试期望与真实介质不一致，冷启动 Git 夹具又超过 10 秒钩子。候选在覆盖率车道挂载临时 ext4 并传入夹具根、先验证默认所有者拒绝再用当前用户所有者走正例、给夹具 30 秒预算；未调整阈值、路径、身份、Peer 或断言。

覆盖率为四组真实 hit counts 合并后的结果；下表同时保留交接诊断和本地历史检查点，最终候选以同提交 Linux 覆盖率车道为准。

| 来源 | Global L/S/F/B | Core Auth L/S/F/B |
| --- | --- | --- |
| 交接诊断（当次 unit 失败，不可计为正式通过） | 77.89 / 72.95 / 77.83 / 67.85 | 92.52 / 88.68 / 94.61 / 84.02 |
| `e3d981d8` 本地干净四组合并 | 79.86 / 75.59 / 78.48 / 70.83 | 92.60 / 88.48 / 95.40 / 83.39 |
| `f1a0f902` 本地干净四组合并 | 79.88 / 75.60 / 78.48 / 70.87 | 92.63 / 88.47 / 95.40 / 83.47 |
| `2276a1c6` 同提交 Linux 覆盖率车道 | 80.88 / 76.52 / 79.54 / 71.72 | 92.65 / 88.45 / 95.56 / 83.43 |

Global 阈值为 74/70/73/64，Core Auth 阈值为 90/88/90/78；最终候选全部达标。安全专项组共有 46 个文件，包含原有核心授权文件及随迁的 Authority、Follower、Protocol、SQLite、IPC 与平台保护文件；未加入无关分母、未新增排除项、未降低阈值。源码清单和未执行文件计零规则保持，`all: true` 下未加载文件按零命中进入分母。源码清单为 366 个生产文件，其中 360 个进入计量；6 个既有明确非覆盖文件（Windows 专属入口、独立进程 broker 与上游 reviewer 源码）保持原名单和理由。资源治理 `acceptedBudgets` 仍为空，资源基线和策略文件未变；静态门禁通过，动态资源预算未接受。

本地首轮整链在 `e3d981d8` 的 smoke 旅程中失败。诊断得到受限 shell 内 Git 的 `missing config key GIT_CONFIG_KEY_0`，环境传入计数且键已过滤。仅从本地验证命令环境移除 `GIT_CONFIG_COUNT`，原旅程 98/98 通过。未修改产品沙箱、Git 配置文件或旅程断言。

同提交完整 CI 与本地定向检查共同覆盖最终候选。完整 CI 的 release 基础门禁和 verify/Node 26 车道执行并通过 `pnpm lint`、`pnpm typecheck`、`pnpm build`、`pnpm compat:check`、`pnpm imports:check`、`pnpm workspace:check`、`pnpm workspace:build`、`pnpm resources:check`、`pnpm resources:gate -- --static`、`pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:evidence`、`pnpm acceptance:migration`、`pnpm acceptance:matrix`、`pnpm coverage:check`、`pnpm test`、`pnpm test:coverage`、`pnpm smoke` 和 `pnpm docs:check`。最终候选本地复跑 `pnpm lint`、`pnpm docs:check`、`pnpm acceptance:test`、`node scripts/check-stage-exit.mjs --stage S6-2 --json` 与 `git diff --check` 均通过；`pnpm typecheck` 在本机以 `DSH_PROCESS_CLEANUP=0` 通过，原因是当前 DSH 沙箱禁止执行 `/bin/ps`。本地 `pnpm verify:all` 在 `f1a0f902` 的干净工作树通过（337 秒；为排除宿主注入且缺少键的 `GIT_CONFIG_COUNT`，仅在本地验证进程环境移除该无效变量）；最终候选 `2276a1c6` 相对该提交只改 CI、测试夹具和文档，同提交 CI 已重新执行相应测试和更完整的矩阵。`f1a0f902` 的完整 CI 失败运行 `50295072227` 已保留并修复，不作为通过证据。

### 阶段退出与正式用例

最终候选的显式阶段退出结果为 `status: PASS`、`stage: S6-2`、`current: S6-2`、`certification: false`。到期历史映射 96/96、新增映射 6/6；shared-logic 断言 18/18；运行义务 12 项、156 个测试、0 失败；原生注册要求 Linux 17 / macOS 16 / Windows 10 条观察。下游 448 条映射保持 pending（S6-3 118、S6-4 114、S6-5 175、S6-6 41）。同一结果保存在专用运行的 macOS 附件 `stage-exit.json`。正式运行证据仍为 `acceptance:evidence` `NOT_RUN`、0/287、`certification: false`；`node scripts/check-stage-exit.mjs --stage S6-2 --json`（本地）与 macOS 附件一致。

相对于 S6-2 Entry Baseline `30325321104978135583b4d66024e04bf389832b`，`docs/target`、`docs/decisions`、验收冻结文件及资源基线没有差异；冻结目标、历史 ADR 正文和 287 条验收用例均未被本次候选改写。集合约束仍是 15 份冻结目标、287 条用例、228 项义务、19 个认证目标、25 项 VOR 与 X01–X13；1,218 条历史映射保持完整。

## 限制与未验证项

正式运行登记仍为 NOT_RUN，0/287，certification 为 false。[现行模型](../../scripts/acceptance/model.json)与[证据校验](../../scripts/lib/acceptance-evidence.mjs)要求每个实际轴单值且可证明，包括 Host、制品、版本、后端和架构。上述 Node 源码测试未运行对应 DSH Host 和制品，也未生成覆盖完整用例全部断言的独立事件包。测试断言、工作流摘要、进程 PID 与独立读库可核实局部事实，不能替代这些证据。未合成 Host、制品、认证结果或 Reviewer 签字。

本地最终候选未重跑依赖进程监督的 `pnpm verify:all` 和 `pnpm test:coverage`：本会话 DSH 沙箱禁止执行 `/bin/ps`，使进程监督用例无法完成。最终候选由同提交 CI 的 Linux 覆盖率车道与完整门禁覆盖；`f1a0f902` 的本地 `verify:all` 与 `test:coverage` 已通过，最终候选相对该提交未改产品代码。

## 后续事项

**验收建议与 S6-3 Readiness。** 建议维护者复核本报告、独立复核记录与同提交 CI 证据后，接受 S6-2 最终整改并判定 PASS WITH LIMITATIONS；在维护者更新 `stage-6.json` 前不启动 S6-3。S6-3 的技术前提包括本候选已具备的 Authority、存储、Lease、IPC 与平台保护基础，但流程前提仍是 S6-2 的正式签认，因此当前为条件性就绪。进入 S6-3 后仍需完成实际 DSH 执行封闭与生产适配；不得把本阶段的源码与平台测试视为 S6-3 已实现。

若维护者要求在 S6-2 将上述源码实测写入正式运行索引，最小 ALIGN 建议仅为 authority-runtime 的源码实测定义独立的无 Host、无制品适用范围，保留提交与树、独立事件、负向效果、保留期和复现要求，禁止计入产品覆盖或认证。未修改冻结模型或批准该变更。若要求完整用例证据，须补齐实际环境和观察后再登记。

既有下游映射保持 pending。S6-3 负责实际执行封闭，S6-4 负责 Host 生命周期和交互装配，S6-5 负责远端等业务接线，S6-6 负责旧安装隔离、完整制品与认证矩阵。以上分工不消除本阶段尚缺的证据。
