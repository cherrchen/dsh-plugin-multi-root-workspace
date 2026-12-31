---
schema: 1
id: arch-lifecycle-composition
type: architecture
status: current
lang: zh
date: 2026-12-31
---

# 架构：生命周期、组合健康与 Host 装配（S6-4）

## 职责与边界

-本页描述 S6-4 在私有包中实现的组合健康、运行绑定、能力六关、激活协调、真实 Host 装配、逐入口拒绝与 LC-1 至 LC-4 退役/恢复结构。输入为[生命周期目标](../target/architecture/lifecycle-v1.md)、[激活目标](../target/architecture/activation-v1.md)、[能力目标](../target/architecture/capabilities-v1.md)、[Host 目标](../target/architecture/hosts-v1.md)、[执行目标](../target/architecture/execution-v1.md)与[集成目标](../target/architecture/integration-v1.md)。S6-6A 的根包实际装配与未完成边界见[生产接线架构](./distribution-production-wiring.md)。

边界：

-- 所有实现仍在 `packages/*` 私有包中，通过冻结 `exports` 暴露；根包 `src/` 自 S6-6A 起通过 [生产接线适配层](./distribution-production-wiring.md) 调用这些私有包；剩余 JSON Storage/Authority、上游 WorkspaceFiles、native Skills provider、durable replay 与 remote control-plane 适配器及其失效边界在该页明确列出。公开 exports、DSH 兼容范围与默认关闭状态未改变，不修改 upstream `deepseek-harness`。
- 组合健康、能力判定与激活协调只计算结构化决定，不创建第二授权数据源。每次受管调用仍由 `withOperation` 向 Authority 申请一次准入并取得冻结 scope；`Ready`、`health`、`pendingRestart` 与兼容分类均不能充当授权票。
- 本阶段验证以共享逻辑合同测试、真实 SQLite/文件系统/进程/IPC 集成测试与三平台 CI 为准；`acceptance:evidence`、`acceptance:matrix` 与正式产品认证保持 `NOT_RUN` / `certification: false`。S6-4 已通过[阶段复核](../reports/2026-12-20-stage-6-lifecycle-closure.md)。
- 远端业务域、制品、发布认证与完整产品迁移不属于本阶段；S6-5 业务域实现与装配见 [业务功能与远端](./features-remote.md)，不改变本页的 S6-4 组合与准入事实。

## 组件与依赖

依赖方向保持 `distribution → {hosts, adapters, execution, authority} → application → domain`；跨包只使用包名与已声明 exports，`adapters/dsh` 只消费 Domain/Application 的判定类型与端口，不依赖 Host 或上游内部模块。

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 组合健康与运行绑定 | [`packages/adapters/src/dsh.ts`](../../packages/adapters/src/dsh.ts) | `inspectProvider`/`validateProviderPair`、`deriveCompositionState`、`createRunBinding`/`validateRunStamp`、`evaluateSixGates`、`createCapabilityResolver`、`gateManagedCall`、安装/方言/回滚分类与 `DshHostLifecycle` |
| 激活与迁移协调 | [`packages/distribution/src/launcher.ts`](../../packages/distribution/src/launcher.ts) | `createActivationCoordinator`（意图登记/取消/过期、单次 CAS claim、boot nonce 与 generation）、文件/内存 store、旧偏好迁移、一次通知、回滚检查 |
| 退役与恢复评估 | [`packages/distribution/src/launcher.ts`](../../packages/distribution/src/launcher.ts) | `classifyRetirementEvent`、`planRetirement`、`evaluateRetirement`、`evaluateOfflineRemoval`、`reinstallInert`、`evaluateColdRecovery` |
| 唯一组合根 | [`packages/distribution/src/bootstrap.ts`](../../packages/distribution/src/bootstrap.ts) | `createManagedHost`：真实 Provider 配对、Authority-backed Enforcement、Native Plan A/Enhanced 装配、`host()` 面板入口、进程围栏、调用门禁、退役、显式冷恢复与 dispose |
| 视图投影 | [`packages/application/src/views.ts`](../../packages/application/src/views.ts) | 根视图与 `LifecycleStatusView`/`RevealView` 的创建和输入校验；生命周期状态只读投影，不接受客户端作为事实源 |
| Host 管理入口 | [`packages/hosts/src/commands.ts`](../../packages/hosts/src/commands.ts)、[`web.ts`](../../packages/hosts/src/web.ts)、[`desktop.ts`](../../packages/hosts/src/desktop.ts)、[`tui.ts`](../../packages/hosts/src/tui.ts)、[`settings.ts`](../../packages/hosts/src/settings.ts) | 活 Session 绑定、面板请求解析与端点映射、受管命令执行、Web/Desktop/TUI 宿主贡献、设置版本与 patch 校验 |
| Provider 品牌元数据 | [`packages/execution/src/internal/brand.ts`](../../packages/execution/src/internal/brand.ts) | Enhanced Provider 同代品牌及私有元数据；供 `adapters/dsh` 核验 boot/activation/generation/artifact，不授权或调用 Provider |

