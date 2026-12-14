---
schema: 1
id: target-ports-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 端口与适配器接口

## 范围与依据

E-03。以下为共享[领域](./core-v1.md)的 TypeScript 规格。Authority 线协议仅承载有界控制帧。不可序列化的本机引用以私有 WeakMap 核对发行者、当前作用域和失效位，不能靠 TS 断言建立信任。共同错误字典见[能力规格](./capabilities-v1.md)。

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

Stamp.registration 在未受管的只读查询中为 0，不可执行。受管调用必须匹配本域当前登记版本，跨域操作按域分别绑定。Opaque 值在线上仅为单连接表键，接收端查原记录。候选路径由管理面按用户输入生成，非主根选择。edit 分别对应显示别名、命名空间、布尔开关或完整 ID 排序。selection 绑定来源、目标、原权限上界和源摘要。proof 索引 Owner 内的完整计划、凭证及动作，不接受 UI 上传的 View。真实 DSH ID 如非 UUID 用连接内随机 ID 映射，保留原串逐字相等检查。

### 执行与能力端口

Invocation 代表受信 Host 已固定的一次请求。admit 的返回只供原调用回调使用。操作上下文按 [E-05](./execution-v1.md) 绑定，不公开签发接口。

```ts
type Anchored = Owned & {canonical:string; volume:Hash; object:Hash; reuse:Hash}
interface PhysicalIdentity {
  pin(candidate:Opaque,b:Budget):Task<Anchored>
  compare(fd:Anchored,recorded:Hash):Result<'same'|'missing'|'changed'|'unprovable'>
  beneath(fd:Anchored,relative:Relative):Result<Opaque>
}
type Invocation = {call:Id; parent?:Id; origin:OriginRef; env:Env; tool:string;
  kind:string; args:Hash; approval?:Id; policy:Hash; limits:Hash; targets:readonly Relative[]}
type Admission = {call:Id; stamps:readonly Stamp[]; snapshot:Hash;
  rights:readonly {target:Relative; access:'read'|'write'}[]; deny:readonly Hash[]}
type ResultByOp = Admission|View|Plan|Opaque|Receipt|null|U64|'cancelled'|'barrier-accepted'|'block-recorded'
interface Enforcement {
  withOperation<T>(inv:Invocation,b:Budget,body:(context:Opaque)=>Task<T>):Task<T>
}

interface EnvironmentPort {
  resolve(origin:Origin,execution:Opaque):Result<Env>
  observe(env:Env,b:Budget):Task<{digest:Hash; available:boolean}>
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

### Native 方案 A 的最小宿主需求

[ADR-0081](../../decisions/ADR-0081-admission-based-revocation.md) 下按三项结果检查。只有原生接缝不能满足某项时才提出相应上游需求。

| 边界 | 所需结果 |
| --- | --- |
| 来源 | 绑定真实 Session 和本次调用，能区分本方增量与配置或独立授权，不得让同 Session 的并发调用借权 |
| 新准入 | 可信调用入口可按最新判定拒绝，含直调、延迟任务及嵌套。已准入的内部异步链无需逐步回调 |
| 失效 | 关闭、失权和换代后旧引用或策略不能用于新调用。按来源撤回登记并提供封闭依据，不追收合法在途快照 |

不能证明时不登记增量。控制面可继续无冲突的管理和读取，不能用投影、清退 ACK 或冷启意愿替代封闭。

### 调用合同

Task 只允许在 deadline 前进入下一步，超时或 AbortSignal 取消返回 timeout / cancelled。已跨 A 或 COMMIT 的操作报告已知结果或 outcome-unknown，不承诺回滚。Result 同步段进入前检查预算，禁止等待与重入。除明确可重试的只读调用、按 request 查证和幂等 dispose 外不自动重试。所有 Owned 由获取者在 finally 或逆序退出栈释放，关闭先停接收再等在途，二次释放无副作用。未支持平台返回 capability-missing，不返回空成功。

| Port / Adapter 与调用者 | 必须成立的前后条件、并发和拒绝 | 验证接缝 |
| --- | --- | --- |
| HostContext / dsh → 用例 | 真实 run、会话对象与 dispatch 同源，重复解析核对 epoch；dispose 后 session-stale | [工具身份](../../../tests/tool-access.spec.ts)、VOR-15 |
| Confirmation / Owner 计划表 ← 管理面 | 可信 interaction 一次，计划不可编辑，同 nonce 并发只有一个提交；过期销毁 | VOR-11/15 |
| RegistryStorage / SQLite ← Owner | 独占锁及 Store 队列内读写；事务内重建计划，提交后可查回执；非本任期 authority-changed | [Registry](../../../tests/registry.spec.ts)、VOR-11/12 |
| AuthorityLease / flock 或 Windows 独占句柄 ← 选主器 | 同一物理介质，竞争者 busy 转 Follower，不重入，关库后释放 | [租约](../../../tests/registry-lease.spec.ts)、VOR-06/07 |
| AuthorityTransport / socket、pipe ← 双方 | 认证后才交 Channel；请求按 ID 关联，关闭拒绝全部 pending，监听者负责回收端点 | [多进程](../../../tests/shared-registry-multiprocess.e2e.ts)、VOR-21 |
| PhysicalIdentity / OS ← Registry、Runtime | pin 返回持有 fd，compare 重采集；按组件开子句柄，禁止空、点、分隔符、设备逃逸；无可信身份 withheld | VOR-18 |
| Enforcement / 模式适配 ← Host | withOperation 只在成功准入后调用一次 body，finally 销毁上下文，禁止脱离回调复用 | VOR-01/23 |
| EnvironmentPort / DSH 解析 ← 路由 | 非本地未知目标拒绝；观察只取状态，连接变更换 digest，不能沿用旧路由 | VOR-16/17 |
| HostLifecycle / launcher ← Coordinator | inspect 只读，hostRun 必须等于 profile.run；fs、sandbox 为本地引用，禁止序列化。在受管发布前按[实例登记](./lifecycle-v1.md)绑定到通道，Stamp 只能比对。intent 仅受控 boot 消费一次；重复、跨代或取消拒绝 | VOR-02/03/20/22/24 |
| HostIntegration / 各 UI ← composition root | 同 run 唯一注册，重复挂载拒绝，取消返回 null；旧 origin/rev 不得覆盖新投影，卸载停止观察 | VOR-08/09 |

## 失效与限制

上表只定义调用能力，不授予任一跨平台实现。线传 kind 必须属于已装配的封闭操作集，按种类复算目标与摘要，禁止上传可执行回调或运行句柄。诊断禁含原始异常、输入正文和凭据。

## 验证与追踪

[执行协议](./execution-v1.md)拥有 Request、Reply 及线性化；[存储](./storage-v1.md)拥有事务；[Host](./hosts-v1.md)拥有交互；[本地用例](./features-v1.md)拥有业务路由。实现各端口时以同一组端口断言覆盖 fake 与真实 Adapter，fake 不能为平台签证。
