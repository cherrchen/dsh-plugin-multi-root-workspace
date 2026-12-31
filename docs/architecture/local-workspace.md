---
schema: 1
id: arch-local-workspace
type: architecture
status: current
lang: zh
date: 2026-12-31
---

# 架构：本地多根工作区

## 职责与边界

本插件在历史加宽组合（非默认，见下节）中承担四项职责：

1. 把上游的单根 `fs` 与 `sandbox` provider 替换为多根实现，使文件工具、bash、PTY、PTC 等消费者共享同一份可写集合。
2. 维护附加根注册表，并把“当前哪些目录属于 Workspace”发布为唯一授权源 `ctx.multiRootScope`。
3. 把附加根拓扑、指令、Skills 与 LSP 路由接入模型和消费者。
4. 在拒绝启动、外来 provider、失权 Registry 与平台能力不足时安全退化，绝不扩大授权。

边界：插件不修改上游包，不新增工作区读写工具，不虚拟 cwd，不改变 `SandboxMode` 与 approval 语义。历史组合中上游的 `sandbox-policy`、`tool-fs`、`tool-bash`、`terminal-bash` 等消费者保持不变，只改为从插件 provider 取能力。

## 组件与依赖

发布的 `cordis.patch.yml` 是**冷 Native 默认**：它只插入三行——`multi-root-compat`、`multi-root-client`（裸包名锚点）、`multi-root-auto-review`（`disabled: true`、`required: true`）——不禁用任何上游行，因此普通安装保留宿主 `fs`/`sandbox` provider，不装载 Registry、scope、process-fence 或远端工具，也不会自动迁移旧 JSON。下表描述的是**历史加宽组合**（非默认）：`tests/support/legacy-composition.patch.yml` 是该组合的非发布测试夹具，仅供隔离回归使用。其中 `multi-root-registry` 行的多进程 JSON authority 已从生产退役：发布的 `src/registry.ts` 是仅接受受管（installed-authority）启动的瘦身服务；历史实现完整保留在测试夹具 `tests/support/historical-registry.ts`，由 `scripts/lib/historical-fixture.mjs` 的独立构建替换注入到隔离 scratch profile，绝不改动已安装文件。受管运行进程仍保留 LC1-4 下的既有控制。历史组合先禁用上游 `fs-sandbox` 与 `sandbox`，再插入以下行：

| 行 | 源码 | 职责 |
| --- | --- | --- |
| `multi-root-compat` | `src/compat.ts`、`src/compat/dsh-version.ts` | 精确版本 allowlist、混装判定与启动门禁 |
| `multi-root-fs` | `src/fs.ts` | 进程内多根 fs fence，子类化上游 `LocalFileSystem` |
| `multi-root-sandbox` | `src/sandbox.ts`、`src/dialects.ts` | 内核方言多根 grant，子类化上游 `LocalSandboxProvider` |
| `multi-root-providers` | `src/providers.ts` | provider 品牌与冲突门禁 |
| `multi-root-process-fence` | `src/process-fence.ts`、`src/compat/process-entrypoints.ts` | Full-access 下包装 shell / PTC / PTY 公开入口；按同一 scope 施加只读限制，区分 agent PTY（`DSH_PTY_SESSION_ID`）与用户终端 |
| `multi-root-scope` | `src/scope.ts` | 唯一授权源、三态访问、工具上限、拓扑快照 |
| `multi-root-registry` | `src/registry.ts`、`src/registry-lease.ts`、`src/authority/` | 持久化、校验、authority lease、IPC 与准入 |
| `multi-root-instructions` | `src/instructions.ts`、`src/compat/agent-instructions.ts` | 附加根顶层与子目录指令注入 |
| `multi-root-lsp` | `src/lsp.ts` | 附加根独立 LSP workspace |
| `multi-root-workspace-files` | `src/workspace-files.ts`、`src/files-search.ts` | Files 页签附加根浏览、搜索与边界 |
| `multi-root-worktrees` | `src/worktrees.ts`、`src/worktrees/` | 可选 Worktree 建议与显式清理 |
| `multi-root-ops-compatibility` | `src/ops-compatibility.ts` | 可选 OPS 保守适配 |
| `multi-root-command` | `src/command.ts`、`src/contract.ts` | `/workspace-folders` 命令与面板 RPC |
| `multi-root-client` | `src/client/` | 侧栏动作、对话框、Files 根切换器与 8 语词典 |

