---
schema: 1
id: arch-distribution-production-wiring
type: architecture
status: current
lang: zh
date: 2026-12-22
---

# 架构：根包生产入口与发行组合根接线（S6-6A）

## 职责与边界

本页记录根包 `src/` 生产入口在 S6-6A 中的实际装配、委托与兼容适配器，不替代冻结的[发行目标](../target/architecture/distribution-v1.md)、[集成目标](../target/architecture/integration-v1.md)与[生命周期目标](../target/architecture/lifecycle-v1.md)。当前状态是**部分接入，整体阻塞**：公共入口保持原有名称、类型和默认关闭语义；此前的 command、skills、workspace-files/files-search、客户端 Files 装配、LSP、Registry 校验与 OPS protection 残留项已接入 package 生产 seam；41 条 S6-6 到期迁移均保留真实生产 seam 与专项断言。S6-6 仍为 BLOCKED，正式认证与真实 Host/平台证据未完成。

边界：

- `packages/distribution` 是发布组合根；根包通过 `src/production/` 适配层、`packages/distribution/src/client.ts` 客户端组合面与 `src/production/skills-feature.ts` 等生产桥接构造并使用这些包，不增加第二 Registry、Scope、Authority 或授权来源。
- 普通安装的授权仍由根包 `MultiRootRegistry` 的 `withOperation` 操作帧决定；`src/production/root-gate.ts` 只把该帧的冻结 scope 翻译为 feature/runtime 端口所需的 `FeatureScope`、`Admission` 与 `RootsView`，不持久化 grant。
- 公开 exports、Web client 裸包名图锚点、默认关闭状态、兼容 allowlist、存储格式和上游 deepseek-harness 均未改变。
- 本页不声明 S6-6B/C/E/F/G/H 已完成：正式认证仍为 0/19、`acceptance:evidence` 为 `NOT_RUN`、`certification=false`。

受控分支的命令与面板列表共用 [Host 视图](../../src/command.ts)，经[会话核验](../../src/production/root-gate.ts)读取[私有管理投影](authority-storage.md)。受控列表沿用调用方取消信号，绑定前、读取前与发布前检查预算、HostRun、连接与代次。读取绑定到实际 Owner 自连接或 Follower 通道。中途取消、断连或同任期重建连接均不得返回已取得的投影。公开字段不增加版本或授权凭据。内部 withheld 在旧面板映射为 invalid 并保留原因。显示路径不参与执行准入，不从管理投影发布可写权限。执行投影未就绪时仍展示原登记级别，面板有效权限为 unavailable，命令列出零个可写附加根。会话解绑没有成功回执时清除连接级引用。

受控本地执行由同一门面领取[私有执行投影](authority-storage.md)。仅紧接准入的同步作用域解析可领取一次，复核原连接、会话策略、预算、完整调用和准入内容，再与工具上限及实时策略取交集。未获准目标不提供可写根。门面接线不证明必需能力已验证。

受控 Registry 附着成功且双 Provider 存在后，在初始化内取得唯一运行时。运行时枚举存量会话，并监听 `session/created`。[注册器](../../src/production/registration.ts)重查 Host 会话和原始主根，按 HostRun 串行扩充有序准入域。注册版本由 Owner 返回，不随单次会话离开而缩小。登记只建立风险域，不授予根权限。运行时仍须通过生命周期预检，并在领取时核对组合、能力摘要和代次。缺少生命周期检查、登记版本不符或缺少证书时保留拒绝。正常卸载先停止入口、清理组合并排空登记队列。Cordis 并发释放 Registry 与受管运行时时，两者等待同一退役操作完成，期间拒绝重新取得运行时，避免提前关闭原连接。仅原连接仍在且风险域全部为有序路由时，按原绑定和版本请求退役。受管子进程须核对登记及退役回执的下一版本。登记结果未知、断连、清理失败或未收到退役确认时，监督器将退出记为 uncertain，不出具卸载回执。

[安装器确认](../../src/production/migration.ts)只由私有启动入口发起。受控旧域先保留 imported。原 Owner 核对显式认领、活会话和旧域隔离，由原安装器交互面确认本次操作、来源、计划摘要与请求。取消、回答错配或隔离失效不封存。封存后按请求读取回执，旧 JSON 不回写。缺少可信交互面时不得自动确认。

