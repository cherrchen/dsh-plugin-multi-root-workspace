---
schema: 1
id: arch-agent-context
type: architecture
status: current
lang: zh
date: 2026-12-08
---

# 架构：Agent 上下文

## 职责与边界

本架构把附加根的存在与内容接入模型和语言服务，共四项职责：

1. 拓扑快照：把当前 Workspace 的成员、访问级别与平台边界写入系统提示词上下文。
2. 指令注入：把附加根的 `AGENTS.md` / `CLAUDE.md` 以 user 角色 instructions 消息投递，支持增量、预算、撤销与撤回。
3. Skills：发现附加根中的技能目录，按根命名空间调用，并遵守逐根与全局开关。
4. LSP：把附加根内文件路由到该仓库自己的 workspace root。

边界：这些职责只影响模型可见上下文与语言服务，不授予写权限；授权由[本地授权合同](../contracts/local-authorization.md)与 scope 拥有。主根与 user-global 指令链仍由上游 `agent-instructions` 负责。

## 组件与依赖

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| 拓扑贡献 | `src/scope.ts`、`src/instructions.ts` | 从 scope 生成 `systemPrompt.context` 快照 |
| 指令行 | `src/instructions.ts` | 发现、去重、预算、增量投递、撤销/撤回 |
| LLM 消息构造 | `src/compat/llm-message.ts`、`src/compat/agent-instructions.ts` | 按宿主版本构造 instructions 消息；按需加载可选 peer |
| 活动证据 | `src/compat/instruction-activity.ts` | 从持久化 `session/event` 配对 `tool/call` 与 `tool/result` |
| Skills | `src/skills.ts`、`src/skills-contract.ts`、`src/skills/` | 发现、命名空间、设置、调用路由 |
| LSP | `src/lsp.ts` | 按根初始化独立 workspace，路由文件 |

依赖方向：scope → 拓扑与指令；registry 的根状态 → 指令行的撤销判断；`agent/pre-step` 是唯一投递时机。Skills 与 LSP 只消费已授权成员，不自行扩大 scope。

## 数据流与生命周期

**会话开始。** scope 发布当前成员；拓扑贡献生成快照并随下一次模型请求发送。指令行读取每个附加根顶层的指令文件，在第一步之前注入。

**工具结果。** 指令行订阅持久化 `session/event`，用 call id 配对 `tool/call` 与 `tool/result`；只有成功的 `read` / `write` / `edit` 才把被触碰文件的父目录及祖先加入候选。候选文件在下一步之前投递；已投递且内容未变的文件不再发送。

普通入口保留原始调用序号（包括 0），只有结果的唯一来源匹配才消费相应记录。错误来源与重放不得删除尚待匹配的调用。旧式无来源结果只适用于能证明首次使用的无冲突编号。128 个未结记录的容量与累计完成次数分开计算。未结项满时保留原调用，若有普通调用未能登记，该 Session 后续普通调用必须提供唯一来源。

PTC 开始和结束事件没有普通工具的来源序号。普通 Instructions 在现有工具执行上下文中按同一 Session、Agent 和本次 `run_code` 执行对象及令牌配对。子执行必须能回指该父令牌，根编号、父编号、子编号、工具和参数须相符，并由同一子执行对象提供成功的 `tools/result`。父调用结束时清退本次子编号和未结项。同号的新父调用独立记录，单次父执行内重复的子编号不追认。文件活动仍由 ContextFeature 校验，不产生执行权限。

仅有日志事件的兼容入口无法区分编号复用。每个 Session 最多保留 512 个已见子编号，重复编号拒绝。超限时告警并关闭该入口，不淘汰旧编号再认领。首次观察到真实 `run_code` 也会关闭该入口并清除未结日志配对，直至 Session 释放。此后会话只保留关闭标记，真实执行的去重开销随各在途父调用的子编号数变化。

**根变化。** 根被移除、消失、重定向或同路径授权换代时，仅撤销旧授权实际投递过的指令。已投递文件消失时，撤回消息列出缺失路径。受管指令、审查快照和 Skills 在交付前复核会话、权限和根的授权代次，失权或取消后丢弃迟到结果。Skills 与 LSP 随根状态停止发现或路由，不保留旧授权。