依赖方向：registry → scope → providers/consumers；compat 是安全相关行的注入前置；providers 品牌门禁是拓宽授权行的注入前置。`multi-root-process-fence` 是 Full-access 的独立执行围栏：上游 `ctx.sandbox.confine` 在 Full-access 下可能被绕过，shell/PTC/PTY 的公开入口必须由它按当前 scope 包装；用户面板终端不带 `DSH_PTY_SESSION_ID`，按用户行为直通。registry 不直接授予权限，只把状态发布为 scope 快照；所有执行消费者只读 scope。

## 数据流与生命周期

本节描述**历史加宽组合**的多进程 JSON authority 生命周期；它已从生产退役，仅由上述测试夹具复现。发布的瘦身 `multi-root-registry` 服务只在已暂存 installed-authority 的受管启动中消费并激活该 authority，随后通过 `getProductionRuntime` 装配生产运行时；普通冷 Native 组合不装载此行，也无存储、lease、IPC 或 scope 写路径。未获 owned startup 时服务只校验配置并稳定报告 `storage-failed`/`config-invalid`，拒绝一切 mutation（保留结构化结果），不触碰域、lease 或远端平面；`storage-unavailable` 拒绝文案指引使用受信安装状态与恢复控制并保留旧数据，绝不指示删除或修复旧 JSON。

**登记。** 命令或面板到达 registry；registry 在按主根串行的队列内读取存储、重分类、校验候选、写入新记录，然后重新发布 scope。候选 canonical 路径必须等于授予目标；主根身份按原始拼写键控。

**解析。** scope 接收 registry 快照与当前 Session 访问信息，计算 `writableRoots` = 读写成员 ∩ 工具上限，并把只读成员保留在成员投影中。fs fence、内核方言与 Windows ACL 只消费这份结果。

**会话。** 每个 Session 的 scope 读当前登记状态；Registry/scope 身份固定在 Session origin（`session.header.cwd`），有效工作目录（effective cwd）可以移动，但改 cwd 不改变身份或授权。Workspace 身份是（存储介质, 主根词法拼写）：同一拼写的 Session 与共用存储的 Host 共享记录，不同拼写（含符号链接与实际路径）各自维护，改名或换链不迁移记录。拓扑快照在授权变化时更新；指令行从 `agent/pre-step` 注入，不写系统提示词。

**刷新。** `refresh()` 重新 stat、解析、裁决并发布，不写存储；命令 `list` 与面板刷新共用该路径。目录消失即 `missing` 并撤销授予；恢复后一次刷新即复原。

**多 Host。** 同一存储仅一个进程持有 store-wide 内核 lease 并打开域；follower 通过内核认证 IPC 发送操作，由 owner 排序。owner 退出或崩溃后，等待者经 `refresh()` 重新争锁并产生新 epoch；旧请求不自动重放。

**拆除。** 先排空 mutation，再关闭域，最后释放 lease；scope 失权时停止新的附加授权，保留已有拒绝边界，只允许主根回退。

## 失败与安全边界

- 兼容门禁失败：安全相关行不启动；两个 provider 行保持上游退化，避免 `ctx.fs` / `ctx.sandbox` / `permissionPresets` 被拖死。
- 外来 provider：品牌门禁使拓宽行缺席、scope 为空；不警告后继续。
- 根状态异常：`missing` / `redirected` 不授予；结构性 `invalid` 不发布成员投影；成员冲突只保留明确的只读 deny 边界。
- 受保护路径：`$DSH_HOME`、Registry 介质与 lease 目录不得成为附加根；无法证明保护集合时拒绝新增。
- Full-access：显式只读根与工具上限仍拒绝；存在拒写边界或失权时追加 `protectedHome`；单次提权只解除该次调用的两个拒绝。
- 只读根不是读隔离；不承诺消除 path-based sandbox 的 TOCTOU 窗口。

## 兼容性与限制