两个包的 Host 图均保留[私有入口](../../src/production/launcher.ts) `lib/authority-launcher.js`，由 Registry 同步引用并共享启动记录。仅在安装器显式发起确认时加载迁移模块。该文件不在公开 exports 或默认加载行中。安装操作由可信管理进程提供，不能从面板、环境开关或行配置构造。

[私有进程监督器](../../packages/distribution/src/internal/supervisor.ts)可在 Native 子进程启动时传递已安装的受保护地址。地址摘要参与安装连续性检查，子进程经继承通道接收后，Registry 构造前只可消费一次。再次构造不能回退旧介质。此入口不接受从子进程发起的建库或迁移，尚未接通 Enhanced 的品牌绑定时拒绝该切换。

受信安装检查可同时固定已核验的[能力目录](distribution-certification.md)原件和单个认证上下文的 SHA-256，以及安装器实测的包名、版本、DSH、适配器、Provider 和运行摘要。监督器只从独立读取端接收生成器原件。父子进程核对目录、平台、Host、制品和必需能力，父进程在接受 Ready 前再次比对安装与原件。同一受管安装的不同 Host 共享包、能力目录原件和 Authority 地址，各自固定程序与认证上下文。安装器负责核验封存报告和回归审批。

[私有交接](../../packages/distribution/src/internal/launch-evidence.ts)只向受管组合根传递一次性票据，绑定 Profile、HostRun、Host、安装、制品、配置和连接。实载 DSH 不匹配时在打开介质前拒绝。受管工具必须使用该绑定内的操作要求和能力目录。缺少真实 Native 方案 A 或工具调度时不启用能力，不能从测试确认、外部目录或客户端标记恢复 Ready。

[受管 Native 入口](../../src/production/native.ts)遵循[本地授权合同](../contracts/local-authorization.md)中 INV-LOCAL-007 的有限例外。受管子进程经[私有启动模块](../../src/production/launcher.ts)的 `serveInheritedNative` 载入尚未接收请求的原生服务，沿用安装介质检查、运行时、会话登记和 Owner/Follower。保留 Provider 实例与原型，先安装真实工具守卫和实例级 writeText 委派，父进程复核安装与目录后才允许登记。装配完成后再次确认同一安装及激活意图，父进程最终接纳并回复 Ready 后，子进程才调用服务启动回调。任一确认超时、断连或失配均终止启动。私有启动回调仅按该 Host 的活会话 ID 获取来源引用，不能传入主根或 epoch。仅支持当前核实的本地普通 write，要求真实活会话、绝对路径、已有父目录和 workspace-write。拒绝未绑定的嵌套请求、未知方法与无关额外写根。管理视图只用于定位成员，实际权限仍来自 Owner。匹配的单次写入重新准入并使用私有策略副本，离开调度后旧引用不能获得增量。未证明编辑、复合补丁、进程或远程增量。

[受控启动交接](../../src/production/installed-authority.ts)只在同一应用根内传递。Registry 在旧租约竞争和持锁重试前选择受控分支，核验 Host 解析出的目录和安装绑定，成功后使用真实 Owner 或 Follower 的门面。旧接口不接收缺少会话身份的写入。失败、退役和重复装配均禁止回退 JSON。普通兼容投影的 Profile 地址在目录已知时不含启动 cwd、名称或安装路径。该投影不用于认领 Store。

受控运行时每次读取生命周期都核对当前 HostRun 和任期。Owner 检查活动绑定及租约，Follower 检查已认证通道与断连状态。传输连接可用只保证可尝试查询原请求回执。Owner 的高水位未能落盘时立即撤下业务 Ready，Follower 在收到同一通道经验证的未知结果后停止报告该任期业务就绪。未收到该结果的其他 Follower 仍须取得 Owner 实时准入。该 Owner 拒绝新登记和登记更新，仍允许退役。查询回执不恢复就绪，接管后重新核验绑定和高水位。旧 Registry 停写不决定这条连接的健康。连接存活后仍按[强制能力](../target/architecture/capabilities-v1.md)检查上下文、能力 epoch 和逐项启用状态。缺证时报告 capability-missing，不能发布 Ready。

