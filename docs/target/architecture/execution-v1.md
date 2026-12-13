---
schema: 1
id: target-execution-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# 共享 Authority、逐操作准入与有界执行

## 范围与依据

E-05，执行 [TGT-AUTHORITY、TGT-LOCAL-AUTH 与 TGT-LIFECYCLE](../contracts/behavior-v1.md)。[RB-014、016、018、020](../../plans/active/2026-12-12-stage-5e-design.md) 取代 RB-006 作为选型依据。复用原 Host 和 [E-03 端口](./ports-v1.md)。默认协议只传授权控制信息。个别动作若确需 Owner 代执须另证必要性、权限等价与失败处置，不将该候选设为所有路径的依赖。

## 目标规格

### 控制权和传输

Authority 持有 [Store](./storage-v1.md) Lease、连接表、授权真源与顺序器。执行适配器依据真实 dispatch 在原 Host 建立单次 call，固定 Session epoch、工具上限、参数摘要、全部目标、环境、审批及策略。无选主、签发或写库权。不得借用 Owner 的模式、cwd、凭据或权限。禁止通用命令和文件 RPC。

状态从 detached → electing 开始。独占 Lease 成功 → recovering → 取得执行锁 → 代际提交 → 释放执行锁 → listening；竞争失败 → authenticating → attached。Follower 不打开 DB。连接关闭、任期变更、心跳超时或证据失效 → fenced，先丢未开始工作、关闭注册、失效授权引用，保留 deny 和在途资源归属。重新握手或竞争，不强拆活锁。正常退出 draining → 关闭订阅、排空事务、销毁连接 → 关库 → 释放锁。接管先恢复库再注册新 peer，旧连接与旧凭证无效，敏感恢复按新计划确认。

1. 端点由受信 Store locator 派生。POSIX 私有目录内 Unix socket，双方比对 UID、存活进程实例；Darwin 审计 token 加 sandbox_check_by_audit_token，Linux SO_PEERCRED 加 SO_PEERPIDFD 固定进程并检查 NoNewPrivs、命名空间和受限状态。Windows 私有本机 named pipe、禁止远程，取对端进程句柄与令牌，验同用户 SID、完整性、非 restricted、非 AppContainer。任一不可核验直接拒绝，不使用实验豁免。参考 [POSIX](../../../src/authority/native.ts)、[Windows](../../../src/authority/native-win32.ts)。
2. 双方各发 32 字节随机数；双方以独立方向标记对规范 transcript 做 HMAC-SHA256 并常时比较。密钥由受保护的本机安装域提供，绑定 profileId、bindingEpoch、storeId、任期，系统随机生成，在私有目录独占创建随机安装密钥、校验所有者及防替换条件后由各受信 Host 自行打开，通过域分离的 HKDF 派生任期密钥，不经环境变量、命令行或 UI。只信通过内核检查的同用户 Host。transcript 含双方进程实例、两个 nonce、精确 protocol/schema、Host run、制品、激活代次、Profile/Store 和 gen。派生双向会话密钥；重连重新挑战。未证明密钥来源或实例绑定不开通。
3. Host Adapter 在受信进程读取实际服务引用、版本、运行制品和探针结果，按[注册表](./capabilities-v1.md)编译，Owner 复算上下文摘要并对照兼容清单。客户端不可传能力。每次调用核对连接记录、Host epoch 和 provider 活性。该模型依赖可信同用户 Host，HMAC 本身不证明实现身份。
4. 新协议 mrw-authority/2 与旧 NDJSON v1 使用独立端点，不接受对方帧。新协议使用 4 字节大端长度、严格 UTF-8 规范 JSON 与 32 字节方向 MAC，长度覆盖正文和 MAC，逐帧验长度、MAC、序号再分派。拒重复键、未知字段、非规范整数、重复 ID。每方向 seq 从 1 递增，缺口断开。沿用[现行上界](../../../src/authority/protocol.ts)最多 32 个 peer、每连接 1 MiB 累计在途字节、32 pending，另设 Store 256 请求上限，保留取消和退出控制额度。大载荷分块，credit 与已消费字节绑定，不能按声明长度无界分配。

