---
schema: 1
id: ref-adr-0029-details
type: reference
status: historical
lang: zh
date: 2026-10-31
---

# ADR-0029 实现细节：写入安全兜底与执行域

## 范围与适用版本

本文件是 [ADR-0029](../decisions/ADR-0029-ops-file-authorization-and-activity-adapter.md) 的从属参考，收录 D1“写入安全兜底”的完整论证、触发条件与分模式覆盖表、私有写区域盘点、WW/RO 待决路线与逐进程位点归属清单。适用版本、平台与授权边界与 ADR-0029 相同；本文件不独立表达决策。

## 技术参考

### D1. 先交付“写入安全兜底”，再承诺“完整文件兼容”

拟将交付能力拆为两个独立状态，避免用“已经安全拒绝”冒充“合法操作全部可用”：

| 能力 | 当前 OPS 可走的路线 | 达标标准 |
| --- | --- | --- |
| 保护模式：封住 OPS 自行写入绕过 | MR 在已验证宿主的可信 dispatch 内建立写执行边界；无法建立时，在产生副作用前拒绝受影响调用 | 不再出现审计 F01；cap/权威不可用有真实副作用验证；可能仍存在误拒 |
| 完整文件兼容：保护且不误拒 | OPS 接入 D3 的逐操作授权桥；MR 与 OPS 共用同一有效边界 | 三态×三模式、primary/additional/outside、源/目标及故障降级全部满足合同 |

“保护模式”和“完整文件兼容”是本文的拟议验收分类，不是已经存在的设置名或 UI。

#### D1.1 兜底放在执行域，不只放在工具参数解析

优先复用 process-fence、Registry admission 与 sandbox provider 的现有能力，增加面向 OPS 固定文件执行的适配策略：

```text
可信工具分发（确定 Session、exec.name、调用所有者与生命周期）
  → 本次 owner admission / 保守降级
  → scope.resolve 得到本次写授权与拒绝边界
  → 在异步工具入口完成 runner/profile 准备
  → 有效期受控的执行上下文
  → OPS 的 ctx.subprocess.spawn
      → 对裸 Worker 应用本次边界后启动
      → 对已 confined 的调用核对本次 profile，避免盲目重复包裹
  → callback 结束使启动上下文失效
```

该段是目标调用链，**当前 process-fence 的 aroundTool 只提供 admission，没有自动为 OPS 建立 PreparedDeny**。实现需新增这一步，不能把现有包装存在当作已完成。

- Full-access：健康权威下有 deny/cap 时，**全部 OPS Worker 启动（包括读、page、spill）**都使用本次 restrictedExecution，保留 ambient-minus-deny 语义。不能按业务 mutation 分类豁免进程。authority unavailable 时，首期对这些可能写盘的 OPS 调用在正文前拒绝；若以后保留可证明无副作用的入口，须独立证明其准备和执行都不写盘，或在有效 admission 内建立 clamp，不能裸启动。
- workspace-write/read-only：**首期过渡选择“维持现状并披露”**，新增OPS保护策略和存活guard只针对Full-access，不给WW/RO固定文件新增profile或失权早拒。RO读调用保持read_only=true，不因本ADR新增的失权规则被拒；既有OPS预检和MR confined/profile检查仍可拒绝其他路径。WW/RO完整保护按D1.1d另决；此选择保留temp重叠、失权与F07等已披露缺口，不代表接受OPS写根信任路线或确认安全兼容。
- spawn 的同步返回形状不变；异步准备前移到可信 dispatch，不能将 ctx.subprocess.spawn 改为 Promise API。
- 不按 Worker 文件名或 argv 字符串猜权限，也不在 spawn 时临时从“最近一次 Session”补身份。
- 进程有 partial enforcement 时，按**本项文件写边界**的真实覆盖能力验收；不能仅凭字符串 full/partial 宣称正确。
- 同一进程派生的子进程继承其内核限制；新的 host RPC Worker 必须有自己的有效入口，不假定自动继承。

适配范围必须列明已验证的 OPS Native 文件能力、PTC 文件 dispatch 和独立 batch/result 路径。当前宿主可利用 tools/execute；宿主或工具没有可验证执行生命周期时，不通过猜测继续启动。

#### D1.1a 触发条件与分模式覆盖表

