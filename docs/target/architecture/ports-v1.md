---
schema: 1
id: target-ports-v1
type: target
status: draft
lang: zh
date: 2026-12-13
---

# 端口与适配器接口

## 范围与依据

E-03。以下为[内部包](./core-v1.md)间 TypeScript 规格。Authority 线协议仅承载有界控制帧。不可序列化的本机引用以私有 WeakMap 核对发行者、当前作用域和失效位，不能靠 TS 断言建立信任。共同错误字典见[能力规格](./capabilities-v1.md)。

## 目标规格

### 数据词典与控制面

```ts
type Brand<K extends string> = string & {readonly __tag:K}
type Id = Brand<'uuid'>
type Hash = Brand<'sha256'>
type U64 = Brand<'canonical-decimal'>
type Opaque = Brand<'local-reference'>
type Mode = 'native'|'enhanced'
type Access = 'inherit'|'read-only'|'read-write'
type Key = Readonly<{store:Id; primarySpelling:string}>
type Budget = {signal:AbortSignal; deadlineMonoMs:number}
type Owned = {dispose():Promise<void>}
type Result<T> = {ok:true; value:T}|{ok:false; error:Denial}
type Task<T> = Promise<Result<T>>
type Profile = {id:Id; store:Id; bindingEpoch:U64; anchor:Hash; run:Id}
type OriginRef = {session:Id; epoch:Id; hostRun:Id}
type Origin = OriginRef & {key:Key; agent:Id; cwd:string; policy:Hash}
type RunVersion = {hostRun:Id; composition:Hash; compositionEpoch:U64; capabilityEpoch:U64}
type Stamp = RunVersion & {registration:U64; gen:U64; rev:U64; incarnations:readonly Id[]}
type Relative = {member:Id; components:readonly string[]}
type Env = {kind:'local'; namespace:Hash} |
  {kind:'ssh'; environment:Id; binding:Hash; deployment:Id}
type Change = {kind:'add'; candidate:Opaque; access:Access; origin:OriginRef}
  | {kind:'remove'|'revoke'; member:Id; origin:OriginRef}
  | {kind:'access'; member:Id; access:Access; origin:OriginRef}
  | {kind:'alias'|'alias-id'|'skills'|'order'; edit:Opaque; origin:OriginRef}
  | {kind:'rebind'|'fork'|'migrate'|'restore'|'remote-bind'; selection:Opaque}
type Plan = {id:Id; digest:Hash; version:Stamp; summary:readonly string[]}
type Receipt = {request:Id; id:Id; rev:U64; digest:Hash}
type View = {key:Key; version:Stamp; rows:readonly MemberView[]}
type Protection = {origin:OriginRef; key:Key; restriction:Hash; version:Stamp|null;
  state:'inactive'|'pending'|'effective'|'fenced'|'unknown'; reason?:string}
type MemberView = {id:Id; alias:string; access:Access} & (
  {state:'available'|'missing'|'redirected'|'invalid'; reason?:string}
  | {state:'withheld'; reason:string})
interface HostContext {
  profile(run:Opaque):Result<Profile>
  origin(live:Opaque, sessionId:Id):Result<Origin>
  invocation(dispatch:Opaque, origin:Origin):Result<Invocation>
}
interface Confirmation {
  propose(change:Change,b:Budget):Task<Plan>
  approve(plan:Id, interaction:Opaque,b:Budget):Task<Opaque>
  submit(plan:Id, token:Opaque, request:Id,b:Budget):Task<Receipt>
}
interface RegistryStorage extends Owned {
  recover(lease:Lease,b:Budget):Task<{gen:U64; rev:U64}>
  read(key:Key,lease:Lease):Result<View>
  commit(lease:Lease,gen:U64,request:Id,plan:Plan,proof:Opaque):Result<Receipt>
  receipt(lease:Lease,actor:Id,request:Id):Result<Receipt|null>
}
interface Lease extends Owned { store:Id; assertHeld():Result<true> }
interface AuthorityLease { acquire(profile:Profile,b:Budget):Task<Lease> }
interface Channel extends Owned {
  request(msg:Request,b:Budget):Task<Reply>
  closed:Promise<'lost'|'drained'|'invalid'>
}
interface AuthorityTransport {
  listen(lease:Lease, accept:(peer:Channel)=>void,b:Budget):Task<Owned>
  attach(profile:Profile,health:Hash,b:Budget):Task<Channel>
}
```