- 支持矩阵是精确版本 allowlist；每个受支持版本的差异集中在 `src/compat/`，以结构探测适配，不比较版本字符串。
- 未登记附加根时，provider 行为与上游逐项一致；这是核心兼容承诺。
- macOS（Seatbelt）与 Linux（bwrap / Landlock）提供内核级多根；Windows 使用 root-set ACL runner，enforcement 为 partial，网络/设备路径不能成为根，已启动进程保留启动时快照。
- 可选能力（Worktree、Auto Review、OPS、SSH）各自默认关闭，且不改变本地核心的默认行为。
- 冷默认只影响全新启动：升级不得在已运行的受保护组合内热替换图；必须等待经过验证的交接或冷退出，不宣称热保护已获证明。
- 私有受管路径的 [Owner](../../packages/authority/src/owner.ts) 仅在自用连接提供 proposeWorktree、takeWorktreeAddition 与 worktreeSnapshot——后者把队列内解析出的管理视图交给同步消费者执行，执行前后复查自用连接、绑定、租约与 rev 均未变。提案、批准和提交在队列内复核原守卫及会话，事务内同步检查开关与目标。禁止复活，清理绑定成员、路径、登记时间与授权实例。守卫式新增提交时，Owner 在事务成功后从本次执行的变更中记录提交的成员、路径、登记时间、授权实例与访问级别；takeWorktreeAddition 仅在计划、回执与存活会话三方精确匹配时向原提交会话一次性发放该私有归属对象——解绑、换绑或断连后不再可领取，归属本身不授予任何授权，普通未守卫新增无从领取。Follower 无此入口。面板消费与提醒状态的接线见下文。
- startup.management 是启动时装订的不可变槽位：冻结的控制对象，writable:false、configurable:false。确认与回执查询在入口钉住 receiver 及 confirm/lookupApproved/approve/submit/receipt/binding 的方法同一性，并在每次等待后复查；换掉的控制对象或方法无法满足进行中的请求。回执读取与收尾走独立的短时效 cleanup 预算，不沿已结束的请求信号。
- [Worktree 特性](../../packages/features/src/worktrees.ts)在异步复验返回后，以及调用新增、清理或写入 sidecar 的端口前，重新检查开关、启用代次和请求预算。检查失败时不发起该次变更；这不撤销已提交的操作，也不能代替 Host 准入和 Owner 终检。
- 已装 Host 另有一个私有只读 Git Worktree 发现端口（[managed-worktrees.ts](../../packages/distribution/src/internal/managed-worktrees.ts)），仅经 startup.management 冻结控制器暴露；面板只接收提示投影，不接收证明或私有检出事实。每次调用要求已装的 `worktree`（`worktree.proof`）要求、存活的会话 OriginRef、开关仍为真且特性代次自进入以来未变（禁用或重开立即作废在途调用），并在有序派发帧内复核零授权、零授权根、无 danger-full-access、单一本 Run 戳记后读取 Git 元数据；read-only 会话模式过滤主检出（kind `A`），其余模式可一并返回，均带真实规范路径与证明；发现本身不授予任何授权或接管。
- 并行运行的 Follower 通过私有提醒端口向原 Owner 请求共享提醒。受管启动在该端口用 `mediumGuard.peer()` 只读检查安装介质和保护边界，同时复核会话登记、策略和监督代次。缺少观察或检查失效时停止提示。SSH 准入和 Owner 仍通过 `mediumGuard.current()` 检查写者锁。
- Follower 仅可发现候选并经原 Owner 处理提醒，不能取得新增或清理权限。只有原 Owner 能为已冻结候选颁发一次性 `add` 守卫（`discovery.guard(origin, candidate)`）：必须同一 OriginRef 与同一候选对象（克隆即拒），守卫随发现调用的存活上下文存续而非随发现请求预算，`recheck` 在提交边界重核 Git 证明（`same` 才可），且只在颁发调用存活时成立。候选证明不含主检出管理目录与索引身份，因此颁发调用先用 `inspectLayout`+`checkoutProof` 记录主检出身份；非空发现在交付前复查同一主检出，守卫 `recheck` 在 Git 重核前后各复查一次主检出身份与存活预算。`discovery.current(origin, candidate)` 提供不消费的布尔配对核验供面板校验，不发还证明。私有 `changeInstalledRoot` 的 worktree 路径在进入前钉住 `proposeWorktree`、`takeWorktreeAddition`、发现端口与 `bindCandidate` 身份，仅接受 `kind:'add'` 且守卫路径与请求一致；经 `sessionProposalRef` 以原 Origin 调 `proposeWorktree`，经 Owner 终检与回执核对后由 `takeWorktreeAddition` 精确归因（memberId、path、addedAt、incarnation、access，须与原路径与所选 access 完全一致），一次性回调 committed；守卫已被消费或任何身份漂移一律拒绝，不回退、不推断。
- 守卫式 B 新增的持久跟踪（[managed-worktree-tracker.ts](../../src/production/managed-worktree-tracker.ts)）挂在私有 add 守卫的可选 `track` 回调上：Owner 在提交回执的高水位之后、同一队列内、原 Origin 仍绑定时同步调用一次；失败只发固定告警、绝不回滚已提交根或重试。`changeInstalledRoot` 仅对 kind `B` 且在 `attached()` 与守卫仍存活时转发原始对象（primarySpelling、candidate、addition、rev），无客户端参数。跟踪器启动时一次性绑定到确切的 AuthorityHost（WeakMap，禁止重绑），只能经 `trackedWorktreeGuard` 包装后的守卫到达，绝不出现在 startup 控制器、面板、Host facade 或发现结果上，因此无法被以伪造的提交事实调用；未绑定时守卫包装返回 undefined，B 新增以 `authority-unavailable` 拒绝。跟踪器钉住安装介质的 `{root,id}`，对 sidecar 目录与文件做 lstat 身份复查（拒符号链接、非目录、非常规文件或 nlink!==1），写前复检介质与文件 dev/ino/mtimeNs/ctimeNs/size 一致；文档要求 version 1、primaryKey 匹配、revision 非负安全自增、成员 id 不重复，追加 `{rootId,adminId,common,path,rootAddedAt,addedAt,mapRevision,registryEpoch,registryRevision}` 并移除同 key/路径的忽略项，其余字段原样保留。`writeSidecar` 以 `wx` 独占创建临时文件、`writeFileSync(fd)` 完整写入后 fsync 重命名，只清理自己的临时文件。跟踪器的目录与文件访问收敛为共享 `update(primary, create, gate, change)`：无 create 时目录或文件缺席即返回、不 mkdir；写前重检介质、目录与文件身份及调用方原条件（gate）。映射剪枝经 `reconcileManagedWorktrees`——仅在受管 `list` 路径、绝不随 fresh worktreePrompt——钉住原 startup/host/控制器/连接/会话/提案绑定、一次性捕获的开关代次检查（`discover.captureEnabled()`，先验证 need/switch/epoch 后返回复查 serving/身份/epoch/precheck 的闭包，绝不二次捕获）与请求预算后，先经 `discover.primary` 录取主检出自身的存活证明（inactive 或禁用即无证明），再调 Owner 私有 `worktreeSnapshot` 在队列内消费管理视图——消费前 Owner 以该证明的 `recheck` 在队列回合内重核主检出身份：仅当 `view.version.gen` 恰为绑定代次且 rev 为安全整数才映射剪枝，逐条按 member.id 精确行核对 path 与 rootAddedAt 均一致者保留、缺失或不一致者丢弃、旧 registryEpoch 的保留项重绑当前 gen/rev 与新 mapRevision——同代保留项维持原回执归属不被无关提交改写，无变化即整篇不动，绝不使用客户端列表；sidecar 失败不拖垮管理读取，sidecar 事实也不回传面板。`reconcileManagedWorktrees` 另返回投影闭包：快照回合内仅对 `missing` 行做稳定 `lookup` 收集候选（path/rootAddedAt/代次一致），队列外以原 held 与预算逐条 `confirmMissing` 实查——唯确认缺失才下发 `{adminId,path,state:'directory-missing',cleanupEligible:true}` 徽章；闭包仅在 held 且最终视图与消费视图深比较一致时返回 `{badges,cleanupCount}`，供受管 list 填充 `root.worktree` 与 `worktreeCleanupCount`，不含路径授权或移除语义。同一钉住与快照消费封装为内部 `orderedWorktrees`：显式监督 B 清理（`worktreeRootsCleanup`）经 `cleanupTarget` 在同一消费回合内要求管理行仍为 `missing` 且侧车唯一映射的 path 与 rootAddedAt 一致，返回冻结 remove 守卫——其 `current` 即该回合 held，`recheck` 仅在 Owner 队列内重核 held、主检出证明、`confirmMissing` 观察缺失及 sidecar 映射深比对，失败即 `plan-mismatch`；映射查找仅在介质、目录与文件身份复检稳定后才发布读取结果。`changeInstalledRoot` 收到第九私有参数 `cleanupGuard` 时仅以 `proposeWorktree` 提交 remove、绝不回落普通移除，并附加缺失继承风险提示；面板 `add`/`cleanup` 入口捕获一次 `captureEnabled()`——缺席即 `worktree/not-enabled`，每次循环复查该捕获（设置重开绝不静默重新放行），`cleanup` 逐 id 重新装载校验，`plan-mismatch` 记 `worktree/not-eligible` 跳过，其余失败携带 correlation 与 committed 停止批量；`cleanup` 成功值另带私有 `correlation` 与 `current` 仅供同进程命令层，refresh 失败或会话被替换时按 committed:true+原 correlation 应答或拒绝交付，绝不上线。sidecar 不是授权数据。
- [Worktree 客户端](../../src/client/worktree-client.ts)只对新增与专用清理解析变更回执。批内前项已提交而当前项取消或未确认时，分别显示这两项事实及前项编号。当前项结果未知时，编号归当前项；已提交后刷新失败单独提示。客户端拆批中止时保留先前已解析的成功和跳过行，未收到编号时不推造编号，也不再发送后续批次。见[协议回归](../../tests/worktree-client.spec.ts)。
- [自动提示](../../src/client/WorktreePrompt.tsx)在首次查询发出前让同轮的激活变更先完成。切换会话时旧界面与后续操作立即失效。仅已发出的只读 `fresh` 保留传输至应答或 20 秒请求预算到期，避免主动取消 Web fetch 早于 Host 释放占用。关闭功能或卸载立即中止全部首查。新激活只等同会话旧传输结束，再复核会话、开关和操作代次，独立执行一次首查。其他会话不受阻。旧结果不复用，当前查询失败（含 `worktree/session-stale`）不重试。20 秒按每次派发计算，同会话等待上一请求收尾的时间另计。跨会话没有固定并发上限。见[多会话回归](../../tests/client-worktree.spec.tsx)与[受管面板 Web RPC 回归](../../tests/managed-worktree-reminders.spec.ts)。后者经已安装的 Connection 公开客户端入口和 Host 路由传输，按导出形态加载页面模块或 ESM，内存流关闭后由 HTTP 桥触发取消。
- [新增确认框](../../src/client/WorktreePrompt.tsx)的长轮询在确认期间返回时，等该次提交结束后再决定是否重挂。客户端按发起轮询时的本地操作代次识别旧视图，版本标记只判等。成功应答覆盖旧轮询，下一次等待沿用应答版本。收到回执通知后停止等待，仅允许关闭。会话切换通知同步中止旧轮请求，即使同轮切回也不会续交新增、永久忽略或推迟的剩余批次。关闭开关或退出对话框同样中止该轮请求。旧轮新增结果不进入新视图，拆批中断只保留已确认的逐项结果，提醒操作不产生授权回执。清理回执沿用原会话根面板的刷新流程，刷新列表不能证明未知请求的结果。见[受管面板时序](../../tests/managed-worktree-reminders.spec.ts)与[交互回归](../../tests/client-worktree.spec.tsx)。
- 受管面板桥 [managed-worktree-panel.ts](../../src/production/managed-worktree-panel.ts) 经 [命令入口](../../src/command.ts) 的 supervisedEntry 分支接收 `parseWorktreeCall` 严格解析的请求，不回退旧服务。桥以存活 Session 对象为键保存记录，在途等待和展示回执不阻塞显式操作；要求同源 startup/peer/连接、management.worktrees 与 discoverWorktrees 钉住同一对象、20 秒组合预算，并在每次等待后复查。候选须与主检出及全部已登记行按域 pathRelation 完全不相交，主检出候选（kind `A`）仅 workspace-write 模式可见，linked（kind `B`）限 workspace-write/read-only，且每条必须 `discover.current` 为真；记录按 `candidate.id` 存储，仅当新旧候选深比较相等、`discover.samePrimary` 证明同一主检出身份（候选证明不含主检出管理目录与索引）且旧守卫仍存活时保留原不透明 id，否则发放新 randomUUID，交付前再复查全部记录的守卫仍存活；viewRevision 为全部可见 id 与会话模式的 sha256。输出仅 WorktreePromptView 形状——绝不序列化证明或私有检出事实；读取失败即清空该会话全部记录（含被隐藏路径）。`add` 只接受本会话现存记录的不透明 id——绝不按路径重新发现或重新指派；陈旧或未知 id 记为 `worktree/prompt-stale` 跳过，匹配记录在任何等待前先行消费，随后以同一会话预算经私有 `changeInstalledRoot` 走原守卫与确认回路提交，`plan-mismatch` 记 stale 续行，其余失败即结构化错误停止、绝不盲重放或在漂移后补交；已提交后的刷新丢失按 storage-unavailable+committed+correlation 报告，提交后复用同一刷新重建可见列表并按严格 schema 校验后交付。
- [受管提醒](../../src/production/managed-worktree-reminders.ts)沿用 [Worktree 合同](../contracts/worktree.md) 的 sidecar。优先经受信提醒端口提交候选标识与证明，缺端口时只有 Owner 可用本地 `worktreeSnapshot`。读取不建目录或文件。Host 内的展示与普通关闭记录按工作区隔离，等待结果只在会话请求仍有效时合并；关闭开关会唤醒等待者。永久忽略、推迟和重置在 Owner 队列按原代次和版本执行条件更新。
- `seen`、普通关闭与面板新增在消费旧 ID 前只读复核原 Owner 代次和 sidecar 版本。新增的 [私有确认路径](../../src/production/managed-change.ts) 还把版本条件附加到原 Git 守卫的 `recheck`。提案、批准和提交复验时，`guardReminderRevision` 在同一队列回合内重读受保护的 sidecar，不递归请求 Owner。提交后的 B 映射会推进版本，因此领取归属仍使用原守卫的 `current`。只有本批确认的连续版本才可延续未消费的 ID。
- 只读诊断命令 `workspace-folders-status` 由裸包入口在 `commands` 与 `multiRootCompat` 齐备时登记（[installation-status.ts](../../src/production/installation-status.ts)）。它仅报告固定状态词：存活受管启动优先于磁盘名；文件存在本身不能证明 Registry 活跃或 Native 干净，普通路径只对指定最终条目做 lstat 元数据检查（不打开文档或数据库、不读配置或环境变量，父级路径不在证明范围内）。状态不授予或撤销任何授权，不执行迁移或解除保护。
- 详细历史设计与被否决方案见[历史归档索引](../reference/historical-archive.md)与相关 ADR；归档正文不再作为当前行为依据。