**先分模式再判断**：首期新增早拒/profile/存活guard仅作用于Full-access；WW/RO走第一行过渡规则。Full-access再按本次admission的authority和实际deny/allow判断。`FilesystemScope.authority`只有`available | unavailable`；`redirected`是RootStatus。下表不改变既有MR检查，也不以新适配覆盖已有拒绝。

| 条件 | OPS 执行及准备的处理（不限业务 mutation） | 边界 |
| --- | --- | --- |
| workspace-write/read-only（首期） | 维持原OPS与MR调用链，不执行下列新增FA早拒或profile策略 | RO读不因authority unavailable新增拒绝；WW/RO不计入首期写保护声明，完整路线由D1.1d另决 |
| 没有可信 Agent/Session、绕过已验证 dispatch、调用已过期 | 有可控制入口时提前拒绝；没有入口时必须列为未覆盖，不能声称已保护 | 不根据最近一次Session或argv补权威 |
| Full-access + authority !== available（包括Registry卸载后） | **进入OPS执行调用的invoke/prepare/resultStorage之前明确拒绝；不调用next，不启动Worker** | legacy竞争失败的第二Host失去全部纳入适配的OPS执行调用（含读/page及主根写），不限mutation；纯工具发现/发布不是Worker执行。WW/RO不适用此新增早拒 |
| 根状态redirected/missing，目标写入需要该根的旧grant | 不授予该写入；目标不清楚的动态操作不能拿旧grant先执行 | 保留recorded边界与既有deny，不把所有其他健康根一并当作失权 |
| available + Full-access + deniedRoots非空（包括cap生成的deny） | 建立本次restrictedExecution后执行；失败则早拒 | **writableRoots=[]也可能有大量deny，绝不据此放行** |
| available + Full-access + 无deny、无其他限制 | 按既有ambient语义执行 | 仅此情形可免除本项profile；不是按“是否有可写根”判断 |
| 原已confined的Bash/batch/result | 保留既有admission/profile归属检查；不盲目二次包裹 | WW/RO继续现状，包括F07拒绝；这不是首期新加的全模式guard |

以下 mutation 分类只描述业务动作、辅助早拒和结果识别，**不决定是否建立执行边界**。PTC `result page`对j-/r- store的非RO访问也会创建`.dsh-ops`/lock；Native result只接受ref://，不走此store分支。shared且满足A4链时该PTC调用先被内层证明拒绝；legacy无admission frame校验，不能借A4认定其受保护。非RO固定读工具还可写result cache；RO读保持read_only=true且不创建/写入cache。集合按实际能力及action枚举，不以任意模型自报名称决定权限：

- FILE_MUTATIONS：`replace / write_file / edit_file / copy / move / remove`，通过目录映射为实际ops_*；`dryRun:true`仍须经过这组授权预检，不是绕过授权的通行参数。
- `ops_batch` 的 `plan / run / resume`：plan虽不发布业务文件，仍可能写audit store，三者均纳入写准备/执行边界；未知action先按Schema拒绝。
- `ops_result`：Native仅发布 `page / release`；PTC发布 `put / page / release`。put/release纳入mutation，page的**业务动作**是读，不能因为整个result能力的mutates元数据为true就一刀切拒读。page仍须满足适用的process profile与准备/maintenance边界，不获得裸Worker或cache写入豁免。purge仅是可信清理入口，不向模型新增action。
- OPS shell执行均纳入可能写入的进程域，不解析command/script_path来声称“这条命令肯定不会写”。run_code外层与其OPS子调用按各自入口校验，不把SDK加载/发现工具等纯发布动作算作文件mutation。

动作参数只选择已验证能力的操作语义，不提供Session、根授权或tool cap；以上集合不是一张额外的根授权表。

按**执行桥**再区分：

| 执行桥 | workspace-write / read-only | Full-access |
| --- | --- | --- |
| execution/files：Native与PTC固定文件 | OPS当前不调用confine；首期维持现状，D1.1d两路线留待后续决定 | OPS裸Worker；有局部deny时全部读写Worker均由适配器补ambient-minus-deny，host准备另行检查 |
| shells/session-execution：OPS Bash | OPS已有confine调用，MR在provider侧扩展；避免重复confinement | OPS跳过confine；另行接入执行域后验证；当前Windows实测仍缺 |
| execution/jobs：batch/result | OPS已有confine，但存在host误拒及F07；当前monitored batch等待work，不能假设已脱离dispatch | OPS跳过confine；每次Worker启动均需有效上下文，包括page的store写入 |