```ts
type Envelope = {v:2; channel:Id; seq:U64; request:Id; gen:U64;
  hostRun:Id; bindingEpoch:U64; store:Id; remainingMs:number}
type Barrier = {change:Id; epoch:U64; scope:Hash; base:U64; roster:Hash; binding:Hash}
type Domain = {key:Key; scope:Hash; version:U64; use:'grant'|'protect'|'both';
  routes:readonly {id:Id; class:'ordered'|'local'}[]}
type Seal = {scope:Hash; version:U64; routes:readonly Id[]; binding:Hash;
  entryClosed:Hash; copiesInvalidated:Hash; queueDisposition:Hash}
type Request = Envelope & (
  | {op:'refresh'; origin:OriginRef}
  | {op:'plan'; change:Change}
  | {op:'confirm'; plan:Id; interaction:Id}
  | {op:'commit'; plan:Id; cap:Opaque; digest:Hash}
  | {op:'receipt'; original:Id}
  | {op:'prepare'; invocation:Invocation}
  | {op:'reserve'; slot:Reservation}
  | {op:'settle'; nonce:Id; step:Hash; outcome:'started'|'void'|'unknown'}
  | {op:'register'; version:U64; binding:Hash; domains:readonly Domain[]}
  | {op:'retire'; version:U64; sealed:readonly Seal[]; retirement:Hash}
  | {op:'cancel'; original:Id}
  | (Barrier & {op:'barrier'; keys:readonly Key[]})
  | (Barrier & {op:'blocked'; sealed:readonly Seal[]})
  | (Barrier & {op:'resume'; revision:U64; decision:'committed'|'aborted'}))
type Reply = Envelope & ({ok:true; revision:U64; value:ResultByOp}
  | {ok:false; error:Denial; outcome:'none'|'committed'|'unknown'})
```

请求与响应按同一操作判别表校验，依次只允许 View、Plan、凭证引用、Receipt、Receipt 或未找到、预检 Stamp、Bound、settlement-recorded、登记版本、退役版本、取消状态、屏障接受、封闭证明确认、解封后版本。协议不协商降级。先验连接再比 Profile、Store、代际、会话和能力，错误分别为 peer-rejected、profile-mismatch、store-mismatch、authority-changed、session-stale、capability-unsupported-on-host。单调剩余预算在每跳递减，服务端取本地上限与来值较小者，计入排队。超时关闭对应窗口，开始后结果未知不能重送。

#### 请求相关性

OriginRef 由 Host 适配器在认证后以只读绑定帧注册，字段为 session、epoch、hostRun、原始拼写、policyDigest、环境摘要和递增版本，Store 从连接取。每个 prepare 关联同一通道的 live 记录，失效以 tombstone 帧注销；Session 复用要求新 epoch。绑定帧只接受 Host 私有端口，UI RPC 不透传。敏感管理选择引用同理绑定一次受信候选记录；跨通道引用拒绝。不能证明 Session 生命周期被覆盖时拒绝受影响调用。

prepare 只传结构化意图与摘要，不传文件内容、shell 输入、PTY 数据或句柄。认证控制面限制 4 秒，长任务沿用工具总预算。超限拒绝，计划分页绑定同一摘要，禁止日志泄露。start 是执行域内的端口调用，不设远端执行帧。

### 计划和限制变更

Owner 在队列生成带版本的封闭计划，路径按原字节编码，集合按编码排序，保留有序操作次序。摘要 SHA-256 覆盖域标签、操作、主体、受信身份、Workspace、原/新权限、对象锚、版本、选择边界、后果和随机 planId。可信用户通道显示同一计划后确认一次；Core 把 nonce、摘要、到期、任期和 actor 绑定到受认证凭证，客户端只拿不可转用引用。取消、断线、计划漂移销毁待确认项。消费与冲突优先级见[存储](./storage-v1.md)。禁止模型调用确认端点或把 Settings 写入当用户确认。

#### 实例绑定与限制提交

