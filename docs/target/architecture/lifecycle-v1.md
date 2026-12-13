---
schema: 1
id: target-lifecycle-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# 冷启动装配、组合健康与运行状态

## 范围与依据

E-06，引用 [TGT-LIFECYCLE](../contracts/behavior-v1.md)、[现行 Provider 接缝](../../reference/upstream-integration-seams.md)与 [Host 入口](./hosts-v1.md)。面向同一 Profile 下多个独立运行实例。切换一个 Host 不强迫其他 Host 立刻跟随。

## 目标规格

### 分离状态

```ts
type ProviderFact = {implementation:string|null; branded:boolean|null; generation:U64|null}
type State = {
  desired:{mode:Mode; version:U64; explicit:boolean}
  effective:Mode|null
  activation:'absent'|'pending'|'assembling'|'active'|'refused'|'inert'
  health:'starting'|'ready'|'degraded'|'invalid-composition'|'unavailable'
  running:{run:Id; generation:U64; activation?:Id; artifact:Hash; compositionEpoch:U64}|null
  providers:{fs:ProviderFact; sandbox:ProviderFact}
  protection:readonly Protection[]
  verified:{context:Hash|null; capabilityEpoch:U64; enabled:readonly string[]}
  authority:{role:'owner'|'follower'|'none'; gen?:U64; connected:boolean}
}
```

desired 由 Profile 设置版本化，其他按 HostRun。pendingRestart 从差异、待生效安装或合法待消费意图计算；activation=pending 不抹去当前 running。effective 取实际正常装配，失效时为 null 并保留 lastObserved 诊断。running.generation 由启动协调器按实例分配，区别于 Store gen。状态读取重算组合，包含 fs/sandbox 类型、双方品牌、各自 generation、制品、缺失能力与原因；禁止缓存 ready 字段授权。

| 检查顺序 | 通过判据 | 不通过 |
| --- | --- | --- |
| 起动前 | 解析真实安装、单一身份、精确版本及四维兼容 | 不创建 Core，诊断 duplicate-core 或 core-schema-unsupported |
| Native | 原生 fs-sandbox 与 sandbox-local 的装配来源、实现身份、当前引用、结构探针全匹配；无残余 overlay/claim | 仅无品牌不能证明原生，unknown 即 invalid |
| Enhanced | 冷启 claim 与两 Provider 持有相同私有 boot 引用，artifact、Core、HostRun、activation、generation 全等 | missing、partial、mixed、mismatched 即 invalid |
| 生命周期 | 当前实例未退出、入口与拒绝 guard 都有效，装配未被撤换 | inert，不允许调用 next |
| Authority | 当前连接、任期及绑定均可证明 | degraded，按失权规则收紧 |
| 强制能力 | [Mandatory](./capabilities-v1.md) 全部实际可用 | unavailable；可选能力缺失仅摘除能力 |
| 操作 | 每次准入复查上列、操作专属条件及当前授权 | 拒绝该动作，不把 Ready 当票 |

### 每个受管域的保护状态

Protection 使用 [E-03](./ports-v1.md) 的只读投影。Stored Configuration 从共享 View 读取，Host Effective Protection 从本机实际执行入口和当前登记版本推导。按运行实例、Key、活会话、限制与能力版本关联。收到新状态、服务失效或切换策略时撤销过期投影。状态字段不得驱动放行。

| 可核验条件 | 投影 | 可执行边界 |
| --- | --- | --- |
| 干净 Native 首次激活前或安全退役后 | inactive，已登记项注明保护未生效 | 仅原生权限 |
| 受管入口封闭且正在绑定 | pending | 不发附加权限，不宣称已保护 |
| 已登记 protect 或 both，限制实际安装且覆盖全部相关入口 | effective，列出受保护范围及拒绝项 | 按最新策略逐次准入。仅拒绝危险操作也须证明拒绝有效 |
| 旧图失效、断连或清理中 | fenced，标明限制或清理原因 | 停新正权限，持续拒绝，允许已开始步骤收尾 |
| 状态缺失、证据过期或不能核实封闭 | unknown，不显示保护生效 | 无法证实失效安全的受管路径禁止发布或须隔离退出 |

