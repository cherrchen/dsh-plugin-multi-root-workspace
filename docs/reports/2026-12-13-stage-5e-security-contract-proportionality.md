---
schema: 1
id: report-2026-12-13-stage-5e-security-contract-proportionality
type: report
status: recorded
lang: zh
date: 2026-12-13
baseline: 8da32aefef6d024a356bf44e512e7ffaeb2da3ed
result: blocked
---

# Stage 5E 安全合同适度性复核（Security Contract Proportionality Review）

## 范围与结论

截至 [RB-013](../plans/active/2026-12-12-stage-5e-design.md)，**可提交统一 ALIGN，尚不可冻结**。设计仍需证明两点。插件从首次发布到安全退出能控制全部受管路径，每次动作开始时授权和对象均有效。

已认可 01 有界完成、02 管辖限定、18B 独立外部移动例外。落实条款与 03 仍待裁决，见[集中决策包](./2026-12-13-stage-5e-security-align.md)。未改动现行合同、accepted ADR、目标草案、[义务登记](../plans/active/2026-12-12-stage-5e-obligations.md)或原实验结论。

| 项目 | 原设计额外要求 | 建议保留的最小责任 | 对设计阻塞的影响 |
| --- | --- | --- | --- |
| 01 | E-05 同持锁进程进入最终原语、实际创建目标、输入不再排队及跨崩溃托管 | 最终重验与单次有界提交同序，后续独立动作重验 | 不要求逐字节撤回和无损接管，仍须消除失权后启动的窗口 |
| 02 | E-04/05 从启动清点非退役实例，未知可达性纳入限制屏障 | 先登记再发布，按真实权限和承诺覆盖受影响域 | 删除无关冷启动依赖，保留可离线消费的旧策略问题 |
| 03 | E-06 对管理行缺席也追溯至建树前隔离 | 未生效不增权，生效后兑现，异常不削弱宿主，退场不遗权 | 纯原生启动缺口待取舍，生效后 Full 与旧引用仍须解决 |
| 18 | E-04 要求发布时整条祖先链持续在根内 | 18A 根身份与恢复，18B 单步对象与受管路径安全 | 移除指定外部移动的普遍阻塞，保留换目标与受管竞态 |

## 验证环境

- 2026-12-13 只读核对。元数据为 develop 的 Git 基线，RB-013 计划、报告及 [TO-BE 草案](../target/README.md)来自本次工作树，含未提交文件。现行基线见[产品定义](../requirements/product-definition.md)、[本地授权](../contracts/local-authorization.md)、[Registry](../contracts/root-registry.md)与[实现边界](../architecture/local-workspace.md)。
- 读取 DSH 标签 dsh-v0.2.2-rc.5 对应 Git 对象 9c2670d3bce5275e0d1610272958121af87787bb。01、02、03 v3 的 pin.json、Lab 安装源与 Git blob 分别 18/18、18/18、23/23 一致，有重叠。下文上游路径相对 packages/，省略 src/、.ts，vendor 单列。另核对冻结 PoC a484866c829d56931dab13d90a4f36b8a2b3636e 的 management.ts 和 safety-composition/composition-summary.json。
- 五个独立 Lab 的 SHA256SUMS 摘要与原报告相符，逐目录执行 `shasum -a 256 -c SHA256SUMS`，01/02/03/18A/18B 各 60/29/23/12/11 件通过。抽查 v3 事件与观察脚本，核对 node-pty 1.2.0-beta.15 两份 JS 摘要与[检查点](./2026-12-12-stage-5e-readiness.md)一致。运行观察沿用 Darwin arm64 冻结记录。

## 结果与证据

### 判断顺序与责任层次（Host-relative Security Model）

按 [D04 / ADR-0060 §9](../decisions/ADR-0060-profile-identity-and-workspace-membership.md)，信任正常同 UID Host，覆盖 Agent 越权、误装、泄漏、崩溃及合理竞态，不对抗任意同 UID 恶意程序。比较同一 Host、用户、会话、工具、审批、模式、目标和环境下移除插件贡献后的 DSH 能力。先找增量，再独立查有无已承诺限制。原生允许写入也可能违反第二项。