[ALIGN-02](../../reports/2026-12-13-stage-5e-vor-02.md) 两向均出现相同 Desired 和共享 activationGeneration，不同实际 Provider。按[冷启与运行绑定](./lifecycle-v1.md)，认证后先在私有绑定帧登记 HostRun。binding 摘要关联 Profile、bindingEpoch、Store、进程实例、通道、运行代次、实际模式、制品与 Core、双引用的本地登记号和各自激活事实、组合与能力两项 epoch、能力摘要、Authority gen。逐次核对本地活引用及 Owner 记录。Owner 自用同规。共享意图、角色和品牌均不能替代实测绑定。执行取该 Host 的能力与本次 Session 成员、授权和实际限制的交集，不跨 Host 取交集。

1. **登记。** 经认证的 Host Adapter 提交 register。Owner 从活 Session、真实成员、受影响目标、工具链和已验证能力导出 Domain，逐项核对声明。scope 引用双方可重建的规范范围，必须包含负授权、可复制策略、后台与输入通道。缺映射、缺范围或可不经登记发布的组合拒绝准入。使用 [host_run](./storage-v1.md) 版本 CAS，先登记后开放；只读保护使用 protect，不要求附加写。查询连接不因此登记。
2. **排序。** 从变更前后差异推导受影响域。纯扩权仍按计划确认、事务和重新准入，不封无冲突路径。收紧与登记共用顺序器，先加入则计入，先 closing 则阻止相关加入与新 S。重叠域一并预订，不相交者继续。撤销未开始项，不等已过 S 的步骤或运行中进程结束。
3. **按路径封闭。** 对下表中的 local 才发 barrier。固定 change、epoch、base revision、scope 与相关登记版本集合摘要 roster。释放顺序器再等证明，保留预订。一个实例可有两类路径，同一入口一次封闭可覆盖多个调用者。无法定位消费路径按未封闭处理。
4. **提交。** 在同库事务中重算计划、域、登记版本与路径覆盖，核对 Lease、gen、base 和封闭依据。失效、漏项、名单漂移或无法保证持续封闭则中止，无消费和成功回执，明确告知限制未提交及待处理域。仅当检查通过才消费并 COMMIT。不能在事务内等待其他 Host。
5. **解封。** ordered 随顺序器重开，local 仅接受同通道同一屏障的 resume，再独立查证提交或中止、重读最新状态与能力。结果未知按 request 查回执，未明保持关闭。不得超时自开、重放旧请求或让 UI 事件放行。

| 分类 | 适用条件与证明 |
| --- | --- |
| ordered | 唯一受序入口直接约束所有 S，无可独立消费的本地许可。closing 在入口即生效，不往返逐端 ACK。只有 Owner 预检的 Follower 不符合此类 |
| local | 本机还有能独立开始的路径。受信 Adapter 对绑定版本单向关闭入口、撤销未开始项、阻断副本，等所有尚能跨 S 的临界段退出。只允许在新版本复核后另开入口。按实例、绑定、屏障与路径集合核对 blocked，摘要仅作关联。仅 ACK、busy=0、注销或一次工具守卫不足 |
| 退役或未知 | 仅有可核验的安全退役才移除相应风险。失联不自动退役。证据有歧义或可在 C 前自行解封则拒绝变更 |

**证明与版本。** 首次 register 预期版本为 0。后续 register 只可在旧域仍受覆盖时增加或重新绑定；移除用途、缩小范围、删除路径须先以 retire 提交对应域的封闭与退役证明。Owner 从既有登记、认证通道和受信 Adapter 记录重算范围与版本，不能凭调用者给出的 scope 或记录哈希自行授权。blocked 的本地证明记录绑定旧版本、封闭路径、撤注册及队列处置结果，随认证控制帧提交核验，Seal 各摘要须能在该认证通道上解析到受信适配器记录，按 routes 与原清单求差集，记录缺失、版本冲突或任何遗漏均拒绝。已封闭路径的旧版本永久不再接受操作。解封时在同一顺序器内重新核对当前登记和限制，以新版本开放；不允许复用旧入口。首次发布答复、恢复或解封迟到时，Host 对照本地已关闭版本和最新绑定，不能以旧答复开通。控制帧丢失且状态不明时保留风险记录。