## 数据流与生命周期

**受管连接与业务就绪。** 受控运行时每次读取生命周期都核对当前 HostRun 和任期。Owner 检查活动绑定及租约，Follower 检查已认证通道与断连状态。传输连接可用只保证可尝试查询原请求回执。Owner 的高水位未能落盘时立即撤下业务 Ready，Follower 在收到同一通道经验证的未知结果后停止报告该任期业务就绪。未收到该结果的其他 Follower 仍须取得 Owner 实时准入。该 Owner 拒绝新登记和登记更新，仍允许退役。查询回执不恢复就绪，接管后重新核验绑定和高水位。旧 Registry 停写不决定这条连接的健康。连接存活后仍按[强制能力](../target/architecture/capabilities-v1.md)检查上下文、能力 epoch 和逐项启用状态。缺证时报告 capability-missing，不能发布 Ready。

受管会话在每次观察时分别判定原通道是否仍在、是否可查询回执及业务是否就绪。断连期间不分配新会话映射。受管文件交付逐次检查固定的能力要求，登记摘要与当前执行投影共用同一次实时预检。检查结果不跨请求或异步边界复用，也不替代 Owner 准入。

**组合健康。** `deriveCompositionState` 每次从真实 Provider 引用、运行实例、binding epoch、Authority 连接与已验证能力推导 `desired`、`effective`、`activation`、`health`、`pendingRestart`、`providers`、`protection`、`verified` 与 `authority`。SG-03 的 `brandedFs=true`、`brandedSandbox=false` 组合被 `validateProviderPair` 判为 `provider-brand-mismatch`，进入 `invalid-composition`，清空 `effective` 并保留诊断；即使处于 pending restart 也不能报告 Ready。干净 Native 组合保持 `starting` 与原生行为，不虚报保护；可选能力缺失只影响对应能力，缺少强制能力为 `unavailable`。

**运行绑定与能力六关。** `createRunBinding` 绑定 `hostRun`、运行角色、安装、配置、连接、Authority 任期、Provider 引用和 artifact；组合或能力变化推进 `compositionEpoch`/`capabilityEpoch`。`validateRunStamp` 拒绝旧 HostRun、旧组合、旧能力、旧 Authority generation、旧 revision、registration 或 incarnation 的 Stamped 准入。`evaluateSixGates` 按 schema/完整性/证据/条件/一致性/回归顺序失败闭合，保留 `UNSUPPORTED`、`UNVERIFIED`、条件不可用与组合异常的区别。缺能力拒绝按 `Need.denialScope` 归因：仅 `host` 范围的缺项返回 `capability-unsupported-on-host`（沿用[执行目标](../target/architecture/execution-v1.md)的固定错误序），其他范围仍为 `capability-missing`；条件事实缺失/过期仍为 `capability-condition-unavailable`，可认证的 Enhanced 修复优先返回 `native-contract-unsupported`。`gateManagedCall` 在 `withOperation` 前核对活状态、binding/stamp、六关与可选探针新鲜度，但仍要求当前 Authority `Admission`；缓存 Ready 永不直接放行。

**Host 装配与公开入口。** `createManagedHost` 在唯一组合根核验或组装同代 Enhanced 双 Provider，或接线 Native Plan A；建立 `RunBinding`、Authority-backed Enforcement、可选 CapabilityResolver、Host 贡献与生命周期视图。`runManaged` 先通过 `gateManagedCall`，再进入 `withOperation` 操作帧并在 body 内复核当前活状态；文件 mutation、shell、Agent PTY、PTC 与公开进程围栏按 S6-3 合同逐入口准入。`applyChange` 在安装、配置、连接、Provider、Authority 或 epoch 变化后重建 binding 并废止旧 stamp/缓存；`host()` 的 Web/Desktop/TUI 入口通过 `host/internal` 管理请求与活 Session 路由，保持服务端状态为唯一事实来源；`precheck` 仅做拒绝，不产生授权。

