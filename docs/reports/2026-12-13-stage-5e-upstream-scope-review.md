---
schema: 1
id: report-2026-12-13-stage-5e-upstream-scope-review
type: report
status: recorded
lang: zh
date: 2026-12-13
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: blocked
---

# Stage 5E · RB-019 Upstream Dependency & Product Scope Review

## 范围与结论

维护者已接受 [RB-018](./2026-12-13-stage-5e-reservation-validation.md)，同类实验结束。**建议保留完整业务目标，分期审查设计。5E 仍 BLOCKED，8/11，5F NOT READY。** [5D 登记表](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)允许维护者书面限定架构范围，子集验收不代表全量成立。

| 裁决项 | 真实剩余阻塞 | 建议维护者选择 |
| --- | --- | --- |
| 03 | 正常异步调用可跨撤权消费旧策略 | 优先保留 Native 附加写，要求消费时可失效。局部冷启作后备 |
| 01 | 单槽可排序，真实交付缺证 | 保留 [ADR-0078](../decisions/ADR-0078-locked-execution-reservation.md) 和原 Host，按入口补足 |
| 18B | 普通文件被替换与授权越界需分开判断 | 建议限定目录项语义，暂不启用原 R2，不放行按名替换 |

## 验证环境

2026-12-13，baseline 为 develop 入口，另含未提交的 5E 文档。“可实施”仅指已有接缝能承载该项职责。

- RB-018 的 DSH 0.2.2-rc.5 固定在 `9c2670d3bce5275e0d1610272958121af87787bb`。下文上游路径相对该提交的 `packages/`，可用 `git show <提交>:packages/<路径>` 复核。冻结 Stage 5C.2 为 `a484866c829d56931dab13d90a4f36b8a2b3636e`。Lab 的 V3.pin、observe.mjs 与制品摘要见原报告。
- [现行插件](../../package.json) 0.1.26 和[开发 pin](../reference/compatibility-matrix.md) DSH 0.2.3-alpha.4（`da0d9842537f4ce472691d53ad9467eaa5a0b0a8`）另作接缝对照。未将冻结 Native 实验归因给现行替换式 Provider，未推断其余版本或更换支持矩阵。
- 对照[产品定义](../requirements/product-definition.md) PRD-002–008、[本地需求](../requirements/local-workspace.md) FR-LOCAL-003–006/012 和[目标合同草案](../target/contracts/behavior-v1.md)。

## 结果与证据

### 1 · VOR-03 先看谁能在撤权后发起什么

按 [D04 §9](../decisions/ADR-0060-profile-identity-and-workspace-membership.md) 和 [0076](../decisions/ADR-0076-host-relative-security.md)，不对抗任意恶意同 UID 代码。可信插件的误用、并发、失权和 Agent 可触发的旧权限消费仍在内。只计插件增量和生效限制，先扣除主根、临时目录、配置与其他登记的独立权限。

**V3 实测。** observe.mjs:33–39,142–151 由观察器保存绑定方法与 policy，正写后撤回。revision 2 → 3，新解析拒写，再主动重用二者写入成功且有独立回读。未拆分引用。普通 Agent 参数不提供这组 JS 对象，所查工具未见整组主动重放。该实验不能证明撤权后新工具调用成功。

**来源与撤回。** 冻结 `src/stage5c2/management.ts:175–198,794–840` 在工具前按活 Session 准入登记。`:636–672,711–715,785–789,940–944` 先提交再刷新，Follower 收到通知才撤登记，未见等待所有消费者。rc.5 `sandbox/sandbox-policy/src/index.ts:50–57,208–219,232–260` 合并登记和配置，`tests/policy.spec.ts:200–220` 断言注销后旧数组不变。`fs/fs-sandbox/src/index.ts:156–177` 优先用实参。重解析路径不会刷新权限，当前方法也可能消费旧策略。下表为源码判断，C 表示 Authority 撤权事务提交。