这纠正了“WW/RO下OPS都已经confine”的概括：该说法只适用于Bash/jobs桥，不适用于本ADR优先修复的固定文件桥。

#### D1.1b N1：profile生成后的cache挂载不能绕过证明

OPS execution/jobs.ts 在confine后调用exposePosixCache；kernel/result-storage.ts:52–57仅在basename(argv[0])=bwrap、separator前有 `--tmpfs`/`--tmpfs=`、storage有效且不是Windows cache时，在 `--` 前追加 `--bind cache cache`。MR rememberOperationProfile记忆原argv；operationPermitsProfile按**原argv逐元素前缀**核验。插入挂载选项使原prefix不同，shared Registry的spawn归属检查因此可能拒绝本来合法的batch/result启动。

已由原函数与MR证明函数的无进程结构探针确认“改写前true、改写后false”，但真实Linux组合尚未运行，端到端误拒保持CODE_RISK。已核对上游0.2.0-rc.2：**选中bwrap的每次WW profile都带tmpfs**，因此共享模式下所有取得有效storage并到达该启动分支的WW batch/result均受影响，包括page；不是偶发mount组合。普通RO bwrap没有tmpfs、无storage或其他runner不触发该改写。POSIX cache选址不依赖confine结果，可先声明/审批再生成profile，没有循环依赖；Windows位置来自confine，但不走该bind分支。

**拟选合同**：最终挂载与profile必须在同一次有效admission内确定，OPS在confine之前向可信公开桥声明当前Session私有cache需求，由MR/宿主provider按D1.1c审批、生成**最终argv并记忆证明**；下游不得再改写其执行约束。当前OPS还没有该公开cache需求接缝，必要的上游改动与D3桥协同评审。旧版发生后置变更时保留安全拒绝，标为未完整兼容，不能无条件重新登记变更后的argv或忽略extra flags。

不采用“跳过新增--bind再比较”或笼统的结构等价匹配：追加的可写bind可能在更早的ro-bind覆盖范围下重新授予写权限；**当前严格拒绝正阻止这条未批准执行链**，不能将可能的deny覆盖风险写成已成功越权。若以后另提语义化比较，需独立评审每种flag、顺序、mount遮蔽和deny/temp重叠，并用真实内核证明只收窄；本ADR不据此放宽现有匹配。

#### D1.1c N2：显式盘点私有写区域，枚举不等于授予

为固定文件Worker加profile属于新行为，WW/RO可行性按D1.1d处理。涉及私有区域时必须盘点当前Session的 `dsh-ops-session-*` temp、对应 `dsh-ops-results-*` cache，以及batch operationRoot下audit store，记录canonical路径、归属/生命周期和tmpfs遮蔽。OPS当前没有公开全部精确路径，MR不能推算私有nonce；内核路线需要公开计划，或在无法证明时早拒，不仅依赖上游tmpdir grant。

这些需求仍与同一次MR授权、OPS每Session隔离和mode限制取交集：**显式deny（包括temp祖先deny）优先；RO不因缓存需求自动获得额外temp写权限**。cache与audit store不得获得特殊豁免；不可写/不可见且无法在已授权区域解决时，在启动前明确拒绝受影响操作或声明该功能不可用，不能退回裸进程、临时改mode或追加可写bind覆盖deny。

已经批准的有限私有目录在最终profile中按需授予，并在生成证明前解决可见性；不得为一个cache暴露整个共享temp、其他Session目录或DSH_HOME。host进程内mkdir、独立purge Worker等准备和维护仍受D1.4的独立覆盖义务约束，不能声称Worker profile自动保护了它们。

Full-access的kernel prefix保护不到**host内的resultStorage准备**。首期POSIX缓存准备按以下规则在invoke前检查，不以“tmpdir下面有登记根”作为拒绝条件：

