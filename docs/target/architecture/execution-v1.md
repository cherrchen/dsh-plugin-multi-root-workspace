---
schema: 1
id: target-execution-v1
type: target
status: frozen
freeze_base: 4bc1e0be0990b190721a9597222b2928de4fe23b
lang: zh
date: 2026-12-14
---

# 共享 Authority、逐操作准入与限制提交

## 范围与依据

E-05，[共享合同](../contracts/behavior-v1.md) 的控制面。按 [ADR-0081](../../decisions/ADR-0081-admission-based-revocation.md) 复用原 Host 操作帧与 [E-03](./ports-v1.md) 的调用边界。禁止通用代执。

## 目标规格

### 控制权和传输

Authority 持有 [Store](./storage-v1.md) Lease、连接表、授权真源与顺序器。执行适配器依据真实 dispatch 在原 Host 建立单次 call，固定 Session epoch、工具上限、参数摘要、全部目标、环境、审批及策略。无选主、签发或写库权。不得借用 Owner 的模式、cwd、凭据或权限。禁止通用命令和文件 RPC。

状态从 detached → electing 开始。独占 Lease 成功 → recovering → 代际提交 → listening；竞争失败 → authenticating → attached。Follower 不打开 DB。连接关闭、任期变更、心跳超时或证据失效 → fenced，先废弃未准入工作、关闭注册、失效授权引用，保留 deny 和在途资源归属。重新握手或竞争，不强拆活锁。正常退出 draining → 关闭订阅、排空事务、销毁连接 → 关库 → 释放锁。接管先恢复库再注册新 peer，旧连接与旧凭证无效，敏感恢复按新计划确认。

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
  | {op:'admit'; invocation:Invocation}
  | {op:'register'; version:U64; binding:Hash; domains:readonly Domain[]}
  | {op:'retire'; version:U64; sealed:readonly Seal[]; retirement:Hash}
  | {op:'cancel'; original:Id}
  | (Barrier & {op:'barrier'; keys:readonly Key[]})
  | (Barrier & {op:'blocked'; sealed:readonly Seal[]})
  | (Barrier & {op:'resume'; revision:U64; decision:'committed'|'aborted'}))
type Reply = Envelope & ({ok:true; revision:U64; value:ResultByOp}
  | {ok:false; error:Denial; outcome:'none'|'committed'|'unknown'})
