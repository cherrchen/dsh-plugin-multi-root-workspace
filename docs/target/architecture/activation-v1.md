---
schema: 1
id: target-activation-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 运行装配与真实入口封闭

## 范围与依据

E-06 消费[状态与登记](./lifecycle-v1.md)及[共享行为](../contracts/behavior-v1.md)，落实 X01–02。

## 目标规格

### 冷启时序与消费记录

1. 管理面以 CAS 修改 Desired，生成展示差异，原运行实例继续按 Effective 服务。用户确认具体 Host 的重启请求后写 intent，包含 id、profile、bindingEpoch、目标模式、desiredVersion、目标 Host 类型、原 run、目标安装及 Core 摘要、overlayDigest、schema、过期时间。设置本身不授予权限。
2. Coordinator 在私有激活域串行记录 intent(id PK, predecessorRun, targetHost, version, digest, state, claimedBy UNIQUE, generation UNIQUE)，活动实例另表 run(id PK, pidIdentity, profile, install, epoch, phase)。写入与读取遵循[创建期保护](./storage-v1.md)，无 grant。正常退出由旧实例先停新操作，再释放注册、回报 clean-exit，启动器须同时观测进程退出。崩溃、取消或仍存活均不得当成正常退出。
3. 受控启动器检查唯一安装、预期 patch 结构、版本和 clean-exit，在独占事务对 pending 且全字段匹配的记录 CAS 到 claimed，分配一次 boot nonce 和新 generation。返回零行拒绝。已 claim 的崩溃不会回到 pending，用户须新建意图。并发启动者不能复用同一 claim。首次安装 Native 直接走原生校验，无 Enhanced claim。
4. 新进程经私有继承通道证明 boot 身份；仅该次以 DSH profile 和外部 patch 装配 Enhanced，禁用两原生行并装入同代品牌对，守卫先于工具放行。两个 Provider 独立读同一只读 boot 引用，不各自消费；初始化阶段默认拒绝。原生恢复需确认本次启动无 overlay，且该实例无可消费的旧 Enhanced intent。环境变量、磁盘 effective 文件或 symbol 名称单独都不足。
5. 按[实例登记](./lifecycle-v1.md)完成组合复核与适用域的登记后才发布健康状态并开放受管命令与工具。claim 是启动前防重记录，非成功 marker。失败不写成功标志、授权或任何工具 marker，不回放 claim，不自动修复配置；可显式新建冷启或取消残余意图后切 Native。生产启动不向用户目录试写。

### 发布与撤防的控制点

[ALIGN-03](../../reports/2026-12-13-stage-5e-vor-03.md) v3 G 的原生 Full 足以解释工具和直接写入。按 A1 记录未保护窗口，不能据此要求拦下全部 DSH 启动入口。appReady 也不能代替保护凭据。按 [RB-013](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md) 将首次可达与实际调用分别处理。

- **激活前存量。** 对旧 Session、排队工作、终端和后台通道区分原生已启动与仍能发起新受管动作。前者不追溯改权或强杀，后者先封闭、重建或证实每次调用都会受当前检查。无法覆盖不得声明保护或交付增量。
- **运行中。** 维护与具体绑定版本同寿命的拒绝条件。旧方法、已复制策略、延迟回调和后建子树不能只在取得引用时检查。新路径先完成覆盖核验及登记再开放。不得借未登记实例转发冲突动作。
- **增强装配。** 从任一替换 Provider 首次可达起，默认拒绝受影响入口，原生本会拒绝的动作不能因部分替换获准。缺配对、非严格获取或未经验证的外来实现不得发布授权。无法保住原生下限则阻止该装配。
- **受控撤防。** 先停止受管域接收、废止其版本并清理注册和副本，验证队列和旧引用不能发起新准入。明确告知用户保护结束或核验交接。原生引用与边界恢复后才允许本进程退役。本插件不主动热撤换 Core，正常变更保留旧图至安全交接或受控冷退出。宿主强制移除按下文逐入口判定。

### 同一运行实例内的策略变化

HostRun、双 Provider 和 Store revision 不变时，Session 仍可改变执行模式。按 [E-03](./ports-v1.md) 的 Origin.policy 与 Invocation.policy 分别绑定当前 Session 事实和本次工具最终策略。重新取同一 live Session，核对模式、审批、工具上限、保护路径与当前限制。策略变化先停用旧注册及预检，重新判定并在新准入比对；未准入排队项不能只凭相同 revision 继续。已复制策略不能失效时，禁止事先产生可脱离检查使用的副本。正常组合遇到不可兑现的限制须拒绝相应动作，不能仅凭 ready 放行。v1 的双登记反例与 v3 的单登记对照都须保留。