1. 取`T = realpath(tmpdir())`；已核OPS仅在T直接创建`dsh-ops-results-<64位小写hex>`叶目录，key来自私有nonce，MR不推算key。候选cache族是T下这些目录及其后代，不是整个T。
2. 对本次deny的记录路径与可取得的规范路径分别做**路径分段**比较，统一tmpdir已知别名但保留记录边界：若deny包含T（祖先或相等），或deny位于T下且第一段匹配`^dsh-ops-results-[0-9a-f]{64}$`，判为可能重叠并提前拒绝。后一条件包含cache根本身及其子目录；不能只看deny的basename。未知key会使cache族内其他Session目录也保守命中，这是有界误拒，不是授权。
3. T下普通兄弟目录（例如`T/project`、`T/audit/additional`）不命中此cache准备检查，仍由Worker的实际deny profile保护；它们必须可进入受限Worker以完成V1/V2。记录路径即便失效也不得丢弃；T无法规范化、版本改变cache选址或相关身份无法确定时，拒绝受影响的准备调用，而非假设无冲突。
4. OPS的叶目录lstat拒绝符号链接、非目录、group/other权限及错误属主；创建使用0700。该检查约束cache形状，不证明并发祖先替换安全。按D3路径身份及V6继续验收；不能用它忽略记录deny。
5. 其他host写点分别按其实际目标判断。ensureSessionTemp当前只在WW mutation分支触发，首期维持现状；未来接管它时，用精确session-temp路径检查，不套cache族公式。Windows cache/ACL准备、purge及业务audit不在此POSIX公式的豁免范围，走各自待决入口。

V1/V2的普通tmp夹具应观察到受限argv；deny覆盖T、cache族根/后代的夹具应观察到正文前拒绝且无mkdir/Worker。两种测试分别验收，不能以早拒代替内核执行用例。

#### D1.1d WW/RO固定文件：两条待决路线

撤回统一补内核profile的MR单侧实现承诺。可评审的较小路线是**显式信任已核版本OPS的host预检和Rust write_roots/read_only执行**：WW业务写被主根与私有temp夹住，登记规则排除主根与附属根重叠；RO平拒业务mutation。MR仍需在正文前验证权威、准备/缓存/业务写域与deny的关系，按词法和canonical边界早拒。该路线不会修复可写附属根误拒。

“只有temp重叠和失权两个例外”不是已完成的覆盖证明：result cache不由文件write_roots统一授权，host准备也不经过Rust；根重新canonicalize、no-follow及实际每个副作用点仍需验证。该信任选择须由维护者明确接受并有实写测试，不能据此宣布整个WW/RO桥安全。另一条路线由OPS先公开temp/cache需求，MR生成可见且受限的最终profile，Linux/Windows分别验证。两条路线均未实施；未来选择保护路线后，无法证明时才按该路线提前拒绝。**首期明确选择维持WW/RO现状并披露，不执行此未来早拒规则**，不承诺该车道完整兼容。

#### D1.2 无法可靠执行时，拒绝先于副作用

不能构造对应方言、无法判断是否重复 confinement、无法保持调用身份、发现 profile 已失效或生命周期无法隔离时，对需要保护的 OPS 调用（含读Worker）在进入正文前返回明确拒绝/不可用。原生替代工具是否可用须依当前降级路径判断。prepare失败归入明确的不可用/拒绝结果，不作为未处理dispatch异常；不得先运行再把成功输出改成拒绝。

早拒必须位于OPS invokeTrusted、prepareWorkspace、resultStorage和其他工具正文hook副作用之前；hook优先级及两个加载顺序需证明。这里的“零副作用”仅指本次受阻OPS调用及其准备，不包括早已发生的宿主日志。启动后runner失败/中断由OPS保留EXECUTOR_UNAVAILABLE或RESULT_UNKNOWN及真实effectState，不伪造“没有发生写入”。FA保护行或Registry卸载后的受影响新调用早拒；进行中调用依ADR-0024完成或诚实报告未知，不改写历史结果。

这是保护模式的保守退路，允许误拒，**不作为完整兼容通过**。不要静默卸载 OPS、关闭整个 profile 或全局禁用原生读写能力。若连安全的拒绝入口也不可用，该组合不能被标为受支持。

#### D1.3 身份、激活和卸载

