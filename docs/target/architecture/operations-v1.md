---
schema: 1
id: target-operations-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 原 Host 执行与文件效果

## 范围与依据

E-03/04/05 的执行适配。仅消费[共享合同](../contracts/behavior-v1.md)与[文件效果约束](../contracts/extensions-v1.md)。

## 目标规格

### E-03 文件意图

```ts
type FileBinding = {unit:'absent'|'path'|'object'; anchor:Hash}
type FileIntent = FileBinding & {guard:{kind:'createIfAbsent'}|
  {kind:'replaceIfVersion'|'expectedVersion'; versionDigest:Hash}|{kind:'unconditional'}}
```

Adapter 从原工具和每个实际动作导出 [CD-A11](../contracts/extensions-v1.md) 的意图。anchor 索引本地保留的授权根、实际父链、路径、端别和动作。absent 绑定预期空名，path 用于按路径授权的普通叶，object 另绑定专属对象条件。禁止按底层方法名推断、接受调用者自选或失败时降格。createIfAbsent 只能配 absent。版本摘要绑定原生令牌，原值留在原 Host，FsVersion 不作身份。编辑、删除、移动源的期望值及目的端原生写意图分别保留。摘要不能代替实参和核验。

### E-04 文件效果

#### 路径检查与原生效果

复用 [withOperation 与 checkedTarget](../../../src/fs.ts)。在同一操作帧中按 [18A](./storage-v1.md) 核根，从 displayPath 重新解析，逐组件核对链接、挂载、重解析点及可信父，先判 deny 和 protectedHome，再按实际写集合检查包含关系，只向下一层交付本次 fresh 目标。新等待改变依据、改派、回退或重取来源时在该接缝重验。原生检查后的普通系统调用间隙沿用 DSH 语义。无关 Full 操作按原生边界处理。

| 步骤 | 正向路径 | 停止与可见结果 |
| --- | --- | --- |
| 建父与暂存 | 核最近可信父及未建余段。沿用私有随机暂存目录、排他打开、本次句柄写入和同步。重新按名取源时核本次创建记录、父、来源与属性 | 冲突不接管。不得把外部内容当成本次载荷，禁止跨域继承 mode 或 DACL |
| 发布新名 | 保留 createIfAbsent 的排他发布和原生错误映射 | 抢占不转覆盖。暂存打开排他不能替代目的排他 |
| 覆盖、编辑与补丁 | 复用实例锁、原生 guard、匹配、换行与按名发布。补丁按实际新建、编辑、删除、移动逐项选路 | 保留原生错误、已完成项及跳过项。原生允许的回退只能在原意图内，新增回退先重验 |
| 删除、移动 | 按源版本及两端意图检查。单次按名动作保留原冲突方式，分步路径见下 | 无法保持两端约束的后端在发布前拒绝该变体。不得把移动拆成两次独立授权 |
| 清理 | 只处理本次创建记录中的残留，核对归属，不跟随替换路径 | 不明则保留并报告。清理失败不改变发布事实，不对外提供通用递归清理 |

**分步移动。** 同一调用保留双键排序与原生验证、读源、应用编辑、发布和取消点。在实际删源入口沿原帧重验源路径、类型及原期望版本，冲突保留源，返回 sourceDeleted=false 与 sourceFailure。未观察到删除结果时报告未知。不得在外层返回后补验。独立原生调用保持原状。

- rc.5 的 withLocks 属于私有实现，internals 是测试入口。仅包装原生 moveFile 无法插入复核。Enhanced 若在此版本承接分步移动，由本代文件 Provider 在全部相关 mutation 的共同入口按实例和排序去重的 targetKey 串行，双键持有至结果确定。移动在该边界内按原生规则处理 sourceBefore、hunks、换行、diff 上限、源 mode 与目的安全属性，复用公开补丁算法。保留发布前最后取消点，之后完成并报告两端结果。在本地非递归删除前执行上述复核。不得用两次独立的公开工具拼接，也不新增跨进程调度。
- 有公开文件操作环境的版本可在实际 remove 委派前接入，须核实覆盖及错误映射。单端委派、分步适配均需按版本证明与原生结果一致。无法复用原生实现时只适配缺失的文件步骤，禁止依赖私有导入或注入测试钩子。

