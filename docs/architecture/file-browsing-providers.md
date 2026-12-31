---
schema: 1
id: arch-file-browsing-providers
type: architecture
status: current
lang: zh
date: 2027-01-01
---

# 架构：Files 浏览提供方（本地 + SSH 远端）

## 职责与边界

Files 页签的根切换器把“当前浏览的目录树”抽象为 `WorkspaceFilesProvider`。主根由上游原生 Files 树绘制；每个本地附加根与每个已登记的 SSH 远端绑定各由一个 provider 实例接管同一面板区域。远端与本地共用同一棵 fork 树（`src/client/files-tree/`），共用接管、展开/滚动记忆与失效路径；远端不引入独立渲染器。

边界：本架构只负责浏览、预览、搜索与下载的呈现和传输；授权由 Registry 与 scope 拥有，远端执行侧不变量归[SSH 远端合同](../contracts/remote-environments.md)，Files 行为不变量归[Files 浏览合同](../contracts/files-browsing.md)。

## 组件与依赖

```text
宿主进程（node）                                浏览器（client bundle）
┌──────────────────────────────┐             ┌──────────────────────────────────┐
│ RemoteFilesService           │             │ RootSwitcher（files.actions 占位）│
│  ├─ list（名额/期限/双准入）  │             │  ├─ remotes.list 发现（代际+中止）│
│  └─ waitForAuthorizationChange│◄── RPC ────┤  ├─ FilesRootSelection 联合       │
│     （元数据租约，16 并发封顶）│ PANEL_CHANNEL│  └─ selectedProvider（一槽缓存）  │
│        │                      │             │        │                          │
│        ▼                      │             │ resolver 单点 switch              │
│ SshEnvironmentManager        │             │  ├─ local 工厂 → workspaceFiles   │
│  └─ openFilesSftp（8 通道封顶）│             │  └─ ssh 工厂   → remoteFiles      │
│        │                      │             │        │                          │
│        ▼                      │             │ 同一棵 fork FilesPane/TreeView    │
│ SftpClient（ssh -s … sftp）   │             │（接管 body；门户+失效同一套）     │
└──────────────────────────────┘             └──────────────────────────────────┘
```

| 组件 | 源码 | 职责 |
| --- | --- | --- |
| 树与接管 | `src/client/files-tree/` | RootSwitcher、FilesPane、provider 选择、展开/滚动记忆 |
| 本地 provider | `src/client/files-tree/providers/local.ts`、`src/workspace-files.ts` | `workspaceFiles.list` / `changes` |
| 远端 provider | `src/client/files-tree/providers/ssh.ts`、`src/remote/files-service.ts` | `remoteFiles.list`、租约、搜索/下载/预览端口 |
| 远端契约 | `src/remote/files-contract.ts` | 严格 schema、预算、固定错误码 |
| 预览 Viewer | `src/client/file-preview/` | 不透明资源地址、只读渲染 |
| 宿主通道 | `src/remote/panel-contract.ts`、`src/contract.ts` | 面板 RPC 与响应形状 |
| 受管远端 Files 面板 | `src/production/managed-remote-panel.ts` | 受监督入口下既有 remotes 查询和七个冻结 remoteFiles/remotes 端点：挂载管理行且受管来源活跃才受理，按请求自身 sessionId 解析原会话来源 OriginRef 与独立预算，应答复审 wire 形态后成帧 |

依赖方向全部向内：provider 只依赖线端口与身份；RootSwitcher 只依赖选择与 surface；宿主侧只依赖 RPC 契约与环境管理器。`remoteFiles` 席位缺失时 ssh 工厂为 `undefined`，远端行仍出现但不可选——与本地附加根不可挂载时同一降级形状。

## 数据流与生命周期

**身份。** 节点身份是 `RootRef`（`primary` / `additional` / `remote`）+ 根相对路径，再按 Session、页签/面板与授权代次键控。显示路径、远端拼写与 `user@host:port/path` 只是元数据；`providerKey` 由 ref + incarnation + sessionId 导出，同一 environmentId/rootId 的两次授权产生不同 key。

**本地附加根。** 选择 `kind:'additional'` → local 工厂 → 接管 FilesPane → `workspaceFiles.list`；watch 通过 `workspaceFiles.changes` 推送到目录节点。切回主根恢复原生视图。