[能力解析器](../../packages/adapters/src/dsh.ts)按绑定上下文缓存静态证书上限。每次收窄重新读取本次探针事实，返回独立集合。操作要求与绑定上下文不一致时拒绝，一致时仅返回本次六关计算出的集合。已配置目录的 Host 固定目录、基线和批准项快照，操作前后使用同一绑定核验，缺少操作要求或探针已过期时拒绝。绑定更换、退役或卸载时旧解析器永久失效，保留的引用不能再次收窄或准入。

私有迁移确认在加载前固定会话实例，Owner 使用该会话的来源提案。多会话时不按连接中的会话数量猜测来源。提交成功、回包丢失或超时后均按原请求查证回执，核对计划摘要、原修订加一及返回的回执身份，不自动重放。无法查证时保留 outcome-unknown，私有调用者可凭 correlation 追查原请求。清理失败时重复释放返回同一次失败，不能据此登记成功退役。

受管 Native 子进程通过父进程最后一次核验后，若 Host 提供命令服务且未挂载旧 Registry，启动器用命令与策略服务安装本地管理入口。它不安装旧 Registry、SSH 设置或 TUI 设置。命令和面板共用[受管变更处理](../../src/production/managed-change.ts)。Host 的私有确认回调只由启动世界提供，公开请求不能传入。缺少该回调只读。回调接收计划、影响范围、原始主根、当次本地会话、权限和限制。其他 Host 的具体会话不在此枚举。用户确认必须匹配计划、摘要和请求。确认前后复核完整版本、原会话和连接，提交后按原请求校验回执及修订，不自动重放。刷新前与发布列表前均复核原会话代次、HostRun、当前管理实例及运行状态。模式与有效目录在最后一次异步读取后取值。已确认提交后刷新失败保留提交标志与请求号。面板仅在本地添加、移除和权限变更的对应错误中识别请求号，区分已提交待刷新与结果未知，收起旧列表并暂停本地添加。只读刷新失败时保留提示，不重发变更。列表成功不证明未知请求已提交，该对话框仍保留请求号，并只读展示本地行。请求提示独立于复制反馈，核验期间不提供批量清理。切换会话即丢弃待确认的添加和提权，旧目录选择器返回无效。申请取消仅限发起会话的待确认计划，提交开始后不再接受取消。

[面板请求结构和解码错误](../reference/protocols-and-interfaces.md)保持不变。当前受管 Native 面板支持 list、无别名的 add、setAccess 和 remove。命令支持 list、显式路径 add、remove、revoke、access、cancel 和 help。命令 confirm 不能替代受信交互。面板只对满足受管写入预检的可用 read-write 成员显示写入档位，每次文件写入仍须单独准入。

[私有安装器](authority-storage.md)已串联预留、附着、迁移确认与冷启监督。真实安装检查、停写证明及交互来源仍待验证。受管会话可按原始主根绑定并读取内部 View，完整面板投影、执行作用域和增强模式尚未贯通，旧 Registry 的授权可用性保持关闭。测试范围见[整改记录](../reports/2026-12-25-stage-6-remediation.md)。

