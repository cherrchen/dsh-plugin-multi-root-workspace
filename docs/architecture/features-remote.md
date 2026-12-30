---
schema: 1
id: arch-features-remote
type: architecture
status: current
lang: zh
date: 2026-12-30
---

# 架构：业务功能与远端迁移（S6-5）

## 职责与边界

本页描述 S6-5 在私有包中实现的六个业务入口及其当前装配边界：Files/Search/Preview、Agent Context/Instructions/Skills/LSP、Worktree、Auto Review、OPS Compatibility、SSH 个人模式与 Windows 发起端。设计输入为冻结目标 [`features-v1`](../target/architecture/features-v1.md)、[`integration-v1`](../target/architecture/integration-v1.md)、[`ports-v1`](../target/architecture/ports-v1.md)、[`operations-v1`](../target/architecture/operations-v1.md)、[`operation-capabilities-v1`](../target/architecture/operation-capabilities-v1.md)、[`capabilities-v1`](../target/architecture/capabilities-v1.md)、[`lifecycle-v1`](../target/architecture/lifecycle-v1.md)、[`activation-v1`](../target/architecture/activation-v1.md)、[`hosts-v1`](../target/architecture/hosts-v1.md)、[`execution-v1`](../target/architecture/execution-v1.md) 与 [`core-v1`](../target/architecture/core-v1.md)。

- 六个功能入口位于 `packages/features/src/`，只通过冻结的 `./files`、`./context`、`./worktrees`、`./review`、`./ops`、`./remote` exports 暴露；features 子域不互相导入实现，只依赖 `application`/`domain` 公共面与注入端口。
- 真实 Node I/O 留在 `packages/adapters`：`platform/feature-fs.ts`、`git.ts`、`ssh.ts`、`internal/ssh-*.ts`、`internal/git-layout.ts`、`internal/windows-initiator-ports.ts`。`packages/distribution` 是唯一生产组合根，Host 只做活 Session 绑定、协议转换和视图贡献。
- 根包 `src/` 公开入口、DSH 兼容范围、默认关闭状态、存储格式与 upstream 均未替换；S6-5 正式产品认证、双完整制品与 packed 认证仍属于 S6-6，保持 `NOT_RUN` / `certification: false`。已通过 [S6-5 关闭复核](../reports/2026-12-21-stage-6-features-remote-closure.md)，候选验证状态只记录在点时间报告，不作为产品认证。

## 组件与依赖

