---
schema: 1
id: report-2026-12-19-stage-6-execution-adapter-acceptance
type: report
status: recorded
lang: zh
date: 2026-12-19
baseline: 21ee18ee93c36c6242cbfd3dafb4b80c9534ab76
result: pass-with-limitations
---

# Stage 6 S6-3 执行适配阶段验收报告（候选）

## 范围与结论

**S6-3 执行适配的候选实现与本地阶段验证通过（PASS WITH LIMITATIONS），尚未取得维护者验收，不构成阶段关闭、生产启用或正式产品认证。** 入口基线为 S6-2 正式关闭提交 `develop@21ee18ee93c36c6242cbfd3dafb4b80c9534ab76`；冻结目标 `b8b6cc95108d5e6431540e040065c4886e457d2d`、历史签认树 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`、DSH 重构对照 `0.2.2-rc.5` 与开发 pin `0.2.3-alpha.4` 均保持不变。287 条验收用例、228 项义务、19 个认证目标、25 项 VOR 与 X01–X13 分母未缩减。

本阶段交付 `packages/execution`：Native 方案 A（X02）、Enhanced 双 Provider 与内核方言（X03–X08 文件效果、X09–X13 进程/Agent PTY/PTC 围栏）以及 `withOperation`/CD-A09 时序。S6-3-PRE 完成冻结目标与 ADR-0057–0083 有效链核对、118 条 S6-3 到期迁移映射、4 条新增入口、28 条 shared-logic 到期断言、4 项运行义务（26 条运行测试）、证据要求与路线图同步；S6-3 与 S6-4 的边界明确为“每入口执行适配”与“Host 生命周期/组合装配/生产接线”的职责分离。现有 `src/` 生产入口、根包发布面、兼容矩阵与默认关闭状态未被替换。

本地显式阶段退出 `pnpm acceptance:stage-exit --stage S6-3` 通过：shared-logic 28/28；运行义务 4/4、26/26 条测试通过；到期映射 118/118、新增入口 4/4；下游 330 条 pending 映射保持 `NOT_RUN`（S6-4 114、S6-5 175、S6-6 41）。`acceptance:evidence` 与 `acceptance:matrix` 保持 `NOT_RUN`、`certification: false`、覆盖 0/287。同提交完整 CI `gate` 在候选提交 `b167b9e9a9b0e95e168a9633f2c11b21f2e8ee59` 的 [GitHub Actions run 50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153) 通过（attempt 2，41 个作业全部成功，含 Node 26、三平台 platform safety、Authority runtime 与 `gate`）；本地通过不替代维护者验收。

## 验证环境

- 本机：Darwin arm64（macOS 15.x）、Node `v24.22.3`、pnpm `11.25.0`；工作分支 `feat/refactor-execution-adapter`。入口基线 `21ee18ee93c36c6242cbfd3dafb4b80c9534ab76`；受测候选提交 `b167b9e9a9b0e95e168a9633f2c11b21f2e8ee59`，同提交 CI run [50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153) attempt 2。
- 冻结输入：15 份 `docs/target` 冻结目标、ADR-0057–0083 有效修订链（ADR-0078/0080 保持 superseded）、Stage 5F 验收登记（287/228/19/25）与 Stage 5E 冻结范围。
- 目标版本对照：DSH `0.2.2-rc.5`（重构对照，未修改开发 pin `0.2.3-alpha.4`）；根包与兼容矩阵未修改。
- 平台观察：本机 macOS 真实 Seatbelt 路径已执行；Linux bwrap 与 Windows ACL 平台条件用例由同一候选提交的 Linux/Windows CI 车道实际执行并通过；本机因平台条件跳过，不以本机结果外推。

## 结果与证据

### S6-3-PRE 与治理

- **冻结目标与 ADR 链**：核对 `docs/target/architecture/` 13 份与 `docs/target/contracts/` 2 份冻结目标及 ADR-0057–0083 状态；有效链以 ADR-0077/0079/0081/0082/0083 等 accepted 决定为准，ADR-0078/0080 作为 superseded 历史保留，未修改任何冻结目标或历史 ADR 正文。
- **阶段计划与过期状态**：新增 [S6-3 实施计划](../plans/completed/2026-12-19-stage-6-execution-adapter-plan.md)，更新 [Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md) 与[当前路线图](../roadmap/current.md)，修正 RM-0021 仍写“S6-2 尚未启动”的遗漏；S6-2 关闭提交固定为 `21ee18ee`。
- **迁移与新增入口**：[`scripts/acceptance/entry-migration.json`](../../scripts/acceptance/entry-migration.json) 保留 1,218 条历史映射与 14 条 additions（S6-1 4 + S6-2 6 + S6-3 4）；118 条 S6-3 pending 映射全部迁移到 `packages/execution` 目标入口与测试路径，覆盖 `src/fs.ts`、`src/registry-operation.ts`、`src/sandbox.ts`、`src/dialects.ts`、`src/process-fence.ts`、`src/compat/process-entrypoints.ts`、`src/compat/tool-context.ts`、`src/profile-isolation.ts` 及 Windows 相关来源。
- **阶段退出登记**：[`scripts/acceptance/stage-6.json`](../../scripts/acceptance/stage-6.json) 的 S6-3 声明 7 对必需入口/测试、28 条 shared-logic due 断言、4 项运行义务（26 条测试）、4 条平台原生观察与 `execution-runtime`/`platform-fs`/`real-process` 证据要求。`tests/entry-migration.test.mjs` 同步阶段计数与职责断言，`pnpm acceptance:test` 28 项通过。
- **责任边界**：S6-3 只实现适配器、文件效果、围栏与操作帧；Host 生命周期、组合健康、按入口拒绝、冷恢复、生产装配与 DSH provider 行门禁仍归 S6-4，不在本阶段声明保护生效。

### S6-3A Native 方案 A

- 实现 [`packages/execution/src/native.ts`](../../packages/execution/src/native.ts)：`createNativePlanA` 核对活 Session、Provider 原型/方法引用、dispatch、workspace-write 策略与 Authority 可用性；在操作帧内按当前 admission/scope 授权路径，仅把本次所需附加根并入冻结的私有 policy 副本，保留原策略的既有权限；每次后续、并行、嵌套 mutation 重新准入；不调用 Session 写根登记，不通过公共 resolver 或共享数组转交增量；保留 `FS_STALE_VERSION`、`FS_NOT_OBSERVED` 等原生错误。
- 能力表：`rc5NativeProfile` 仅开放 `writeText`/`writeBytes`；`developmentNativeProfile` 开放 `writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`；移动与未验证方法返回 `native-contract-unsupported`；`nativeVariantVerdict` 对未知/未证变体返回 `UNVERIFIED`，不提升为 `SUPPORTED`。
- 验证：共享逻辑 [`tests/contracts/execution-native.spec.ts`](../../tests/contracts/execution-native.spec.ts) 7 项；真实文件委派 [`tests/integration/execution-native.integration.spec.ts`](../../tests/integration/execution-native.integration.spec.ts) 4 项（私有策略副本、提供者包装拒绝、rc.5 限制、重新准入与不登记 Session 根、错误保留）。

### S6-3B Enhanced 双 Provider 与方言

- 实现 [`packages/execution/src/enhanced.ts`](../../packages/execution/src/enhanced.ts) 及 [`internal/dialects.ts`](../../packages/execution/src/internal/dialects.ts)、[`internal/windows-profile.ts`](../../packages/execution/src/internal/windows-profile.ts)：同代 fs/sandbox 配对共享私有 boot/activation/generation/artifact，品牌/配对校验拒绝 partial 或 mismatched 替换；Seatbelt、bwrap、Landlock 与 Windows root-set ACL 从同一 scope 派生 grant/deny；Seatbelt 追加 deny、bwrap 后置只读 bind、Landlock 无法做减法时改用已证 bwrap 或明确拒绝、Windows root-set 只授交集并拒绝网络/设备路径与嵌套 deny；无法识别方言时响亮失败。`confine`/受限与收窄前缀只在有效操作帧内工作。
- 验证：共享逻辑 [`tests/contracts/execution-enhanced.spec.ts`](../../tests/contracts/execution-enhanced.spec.ts) 10 项，覆盖四方言参数扩展/保留/拒绝、Windows profile/SID、路径与 admission 授权、非合法 intent 拒绝、配对替换拒绝、操作帧外拒绝与未知方言失败。

### S6-3C 文件效果 X03–X08

- 实现 [`internal/file-effects.ts`](../../packages/execution/src/internal/file-effects.ts)、[`internal/path.ts`](../../packages/execution/src/internal/path.ts)、[`internal/scope.ts`](../../packages/execution/src/internal/scope.ts) 与 Enhanced 文件 Provider：每个公开 mutation 一次 `withOperation`；逐实际动作从有效根重验可信父链、根稳定性、symlink/重解析点、deny/protectedHome、写集合与 admission 目标；建父、私有随机暂存、排他打开、同步、`createIfAbsent` 排他链接发布、`FS_NOT_OBSERVED`/`FS_STALE_VERSION` 保留；编辑/补丁不重试；删除与分步移动在删源前重验并区分完整/源保留/未知；清理只删除本次创建记录并把外部条目留入 `residue`；`apply_patch` 逐底层 mutation 独立准入并保留 completed/skipped/unknown；同一 Provider 实例按排序去重的源/目的目标键串行相关 mutation。
- 验证：真实文件效果 [`tests/integration/execution-fs.integration.spec.ts`](../../tests/integration/execution-fs.integration.spec.ts) 13 项，覆盖建父/暂存/泄放残留、createIfAbsent 冲突与抢占、版本编辑/补丁、移动重验/未知不重放、只读/越界/受保护 home/symlink 逃逸拒绝、tool cap、取消、bytes/delete、apply_patch 部分结果、目标键串行与“一次操作一次准入”。

### S6-3D 进程、Agent PTY 与 PTC（X09–X13）

- 实现 [`packages/execution/src/runtime.ts`](../../packages/execution/src/runtime.ts) 与 [`windows-runner.ts`](../../packages/execution/src/windows-runner.ts)：`withOperation` 在 body 前单次准入、成功后在 finally 失效句柄；取消/过期在准入前后拒绝，未知结果不重放；`wrapShell`/`wrapPtcRuntime`/`wrapSubprocess` 在公开入口接入准入，Full 分支也进入 fence；Agent PTY 按 `DSH_PTY_SESSION_ID`/`DSH_SESSION_ID` 校验活 Session 与标记，启动即登记句柄/会话/快照，后续 send 拒绝跨 Session/失活/退出终端，无标记用户终端直通；持久 PTC 以 runtime 实例与外部 owner 绑定私有内部 owner 与启动上界，上界变化/启动未知/权限收紧返回 `ptc-rebind-required`，无隔离接缝返回 `variant-unsupported`，显式 release 等待在途并传达一次 state-lost；Windows runner 只接受 workspace-write/read-only，Full ambient deny 在 spawn 前拒绝。
- 验证：共享逻辑 [`tests/contracts/execution-runtime.spec.ts`](../../tests/contracts/execution-runtime.spec.ts) 10 项；真实进程/PTY/PTC [`tests/integration/execution-runtime.integration.spec.ts`](../../tests/integration/execution-runtime.integration.spec.ts) 5 项；真实 S6-2 Authority 的 CD-A09 时序 [`tests/integration/execution-authority.integration.spec.ts`](../../tests/integration/execution-authority.integration.spec.ts) 4 项（一次有序快照、finally 失效、已准入原操作撤权后完成、嵌套/并行重新准入、取消/过期/跨准入边界）。

### VOR 运行义务与平台原生验证

| 义务 | 本阶段承担内容 | 证据与结果 |
| --- | --- | --- |
| VOR-01 | 撤权/断连/接管后的在途调用与进程/PTY 负路径 | Runtime 合同 10 项、Authority 时序 4 项、进程/PTY 集成通过；不自动 kill 与后续输入隔离已测 |
| VOR-03 | 不完整 Provider 组合/未准入入口拒绝与零副作用 | Enhanced 配对/品牌合同、进程与 PTC 缺准入/取消测试通过 |
| VOR-05 | 逐根逐工具权限矩阵与 mutation 工具 | 文件效果集成 13 项、Native 集成 4 项、Enhanced 授权合同通过（共享逻辑与真实本地文件执行） |
| VOR-06 | Linux 原生安全适配 | 方言参数合同通过；同一候选提交的 Linux CI 车道真实 bwrap 用例通过（`execution-platform.integration.spec.ts` 在 ubuntu-22.04 执行 1 passed / 3 平台条件 skipped） |
| VOR-07 | Windows 原生安全适配 | 方言 profile/SID 合同通过；同一候选提交的 Windows CI 车道真实 ACL runner 正负路径通过（`execution-platform.integration.spec.ts` 2 passed / 2 平台条件 skipped） |
| VOR-23 | Native 能力矩阵与拒绝呈现 | Native 变体 verdict 合同、rc.5 限制与 provider 包装拒绝通过；未把未知提升为 SUPPORTED |

平台原生观察：`tests/integration/execution-platform.integration.spec.ts` 的 macOS 真实 `sandbox-exec` 用例在本机与 macOS CI 车道通过（正向写附加根、负向拒绝只读根）；候选提交 `b167b9e9` 的 CI 中，Linux 车道的 bwrap 用例实际运行并通过（1 passed / 3 skipped），Windows 车道的 ACL runner 正负路径与 Full 拒绝用例通过（2 passed / 2 skipped），日志见 [CI run 50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153)。4 条平台观察登记在 `stage-6.json` 的 `nativeObservations`；它们只证明该受测提交与 CI 组合，不把结果外推为正式平台认证。

### 验证门禁

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 显式 S6-3 阶段退出 | `pnpm acceptance:stage-exit --stage S6-3` | **PASS**：shared 28/28；runtime 4/4 obligations、26/26 tests；mappings 118/118；additions 4/4；downstream 330 pending NOT_RUN；certification=false |
| 验收登记/自检 | `pnpm acceptance:check`、`pnpm acceptance:test` | PASS：287 cases / 228 obligations / 25 VOR；`acceptance:test` 91/91 |
| 证据/矩阵/日常迁移 | `pnpm acceptance:evidence`、`acceptance:matrix`、`acceptance:migration` | PASS（保持 NOT_RUN）：evidence 0/287、certification=false；matrix 6150 expansions；migration mappings 1218/additions 14、stage=S6-2 daily |
| 专项测试 | `pnpm exec vitest run tests/contracts/execution-*.spec.ts tests/integration/execution-{fs,native,runtime,authority,platform}.integration.spec.ts` | 8 files、54 passed、3 skipped（平台条件未运行）、0 failed（本地 Darwin） |
| 全量测试与合并覆盖率 | `pnpm test:coverage` | **PASS**：unit/integration/e2e/runtime 4/4 组通过；global 368 文件 79.78/75.49/78.39/70.40；core-auth 46 文件 92.65/88.49/95.41/83.49；context 92.13/86.70/94.00/77.89；workspace-files 90.74/87.40/97.25/80.84；remote-core 78.75/74.00/77.14/63.92；client 87.47/83.35/80.70/76.66（lines/statements/functions/branches，均不低于既有阈值） |
| 静态门禁 | `pnpm typecheck`、`pnpm lint`、`pnpm workspace:check`、`pnpm workspace:build`、`pnpm imports:check`、`pnpm compat:check`、`pnpm resources:check`、`pnpm coverage:check` | PASS；8 私有包构建与类型检查通过；375 源文件图无新增环；96 tasks 0 error；兼容允许清单一致 |
| 文档 | `pnpm docs:check` | PASS |
| 同提交完整 CI `gate` | GitHub Actions run [50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153)（候选提交 `b167b9e9`） | **PASS**：attempt 2，41/41 作业成功，含 `releases`、`verify`（29 精确版本 × Linux/macOS/Windows 车道）、`node26`、3 个 platform safety、3 个 Authority runtime 与 `gate`；attempt 1 在 `macos-latest group 2 / 0.1.7-rc.2` 上出现 1 条既有 S6-2 IPC peer-auth 偶发失败（`native-unavailable`），未改代码而以 `gh run rerun --failed` 在同提交重跑通过，其余作业 attempt 1 已通过。 |

聚焦执行覆盖率诊断（仅 `packages/execution/src`，未纳入专项组）为 lines 77.30%、statements 72.56%、functions 76.09%、branches 60.02%；全量合并覆盖率与既有分组均通过，未降低或豁免任何阈值。首次全量运行因 `tests/engineering/engineering-resource-policy.spec.ts` 的集成测试文件枚举未包含新增 5 个 `execution-*.integration.spec.ts` 失败；更新该枚举断言后同组与全量四组均通过，未改变测试分组或资源策略。

### 证据索引

- 代码与测试入口：`packages/execution/src/{native,enhanced,runtime,windows-runner}.ts`、`packages/execution/src/internal/`、`tests/contracts/execution-{native,enhanced,runtime}.spec.ts`、`tests/integration/execution-{fs,native,runtime,authority,platform}.integration.spec.ts`、`tests/support/execution-fixtures.ts`。
- 阶段登记：`scripts/acceptance/stage-6.json`（S6-3 requiredEntries/dueAssertions/runtimeObligations/nativeObservations/evidenceRequirements）、`scripts/acceptance/entry-migration.json`（1218 mappings 中 118 条 S6-3 migrated、4 条 S6-3 additions）、`tests/entry-migration.test.mjs`。
- 设计与边界：[执行适配架构](../architecture/execution-adapter.md)、[S6-3 实施计划](../plans/completed/2026-12-19-stage-6-execution-adapter-plan.md)、[Stage 6 实施计划](../plans/active/2026-12-14-stage-6-implementation-plan.md)。
- 本地命令日志：阶段退出与专项测试日志保留在工作会话输出；全量覆盖率日志位于 `.engineering/tmp/coverage-s6-3.log`（运行产物，不进入提交）。CI 运行与制品证据由对应 GitHub Actions run 链接记录，不写伪认证。

## 限制与未验证项

- **未关闭/未产品化**：S6-3 仅为候选，`stage-6.json` 的 `current` 仍为 S6-3、`accepted` 不加入 S6-3；未合并 main、未发布、未启动 S6-4。`src/` 生产入口与根发布 exports 未替换，实际 DSH 工具入口尚未接线，保护生效与完整 Host 旅程保持 `NOT_RUN`。
- **Native 限制**：DSH `0.2.2-rc.5` 只登记 `writeText`/`writeBytes`；移动与未核实方法明确 `native-contract-unsupported`；Native Plan A 的调用者/dispatch 绑定由 S6-4 Host 适配器提供，本阶段以真实文件委派与 fake dispatch 断言验证逻辑，不声称完整 DSH rc.5 工具接入已认证。
- **平台覆盖**：本机仅实测 Darwin Seatbelt 平台条件用例与本地文件/进程/PTY/PTC 真实执行；Linux bwrap 与 Windows ACL runner 平台条件用例在候选提交的 Linux/Windows CI 车道实际通过（本机对应 3 条平台条件测试跳过）。Windows runner 依赖宿主上游 ACL 包与 Windows PowerShell/进程环境；CI 只证明其执行的精确版本/镜像组合，正式平台认证矩阵仍为 `NOT_RUN`。
- **文件效果**：Enhanced 文件 Provider 自管暂存/发布/移动分步与实例级目标锁，未直接复用 rc.5 私有 `withLocks`；Windows DACL/权限传播、卷/后端矩阵未正式认证；跨卷/异常磁盘 I/O 与汇报式 DACL 组合保持 `NOT_RUN`。
- **覆盖率**：`packages/execution` 当前只进入全局覆盖率分母（`scripts/lib/coverage-thresholds.mjs` 既有 core-auth 组未加入 execution）；聚焦实测 lines 77.30/statements 72.56/functions 76.09/branches 60.02，低于 core-auth 组 90/88/90/78。全量合并门槛仍通过（global 79.78/75.49/78.39/70.40；core-auth 92.65/88.49/95.41/83.49），未降低既有阈值或豁免文件；若维护者要求纳入 core-auth 专项组，须补齐分支覆盖后再扩组。
- **正式证据**：`acceptance:evidence` 0 runs、0/287 covered、`acceptance:matrix` 全量 `NOT_RUN`、`certification: false`；本地阶段退出只证明登记测试与本地平台条件测试通过，不生成 SUPPORTED 或正式产品认证。同提交 CI 的结果按实际运行链接另行记录，未运行矩阵不伪报。
- **跨阶段与远端**：S6-4 生命周期/组合装配、S6-5 业务/远端、S6-6 双制品/TUI/Desktop/完整能力认证均未开始；X01/S6-4 的撤除与按入口拒绝、OPS/SSH 等仍按后续阶段。

## 后续事项

1. 维护者复核本候选实现、118 条映射、28 条共享断言、4 项运行义务、平台观察与限制；接受后固化候选提交并更新 `stage-6.json` 的 `current`/`accepted`，再决定是否进入 S6-4。
2. 记录本次同提交 CI 的 Linux bwrap 与 Windows ACL runner 原生正负证据并保留精确版本/镜像限制；若要求 execution 纳入 core-auth 覆盖率组，先补齐执行包分支/函数覆盖并单独记录治理变更，不降低既有阈值。
3. 由 S6-4 接入真实 DSH Host/Session/dispatch、工具入口包装、组合健康与生命周期/冷恢复；在此之前不把本候选的本地测试写成生产保护生效。
4. 保持 287/228/19/25 验收分母、冻结目标、ADR 正文与 `NOT_RUN` 认证状态；S6-4/S6-5/S6-6 的到期迁移继续 pending，不自动启动或发布。