host_run 行版本只用于登记 CAS，Domain.version 单调隔离相应范围的入口，与 Stamp.registration 对应。更新某个范围不使同一实例无关范围的版本失效。跨域调用在同一顺序器中核对全部域版本，单个 Stamp 只能用于所属域。对 Store revision 的无关变化仍重取最新判定，不扩展封闭范围。

**时序不变量。** 首次发布前必有覆盖该域的记录，增加路径先扩登记，缩域先使相应旧路径不可用再减登记。故在 C 前最后一次复核时，能发起冲突动作的路径要么被同一顺序器挡住，要么旧版本已不可逆关闭。后加入者拿不到旧版本。若此推理任一前提无法由具体 Adapter 保证，禁止先开放再补救。该协议处理主动变更；突然失权没有预先 barrier，仍须逐接口满足下节的 S 条件。

#### 接管与恢复写入

重连先核查受影响实例，接管则按[未退役实例](./storage-v1.md)重建风险域。废弃相应旧屏障证明、连接与凭证，按回执判定原变更，保持锁闭并重验各端。只对仍需本地封闭的路径重建屏障，重读后以新绑定开放。未能清点的域不开放。按 [ADR-0062 第 2、6 项](../../decisions/ADR-0062-plan-bound-confirmation-capability.md)，接管前已有的附加写权限默认未恢复。新任为明确选定的 Key、成员、原权限及当前 incarnation 生成 restore 计划，绑定新 gen 和最新 revision；用户确认、事务复核并一次消费后才允许对已确认范围重新准入。取消、漂移、未选或再换代保持关闭。恢复不复活已撤销授权，不转移旧 PTY 输入权。双向样本的 post 成功是缺确认反例。

### 实际开始的顺序

使用 [CD-A09](../contracts/behavior-v1.md) 的 C 和 S。每个 (call,index,子序号) 只能从准备转为一次开始或拒绝。

1. prepare 读取 Stamp，排队和异步准备不带可消费授权。有外部副作用的准备拆步。出队重取 live Session 与命令的最终策略。
2. start 在实际执行入口核验预算、装配和能力版本、连接及任期、当前 revision 与每项 incarnation、closing、审批和实际对象。比较完整意图，漂移则销毁旧步骤并拒绝。能将该判定与 S 同序时才创建本地一次性 sealed。
3. 在同一不可重入段消费 sealed，调用 LocalBoundary。以接口保证的可信移交为 S，无此保证则以更晚的可证原语为 S。每条路径事先说明执行者、绑定、上限、背压、终止和未知结果，不允许在最终核验后另行调度未开始的工作。S 后可在临界段外等待完成。
4. C 或 G 先到零启动。失权仅按 R1 例外处理。若 S 先到，允许本次效果稍后出现。失去应答只查证，不从回执推断外部成功。主动取消按工具语义独立处理。

| 接口 | 候选 S | 不足与失败 |
| --- | --- | --- |
| publish | 固定父和源的排他新建、按原生意图和对象条件替换或删除，限定覆盖另可按目录项等价发布，原子移动同验两端 | 建父目录、暂存、块写、元数据与最终发布分别判定。rc.5 move 发布后删源再验，失败保留部分结果。对象约束见 [E-04](./storage-v1.md) |
| launch | 可信启动层接收单个固定目标和不可放宽的受限策略；否则须等实际受限创建 | confine、包装器句柄或待转发任务不足。分开报告启动、运行、输出结束与回收 |
| submitProgram | 持久 PTC 在程序通道一次有界接收本次程序及绑定 | 每次重验启动快照，不能以旧 worker 存活或 stateOwner 相同代替 |
| terminalWrite | 固定 run、seq 和有限输入在真实写端一次移交，有可验证的在途上限与终止策略 | 普通 jobs 队列不算。后续独立输入重新比较完整快照。已移交的同一数据可短写续传，不追加、不对未知结果补发 |

### 原 Host 的最小协调路径

[ADR-0078](../../decisions/ADR-0078-locked-execution-reservation.md) 区分写 Lease L 和执行锁 X。与权威直接同序且不遗留独立启动者的接口沿用原机制。其余受管独立开始点按 [E-03 单槽](./ports-v1.md) 排序。纯拒绝、无关原生活动不占槽。

