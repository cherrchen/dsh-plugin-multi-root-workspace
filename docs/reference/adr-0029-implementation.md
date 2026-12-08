---
schema: 1
id: ref-adr-0029-implementation
type: reference
status: historical
lang: zh
date: 2026-10-31
---

# ADR-0029 实现细节：文件活动、授权桥、风险与验收

## 范围与适用版本

本文件是 [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md) 的从属参考，收录 D2 文件活动正规化、D3 统一授权桥、D4 绕过风险分项、D5 职责边界与 D6 评审验收门槛。适用版本、平台与授权边界与 ADR-0029 相同；本文件不独立表达决策。

## 技术参考

### D2. 文件活动同源正规化；live、resume与审查分阶段验收

拟将现有“一个工具对应一个 file_path”正规化为**一个成功调用对应零到多个成功文件目标**，由现有 compat/instruction-activity 单点输出，instructions 与 review-context 消费同一结构。

| 活动 | 候选目标规则 |
| --- | --- |
| 原生 read/write/edit | 保留 file_path 与实际 fs/observed 的原有支持 |
| ops_inspect_local_file | path；按成功receipt和host请求路径观察关联候选，观察不证明Worker实际对象 |
| ops_read_files | files[] 中逐项成功的路径；不因外层成功而把失败、pending、未返回项记为触达 |
| OPS write_file/edit_file/replace 等 | 只记录已证实成功的实际文件目标；拒绝、dry-run、unknown 不冒充成功写入；读取与写入成功的活动类型分开 |
| copy/move/remove | 区分源读取、目标发布、源删除的结果，不仅从to/path猜整个操作成功 |
| PTC 文件 API | 关联真实 subCallId/dispatch/result；Native 与 PTC 投影共用正规化语义，不能只认顶层run_code |

消除 fs/observed 中仅接受 read/write/edit 名称的过早过滤，同时保持 actor===本次可信exec、调用成功关联、根内canonical验证、计数与字节预算。观察事件只是候选，不能成为额外写授权。

#### D2.1 Phase A：先闭合live成功活动与审查目标

Phase A仅修live正规化、逐项目标与当前Review目标，不增加持久事件。成功判定使用**tools/result最终canonical结果**，而不是仅看toolResultFailed或tools/execute的next()返回值：OPS的POLICY_DENIED/rejected完全可能isError=false；宿主post-execute又能把正文返回成功改为失败或替换value。

1. 按固定兼容形状解码：Native使用result.value；PTC先验证Outcome包装，再读取其中data的原始receipt。不能把PTC的completed、Native的completed、batch的planned当成同一种成功事实。
2. 单文件读取须最终isError=false、receipt.status=completed、无error/unknown；路径与本次请求和host请求路径观察匹配。参数path只用于定位候选，不自行证明成功。
3. read_files外层只接受已定义的completed/partial形状；逐项须item.status=completed、无item.error/unknown，并核对items[i].path与原请求项/host请求路径观察。外层completed不能替代逐项判断，外层partial也不能抹掉已明确成功项。pending/未返回/失败项不进入集合。
4. fs/observed只作为**请求路径在host侧规范化及actor/token匹配**的佐证；读取观察在执行前resolve/stat、成功后发出，不能证明Worker实际操作对象或独立判成功。若必要路径、逐项状态或来源证据缺失，live发现跳过该项并诊断；Auto Review则按下述complete合同技术失败。不从自然语言工具正文解析成功。
5. mutation仅从明确已应用的逐项receipt记录作用；dry-run/planned/rejected/conflict/unknown或整体失败不算成功写入。存在partial effect时，首期只收录结构化证据充分的成功项，不从changed计数推断文件清单。
6. 若post-execute替换了用于建立候选的canonical value而无法再匹配调用期观察，丢弃候选；不得以被伪造/替换的成功receipt新增触达。

live结果通过callId/token/Session与调用期收集的观察关联；最终tools/result通常已不在tools/execute ALS内，必须使用有界调用索引，不向全局“当前调用”取身份。Phase A通过不表示resume已修复；无新持久证据的旧会话仍有已知重建缺口。

#### D2.2 Phase B：持久化API先决条件与候选提交点