- 新增扩大/消费根授权的适配行必须受 multiRootCompat 与 multiRootProviders 门禁约束；保留 fs/sandbox 两个 provider 不硬注入兼容门禁的例外。
- **保护行不能硬依赖 multiRootRegistry 的存在而在 Registry 卸载时一起消失**。Registry 暂缺或 teardown 后仍应保护后续 OPS 调用；按 scope 的 unavailable 事实降级，不能依赖“服务没了，所以不运行保护”。
- 对 OPS 版本/形状的分支集中在 src/compat；只测试和声明两插件支持交集，不扩大本包 DSH allowlist。未接入的 OPS 版本不能默认为安全。
- 工具名可用于保守收窄路由，但不能成为授予写权限或豁免限制的可信证明。正式桥接的注册所有者/opaque definition 身份必须可验证；当前 OPS 内部 provider bookkeeping 未公开导出，不能深导入复用。
- 优先使用已有 Cordis 生命周期与公开工具 hook，保留 caller this、属性描述符、取消和恢复行为；不改写 shared tools registry。
- 兜底生效/失效与 OPS 动态发布、重装、MR 保护行卸载必须有顺序合同。无法安全卸载时，应明确阻止相应受影响操作或将组合标为退出支持，不能让保护消失后 OPS 悄悄恢复裸写。

**待评审关键点**：现有 hook 是否足以在 OPS 全部动态/Native/PTC 路径建立不重包、不泄漏的执行域；需要何种可靠的注册来源识别。必须做隔离原型并满足 D6；本 ADR 不预先把可行性认定为完成。

**保护存活合同（R3，拟新增能力）**：将只拒绝、不授予权限的guard归scope生命周期所有，process-fence只负责发布自己的执行保护就绪状态，不再把MR单侧卸载保护寄托于OPS停用入口。

1. scope经公开`tools.guard()`注册全局同步guard。已核0.2.0-rc.2该API在pre-execute waterfall后、dispatch前执行，返回字符串即单调拒绝；首期两个宿主均须验证这一语义。guard不依赖Registry或process-fence服务存活。通过scope的可选子注入绑定tools、policy及既有compat/provider门禁，不给scope或fs/sandbox新增硬兼容依赖；不支持/品牌冲突时不启用本适配，保持不变量7的未安装语义。
2. 使用可信exec.name匹配受适配的OPS执行能力，包括Native与PTC发布名；这是保守拒绝集合，不是授予权限的身份凭证，纯发现/发布入口不纳入。同名第三方只能被收窄。guard以可信Agent/Session解析policy，并通过`previewForTool(policy, exec.name)`查看父cap收窄后的限制；不能在准入前用缺frame的resolve()把正常shared调用都判失权。preview只用于拒绝，实际执行仍需新admission。
3. 在Full-access且preview显示deny非空或authority unavailable时，保护未ready即返回拒绝；失权还须按D1.1a早拒。mode/调用身份无法验证的受适配执行不予猜测放行。WW/RO按D1.1a过渡，健康FA无deny不因marker缺席拒绝。
4. marker为**绑定当前scope实例的私有owner token/代次**，仅可信process-fence生命周期设置。初始not-ready，所有wrapper与dispatch策略装好才ready；effect清理先撤销自己的token、使新调用被guard拒绝，再drain已进入的调用并恢复wrapper。旧实例清理不能清掉新实例token，旧ready不能传给重建的scope。marker只证明保护组件存在，不代替admission/profile/cap。
5. guard通过与实际dispatch之间有异步窗口：scope的现有aroundTool入口也复查ready，执行策略在prepare之后、next之前复查所持代次。已进入保护域的操作保留wrapper直到drain；尚未进入的排队调用在撤销后拒绝。测试须用屏障覆盖这些窗口，不以一个布尔值检查证明无竞态。
6. 单独卸载process-fence时scope guard继续存在；单独重载scope时新实例从not-ready开始，依赖者重新就绪，旧上下文drain，不继承旧marker。整个scope卸载使MR消费者随之退出，此后按插件未安装语义处理，不承诺OPS仍受MR保护；不能把这种整包卸载当成只卸载process-fence的通过证据。

**cap执行域合同（R4，拟新增scope方法）**：提供`withToolCap<T>(name, fn): T`，同步返回值与Promise均保持原形状。内部只复用现有capForTool逻辑：`effective = capsInvalid || parentALS.capped === true || configuredCap(name) === read-only`，再以`toolCapStore.run({ capped: effective }, fn)`执行。顶层不能拿capped()的“未知dispatch”回退代替此公式，否则配置任一工具就会误封顶全部工具。

scope原aroundTool改为调用该方法；process-fence用同一方法包住**admission取得、prepare/remember、store安装、next与调用期spawn**，而不是只算一次布尔值。两层对同一exec.name的重复进入幂等，监听器内外顺序不影响结果；内层工具通过父值OR只收窄，离开恢复父上下文，异常/取消同样恢复。rememberProfile与permitsProfile仍读同一ALS，不修改证明算法或在spawn重新取Registry epoch。内层PreparedDeny覆盖外层store且在内层admission重新记忆。scope重载按上述代次/drain规则验证，不能让在飞调用一半读旧cap、一半读新scope。