## 组件与依赖

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| 根包生产运行时 | [`src/production/runtime.ts`](../../src/production/runtime.ts) | 每个应用根 `Context` 建立一次 `ProductionRuntime`：构造同步/异步 `createManagedHost` 与 `createFeatureComposition`，共享 context/review/ops/worktrees 状态，绑定 root `ctx.effect` 生命周期并 fail-closed 处理无效 Provider 组合 |
| Shared ContextFeature | [`src/production/context-feature.ts`](../../src/production/context-feature.ts) | 每个根 `Context` 共享一个 package `ContextFeature`；`compat/instruction-activity.ts`、`instructions.ts` 与 composition 使用同一活动/OPS evidence 状态，root 释放时一次性 dispose |
| 根授权翻译与 feature gate | [`src/production/root-gate.ts`](../../src/production/root-gate.ts) | `createRootAuthorityFacade`、`createRootFeatureGate`、`rootRootsView`、`deriveRootFeatureScope`、`rootExecutionScopeOf`；在真实 `registry.withOperation` 内捕获 scope/admission，处理 origin、tool caps、protected home、authority 可用性与代次 |
| Ops 共享状态 | [`src/production/ops-feature.ts`](../../src/production/ops-feature.ts) | 通过根 `Context` 共享 `createOpsCompatibilityFeature` 实例，使运行时、Auto Review 与根 Ops 服务看到同一 release/token/state；纯 protection ledger 由 [`packages/features/src/ops.ts`](../../packages/features/src/ops.ts) 提供 |
| Skills 生产桥接 | [`src/production/skills-feature.ts`](../../src/production/skills-feature.ts) | 把根 Registry/Scope 冻结快照翻译成 package `FeatureGate`；`MultiRootSkills.listSession`/`previewSession` 调用 `createSkillsFeature.listCatalog`/`getInvocation`，cold/live origin 和 stale/generation 失败闭合保持 |
| Command 生产适配 | [`src/production/command-adapter.ts`](../../src/production/command-adapter.ts) | 将根斜杠语法解析后的结构化操作传给 package `parseWorkspaceCommand` 与 `commandRequestToRootCommand`；保持原命令 grammar、输出和错误文案 |
| 身份与根上下文 | [`src/production/identity.ts`](../../src/production/identity.ts)、[`src/production/root-context.ts`](../../src/production/root-context.ts) | 解析生产安装/版本/平台身份，并把调用方上下文折叠到应用根 `Context` |
| 根包公开入口适配 | [`src/roots.ts`](../../src/roots.ts)、[`src/scope.ts`](../../src/scope.ts)、[`src/containment.ts`](../../src/containment.ts)、[`src/fs.ts`](../../src/fs.ts)、[`src/sandbox.ts`](../../src/sandbox.ts)、[`src/process-fence.ts`](../../src/process-fence.ts)、[`src/lsp.ts`](../../src/lsp.ts)、[`src/review-context.ts`](../../src/review-context.ts)、[`src/ops-compatibility.ts`](../../src/ops-compatibility.ts)、[`src/auto-review/entry.ts`](../../src/auto-review/entry.ts)、[`src/instructions.ts`](../../src/instructions.ts)、[`src/worktrees.ts`](../../src/worktrees.ts)、[`src/remote/tools.ts`](../../src/remote/tools.ts)、[`src/command.ts`](../../src/command.ts)、[`src/skills.ts`](../../src/skills.ts)、[`src/workspace-files.ts`](../../src/workspace-files.ts) | 保留公开类/服务/函数签名，在真实调用路径委托 domain/application/execution/features/adapters/hosts 或保留已说明的兼容适配层 |
| 客户端与纯兼容适配 | [`packages/distribution/src/client.ts`](../../packages/distribution/src/client.ts)、[`src/client/files-tree/provider.ts`](../../src/client/files-tree/provider.ts)、[`src/client/files-tree/providers/local.ts`](../../src/client/files-tree/providers/local.ts)、[`src/client/files-tree/providers/ssh.ts`](../../src/client/files-tree/providers/ssh.ts)、[`src/compat/files-tree.ts`](../../src/compat/files-tree.ts)、[`src/compat/instruction-activity.ts`](../../src/compat/instruction-activity.ts)、[`src/compat/ops-tools.ts`](../../src/compat/ops-tools.ts)、[`src/compat/ssh-packages.ts`](../../src/compat/ssh-packages.ts)、[`src/compat/ssh-profile.ts`](../../src/compat/ssh-profile.ts)、[`src/compat/worktree-settings.ts`](../../src/compat/worktree-settings.ts) | 客户端 provider 身份与能力界面经 distribution/client 消费 package `features/files`；兼容适配只做格式、时序与上游服务适配，不签发授权 |

依赖方向保持 `root src/ → packages/distribution/features/execution/adapters → application → domain`；私有包之间维持冻结方向。`tsdown.config.ts` 在 host 与 client 构建中解析 workspace 别名，把已验收私有源码编译进根包 `lib/` 自包含 chunk；打包产物不新增未发布 workspace 依赖，也不得依赖仓库外源码路径。

## 数据流与生命周期

退役实例不再枚举会话，也不能通过旧 gate、视图或授权门面接收替代 HostRun 的新请求。准入在排队前复制调用和来源。作用域领取对照完整调用，只允许一次尝试。原始主根缺失或为相对路径时拒绝，工作目录只用于执行。