**受监督 Web 的目录。** 只有安装要求包含 `files` 时才挂载[目录适配器](../../src/production/managed-directory.ts)，包装已安装的 `workspaceFiles.list` 和 `changes`。缺少该要求时保留上游入口。挂载后准入失败即拒绝。管理视图只选择成员，原会话与相对分量再经本组合的 Files 读取及交付准入。每次调用限定到该根和目录对象，上游服务在独立只读上下文中生成列表与监听帧。登记版本变化会终止订阅，空闲时另做定期复核。缺少准入、路径含歧义或对象身份无法核实时拒绝。详情见[本地 Files 边界](../contracts/files-browsing.md)与[隔离回环对照](../../tests/engineering/host-worktree/directory.mjs)。

受管读取器在独立的同级 Context 内构造已安装的 LocalFileSystem，供受限读取方法使用该版本初始化的 files 服务。共享 fs 保持原状，构造失败、挂载失败及正常结束均释放两个私有 Context。

**监听与限额。** 目录链接的拼写与规范目标都要通过边界检查。文件监听在同一会话与登记代次内按原对象身份复核，允许原地写入，替换对象或撤根终止订阅。上游目录展示的截断与私有端口的枚举预算分别生效，枚举超限返回 `workspace-file/too-large`。见[原生与受管对照](../../tests/engineering/host-worktree/watch.mjs)。

**受监督 Web 的文件。** `stat`、`read` 和 `readBytes` 通过相同的会话与根选择流程。原服务解释页码、字节窗口与关联文件，授权范围内的正文和字节仅来自受管 Files 端口。上游只读上下文使用已准入的数据，不再次按路径打开正文。文件身份与范围进入操作摘要。关联读取先核对基准文件，解析出的目标独立准入。基准文件与目标须保持同根、同登记代次。上游完成最终定位后，两者再次分别准入，并在返回前同步核对原始根、文件身份与版本。该复核只能否决交付，不能提供跨文件原子快照。见[晚失效对照](../../tests/engineering/host-worktree/late-related.mjs)。撤根、换物或退役时拒绝交付，见[预览对照](../../tests/engineering/host-worktree/preview.mjs)。

**本地文件错误。** 已准入的普通目录经两轮属性核验后返回 `workspace-file/not-regular-file`。直接读取的编码错误、整份文本超过端口上限、字节窗口终点超过端口上限，分别按确切原因返回 `workspace-file/not-text` 或 `workspace-file/too-large`。文本先由端口限量读取整份，再由上游分页，短页不能绕过整份预算。路径未解析时，端口的 `not-found` 也可能来自指向边界外的悬空链接，文件接口仍以 `workspace-file/outside-workspace` 拒绝，不补读。见[三方对照](../../tests/engineering/host-worktree/errors.mjs)。

[本地 provider](../../src/client/files-tree/providers/local.ts) 与[预览定位](../../src/client/files-tree/locate.ts)先判断原始前缀。盘符后接分隔符、双正斜杠或双反斜杠开头的 Windows 路径允许后续混合分隔符并忽略大小写。单个正斜杠后的反斜杠属于 POSIX 首段名称。子项、搜索结果、偏好键、行菜单和外部打开保留这些字符，参见[客户端回归](../../tests/client-files-provider.spec.ts)。

[本地 Files 引擎](../../packages/features/src/internal/files-local.ts)按会话平台拼接根和解析关联路径。当前宿主的 `fileAddressFor` 把反斜杠统一转为正斜杠。遇到含反斜杠的 POSIX 路径，客户端禁用该行的 Viewer 打开，引擎的 `openTarget` 返回 `capability-missing`，避免向 Viewer 传递其他文件的地址。其他路径仍以省略 cwd 的宿主地址查询 Viewer。见[真实目录回归](../../tests/integration/features-files.integration.spec.ts)。

**本地附加根搜索。** Files 页与预览导航器的本地搜索走插件自己的 `search` 面板端点，而不是原生搜索面：请求携带 Registry `rootId`；Host 从 live Session 派生主根（`resolvePanelPrimaryRoot`），刷新 Registry 后按 `rootId` 找到当前 `available` 根，再在该次操作的有序准入内调用 `workspaceFiles.search`，返回 `truncated` / `incomplete`。搜索状态按 `(tab, root)`（Files）与 `(pane, root)`（预览导航器）分别归属；同一路径但不同 rootId 的搜索不共享状态。

