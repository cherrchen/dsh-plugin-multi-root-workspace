---
schema: 1
id: report-2026-12-14-stage-5e-reconciliation
type: report
status: recorded
lang: zh
date: 2026-12-14
baseline: acc24e137f845e7de09a2360761513915368295f
result: blocked
---

# Stage 5E · RB-021 最终设计复判与 Stage 5F Readiness

## 范围与结论

**限定范围已签认，PASS WITH LIMITATIONS。** 2026-12-14 维护者正式接受 [RB-020](./2026-12-13-stage-5e-scoped-acceptance.md)。对象为 develop@acc24e137f845e7de09a2360761513915368295f 的 [S01–S08](../plans/active/2026-12-13-stage-5e-scope.md#本期限定设计清单) 纳入栏、共同前提和排除项。签认不外推至 X01–X13、后续草案全文、真实执行或平台支持。

**全量 Stage 5E BLOCKED，设计关闭从 8/11 变为 9/11。** [ADR-0081](../decisions/ADR-0081-admission-based-revocation.md) 使 VOR-01 的时序可按原调用判定。VOR-03 的持续拒绝和新调用隔离仍有实际缺口。VOR-18A 保持设计关闭，18B 有待[集中 ALIGN](./2026-12-14-stage-5e-align.md)及受管并发解决。即使采纳全部普通叶提案，也不能直接全量收口。继续能力分期，两个范围的 5F 均 NOT READY。

## 验证环境

- 基线为上述提交。RB-020 报告元数据中的 8da32aef 是当时的审查入口。重新从签认提交读取原文件，报告 SHA-256 为 `1cb0c646ae4d86134fe1aad0b66761a6bee0cc79f3d000e43474d223a93637e9`，scope 为 `9ba2016ea3a43cb7b32f69f074e4bd62f4bcf86605f916217e2390e9d1c9429e`，十份 target 合并为 `21799626f61bf967f0d2149546120e8700634cc47f0883210b2f693d63ddebff`。后两者与原记录相符。历史链接的内容以该提交为准。
- 复核 AS-IS [本地授权](../contracts/local-authorization.md)、[Registry](../contracts/root-registry.md)、[共享架构](../architecture/registry-authority-service.md)及下列实现与测试。上游以 DSH 0.2.2-rc.5@9c2670d3bce5275e0d1610272958121af87787bb 为对照，重新查阅该提交的 sandbox-policy、ptc-runtime-node 源码。开发 pin 不作兼容依据。沿用[入口索引](./2026-12-12-stage-5e-readiness.md)的冻结 PoC、Lab、TUI 来源限制与[原始义务](../plans/active/2026-12-12-stage-5d-verification-obligation-register.md)。
- 证据为静态调用链、已存档结果及条款差分。下文的正反情形是设计推演。本轮未重新执行已有实验，没有变更产品或上游。

## 结果与证据

### 原保证、重构风险与额外强化

| 领域 | 必须保持的原保证 | 重构引入或放大的风险 | 可移出本次必需设计的强化 |
| --- | --- | --- | --- |
| 撤权 | [0024](../decisions/ADR-0024-registry-operation-admission.md)、[0025](../decisions/ADR-0025-shared-registry-authority.md) 的 Store 排序、冻结快照、操作帧失效与新调用重新准入 | 把审批、跨代回复、注册缓存或一个 Job 当作多次授权。多 Host 延迟、未确认接管恢复、热换图亦可产生新入口 | 全局执行锁、实际副作用逐步排序、死亡时抹除全部旧效果、无损 PTY 托管 |
| 双模式 | 三态保真、真实工具封顶、deny 与 home、审批、原生 Provider 安全下限、Enhanced 完整执行 | 默认 Native 若按 Session 扩展原生权限，可泄给并发或后续调用。部分替换、已声明保护失守和状态虚报是独立问题 | 要求干净未生效 Native 接管全部 DSH 入口或复制 Enhanced 全套执行机制 |
| 文件 | canonical、实际路径、deny 优先、move 两端、原生冲突和失败行为。另保留 18A 的强根锚 | 新适配层更换目标、错误重解、受管进程移动父链、清理误删、跨域借权 | 普通叶全窗口对象连续、验证到发布完全原子化仅建议延期，须先裁决。不能据此豁免受管越界 |

### VOR-01 的设计关闭依据

[Registry.withOperation](../../src/registry.ts) 在 1183 行附近区分 Owner 串行快照和 Follower 的 admit。[操作帧](../../src/registry-operation.ts)限制回调寿命。[准入回归](../../tests/registry-operation.spec.ts)覆盖撤权先排队、跨主根、I/O 不占队、失败和脱离回调、换代及改链。[fs](../../src/fs.ts) 的 writeText、editText 和扩展 mutation 各进一次准入，move 在同一 scope 检查两个端点。[进程入口](../../src/process-fence.ts)保留公开调用、同步句柄和 Agent 标记分流，[进程回归](../../tests/process-fence.spec.ts)区分下一进程与用户终端。新 SQLite、双向认证和恢复确认仍用目标设计。

据此，[E-05](../target/architecture/execution-v1.md#准入与原调用)将准入 A 和撤权提交 C 排入同一顺序器。在任批准原调用后，即使原写入或启动晚于 C，仍可完成。若 C 在先，另一端尚未收到事件也只能使用新权限。断连或接管不凭旧快照签发，未匹配的应答不得交付，已有回调不能重新进入。同一次 move 的删源保持路径复核。下一次补丁 mutation 另取授权。原生检查、单次审批、业务交付前重验和外部结果未知不随时序调整解除。

- [A1 stale、A3 gap](./2026-12-13-stage-5e-vor-01.md) 分别记录了暂存后的发布和旧终端上的延迟输入。按新判据，效果晚于撤权本身不构成违规。它们没有证明任意缓存可用于新准入，亦不转为新协议正证。A2 仍只覆盖所测句柄。原 PTY 归属、停止、重建和存量权限披露保留。
- [V1](./2026-12-13-stage-5e-reservation-validation.md) 仍只证明限定同步样本。单槽解决的实际开始顺序已超出合同。移除目标中的执行锁 X、reserve/settle、逐步 sealed、末端启动与写端交付要求。写 Lease、登记、在任认证、事务、收紧屏障与原生资源回收不变。无需统一代执、Supervisor 或通用文件/命令 RPC。
- 5D AR-05 中 01 的时序判据按 0081 替换，原有事件窗口、两侧顺序、失权、旧 PTY 与新启动、跨 Host 和确定性屏障仍验。X09–12 的专属时序阻塞可解除。X13 的新 run 已有准入判据，实际复用隔离属于持续保护缺口。真实进程结果均未在本轮验证。

### VOR-03 与 18 的剩余阻塞

**Native 方案 A 缩至新准入边界。** rc.5 的 packages/sandbox/sandbox-policy/src/index.ts:208–219、232–260 按活 Session 合并配置及登记，disposer 删除自己的条目。普通新解析有实际作用，原生 Windows 进程不按额外根扩权。一次合法调用内部跨等待保留 policy 可以解释。仅在 fs 入口之前拿到 policy、下一次直调、并发借用或新 Workflow 任务仍不能证明已经准入。正常无增量原生能力、两模式三态编辑及迁移、增强端自有能力分开推进。仅在现有公开接缝不能保证[来源、准入和失效](../target/architecture/ports-v1.md#native-方案-a-的最小宿主需求)时才提出针对性上游依赖。

1. [V3](./2026-12-13-stage-5e-reservation-validation.md) 的 8/8 切换拒绝不覆盖已经 Full 或直接服务。观察器在撤权后另用旧方法与 policy 成功，未证明普通 Agent 可直接重演，也未排除可信消费者另用。只注销、只拦切换或推迟到重启均不足以发布该增量。Native 只读会话固定写、Full 扣减、工具上限及 home 按[实际能力](../target/architecture/operation-capabilities-v1.md)逐项判定。
2. [入口审查](./2026-12-13-stage-5e-vor-03-entry-review.md) 的 v1 生效后失守、v2 关联不足、v3 干净原生窗口分别保留。SG-03 的状态虚报独立整改。X01 需在 guard 缺席、HMR、直调及部分 Enhanced 装配时说明最早有效拒绝点、保持到何时、旧入口如何退出。仅有状态机和理想拒绝表不能证明该路径存在。
3. rc.5 的 packages/ptc-runtime/ptc-runtime-node/src/execution.ts:84–109 按 stateOwner 复用，比较范围未含附加根。worker.ts:260 可向旧进程提交新程序。[现有持久模式证据](./2026-12-13-stage-5e-upstream-scope-review.md)与旧 PTY 不同，每个 runtime.run 都有独立策略输入。[X13 方案](../target/architecture/operations-v1.md)优先在公开入口关联快照，仍需证明首次真正启动、重建和旧引用均受约束。无需强制改变默认 per-call 或终止旧任务。
4. [18A](./2026-12-13-stage-5e-vor-18a.md) 仍只支持所测 APFS 条件。18B 已不需要为每次内部动作申请新权。文件发布的对象条件没有因此消失。已接受的独立外部祖先移动限制不能覆盖受管 Agent 引起的跨域效果。即使普通叶按路径处理，X08 仍需识别可由受管进程改变的命名空间和暂存来源，并给出可行的阻断或隔离依据。详见[逐项 X01–X13](../plans/active/2026-12-13-stage-5e-scope.md#执行依赖矩阵)。

### 已签认条款的最小复审

只复审以下差异。原签认的正向路径、排除项和不可拆前提以签认提交为准。下表为本轮设计判断，无新签认。

| 影响 | 复核结果 |
| --- | --- |
| S01、S04、S08 | 成员键与隔离、根锚、受序读取与路由没有授权变化。仅核对拆分去向。交付复核、撤回、迟到帧丢弃不因原调用可完成而失效 |
| S02 | 移除执行锁后，单写 Lease、同库 CAS、回执与接管确认仍在。封闭对象为冲突新准入，不等已授权 I/O。不可封闭的旧消费方仍阻止对应变更 |
| S03 | 三态保存与迁移未变。复核跨 Host 收紧和实效说明。干净 Native 可保存后由 Enhanced 读取，不能据此注册 Session 写增量。反向降级仍验活保护及冲突 |
| S05 | 确认凭证未变。影响展示须提示撤权后原操作可完成、旧进程和终端仍保留权限，取消不保证回滚 |
| S06 | 准入、根锚与 Native 增量按新保证分配能力 ID。不沿用旧认证。执行项缺失不能靠管理项通过。保留四值、最小拒绝与六关 |
| S07 | 只改变存量例外和封闭范围。未生效与已承诺分开显示。旧终端不证明新授权，断连或异常装配不能继续显示有效保护 |

### 独立冻结准备

**候选为以下九份完整 draft 的集合。** 表内文件按同一版本一起审查。共享条款作为安全前置随集合进入，仅能支持 S01–08 指定结果。跨范围引用均从扩展指向共享条款。没有用局部签认将执行适配、真实启动或迁移实施一并通过。

| 原工作包 | 限定集合的唯一位置 | 另留草案的内容与位置 |
| --- | --- | --- |
| E-01 | [behavior](../target/contracts/behavior-v1.md) 共同行为、18A、准入、三态、失效与读取 | [extensions](../target/contracts/extensions-v1.md) 仅拥有 18B、跨域复制、发行工程与非限定继承范围 |
| E-02 | [core](../target/architecture/core-v1.md) 聚合、寿命和身份约束 | [integration](../target/architecture/integration-v1.md) 装配图与包边界 |
| E-03 | [ports](../target/architecture/ports-v1.md) 数据、控制、认证与拒绝前置 | [operations](../target/architecture/operations-v1.md) 文件意图，integration 业务端口 |
| E-04 | [storage](../target/architecture/storage-v1.md) 逻辑表、单写事务、登记、18A、旧数据与恢复约束 | operations 文件效果，integration 跨 Store 复制 |
| E-05 | [execution](../target/architecture/execution-v1.md) 认证、计划、准入顺序与收紧 | operations 工具、文件、进程及输入适配 |
| E-06 | [lifecycle](../target/architecture/lifecycle-v1.md) 绑定、状态计算、失效投影 | [activation](../target/architecture/activation-v1.md) 冷启、真实守卫、冲突和退出 |
| E-07 | [capabilities](../target/architecture/capabilities-v1.md) 判定算法与共同前置 | [operation-capabilities](../target/architecture/operation-capabilities-v1.md) 执行和集成输入，合入同一注册表 |
| E-08 | [hosts](../target/architecture/hosts-v1.md) 可信请求、确认、诊断 | integration 各端入口、设置与专属清理 |
| E-09 | [features](../target/architecture/features-v1.md) 成员、本地读取及上下文路由 | integration 外开、执行、远端和其他业务 |
| E-10 | 不纳入限定集合 | [distribution](../target/architecture/distribution-v1.md) 双包与工程验收 |

**版本核对。** 基于 RB-020 的合并算法，每组按仓库相对路径字节升序，将各文件小写 SHA-256、两个空格、相对路径、LF 拼接后取 SHA-256。输出仅标识本次未提交草案。

| 集合 | SHA-256 |
| --- | --- |
| 上表限定九份 | `987b55c1cdd0d08e16ed3cf4c20c5493488f980818d366f36193f57a137df709` |
| 另留六份 | `a8755cd2a6ceeb5d659add5aab92e848101ff540614bbbb73ef5960a2564c4cd` |
| 全部十五份 target | `90e5a24edf999d1cf3f0b575bbb07b982cda0c4f7f4187465281272abaefa3df` |
| ADR-0081、[trace](../plans/active/2026-12-12-stage-5e-trace.md)、[scope](../plans/active/2026-12-13-stage-5e-scope.md)、[obligations](../plans/active/2026-12-12-stage-5e-obligations.md) | `ec23a7fa395c9418c0605e47a45b1e123c508be7843f258cfbe67a94ca527050` |

AS-IS 继承固定于 8da32aefef6d024a356bf44e512e7ffaeb2da3ed，历史取舍按签认基线及本轮 0081 的修订关系解释。索引、计划和报告只作追踪。若集合正文或安全前置再变，沿消费者反查影响。获提交许可后才可固定新草案 Git SHA，复核差分、正文相等及引用版本，另获冻结批准后才可写入 freeze_base。不能用旧提交或摘要替代。

### 原门禁与 Stage 5F Readiness

| Gate | 本轮判断 |
| --- | --- |
| E-G01 | PASS，签认输入与原始反例可定位 |
| E-G02 | PASS 草案，行为分工与修订关系已定位，未采纳 18B 提案 |
| E-G03 | PASS 草案，协议、调用方和上游缺口已分开 |
| E-G04 | BLOCKED，持续保护与文件效果未闭合 |
| E-G05 | PARTIAL，状态设计可用，实际入口仍依 X01 |
| E-G06 | PASS 映射，Host 与保留业务有去向 |
| E-G07 | BLOCKED，9/11，19/25 的设计单列 |
| E-G08 | PASS 追踪，原分母保留 |
| E-G09 | PASS 草案治理，历史 ADR 仅改关系及状态元数据 |
| E-G10 | PARTIAL，已有签认基线，未取得独立冻结基线或阶段授权 |

限定 5F 仍缺差异确认、候选提交、冻结及启动授权。全量另缺 03/18B 设计收口和全量验收。后续沿用[原入口索引](./2026-12-12-stage-5e-readiness.md)的固定输入和逐项要求。保留 21 项 Delta、77 条产品 INV（64 RETAIN、12 AMEND、1 REPLACE）、6 条工程 INV、86 条需求与验收 ID（含全部 22 条 AC）和 25 项 VOR。分期须列明未覆盖项，不折算为全量通过。

### 静态验证

Node 24.22.3、pnpm 11.25.0，沿用单次参数 `--config.verify-deps-before-run=false`。docs:check 通过，278 份受检、108 份 legacy 跳过，零错误、零警告，AGENTS 预算通过。docs:format:test 13/13、agents:test 24/24 通过。resources:check 80 项、0 错误，保留 4 项手动测量适用性警告。resources:gate -- --static、lint 和 git diff --check 通过，lint 保留两项既有 require-yield 警告。

对比签认提交，六份旧 ADR 正文一致，S、X、VOR、Delta、产品 INV 和需求及 AC 的表格 ID 与顺序均保留，组内无重号。检查十五份 target 均为 draft，九份限定文件对其他 target 的直接引用均在集合内。

## 限制与未验证项

所有新增运行、平台、真实工具、迁移、双包、动态资源与 CI 矩阵均为 NOT_RUN。未提升任何既有证据、支持范围或发布结论。未冻结、未进入 5F/6、未实施或提交。

## 后续事项

1. 集中裁决 18B。优先用原入口解决 X01、X02、X13 的新调用隔离，再按获准范围核对 X03–08 和进程交叉影响。新证据需求单独列明，不复跑相同样本。
2. 若 03 和 18 均达到原架构门禁，优先合并全量复核。否则仅对九份候选的受影响条款发起差异确认，保持分期。X09–12 可先审适配可行性，不能绕过 X01 或 X08。
3. 获独立授权后才进入相应范围的 5F，先展开跨 Host 收紧、旧调用与新准入差分、三态跨模式回读和未生效展示。6 仍需另行批准和真实平台证据。