| 层 | 判断与归属 |
| --- | --- |
| L1 强制 | 额外根、可复制策略、代理、缓存或替换 Provider 带来的新能力必须有当前授权。安装、失败及退出都不能产生旁路。未知来源不发放 |
| L2 强制 | 对已承诺的范围实施只读、工具上限、protectedHome 和失权拒绝。standing Full 不能消除它们。保留 INV-LOCAL-006 精确单次审批例外及其不可解除项 |
| L3 兼容 | DSH 负责原生权限、原生审批和本身的工具语义。插件负责保留原生安全下限、结果和无关操作，包括空根、无关工作区及用户自己的终端 |
| L4 单独论证 | 无插件时持续拦截、逐字节撤回、无损恢复 PTY 均不默认承担 |

### 01 · 开始、完成与独立调用

沿用 [ADR-0068](../decisions/ADR-0068-revocation-and-in-flight-timing.md) 的 C = 权威事务 COMMIT。建议将 S 从 [E-05](../target/architecture/execution-v1.md) 的内核时刻改为**可信执行层实际承担一次确定动作的时刻**。以可观察的接口保证为准。

| 概念 | 建议判据 |
| --- | --- |
| Request Admission | 依实时 Authority、成员、Host 能力、真实工具和会话策略作本次准入。绑定调用与版本，仅准许准备 |
| Queued but Not Started Operation | 仍待调度、审批、选目标、组装、外部放行或可由另一个执行者稍后独立发起。ALLOW、Promise、普通入队、无界重试均在此列 |
| Operation Start | 在能与 C 及失权排序的最后一段，重验并一次消费步骤，可信层开始执行或不可转用地接收已封闭动作。对象、参数、最大工作量、终止条件、执行者均确定，无后续授权选择。仅接受票据或可延迟再派发的任务不算 |
| Bounded In-flight Operation | 已过 S，只剩同一对象、同一载荷的有限工作及必要收尾。事先限制字节、次数或单次原语及资源占用，禁止续添、换对象、无界积压或自动重放。不要求内核按时返回 |
| Execution Snapshot | 记录运行实例、Store、Workspace、Host/Session epoch、代际、revision、授权 incarnation、实际根与拒绝、工具上限和沙箱。已运行进程沿用创建时限制，可长时运行；快照仅供覆盖比较，不签发下一次执行权 |
| Subsequent Independent Operation | 另一次发送、重新启动、换目标、新批次、独立发布、删源或由回调追加的步骤。即使沿用同一 job、会话或进程也重新准入 |

在 S 核对 Lease、连接、generation、revision、incarnation、当前策略与对象。漂移先使旧步骤作废。C 在前则旧权不得开始，S 在前则仅该动作可完成，完成或可见时间可晚于 C。Owner 死亡、失权或断连在 S 前同样阻止开始，不等接管通知。若重验与提交之间还能暂停并跨过失权，接口不合格。已开始但丢失应答时查结果，未知即报告未知，Registry receipt 不能证明外部动作完成。

| 操作 | S 的候选边界与后续处理 |
| --- | --- |
| 新建 | 已核验父对象上的排他创建，或固定暂存源向预期空名的一次排他发布。建父目录、写暂存与最终发布各自有副作用，不能以写临时文件覆盖后续发布 |
| 覆盖、编辑 | 绑定源、目的对象及适用版本的最终替换开始。冲突须无误写，拒绝无保护的按名重试。补丁跨文件分步判定 |
| 删除 | 开始对核验过的父目录项和预期对象做单次删除。递归、重试及残留清理无整批豁免，清理限能证明归属的对象 |
| 移动 | 原子 rename 同验两端权限、对象、冲突规则与边界变化。rc.5 fs/fs-local/index:299–346 先发布再删源，两次 S；中间撤权则停止删源，确认保留源时回报 sourceDeleted=false，未知单列 |
| 受限进程 | 可信启动器承担一次固定目标、argv、环境、cwd 和不可放宽策略的启动。confine 返回、包装器句柄或仍能另选目标的队列不足。不能证明单次交付则以实际受限创建为界。普通撤权不主动 kill，重启另验 |
| Agent PTY 输入 | 每次发送在真实写端比对原快照仍被当前授权完整覆盖，绑定原 run、有限字节、顺序和一次提交。前后台同规。失配拒绝并引导关闭或重建。自动协议回复须限定协议内容，能携带独立命令的路径同验 |