## 代码与验证入口

- 入口与 patch：`src/index.ts`、`cordis.patch.yml`、`package.json`。
- 授权核心：`src/scope.ts`、`src/fs.ts`、`src/sandbox.ts`、`src/dialects.ts`、`src/roots.ts`。
- 注册表：`src/registry.ts`（受管瘦身服务）、`src/registry-operation.ts`、`src/registry-lease.ts`、`src/authority/`；已退役的 JSON authority 实现仅存于测试夹具 `tests/support/historical-registry.ts`。
- 消费方：`src/instructions.ts`、`src/lsp.ts`、`src/workspace-files.ts`、`src/worktrees.ts`、`src/ops-compatibility.ts`。
- 测试入口：`tests/fs-parity.spec.ts`、`tests/scope.spec.ts`、`tests/tool-access.spec.ts`、`tests/dialects.spec.ts`、`tests/provider-conflict.spec.ts`、`tests/compat.spec.ts`、`tests/registry.spec.ts`、`tests/registry-lease.spec.ts`、`tests/registry-retirement.spec.ts`（退役回归）、`tests/shared-registry-multiprocess.e2e.ts`、`scripts/smoke-behavior.mjs`（脚本位于 `scripts/`）。
- 门禁：`pnpm docs:check`、`pnpm typecheck`、`pnpm test`、`pnpm compat:check`、`pnpm kernel:probe`、`pnpm smoke`、`pnpm pack:check`。


相关文档：[产品定义](../requirements/product-definition.md)、[本地多根需求](../requirements/local-workspace.md)、[本地授权合同](../contracts/local-authorization.md)、[根注册表合同](../contracts/root-registry.md)、[Registry authority 架构](./registry-authority-service.md)、[历史归档索引](../reference/historical-archive.md)。