| 入口与条件 | 真实调用链及停顿点 | D04 判定 |
| --- | --- | --- |
| 撤登记完成后全新 write、edit | `core/tools/src/pipeline.ts:200–214,302–309` 经预检、审批和派发。`fs/tool-fs/src/sandbox.ts:89–113` 每次依 Session 解析。`fs/fs-sandbox/tests/fs-sandbox.spec.ts:97–126` 按次解析，卸载后预期拒写 | 健康绑定且无其他授权时，没有跨调用取旧 policy 的证据。C 已提交但登记尚未撤除是另一窗口，不能用 fresh 对照排除 |
| 已派发的普通文件工具 | `fs/tool-fs/src/write.ts:112–124`、`edit.ts:120–140` 先取策略，再等路径和 intent，最后调用当前 fs。可选的单次审批另有等待。进入 fs 后还有实例队列和暂存 | **正常流程可跨越撤权**。取策略 → 另一 Host 或管理入口撤权 C → 首次调用写方法，或暂存 → C → 最终发布。前者无需留存旧方法，后者有 [A1 stale](./2026-12-13-stage-5e-vor-01.md) 佐证。两者均未证明普通 Agent 重演了 V3 |
| 多步工具及插件直调 | `fs/tool-fs/src/apply-patch.ts:46–47`、`patch/index.ts:30–35`、`patch/execute.ts:40–90` 在计划、预检和循环各项间传同一策略。`fs/tool-str-replace-editor/src/index.ts:249–270,345–369` 在解析与写之间还会 stat 或读原文 | **启用时可达**。前一步已开始不能覆盖下一步。插件可经公开服务直接消费，封住工具派发不足。insert 最后调用 writeText 仍是编辑意图 |
| bash / pwsh 前台、后台与超时转后台 | `shell/tool-bash/src/index.ts:285–304,504–553`、`background.ts:117–124`、`shell/tool-pwsh/src/index.ts:529–576` 在等 cwd 前已取策略，spec 进 starter。`jobs/jobs-local/src/index.ts:214–252` 同步调用 spec.run，后续 confine 异步 | **启动前可跨越撤权**。风险来自准备与实际启动分离，无需假定 Job Registry 延迟调度。转后台、查询输出与等待原进程没有重新启动。Windows 原生进程不据额外根扩权，不能从 POSIX 外推 |
| Workflow 插件的异步 Job | `workflow/tool-workflow/src/index.ts:276–297,436–455` → `workflow/workflow-ptc/src/index.ts:155–175` 捕获父会话策略及服务 → `host.ts:280–299` 等 cwd 后传入 runtime.resolve/run | **插件正常保留引用**。Job 及前台路径都会把快照带过等待。引擎卸载与已交给持有者的 run 寿命分离。不能只检查管理行是否还在 |
| 持久 PTC 的下一次 run_code | `core/tool-executor-ptc/src/ptc.ts:357–370,685–700` 普通同模式调用传 Agent 作 stateOwner。`ptc-runtime/ptc-runtime-node/src/execution.ts:84–109` 复用时比较 mode、workspaceRoot、sessionId，未比较附加根。`policy-processes.ts:25–30` 监听模式变化 | **有条件的跨调用风险**。即便新 spec 已无该根，仍可能向旧 worker 交新程序。其 `tests/persistent-sandbox.spec.ts:54–82` 在非 Windows 明确预期 release 前仍可写，:84–119 区分从未启动的 worker。允许原程序继续，不允许凭此免验下一条程序 |
| Agent PTY | `terminal/terminal-bash/src/index.ts:204–228` 在启动时解析。后续 send 按 owner 和终端 ID 路由，见第 2 节 | 新输入走旧进程的权限环境，无须旧 policy 参数。原进程继续运行和再次提交指令分开判断 |

rc.5 `bundle/base/cordis.patch.yml:96–97,234–300,407–416,519–524,542–543` 含 jobs-local、平台 shell、文件工具和 Workflow，关闭 apply_patch 与 PTC 工具执行器。`ptc-runtime/ptc-runtime-node/src/config.ts:36` 默认 per-call。持久 PTC、其他编辑器和终端按装配判定。普通 write 的风险不依赖选装路径。

#### 03 的三种处理方式

三案保留 [0058](../decisions/ADR-0058-single-artifact-dual-activation.md)、[0059](../decisions/ADR-0059-three-state-stored-and-effective-grants.md)。两端均可读取、编辑、持久化、迁移和回读同一 Registry 的 inherit / read-only / read-write。默认 Native 只在 Effective 层将 inherit 映射为受限读写候选。Enhanced 显式开启，保留完整合同。