**[ALIGN-01](./2026-12-13-stage-5e-vor-01.md) 重判。** A1 在 fs/fs-local/fsio:643–668 的 inspectTemp 后撤权，随后才发起最终发布，stale 仍是反例。同步持锁样本支持局部排序，external-swap 另归 18B。真实 Host 仅见调用后撤注册、随后可见，缺 S 证据，不单凭可见时间定违规。A2 已运行进程继续写和准备中拒绝符合方向，有限流控、去重及句柄样本未证生产启动等价。A3 拒旧输入为正例，Owner 死后退出或继续均不要求无损恢复。独立托管者在死亡后才释放旧请求写出 gap 仍违规。

rc.5 terminal/terminal-bash/session:399 → subprocess/subprocess-local/terminal:141–144 → node-pty lib/unixTerminal.js:286–346。队首先尝试异步写，短写推进 offset，EAGAIN 再试，后项可仅排队。已开始的固定输入继续交付不要求逐字节重验。公开 write 返回没有给出后项已开始、积压上限或排空证明。优先查能否在入口限额并确认单次移交、背压与终止；无法证明时该输入路径维持 UNVERIFIED。既不把任意 write 当 S，也不据此要求重写后端。

### 02 · 从首次发布到可证明退出

[ADR-0066](../decisions/ADR-0066-mixed-enforcement-hosts.md) 的共享 Stored Grant、Workspace Membership、实时 Authority、本 Host 能力四项合取不变。Host 管辖按运行实例，Workspace 按 Store 与 Session 原始主根拼写。管理端的 Owner 职责始终受 [ADR-0061](../decisions/ADR-0061-sqlite-authority-and-fencing.md) 约束，不因本机没有执行权而消失。

1. **进入。** 未加载、仅查询或尚未取得权限且未承诺保护的干净实例可留在外部。在首次交付可消费的正权限之前登记，包括注册 writable root、交出可执行策略、句柄或委托启动。建议仅承诺限制的 Host 也在首次声明前登记对应域。只有 Stored 记录不代表此 Host 已经承担保护。
2. **发布。** Owner 在同一顺序器内让登记与限制域封闭（closing）排序。先验证真实进程、通道、Profile/Store、HostRun、Core、模式、双 Provider 引用、激活代次、能力 epoch 与 Authority gen，登记成功后才能开放。先加入者纳入，后加入者在域外等待，重读后再开。答复丢失按可能已发布处理。Native/Enhanced 与 Owner/Follower 正交，客户端、Desired、共享代次数值不能证明能力。
3. **失联。** 本地失权即停新正授权，旧否定边界保留。Owner 将尚可能消费旧权的域记为 uncertain。注销、超时、模式切换和卸载不能删除责任。若某条路径从一开始就能离线使用旧权且不能随失权关闭，禁止首次发布，事后拒绝撤权无法修补这种缺陷。
4. **退出。** 先封新动作和后续输入，使未开始项、注册、已复制策略、引用、代理及延迟回调不可再发起动作。核实已承诺限制完成交接或经明确退出流程结束，宿主恢复干净原生组合，再记录退役。单独追踪已开始动作和运行快照，不等进程自然结束，但须排除新增指令渠道。证明不足保留锁闭，必要时核实实例和可代执者已退出。
5. **接管。** 新任持 Lease 推进持久 gen，清点未退役风险和代理，废弃旧连接、证明、票据和输入权，按回执查清未决事务。重新认证、核验能力和最新授权。接管后恢复附加写仍按 [ADR-0062](../decisions/ADR-0062-plan-bound-confirmation-capability.md) 生成新计划并一次确认，重连不等于接管，也不能靠重连自动复用旧权。

| 变化 | 最小协调 |
| --- | --- |
| 撤销、降权、新负授权或能力收窄 | 对可能开始冲突动作的域设真实屏障。若所有 S 必经同一受序入口且无本地旁路，在入口封闭即可，不必逐 Host 等 ACK |
| 本地仍能独立执行，或受管组合将换图 | 须在撤防或 C 前使相关入口持续锁闭，取消未开始项，事务内复核名单与证据，裁决后重读才解封。失联、名单漂移或只能证明某次 ACK 时拒绝变更并告知未提交，不能假报撤权成功 |
| 纯扩权、展示或缓存刷新 | 扩权仍需确认、提交和新准入，无新增限制时无需旧权屏障。通知与投影允许滞后，标明版本和失联。影响其他域的冲突须计入，不能整 Profile 停摆 |