```

请求与响应按同一操作判别表校验，依次只允许 View、Plan、凭证引用、Receipt、Receipt 或未找到、本次 Admission、登记版本、退役版本、取消状态、屏障接受、封闭证明确认、解封后版本。协议不协商降级。先验连接再比 Profile、Store、代际、会话和能力，错误分别为 peer-rejected、profile-mismatch、store-mismatch、authority-changed、session-stale、capability-unsupported-on-host。单调剩余预算在每跳递减，服务端取本地上限与来值较小者，计入排队。超时关闭对应窗口，开始后结果未知不能重送。

#### 请求相关性

OriginRef 由 Host 适配器在认证后以只读绑定帧注册，字段为 session、epoch、hostRun、原始拼写、policyDigest、环境摘要和递增版本，Store 从连接取。每个 admit 关联同一通道的 live 记录，失效以 tombstone 帧注销；Session 复用要求新 epoch。绑定帧只接受 Host 私有端口，UI RPC 不透传。敏感管理选择引用同理绑定一次受信候选记录；跨通道引用拒绝。不能证明 Session 生命周期被覆盖时拒绝受影响调用。

admit 只传结构化意图与摘要，不传文件内容、shell 输入、PTY 数据或句柄。认证控制面限制 4 秒，长任务沿用工具总预算。超限拒绝，计划分页绑定同一摘要，禁止日志泄露。操作回调留在发起端。

### 计划和限制变更

Owner 在队列生成带版本的封闭计划，路径按原字节编码，集合按编码排序，保留有序操作次序。摘要 SHA-256 覆盖域标签、操作、主体、受信身份、Workspace、原/新权限、对象锚、版本、选择边界、后果和随机 planId。可信用户通道显示同一计划后确认一次；Core 把 nonce、摘要、到期、任期和 actor 绑定到受认证凭证，客户端只拿不可转用引用。取消、断线、计划漂移销毁待确认项。消费与冲突优先级见[存储](./storage-v1.md)。禁止模型调用确认端点或把 Settings 写入当用户确认。

#### 实例绑定与限制提交

[ALIGN-02](../../reports/2026-12-13-stage-5e-vor-02.md) 两向均出现相同 Desired 和共享 activationGeneration，不同实际 Provider。按[运行绑定](./lifecycle-v1.md)，认证后先在私有绑定帧登记 HostRun。binding 摘要关联 Profile、bindingEpoch、Store、进程实例、通道、运行代次、实际模式、制品与 Core、双引用的本地登记号和各自激活事实、组合与能力两项 epoch、能力摘要、Authority gen。逐次核对本地活引用及 Owner 记录。Owner 自用同规。共享意图、角色和品牌均不能替代实测绑定。执行取该 Host 的能力与本次 Session 成员、授权和实际限制的交集，不跨 Host 取交集。

1. **登记。** 经认证的 Host Adapter 提交 register。Owner 从活 Session、真实成员、受影响目标、工具链和已验证能力导出 Domain，逐项核对声明。scope 引用双方可重建的规范范围，必须包含负授权、可复制策略、后台与输入通道。缺映射、缺范围或可不经登记发布的组合拒绝准入。使用 [host_run](./storage-v1.md) 版本 CAS，先登记后开放；只读保护使用 protect，不要求附加写。查询连接不因此登记。
2. **排序。** 从变更前后差异推导受影响域。纯扩权仍按计划确认、事务和重新准入，不封无冲突路径。收紧与登记共用顺序器，先加入则计入，先 closing 则阻止相关加入与新准入。重叠域一并预订，不相交者继续。撤销未准入项，不等原操作或存量进程结束。
3. **按路径封闭。** 对下表中的 local 才发 barrier。固定 change、epoch、base revision、scope 与相关登记版本集合摘要 roster。释放顺序器再等证明，保留预订。一个实例可有两类路径，同一入口一次封闭可覆盖多个调用者。无法定位消费路径按未封闭处理。
4. **提交。** 在同库事务中重算计划、域、登记版本与路径覆盖，核对 Lease、gen、base 和封闭依据。失效、漏项、名单漂移或无法保证持续封闭则中止，无消费和成功回执，明确告知限制未提交及待处理域。仅当检查通过才消费并 COMMIT。不能在事务内等待其他 Host。
5. **解封。** ordered 随顺序器重开，local 仅接受同通道同一屏障的 resume，再独立查证提交或中止、重读最新状态与能力。结果未知按 request 查回执，未明保持关闭。不得超时自开、重放旧请求或让 UI 事件放行。

| 分类 | 适用条件与证明 |
| --- | --- |
| ordered | 唯一受序入口直接约束每次新准入，无可独立消费的本地许可。closing 在入口即生效，不往返逐端 ACK。只有 Owner 预检的 Follower 不符合此类 |
| local | 本机另有需清退的注册或持续保护入口，独立调用仍须由 Owner 准入，能绕过者禁止发布。受信 Adapter 对绑定版本单向关闭入口、撤销未准入项、阻断副本另用，等正在改变登记或签发状态的临界段退出。只允许在新版本复核后另开入口。按实例、绑定、屏障与路径集合核对 blocked，摘要仅作关联。仅 ACK、busy=0、注销或一次工具守卫不足 |
| 退役或未知 | 仅有可核验的安全退役才移除相应风险。断连或 [LC-3](../contracts/behavior-v1.md#tgt-lifecycle) 所述强制撤除不自动退役。已发 blocked 的绑定若在 COMMIT 前失去持续封闭依据，按原事务规则中止。证据有歧义或可在 C 前自行解封则拒绝变更 |

**证明与版本。** 首次 register 预期版本为 0。后续 register 只可在旧域仍受覆盖时增加或重新绑定；移除用途、缩小范围、删除路径须先以 retire 提交对应域的封闭与退役证明。Owner 从既有登记、认证通道和受信 Adapter 记录重算范围与版本，不能凭调用者给出的 scope 或记录哈希自行授权。blocked 的本地证明记录绑定旧版本、封闭路径、撤注册及队列处置结果，随认证控制帧提交核验，Seal 各摘要须能在该认证通道上解析到受信适配器记录，按 routes 与原清单求差集，记录缺失、版本冲突或任何遗漏均拒绝。已封闭路径的旧版本永久不再接受操作。解封时在同一顺序器内重新核对当前登记和限制，以新版本开放；不允许复用旧入口。首次发布答复、恢复或解封迟到时，Host 对照本地已关闭版本和最新绑定，不能以旧答复开通。控制帧丢失且状态不明时保留风险记录。

host_run 行版本只用于登记 CAS，Domain.version 单调隔离相应范围的入口，与 Stamp.registration 对应。更新某个范围不使同一实例无关范围的版本失效。跨域调用在同一顺序器中核对全部域版本，单个 Stamp 只能用于所属域。对 Store revision 的无关变化仍重取最新判定，不扩展封闭范围。

**时序不变量。** 首次发布前必有覆盖该域的记录，增加路径先扩登记，缩域先使相应旧路径不可用再减登记。故在 C 前最后一次复核时，能发起冲突新调用的路径要么被同一顺序器挡住，要么旧版本已不可逆关闭。后加入者拿不到旧版本。若此推理任一前提无法由具体 Adapter 保证，禁止先开放再补救。突然失权没有预先 barrier，任何独立新授权仍必须由在任 Owner 排序。

#### 接管与恢复写入

重连先核查受影响实例，接管则按[未退役实例](./storage-v1.md)重建风险域。废弃相应旧屏障证明、连接与凭证，按回执判定原变更，保持锁闭并重验各端。只对仍需本地封闭的路径重建屏障，重读后以新绑定开放。未能清点的域不开放。按 [ADR-0062 第 2、6 项](../../decisions/ADR-0062-plan-bound-confirmation-capability.md)，接管前已有的附加写权限默认未恢复。新任为明确选定的 Key、成员、原权限及当前 incarnation 生成 restore 计划，绑定新 gen 和最新 revision；用户确认、事务复核并一次消费后才允许对已确认范围重新准入。取消、漂移、未选或再换代保持关闭。恢复不复活已撤销授权，不转移旧 PTY 归属。双向样本的 post 成功是缺确认反例。

### 准入与原调用

1. 沿用 [withOperation](../../../src/registry.ts) 的 Store 顺序和[短期操作帧](../../../src/registry-operation.ts)。本机从真实 dispatch 或直接服务获取最终意图、参数、目标、策略、环境、上限和审批，生成唯一 call。预检或异步准备期间不能消耗增量。改派或参数漂移废弃原请求。
2. Owner 自用与 Follower 的 admit 同队列。核对活会话、通道、任期、Lease、装配与能力、登记及 closing，重分类并读取最新 revision、成员代次和 deny。按当前权限裁决，禁止借待恢复授权。所有目标一次判断，跨域 stamps 与目标所属域逐项对应。核验失败则拒绝。通过时在任 Owner 在队列内生成绑定原 request、call 的完整成功应答，记为 A，与 C 串行。应答仅含本次允许的目标与权限子集 rights、拒绝边界引用 deny、各域版本与含拒绝集的完整策略摘要 snapshot。双方以同一规范编码对请求、策略、目标和授权视图计算摘要。进程目标为完整策略范围，不能由调用方裁剪。deny 逐项对应本机受信视图内的边界记录。缺视图、未能还原全部边界或摘要不符拒绝，不能凭摘要扩大 scope。
3. 原通道只向对应 pending 调用交付一次。错误通道、半帧、超时、已知失联后迟到或已销毁的调用均丢弃。完整答复先于本地失效被接收时，仅原调用在冻结 scope 内运行。通知延迟、C 或接管先于 I/O 不撤销 A。失权前未取得有效答复不得用旧缓存补齐，重连新建请求。Owner 死亡时在途完整答复即使晚到也只可能对应生前已排序的这一调用。
4. 原 Host 在队列外执行，重验实际路径和本地安全条件。回调成功、失败或取消均在 finally 失效，脱离的异步后代不得取权。重试、下一独立动作重新入序。真实调用可延续自己的等待、取消、输出及清理，旧 profile、ALS、通知及登记不能独立开新调用。只读结果另在交付处核对当前成员和 incarnation，过期丢弃。
5. 确认取消不倒推事务回滚。库内未知查 receipt，外部未知保留关联和诊断，不自动补发。正常退位排空写事务、关闭签发和本机资源，不为等待旧进程占住 Lease。

## 失效与限制

授权快照只固定原意图。路径、临时来源与受管并发仍须独立满足相应安全前置。无法阻止脱离调用另用、无法证明持续负授权或存在未知消费方时，相关域不得开放。无关域照常判定。

## 验证与追踪

VOR-01/02/11/15/21。对照[准入回归](../../../tests/registry-operation.spec.ts)的两侧顺序、跨主根、回调失效与失权退路。实际执行接缝另计，见[义务](../../plans/active/2026-12-12-stage-5e-obligations.md)。