| 组件 | 源码入口 | 职责 |
| --- | --- | --- |
| Files/Search/Preview | [`packages/features/src/files.ts`](../../packages/features/src/files.ts)、[`internal/files-*.ts`](../../packages/features/src/internal/files-contract.ts) | 本地/远端文件树、节点身份（root ref + 相对路径 + pane/tab + session + incarnation）、列表/搜索/刷新/读取、下载与 read-only 预览资源、viewer/row-menu 能力探测与协议解析 |
| Agent Context/Skills/LSP | [`packages/features/src/context.ts`](../../packages/features/src/context.ts)、[`internal/context-*.ts`](../../packages/features/src/internal/context-instructions.ts) | 拓扑快照、额外根 Instructions 的用户消息投递/撤销/撤回、共享预算、Skills 发现/隔离/调用、LSP 工作区路由与拒绝 |
| Worktree | [`packages/features/src/worktrees.ts`](../../packages/features/src/worktrees.ts)、[`internal/worktrees-*.ts`](../../packages/features/src/internal/worktrees-contract.ts) | 只读 Git 元数据发现、A/B 候选与歧义披露、确认/解析、Registry 队列接线、sidecar 归属与 B 类清理资格 |
| Auto Review | [`packages/features/src/review.ts`](../../packages/features/src/review.ts)、[`internal/review-*.ts`](../../packages/features/src/internal/review-release.ts) | 双基线精确发布与 fork gate/loader 状态机、只读 Review 上下文构造/分区/指纹/时效失效、关闭回退 |
| OPS Compatibility | [`packages/features/src/ops.ts`](../../packages/features/src/ops.ts) | 实验性 `0.2.*` 精确发布、Settings 显式启用、代次 token、WW/RO 与 Full 未证明拒绝、runGuarded 观察与原生围栏独立 |
| Remote / Windows | [`packages/features/src/remote.ts`](../../packages/features/src/remote.ts)、[`internal/remote-*.ts`](../../packages/features/src/internal/remote-support.ts) | SSH 个人模式挂载五条件、manifest/绑定/授权、Files 独立 opt-ins、复制/执行/主机密钥/租约、Windows B/C 两阶段切换 |
| Node 功能适配器 | [`packages/adapters/src/platform/feature-fs.ts`](../../packages/adapters/src/platform/feature-fs.ts)、[`git.ts`](../../packages/adapters/src/git.ts)、[`ssh.ts`](../../packages/adapters/src/ssh.ts) | 本地文件/Context 端口、原子 JSON/sidecar、Git 元数据证明与重检、OpenSSH/SFTP 协议与有界流、known_hosts 保存、Windows 探测/部署/证明/记录 |
| 统一组合根 | [`packages/distribution/src/internal/feature-gate.ts`](../../packages/distribution/src/internal/feature-gate.ts)、[`feature-adapters.ts`](../../packages/distribution/src/internal/feature-adapters.ts)、[`feature-composition.ts`](../../packages/distribution/src/internal/feature-composition.ts) | 共享 FeatureGate、端口适配/串行存储、六域构造、Settings 单入口更新、Host feature 路由与 Windows 默认端口装配 |
| Host 表面 | [`packages/hosts/src/commands.ts`](../../packages/hosts/src/commands.ts)、[`internal/core.ts`](../../packages/hosts/src/internal/core.ts)、[`settings.ts`](../../packages/hosts/src/settings.ts) | 严格 feature panel envelope、活 Session 绑定/并发 epoch 验证、设置字段与视图；Web/Desktop/TUI 贡献复用同一 featureRequest 端口 |

## 数据流与生命周期

```text
Host panel feature request (feature, endpoint, sessionId, body)
  -> Host parse/ bind live Session (no trusted authority fields accepted)
  -> FeatureComposition strict endpoint/body parser
  -> Feature entry (files/context/worktrees/review/ops/remote)
  -> FeatureGate.run -> ManagedHost.runManaged
         -> S6-4 precheck + Authority admission (S6-2 write path)
         -> ExecutionEnforcement.assertActive frame/scope
  -> FeatureGate derives read-only FeatureScope from live Session + Registry view
  -> feature-owned port / adapter I/O
  -> delivery revalidation / second ordered admission where required
```

- 独立业务调用通过 `FeatureGate.run` 申请 Authority 准入，按活 Session 和 Registry 视图派生只读 `FeatureScope`。`Ready`、`health`、缓存投影和客户端 body 均不能授权。Files 远端操作、Context/Skills/LSP 交付与 Worktree 解析按各自合同执行双阶段准入或交付前复验。Worktree 等待器复核范围、成员代次、会话、模式和授权状态，发现失效时以 `lost` 结束。`context.reviewSnapshot` 在扫描后第二次准入并比较 `sameScopeIdentity`。Review 路由在交付前比较完整的范围投影。
- [Skills 调用](../../packages/features/src/internal/context-skills.ts)在首次准入回调内重新定位并按需读取正文。读取前检查取消、预算与全局开关，交付时另行准入并比对会话、根授权代次和逐根设置。
- Host feature 路由拒绝 `origin`、`sessionId`、`budget`、`interaction` 等 Host 绑定字段注入；`review` 上下文的 mode/sessionMode/effectiveCwd 从当前 `FeatureScope` 派生，不从客户端覆盖，`maxBytes` 仅接受 0..65536 的整数上限。Host feature request 超时由组合根预算限制，不能绕过 `ManagedHost` 生命周期。
- `createFeatureComposition.applySettings(state)` 负责组合内的配置更新。它调用 Auto Review 设置回环，将 Remote 设置和非启用条件写入受保护存储后刷新，同步 Worktree 设置并使 Skills 缓存失效。Context 在下次准备时读取新 `instructionsBudget`。启用 Remote 需要受保护目录，启用 Auto Review 需要 loader 和 fork gate。组合自己管理的 OPS 实例还需要明确的 Settings 可用性，单凭版本无法启用。组合可由装配方标记外部持有的 Settings 键并接入权威写端；显式补丁（包括同值补丁）先通过参数和 CAS 检查，再交给该写端，写端必须先整次拒绝不支持的键，不能部分写入或用内存状态冒充已保存。带 live 投影的状态在权威写端交付后无剩余内部差异时直接以原状态应答，不运行上述同步也不采纳补丁快照；组合自持的内存状态沿用原有采纳与同步。