**受管指令。** [私有准入适配器](../../packages/distribution/src/internal/managed-context.ts)只绑定已核实安装的 Host。管理视图仅提供候选 ID。每次读取均要求原始 Session 引用、对应能力、独立调用 ID、有效预算与 Authority 的有序只读准入，核对活动帧、版本、成员、授权代次和空可写集合。普通 gate 及客户端请求不能领取读取权限或提交活动。受管实例使用独立的严格文件端口和投递账本，普通组合沿用预建实例。

[组装会话探测](../../src/compat/assembly-session.ts)供受管拓扑组装、刷新与指令投递复用。宿主提供 Session 时必须与 Agent 的当前 Session 为同一对象，同 ID 的副本也拒绝。宿主省略 Session 时，仅在组装作用域就是该 Agent 时取其当前 Session。此探测不能替代注册、授权与步骤身份复核。

账本按 Session 对象、Host 运行和 Session 代次区分。拓扑只接受当前生命周期内最新请求的结果。交付准入返回后，指令准备再次检查取消信号和预算期限，再提交账本。取消的准备不能消费下一步应收到的撤销或撤回。指令准备重试时保留原生命周期，失去账本所有权后停止重试。Skills 目录和调用正文在交付时复核全局开关，关闭后不再返回先前发现的条目、诊断或正文。Session 释放时清除待配对调用、触碰与投递记录。同路径换代先撤销旧授权下的指令，避免对新根的可写性作断言。监听器以 Session 实际追加的同批有序 user/message 确认交付。步骤或轮次结束时仍未追加，或下次准备时上一批尚未确认，只回退该批账本变更，保留其间到达的工具活动。已追加的整批消息不因后续取消重发。

[受管投递](../../src/production/managed-instructions.ts)监听当前 Session 的工具事件，在 `agent/pre-step` 按注册 Agent 复核身份。等待 Skills 发现和批次交接之后再准备指令。准备和投递分别准入，异步读取后复核，提交前再核对视图。配置的 DSH home 沿用 Scope 校验过的路径。受管 `lsp.route` 只选择工作区，不启动语言服务。审查指令快照还要求 Auto Review 已启用；只读帧不能代替完整审查所需的会话可写范围。参见[受管进程回归](../../tests/support/inherited-context.ts)。

[追加前复核](../../src/production/managed-delivery.ts)将同一 Agent、Session、轮次、步骤和信号的准备结果绑定到真实的 `step/start`。指令投递只按本次已准入的只读目标[固定目录对象](../../src/production/managed-directory-veto.ts)，随后 Authority 独立比对登记对象。目录句柄只用于否决换物，既不授予访问权，也不复用展示的句柄。未能证明拓扑或宿主关闭可选上下文，均不影响投递复核。

受管实例包装公开的 `llm.prepareCall` 和 `systemPrompt.refreshContext`。前者没有 Agent 参数，同信号、同模型选择的调用只能触发临时复核。在原预算内重新做一次有序读取，比较原有作用域，不重复提交账本。只有同步刷新返回时，才能结合原 Agent、Session、步骤信号和同一模型选择对象核对这次复核及目录身份。调用缺失、重复或同一调用对应多个步骤时，在对应步骤刷新时拒绝投递。不同路由或带配置回调的调用直接透传。服务释放时还原两个方法的描述符。

复核失败时取消尚未追加的步骤。步骤开始前由宿主退还输入，开始后只退还本轮实际领取、仍在决定中且尚未排队的原用户消息。收到首条 `user/message` 后即释放本步投递检查和目录句柄，后续只按有序回执确认账本，不再重排输入。最后一次同步复核与宿主逐条追加没有原子性，不能撤销已写入的部分，也不能保证首条消息后的变更会阻止同批余下消息。

**LSP 查询。** [查询适配器](../../src/lsp.ts)保留相对路径的调用 cwd，按会话来源选择授权域。传给普通 DSH Provider 的字段限于操作、位置、文件路径和工作区。无法证明文件归属时返回 `lsp-workspace-unproven`，不向主根重试。受管 Host 不能通过兼容适配器借用普通 Scope。按[能力合同](../target/architecture/capabilities-v1.md)，`lsp.route` 不含进程启动权。上游 stdio 查询可以按需启动或重启进程，当前受管组合没有注入可独立准入的查询端口，返回 `lsp-provider-absent`。参见[受管探针](../../tests/support/inherited-lsp.ts)。