Stamp.registration 在未受管的只读查询中为 0，不可执行。受管调用必须匹配本域当前登记版本，跨域步骤按域分别绑定。Opaque 值在线上仅为单连接表键，接收端查原记录。候选路径由管理面按用户输入生成，非主根选择。edit 分别对应显示别名、命名空间、布尔开关或完整 ID 排序。selection 绑定来源、目标、原权限上界和源摘要。proof 索引 Owner 内的完整计划、凭证及动作，不接受 UI 上传的 View。真实 DSH ID 如非 UUID 用连接内随机 ID 映射，保留原串逐字相等检查。

### 执行与能力端口

Enforcement.prepare 产生不可执行的 Stamp。start 在实际执行域核对 [E-05](./execution-v1.md) 的顺序和范围，按单步调用 LocalBoundary。sealed 为不可序列化的一次性本地引用，绑定完整 Step、对象锚、适用的原生意图和临界段。只允许在该段内移交，不把外部完成时间当成 S。失败区分未开始、已开始待结算和结果未知。未确认交付不能伪造成功。仅 S 后返回受信句柄，settled 表示原接口的完成结果，不延长开始权。launch 的 run 仅在受限启动成功后生成。acceptedSeq 仅表示已证的输入移交，不代表全部字节已到达进程。保留原工具等待、取消、输出和错误语义，未知不重发。