[ALIGN-02](./2026-12-13-stage-5e-vor-02.md) 两向各三轮、144 次 Agent write 支持共享 revision、只读会话下固定写权限分端准入和局部阻断时 B 主根可写。冷启有 launcher 先消费的前提。单一路径 seal、驱动拒绝及 30 种模型调度未证事务内持续封闭。gap 拒写可保留，不能外推至死亡瞬间；g=4 后未经确认的 post 成功仍违规。无需重证方向性，缺的是首次发布与并发收紧、失联、退役和恢复的实际接口。

### 03 · rc.5 的保护起点与退场

建议按下表区分六项。**起点待 ALIGN**。保护对象须能定位到当前 Host、Workspace、会话策略和具体限制。登记界面即说明适用范围，不能等到发生写入才提示。

| 责任 | 对用户呈现及失败处置 | 性质 |
| --- | --- | --- |
| 原生与未生效 | 未装或干净退出沿用 DSH。建议首次启动无旧权的 Native 允许原生操作，显示“已登记只读，本 Host 尚未保护，Full 仍可写”。完全缺席时插件无法显示，须在登记、停用、文档及可见管理端提示，未知 Host 不显示受保护 | L3，若采纳即明确存在保护缺口 |
| 安全发布 | starting 期间禁止开放附加权限。登记、组合、策略、能力与失效路径均有效后才发布。存在旧权的重启不能按首次启动处理 | L1，绕过点属架构阻塞 |
| 已生效限制 | 仅对可证范围显示“保护生效”。同一受管域内的 Agent 工具、直接服务、子任务、后台和旧引用均须受约束。无法实施时先拒受影响动作，必要时扩大到 Session/Host，不能靠撤掉标签放行 | L2，已有缺陷且覆盖未证 |
| 异常组合 | Mixed、Partial、缺失、错代、坏 schema 或错误制品均不得增权，受影响入口拒绝、无 marker/grant。替换 Provider 自首次可达就须保留原生拒绝，不能保证则禁止该装配，隔离并显式冷恢复 | L1/L3，既有保护另负 L2 |
| 失效与清理 | 失权 degraded，旧拒绝继续。Disable/HMR/Dispose/Uninstall 先按 02 封闭退役，完成前显示“清理未确认”，不能热拆最后一道保护。无法保证顺序则该切换只允许受控冷退出，无关插件 HMR 保留 | L1/L2，生命周期机制待证 |
| Ready 与保护 | 分列 Profile 意图、实际模式、激活、健康、验证能力，显示两 Provider 及 Authority 新鲜度。Ready 还需合法配对、匹配制品和必需能力。另列逐域保护、拒绝原因及恢复方式，过期显示未知。待重启可与旧图健康并存 | L2/L3，状态虚报须修复，Ready 不授权 |

**源码与反例。** 见 [ALIGN-03](./2026-12-13-stage-5e-vor-03.md) 和 [RB-013 纠偏](./2026-12-13-stage-5e-vor-03-entry-review.md)。