| 方案 | 保住的能力与用户代价 | 成立条件及合同影响 |
| --- | --- | --- |
| **A 优先，原生可失效授权** | 保留日常跨仓写和在线变更，依赖上游在实际执行时核验。仅通知失效仍有时间差 | 原生区分配置与插件贡献。按来源、活 Session/epoch、调用和根代次绑定可撤回的增量，保留原生 Provider。复制、展开或序列化出的路径本身不能兑现该增量。实际消费与 closing、C、换代同序，旧方法、旧 Job、持久输入和退役均覆盖。允许同等语义的现有接口，不要求上游理解 SQLite 或提供执行服务。维持 CD-A09/A10 |
| **B 局部后备，冷启动生效** | 仅影响不能热退役的 Native 增量。新增或扩权可先保存，当前端继续较窄，重启重验后才使用。撤回、移除、降级和新增限制须显示仍未提交及仍有效的旧范围。用户可能需退出多个相关 Host | 先封闭新增消费与并发加入，保留旧拒绝，证明受影响旧执行者、Job 和可再输入通道已退役，再按最新状态确认并提交 C。无法证明则拒绝变更或保持未提交，不能先报成功。旧代退出后重新准入。若要求提交后旧端继续新写，将直接改动 0066/0068/0078，建议拒绝 |
| **C 最后选择，缩减特定 Native 附加写** | 对受影响版本与路径不发布该增量，连同 inherit 派生写和固定写一起受影响。保留成员、读取、管理、独立可证的保护及无关原生行为。默认模式的跨仓写和迁移体验受损 | 必须逐版本、平台、工具和操作书面批准。现有缺证按 [0072](../decisions/ADR-0072-native-capability-allowlist.md) 最小拒绝，不等于可永久删除必需能力。已交付的旧权限仍须先安全退役。只有同环境 Enhanced 已证补齐时才建议切换 |

**B 单独不足。** 两次冷启之间仍有死亡、断连、根重定向、工具限制改变和换图。无法持续封闭新消费就不能发布。待生效请求不授权，冲突、取消或换代后须重核计划与确认。已提交状态各端共享。

**03 还有持续拒绝问题。** [v1 生效后 Full 写](./2026-12-13-stage-5e-vor-03.md)仍违规，v2 不可判定，干净未激活 Native 的 v3 G 按 A1 披露。V3 的 8/8 仅支持特定 Session 切换否决，未证已 Full、恢复、单次提权、HMR 或退役。仅保护实例也须先验原生范围、重叠和拒绝覆盖。插件可做同代双引用核对、状态推导、入口初始拒绝及迟到结果失效。若换图会先移除最后拒绝点，还需宿主在服务暴露或撤下前允许拒绝或排空。异常 Enhanced 须自首次可达起守住原生下限。混合、缺失、错代、坏 schema 须在写 marker/grant 和发生受影响副作用前拒绝。SG-03 虚报、真实拒绝、显式冷恢复分验，见 [E-06](../target/architecture/lifecycle-v1.md)。

### 2 · VOR-01 逐项定位最后一次交付

按 [E-05](../target/architecture/execution-v1.md)，S 为真实开始或可信执行层不可转用地接收固定动作。C 或换代 G 早于 S 则零启动。仅死亡前已完整绑定、未观察失联且原 Host 原代连续持锁时，允许跨 Owner 意外死亡开始至多一次。每 Store 一槽，已知失效作废，未知不重放。排除独立晚启动者才解锁，不持锁等进程退出或后续输入。

[V1](./2026-12-13-stage-5e-reservation-validation.md) 八例保留同步排他创建、C/G 等待、无关事务继续、退出及丢回执证据。**不重复锁验证**。持锁者身份、迟到完整答复及跨平台崩溃残留未证。[A1/A2/A3](./2026-12-13-stage-5e-vor-01.md) 的 stale 和 gap 无合法绑定，不能追认。

**可实施范围。** 可以直接实施下表中间列的入口校验与原生行为保留。依赖插件增权的完整文件发布、受限启动、后续输入目前均缺至少一个必要条件。纯拒绝与无关原生操作不占槽，普通撤权不自动终止已启动进程。