**来源与残留。** 直接委派在原生权限域内使用原生私有暂存和清理。原生未报告的提交后清理失败不推断为无残留。插件自行暂存时在操作帧记录新建目录和文件、原父及来源，发布前若以名称重取则复核归属。只删除已核实的本次文件和空目录，发现额外条目、替换或结果不明即留报。无新增交接时不为不可见的原生内部步骤增加回调。

**受管协作。** 按实际交接检查谁能改变父链、暂存来源、端点或审批范围，以及另一调用会否因此用到本无的权限。移动后使相关路径缓存失效，另一 Workspace 独立重验。对新引入的共享路径、迟到回调或可改写来源，消除多余转交、复用原句柄或在消费前核实，仍可越权则封闭该具体组合。插件队列不能代表外部进程。已准入进程按自身快照运行、同路径普通内容竞争及[独立祖先外移](../../reports/2026-12-13-stage-5e-vor-18b.md)分别按原限制处理。无需普遍重叠域预订或全窗口锁。

按平台、卷、操作和真实后端填入 [E-07](./operation-capabilities-v1.md)。暂存来源、目的抢占、覆盖与清理分别验收。

### E-05 调用链与拒绝点

采用 [Owner 准入](./execution-v1.md)。原调用在发起 Host 内完成，保留同步签名、工具返回、背压、取消、流、退出和资源回收。按[组合守卫](./activation-v1.md)核对真实上下文与 Provider，不能用异步 IPC 改造同步句柄。无授权的同步组合只保留 [ADR-0035](../../decisions/ADR-0035-unadmitted-confined-spawn.md) 允许的本机保守形态。