- v3 G 在 appReady 后管理行 PENDING，原生双引用，工具和直接调用各写出标记。sandbox/sandbox-policy/index:208–219 解析模式与额外根，fs/fs-sandbox/index:156–169 的 Full 在检查 writableRoots 前直接返回。该权限已有充分原生来源，无证据表明使用了插件增权。若选择启动即保护，仍构成缺口。N/C 单只读仅工具拒绝，缺激活 Native 的 Full 直接对照。E 两路拒绝只证明样本。
- v1 已 Ready，双登记由 workspace-write 切至 Full 后写入只读根，属于生效期 L2 反例。冻结 management.ts:794–856 可能因 revision 未变且已有绑定跳过策略变化，未证唯一根因。v2 状态数组丢失 Session 键且未写，不可判定。建议以真实 Session 对象及 epoch、最终模式、工具审批、组合与授权版本共同失效，跨 await 返回时重验，阻止迟到注册。
- core/tools/pipeline:200–214,306–309 的工具守卫不覆盖直接服务。shell/bash-sandbox/index:89–103、terminal/terminal-bash/index:103–111 和 ptc-runtime/ptc-runtime-node/worker:287 的 Full 可绕过 confine。仅修缓存不足。Native 若无法覆盖受管调用，须在可控上层拒绝最小安全范围；若连拒绝也可绕过，不得承诺该组合或给它附加权。不能将可被 Agent 利用的直接路径划为无关原生操作。
- SG-03 mixed/partial 均见 brandedFs=true、brandedSandbox=false，判定拒绝 provider-brand-mismatch 却报 ready。已证状态缺陷，真实工具增权与零副作用均未证。现行 [Provider 门禁](../../src/providers.ts)及[冲突测试](../../tests/provider-conflict.spec.ts)覆盖挂载变化，不能替代目标双模式验收。
- boot/app-boot/index:1173–1186 可对非必需行仅警告。vendor/cordis/src/reflect.ts:247–256 的严格获取检查 ACTIVE，未证已交引用会失效。boot/hmr/index:697–746 先移除后装配再通知，boot/plugin-manager/index:1349–1358 另有重启分支。卸载通知不能证明旧方法、排队任务或复制策略失效。此为静态风险，实际残留未实测。无需据此接管 CLI、Desktop、TUI 全部启动入口。

### 18 · 授权目录与单次对象分开判定

**18A。** [ALIGN-18A](./2026-12-13-stage-5e-vor-18a.md) 两轮 11 次 APFS 采样见异卷同 dev/ino、原卷换 dev。建议保留 [ADR-0069](../decisions/ADR-0069-physical-identity-and-remount.md)。从原拼写重验 canonical、可信卷与目录身份、防复用条件、链接及重解析点。缺失记 missing，缺证记 withheld，均停正授权，保留 Stored 和可信拒绝。原对象可信重现且授权仍有效才可只读刷新恢复 Effective，接管确认另验。确证替换为 redirected，必须显式重授。旧记录补录留审计，Profile 变化走 rebind。APFS 卷 UUID、FILEID 和能力位仅支持受控样本。克隆歧义、Linux namespace、Windows reparse/case 与卷上复用按[平台审查](./2026-12-13-stage-5e-vor-18.md)分别准入。

**18B · Known Limitation（维护者已接受）。** 独立外部进程在已验证目录或其祖先上并发移动时，合法开始的有界操作仍可落在同一对象的新位置，不保证完成时仍在原路径树内。[ALIGN-18B](./2026-12-13-stage-5e-vor-18b.md) 中原父 25 移出，原位重建父 28，文件 29 落在 25。保留历史 BLOCKED 和停止记录，指定空间归属反例不再要求消除、复跑或作为通用退出门禁。轨迹为 checked → 外移 → release → fclonefileat，证明对象与位置可分离，不能把 checked 当成 01 的 S，也不能放行已知越界后的新请求。

- 每个新步骤重验授权和目录身份。禁止转向未验替身，源名替换、目的抢占、同对象版本冲突、危险链接及清理仍分别处理。A1 比对后替换叶对象仍被覆盖，普通 rename 不足。18B 源名和目的抢占因停止未跑。
- 以执行来源划界。独立 Finder/Git 可属例外，受管 shell 启动的 Git、后台子进程及插件 move/rename 均不能套用。受管移动先查两端及受影响后代，串行化冲突动作、使旧绑定失效并重验。Agent 进程不走插件队列时还需可证的进程约束，不能仅凭插件锁推定安全；无法排除主动协作越权则拒绝相关能力组合。

### 联合取舍与正式修订路径

RB-006 已允许逐操作选择等价机制。其他批准方向不变。

| 候选 | 收益、代价与边界 |
| --- | --- |
| 原 Host 执行，优先检查 | 复用会话、原生句柄、审批和 PTY。现有 [operation frame](../../src/registry-operation.ts) 会过期，但[测试](../../tests/registry-operation.spec.ts)明确 I/O 不串行。远端 ALLOW 到本地 S 间仍可失权 |
| 轻量局部封闭 | 只让可信执行入口消费一次固定步骤，收紧与 S 共用短临界段。若 Follower 只能靠最后一次 RPC、限时票或不随 Owner 死亡失效的锁，Owner 死后仍可开始，不能采用。先证明失权与交付不可分离 |
| Live Owner Execution | 同进程持锁提交可减少排序窗口。仅为前两者无法覆盖的必要步骤保留候选。须复原来源限制、身份、环境与取消，禁止通用文件或命令 RPC。不同模式不可借权，跨进程流控与同步句柄适配成本高 |
| Supervisor 与 PTY 托管 | 可改善会话连续性，另增代际、主端归属、清理与失联协议。gap 已否定通知足够，默认不引入。原终端不可证明可控时禁新输入并提示重建 |