**激活与迁移。** 文件存储的取消、过期与 claim 按 intent 独占转换，取得锁后重读 pending；独占 claim 文件和对应的转换锁永久保留防重事实，竞争者在读取意图前后均检查 claim，generation 只在编号冲突时重试。异常退出残留的锁不自动抢占，需另建意图。同进程的[启动引用表](../../packages/distribution/src/internal/boot.ts)只接受由受控子进程继承的私有 IPC 在本次启动登记的对象，按 Profile、epoch、Host、run、安装、Core 摘要和代际只装配一次；磁盘状态重读仅用于查询。启动失败不写成功 marker 或不变量。迁移状态默认无偏好为 Native，保留旧模式偏好，对无法等价迁移的项只通知一次且继续可查询；回滚兼容按四维检查并要求冷启动。

**受控冷启。** [启动器](../../packages/distribution/src/internal/supervisor.ts)在独立的受保护 activation-v1 目录使用 SQLite 串行登记运行实例、意图、代际及卸载记录。管理端调用 `activateEnhanced` 时，启动器要求可信回调确认具体 Host、原进程、安装快照和偏好版本，在确认返回、消费意图及就绪时复核偏好。子进程须消费私有启动凭据并复验同代 Provider 对。缺少确认回调或偏好版本时拒绝激活。只有同时收到清理回执并观测到所持子进程正常关闭，前驱才可交接。按 Profile、Store、绑定代际、Host、安装快照、版本、有效期和前驱状态原子消费 Enhanced 意图。文件协调器的独立 claim 不能装配 Enhanced。卸载先确认并登记 closing、取消待办，再停止实例。清理失败或仍有未确认实例时不签发回执。重装重新核验安装并一次性消费独立确认，不恢复授权。

[受管装配](../../src/production/managed-boot.ts)在准备 DSH 前固定获批 Profile、安装锚、Profile 补丁路径、包名、包目录、包补丁路径和旧域目录。Host 还从 `home` 加载补丁。受管入口固定该目录和部署方提供的覆盖层数组，同时保留内容快照。rc.5 核对 `overlays` 的已解析补丁及嵌套内容，开发版核对 `overlayPaths` 的路径和顺序。路径快照不证明文件字节未变。每次检查部署状态时，在调用管理方的 `current` 前后复核原批准对象及这些值。准备期间失配即中止启动，运行中发现失配后本次装配持续失效。[启动回归](../../tests/integration/managed-boot-approval.integration.spec.ts)验证两种模式在准备期间批准变化时均不开放服务，运行中改回原值也不能恢复写入。

**受管派发。** `mountManagedDispatch` 校验加载版本、原生构造器或 Enhanced 配对与当前服务引用，挂接 DSH 的 `tools.guard` 和 `tools/execute`。由 Host 根据实际执行请求提供操作需求与事实，在准入前和调用下游前重读，操作身份变化即拒绝。工具拒绝入口挂在独立于 Provider 依赖图的 HostRun 上。依赖解绑使旧组合失效，拒绝入口留到 Host 释放，避免撤换期间工具恢复执行。

**退役、恢复与重装。** `classifyRetirementEvent` 映射窗口退出、服务 dispose、HMR、禁用、显式结束、卸载、强制撤除、进程崩溃、安装替换、重装回滚与安装连续性未知；`planRetirement` 给出所有权与依赖顺序，`evaluateRetirement` 只在清理与安装事实齐备时产出 `retired` 证明。`retire` 停止新准入，清理事实由调用方提供；清理失败或安装连续性未知保持 incomplete/uncertain 并保留残域。`evaluateOfflineRemoval` 不伪造退休证明；`reinstallInert` 默认 inert，不恢复旧 grant、终端、代理、overlay 或旧 Provider；`evaluateColdRecovery` 只接受显式健康冷恢复的评估输入，不能自行创建或恢复 HostRun。

## 失败与安全边界