**SSH 远端根。** 选择 `kind:'remote'` → 校验 `remotes.list` 仍存在同 rootId 且 incarnation 一致 → ssh 工厂 → `observeAuthority` 租约循环 → `remoteFiles.list`。宿主侧顺序为：名额 → 双重 admit → 打开 SFTP → 探测根/祖先/目标 → `readdirBounded` → 终 admit → 响应。

**租约。** `remotes.waitForAuthorizationChange` 是授权元数据租约，不是文件监视：请求体只有 `{sessionId, environmentId, rootId, authorization}`，成功为 `{unchanged:true}`；等待窗口 15 秒，首次/通知/最终准入各 4 秒。租约存活期不产生 OPENDIR、stat 或轮询。

**终点。** 面板隐藏/页签关闭立即结束远端接管（`retainHiddenLevels:false`，不保留列举、展开或滚动）；租约以授权类错误码终结时中止并遗忘该 provider，回退主根并刷新远端列表；会话切换/卸载合并中止信号。

**预览/搜索/下载。** 三者是 provider 的可选端口，分别由 `filePreview`、`fileSearch`、`fileDownload` 断言与端点提示控制。预览使用不透明资源地址；搜索在 owned SFTP 通道上有界 DFS；下载是拉式分帧传输，客户端按偏移/长度与 sha256 校验后才产出 `Blob`。

**受管来源的远端私有准入（`packages/features`）。** `RemoteFilesEngine` 为受管（installed/supervised）Files 来源保留的私有层，不是公共协议；普通入口行为不变。每个 `files.remote.*` 操作在进入 gate 前绑定一个仅本操作可见的准入回调（`admit`/`verify`/`deliver`），它只携带 gate 复核过的原 `OriginRef` 与会话一致性字段（`sessionId`、`environmentId`、`rootId`、`authorization`、`purpose`）——不携带 `FeatureScope`、`Admission` 或解析出的 origin 副本。

远端列举、搜索、下载、取消下载、打开预览和等待授权变化在首次 `await` 前只采集实际使用的字段。单参数和双参数调用均保留不可枚举的输入字段、原始 `origin` 引用和会话校验。显式传入第二个预算参数时，期限取自该预算，不读取 `input.budget`。独立的 `input.signal` 仍可取消请求。搜索从根开始，不读取 `relativePath`，路径组件沿用原校验，排除列表先复制再校验。

受信 gate 请求通过 `argsHash`（完整请求去除授权令牌后的摘要）与 `limitsHash`（期限摘要）绑定，执行端请求由同一组采集值生成，任何准入后的调用方改写都不能使实际请求偏离准入摘要。`admit` 是实际 I/O 前的实质核验，且仅当调用方自己出示原 `OriginRef` 时才把 gate 复核的 origin 传给真实授权器，缓存 scope 或解析副本不能代替原件；`deliver` 是交付前的第二次核验，要求新 grant 的 `metadataKey` 与本操作首次准入绑定的 grant 完全一致并重新断言 binding；下载在每一帧与提交帧之间同样经此复核，取消也先核验再发 `downloadCancel` 且只在自有 `transferId` 上清理。会话丢失/替换、binding 或 incarnation 变化、grant 到期分别以 `session-unavailable`/`binding-changed`/固定码拒绝；已取回的字节与新建的预览资源在交付失败时丢弃或过期，绝不借用前次授权。`waitForAuthorizationChange` 仍是元数据租约：初验、通知触发的复验与最终核验都走真实授权器，租约存活期不做任何远端 I/O。预览资源记录绑定打开时的原 OriginRef 与会话字段，`readPreview`/`previewDestination(s)` 的每次核验都以记录字段连同 gate 复核的 origin 送入授权器。未安装 `remote`/`authorization` 端口时各操作保持 `provider-unavailable`；受管面板、原会话接入与部署证明属后续装配，此层不开放。

