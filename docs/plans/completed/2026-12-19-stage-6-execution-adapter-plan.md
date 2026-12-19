---
schema: 1
id: plan-2026-12-19-stage-6-execution-adapter-plan
type: plan
status: completed
lang: zh
date: 2026-12-19
acceptance: accepted
closure_report: report-2026-12-19-stage-6-execution-adapter-closure
---

# S6-3 执行适配实施计划

## 目标与范围

把冻结目标中的执行适配条款实现为私有包生产代码，并完成 S6-3 到期迁移映射、运行义务与阶段退出检查。入口基线为 `develop@21ee18ee93c36c6242cbfd3dafb4b80c9534ab76`（S6-2 正式关闭提交）；冻结目标为 `b8b6cc95108d5e6431540e040065c4886e457d2d`，历史签认树为 `eb2e1c8b845aa72a8a2c5be6fb67b7d45aef248e`；DSH 重构对照保持 `0.2.2-rc.5`，开发 pin 保持 `0.2.3-alpha.4`。

本阶段交付 `packages/execution` 的 Native 方案 A（X02）、Enhanced 双 Provider 与内核方言（X03–X08 文件效果、X09–X13 进程/Agent PTY/PTC 围栏）以及 `withOperation`/CD-A09 时序。现有 `src/` 生产入口、根包 `exports`、兼容矩阵与默认关闭状态保持不变；本阶段已通过复核并关闭、不启动 S6-4、不合并 main 或发布。

## 基线与非目标

- 有效设计输入：15 份冻结目标（`docs/target/architecture/*.md` 与 `docs/target/contracts/*.md`）、ADR-0057–0083 修订链（被替代的 ADR-0078/0080 保留 superseded 历史，其余有效接受链以 ADR-0077/0079/0081/0082/0083 为准）、Stage 5F 验收登记（287 条用例、228 项义务、19 个认证目标、25 项 VOR、X01–X13）与 Stage 5E 冻结范围。
- 非目标：不修改冻结目标或历史 ADR 正文；不引入第二授权数据源、通用代执或上游修改；不重新实现 Authority/SQLite（由 S6-2 提供）或 Host 生命周期/组合装配（由 S6-4 提供）；不替换生产入口；不生成 `SUPPORTED` 或正式认证。
- 与 S6-4 的责任边界：S6-3 拥有每入口执行适配、操作帧、文件效果、进程/PTY/PTC 围栏及适配器自身的失败闭合；S6-4 拥有 DSH Host 适配器接线、组合健康与 Ready 状态、冷启/声明周期、provider 行门禁、按入口拒绝与生产装配。S6-3 不声明保护已生效或产品已启用。

## 任务与依赖

### S6-3-PRE

1. 核对冻结目标、有效 ADR 修订链与 Stage 5F 登记：15 份目标、287 用例、228 义务、19 认证目标、25 VOR 与 X01–X13 不变；`stage-6.json` 的 `frozenDenominators` 与 `model.json` 保持一致。
2. 补齐阶段计划：固定 S6-3 责任、S6-3/S6-4 边界、VOR-01/03/05/06/07/23 本阶段运行义务与依赖关系，不修改冻结语义。
3. 迁移到期映射：将 118 条 S6-3 pending 映射落地到 `packages/execution` 目标入口与对应测试路径（`src/fs.ts`、`src/registry-operation.ts`、`src/sandbox.ts`、`src/dialects.ts`、`src/process-fence.ts`、`src/compat/process-entrypoints.ts`、`src/compat/tool-context.ts`、`src/profile-isolation.ts` 及 Windows 相关 7 个来源）；保留全部 1,218 条历史映射与用例关联。
4. 新增入口与阶段退出：登记 4 条 S6-3 新增入口（`native.ts`、`enhanced.ts`、`runtime.ts`、`windows-runner.ts`）、28 条 shared-logic 到期断言、4 项运行义务（31 条运行测试）、8 条平台原生观察登记与证据要求；`acceptance:stage-exit --stage S6-3` 实际执行并核对未到期下游映射保持 `NOT_RUN`。
5. 同步路线图状态：修正 `RM-0021` 遗漏的 S6-2 关闭与 S6-3 候选状态；不把候选阶段写入 `accepted`。

### S6-3A Native 方案 A

实现 `packages/execution/src/native.ts` 与 `NativePlanA`：逐次核对活 Session、Provider 身份/原型/方法引用、真实 dispatch、策略和 workspace-write 前提；只在单次调用的私有 policy 副本合并本次所需且已准入的附加根，保留原生独立权限；不通过公共 resolver、共享数组、第三方包装或 Session 注册转交增量；每次后续、并行和嵌套 mutation 重新准入；保留原生 `FS_STALE_VERSION`、`FS_NOT_OBSERVED` 等错误；rc.5 仅登记已验证的 `writeText`，分步移动和未验证方法返回 `native-contract-unsupported`；未知能力按 `UNVERIFIED` 处理。