- **拒绝优先于状态展示。** `invalid-composition`、`degraded`、`unavailable`、`starting` 与过期投影都拒绝受管入口；状态读取和实际调用使用同一重算路径，迟到回调与后台任务重新判定，不能凭旧视图或 Ready 字段绕过准入。
- **实例失效。** 组装中、安装连续性未知、运行身份不符、guard 失效或缺少实际生效模式时均不发布 Ready。Native 委派、组合根构造的 Enhanced 文件服务与进程围栏在共享操作帧入口及异步准入返回后检查生命周期。旧实例不能通过替换 Provider 或回填字段修复。Host 贡献只在 kernel 明确可信时提供，直接视图与面板响应交付前均复核 Session。
- **组合异常不自动恢复。** 混合、局部替换、外来或未知 Provider、失效实例、epoch 不匹配、无法验证的必要能力以及 SG-03 混合组合均失败闭合；仅显式健康冷启动或受控切换后重新验证，禁止热修复、自动回退或静默重启。
- **授权边界单一。** 激活协调器不持有 grant，Host 不自行计算或发布授权 scope，视图不授权。准入失败保留已知事实但不产生授权、文件或进程副作用。
- **退役边界。** LC-3 非受控移除不免除接管域的拒绝责任；无法确认清理、安装连续性或撤权时不得报告退役成功或恢复成功。正常卸载与离线移除区分，重装先确认身份与用户恢复意图。
- **入口与平台。** 无 Agent 标记的用户终端保持非 Agent PTY 透传；Agent PTY、PTC 与 shell 的失效、释放和会话归属按 S6-3 执行合同。平台专有语义按 `classifyDialect` 与 S6-3 原生 runner 区分，未知方言与缺失能力不提升为支持。

## 兼容性与限制

- [初次复核](../reviews/2026-12-19-stage-6-lifecycle-review.md)针对原候选。整改后，私有启动器依赖可信安装探针、子进程入口及管理确认端口。测试使用受控 CLI 入口和临时安装事实，未验证系统安装器或完整发行制品。

- 保持 DSH 重构对照 `0.2.2-rc.5` 与开发 pin `0.2.3-alpha.4`，不修改兼容矩阵、根包导出或默认关闭策略；所有业务代码仍为 out-of-tree 私有包。
- Host 装配验证使用真实 Provider 引用、SQLite Authority、真实临时文件系统与子进程，以及上游 DSH 公开接缝；未替换的 `src/` 产品入口与正式 `acceptance:evidence`/`acceptance:matrix` 登记保持 `NOT_RUN`。当前报告中的三平台结果只证明受测提交与 CI 组合，不构成正式产品认证。
- 受管组合根不提供新的跨平台热切换保证；特权安装替换、Windows ACL/Full runner 与 MSI/ZIP 制品矩阵继续按 S6-3/S6-6 的原生义务处理。独立的 `packages/hosts` 表面只覆盖 Web/Desktop/TUI 管理与设置协议，不声明已迁移完整业务域。
- 本页记录 S6-4 关闭时的边界；S6-5 已关闭，S6-5 的 175 条到期映射与 8 条新增入口由 [S6-5 计划](../plans/completed/2026-12-20-stage-6-features-remote-plan.md) 追踪，后续映射见 [S6-6 关闭复核](../reports/2026-12-25-stage-6-distribution-certification-closure.md)。

## 代码与验证入口

- 共享逻辑合同：[`tests/contracts/lifecycle-composition.spec.ts`](../../tests/contracts/lifecycle-composition.spec.ts)、[`tests/contracts/lifecycle-activation.spec.ts`](../../tests/contracts/lifecycle-activation.spec.ts)，覆盖组合健康、Provider 事实、六关、运行绑定、迁移/激活与退役分类。
- 真实 Host 与生命周期集成：[`tests/integration/lifecycle-composition.integration.spec.ts`](../../tests/integration/lifecycle-composition.integration.spec.ts)、[`lifecycle-activation.integration.spec.ts`](../../tests/integration/lifecycle-activation.integration.spec.ts)、[`lifecycle-hosts.integration.spec.ts`](../../tests/integration/lifecycle-hosts.integration.spec.ts)、[`lifecycle-retirement.integration.spec.ts`](../../tests/integration/lifecycle-retirement.integration.spec.ts)。
- 阶段退出与 CI：[`scripts/check-stage-exit.mjs`](../../scripts/check-stage-exit.mjs) 的 `pnpm acceptance:stage-exit --stage S6-4`；[`.github/workflows/authority-runtime.yml`](../../.github/workflows/authority-runtime.yml) 在候选提交执行阶段退出，关闭后在 macOS、Linux、Windows 保留共享逻辑与真实 Host 回归；覆盖率专项归属见 [`scripts/lib/coverage-thresholds.mjs`](../../scripts/lib/coverage-thresholds.mjs)。
- 阶段输入与实施结果：[S6-4 实施计划](../plans/completed/2026-12-19-stage-6-lifecycle-plan.md)、[S6-4 候选实施与验证报告](../reports/2026-12-19-stage-6-lifecycle-composition-implementation.md)。