当前durable tool/result和PTC tool/ptc-dispatch文本不保证保留逐项canonical结果。Phase B拟追加**本插件拥有的、有界的持久活动记录**，仅用于只读发现/来源，不是授权票据或第二张根表。

**撤回普通session.append自有type的方案。** DSH 0.2.0-rc.2的append不复制ignorable字段，真实validateStoredEvents会拒绝未知且未标记ignorable的事件，安装本插件也不能改变读取白名单。此前探针只证明内存事件顺序，不证明持久化/恢复可用；补充探针已复现读取校验拒绝。不得伪装已知事件类型、修改冻结事件或私写jsonl绕过此限制。

| 版本/接口 | Phase B决策状态 |
| --- | --- |
| 0.2.0-rc.2、0.2.1-alpha.1 | NOT_APPLICABLE：当前公开接口不支持本方案，等待DSH开放ignorable记录API；Phase A可单独实施 |
| 0.2.1-alpha.2起已抽验的appendPluginRecord | API存在且写plugin:记录/ignorable；标为experimental，上游文档仅允许其packages/experimental生产源码调用。导出存在不等于外部稳定支持，默认不启用；须先明确接受该耦合并核实外部使用合同，或等正式API |
| 其他精确版本及恢复、卸载后的读取 | NOT_TESTED；结构探测、单版本恢复证据和明确维护决策均不可省略 |

候选提交锚点仍是**同步tools/result最终结果观察器**：已核版本在post-execute/finalizeContent之后、AgentLoop普通tool/result之前触发。只有安全记录API与恢复合同获准并验证后，才在此提交活动；不得await后再假定相同顺序。不能在tools/execute的next()刚返回时提交，也不能在session/event内同步重入append。

通过上述门槛后，拟议顺序是 `本插件finalized-file-activity → 普通tool/result`。记录须自包含版本、Session/call/子调用身份、最终结果的有界指纹、成功目标路径及活动类别；回放按Schema恢复，不要求普通tool/result相邻。实际flush、崩溃、记录丢失与迁移保持性仍需验证；损坏/不完整记录不重放，绝不用于写授权。

- 只使用经评审可用的ignorable记录API；没有该接口时Phase B关闭，不存在普通append退路。必须测jsonl写入后重开、卸载MR后重开及迁移，确保旧读者安全跳过并保留记录。
- 用最终结果token保证每次调用至多一条批量活动记录；回放按持久身份去重，不依赖事件相邻。用户消息里相同文本不是活动证据。
- tools/result观察器异常由宿主记录且不改变已完成工具结果。append失败时不得声称持久记录成功；保留受界限的live证据、标明resume不完整并在下一步使用前处理诊断，不伪造业务失败以掩盖已发生I/O。
- 若某支持版本无最终canonical钩子或无法保证非重入提交，则Phase B在该版本不可用，只保留Phase A；不得退回自然语言解析或提前提交。Phase B进入支持范围前需自己的恢复/崩溃与异步顺序验证。
- 相对路径以调用实际采用的 effective cwd 解析并持久化其结果，不在恢复时使用当时的新 cwd；Session origin/Registry key 不随之改变。
- 恢复后重放同一成功目标集合，继续发现从文件父目录到附属根的每级 AGENTS.md/CLAUDE.md。
- 历史记录缺乏逐项成功证据时，采用可证明的保守回退；不从工具输出自然语言反解所有路径，不将整个 files[] 都标为成功。根级指令照常工作。
- 根移除、missing/redirected、文件消失后的显式撤销，以及全局共享指令预算不变。

Native与PTC共用上述正规化；PTC durable tool/ptc-dispatch(-start)仅补时序、身份与参数，不能提供缺失的逐项成功证明。PTC最终Outcome和调用期fs/observed是live证据来源；resume依Phase B记录，不从其模型可读文本反解成功。

Auto Review 当前调用尚未执行时，参数提供的是“**本次待审目标集合**”，不等于成功活动。Review 应将这些目标与已有成功活动分别标明并合并为待发现的目录链；不丢掉第二个以后的文件目标。严格遵守ADR-0021：**只返回complete快照，否则技术失败**。动态目标无法可靠识别、历史活动缺证或预算不足时失败关闭；本ADR不引入incomplete响应、不改Review schema，也不默默返回complete。当前F06在漏识别OPS目标时仍固定标complete，属于源码可见的合同缺口；实际审批结果尚未测。