### S6-3B Enhanced 双 Provider 与方言

实现 `packages/execution/src/enhanced.ts` 与 `internal/dialects.ts`、`internal/windows-profile.ts`：同代配对 fs/sandbox Provider，共享私有 boot 引用、activation/generation/artifact 与品牌校验，拒绝 partial/mismatched 组合；Seatbelt、bwrap、Landlock、Windows root-set ACL 按同一 `writableRoots` 拼装 grant、保留固定只读根的只读语义；Seatbelt 追加 deny、bwrap 后置只读 bind、Landlock 无法减法时改用已证 bwrap 或明确拒绝、Windows 仅授交集并拒绝网络/设备路径与嵌套 deny；无法识别方言响亮失败。`confine`、受限/收窄 argv 前缀只在有效操作帧内工作，缺少准入即拒绝。

### S6-3C 文件效果 X03–X08

实现 `internal/file-effects.ts`、`internal/path.ts`、`internal/scope.ts` 与 Enhanced 文件 Provider：每个公开 mutation 一次准入、共用同一冻结 scope；逐实际路径动作重验可信父链、根稳定性、symlink/重解析点、deny/protectedHome、写集合与 admission 目标；建父、随机私有暂存、独占打开、同步、`createIfAbsent` 排他发布、`FS_NOT_OBSERVED`/`FS_STALE_VERSION` 保留；编辑/补丁、删除、分步移动目的发布后删源前重验并区分完整/源保留/未知；清理只处理本次创建记录，额外条目保留并报告；apply_patch 每个底层 mutation 单独准入并保留已完成/跳过/未知；按 Provider 实例对排序去重的目标键串行化相关 mutation。

### S6-3D 进程、Agent PTY 与 PTC（X09–X13）

实现 `packages/execution/src/runtime.ts` 与 `windows-runner.ts`：`createEnforcement` 在 body 前向 Authority 请求一次（CD-A09），成功准入后打开操作帧、finally 失效，取消/过期/结果未知不重放；进程包装在公开 shell/PTC/PTY 入口准入，同步 confine/spawn 验证本次 profile；Full 分支进入 fence 并通过受限/收窄前缀表达；用户终端无 `DSH_PTY_SESSION_ID` 直通；Agent PTY 校验活 Session 标记、启动即登记归属，后续输入沿用快照并拒绝跨 Session/ID 复用；持久 PTC 以 runtime 实例与外部 stateOwner 绑定私有内部 owner、启动上界快照，超出上界/未知/收紧返回 `ptc-rebind-required`，无隔离接缝拒绝，显式 release 等待在途完成并传达一次 state-lost。Windows runner 分流 root-set profile 和 Full ambient deny，后者使用独立 deny runner、broker 与 Job。

### 任务到期矩阵

| 用例/义务 | 范围 | S6-3 责任 | 到期证据 |
| --- | --- | --- | --- |
| VOR-01 / ACC-EXEC-030/031/032/035 | 撤权、断连与在途调用负路径 | withOperation 单次准入、finally 失效、已准入原操作继续、未知不重放、嵌套/并行重新准入 | `tests/contracts/execution-runtime.spec.ts`、`tests/integration/execution-authority.integration.spec.ts` |
| VOR-03 / ACC-EXEC-020/021/022/036 | 不完整组合/入口拒绝 | 缺少准入或拒绝时的进程、PTY、PTC 入口零副作用；用户终端直通；provider partial 组合拒绝 | `tests/integration/execution-runtime.integration.spec.ts`、`tests/contracts/execution-enhanced.spec.ts` |
| VOR-05 / ACC-EXEC-010/011/012/013/014–019 | 逐根写集合与文件效果 | 同一 scope 驱动 Enhanced 文件效果、Native 私有 policy 与方言 grant；X03–X08 正负与部分结果 | `tests/integration/execution-fs.integration.spec.ts`、`tests/contracts/execution-enhanced.spec.ts` |
| VOR-06 / ACC-EXEC-051 / ACC-PLAT-001/003/011 | Linux 原生安全适配 | bwrap/Landlock 方言写集合、不可减法拒绝；Linux bwrap 真实正负写入路径（平台条件执行） | `tests/contracts/execution-enhanced.spec.ts`、`tests/integration/execution-platform.integration.spec.ts` |
| VOR-07 / ACC-EXEC-052 / ACC-PLAT-004/005/012 | Windows 原生安全适配 | root-set SID 交集、网络/设备拒绝、Full 无独立 deny runner 拒绝，有 broker 时验证允许写入、拒写及异常、取消和超时后的 Job 回收；Windows ACL runner 真实正负（平台条件执行） | `tests/contracts/execution-enhanced.spec.ts`、`tests/integration/execution-platform.integration.spec.ts` |
| VOR-23 / ACC-EXEC-034 / ACC-EXEC-041 / ACC-EXEC-042/053 | Native 能力矩阵与拒绝呈现 | rc.5/开发版能力表、`native-contract-unsupported`/`UNVERIFIED`、workspace-write 与受保护边界拒绝 | `tests/contracts/execution-native.spec.ts`、`tests/integration/execution-native.integration.spec.ts` |
| ACC-EXEC-023/024/025 | PTC 首次启动、复用与隔离 | 独立 run 准入、启动上界、私有 owner、release/state-lost | `tests/contracts/execution-runtime.spec.ts`、`tests/integration/execution-runtime.integration.spec.ts` |
| S6-4 依赖项 | 生命周期、组合健康、Host 接线、生产入口 | 不在本阶段实现；保留 `NOT_RUN` 与明确接口边界 | 见报告限制与 S6-4 Readiness |