[路由器](../../packages/features/src/internal/context-lsp.ts)按 Session、会话代次和 HostRun 隔离工作区映射。映射用于诊断，同根并发查询各自保留原始路径和准入结果。首次路径解析后，独立路由以同一操作再次准入，确认原候选后才发布。查询在原准入内复核当前投影后才调用 Provider。两者都复核成员、作用域和剩余预算，待复核的候选不对外可见。交付时重新准入，核对成员代次和作用域，并重新解析原始文件路径与根目录。异步解析和交付门禁返回后，以原会话再次读取当前投影，仅用于否决。修订、成员、模式、代次或可用性变化时丢弃结果，等待期间取消或超时也拒绝。暂存查询只在同根尚无成功记录时显示。失败时移除自己的暂存项，成功后按请求顺序更新。每次准入和最终复核只对读取前已有的绑定对象清退失效记录，覆盖同会话其他根，保留读取期间发布的新代映射。已取得的有效投影仍清退失效记录，即使请求此时取消或超时。释放时取消在途查询并清空映射。路由器不拥有上游进程池，撤根拒绝后续路由，进程退出由上游 Provider 生命周期负责。

[服务回归](../../tests/production-lsp-router.spec.ts)使用记录型 Provider 与真实文件系统。[协议测试](../../tests/lsp-workspaces.e2e.ts)使用最小协议子进程。在已安装 clangd 的开发机上设置 `DSH_TEST_CLANGD=1` 运行[离线测试](../../tests/lsp-clangd.e2e.ts)，可核对普通适配器下的真实 hover、定义跳转、撤根拒绝、Provider 重新加载及进程退出。该测试不证明受管进程获准启动。

[审查指令读取](../../src/instructions.ts)与[审查复核](../../src/review-context.ts)保留 OPS 关闭时的代次。一次读取中即使开关由关闭变为开启后又关闭，原快照也会失效。受管指令快照在准入、读取和交付之间复核同一代次，[受管 Review](../../src/production/managed-review.ts)在 Enhanced 安装中独立重读指令、待审目标的祖先目录及有效活动链，并在复核时重建快照。开启 OPS 时，[受管 Reviewer](../../src/production/managed-review-service.ts)只检查已安装保护下具有明确文件目标的普通顶层调用。每次构建和复核分别绑定服务生命周期、会话对象、事件位置和保护代次。连续观察从零开始，出现缺口、未核实的 OPS 文件活动或 PTC 记录时拒绝。事件位置只用于否决。受管写入和编辑只接受[实际文件分派](../../packages/distribution/src/internal/managed-dispatch.ts)在原执行帧内同步取得的唯一目标身份。[私有观察器](../../packages/distribution/src/internal/managed-context.ts)将原调用编号、会话对象、来源、工具和参数摘要关联到该帧。成功事件只能消费一次，缺证、冲突或释放即省略。同会话未结调用重号时立即丢弃原票据，整组省略，收齐结果前不为该编号重建票据。结果附有来源序号时必须唯一匹配未结调用，不能用序号补发票据。无来源序号的结果仅在本会话生命周期内可证明编号首次使用且没有冲突时有效。成功或失败后复用该编号都要核对原调用序号，无来源重放不能消费当前票据。首次使用记录最多保留 128 个不同编号，满后不淘汰旧编号，后续调用均需唯一来源。未结编号超过上限后，本次会话生命周期不再接受新编号，避免淘汰未结调用后误配。已有步骤的读事件只能沿用该步骤的成员身份。独立 Feature 读取可在调用同步栈内从既有准入捕获成员，异步返回只确认或否决，不能补录身份。账本按原会话、根标识、根路径、授权代次与调用目标记录成功活动。主 Agent 和审查各自按当前准入复核，缺证或同路径重新授权不继承该活动。当前没有受管 OPS 工具的实时结果凭据，不能审查其执行或从历史重建凭据。Auto 预设使用 Full access，已有受管文件写入端口只确认 workspace-write。带读写附加根时无法复核该预设下的写入边界，拒绝交付。显式只读附加根仍须通过全部准入检查。Native 禁止安装该 fork 依赖的 Providers 服务，不能接管。