```ts
type Anchored = Owned & {canonical:string; volume:Hash; object:Hash; reuse:Hash}
interface PhysicalIdentity {
  pin(candidate:Opaque,b:Budget):Task<Anchored>
  compare(fd:Anchored,recorded:Hash):Result<'same'|'missing'|'changed'|'unprovable'>
  beneath(fd:Anchored,relative:Relative):Result<Opaque>
}
type FileBinding = {unit:'absent'|'object'; anchor:Hash}
  | {unit:'entry'; anchor:Hash; original:Hash; equivalence:Hash}
type FileIntent = FileBinding & {guard:{kind:'createIfAbsent'}|
  {kind:'replaceIfVersion'|'expectedVersion'; versionDigest:Hash}|{kind:'unconditional'}}
type Step = {kind:'createExclusive'|'writeChunk'|'replaceExpected'|'unlinkExpected';
              path:Relative; expected:FileIntent; data?:Hash}
  | {kind:'moveExpected'; from:Relative; to:Relative; intents:[FileIntent,FileIntent]}
  | {kind:'shell'|'ptc'|'pty-open'; template:Id; input:Hash}
  | {kind:'pty-write'|'ptc-submit'; run:Id; seq:U64; bytes:Hash}
type Invocation = {call:Id; parent?:Id; origin:OriginRef; env:Env; tool:string;
  args:Hash; approval?:Id; policy:Hash; limits:Hash; steps:readonly Step[]}
type StepResult = {kind:'file'; versionDigest:Hash}|{kind:'run'; run:Id}
  | {kind:'move'; destination:Hash; sourceDeleted:true}
  | {kind:'move'; destination:Hash; sourceDeleted:false; sourceFailure:Denial}
  | {kind:'input'; acceptedSeq:U64}
type Reservation = {nonce:Id; call:Id; index:U64; part:U64; step:Hash;
  scope:Hash; stamp:Stamp; origin:OriginRef; bytes:U64; limit:U64}
type Bound = {nonce:Id; step:Hash; binding:Hash}
interface ExecutionLock {
  tryExclusive(store:Id):Result<Opaque>
  assertHeld(handle:Opaque):Result<true>
  release(handle:Opaque):Result<true>
}
type ResultByOp = Bound|'settlement-recorded'|View|Plan|Opaque|Receipt|null|Stamp|U64|'cancelled'|'barrier-accepted'|'block-recorded'
interface Enforcement {
  prepare(inv:Invocation,b:Budget):Task<Stamp>
  start(call:Id,index:number,stamp:Stamp,b:Budget):Task<StepResult>
}
type Handoff<T> = {step:Id; settled:Task<T>}
interface LocalBoundary {
  publish(step:Extract<Step,{path:Relative}|{from:Relative}>,sealed:Opaque):Result<Handoff<Hash>>
  launch(template:Id,sealed:Opaque):Result<Handoff<Id>>
  terminalWrite(run:Id,seq:U64,sealed:Opaque):Result<Handoff<void> & {seq:U64}>
  submitProgram(run:Id,seq:U64,sealed:Opaque):Result<Handoff<void> & {seq:U64}>
}
interface EnvironmentPort {
  resolve(origin:Origin,execution:Opaque):Result<Env>
  observe(env:Env,b:Budget):Task<{digest:Hash; available:boolean}>
}
interface GitInventory {
  discover(primary:Anchored,b:Budget):Task<readonly {id:Id; proof:Hash; kind:'A'|'B'}[]>
  recheck(key:Key,id:Id,proof:Hash):Result<'same'|'stale'|'missing'>
}
type Endpoint = {origin:OriginRef; env:Id; root:Id; incarnation:Id; digest:Hash}
interface RemoteStream extends Owned {
  pull(offset:U64,limit:number,b:Budget):Task<Uint8Array>
  finish(b:Budget):Task<{size:U64; sha256:Hash}>
}
interface SshPort {
  pinHost(selection:Opaque,b:Budget):Task<readonly {type:string; fingerprint:Hash}[]>
  open(endpoint:Endpoint,b:Budget):Task<Owned & {handle:Opaque}>
  read(handle:Opaque,path:Relative,purpose:'preview'|'download'|'copy',b:Budget):Task<RemoteStream>
  list(handle:Opaque,path:Relative,b:Budget):Task<readonly {name:string;dir:boolean}[]>
  publishNew(handle:Opaque,stage:Id,digest:Hash,b:Budget):Task<Hash>
  spawnBound(handle:Opaque,call:Id,policy:Hash,b:Budget):Task<Id>
}
interface HostLifecycle {
  inspect(run:Opaque):Result<RunVersion & {profile:Profile; mode:Mode;
    runningGeneration:U64; fs:Opaque; sandbox:Opaque; capabilities:Hash}>
  requestRestart(intent:Id,b:Budget):Task<'cancelled'|'exiting'>
  consume(intent:Id,boot:Opaque,b:Budget):Task<{activation:Id; mode:Mode}>
}
interface HostIntegration {
  mount(run:Opaque,scope:Opaque,b:Budget):Task<Owned>
  confirm(plan:Plan,b:Budget):Task<Opaque|null>
  project(origin:OriginRef,view:View,protection:readonly Protection[]):Result<void>
}
```

**R1 单槽。** X 由本地 ExecutionLock 适配器独占，Opaque 仅限本机。持锁记录由可信 Host 保留，关联确切打开实例、nonce 和通道，非重入、不可继承。认证帧中的 nonce 或竞争失败本身不能证明锁属。无法保证句柄寿命与执行者一致则不准入。Owner 按 Envelope、登记记录及 prepare 的原始意图复算 binding，覆盖完整 Reservation、激活代次、会话、权限、策略、审批、对象和载荷摘要。未获 B 的 Stamp 不可执行。

每槽只允许一个 call/index/子序号，零独立重试。可变载荷在申请前固定字节数，limit 取已认证的单次容量与工具预算较小者。无确定上限、终止或背压证明即拒绝。原子移动绑定两端，分步发布、删源与清理分别准入。launch 仅一次固定 runner、argv、环境、cwd、沙箱的启动。terminalWrite 与持久 PTC 的 submitProgram 每次只接受一个 run/seq 的定长输入，重验原快照。程序、绑定与执行上下文同封存，复用进程不复用上次已消费的 sealed。进程等待、输出及会话寿命不占槽。

本地槽从持锁待答复到已绑定，再到一次消费或永久作废。消费后不得回退。释放前必须满足 [E-05](./execution-v1.md) 的无晚启动条件。settle 只对应原 nonce 与 step，迟到结算不得改变新槽。重连不恢复旧绑定。busy、等待封闭、接管中及效果未知须可区分。