1. **准备与取锁。** 在 X 外备齐不可变步骤，实际执行端在活通道上非阻塞取 X，忙则返回未开始。持 X 禁止等待 L、接管、重连或用户决定。每次用新 nonce，只向本任发一次 reserve。此往返必须位于可等待的准备末端。同步入口不能容纳时不得伪造同步句柄。
2. **绑定 B。** Owner 在顺序器内重验 L、gen、live、登记版本、完整 Stamp 和意图，拒绝 closing、重复调用及未清槽。先占住冲突域，再交完整绑定答复。半帧无效。迟到、无槽、错 nonce 或换通道的答复不得消费。未完成 B 的请求遇 D 即无资格。意外死亡后只按 CD-A09 判定已绑定步骤。
3. **消费与失联。** 本机 start、取消与 barrier 同一串行入口，异步往返不阻塞取消。持锁核验原绑定和实际限制，断连已知、预算失效或先封闭即废弃。先消费则只可在不可重入段同步进入一次 S 或焚毁本次资格。若执行者在最后核验后暂停，X 必须仍排除 C 和 G。未知效果不得补发。
4. **解锁与结算。** 先证明已过 S 且无第二次启动能力，或已使所有未开始副本和迟到答复失效。再释放 X，报告 settle。结果可在锁外等待。结算帧不解锁。Owner 暂停签发并重新独占同一 X，核对原槽已不可用才清占用，丢帧同规。新请求遇旧槽立即失败并释放 X。执行者崩溃释放 X 只有在不会遗留独立启动者时才有效，否则该接口不得准入。
5. **主动收紧。** closing 与 B 同序。先关闭则拒绝 B。已有冲突占用则停止签发，等本步完成移交或作废。在 D1 要求的其他路径均封闭后、事务外独占 X，清旧槽并保持封闭到 C。X 忙拒绝或等待，不报告已撤销。不相关变更无需等待无关槽。正常释放 L 前同样排空。接管见 [E-04](./storage-v1.md)，阻塞与安全恢复见 [E-08](./hosts-v1.md)。
6. **验收。** 覆盖 B 前死亡、迟到完整答复、已知断连、D 后 S、C/G 前后恢复、执行者退出及不明结果。[V1](../../reports/2026-12-13-stage-5e-reservation-validation.md) 仅证同步样本。无逐步接缝或可凭复制策略另起动作时仍阻塞。

**接口适配次序。** 从原生可等待的调用入口完成准备，先保留已验证的原生行为。文件在具体独立发布处使用 publish，进程在准备完 runner 后使用 launch，PTY 在真实写端使用 terminalWrite，持久 PTC 在新程序接收处使用 submitProgram。逐一判断能否封闭，不能在同步 API 中插入远端等待或用新队列假装已经开始。

### 调用链与拒绝点

按[逐入口拒绝](./lifecycle-v1.md)在 next 前复查组合，拦截未知环境、未识别 mutation 和不能兑现的策略。dispatch 的 ALS 保存真实 token、callId、父作用域和结算状态，脱离生命周期的任务必须有独立绑定的 job，禁止沿用 settled frame。