[运行身份](../../src/production/identity.ts)按根 Context 的一次装配分配 HostRun，连接绑定该次实例。装配失败或销毁时只清退匹配的实例。Session epoch 绑定活对象，销毁或同 ID 重建后旧引用失效。根授权翻译在 Registry 排队后重验来源和策略，见[实例回归](../../tests/integration/production-identity.spec.ts)。这些实例标识不改变既有存储寻址。

**客户端安装身份。** 浏览器工厂闭包读取自身加载器条目的 `id`。插件管理器按安装包名匹配设置卡，Auto Review 按该包名下的 `/auto-review` 匹配可选行。两种包名各自只挂载一个设置卡，不跨包操作。

**模式偏好与实效。** Web 和 Desktop 的插件设置卡提供 Native / Enhanced 选择，TUI 在同一分区提供布尔选项。三者复用 `multi-root-skills` 设置文档的独立字段 `preferEnhanced`（缺省 false），不改变 `enabled`。Web 和 Desktop 按表单 revision 提交单字段修改，未就绪、无版本或只读时禁止提交。生产 Settings、组合根和生命周期视图通过 `MultiRootSkills.desiredMode` 读取偏好。当前 Host 的 Effective 和客户端实效标记仍为 Native。此设置不创建重启意图，不改变 Provider、会话或授权，普通重启也不能启用 Enhanced。[冷启动验证](../target/architecture/activation-v1.md)尚未接入生产入口。

**运行时建立。** 根 `Context` 首次进入 `src/auto-review/entry.ts`、`src/ops-compatibility.ts`、`src/worktrees.ts` 或上下文消费者时调用 `getProductionRuntime(ctx)`。运行时以根 `Context` 为键保存，校验当前 `ctx.fs`/`ctx.sandbox` 品牌与 Provider 配对；建立 `createManagedHost` 与 `createFeatureComposition`，注入共享 ContextFeature、Ops feature 与 `productionWorktreeSettings`，发布 composition 的 `worktrees.isEnabled` gate，并注册 `ctx.effect` 在根释放时 dispose composition；每个调用者 row 释放不会拆除共享运行时。

**准入与 scope。** `createRootFeatureGate` 从活的 `MultiRootRegistry`/`MultiRootScopeService` 和 session origin 解析 `FeatureScope`；每次受管调用通过 `registry.withOperation` 读取当前根的权威 scope 与 revision，并派生 `Admission`、`RootsView`、可写/拒绝根及工具权限上限。`session.header.cwd` 始终是 Registry key；effective cwd 只作路径基。authority 不可用、origin 缺失或 scope 过期时返回拒绝，不回退到缓存的 Ready 状态。

**各入口委托。**