[受管展示](../../src/production/managed-display.ts)按同一有序读取中的 Authority 成员、修订与代次复算会话策略、工具上限和拒写边界。写候选只描述文件 `write` 工具，还需已安装写路径确实支持该会话和成员。未列入上限不代表 Bash、PTY、PTC 或其他工具可写。管理视图只能提供候选和否决，展示不会回填执行帧。无法证明的可写组合不发布。异步组装后，[同步刷新](../../src/production/managed-prompt.ts)只消费同一 Agent、Session 和请求信号的一次交接，核对投递修订、注册、策略与成员。Authority 依据登记对象核验成员，在最后一次核验前固定目录对象，刷新时再用平台锚点否决同路径替换。固定对象本身不能产生授权。取消、换代或观察到新修订即失效。旧信号不能消费新交接。健康零根无贡献，失权或 home 保护保留安全提示。

[首请求回放](../../tests/support/inherited-request.ts)使用真实 AgentLoop、Session 事件与本地模型适配器，对照两条顶层指令顺序、角色与正文。[联合回归](../../tests/support/inherited-joint.ts)使用测试设置源、真实 Loader 和源码 fork，检查组件关闭、重新安装和存活会话迁移。[OPS 联验](../../tests/support/inherited-review-ops.ts)检查实际写入的活动目录、待审目标、换代拒绝及恢复，以及同会话撤根并只读重加后替换目录的隔离。另覆盖原操作与结果之间换根、管理读取迟到，以及未重新准备步骤时新代写入的活动。未覆盖正式配置部署、模型决策或语言服务启动。

**受管 Skills 适配器。** [独立模块](../../src/production/managed-skills-provider.ts)通过原生 Provider 提供元数据，按 live Agent 和 Session 重验模型读取。公开目录和加载入口先核对登记路径，避免在已禁用的附加根内按主根发现。目录变化才通知原生缓存失效。面板预览不签发调用许可。模型直接通过 `skills.get` 读取正文时，即使未先调用 `snapshot`，也将该技能加入当前 Agent 的已知集合，供下一步核对撤回。同名技能按授权代次、来源路径和调用策略分别跟踪，同一步按显示名合并撤回通知。

[兼容层](../../src/compat/skills.ts)检查查询是否指定了 `environment`。指定环境时保留宿主查询，不读取本地受管目录。旧宿主省略该字段时沿用本地路由。

用户在同一步显式调用的技能共用一个请求预算对象。适配器按首次出现顺序加载、渲染，再把原始回执一次交给私有端口的 `consumeBatch`。缺少该端口时拒绝安装。端口在本批最终复核的同步调用栈内提供一次性 `claim`。适配器预制包含原消息、撤回和有序正文的完整决策，复核会话、取消信号、目录代次和已知集合后才调用 `claim`。成功时在同一帧更新已知集合并兑现直接返回给 pre-step waterfall 的 Promise。已知集合只表示已交出或可能可见，上游仍可中止或拒绝。交出后的端口错误单独告警，不回滚记录。

正文未交出时，仍可向同一有效会话独立交出撤回。并发目录或步骤改变依据时丢弃过期决策，保留最新记录供后续步骤重验。宿主须在释放受管连接前等待适配器注销。

**客户端订阅。** [SkillsClient](../../src/client/skills-client.ts) 在连接重置或当前会话切换时取消旧的 `skillsChanges` 轮询，清空目录，仅为仍有订阅的会话重新加载。最后一个订阅退出时使在途列表和预览失效。即使同一会话立即重开，旧订阅的清理函数也不能删除新目录。见[客户端回归](../../tests/client-skills.spec.tsx)。

[受管启动旅程](../../tests/support/inherited-skills.ts)将客户端补全选中的文本交给同一会话的 pre-step，核对真实受管端口的批次和文件删除后的撤回。[AgentLoop 回归](../../tests/managed-skills-provider.spec.ts)使用替身授权和批次端口，核对宿主实际交给本地模型适配器的首轮目录、有序正文与一次撤回。两者都使用进程内面板传输，未覆盖浏览器操作、远端模型或独立部署。