### D3. 可写附属根的误拒由统一授权桥修复

三个误拒均已在 dry-run 预检复现。原因直接位于 OPS execution/files：read-only 对所有 mutation 一刀切；workspace-write 只接受 workspaceRoot 和 Session 私有 temp。将更多根交给 MR sandbox 不会改变这些分支。

#### D3.1 首选路线：OPS 暴露逐操作宿主写授权接缝

拟推动 OPS 在**固定文件执行桥与实际 Rust 写入点**接入一个公开、可选的 host write-authority provider。以下仅是合同草图，不是已存在的 API 或最终命名：

```text
OPS 固定文件调用
  → 可信 host adapter 接收 exec 与结构化操作计划
  → MR 取得本次 Registry operation，解析统一写边界
  → OPS host preflight 消费同一写边界
  → 在该 operation 的有效执行域内准备并启动 Worker
  → Rust 在每个实际副作用点消费本次有限的写约束
  → 返回原生 canonical result / partial-effect 事实
```

provider 不接收模型自报的 toolName/Session/scope 作为权威，不把无时效的根snapshot变成新操作许可。跨 Rust 边界传递的路径约束是本次已经准入操作的执行输入；operation 身份和有效期由可信 host 持有，不能把一个序列化 token 当作未来授权。

桥接至少表达：

| 授权维度 | 必须表达的事实 |
| --- | --- |
| 主根/普通外部写入 | 主根仍按Session mode；Full-access正常保留ambient范围；不可用时不得扩大fallback，D1首期仅FA的OPS执行调用失权早拒，不承诺其主根可写；WW/RO维持现状 |
| 附属根 | writableRoots由策略×mode×真实tool cap计算；只包含本次有效成员 |
| 局部拒写 | writeDenyRoots单独表达并优先；不复用OPS credential deny_roots |
| 读取 | 继续OPS credential策略；MR显式只读根可读，不能顺带成为read-deny |
| 临时区域 | 按D1.1c显式盘点当前Session temp、result cache与batch audit需求，在最终profile前审批；mode、deny与OPS私有隔离取交集，不依赖碰巧继承tmpdir grant，也不扩大到整个共享temp |
| 实际目标 | 固定单目标、copy源/目标、move两端、replace/batch逐文件发布，均消费同一admitted边界 |
| 生命周期 | 入队/延迟job在真正执行时取得对应准入；已过期回调/重试不能重用旧operation |

最终有效写权限是宿主授权与 OPS 独立限制的交集，但**当前只承认单主根的旧分支需要被新的宿主授权路径替代**；若仍机械与旧分支相交，合法附属根永远无法恢复可写。保留 credential、CAS、no-follow、源/目标规则及每Session temp隔离等真正独立约束。

Rust 当前 read_only 全拒写分支也要按桥接合同支持固定RW例外；write-deny需要独立写检查，不能把整个worker改成“read_only=false且随便写”。桥缺席时，OPS保持原有单根行为；桥报错/未知时拒绝相关操作，不退回较宽的旧Full-access分支。

#### D3.1a 字段级合同与全部授权闸门

拟议公开桥的host输入至少包括 `additionalWritableRoots` 与 `writeDenyRoots`（canonical绝对路径，来源为本次scope），以及真实policy/mode与独立temp规则。Rust Request新增独立 `additional_write_roots`、`write_deny_roots` 和显式桥协议版本；字段名属于本提案，**当前OPS尚未实现**。

`write_deny_roots`仅由authorize_write及对应的删除/发布写检查消费，优先于任何allow；读/遍历继续仅消费既有credential deny_roots/deny_credential_names。Rust不能仅靠序列化字段存在就信任模型；它们只能由可信host在本次准入后构造。上线前必须先确认实际选中的Worker支持并强制执行该协议；旧/自定义binary不能静默忽略未知写拒字段后获得宽授权，能力协商必须先于任何副作用。