纯正权限域无额外保护声明，不以空 protection 数组推断安全。Ready 只回答运行健康，不能替代任何一行判断。正常模式切换 pending 仍按旧运行实例实际状态显示。

### 冷启时序与消费记录

1. 管理面以 CAS 修改 Desired，生成展示差异，原运行实例继续按 Effective 服务。用户确认具体 Host 的重启请求后写 intent，包含 id、profile、bindingEpoch、目标模式、desiredVersion、目标 Host 类型、原 run、目标安装及 Core 摘要、overlayDigest、schema、过期时间。设置本身不授予权限。
2. Coordinator 在私有激活域串行记录 intent(id PK, predecessorRun, targetHost, version, digest, state, claimedBy UNIQUE, generation UNIQUE)，活动实例另表 run(id PK, pidIdentity, profile, install, epoch, phase)。写入与读取遵循[创建期保护](./storage-v1.md)，无 grant。正常退出由旧实例先停新操作，再释放注册、回报 clean-exit，启动器须同时观测进程退出。崩溃、取消或仍存活均不得当成正常退出。
3. 受控启动器检查唯一安装、预期 patch 结构、版本和 clean-exit，在独占事务对 pending 且全字段匹配的记录 CAS 到 claimed，分配一次 boot nonce 和新 generation。返回零行拒绝。已 claim 的崩溃不会回到 pending，用户须新建意图。并发启动者不能复用同一 claim。首次安装 Native 直接走原生校验，无 Enhanced claim。
4. 新进程经私有继承通道证明 boot 身份；仅该次以 DSH profile 和外部 patch 装配 Enhanced，禁用两原生行并装入同代品牌对，守卫先于工具放行。两个 Provider 独立读同一只读 boot 引用，不各自消费；初始化阶段默认拒绝。原生恢复需确认本次启动无 overlay，且该实例无可消费的旧 Enhanced intent。环境变量、磁盘 effective 文件或 symbol 名称单独都不足。
5. 按下节完成组合复核与适用域的登记后才发布健康状态并开放受管命令与工具。claim 是启动前防重记录，非成功 marker。失败不写成功标志、授权或任何工具 marker，不回放 claim，不自动修复配置；可显式新建冷启或取消残余意图后切 Native。生产启动不向用户目录试写。

### 实例登记与运行绑定

Coordinator 的 run 表追踪启动与退出，不能据此判断谁仍能执行。真正影响限制提交的是 [Owner 登记](./storage-v1.md)。以下前置同时适用于 Native、Enhanced、Owner 自用、Follower 和再次连接。

1. **确定管辖。** 干净 Native 可保留原生行为，加载管理行、查询或仅持共享设置不产生执行资格。首次交付可用策略、注册、委托或声明实施限制前封住对应消费路径。旧运行残留未清或已替换 Provider 不属于干净实例。
2. **先登记再发布。** 对确定的增量或限制域按 [E-05](./execution-v1.md) 认证登记。即使只有只读限制也须登记。只有版本与已装配入口一致、无 closing 且答复有效才开放。失联、注销和崩溃均不自动撤销责任。
3. **分别固定两个引用。** HostLifecycle.inspect 在同一稳定装配期间取实际 fs 和 sandbox，分别核对服务来源、当前对象和安装摘要，引用只存本机。须能验证代理指向同一实例；构造器名称、共享 effective 文件和客户端字段不足。Native 两端无激活代次，Enhanced 两端须对上本次 claim。状态中未知字段用 null，保留各自的观测结果。
4. **区分版本。** running.generation 标记冷启；组合或 guard 变化立即废止 compositionEpoch 及其能力。verified.capabilityEpoch 随能力依据变化而推进，即使两个服务对象未换。Store gen 仅标识 Authority 任期。任一变化先关闭旧准入，作废旧 Stamp、待执行项和屏障证明；重连重新验证，不把相同摘要当连续性。按[限制提交](./execution-v1.md)复核后才对外开放。无法将远端引用失效与最后一次开始排序时，该路径仍阻塞。