- `classifyStoredRoots` 调用 domain `classifyLegacyRoots`；scope 访问与可写/拒绝根由 domain/application 规则派生；`containment` 使用 domain 的路径几何判定；Registry 的 limit/recovery/alias/aliasId/access/skills 校验使用 application `use-cases` 规则。
- `fs` 的公开 mutation（`writeText`/`writeBytes`/`editText`/`patchText`/`deleteFile`/`moveFile`）经 `createEnhancedFileSystem`：根 Registry `withOperation` 冻结 scope 通过 `base`/`resolveCanonical` 端口进入 package 的 target guard，authorized effect 委托继承的 `LocalFileSystem` 原子方法；根侧保留 provider brand、fixed `FsError` 文案/代码、authority clamp 与 revocation 顺序（package 侧关闭内层 mutation lock，由继承本地后端串行化）。
- `sandbox` 的 `confine`、`restrictedExecution`、`clampedExecution` 委托 `createEnhancedSandboxProvider`，根 scope 负责 mint/ledger 记录与错误翻译。
- `process-fence` 使用 package `createProcessFence` 的 `wrapShell`/`wrapPtcRuntime`/`wrapSubprocess`，经 root enforcement/sandbox 适配器接入真实 Registry 准入、scope 根校验、PTY marker、PTC persistent-owner 绑定与子进程围栏；OPS protection ledger 由 package `features/ops` 持有，根侧保留 PTC Full-access 受限 store、spawn-permit ALS 与旧同步入口兼容包装。
- `instructions` 消费共享 package `ContextFeature`：`session/event` 的 live tool call/result 通过 `recordToolCall`/`recordToolResult`/`recordToolEvent` 决定失败、白名单与 touched path；OPS `tools/result` 通过 `recordOpsActivity` 决定 complete/incomplete 与 touched paths、生成脱敏 warning，并驱动 `activityIncomplete`；根侧仍保留指令消息 framing、durable replay 边界和 session header 身份。
- `skills` 的 `listSession`/`previewSession` 经 `createProductionSkillsFeature` 的 Registry operation gate 调用 package `SkillsFeature`；native DSH provider/`agent/pre-step` 仍通过 `AdditionalSkillCatalog`/`FileSystemSkillProvider` 兼容适配（保持上游文件时序与 get 合同），两条路径共享 Registry/Scope 授权与 Settings 开关。
- `worktrees` 的 `MultiRootWorktrees.enabled` 与实际 gate 读取共享 composition `WorktreesFeature.isEnabled()`；`productionWorktreeSettings` 把活 `multi-root-worktrees.enabled` 传入 package 设置订阅。缺失设置与非 `true` 值保持零 discovery、零 prompt、零 watcher、零 sidecar 写入。
- `ops-compatibility`、`compat/ops-tools` 与 `process-fence` 通过共享 package `OpsFeature` 执行 `guardBeforeBody`、`enterCall`/`completeCall`、`updateSettings`、`status`、`describeRisk`、`describeNativeIndependence`；根 `scope.opsProtection` 持有 package ledger 实例并保留 spawn permit/drain/owner 代次与固定拒绝文案。
- `ssh-profile`/`ssh-packages`/`remote/tools` 通过 package `evaluateSshCompatibility`、`isSshReleaseSupported`、`isSshSupportSuffix`、`DEFAULT_REQUIRED_SSH_PACKAGES` 判断精确 SSH release allowlist、suffix 与缺包/平台不兼容；SSH 缺失或不可兼容时 remote row fail-closed，保持本地 compat verdict 不变；根侧仍拥有 remote transport/registry 执行路径。
- `command` 的 `add/remove/revoke/access/alias/alias-id/skills/sort/reveal` 在根 parser 解析与引用归一到 member id 后，经 `validateRootSlashCommand` 调用 package `parseWorkspaceCommand`/`commandRequestToRootCommand`（`revoke` 走同一 remove 写路径，`sort` 走 Registry `move`）；`restore`/`confirm`/`cancel` 无受信本地交互时只返回固定 `confirmation-required`/`not-found` 拒绝且零写入。根命令保持斜杠 grammar、路径选择、`isolate-profiles`、与 TUI 完整键盘命令表一致的 help 及原错误文案。
- `lsp` 的全部查询经 package `createLspRouter`；活 session/registry 使用 `createRootFeatureGate`，无 registry/live-session 组合使用 root-scope-backed gate（共享 registry 时仍进入 `withOperation`，authority unavailable 返回 `authority-unavailable`），不再回退 `routeWorkspacePath`。
- `workspace-files` 与 `files-search` 使用 package `features/files` 的 `deriveFilesCapabilitySurfaces`、`normalizeRootRef` 等 capability/identity seam；上游 `WorkspaceFiles` 仍是 wire codec、caps、错误与 watch/search 执行面，`src/workspace-routing.ts` 继续以 `session.header.cwd` 为 Registry key。
- `MultiRootReviewContext` 经 `buildReviewContext`/`assertReviewContextCurrent` 构建与复核上下文；Auto Review 经 composition review feature 管理 baseline/fork gate/applySettings；review context 与 OPS/auto-review 共享 package token/state。
- 客户端 Files `rowActions`、`createLocalWorkspaceProvider`、`createSshWorkspaceProvider`、`nativeTreeInput` 与 remote row menu 经 `packages/distribution/src/client.ts` 消费 package `features/files` 的 capability/identity helpers，端口缺失时不生成可用控件。设置卡与触发按钮如实声明当前生产 Host 仅暴露 Native（模式变更需重启）；附加根行在宿主提供 open-in-app 适配器时渲染上游 `OpenInAppAction`（不构造第二套启动路径）；TUI 通过软注入 `tuiSettingsSections` 注册 `multi-root-skills` 设置分区。