FileIntent 由可信 Adapter 生成。absent 绑定父与预期空名，object 绑定父与具体对象。仅 [CD-A11](../contracts/behavior-v1.md) 限定的 replaceExpected 可选 entry，anchor 固定父对象与直接子名，original 和 equivalence 分别索引原叶条件与该次等价保证。三者均纳入步骤摘要。实际句柄、原始意图和证据留在执行端，摘要本身不能放行。entry 与 createIfAbsent、expectedVersion 或对象绑定不相容。不得由底层方法名推断语义，失败不得自动改选另一单位。

guard 由 Adapter 按原工具导出，编辑、删除和移动源的原生预期版本用 expectedVersion，移动两端依次为源和目的。versionDigest 仅绑定原生版本令牌，适配器保留原值用于原生比较和结果返回，不能把 rc.5 的 FsVersion 当作 SHA-256。禁止非法组合及降格为 unconditional。guard 在原生检查点通过后仍须独立保证 anchor，详见 [E-04](./storage-v1.md)。

文件 Step 绑定工具意图，不向调用方提供建目录、改权限或任意清理 RPC。执行适配器从已核定模板导出必需的本地子步骤，以 (call,index,子序号) 分别进入顺序器，每次重新取得 sealed。不能一次 publish 启动整条异步链。由本机适配器持有暂存对象和父目录的本机引用，按[文件稳定性](./storage-v1.md)检查。源或目的缺少对应绑定证据、不能关联暂存来源、不能按原工具表达部分结果时，预检即拒绝。move 的 destination 引用已核验的发布结果，失败原因只传可归因的脱敏信息。rc.5 的 move 若已发布目的且确认未删源，须保留原生 sourceDeleted=false 与失败原因，不报告整体完成或自行回滚。删源结果未知不能填 false。

### Native 方案 A 的最小宿主需求

[ADR-0079](../../decisions/ADR-0079-phased-execution-and-native-grants.md) 要求以下能力。它们可以由一个消费入口提供，属于上游需求，不是 rc.5 已有 API。适配器沿用 Invocation、Stamp、Domain 和 Seal，不把 Registry、执行锁或确认凭证交给 DSH。

| 时点 | 原生侧需要提供 | 插件侧判定及失败 |
| --- | --- | --- |
| 贡献绑定 | 原生配置、其他登记和本插件增量保留来源。对精确活 Session 和贡献实例返回可失效引用，派生策略、已提取方法及异步任务不能把增量变成裸路径授权 | 关联 HostRun、Session epoch、域版本、gen、rev、incarnation。来源丢失或旧版本不能贡献写权。若宿主无法保留来源，禁止事先注册该增量 |
| 真正消费 | 提供实际工具或可信直调身份、最终策略、目标、步骤与工作量。异步准备后允许拒绝，并将核准和唯一真实交付放在不可另行派发的边界。分别报告未开始、已交付或结果未知 | 按 [E-05](./execution-v1.md) 取当前许可。旧回调、Job、已准备 argv、持久输入和嵌套调用逐次核对，不能以 resolve 或 guard 代替。无上下文不能消费增量 |
| 失效与清退 | 可按来源关闭后续消费，包括旧引用、待办和派生副本。能确认哪些步骤已交付，哪些已作废且不能再启动。管理行失活也不能默认放行 | 先停新消费再封闭本域，证明持续有效才出具 Seal。证据不全阻止相关提交或退役。旧引用不因同名重加或重连复活，其他来源独立核对 |

可由每次消费必经的活引用检查证明失效，无须在 Host 堆中枚举所有副本。单纯注销、异步通知、缓存命中和不可变数组均不满足。只有无法在现有入口维持保护时才需要额外的装配前拒绝或卸载前排空接缝。

### 调用合同

Task 只允许在 deadline 前进入下一步，超时或 AbortSignal 取消返回 timeout / cancelled。已跨 S 或 COMMIT 的操作报告已知结果或 outcome-unknown，不承诺回滚。Result 同步段进入前检查预算，禁止等待与重入。除明确可重试的只读调用、按 request 查证和幂等 dispose 外不自动重试。所有 Owned 由获取者在 finally 或逆序退出栈释放，关闭先停接收再等在途，二次释放无副作用。未支持平台返回 capability-missing，不返回空成功。