### 域间独立性与远端预览

- Files 使用注入的 `LocalFilesPort`、`RemoteFilesIoPort`、`RemoteFilesAuthorizationPort` 与 `ViewerCandidatesPort`；远端 Files 授权由 Remote feature 的 grant/opt-ins/端能力独立确认，并通过组合根桥接器把授权令牌、grant 元数据和 SSH transport 接线，不建立第二授权数据源。下载传输按 `transferId` 与完整会话/根/授权/相对路径绑定，逐块重新校验当前 `filesEndpoint`；取消经 `gate.run`，完成或取消即清理流句柄和定时器。预览资源是不可伪造的随机 opaque resource id，只读、独立于 read/directoryListing 权限，不转换为本地路径，也不建立第二套 viewer；撤权、换根、incarnation 改变、关闭或超时后旧资源永久过期，`disposePreview` 必须携带具体资源并仅清理当前会话拥有的记录。
- 远端到本地/本地到远端复制在 feature 层校验 `sessionMode`、工具只读上限、`deniedRoots` 与 `protectedHome` 的目标边界，并向真实本地适配器传递根上下文；适配器再做 canonical 根约束、符号链接逃逸拒绝与边界复核。SSH 适配器对带 `remoteRoot` 的句柄强制词法及 SFTP `realpath` 包含检查，下载默认上限为 16 MiB，能力标志由适配器显式声明，组合根不合成。Windows 发起端把待确认选择绑定到 `{session, epoch, hostRun}`，只向所属 live origin 显示和确认；所有 Windows Host 路由经 `gate.run`。
- Worktree 侧车仅保存插件拥有的跟踪记录；Registry 变更经 Application 根管理用例、Authority 提议/信任交互/提交单一写路径；非插件拥有、A 类、路径身份变化或缺失不可证明的状态拒绝清理。`confirmMissing` 适配器校验清理身份格式并把 canonical 路径与 proof 传给 Git 适配器；真实 Git 元数据适配器不启动 Git 子进程，测试仅在夹具构建阶段使用 Git。
- [Git 候选复验](../../packages/adapters/src/git.ts)在首次等待前固定候选提供的类别、common、admin、分支和路径歧义信息。按原主根重新发现时，即使标识和证明一致，任一已提供字段与当前候选冲突也判为 `stale`。用户选择的访问级别不属于仓库身份；复验不代替授权。
- 每次 Host 请求携带独立的贡献归属。组合根只使用显式配置的统一受信确认服务、发起贡献的 `confirmFeaturePlan` 或该贡献的受保护 Settings 通道。后者要求 `presentRemoteBinding` 展示计划及后果，由同一贡献通过受信交互确认。其他贡献不能替它确认或取消，关闭时取消待确认计划。确认说明须披露授权按工作区跨会话持久化，直到撤销或失效，每个会话仍须独立准入。
- 注册工具返回固定错误码与消息。可选的 `onToolFailure` 观察端口仅接收工具名、固定代码与固定消息，不能接收参数、连接记录、句柄、原始诊断或命令输出。观察端口异常不改变操作结果。
- 生产组合根通过 Authority 读取活 origin 所属工作区的 SQLite `remote_grant`。注册操作须由受信 Host 对具体计划和绑定返回确认，缺失或拒绝确认不能新增授权；确认请求绑定 `{session, epoch, hostRun}`、计划摘要与有效期，拒绝、过期、换会话和重复提交均不得新增或替换授权。提交经 `remote-bind` 计划、一次性批准和事务内摘要比较，撤销与暂扣也经同一写路径。表结构见[冻结存储设计](../target/architecture/storage-v1.md)。Authority 在入站选择与写入事务中复核 `binding-v1:` 目标结构及记录摘要，准入时再核对摘要、部署版本与动作；`binding-v1:` 目标包含路径、端点证明、独立动作选项、连接摘要和部署版本。Authority 模式下，Host 为新建或实质变更的连接分配新标识，幂等保存沿用现有标识。删除后以原参数和旧标识重建、修改后再改回都不能恢复旧授权，须重新确认。旧候选 JSON 的 grants 不参与授权，缺少绑定证明的旧目标须重新确认。连接、主机密钥与 Windows 切换元数据仍走受保护的 Settings/Host 通道，普通面板不能调用 `remote.manage` 或切换确认。
- Remote 挂载先检查启用、风险确认、精确版本、平台、包、品牌、控制面和部署声明。实际执行另需 Host 提供受保护的 Helper 会话，核验协议、摘要、工作目录、代次和完整沙箱限制后才能在该会话启动。SFTP 不能执行命令。Windows B 使用固定 System32 OpenSSH，按选择与证据摘要读取受保护 CAS 部署日志，复核 OpenSSH 与 Helper 后重读当前代次。未选择、切换中、已退役或证明失效时不挂载远端工具，拒绝主机密钥扫描和保存。选择文件在独占租约内重读版本再更新。
- Windows C 的选择管理器要求显式启用 WSL、确认部署并具备 Bridge 支持。私有组合根还要求 Windows x64、受保护部署日志和 Host 的 `windows.resolveGuestAlias`。Host 按当前连接及发行版查找受信别名，客户端不能提供别名或部署证据。缺少接线时保持 deferred。受信行按字段覆盖已记录的 Node、OpenSSH 路径和 Bridge pin。准备、确认、挂载复验都检查运行时、部署树和清单应答。
- C 每次打开连接都经[来宾通道](../../packages/adapters/src/internal/wsl-channel.ts)重新核对清单摘要、一次性随机值和别名对应的主机、端口、账号及指纹。扫描使用来宾的扫描能力和目标校验。[文件通道](../../packages/adapters/src/internal/wsl-files.ts)复用路径边界与无覆盖发布。[Helper 通道](../../packages/adapters/src/internal/wsl-helper.ts)只消费同代次完整限制的单次票据。切换后旧句柄、下载流、暂存写入、发布和执行失效，C 失败不能转用本机 OpenSSH。Host 保留本地 I/O 和授权。验证边界见[整改候选复审](../reviews/2026-12-20-stage-6-features-remote-recheck.md)。
- [Desktop Host](../../packages/hosts/src/desktop.ts)分别探测选择目录、显示文件、外部打开、原生保存和窗口能力。缺失、失败或 Host 已释放时对应项为 `NOT_RUN`。探测结果不授权路径操作，Web 下载不计为原生保存。
- Auto Review 默认关闭，仅在精确联合发布与 fork gate、loader 条件满足时启用。关闭或失败时释放 owner，保留 OPS、Worktree 和 Remote 的独立状态及设置。