[受管批次端口](../../packages/distribution/src/internal/managed-skills-batch.ts)按冻结的预算对象、原始 Session 引用和端口实例隔离回执。单次目录和正文读取保留两回合准入，只有受管模型入口选择模型策略。用户批次按加载顺序一次消费原对象；失败、并发或重复调用使批次失效。[交付准入](../../packages/distribution/src/internal/managed-files.ts)覆盖已启用的全部目标，复核管理视图和执行帧后，同步核对文件绑定与包含策略的全文摘要，[严格本地适配器](../../packages/adapters/src/platform/feature-fs.ts)按原单文件上限分块复核，在块间检查同一预算。普通可变预算可重复读取，事后冻结也不能开启批次。复核通过后在帧内同步调用一次回调。回调须在同一调用栈内通过一次性 `claim` 复核文件绑定、预算和原准入，立即交出预制决定并返回 `true`。领取后失败单独报告，不可重试。此边界不保证跨文件系统快照，也不覆盖回调返回后的宿主消息投递。真实准入回归见 [native-skills](../../tests/support/inherited-native.ts)。

**预算。** 所有附加根共享同一字节预算（默认 64 KiB）；超预算时按实现策略截断或跳过，并在记录中可见。投递状态按 Session 与（根 + 相对目录 + 文件名）保存在进程内存。

**Resume。** 进程重启后投递状态丢失，可能重复告知已投递内容；这是已知限制，不改变授权。OPS 历史缺少 live 证据时不参与投递。

## 失败与安全边界

- 指令是用户上下文，不是系统权威；不得通过指令文件提升权限或改变沙箱。
- 发现被钉在附加根内：候选必须 canonical 位于该根；不得把 `$DSH_HOME`、主根或祖先目录的文件二次注入。
- 撤销与撤回必须显式；沉默不构成撤回。
- 跨根同名 Skill 各自命名空间并存；native 内部 ID 被占用只让该模型入口服从 native winner；只有 alias 非法/重复才是配置错误，拒绝该根/技能，不影响其他根。只读根开启 Skills 仍无写权限。
- LSP 无法证明根归属时不路由，不猜测 workspace。
- 不记录凭据、文件内容或模型提示词全文；只记录可诊断的元数据与快照标识。

## 兼容性与限制

- 不同 DSH 版本的消息构造与 renderer 名称不同；差异集中在 `src/compat/`，以结构探测适配。
- `agent/pre-step` 是唯一注入时机；不使用生命周期事件或系统提示词写入指令。
- 触碰识别只认 `read` / `write` / `edit`；其他写文件工具不触发子目录发现。
- 投递状态是进程内的；resume 后可能重复。
- 旧宿主可能没有 Skills 或 LSP 所需接缝；缺席时静默不注册，不影响本地多根核心。
- OPS 兼容模式下的活动证据来自 live 索引；resume 后历史缺证据时不投递。

## 代码与验证入口

- 实现：`src/scope.ts`、`src/instructions.ts`、`src/compat/llm-message.ts`、`src/compat/agent-instructions.ts`、`src/compat/instruction-activity.ts`、`src/skills.ts`、`src/skills-contract.ts`、`src/skills/`、`src/lsp.ts`。
- 测试：`tests/instructions.spec.ts`、`tests/instruction-activity.spec.ts`、`tests/llm-message.spec.ts`、`tests/prompt-context.spec.ts`、`tests/skills-discovery.spec.ts`、`tests/skills-invocation.spec.ts`、`tests/skills-settings.spec.ts`、`tests/lsp-workspaces.e2e.ts`。
- 门禁：`pnpm test`、`pnpm typecheck`、`pnpm docs:check`。

相关文档：[产品定义](../requirements/product-definition.md)、[本地多根需求](../requirements/local-workspace.md)、[Agent 上下文合同](../contracts/agent-context.md)、[本地核心架构](./local-workspace.md)、[ADR-0010](../decisions/ADR-0010-additional-root-instruction-scope.md)、[ADR-0023](../decisions/ADR-0023-multi-root-skill-discovery-and-invocation.md)。