| 必需路径与现有接缝（rc.5） | 插件可直接承担 | 真实 S、最小缺口与处置 |
| --- | --- | --- |
| 文件准备。`fs/fs-local/src/index.ts:216–296,348–375`，`fsio.ts:615–650` | 保留原生 resolve、intent、版本错误和结果。Enhanced 可在品牌 mutation 入口拆步，固定对象、内容、长度和模式 | 递归建父、建暂存、有限块写及安全元数据各自有副作用。需要实际执行者在每个独立动作前可等待准入并一次交付。Native 没有覆盖全链的生产接缝。inspectTemp 已晚，不能占槽等待整个 writeFileAtomic |
| 排他新建。`fsio.ts:651–656` link | 可保留 createIfAbsent 及目标占用时的原生错误。固定父和源后，Enhanced 可直接选择等价本地排他原语，不必要求上游另造锁 | S 为受约束的排他发布。Native 需可接管该单步或由原生执行同等检查。单次零字节创建、同名冲突拒绝都未证完整内容、源、清理及受管并发。条件不齐不开放整条 write |
| 覆盖、edit、patch。`fsio.ts:657–668` replaceFile 或 rename | 可保留差异、换行、版本与原子可见性，区分工具原意 | S 为满足 18B 条件的一次发布。需要在真实替换处绑定目标、来源与安全属性。Windows 目标消失后的重建另判，不能共用旧准入。普通按名替换仍阻塞 |
| 删除、移动、清理。`index.ts:299–345`，`fsio.ts:669–686,697–703` | 可预验两端、保留补丁逐项报告与移动部分成功结果 | delete 和清理分别按预期对象移除。rc.5 move 先发布再另行删源，两次 S 间必须能停止，确认未删才报 sourceDeleted=false。原子移动才可同槽验双端。清理只动自有对象，不能因清理失败重发已成功发布 |
| 受限 bash、pwsh、首次 PTC。`shell/{bash,pwsh}-sandbox/src/index.ts:89–111`，对应 local 的 `index.ts:259/303`，`ptc-runtime/ptc-runtime-node/src/worker.ts:280–297` | 原 Host 可保留工具、审批、confine 准备、取消、结果、流和原句柄。在插件入口核对真实调用、runner、argv、cwd、最终环境和沙箱快照 | 最后可等待点须在参数固定之后，随后同步消费并返回原句柄。S 为可信层不可改派地接收唯一受限启动，否则等真正受限创建。若现有本地直启能证明这一点，无需新 spawn 服务。缺少在提交最终参数后中间 runner 不能自行另启任务的保证 |
| Agent PTY 启动。`terminal/terminal-bash/src/index.ts:71,204–228`，`subprocess/subprocess-local/src/index.ts:303–375` | 按 DSH_PTY_SESSION_ID 和活 Session 关联原终端、保存启动快照。无标记的用户终端直通 | 同样要求单次受限 launch。分离分配、实际启动、初始化输入与 ready。异步 spawnTerminal 返回不证明每个动作有序，不能占槽等 shell 就绪 |
| 后续 terminal_send。`experimental/tool-terminal/src/index.ts:251–286` → `terminal/terminal-bash/src/session.ts:370–406` → `subprocess/subprocess-local/src/terminal.ts:141–144` | 前后台可共享 owner、run、seq、完整字节串和长度校验，含提交回车。每次比较当前授权是否完整覆盖启动快照，不满足则拒绝并引导关闭或重建 | S 在真实写端有界接收。需后端说明容量、背压、一次接受或未接受、取消与终止、部分及未知结果。仅已接收的固定数据可续传短写。Job、前台探测、write 返回、回显都不足。`session.ts:287` 协议回复须限于协议，能产生新指令则同验 |
| 持久 PTC 后续程序。`worker.ts:260` channel.run | 在复用入口比较原快照并拒绝不相容的新程序。用户选择释放或重建，保留原任务 | 已有进程不重新 spawn。若入口后仍可排队，需在实际接受新程序处提供同等有界交付。只比较 mode 与 Session 不足，不得自动 kill 或无声丢弃持久状态 |

**接口边界。** `subprocess/subprocess-local/src/index.ts:210–240,250–270` 分流到 `spawn.ts:462–499` 直接子进程、Linux scope 或 Windows Job。直启已有同步调用，沙箱包装程序返回句柄仍不能证明已接收唯一受限动作。Windows `spawn-runner.ts:269–285` 还有异步启动。三类分别判定，不能为取锁而伪造同步句柄。PTY 的 [node-pty 排队与短写](./2026-12-13-stage-5e-security-contract-proportionality.md)也不能从一次 ACK 推断积压有界。原 Host 保留取消、输出结束、进程归属与回收，不承诺崩溃后无损恢复。