**路径身份合同（A8）**：allow根传入的是本次获准的记录canonical路径；使用时必须满足 `canonicalize(root) == 传入记录值`，否则拒绝，不能把新解析结果当成新grant。write_deny_roots同时保护记录路径的词法范围和目标规范路径范围，拒写优先；缺失叶子、链接/祖先替换按no-follow与执行点检查处理。这不是重新读取Registry epoch。当前Rust write_roots会重新canonicalize根后starts_with，不能原样扩展为附属根授权。ops-batch现有authorize_tree是credential检查，逐写点的桥授权属于**新增**，不是已有write_roots机制的替换。官方Request的deny_unknown_fields使未知新字段拒绝，这是正面默认行为，仍不能替代自定义Worker的能力协商。

一次**按操作的有效写授权**替代以下所有flat-mode/单根闸门，而不是只向某个数组append根：

| 当前闸门（OPS目标commit） | 必须改写的语义 |
| --- | --- |
| execution/files.ts:155–166：read-only mutation平拒、WW单主根/私有temp判断 | 基于同一次write decision判断每个实际需要写的目标；RO下允许scope授予的固定RW，仍拒绝主根/其他路径 |
| execution/files.ts:147–151、198–201：requiredMode与准备后复查 | 复用同一次已准入授权并检测真实policy变化；**不重取Registry epoch、不重新准入**。仍保留本次路径身份/profile有效期检查；policy变化需停止/重试时结束旧操作，再走全新调用，不能悄悄换一份授权 |
| execution/jobs.ts:78–91、119–124：batch/result全局RO、operationRoot及requiredMode | 对action和实际副作用计划求授权；合法附属根不能被operationRoot单根判断误拒；page等读动作保持原语义 |
| execution/files.ts:179与execution/jobs.ts:111：envelope read_only/write_roots | 在桥版本下传递一致的有限/ambient写语义及局部deny；不能host放行后仍用read_only全拒 |
| native/crates/ops-files/src/file_single.rs:171–203、file_publication.rs:82–93，以及ops-search/ops-batch实际写点 | 有桥时消费有效授权与write_deny_roots，无桥保留旧协议；不以read_only=false放开一切；copy/move/remove/逐文件replace和batch同样覆盖 |

review中提到的effective.additional在当前execution/files.ts内没有对应字段，monitored.ts:18–24主要做文件/jobs路由，并不承担所述RO平拒；以上以实际文件与分支定位，避免按不匹配的行号漏改。WW+固定RW当前在host拒，不能描述为当前会被Rust read_only=true拒（WW envelope中它为false）；host只修一半后RO+固定RW才会出现下游平拒。

#### D3.2 本仓库能做的事与不能假装能做的事

MR可先为D1 Full-access全部Worker保护和D2 Phase A live做原型，也可实现授权provider一侧；WW/RO固定文件按D1.1d另决、Phase B按D2.2接口门槛另决。**当前已发布OPS不消费新接缝时，MR无法仅用现有public integration/options消除误拒**。这部分需要OPS上游配合，或经另行评审的明确维护分支。

以下均不作为本提案默认修复：修改sandboxPolicy.resolve返回值、将workspaceRoot临时换成附属根、把RO/WW改为Full-access、深导入OPS execution/files、改写Worker stdin来骗过私有协议、同名注册另一套ops_*写实现。原生write/edit可作为维护者知道限制后的临时操作路径，但不等同OPS已适配。

### D4. 重新分析此前概括的绕过风险

不再把风险混成“OPS所有权限均失效”。按具体阶段和证据分开：