| Port / Adapter 与调用者 | 必须成立的前后条件、并发和拒绝 | 验证接缝 |
| --- | --- | --- |
| HostContext / dsh → 用例 | 真实 run、会话对象与 dispatch 同源，重复解析核对 epoch；dispose 后 session-stale | [工具身份](../../../tests/tool-access.spec.ts)、VOR-15 |
| Confirmation / Owner 计划表 ← 管理面 | 可信 interaction 一次，计划不可编辑，同 nonce 并发只有一个提交；过期销毁 | VOR-11/15 |
| RegistryStorage / SQLite ← Owner | 独占锁及 Store 队列内读写；事务内重建计划，提交后可查回执；非本任期 authority-changed | [Registry](../../../tests/registry.spec.ts)、VOR-11/12 |
| AuthorityLease / flock 或 Windows 独占句柄 ← 选主器 | 同一物理介质，竞争者 busy 转 Follower，不重入，关库后释放 | [租约](../../../tests/registry-lease.spec.ts)、VOR-06/07 |
| AuthorityTransport / socket、pipe ← 双方 | 认证后才交 Channel；请求按 ID 关联，关闭拒绝全部 pending，监听者负责回收端点 | [多进程](../../../tests/shared-registry-multiprocess.e2e.ts)、VOR-21 |
| PhysicalIdentity / OS ← Registry、Runtime | pin 返回持有 fd，compare 重采集；按组件开子句柄，禁止空、点、分隔符、设备逃逸；无可信身份 withheld | VOR-18 |
| Enforcement / 模式适配 ← Host | prepare 仅预检，start 逐步消耗，索引单调；过期 stamp 拒绝，执行结束释放 call | VOR-01/23 |
| LocalBoundary / 原 Host 适配器 ← Enforcement | 能证明 S 才能交付 Handoff，sealed 不跨临界段，settled 在段外等待，run 由创建者管理 | VOR-01/05/18 |
| EnvironmentPort / DSH 解析 ← 路由 | 非本地未知目标拒绝；观察只取状态，连接变更换 digest，不能沿用旧路由 | VOR-16/17 |
| GitInventory / trusted-fd ← Worktrees | 只读，发现快照按批失效，队列内重查归属，歧义 stale；不启动 git | [归属](../../../tests/worktrees-common-owner.spec.ts) |
| SshPort / personal ← Remote | pinHost 只给候选；open 需唯一已确认密钥和 live binding；handle 绑定端点与动作，流单读者、按偏移，断连 unknown，关闭回收临时文件 | [远端](../../../tests/remote-tools.spec.ts)、VOR-17 |
| HostLifecycle / launcher ← Coordinator | inspect 只读，hostRun 必须等于 profile.run；fs、sandbox 为本地引用，禁止序列化。在受管发布前按[实例登记](./lifecycle-v1.md)绑定到通道，Stamp 只能比对。intent 仅受控 boot 消费一次；重复、跨代或取消拒绝 | VOR-02/03/20/22/24 |
| HostIntegration / 各 UI ← composition root | 同 run 唯一注册，重复挂载拒绝，取消返回 null；旧 origin/rev 不得覆盖新投影，卸载停止观察 | VOR-08/09 |

## 失效与限制

上表只定义调用能力，不授予任一跨平台实现。线传 Step 必须与已封存步骤逐字一致，按类型禁止无关字段，写块必须有 data；请求方不可提供 LocalBoundary 的 sealed 引用。SSH 相对引用中的 member 只映射该 handle 的远端 root，不查本地目录。诊断禁含原始异常、输入正文和凭据。

## 验证与追踪

[执行协议](./execution-v1.md)拥有 Request、Reply 及线性化；[存储](./storage-v1.md)拥有事务；[Host](./hosts-v1.md)拥有交互；[现有能力](./features-v1.md)拥有业务路由。实现各端口时以同一组端口断言覆盖 fake 与真实 Adapter，fake 不能为平台签证。