**开发版本复核。** alpha.4 的 `sandbox/sandbox-policy/src/index.ts:214–222,252–266`、`fs/tool-fs/src/write.ts:115–123`、`fs/fs-sandbox/src/index.ts:101–108,177–198` 仍传策略值，并增加 writeBytes 覆盖面。`fs/fs-local/src/index.ts:107–110,186–216` 委托 `util/file-operations/src/index.ts:23–48,475–509`。可选 linkFile、replaceFile、removeFile 和检查钩子未包住普通 rename、建目录及所有块写。持久 PTC `execution.ts:94–118` 仍保留启动目录，bash-local:259 和 terminal.ts:144 仍有相同限制。不能靠升级开发 pin 消除上述依赖。

[现行 fs](../../src/fs.ts)、[扩展 mutation](../../src/compat/fs-patch.ts)、[进程入口](../../src/process-fence.ts)与[终端差分测试](../../tests/process-fence.spec.ts)可复用作用域、工具封顶与用户终端分流。外层包装无法单独担保内部 S。上游只需暴露相应消费点并说明保证。平台原语或后端若缺语义，增加回调仍不足。无需统一代执、Supervisor、通用 RPC 或扩大锁粒度。

### 3 · VOR-18B 限定版 18B-3 值得保留哪一部分

[0069](../decisions/ADR-0069-physical-identity-and-remount.md) 授权目录。[18A](./2026-12-13-stage-5e-vor-18a.md) 不赋予每个文件永久身份。rc.5 `fs/fs-sandbox/src/index.ts:10–24`、`fs/fs-local/src/index.ts:105–110,348–375` 与 `fsio.ts:650–668` 显示原生路径、版本检查和最终发布分离，实例锁不保证外部换叶时对象连续。

| 改变了什么 | 产品判断 |
| --- | --- |
| 卷、授权根、父目录链、链接或重解析、受保护边界改变 | 强制重验，授权不得跟随新目标。保留 missing、withheld、redirected 与显式重新授予。已接受的[独立外部祖先移动](./2026-12-13-stage-5e-vor-18b.md)只限已开始动作及原对象，不扩展至受管协作 |
| 同一普通对象内容变化 | 现行 [18B-2](../decisions/ADR-0077-local-execution-boundaries.md) 已足够。保留原检查点、createIfAbsent 排他及 FS_NOT_OBSERVED、replaceIfVersion 与 FS_STALE_VERSION。检查失败不刷新重试，成功后不保证保住同期编辑 |
| 编辑器原子保存换了普通叶对象，工具明确只要求整份覆盖该名字 | **建议将对象连续性视为可裁决的额外一致性要求**。若可信父目录和直接子名就是授权单位、新旧叶均为已授权的本地普通单链接文件，且所有可达替换均保持安全等价，可接受检查后的同期修改被覆盖。仅 inode 改变不应推导根 redirected |
| 对象级审批、编辑、补丁、删除、移动、暂存来源、清理，或目标消失重建 | 排除在该例外之外。保留各自的来源、目标及操作条件。不能由调用者选择弱语义，也不能按底层 writeText 名称判类 |

**为何不直接采用原 R2。** [RB-017](./2026-12-13-stage-5e-bounded-closure-align.md) 试图同时允许换叶、证明来源独立并在效果处验证全部等价属性。对仅涉及内容冲突的普通保存，普遍追踪外部编辑器身份没有独立业务价值。建议只在能证明所有可达结果都不改变授权时免除对普通叶身份连续的额外要求。仍须排除受管协作越权，保持同域、同主体、工具上限、审批、拒写、链接关系与安全元数据，固定发布来源及内容。不能证明则保持原判。不得把未识别的替换方默认当作独立编辑器。

即使批准，[A1 external-swap](./2026-12-13-stage-5e-vor-01.md) 也缺等价证据。沿用旧 mode 或 DACL 发布到另一对象可能改变安全属性。先比较再按名替换、事后回滚、只在插件内排队均不能保证最终边界。[平台审查](./2026-12-13-stage-5e-vor-18.md)未给出通用的条件替换、删源或双端约束。受管 shell 还能在插件队列外移动目录，须有沙箱约束或等价的操作隔离。**该裁决只影响普通整文件覆盖，不能关闭删除、移动、来源完整性和受管并发，更不能代替 01 的开始顺序。** 批准前沿用 18B-2。