## 验收与验证

- 显式阶段退出：`pnpm acceptance:stage-exit --stage S6-3`，校验 118/118 到期映射、4/4 新增入口、28 条 shared-logic 断言与 4 项运行义务 31 条测试实际执行通过；下游 330 条 pending 映射保持 `NOT_RUN`。
- 专项测试：`tests/contracts/execution-{native,enhanced,runtime}.spec.ts`、`tests/integration/execution-{fs,native,runtime,authority,platform}.integration.spec.ts`。
- 工程门禁：`pnpm typecheck`、`pnpm lint`、`pnpm workspace:check`、`pnpm workspace:build`、`pnpm imports:check`、`pnpm compat:check`、`pnpm resources:check`、`pnpm coverage:check`、`pnpm acceptance:check`、`pnpm acceptance:test`、`pnpm acceptance:evidence`、`pnpm acceptance:migration`、`pnpm acceptance:matrix`、`pnpm docs:check`、`pnpm test:coverage`。
- 运行证据与正式认证分离：`acceptance:evidence` 与 `acceptance:matrix` 保持 `NOT_RUN`、`certification: false`、`0/287`；平台真实路径按 macOS、Linux、Windows 分别观察，不以共享逻辑或跨平台结果替代。
- 候选执行记录（2026-12-19）：本地通过上述阶段退出与门禁（含 `pnpm test:coverage` 4/4 组、`global` 79.78/75.49/78.39/70.40、`core-auth` 92.65/88.49/95.41/83.49，未降低阈值）；修改 `authority-runtime.yml` 的 macOS 显式阶段检查为当前 S6-3 后，候选提交 `b167b9e9a9b0e95e168a9633f2c11b21f2e8ee59` 的 [CI run 50455693153](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/actions/runs/50455693153) attempt 2 通过 41/41 作业与 `gate`；attempt 1 的既有 S6-2 macOS IPC 偶发失败以 `gh run rerun --failed` 同提交重跑通过。macOS Seatbelt、Linux bwrap 与 Windows ACL runner 条件用例在对应 CI 车道执行通过；详见[候选验收报告](../../reports/2026-12-19-stage-6-execution-adapter-acceptance.md)。

[阶段复核](../../reviews/2026-12-19-stage-6-execution-adapter-review.md)发现 VOR-06/07 尚未完成。修订版补充 5 条运行回归和 2 条原生 PTY/PTC 观察，旧候选 CI 仅覆盖原提交。

## 风险与回滚

- Native 接缝不可兑现时按 `native-contract-unsupported`/`UNVERIFIED` 拒绝，不注册 Session 写根、不修改 Provider 身份或共享数组；必要原生变体无解时回到维护者 ALIGN，不自行变更语义。
- 平台差异按能力注册表分项：Linux bwrap/Landlock 与 Windows ACL runner 的真实执行依赖对应平台 CI；本地缺少平台工具时保留 `NOT_RUN` 并明确说明，不用模拟替代正式证据。
- 运行证据膨胀：测试支撑与证据按固定路径与预算治理，不归档无界日志；覆盖率阈值、验收分母与资源策略保持不变。
- 回滚：本阶段只新增私有包实现与验收登记，不切换生产入口；回滚限于当前 feature 分支，不复活已撤销授权、不合并 main、不发布。

## 文档影响

新增本计划、[执行适配架构](../../architecture/execution-adapter.md)与[阶段验收报告](../../reports/2026-12-19-stage-6-execution-adapter-acceptance.md)；更新 Stage 6 实施计划、路线图、架构/报告索引、技术参考与合同验证说明；冻结目标、历史 ADR 正文与生产入口保持只读。

## 收尾

整改提交 `0c023a57` 通过三平台验证与完整 CI，S6-3 以 PASS WITH LIMITATIONS 关闭。证据与 S6-4 边界见[关闭报告](../../reports/2026-12-19-stage-6-execution-adapter-closure.md)。S6-4 尚未启动。