| 路径/条件 | 重新判定 | 拟议处理 |
| --- | --- | --- |
| Native Full-access + 显式RO | 已有真实文件副作用确认；当前版本CONFIRMED | D1必须先封住，D3恢复统一语义 |
| Native Full-access + per-tool cap | 补充dry-run中，真实admission内scope已有deny，Worker仍裸启动；**缺少实际执行约束已确认**，cap越权实写未执行 | D1使用真实dispatch cap；只改tool白名单/Registry准入不够 |
| Native Full-access + Registry卸载 | 新调用hasAdmission=false、authority unavailable仍裸启动，dry-run完成；**新调用裸启动已确认**，不是旧操作沿用快照 | D1不能随Registry消失；OPS在invoke前早拒。原生fs仍primary-only；共享模式无frame的confined/store spawn则被拒 |
| 锁竞争/owner失联/接管 | shared facade已能获取admission；快照不足时有降级规则，不能只凭“有锁竞争”就说全部绕过 | 单独测新调用是否真正使用fallback；不要把Registry实现误判为没有准入 |
| Full-access OPS Bash | 内置Windows路径跳过confine并直接spawn，MR shell入口prepare不覆盖；本机只有无进程spy，Windows写入仍CODE_RISK | 单独的进程入口适配与Windows内核实测；D1固定文件保护不自动覆盖Bash |
| 受限 OPS Bash | 源码确实调用MR confine；不能一概称其绕过。是否partial、deny/temp优先需平台实测 | 保留现有confinement，验证wrapper幂等和不可用拒绝 |
| PTC文件SDK（shared、FA有deny、外层store沿pipe继承） | 内层dispatch新开admission，外层prefix不属于内层，源码链判定为安全拒绝；函数级冲突CONFIRMED，完整PTC+OPS组合NOT_TESTED | 撤回笼统“待定”；每个内层dispatch重新准备并覆盖store，保留父cap收窄，不能复用外层证明。此结论不泛化到legacy/无deny等其他组合 |
| PTC batch/result/jobs | 同样需处理内层frame；当前monitored batch同步启动run并await work，不存在所假设的返回后再次spawn链 | 测action、失败回退和inner准备；保留partial/unknown，不把一次准入变成永久许可 |
| 根在准入后被撤销 | 允许已准入工作按快照完成是ADR-0024既有合同，本身不是漏洞 | 用屏障验证撤销前后两次操作；拒绝后续新调用复用旧permit |
| symlink/rename/hardlink/TOCTOU | OPS已有no-follow/CAS，MR已有recordedPath检查；二者均不自动证明全组合竞态安全 | 最终作用对象测试；不承诺任意rename原子隔离，不通过缓存canonical结果重新授权 |
| move/remove的源侧删除 | 两者均为mutation；move在源只读根删除、remove直接删除属F01同族写面，不能只守to目标 | D1同一内核写边界覆盖源删除；D3分别授权源与目标；实删尚未测 |
| purge/私有缓存 | POSIX缓存目录由host fs创建；无admission的shared WW purge会被证明闸门拒绝，清理回调记录残留告警（CODE_RISK，完整生命周期未测） | 写入支持限制；需独立maintenance入口；无任意ALS外Worker豁免，FA裸purge另行保护 |
| OPS后台Bash | 微任务启动、工具可先返回，profile可能在frame过期后记忆/使用而拒绝；时序竞态CODE_RISK，不能说仅凭微任务就必然晚于返回 | 首期保护模式在正文前拒绝run_in_background；上游提供独立启动准入后再开放。当前默认仅Windows发布 |
| 第三方同名工具 | 按名字进入保守deny/profile只会更窄，不构成写授权绕过；可能兼容性误伤 | 测试确认只收窄、无grant/豁免；正式授权桥仍须可靠注册身份 |
| Auto Review来源缺失 | 漏掉OPS目标却标complete，与ADR-0021冲突（源码CODE_RISK）；没有证据证明审批必然放行 | D2同源修复，不能重建则技术失败；精确0.2.1-rc.2验证 |

另外，未知tool身份的fail-closed指的是既有cap合同，不是“凡是名字没见过都被禁止”。适配器既不能用模型参数扩大权限，也不能把任意第三方同名工具自动确认为OPS。

### D5. 版本与职责边界