### 受监督安装中的 OPS 守卫

- [生产组合根](../../src/production/runtime.ts) 用原安装票据、原 Host 和当前派发绑定调用私有 `attachSupervisedOps`。同一根的 Settings 服务维护共享实例，开关遵循 [OPS 合同](../contracts/ops-compatibility.md)。显式报告服务可用或不可用均不转交共享实例的写入权。生产组合把 Host 可编辑字段全部标为外部持有；通用设置路由先检查参数和版本，`mode`/`skillsGlobal` 写入现代 volatile `multi-root-skills` 表单的 `preferEnhanced`/`enabled`，`worktreeSuggestions` 写入 `multi-root-worktrees` 表单的 `enabled`，并按表单 revision 执行 CAS。为保持整次语义，一次补丁只能落到一个权威 Settings 命名空间；跨命名空间、缺失表单、legacy 写端和其他键仍失败闭合，`opsCompatibility` 返回 `ops-settings-unavailable`，其他无写端键返回 `settings-owner-unavailable`。组合版本扫描相关表单 revision，外部表单修改会使旧 `baseVersion` 冲突；空补丁可以完成 CAS 且不冻结真实 Settings 行投影的模式或值。空补丁及全部由权威写端完成的补丁不再调用 Review、Remote、Worktree 或 Skills 的同步、回滚与清缓存，也不采纳游离快照；只有带可写权威行的键在视图中标为可编辑。更新或回滚其他设置时保留共享实例的实际代次。
- 同一根上、保护条件相同的多个活会话共用[开关代次](../../packages/features/src/ops.ts)。每个已进入的调用分别固定会话、会话代次和完整的调用身份。切换会话本身不轮换开关。与已替换会话关联的旧调用仍计入排空，原结果不得重新取得交付资格。
- [原工具派发](../../packages/distribution/src/internal/managed-dispatch.ts) 在准备前固定守卫、保护代次与能力解析器。开启时还要满足 `TGT-OPS` 的 `ops.guard`。关闭时保留原工具的准入和原生围栏。[OPS 投影](../../packages/distribution/src/internal/managed-ops.ts) 仅在原工具已获准入的活帧内按顺序提供正文前和结果交付前两次观察。两次共享原始来源、操作、目标、参数摘要和预算。业务正文在投影回调的上下文之外运行。两次观察均不创建新执行帧。原工具的独立子操作仍须各自准入。
- `runGuarded` 在正文返回后调用结果检查。已安装的原工具通过[根适配器](../../src/production/root-gate.ts)复查同一注册、连接、会话、完整版本和成员代次，再将原执行范围交给 `beforeResultStore`。管理视图只可否决交付。保护代次变化、授权失效或重入时拒绝。交还 DSH 后的后处理和最终存储仍由宿主负责。