[双向样本](../../reports/2026-12-13-stage-5e-vor-02.md)中 Native 的 providerGeneration 为 null，Enhanced 为 1，共享状态却均报 1。两侧固定写结果不同可检验分端能力，不能证明 attach 时的身份和整个运行期间的连续性。

### 发布与撤防的控制点

[ALIGN-03](../../reports/2026-12-13-stage-5e-vor-03.md) v3 G 的原生 Full 足以解释工具和直接写入。按 A1 记录未保护窗口，不能据此要求拦下全部 DSH 启动入口。appReady 也不能代替保护凭据。按 [RB-013](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md) 将首次可达与实际调用分别处理。

- **激活前存量。** 对旧 Session、排队工作、终端和后台通道区分原生已启动与仍能发起新受管动作。前者不追溯改权或强杀，后者先封闭、重建或证实每次调用都会受当前检查。无法覆盖不得声明保护或交付增量。
- **运行中。** 维护与具体绑定版本同寿命的拒绝条件。旧方法、已复制策略、延迟回调和后建子树不能只在取得引用时检查。新路径先完成覆盖核验及登记再开放。不得借未登记实例转发冲突动作。
- **增强装配。** 从任一替换 Provider 首次可达起，默认拒绝受影响入口，原生本会拒绝的动作不能因部分替换获准。缺配对、非严格获取或未经验证的外来实现不得发布授权。无法保住原生下限则阻止该装配。
- **撤防。** 先停止受管域接收、废止其版本并清理注册和副本，验证队列和输入权失效。明确告知用户保护结束或核验交接。原生引用与边界恢复后才允许本进程退役。若控制不了热撤换，须在变化前阻止或受控退出；事后通知不能证明安全。

### 同一运行实例内的策略变化

HostRun、双 Provider 和 Store revision 不变时，Session 仍可改变执行模式。按 [E-03](./ports-v1.md) 的 Origin.policy 与 Invocation.policy 分别绑定当前 Session 事实和本次工具最终策略。重新取同一 live Session，核对模式、审批、工具上限、保护路径与当前限制。策略变化先停用旧注册及预检，重新判定并在实际开始点再比对；旧队列不能只凭相同 revision 继续。已复制策略不能失效时，禁止事先产生可脱离检查使用的副本。正常组合遇到不可兑现的限制须拒绝相应动作，不能仅凭 ready 放行。v1 的双登记反例与 v3 的单登记对照都须保留。

#### 绑定更新与迟到结果

1. 对本次运行内的同一活 Session 串行处理绑定安装与撤销。用实际 Session 对象核对注册归属，分辨同 ID 的恢复实例。即使没有可写根需注册，也要独立计算只读根和保护路径的限制。不得以存在 disposer 推断拒绝条件已经检查。
2. 读取当前策略和登记后，跨异步准入返回时复核 Session、策略、装配、任期与登记版本。只要已失效就丢弃迟到结果，不能清除新限制或安装旧注册。若不得不暂时暴露未核验的权限，禁止该路径。读取策略失败按未知拒绝相关动作，不回填工作区写模式。
3. 审批和工具体内形成的最终策略另验。Session 检查不能替代实际调用检查。Full 下的拒绝范围按[能力规则](./capabilities-v1.md)逐操作判定，既有的负授权不能因模式改变而消失。
4. 复核时由受信观察者在本机关联运行实例、活 Session、操作、最终策略、拒绝阶段与文件或进程结果。只有未关联的限制值数组时记为不可判定。状态匹配失败不能直接记为执行成功或拒绝，也不要求为测试更改公开状态格式。

### Native 增量的寿命