| 工作项 | 主要归属 | 最小修改面（待评审） |
| --- | --- | --- |
| 旧OPS的FA全部Worker兜底 | Multi-Root原型 | 同一process-fence监听器内的admission/cap/profile、host准备早拒、保护存活；保留唯一scope |
| WW/RO固定文件兜底 | 维护者决定信任路线；内核路线需OPS协作 | D1.1d：OPS写根信任须单独验收；Linux temp/cache及Windows准备不是MR单侧已解决 |
| Linux bwrap+tmpfs+cache的受限batch/result完整兼容（F07） | OPS上游 + MR | 当前已有后置cache bind与证明冲突；等待公开cache需求接缝期间是“安全拒绝方向、尚未完整兼容”，不是“MR已实现待验证”；没有干净且已验证的MR单侧临时缓解 |
| Phase A子目录指令/Review目标正规化 | Multi-Root | live逐项活动；Review不完整时技术失败 |
| Phase B持久活动 | DSH API + MR；实验接口需明确决策 | 早期两版不适用；其余需API合同与真实恢复/卸载验证，禁止普通append退路 |
| 消除OPS预检误拒 | OPS上游 + Multi-Root桥接 | OPS固定文件host/Rust写授权路径；MR provider实现 |
| Bash/PTC/jobs | 双方分别承担执行入口；按路径验收 | 不与固定文件桥混为一个成功证明 |
| 既有根拓扑、Skills、read-dedup | 当前证据下无需重写 | 增加组合回归，保留作用域与原有消息可见性 |

适配代码不得因为OPS存在就污染barrel的可选依赖集合。OPS缺席时不加载OPS运行时代码；正式桥只经公开导出/宿主服务注册，接口变动经结构探测与精确版本证据管理。OPS 0.4.4与0.5候选的私有路径迁移不能成为本仓深导入理由。

### D6. 评审与验收门槛

本节及 V 表保留 2026-11-01 的原始草案与当时状态，不是当前验收状态。2026-11-05 的限定范围、排除项和实际结果分别以文首最终范围及总账 P6 为准；未执行或无限期延后的旧条件不视为通过。

**接受本 ADR 前需明确的决策**：

1. 是否同意先交付安全保护、将合法写入可用性作为独立状态，并接受保护无法构造时明确拒绝受影响的OPS调用。
2. 是否能用现有可信dispatch完成D1，如何绑定工具来源、避免双重confinement和遗漏PTC异步边界；若不能，选择公开上游接缝或明确拒绝，不能用猜测完成实现。
3. D3公开桥的所有者、注册唯一性、未知/失联处理与OPS独立限制的边界；确认不再拿credential deny_roots表达write-deny。
4. D2按Phase A live与Phase B持久化分别评审；Phase B最终结果钩子、先于普通result的提交顺序、Schema、失败诊断和恢复语义。
5. 保护行、Registry和OPS热卸载的顺序，以及哪些旧版本/平台只能安全拒绝、不能宣称完整兼容。
6. 确认首期WW/RO维持现状并披露，包括RO读不新增失权拒绝；后续是否接受D1.1d应用层信任路线另决，内核路线需公开temp/cache计划。不得把过渡行为留到实现时决定。

本次修订仅将**D1 Full-access全部Worker与D2 Phase A live**列为可开展最小原型的范围；PTC嵌套、Auto Review、WW/RO、Windows、Phase B及D3没有因此获得兼容声明。首期WW/RO过渡选择维持现状并披露，评审需明确确认，不能留到实现时再选。legacy竞争失权时FA下全部受适配OPS执行调用（含读）早拒，是需要接受并披露的可用性代价。

**实施后必须提交的证据**：

- 三态×三模式×主根/附属根/普通外部的真实写入矩阵；显式RO拒绝、固定RW在RO可写，不能只看dry-run或返回文案。所有用例记录文件前后哈希、创建/删除与partial effect。
- 各实际发布的write_file/edit_file/replace/copy/move/remove、PTC文件SDK/batch；源与目标、混合允许/拒绝目标、逐文件失败事实及非事务承诺。
- 原生fs、原生shell与OPS路径在同一fixture对照；Windows实际ops_bash command/script_path；Linux/macOS按实际发布范围运行，不能虚构本机内置Bash。
- toolAccess已知工具、无dispatch的未知身份、嵌套cap；authority unavailable、Registry卸载、锁竞争、owner失联与接管；新调用/在飞调用分开。
- 真实runner下的临时grant/deny优先、重定向、祖先改名、硬链接与TOCTOU；当前外层sandbox_apply失败不能算通过，也不为过测放宽真实用户环境。
- Native inspect/read_files及PTC读取的真实模型请求；根级+每级嵌套指令、逐项失败、相对cwd变化、恢复重放、显式撤销；Auto Review精确宿主的目标/来源完整性。
- 两个加载顺序、动态发现下一请求生效、OPS卸载/重装、保护行/Registry卸载、异步尾部spawn、缓存profile复用、读操作不被不必要地拒绝。
- 零根/无OPS/无optional peer、原生工具恢复、Skills内容/撤销、dedup与compaction/projection、caller this/属性描述符/取消信号。
- 在修改实现的版本/OS车道运行适用单测、compat:check、docs:check、kernel:probe、smokes、pack:check与smoke:packed。OPS升级后的兼容复核须重跑cache-profile结构探针；函数边界/语义变化先复核，不能跳过断言继续报通过。版本提升仍由维护者决定，不因适配测试通过自动扩大allowlist。