**受管远端浏览。** [命令通道](../../src/command.ts)注册时固定受监督 Host 和面板实例。面板缺失、被替换或 Host 已退役时拒绝请求，禁止回退旧 Registry。受监督入口下的 `remotes` 查询和七个冻结端点（remoteFiles.list/read/search/downloadStart/downloadNext/downloadCancel 与 remotes.waitForAuthorizationChange）由[私有面板适配器](../../src/production/managed-remote-panel.ts)服务：仅当该面板挂到 `startup.management.remoteFiles` 且装配方注入的窄受管回调集 `ManagedRemoteFiles` 活跃时受理。请求先按冻结 schema 解码，再按自身 `sessionId` 经[根会话核验](../../src/production/root-gate.ts)解析出原始活会话的来源 OriginRef；只有该引用、已解码请求与当次有界预算越过来源边界——适配器不构造 grant、Admission、scope 或部署拼写，也不查询兼容 Registry。每次异步应答前后复核挂载行、原 Authority/Host/连接、来源存活性、会话核验与预算；应答再按冻结 wire 形态复审后才成帧，read 与 downloadNext 以元数据加单个 `bytes` attachment 交付，downloadNext 另校验帧 offset 与请求一致。整文件冒充分帧、超界帧与未知错误一律固定码拒绝。

面板按[远端失败分类](../contracts/remote-environments.md)保留首次中止原因。预算定时器触发或单调时钟达到截止点均算 `timeout`；两者之前的调用方撤销算 `cancelled`，即使来源在预算到期后才返回也不改判。面板不依据调用方提供的中止理由分类，请求结束时移除分类监听。

**受监督来源映射。** [native](../../src/production/native.ts) 从同一次 `supervisedFiles` 返回值分离可选的 `remote`，交给[私有适配器](../../src/production/managed-remote-source.ts)。[launcher](../../src/production/launcher.ts) 仅在有该来源时挂载受管远端面板，交给安装方的 Files 仍限本地。缺槽时不挂载，来源失效或 `current()` 抛错时以 `provider-unavailable` 拒绝，复核不重读来源以改判首因，已记录的在途中断优先；普通 Files、客户端与旧 Registry 均不补位。原会话引用与预算单独传入，严格解码后的会话必须与原引用一致。浏览授权摘要原样传递，不能替代业务授权与部署证明。见[离线适配与拒绝测试](../../tests/contracts/managed-remote-source.spec.ts)。

[生产运行时](../../src/production/runtime.ts)默认关闭受管远端读取。仅 Enhanced 可从[安装管理方](./managed-installation.md)取得绑定当前 Profile 和部署版本的显式开启、风险确认、清单及隔离只读连接库。[运行期复核](../../src/production/managed-remote-runtime.ts)检查原文件与沙箱实例、工具守卫和启动时的 SSH 依赖，失配即撤销该代输入。安装方撤回或换代时中止在途操作，迟到结果不得交付。仅允许单端列举和搜索，不迁移个人数据，不注册远端工具。受管搜索在每次列举目录和读取忽略文件前复核私有来源，失效即终止遍历。

| 冻结端点 | 受管适配与限制 |
| --- | --- |
| remotes | 发现与等待回调须成对可用。仅接收会话标识，按原会话工作区核对主根。仅交付就绪的只读视图，限单个已登记根的环境和根标识、绝对路径、平台、只读能力、Owner 核验的浏览摘要和可选搜索提示。额外字段或权限一律拒绝。 |
| list | 透传环境、根和 POSIX 相对路径，空串表示根，不进行本地路径转换。 |
| search | 仅根内搜索，透传环境、根、查询、排除路径、隐藏项和 Git 忽略设置。 |
| read | `openPreview` 返回不透明资源，`readPreview` 消费资源。缺受管的一次读取与资源回收路径，不能绕过独立预览授权。 |
| downloadStart | `remote.download` 内部持有传输，未向面板交付可继续使用的传输标识。 |
| downloadNext | 同一方法返回整文件，未提供按 offset 取帧和最终提交帧的业务入口。 |
| downloadCancel | `remote.downloadCancel` 接受传输标识，缺受管派发及与本面板启动的传输对应的归属证据。 |
| waitForAuthorizationChange | 沿原会话与租约预算派发到配对的元数据等待回调，取消信号随预算传递。冻结成功应答只容许 `unchanged: true`，变更结果不能作为成功交付。 |

## 失败与安全边界