按 [E-03 方案 A](./ports-v1.md)，register 前核实每个实际消费者都能守住失效条件。未具备时只保留已通过准入的独立操作，界面分列三态保存结果、附加写未生效及保护状态。不能以待冷启作为继续发行旧权限的理由。已有授权收紧仍走 [E-05](./execution-v1.md) 的 closing 与事务，先守住所有受影响路径。与 Full 切换否决 03B 分开判定。Enhanced 由本代 Provider 和实际执行入口独立证明相同结果，不继承 Native 结论。

### Native 冲突处理与原生接缝

按 [E-07](./capabilities-v1.md) 区分“能执行正向操作”和“能保证拒绝”。Native 不需要复制 Enhanced 的实现。只有可证实后者的组合才可声明相应保护，状态变更不能代替拒绝。

| 当前事实 | 最小处置 |
| --- | --- |
| 不涉及插件增量或生效限制 | 保持原生路径。不能因另一 Host 的能力差异阻止此端无关操作 |
| 首次申请保护或新增根 | HostLifecycle.inspect 核对实际组合。对当前策略、工具、授权目标、原生额外目录和临时可写范围逐一检查。若原生写集合与只读或 protectedHome 冲突，须有独立有效的拒绝路径，否则不发布此组合。仅提供保护也先登记 |
| 已生效，审批或模式改变 | 重取最终策略、审批和 Session epoch。能完整封闭时按最小范围拒绝冲突操作，不能封闭则不允许进入冲突组合。不得将先切 Full 再取消保护用作恢复。单次审批仍只适用原有精确例外 |
| 已有无法撤回的策略或方法 | 先使依赖该绑定的入口与后续输入不可用，核验副本、旧任务及迟到结果。无法证明安全热切换时仅经显式退出、核实旧实例与代执路径终止后冷启。新实例重新取证，保留 Stored，失败保持保护或封闭 |

rc.5 的 tools.guard（core/tools/src/index.ts:384–400）可在审批后单向拒绝，不能授权。结合 tools/execute 重验，仍不能代替直接服务的覆盖证明。sandbox-policy/src/index.ts:208–219,232–260 的 registerWritableRoot 作用于活 Session 后续解析，disposer 只撤自身登记。不得把临时注册范围误认为单次 dispatch，也不能借注销收回已有策略。

**03B 会话级切换，有限样本未认证。** 沿 [E-03](./ports-v1.md) 的 HostLifecycle.inspect 与 CapabilityResolver.require 准入。激活时分别检查仅只读、双登记与已经 Full。若当前 Full 无法拒写，不开放该保护组合。仅能阻止未来切换时，必须先证其他策略和执行入口安全，安装拒绝路径后才发布保护。

1. 参考 rc.5 terminal/terminal-bash/src/index.ts:37–60,204–211。即使订阅需要 global，先按活 Agent 的 Session 对象严格相等分流，再验本地绑定、epoch 和生效限制。无关 Session 立即透传。切换判断与该 Session 保护变更串行，失联时保留已有拒绝，不能从投影授权。
2. 在 internal/dispatch 对 session/event 同步检查。permission/preset 依公开 resolve(event.data.preset) 取目标 sandbox，sandbox/mode 直接看目标 mode。按当前实际模式和目标计算是否新进入无法兑现保护的 Full，仅命中时在首条变更前抛错。interaction/permission-presets/src/index.ts:251–275,369–375,398–417 的命令与 set 都进 apply，可先写 preset 再更新模式和审批，也可只改旋钮。仅包装 set 或拒绝第二条会漏拦或留下部分记录。
3. core/session/src/index.ts:398–401,895–906,972–984 在有 entry 时先收集再写单条或批量日志，常规监听执行过晚。验证拒绝时权限日志、投影、审批和保护均未变，另一 Session 自由切换。还须排除多条间重入、无 entry、恢复、委派、默认策略变化等绕行。无法证明的组合在生效前拒绝，已保护时保留拒绝路径。单次审批不靠模式事件防护。
4. vendor/cordis/src/events.ts:162–170,203–205,327–333 的内部诊断事件缺稳定承诺。terminal-bash/tests/index.spec.ts:692–721 的 Agent 级 PTY 先例只支持候选推理。须证可从允许的接缝安装、跨换图连续生效、退役后解除。不得深导入、改原型或替换 Native Provider。