- **Native 增量。** 先核对 [A 的消费与失效需求](./ports-v1.md)。登记、放行、收紧和退役复用上文 Domain。撤回覆盖独立插件直调、已解析策略和脱离派发的工作。授权变化后拒绝迟到的旧准备结果，不通过改写原生配置回收增量。
- **Native 文件。** fs/tool-fs/src/write.ts:124 → fs/fs-sandbox/src/index.ts:87,156 checkedTarget → fs/fs-local/src/fsio.ts:643,667 写临时文件再 rename。sandbox/sandbox-policy/src/index.ts:208,244 按 Session 复制注册集。即使 disposer 已调用，旧 policy 仍可进入异步 rename。故不把预检注册成常驻正权限。临时注册也须满足 A、Session 独占和 finally 释放。当前该跨根写链不可证，next 前拒绝对应写、编辑、补丁、删除与双端移动；原生安全主根、读与不受影响功能保留。禁止暗换 Provider。
- **Enhanced 文件。** [MultiRootFileSystem](../../../src/fs.ts) 的公开 mutation 入口将真实版本意图、根相对组件与内容摘要送入受限动作；按 createExclusive、writeChunk、replaceExpected、unlinkExpected、moveExpected 分步。各步的祖先、源和目的名稳定性按[物理锚与发布](./storage-v1.md)验证。
- **bash/pwsh/PTC 启动。** shell/bash-sandbox/src/index.ts:89–105 Full 可直走 super，其他先异步 confine；ptc-runtime/ptc-runtime-node/src/worker.ts:287 也有分支。接[公开执行与 spawn](../../../src/process-fence.ts)，准备阶段仅生成受约束模板，最终用一次性 call 匹配工具、固定程序、形参摘要、cwd、显式环境和 runner。保留上游同步句柄、ShellExecution、输出、取消和等待语义，不能用异步 RPC 假句柄。受管进程可能移动目录时另验 E-04 的协作边界。
- **PTC 复用。** 按 [RB-019](../../reports/2026-12-13-stage-5e-upstream-scope-review.md) 区分每次新建进程与 worker.ts:260 的 channel.run。后者重取原 run、实际所有者和完整覆盖证据，再按 submitProgram 单独排序。仅 mode、workspaceRoot、sessionId 相同不足。失败拒绝新程序并提示释放或重建，不能静默清空环境。Workflow 等待期间的旧 spec 同样重验。
- **PTY。** 只拦 DSH_PTY_SESSION_ID 标记的 Agent 终端，标记与 Session 不符拒绝，用户终端直通。terminal/terminal-bash/src/session.ts:399 写端重新准入，:287 协议回复限定协议内容，若可形成新指令同验。subprocess-local/src/terminal.ts:141–144 返回不能证明 [node-pty 后端](../../reports/2026-12-12-stage-5e-readiness.md) 的有限移交。不能证明时拒绝相应输入，提示关闭或重建。

### 运行归属与证据边界

原 Host 持有运行资源，维护不可变快照（HostRun、Session epoch、Agent、Store、Key、gen、rev、incarnation、目标、权限及拒绝集合、工具上限、沙箱、进程实例和终端 ID）。每个 run 单写者，输入按序去重。原写域须仍被覆盖且无新增冲突，单次提权不延续。沿用原生背压、取消和退出清理。失权后停新输入，不自动 kill。崩溃后终端可能退出或继续，未知句柄不附着，另建须新准入。不设置独立主端保管进程。

[ALIGN-01](../../reports/2026-12-13-stage-5e-vor-01.md) 两个反例均无有效保留权。stale 在暂存后才发布，gap 在失权后才向 PTY 提交，均未通过。运行进程继续写符合快照，A2 句柄子集不能证明所有启动。审批、收紧和失权后的新请求与已移交数据分别取证。

## 失效与限制

[现有操作帧](../../../src/registry-operation.ts)和冻结 management.ts:831 不能独立证明 S。Native 下 read-only 会话固定写、Full 无法减去 deny、策略含无关额外根或可写 tmp 覆盖只读根、未知工具身份、无法保护 home 均显式拒绝。Enhanced 先按根派生写集合，再交 [方言](../../../src/dialects.ts)；Seatbelt 追加 deny，bwrap 后置只读 bind，Landlock 无法做减法改用已证 bwrap 或拒绝，Windows root-set SID 只授交集，Full 需独立 deny runner。保留[平台限制](../../reference/platform-capabilities.md)。

真实 dispatch 的祖先上限逐级求交，非法 toolAccess 封顶全部附加写；仅核实 [LOCAL-006](../../contracts/local-authorization.md) 的 allowed-once、reason 前缀、callId 与较低 standing mode 后豁免本次允许的限制。父级限制、protectedHome、失权、组合及环境边界不可越过。不得给子调用、后台后续动作或 PTY 输入复制标记。

## 验证与追踪

VOR-01/02/03/05/21/23。用[排队回归](../../../tests/registry-operation.spec.ts)、[进程回归](../../../tests/process-fence.spec.ts)及冻结 safety-takeover 区分已知与待证。仍缺实际执行接口的有界 S 与单槽覆盖、受管旧引用封闭和文件目标约束，详见[义务](../../plans/active/2026-12-12-stage-5e-obligations.md)。