#### 绑定更新与迟到结果

1. 对本次运行内的同一活 Session 串行处理绑定安装与撤销。用实际 Session 对象核对注册归属，分辨同 ID 的恢复实例。即使没有可写根需注册，也要独立计算只读根和保护路径的限制。不得以存在 disposer 推断拒绝条件已经检查。
2. 读取当前策略和登记后，跨异步登记返回时复核 Session、策略、装配、任期与登记版本。只要已失效就丢弃迟到结果，不能清除新限制或安装旧注册。若不得不暂时暴露未核验的权限，禁止该路径。读取策略失败按未知拒绝相关动作，不回填工作区写模式。
3. 审批和工具体内形成的最终策略另验。Session 检查不能替代实际调用检查。Full 下的拒绝范围按[能力规则](./capabilities-v1.md)逐操作判定，既有的负授权不能因模式改变而消失。
4. 复核时由受信观察者在本机关联运行实例、活 Session、操作、最终策略、拒绝阶段与文件或进程结果。只有未关联的限制值数组时记为不可判定。状态匹配失败不能直接记为执行成功或拒绝，也不要求为测试更改公开状态格式。

### Native 增量的寿命

按 [E-03 方案 A](./ports-v1.md) 检查真实消费者。优先审查[单次文件委派](./operations-v1.md#e-05-调用链与拒绝点)。不向 Session 广播增量不免除 Host 的保护登记、收紧和失效义务。旧登记及其副本未清退的实例不得套用干净启动。界面分列三态保存、各项实效和保护缺口。已有授权收紧仍走 [E-05](./execution-v1.md) 的 closing 与事务。03B 只处理切换。Enhanced 自证同代 Provider 和真实执行入口。

**最小装配路径。** 沿用 HostLifecycle.inspect、注册版本和本机入口。Enhanced 替换方法从构造起缺少完整活绑定即拒绝，配对通过后才开放本代方法。guard、aroundTool 与 process-fence 分别覆盖派发、执行前复核及公开进程服务。其他插件 HMR 保持可用。无增量且从未承担限制的独立原生路径不要求额外守卫。

**X01 逐入口判定。** 依据 [ADR-0083](../../decisions/ADR-0083-protection-lifecycle.md) 与 [TGT-LIFECYCLE](../contracts/behavior-v1.md#tgt-lifecycle) 判定保护期限。先查动作的来源及是否已准入，再核对当前仍能约束它的实际方法。以 Full shell 为例，原进程按 CD-A09 运行。排队但未准入的请求在执行适配器核对旧绑定，已失效则取消，禁止交由原生重试。若只撤了派发 guard，存活的公开方法仍须在启动前拒绝，不能仅依赖 confine。只有宿主强制切断全部相关控制后新发起的独立原生调用才适用 LC-3。若原请求仍能借旧方法、代理或策略启动另一程序，该路径不合格。

**X13 的特殊前置。** 按 [E-05](./operations-v1.md) 在 runtime.run 处检查启动上界。含插件增量的常驻 worker 若在撤掉包装后能由原生入口独立复用，单靠清关联或调用 disposer 不能保证失效。交付前须证明后续每次 run 都受有效绑定约束，或在该变体上使用已有的 per-call 隔离。需要持久状态的调用不能静默改为 per-call。若必需持久变体确有独立复用通道，阻塞该变体并要求消费端使旧绑定失效。

### Native 冲突处理与原生接缝

按 [E-07](./operation-capabilities-v1.md) 区分“能执行正向操作”和“能保证拒绝”。Native 不需要复制 Enhanced 的实现。只有可证实后者的组合才可声明相应保护，状态变更不能代替拒绝。

| 当前事实 | 最小处置 |
| --- | --- |
| 不涉及插件增量或生效限制 | 保持原生路径。不能因另一 Host 的能力差异阻止此端无关操作 |
| 首次申请保护或新增根 | HostLifecycle.inspect 核对实际组合。对当前策略、工具、授权目标、原生额外目录和临时可写范围逐一检查。若原生写集合与只读或 protectedHome 冲突，须有独立有效的拒绝路径，否则不发布此组合。仅提供保护也先登记 |
| 已生效，审批或模式改变 | 重取最终策略、审批和 Session epoch。能完整封闭时按最小范围拒绝冲突操作，不能封闭则不允许进入冲突组合。不得将先切 Full 再取消保护用作恢复。单次审批仍只适用原有精确例外 |
| 已有无法撤回的策略或方法 | 先使依赖该绑定的新调用入口不可用，核验副本、旧任务及迟到结果。无法证明安全热切换时仅经显式退出、核实旧实例与代执路径终止后冷启。新实例重新取证，保留 Stored，失败保持保护或封闭 |

rc.5 的 tools.guard（core/tools/src/index.ts:384–400）可在审批后单向拒绝，不能授权。结合 tools/execute 重验，仍不能代替直接服务的覆盖证明。sandbox-policy/src/index.ts:208–219,232–260 的 registerWritableRoot 作用于活 Session 后续解析，disposer 只撤自身登记。不得把临时注册范围误认为单次 dispatch，也不能借注销收回已有策略。

**03B 会话级切换，有限样本未认证。** 沿 [E-03](./ports-v1.md) 的 HostLifecycle.inspect 与 CapabilityResolver.require 准入。激活时分别检查仅只读、双登记与已经 Full。若当前 Full 无法拒写，不开放该保护组合。仅能阻止未来切换时，必须先证其他策略和执行入口安全，安装拒绝路径后才发布保护。

1. 参考 rc.5 terminal/terminal-bash/src/index.ts:37–60,204–211。即使订阅需要 global，先按活 Agent 的 Session 对象严格相等分流，再验本地绑定、epoch 和生效限制。无关 Session 立即透传。切换判断与该 Session 保护变更串行，失联时保留已有拒绝，不能从投影授权。
2. 在 internal/dispatch 对 session/event 同步检查。permission/preset 依公开 resolve(event.data.preset) 取目标 sandbox，sandbox/mode 直接看目标 mode。按当前实际模式和目标计算是否新进入无法兑现保护的 Full，仅命中时在首条变更前抛错。interaction/permission-presets/src/index.ts:251–275,369–375,398–417 的命令与 set 都进 apply，可先写 preset 再更新模式和审批，也可只改旋钮。仅包装 set 或拒绝第二条会漏拦或留下部分记录。
3. core/session/src/index.ts:398–401,895–906,972–984 在有 entry 时先收集再写单条或批量日志，常规监听执行过晚。验证拒绝时权限日志、投影、审批和保护均未变，另一 Session 自由切换。还须排除多条间重入、无 entry、恢复、委派、默认策略变化等绕行。无法证明的组合在生效前拒绝，已保护时保留拒绝路径。单次审批不靠模式事件防护。
4. vendor/cordis/src/events.ts:162–170,203–205,327–333 的内部诊断事件缺稳定承诺。terminal-bash/tests/index.spec.ts:692–721 的 Agent 级 PTY 先例只支持候选推理。须证可从允许的接缝安装、跨换图连续生效、退役后解除。不得深导入、改原型或替换 Native Provider。

拒绝后维持原状。用户明确选择结束保护才经 retire，或经 HostLifecycle.requestRestart 切换已证可解决缺项的 Enhanced。切换请求不等于退役同意，冷启前须证明旧通道封闭，不能以重启建议填补旧引用窗口。

[V3 证据](../../reports/2026-12-13-stage-5e-reservation-validation.md) 限于两个真实活 Session。命令生命周期日志允许保留，拒绝时不得落下权限、模式或审批变更。复制的 workspace-write 策略与旧原生写方法在撤权后仍可新写。只要受管执行者可以保留这组能力，就不能把原生注册视为可安全发布的附加写权限。新解析拒写、注销成功和会话切换否决均不能替代失效证明。仅只读保护按自身可持续性独立判断。实际换图、冷退出、恢复与异常 Enhanced 均未由该批验证。

**退役接缝。** [EXP-03B](../../reports/2026-12-14-stage-5e-vor-03-final-poc.md) 保留异常撤除失败。appExit、事后通知或限制模块监听均不能证明已停接。正常退役先 closing，按实际方法核对旧绑定失效和队列处置，再按 [E-05](./execution-v1.md) 提交退役证明。异常时仍存活的包装和代理自行检查，旧代不能另发新调用。仅在必需入口仍需受控且无可用拒绝点时要求宿主在第一次解绑前推迟受影响变更或确认该域已停接。无法保持原生下限或隔离新准入则还须在实际替换或消费处解决。无普遍的宿主局部退役接口前提。

### 逐入口拒绝与恢复

以下行号相对 rc.5@9c2670d3 的 packages/。core/tools/src/pipeline.ts 的 prepare 在 :200 等待 tools/pre-execute，默认 allow，审批后只对 allow 在 :214 调 checkGuards。core/tools/src/index.ts:384–400 的 guard 随 scope 释放，无人拒绝返回 undefined。dispatch 在 :307 进入 tools/execute，默认 :308 调用工具体，:277–280 才解析并执行工具。三处不会自动证明插件存在。下表针对在控期间的受管路径给出最早拒绝点，缺少它时必须在开放该路径前停止装配。

| 路径与空窗 | 第一处必须能拒绝的位置 | 失效与恢复 |
| --- | --- | --- |
| 干净 Native 启动等待 | 仅禁止提前增权及虚报，保留原生工具。appReady 不表示已保护 | pending 或缺席。若有遗权则转入封闭清理，不适用未生效例外 |
| 已挂载的 write、edit、bash、Agent PTY 等派发 | :200 之前已核对入口覆盖，前置策略自身不得先产生受管副作用。:214 拒异常组合，:307 的 [aroundTool](../../../src/compat/tool-context.ts) 在 next 前重取双引用、epoch 与环境，不能沿用审批前结论 | missing、partial、mixed、错代或制品不符为 invalid-composition，拒绝 provider-brand-mismatch；坏 schema 在启动解析处拒绝 core-schema-unsupported。均无授权评估、工具体、marker 或 grant，显式重建合法组合 |
| guard 或 waterfall 缺席、作用域不覆盖、监听顺序不明 | 在受管路径进入 pipeline 前保证可持续拒绝；未准入排队者恢复前也须封闭。不能让缺失的 guard 自证存活 | 运行中丢失保护立即 invalid-composition，保持 inert 或安全退出。显式冷启后复验完整链；未证持续拒绝时 BLOCKED |
| 直接服务、旧对象引用、Full 跳过 confine | Enhanced 在 Provider 方法入口核对活绑定；shell、PTC、Agent PTY 在[公开执行入口](../../../src/process-fence.ts)拦截。Native 不替换原生 Provider，须在受管域生效前证明所有相关调用都经可拒绝入口，旧引用不得绕过 | 旧绑定不能放行。无法拦受管直调则不得开放相应域，已失效保持 invalid-composition，需证明旧实例已隔离并显式冷启。无标记用户终端不纳入 |
| 审批后等待、异步 fs、confine、jobs.start、PTY 回复 | 每个独立调用过 [admit](./execution-v1.md)。已准入的原操作和存量 PTY 按 CD-A09。复制策略若可供另一调用借权，必须在产生增量前阻断 | 授权漂移拒 stale-authorization，失联 degraded；重连按新状态另行准入，不重放。单纯撤权不触发组合冷启 |
| 依赖 HMR、Provider 被换或先卸 guard | 可控变更先封闭，废止旧入口和未准入排队项。异常中仍可达的受管方法各自拒绝，不等重新注入 | invalid-composition，禁止热修复，显式冷启。无关插件继续 HMR。必需受管入口可绕过则阻塞该组合 |
| 明确禁用或卸载 | 退出域先停接收，撤注册并清理待办，验证旧引用与任务不能另发新准入，最后释放拒绝入口 | 未证时保持保护或安全退出，按 LC-1 确认后恢复原生。离线移除不产生退役证明，重装先重验安装连续性和恢复确认 |

状态与拒绝共用一次装配判定。先失效再异步清理，读取状态时重查；无法取得活状态的 UI 只能报不可用，不显示上次 ready。单一可选能力缺失仍按操作拒绝，不能误判为组合损坏。状态本身不证明实际拒绝。宿主强制移除或进程终止后的判定见[状态转换](./lifecycle-v1.md#异常撤除及退出的观测)，执行控制失证不得生成退役凭据。

## 失效与限制

[原生 Full 及旧引用](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md) 不能只靠 tools/execute 和 confine 守住。已激活双登记切换的 v1 是反例，v2 无法关联 Session，v3 缺激活 Native 直接调用对照。尚缺 Native 受管直调、换图时旧引用和异常 Enhanced 实际入口的连续拒绝证明。不能假设 ctx.effect 的 dispose 必然执行，亦不能靠离线卸载时写 marker。安装连续性不明不恢复旧授权。

## 验证与追踪

VOR-02/03/20/22/24。对照[执行适配](./operations-v1.md)与[入口依赖](../../plans/active/2026-12-13-stage-5e-scope.md)，状态和真实结果分别验收。