拒绝后维持原状。用户明确选择结束保护才经 retire，或经 HostLifecycle.requestRestart 切换已证可解决缺项的 Enhanced。切换请求不等于退役同意，冷启前须证明旧通道封闭，不能以重启建议填补旧引用窗口。

[V3 证据](../../reports/2026-12-13-stage-5e-reservation-validation.md) 限于两个真实活 Session。命令生命周期日志允许保留，拒绝时不得落下权限、模式或审批变更。复制的 workspace-write 策略与旧原生写方法在撤权后仍可新写。只要受管执行者可以保留这组能力，就不能把原生注册视为可安全发布的附加写权限。新解析拒写、注销成功和会话切换否决均不能替代失效证明。仅只读保护按自身可持续性独立判断。实际换图、冷退出、恢复与异常 Enhanced 均未由该批验证。

### 转换与恢复

| 事件 | 当前实例与动作 | 恢复前提 |
| --- | --- | --- |
| 安装、启用、无偏好迁移 | 默认仅管理行，Native starting；旧数据 pending 独立呈现，不阻塞 Host 启动 | 组合与安全前置满足；不兼容项一次通知并常驻诊断 |
| 显式切模式 | activation pending，原 effective 与 health 不变 | 正常退出及上述流程；取消只取消该意图 |
| 正常退出、再启动 | 关闭输入、观察者和资源，释放本任期；Desired 保留 | 新实例新证明；Enhanced 每次新 claim |
| 更新或回滚 | 新安装 staged，旧运行代际只用已验证旧图；出现混装立即 invalid | 核对四维和运行依赖，冷启后切换 |
| 禁用 | 先封入口、撤注册与投影，取消待办，保持必要 deny 到安全退役 | 原生无残留或冷退出，禁止热卸保护 |
| 卸载 | 受控管理路径先锁闭再退役安装身份，记录 uninstalled(profile,store,install,epoch)，清理贡献、连接和临时 overlay | 保留受保护数据，失去连续安装证明也按重装处理 |
| 重装 | activation inert，不恢复旧授权 | 用户重验计划，原子消费确认后解除退役，再完整装配 |
| 失权或断连 | health degraded，丢弃正缓存与旧任期凭据 | 重新握手、复核任期与能力、必要恢复确认。Ready 不恢复旧输入权，也不证明旧范围已清空，按[运行归属](./execution-v1.md)另判 |
| 异常组合或服务被替换 | 同步使旧 compositionEpoch 失效、封派发与句柄、清空可用能力，health invalid-composition | 仅显式健康冷启；退出前不可通过回填字段恢复 |

### 逐入口拒绝与恢复

以下行号相对 rc.5@9c2670d3 的 packages/。core/tools/src/pipeline.ts 的 prepare 在 :200 等待 tools/pre-execute，默认 allow，审批后只对 allow 在 :214 调 checkGuards。core/tools/src/index.ts:384–400 的 guard 随 scope 释放，无人拒绝返回 undefined。dispatch 在 :307 进入 tools/execute，默认 :308 调用工具体，:277–280 才解析并执行工具。三处不会自动证明插件存在。下表给出每条路径最先需要的拒绝点，缺少它时必须在开放该路径前停止装配。