**保留的兼容适配器。** `src/registry.ts` 的 JSON Storage 与根 Registry Authority 仍是共享介质/DSH Storage domain 的持久化适配器（冻结存储格式与多 Host 合同）；`src/workspace-files.ts` 上游 `WorkspaceFiles` 执行面保留以维持 wire codec、caps、错误和 watch/search 语义；`src/skills.ts` 的原生 DSH provider 适配保留以维持 `FileSystemSkillProvider` 的文件时序；`src/instructions.ts` 的 durable replay、`src/remote` 的 remote transport/control-plane 与 Windows initiator 状态机保留既有协议/生命周期。它们不构成第二 Registry/Scope/Authority，也不绕过 Registry/Scope 授权；本页不宣称 `FeatureComposition` 的 `files`/`remote` 实例已完全取代这些上游适配器。

## 失败与安全边界

- **单一授权。** 根授权翻译只消费 `withOperation` 的冻结 scope；不写存储、不改 revision、不签发新 grant。authority 不可用或 origin 无法解析时拒绝，不把降级状态提升为支持。
- **旧存储拼写兼容不绕过重定向。** `classifyStoredRoots` 的兼容拼写路径先把记录规范化为指针并拒绝保护根、主根、相等边界与重叠成员；因此非规范路径不能作为可用根绕过 canonical redirect 或冲突判定。
- **令牌与 Promise 失败闭合。** 受管调用在异步返回后复核生命周期与 scope 代次；过期的 LSP 结果、过期 admission、错误 Provider 组合和无效 drift 被拒绝；Ops token 在共享实例中保持单一语义。
- **兼容广告层不绕过边界。** `src/containment.ts` 的词法路径判定、SSH 兼容 seam、客户端 capability 派生与 instruction activity 助手不参与独立授权；根 fs/sandbox/LSP/review/ops/worktrees 的拒绝仍由真实 Registry/Scope/Authority 路径决定。
- **明确保留边界。** JSON Storage/Authority、上游 `WorkspaceFiles` 执行面、native Skills provider、instructions durable replay、remote transport/control-plane 与 LSP 无 registry 的 root-scope gate 均有对应测试和失败闭合；它们是兼容适配器，不是绕过新安全边界的旧业务回退，不能据此声称全部业务域已替换为 `FeatureComposition` 实例。

## 兼容性与限制

- 公开类名、导出映射、客户端入口、设置 ID、默认关闭状态、工具权限模型与兼容 allowlist 均保持；`src/compat/dsh-version.ts` 的 `SSH_PEER_PACKAGES` 必须保持字面数组供 pre-build `compat:check` 读取，测试只校验其与 package 常量逐项一致。
- 根包 `lib/` 虽已包含私有源码 chunk，双制品与 packed 安全仍须由 S6-6B/C 工具在最终候选上重新取证；本地 `smoke:packed:dual` 通过不等于 19 个真实认证目标通过。
- 声明文件打包闭包：`scripts/assemble-declarations.mjs` 将根包声明引用到的私有 workspace specifier 改写为包内 `lib/types/_workspace/` 的相对声明路径；`check-packed-types` 对两个真实 tgz 进行 TypeScript 消费检查，产物不依赖未发布 workspace 链接。
- 本轮入口收敛报告见 [S6-6A 剩余生产入口迁移与兼容边界收敛报告](../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md) 与 [自审记录](../reviews/2026-12-22-stage-6-distribution-certification-production-entry-convergence-review.md)。
- 41 条 S6-6 到期迁移均已有真实生产 seam 与正向/负向断言（详见 [S6-6 生产接线验证报告](../reports/2026-12-22-stage-6-distribution-certification-production-wiring.md)）；部分行仍依赖上述兼容适配器，不能据此替代完整真实 Host/packed 认证。
- 仍需真实 Web/Desktop/TUI/CLI 与 Darwin/Linux/Windows 制品认证、能力注册表六关证据、升级/卸载/重装/回滚真实制品验证及同提交 CI；当前候选不满足 S6-6 或 Stage 6 正式关闭条件。

## 代码与验证入口