## 限制与未验证项

静态审查，引用测试为源码断言。运行、锁、工具与平台矩阵 NOT_RUN。未获得上游交付承诺，未穷尽第三方装配。[义务表](../plans/active/2026-12-12-stage-5e-obligations.md)中 02 等八项保持设计关闭，18A 不另计，19/25 设计完成。

## 后续事项

### 4 · 请求一次书面 ALIGN，以下选项均未生效

建议维护者批准限定设计范围，保留全部必需交付项。按[追踪矩阵](../plans/active/2026-12-12-stage-5e-trace.md)逐项签认。全拒绝、只读演示或空支持集不能代替 PRD-003。

| 分期范围 | 可纳入与明确排除 | 责任与退出条件 |
| --- | --- | --- |
| 本期可独立审查 | 单一 Registry、三态与迁移规则、成员和根重验、确认、能力判定、状态与诊断、空根原生直通。Files 浏览、上下文、Skills/LSP 路由限于独立可成立部分。涉及写盘、启动或授权变更的步骤继承对应门槛 | 插件维护者按 E-03–08 列明每项正路径、拒绝、恢复与真实入口。必须有可用的成员管理、读取和路由，缺前提不宣称保护或完整 Ready。不得据此替换现行稳定产品 |
| 保留必需的文件执行 | Native 走 A 或经单独核准且成立的 B。Enhanced 可自有逐步执行入口。按平台、卷区分创建、替换、编辑、补丁、删除、移动及清理 | DSH 原生消费方和插件适配方分别给出 03 的失效路径、01 的逐步 S 和 18B 的原语与受管并发依据。新建不能代替覆盖。明确每一必需变体的可判定正反路径后才回到设计验收 |
| 保留必需的进程和后续输入 | 原 Host 的 bash、pwsh、PTC、Agent PTY，前后台同规。按适用平台分别列出 runner、终端后端及复用通道 | 启动层提供唯一受限交付，写端提供有界接收。插件证明完整快照、组合失效及恢复。无写权限也须兑现已声明的限制。按依赖独立解锁，无需等无关平台 |
| 跨期不可拆 | 03 的首次可达、已生效保护的持续拒绝及安全退出，D1 的相关 Host 封闭，原生下限与安全恢复 | 任何一期若仍暴露不受控的增权、残留权限或无法兑现的承诺，相关范围继续阻塞。不能把它移到下一期。未具备执行条件就不发布该组合，不以此消除必需交付项 |

**需维护者明确签认的内容**

1. 是否按上表仅限本期设计验收，并按模式、精确 DSH、Host、平台和操作列明暂缓项、依赖、负责人及恢复门槛。选择 A 时保留 CD-AM-01/02、A09、A10，补 E-03/05/06/07 对消费失效、持久输入和退役的追踪。选择 B 另审 CD-A01/A04/A10、E-08 的待生效、撤回失败与多端提示。选择 C 须另审 0058/0059/0072、CD-AM-02/A07、迁移告知及 PRD-003、AC-LOCAL-002 的实际损失。
2. 是否仅对上述整份覆盖批准目录项语义。若批准，另立 ADR 局部修订 0076 E1、0077 18B-2 并交代 0078 §4 的暂缓处置，联动 CD-A11、A07 及 E-03/04/07 的意图、能力与负例。若维持原文，明确接受严格对象条件带来的该项延期。两案均保留 18A、R1、原生错误与受管安全义务。
3. 若限定范围获批，先按书面边界更新目标草案、追踪和分期验收清单，保留全量 11 项原账。逐项复判 E-G04/07（当前 BLOCKED）、E-G05/10（当前 PARTIAL），其余门禁沿用[前次范围](./2026-12-13-stage-5e-execution-review.md)。范围内有一条未封闭路径即不收口。范围外必需项回归前仍须先过设计复审，再由 5F 展开验收、6 给出真实证据。验收、冻结、阶段移交、实施和发布各自另行授权。

若要求本期即具备完整跨仓读写与进程能力，则现有证据不能支持收口。没有新的接口保证或书面范围裁决时，停在此处，不再追加同类验证。