以上是拟议实现合同，当前源码只有capForTool和独立aroundTool，没有withToolCap或保护存活marker。不能把接口草图写成已存在能力。

#### D1.4 覆盖证明：逐个进程位点归属，不靠一次ALS演示概括

接受实施方案前必须有完整spawn清单，包含经ctx.subprocess与直接node:child_process的入口；每个位点必须证明属于活跃执行域、属于经评审的非Agent操作域，或能够在进入前拒绝。**没有可控制的ALS外入口时，“默认拒绝”是待实现能力，不是当前spawn包装已经做到了。**

当前源码静态清单如下（前七行路径相对OPS src，末行显式使用bin/scripts；具体commit与摘录见审计）。这不是全部安装形态/可选payload的动态覆盖证明：

| 位点/调用者 | 已核对的归属 | 实施证据义务 |
| --- | --- | --- |
| execution/transport.ts:14，execution/files调用 | Native/PTC固定文件在dispatch中await exchange | 逐个能力的活跃admission、实际prefix、失权早拒 |
| 同一transport位点，execution/jobs调用 | batch/result走独立桥；monitored.ts:28–48中jobs.start同步调用run并await work | 当前batch不按“返回后再spawn”处理；验证plan/run/resume及失败回退不重复启动，未来改变调度须重审 |
| shells/execution.ts:86 | OPS Bash执行；结果等待与后台/提升路径需分开核实 | command/script_path及job提升后的launch归属 |
| kernel/result-storage.ts:104 | purge由result-lifecycle.ts:66–97触发；dispatch外无frame时，shared WW的confined spawn被当前证明闸门拒绝，FA可能裸启动 | 记录cache残留/告警为现存CODE_RISK；需独立maintenance入口，不能豁免所有调度外Worker |
| workspace-preparation.ts:120 | Windows WW prepare直接node:child_process.spawn；可由tools/execute hook或jobs/shell准备触发，不经过MR subprocess包装 | 检查ACL与backup副作用；必须在其之前早拒或证明属于独立受控准备，Windows未验证前保留缺口 |
| settings/runtime-host.ts:18 | operator runtime action经host gateway；非普通文件工具 | 证明真实operator admission及模型不可调用；若可由Agent触发须重新纳入 |
| profile-install.ts:143–144、cli/provision-shells.ts:108/147/188、rust.ts:54/139、shells/pwsh-upgrade.ts:65/78、review/process.ts:9 | 安装/provision/build/upgrade/CLI review等直接child_process位点 | 逐个以调用图证明不属于所声称的Agent文件保护域，不能仅凭目录名排除 |
| bin/dsh-ops.mjs:153、bin/check-release.mjs:39、bin/build-bash-ipc.mjs:20/31；scripts/build.mjs:50、scripts/lib/build/util.js:136/261、scripts/verify-gate.mjs:109 | 发布/CLI staging、构建与gate启动位点；非普通文件dispatch | 若operator runtime action可达这些入口，沿调用链验证operator边界；测试、bench及可选Bash payload的进一步动态归属尚未完成 |

当前Rust固定Worker源码检索未发现Command::new/子进程spawn；这不是未来版本承诺。动态spawn清单须覆盖封装、公开入口与后续新增位点，并记录Session/call/parent、admission活跃性、policy、argv是否已confined及真实副作用。

业务Worker在dispatch外新启动且不能取得新准入时，必须从可控制的launch入口拒绝；发现没有拦截入口则收窄D1支持声明并交OPS提供公开接缝，不能继续声称“OPS写入全部保护”。持久job恢复不计为旧在飞操作。固定工具内核守护也不覆盖宿主进程直接fs写或直接child_process准备。

## 来源与验证

迁移自 ADR-0029 原文（2026-10-31 创建，2026-11-01 独立审计，2026-11-05 限定范围接受）。证据、验收状态与平台结果以[进度总账](../plans/active/2026-09-12-multi-root-workspace.md)和[兼容性审计](../reviews/dsh-ops-compatibility-audit.md)为准。

## 限制

本文件为历史参考，不构成新的授权或验收结论；决策与范围以 ADR-0029 为准。