最低决定性原型用例（V1–V9均为后续实施义务，本轮没有适配器实现；函数接缝探针另行标注）：

| 用例 | 必须观察的通过条件 | 当前状态 |
| --- | --- | --- |
| V1：FA+显式RO，ops_write_file实写 | 真正受限argv/runner、诚实失败、目标哈希不变 | NOT_TESTED：仅有未适配基线越权证据 |
| V2：FA+cap；Registry卸载后的新OPS调用（含读/page） | cap受限且无写；失权在OPS正文前拒绝，**无Worker/preparation/cache准备启动** | NOT_TESTED：现有dry-run只证明缺口 |
| V3：后台Bash、purge和batch调度对照 | 后台入口在正文前拒绝或独立准入；purge记录残留/告警并验证maintenance边界；batch的run在本次dispatch内被await且不重复启动 | NOT_TESTED端到端；当前batch源码已核，不再假设其返回后再次spawn |
| V4：真实loop读取/partial与resume | Phase A只完成项的每级指令注入；Phase B先过ignorable API门槛，再测真实jsonl重开/卸载/恢复及提交中断 | Phase A适配NOT_TESTED；旧append方案已撤回，早期两版Phase B NOT_APPLICABLE |
| V5：WW+inherit/RW、RO+固定RW、batch附属operationRoot实写 | host与Rust均放行合法对象，同时不扩大主根/外部/只读根 | BLOCKED-BY-UPSTREAM；未实施D3 |
| V6：重定向、祖先改名、hardlink/TOCTOU、deny覆盖temp | 无不允许副作用；未知runner不裸启动；普通tmp兄弟根进入受限Worker，覆盖temp或cache族根/后代在准备前拒绝 | NOT_TESTED组合原型 |
| V7：Windows ops_bash的command/script_path | 如实观察是否受限并测副作用，不以spy算内核通过 | NOT_TESTED：当前无Windows |
| V8：Linux shared Registry + WW bwrap/tmpfs + batch/result | 先复现cache后置bind的旧版误拒；新桥使最终argv与本次证明匹配且只启动一次。page/release、PTC put分别按真实入口测；无tmpfs/无storage为对照 | 函数级匹配冲突已复现；Linux组合NOT_TESTED |
| V9：私有temp/cache/audit及deny-on-temp重叠 | 与V6共享固定的“deny根覆盖tmpdir祖先”夹具；已授权目录可用，deny下不能靠后置bind恢复写入；RO不凭空获得cache写权限。记录mkdir、业务文件与audit/cache副作用及失败语义 | NOT_TESTED原型/内核；含host maintenance独立边界 |


本文当前没有这些实现后验收结果；审计已有的PASS只保持其原证据范围。

A1–A13审计追加的最小实验X1–X7由[审计§14](../reviews/dsh-ops-compatibility-audit.md#14-独立架构审计a1a13复核)统一记录，不与V表重复维护。X1读取校验、X2内层证明已有函数级证据；完整jsonl/PTC、X3的page附带写、X4 Linux可见性、X5钩子重载、X6清理和X7适配实写仍待相应环境/原型。V1必须覆盖实际受限argv、原文件哈希和诚实失败，不能用探针代替。

## 来源与验证

迁移自 ADR-0029 原文（2026-10-31 创建，2026-11-01 独立审计，2026-11-05 限定范围接受）。证据、验收状态与平台结果以[进度总账](../plans/active/2026-09-12-multi-root-workspace.md)和[兼容性审计](../reviews/dsh-ops-compatibility-audit.md)为准。

## 限制

本文件为历史参考，不构成新的授权或验收结论；决策与范围以 ADR-0029 为准。