- 浏览器 bundle 不含 `src/remote/*` 传输代码；唯一远端面是面板通道上的严格 RPC。
- 仅授权类错误码终结 provider：`provider-unavailable`、`capability-unsupported`、`session-unavailable`、`root-unregistered`、`root-identity-changed`、`binding-changed`、`environment-changed`。`permission-denied`、`resource-budget`、`connection-failed`、`timeout`、`cancelled`、`invalid-listing` 是行内或单请求错误，树保持 ready。
- 列举载荷双重限界（条目数 + 序列化字节）；传输层异常折叠为固定码；POSIX 名字逐字节透传，非法 UTF-8/重名/越界名直接 `invalid-listing`。
- 根探测先 `lstat` 拒绝符号链接置换，`realpath` 前后各一次祖先校验；段级 `lstat` 先于 `realpath`。
- 绑定断言是部署断言，不是运行时证明：`directoryListing:'stable-path'` 保护的是目标文件名/对象映射、全部祖先、挂载、符号链接与硬链接来源，而不只是“路径拼写稳定”；`filePreview` / `fileSearch` / `fileDownload` 各自独立，不从彼此继承。SFTP v3 没有 inode/fd-bound 或 ABA 防护，同名真实目录在两次操作之间被替换时仍可能被访问；`stable-path` 由部署方承担这部分保证。
- 授权不落盘：浏览令牌只存于会话内 RPC 与内存选择；菜单与 header 只展示 `rootId · 环境名 · 路径`。
- 受管分支只认装配方挂载的面板对象与活跃受管来源：缺受管来源、克隆或跨会话来源引用、旧 Registry、过期答复与整文件冒充分帧均按固定词表拒绝。

## 兼容性与限制

- 本地附加根浏览要求宿主暴露对应的 Files 结构；`data-*` 钩子失效时静默退化，不伪造原生控件。旧迁移审查引用的已归档架构 §7 不再作为当前依据；`data-files-page` 与接管判定以本文和 Files 合同为准。
- 远端浏览要求宿主在 SSH 支持矩阵内并签发 `directoryListing`；更早宿主或缺失席位时远端行不可选。
- 预览/搜索/下载分别要求对应端点提示（`sftp-binary-v1` / `sftp-search-v1` / `sftp-download-v1`）与客户端能力；缺一即不渲染入口。
- 第三方插件以 `priority:"extension"` 接管整个 Files 页时，根切换器与附加根浏览不可用，并弹一次官方 info 级瞬时提示；接管解除后可再次提示，根管理仍可从侧栏与 `/workspace-folders` 完成。
- 接管期间原生 Cmd+P 仍聚焦被隐藏的原生搜索框，不应当作附加根搜索入口；原生刷新快捷键只刷新原生树，插件页头刷新按钮才刷新接管树。
- 搜索结果当前行只标记、不自动滚动；预览记录按 `(pane, root)` 保存，与 Files 页的 `(tab, root)` 分开。
- 远端预览只读，无编辑、写回、watch、轮询、diff、LSP 或 open-in-app；原生保存移交不可逆。

## 代码与验证入口

- 实现：`src/client/files-tree/`、`src/client/file-preview/`、`src/workspace-files.ts`、`src/remote/files-service.ts`、`src/remote/files-contract.ts`、`src/remote/files-search.ts`、`src/remote/transfer.ts`、`src/remote/panel-contract.ts`、`src/production/managed-remote-panel.ts`。受管来源私有准入：`packages/features/src/files.ts`、`packages/features/src/internal/files-remote.ts`、`packages/features/src/internal/files-runtime.ts`。
- 测试：`tests/client-files.spec.tsx`、`tests/client-files-provider.spec.ts`、`tests/client-remote-files-client.spec.ts`、`tests/client-remote-file-preview.spec.ts`、`tests/client-remote-row-menu.spec.ts`、`tests/remote-files-service.spec.ts`、`tests/remote-files-search.spec.ts`、`tests/remote-file-preview-contract.spec.ts`、`tests/remote-protocol.spec.ts`、`tests/static-ssh-imports.spec.ts`、`tests/contracts/managed-remote-panel.spec.ts`、`tests/contracts/features-files.spec.ts`。
- 门禁：`pnpm test`、`pnpm typecheck`、`pnpm pack:check`、`pnpm docs:check`。

相关文档：[Files 浏览合同](../contracts/files-browsing.md)、[SSH 远端架构](./remote-environments.md)、[远端预览架构](./remote-file-preview.md)、[ADR-0052](../decisions/ADR-0052-provider-file-browsing.md)、[ADR-0053](../decisions/ADR-0053-provider-remote-file-preview.md)、[ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md)、[ADR-0055](../decisions/ADR-0055-merged-workspace-file-opt-ins.md)。