- 生产接线实现：[`src/production/runtime.ts`](../../src/production/runtime.ts)、[`src/production/root-gate.ts`](../../src/production/root-gate.ts)、[`src/production/context-feature.ts`](../../src/production/context-feature.ts)、[`src/production/ops-feature.ts`](../../src/production/ops-feature.ts)、[`src/production/skills-feature.ts`](../../src/production/skills-feature.ts)、[`src/production/command-adapter.ts`](../../src/production/command-adapter.ts)、[`src/production/identity.ts`](../../src/production/identity.ts)、[`src/production/root-context.ts`](../../src/production/root-context.ts)、[`src/process-fence.ts`](../../src/process-fence.ts).
- 根入口与组合接口：[`src/roots.ts`](../../src/roots.ts)、[`src/scope.ts`](../../src/scope.ts)、[`src/containment.ts`](../../src/containment.ts)、[`src/fs.ts`](../../src/fs.ts)、[`src/sandbox.ts`](../../src/sandbox.ts)、[`src/process-fence.ts`](../../src/process-fence.ts)、[`src/lsp.ts`](../../src/lsp.ts)、[`src/review-context.ts`](../../src/review-context.ts)、[`src/ops-compatibility.ts`](../../src/ops-compatibility.ts)、[`src/auto-review/entry.ts`](../../src/auto-review/entry.ts)、[`src/instructions.ts`](../../src/instructions.ts)、[`src/worktrees.ts`](../../src/worktrees.ts)、[`src/remote/tools.ts`](../../src/remote/tools.ts)、[`src/command.ts`](../../src/command.ts)、[`src/skills.ts`](../../src/skills.ts)、[`src/workspace-files.ts`](../../src/workspace-files.ts)、[`src/registry.ts`](../../src/registry.ts)、[`src/compat/instruction-activity.ts`](../../src/compat/instruction-activity.ts)、[`src/compat/ops-tools.ts`](../../src/compat/ops-tools.ts)、[`src/compat/ssh-packages.ts`](../../src/compat/ssh-packages.ts)、[`src/compat/ssh-profile.ts`](../../src/compat/ssh-profile.ts)、[`src/compat/worktree-settings.ts`](../../src/compat/worktree-settings.ts).
- 生产专项测试：[`tests/integration/production-composition.integration.spec.ts`](../../tests/integration/production-composition.integration.spec.ts)、[`tests/production-root-domain.spec.ts`](../../tests/production-root-domain.spec.ts)、[`tests/production-fs-execution.spec.ts`](../../tests/production-fs-execution.spec.ts)、[`tests/production-sandbox-execution.spec.ts`](../../tests/production-sandbox-execution.spec.ts)、[`tests/production-lsp-router.spec.ts`](../../tests/production-lsp-router.spec.ts)、[`tests/production-compat-adapters.spec.ts`](../../tests/production-compat-adapters.spec.ts)、[`tests/production-process-fence.spec.ts`](../../tests/production-process-fence.spec.ts)、[`tests/production-context-activity.spec.ts`](../../tests/production-context-activity.spec.ts)、[`tests/production-context-sharing.spec.ts`](../../tests/production-context-sharing.spec.ts)、[`tests/production-ops-ledger.spec.ts`](../../tests/production-ops-ledger.spec.ts)、[`tests/production-skills-entry.spec.ts`](../../tests/production-skills-entry.spec.ts)、[`tests/production-command-client.spec.ts`](../../tests/production-command-client.spec.ts)、[`tests/production-registry-workspace-lsp.spec.ts`](../../tests/production-registry-workspace-lsp.spec.ts)、[`tests/production-remote-ssh.spec.ts`](../../tests/production-remote-ssh.spec.ts)、[`tests/production-worktree-settings.spec.ts`](../../tests/production-worktree-settings.spec.ts)、[`tests/production-enhanced-fs.spec.ts`](../../tests/production-enhanced-fs.spec.ts)、[`tests/production-files-capability.spec.ts`](../../tests/production-files-capability.spec.ts).
- 工程入口：`pnpm typecheck`、`pnpm test`、`pnpm test:coverage`、`pnpm smoke`、`pnpm pack:check`、`pnpm smoke:packed:dual`、`pnpm acceptance:stage-exit --stage S6-6`；候选证据见 [本轮入口收敛报告](../reports/2026-12-22-stage-6-distribution-certification-production-entry-convergence.md) 与 [本轮自审记录](../reviews/2026-12-22-stage-6-distribution-certification-production-entry-convergence-review.md)。