据此不预设跨 Host 全局屏障、独立 Pre-activation Gate、全宿主启动管理器、全局目录锁或系统监控。保留受管域首次发布前的门禁、逐操作对象检查及真实失效机制。不修改上游。

**ALIGN 后的变更地图。** 按[追踪矩阵](../plans/active/2026-12-12-stage-5e-trace.md)回写[唯一行为 owner](../target/contracts/behavior-v1.md)。实际改变 accepted 语义的部分由新 ADR 建立 amends 关系，保留原正文。仅实现细化不重写历史。

| 依据与 Delta | 建议落点 |
| --- | --- |
| 0068、RB-006，CD-A09、AM-02 | TGT-AUTHORITY / LOCAL-AUTH，细化 S、快照与失败结果，收窄 [E-03](../target/architecture/ports-v1.md) 和 E-05 的代执前提 |
| 0066，CD-A10、AM-04、A03/A04 | TGT-LIFECYCLE / AUTHORITY，明确相关 Host 范围，调整 [E-04](../target/architecture/storage-v1.md) 登记退役与 E-05 屏障，不改 0061/62 事务与确认 |
| [0065](../decisions/ADR-0065-composition-health-gate.md)、[0070](../decisions/ADR-0070-runtime-state-orthogonality-and-ready.md)，CD-RP-01、A01 | TGT-LIFECYCLE，界定未生效与失效，[E-06](../target/architecture/lifecycle-v1.md) 和 E-08 对齐保护展示与冷恢复 |
| [0072](../decisions/ADR-0072-native-capability-allowlist.md)，CD-A07、AM-01/02 | TGT-CAPABILITY / LOCAL-AUTH，[E-07](../target/architecture/capabilities-v1.md) 按平台、模式、操作认证，保留 0075 六关、最小拒绝与 Stored |
| 0069，CD-A11、AM-07 | TGT-IDENTITY / ROOT-REGISTRY，保留根锚，E-04 分开写入 18B 例外与对象义务，E-07 区分新建、替换、删除、移动 |

## 限制与未验证项

对照 [5D 分阶段条件](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)，以下是重判建议。正式四项仍 BLOCKED。[5E 检查点](./2026-12-12-stage-5e-readiness.md)维持 7/11，E-G04/07 BLOCKED、E-G05/10 PARTIAL，acceptance pending，5F NOT READY。无新增运行证据，完整平台矩阵 NOT_RUN。

| 项 | 建议的 5E 设计关闭条件 | 后续验收设计与实现证据 |
| --- | --- | --- |
| 01 仍阻塞 | 为必要路径标出可排序的 S、失权拒绝点、快照与输入上限 | 确定性暂停在 S 两侧，核对真实发布、启动、PTY 旧票、重复和未知结果 |
| 02 仍阻塞 | 证明首次发布、限定域收紧、持续锁闭、退役与恢复接口无逃逸 | 双向 Host 并发加入、能力变化、失联、接管确认与无关域对照 |
| 03 部分解除候选 | 选定保护起点，明确 Full、直调、旧引用、异常组合的实际拒绝点与安全退出 | 双登记切模式，关联同一 Session 最终决策与独立读回。异常 write/edit/bash/PTY 无副作用，验证卸载和冷恢复 |
| 18 建议分项 | 18A 可按身份接口和状态机审查关闭。18B 按操作给出对象保证或安全拒绝。必需能力无可行路径仍阻塞 | 真实卷、补录、重挂、替换、受管移动与冲突，排除已接受的外部移动场景 |

不以全拒绝代替可用产品。缺证只封相应能力，若影响已承诺的必需范围须再 ALIGN。残余风险包括在途效果晚到、已运行进程仍能写、失联拖延限制提交和跨平台可用性差异。