## 失败与安全边界

受管单端读取取得原始 OpenSSH 句柄后，在调用 helper 前同步复核本次读取来源，并在复核前后检查取消信号和单调时限。预算中断、来源失效或复核抛错时不调用 helper，只尝试释放一次原句柄，清理异常不覆盖拒绝原因。

- 受管组合的通用 Host 路由用会话字段新建 `OriginRef`，无法出示生产端登记的原引用。`supervisedReadGate` 的专用调用槽仅覆盖本地 Files 与 Skills。槽外的远端 Files 请求进入受限 gate，无法凭管理视图取得执行范围。受监督组合仅在使用原 reader 与默认桥时为 [supervisedFiles](../../packages/distribution/src/bootstrap.ts) 保留独立的 [list/search 私有入口](../../packages/distribution/src/internal/managed-remote-files.ts)。每次调用按原引用固定会话来源与预算，远端引擎按请求对象一次性领取复核回调，沿用真实授权器、桥与交付复审，不构造本地范围。未登记 reader、会话不符、来源失效或组合退役时拒绝。[生产运行时](../../src/production/runtime.ts)仅在 Enhanced 取得[同代安装证明](./managed-installation.md)时接入受保护的只读连接库。各操作的核验流程见[Files 浏览架构](./file-browsing-providers.md)。
- [私有组合根](../../packages/distribution/src/internal/feature-composition.ts) 可选的 `supervisedRemoteFiles` 只收窄受监督 Enhanced 的上述入口。安装方提供隔离的只读连接库、单代清单、环境证明、失效信号及活检查。运行时须按同一 Profile 与清单版本核实部署、显式开启和风险确认，持续验证当次服务与工具守卫。组合另核对原 Enhanced 实例和配对品牌。普通 Settings、落盘开关、自选期望品牌均不能替代证明。缺证拒绝，不导入旧授权。未接入该选项的组合保留原语义。
- 限制生效时，原 SSH、平台与 Windows 发起端检查只判定 Files 可用性，不挂载或注册远端工具。仅私有列举和搜索可进入桥，按用途核验原授权，搜索仍要求实时能力。禁止其他远端业务、配置及绑定变更，失效绑定只拒绝，不写回。撤回或换代时提供方须立即中止该代信号，重新授权须新建组合。请求预算合并失效信号，读取元数据、授权、打开连接、探测与后续传输之间复核当前性，拒绝迟到结果并释放句柄。
- [发现与租约](../../packages/distribution/src/internal/managed-remote-metadata.ts)只从单端清单提取候选标识。原会话主根须匹配，列举授权须经 Owner 复核才能发放摘要。未声明搜索能力时只投影列举。若搜索核验仅报能力缺失，须重新核准同一路径与摘要的列举。其他准入失败、路径或摘要冲突均拒绝本次发现。等待前捕获会话、部署和 [Owner 代次](./managed-installation.md)，任一失效即结束等待，静默期满再次核验摘要。主根仍按会话原拼写定位，已观测到规范路径改变即撤回旧租约，路径恢复也不复活。取消或超时立即结束调用方等待，底层准入结束后才归还租约槽位。发现与等待按面板每次新建的预算对象私下关联原代次复核，在来源返回和面板最终成帧前均须通过。此路径不打开 SSH 连接。面板投影和失证处理见[文件浏览提供方](./file-browsing-providers.md)。
- 会话替换、Host 销毁、Provider 撤换、Registry 撤权或换根、远端 grant 撤销或租约变更、OPS 代次或成员身份变化时，迟到结果丢弃或资源过期。正文前的拒绝阻止业务副作用。交付复验失败时拒绝仍待交付的结果，已执行的正文不重放，已完成的效果不保证回滚。本地原子写入和无覆盖写入在取消或错误后关闭句柄并清理临时或部分文件。Worktree 与 Review 在迟到回调交付前复核当前范围。Remote 授权列表、撤销与 Windows 选择确认均要求活 origin 准入。Remote 绑定、撤销、授权列表、Files 暂扣标记与 Files 授权/端点/探测入口在首个等待前一次捕获并固定调用方出示的 `origin` 引用，等待期间不从可变 `request` 重新选取。Files 授权、端点与探测沿用基线语义把该引用直传 `grants.read`；绑定、撤销、授权列表与暂扣标记仅当 `grants.supervisedReader` 是 `supervisedRemoteReader` 私有 WeakMap 登记过的受管读取器时才把原引用传给 `grants.read`/`grants.replace`，其余组合（无 grants 端口、端口无 `supervisedReader`）仍按 `parseOrigin` 克隆的快照语义转发。`supervisedReader` 为 `null` 或未登记时在 Files 授权处保持缺证拒绝，不凭 grants 端口存在或任意对象推断受管性。`parseOrigin` 校验字段并生成快照，供 gate 帧、transport 端点描述与字段比较使用。受管读取器拒绝字段相等的副本。
- 所有外部错误映射到固定词表，不泄漏原始 SSH stderr、凭据、路径凭据或内部诊断；错误分类区分权限/撤销终止类与连接/超时/取消等非终止类。
- Windows 专有端口在 POSIX 覆盖率车道外由条件原生测试/Windows CI 覆盖；未运行的 Windows B/C 部署、真实远端凭据、完整 DSH Host 制品和跨版本组合不得由本地/共享逻辑结果外推。S6-5 本地阶段退出结果与正式验收分开记录，保持 `certification: false`；后续映射见 [S6-6 关闭复核](../reports/2026-12-25-stage-6-distribution-certification-closure.md)。

## 兼容性与限制

根包公开入口、DSH 兼容范围、默认关闭状态与既有存储格式保持不变；S6-5 关闭不宣布正式产品认证。S6-6 的双完整制品、packed 安全、能力注册表认证矩阵和 41 条后续映射仍为 `NOT_RUN` 责任；Windows 原生 B/C、真实远端凭据和完整发行包认证未由本地共享逻辑结果代替。

## 代码与验证入口

- [S6-5 实施计划](../plans/completed/2026-12-20-stage-6-features-remote-plan.md)（范围、依赖、PRE 与门禁）
- [验证门禁](../development/verification-gates.md)（`features-s65` 覆盖率专项与三平台 CI）
- [S6-4 生命周期与装配](./lifecycle-composition.md)（本页依赖的 ManagedHost/Authority 准入与 Host 绑定）
- 实现与证据入口：[`tests/contracts/features-*.spec.ts`](../../tests/contracts/features-files.spec.ts)、[`tests/integration/features-*.integration.spec.ts`](../../tests/integration/features-composition.integration.spec.ts)、[`tests/integration/adapters-*.integration.spec.ts`](../../tests/integration/adapters-ssh.integration.spec.ts)。