| 路径与空窗 | 第一处必须能拒绝的位置 | 失效与恢复 |
| --- | --- | --- |
| 干净 Native 启动等待 | 仅禁止提前增权及虚报，保留原生工具。appReady 不表示已保护 | pending 或缺席。若有遗权则转入封闭清理，不适用未生效例外 |
| 已挂载的 write、edit、bash、Agent PTY 等派发 | :200 之前已核对入口覆盖，前置策略自身不得先产生受管副作用。:214 拒异常组合，:307 的 [aroundTool](../../../src/compat/tool-context.ts) 在 next 前重取双引用、epoch 与环境，不能沿用审批前结论 | missing、partial、mixed、错代或制品不符为 invalid-composition，拒绝 provider-brand-mismatch；坏 schema 在启动解析处拒绝 core-schema-unsupported。均无授权评估、工具体、marker 或 grant，显式重建合法组合 |
| guard 或 waterfall 缺席、作用域不覆盖、监听顺序不明 | 在受管路径进入 pipeline 前保证可持续拒绝；已排队者还须在恢复执行前封闭。不能让缺失的 guard 自证存活 | 运行中丢失保护立即 invalid-composition，保持 inert 或安全退出。显式冷启后复验完整链；未证持续拒绝时 BLOCKED |
| 直接服务、旧对象引用、Full 跳过 confine | Enhanced 在 Provider 方法入口核对活绑定；shell、PTC、Agent PTY 在[公开执行入口](../../../src/process-fence.ts)拦截。Native 不替换原生 Provider，须在受管域生效前证明所有相关调用都经可拒绝入口，旧引用不得绕过 | 旧绑定不能放行。无法拦受管直调则不得开放相应域，已失效保持 invalid-composition，需证明旧实例已隔离并显式冷启。无标记用户终端不纳入 |
| 审批后等待、异步 fs、confine、jobs.start、PTY 回复 | 每次出队先重验，实际文件步骤、启动与输入的可信移交再过 [start](./execution-v1.md)。已复制策略若能脱队执行，必须在复制前拒绝该调用 | 授权漂移拒 stale-authorization，失联 degraded；重连按新状态另行准入，不重放。单纯撤权不触发组合冷启 |
| 依赖 HMR、Provider 被换或先卸 guard | 在旧图暴露新引用或移除保护之前封闭，失效所有旧入口和排队项。事后通知与重新注入来不及保护间隙 | invalid-composition，禁止热修复；显式冷启。无关插件仍可 HMR。不能先封闭的图变更 BLOCKED |
| 禁用、卸载、离线移除 | 退出域先停接收，撤注册并清理待办，验证旧引用与任务不再能发起动作，最后才释放对应拒绝入口。旧负授权不能随 disposer 消失 | inert，未证不可达则保持保护或安全退出。重装必须重验安装连续性和恢复确认，再冷启；窗口关闭不算退出 |

状态与拒绝共用一次装配判定。先失效再异步清理，读取状态时重查；无法取得活状态的 UI 只能报不可用，不显示上次 ready。单一可选能力缺失仍按操作拒绝，不能误判为组合损坏。若宿主本身不能提供外层拒绝或安全退出，表中的状态只是目标要求，不能当作已经拦截的证据。

## 失效与限制

[原生 Full 及旧引用](../../reports/2026-12-13-stage-5e-vor-03-entry-review.md) 不能只靠 tools/execute 和 confine 守住。已激活双登记切换的 v1 是反例，v2 无法关联 Session，v3 缺激活 Native 直接调用对照。尚缺 Native 受管直调、换图时旧引用和异常 Enhanced 实际入口的连续拒绝证明。不能假设 ctx.effect 的 dispose 必然执行，亦不能靠离线卸载时写 marker。安装连续性不明不恢复旧授权。

## 验证与追踪

VOR-02/03/20/22/24。冻结 activation.ts:74 起为已有验证点，management.ts:1060 的文件存在检查不足以证明全部离线生命周期。冻结 evidence/stage5c2/results/safety-composition/composition-summary.json 中 mixed/partial 的判定均拒绝 provider-brand-mismatch，brandedFs=true、brandedSandbox=false 却报 status=ready。此 SG-03 反例须同时核对状态纠正、真实工具零副作用和显式冷恢复；样本未执行真实工具。对照[冲突测试](../../../tests/provider-conflict.spec.ts)与[运行协议](./execution-v1.md)复核恢复。