**Native 文件增量候选。** 仅对真实 workspace-write、可核实的本地普通 mutation 审查 [A](./ports-v1.md#native-方案-a-的最小宿主需求)。不改 Provider 行、实例身份、原型或全局 resolve，不在 Session 注册写根。

1. 复用 tools/execute 绑定实际 dispatch 和审批。原生工具照常解析基础策略和写意图，二者均不携带插件增量。在可信适配器能直接委派的公开 mutation 入口才建立 A。核实活 Session、原生 Provider、调用者、最终实参、当前策略与审批，重取原生基础权限并与原请求上限核对。来源、原生额外根、旧登记或嵌套绑定不能分辨则不交付增量。
2. 保留独立原生权限。对当前目标经 E-04 判定，仅把所需且通过上限的本方根并入该次私有 policy 副本的 additionalWritableRoots。直接传给已核实的原生方法，沿用 checkedTarget 和原错误。禁止经公共 resolver、可变共享数组、第三方包装、日志或回调转交。若其内部再解析可能越过本次边界且无可用检查点，不开放该变体。
3. 以调用结束、异常或取消结束本次委派。已准入操作可按快照完成。旧原生引用没有取得插件增量，保存的适配入口每次重取绑定和 A。下一 mutation、并行或嵌套请求不能继承。原生独立权限可能与 L2 冲突，另依 [X01](./activation-v1.md#逐入口拒绝与恢复)。
4. 有公开形参不保证可在不改变 Native 身份的条件下接入。逐方法证明可用的公开委派位置、无其他消费者及真实上下文。普通内置工具若无法约束委派，只对该增量返回 native-contract-unsupported。不得用临时 Session 登记补齐。进程、PTY 和持久执行不继承文件证据。

[EXP-03A](../../reports/2026-12-14-stage-5e-vor-03-final-poc.md) 证明实例公开方法与 aroundTool 可在所测 CLI 组合接通。选择保持实例和原型的局部适配，按真实派发建立仅在调用期有效的上下文，在首次匹配的 mutation 核对活 Session、本地环境、信号、参数和基础策略。授权仅取 Owner 当前判定，禁止从请求 ID 或异步上下文本身授予。该样本仅覆盖单一 mutation 的 write 与指定版本的 edit。多动作工具须分别准入。

**其他入口。**

- Enhanced 在 [MultiRootFileSystem](../../../src/fs.ts) 每个公开 mutation 接 withOperation，源与目的共用一次快照，按 checkedTarget 获取新解析目标并检查 deny、home、写集合和原意图。apply_patch 每次底层 mutation 分开准入，保留失败、部分结果和后继跳过。暂存、同步和发布不再各过 Owner，仍须满足上节条件。
- bash、pwsh 和 PTC 由[公开执行入口](../../../src/process-fence.ts)在真实异步调用前接准入，同步 confine 与 spawn 在有效操作帧内核对本次 profile、真实参数、环境、cwd、方言和目录。Full 分支也进 fence。后台延续保留同一句柄，Workflow 等待后独立发起的调用重取权限。异步启动不要求新 runner 握手。
- 持久 PTC 每次 runtime.run 先准入。用实际 runtime 实例与 stateOwner 对象关联本地启动策略、HostRun、Session epoch、Key、环境、授权代次、可写集合、deny、工具 cap 与审批边界。在首次可能创建 worker 前记录保守上界，即使启动、取消或返回未知也不假定 worker 已销毁。新 run 必须覆盖该上界，最小路径要求等同且无一次性豁免复用。保留原生并发拒绝。关联不明、已有未知缓存或权限收紧时拒绝复用并提示显式释放重建。只在同一实例 release(owner) 完成且无未决 run 后清关联，不静默丢状态。自动重建同样要受本次准入覆盖。per-call 直接走启动，已运行程序不受追收。
- Agent PTY 按 DSH_PTY_SESSION_ID 核对活 Session，在启动入口准入并重新生成受限 profile。无标记用户终端直通。原 Host 持有进程、终端 ID、所属 Session 和启动快照，后续 send 沿用原生归属检查与输入队列。终端退出撤引用，ID 复用、失去归属或不明句柄不得附着。重开另准入。协议回复不发授权。

**持久环境的增量隔离。** 若原生调用者仍持有同一个 stateOwner，单独包装 run 后恢复原方法不能隔离带增量的存量 worker。优先沿用原生按对象分区的能力。只在首次建新环境或显式释放后，由受信适配器按实际 runtime、原 owner 对象和活绑定保留一对一的私有 owner 对象。外部仍用原 owner。仅在本次准入及快照比对成功后向真实 run 传内部对象，原 owner 不能命中该环境。不得以相同 ID 或新包装重建映射。外部原生权限已足够且无插件增量时无须换键。

同一关联覆盖 run、显式 release、会话结束、换根及运行时失效。释放只允许清理，等待在途结束及真实 release 完成。支持 state-lost 的版本须按原提供者与内部对象关联失效，向原 owner 传达一次状态丢失。不得将内部对象暴露给可另发程序的调用者。受控退役先停新 run 再清理。强制移除后新调用不能取得内部对象，旧包装也不得沿用失效绑定。若已有共享缓存、实际代理泄露关联、清理或事件不能保形，禁止该增量变体，不能暗中换空环境。必需变体无法隔离时须由运行时在下一次 run 前核验或失效旧关联。该路径仅为接口设计，按 [X13](./activation-v1.md) 分版验收。

对于依赖插件增量或生效保护的请求，Native 下 read-only 会话固定写、Full 无法减去 deny、策略含无关额外根或可写 tmp 覆盖只读根、未知工具身份、无法保护 home 均显式拒绝。Enhanced 先按根派生写集合，再交 [方言](../../../src/dialects.ts)；Seatbelt 追加 deny，bwrap 后置只读 bind，Landlock 无法做减法改用已证 bwrap 或拒绝，Windows root-set SID 只授交集，Full 需独立 deny runner。保留[平台限制](../../reference/platform-capabilities.md)。

真实 dispatch 的祖先上限逐级求交，非法 toolAccess 封顶全部附加写；仅核实 [LOCAL-006](../../contracts/local-authorization.md) 的 allowed-once、reason 前缀、callId 与较低 standing mode 后豁免本次允许的限制。父级限制、protectedHome、失权、组合及环境边界不可越过。不得给子调用、后台后续动作或 PTY 输入复制标记。

## 失效与限制

无法证实每次独立调用、旧引用失效或文件约束时阻塞受影响组合。原生并发的适用范围见 CD-A11。

## 验证与追踪

VOR-01/03/05/18/23。[进程回归](../../../tests/process-fence.spec.ts)与 [RB-019](../../reports/2026-12-13-stage-5e-upstream-scope-review.md) 区分现有接缝和待证覆盖。
