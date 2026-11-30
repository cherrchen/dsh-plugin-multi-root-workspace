# 架构文档：Files 标签页的文件浏览 Provider（本地 + SSH 远端）

> 状态：**已实现**。Provider 化的目录浏览见 [ADR-0052](../decisions/ADR-0052-provider-file-browsing.md) 与[实施计划](../plans/completed/2026-11-24-provider-remote-file-tree.md)；远端预览见 [ADR-0053 扩展](remote-file-preview.md) 与[实施计划](../plans/completed/2026-11-27-provider-remote-file-preview.md)，随 `v0.1.25-beta.2` 发版；签发范围随 `v0.1.25-beta.3` 扩至完整 SSH 支持矩阵；远端行菜单、有界下载与根内搜索（ADR-0054）随 `v0.1.25-beta.4` 发版。
> 相关文档：宿主侧 RPC 契约与服务的实现细节见 ADR-0052 与本文件 §6；用户配置见 [SSH 远端环境使用指南](../guide/user/ssh-remote-environments.md)；Fields 树 fork 的上游对齐职责见 [FORK.md](../../src/client/files-tree/FORK.md)。

## 1. 总览

Files 标签页的根切换器（`RootSwitcher`）把「当前浏览的目录树」抽象为 `WorkspaceFilesProvider`。主根由上游原生 Files 树绘制；每个附加本地根与每个已登记的 SSH 远端绑定各由一个 provider 实例接管同一面板区域。远端与本地共用同一棵 fork 树（`files-tree/`），共用接管（takeover）、展开/滚动记忆与失效路径——远端不引入独立渲染器，浏览器 bundle 不 import 任何 SSH 代码。

```text
宿主进程（node）                                浏览器（client bundle）
┌──────────────────────────────┐             ┌──────────────────────────────────┐
│ RemoteFilesService           │             │ RootSwitcher（files.actions 占位）│
│  ├─ list（名额/期限/双重准入）│             │  ├─ remotes.list 发现（每代一       │
│  └─ waitForAuthorizationChange│◄── RPC ────┤  │   AbortController，替换即中止） │
│     （元数据租约，16 并发封顶）│ PANEL_CHANNEL│  ├─ FilesRootSelection 联合        │
│        │                      │             │  │   {kind:'additional'|'remote'} │
│        ▼                      │             │  └─ selectedProvider（一槽缓存）   │
│ SshEnvironmentManager        │             │        │                          │
│  └─ openFilesSftp（8 通道封顶）│             │        ▼                          │
│        │                      │             │ resolver 单点 switch              │
│        ▼                      │             │  ├─ local 工厂 → WorkspaceFiles   │
│ SftpClient（ssh -s … sftp）   │             │  │   Provider（workspaceFiles RPC）│
│  └─ readdirBounded/realpath/  │             │  └─ ssh 工厂   → WorkspaceFiles   │
│     lstat（严格帧解析）        │             │      Provider（remoteFiles RPC）  │
└──────────────────────────────┘             │        │                          │
                                             │        ▼                          │
                                             │ 同一棵 fork FilesPane/TreeView    │
                                             │（接管面板 body；门户+失效同一套） │
                                             └──────────────────────────────────┘
```

## 2. 组件依赖

```text
client.apply（src/client/index.ts）
  └─ createFilesTreeSeats(ctx, {panel, remoteFiles, preferences})
       ├─ store / inject ──► slots 注册（files.actions / document.actions）
       ├─ lazyFilesRemote ─► ctx.get('remote' | 'remote.workspaceFiles')   ← 本地 provider 的线端口
       └─ remoteFiles ─────► createRemoteFilesClient(connectionHandle)      ← SSH provider 的线端口
  └─ FilesActionsOccupant ─► createFilesTreeSurface(props, t, seats)
       └─ resolver.resolveWorkspaceFilesProvider(selection, {local, ssh})
            ├─ providers/local.ts   listDirectory → workspaceFiles.list / changes
            └─ providers/ssh.ts     listDirectory → remoteFiles.list
```

依赖方向全部向内：provider 只依赖「线端口 + 身份」，`RootSwitcher` 只依赖「选择 + surface」，宿主侧只依赖「RPC 契约 + 环境管理器」。`remoteFiles` 席位缺省（无 Connection）时 `ssh` 工厂为 `undefined`，远端行仍出现在菜单但不可选——与本地附加根在 tree 不可挂载时同一降级形状。

## 3. 资源 vs 身份 vs 权威 vs 传输

| 概念 | 拼写 | 语义 |
| --- | --- | --- |
| 资源（resource） | `/mrfw` 树内的相对路径（provider 的 `treeRoot` 下） | 只是键：定位树节点与 RPC `relativePath`，不带权限 |
| 身份（identity） | `{sessionId, environmentId, rootId}` + `incarnation`（浏览令牌） | 一次「绑定 + 登记 + 令牌铸造」的唯一化；令牌是对实时身份四元组（存储 epoch、授予登记、绑定摘要、环境摘要）的普通 SHA-256 —— 不是 HMAC、bearer token 或独立的授权证明 |
| 权威（authority） | 宿主 `RemoteFilesService` 的双重 `admit` | 每次 list 在 SSH I/O 之前与返回字节之前各做一次准入；比对令牌散列与代际 |
| 传输（transport） | `SftpClient`（`ssh -s <alias> sftp`） | 只承载帧协议；不携带、也不推导权限 |

选择（`FilesRootSelection`）携带 ref + incarnation + path + view 四类字段：展示元数据与身份字段分开存放，展示字段从不充当身份。`providerKey` 由 ref + incarnation + sessionId 导出——同一 environmentId/rootId 的两次授权产生不同 providerKey，旧缓存与旧回调天然失配。

## 4. 能力矩阵

| 能力 | local provider | ssh provider |
| --- | --- | --- |
| `treeRoot` | 根绝对路径 | `/mrfw`（虚拟前缀；资源经 `validRemoteRelativePath` 还原为相对路径） |
| `listDirectory` | `workspaceFiles.list` | `remoteFiles.list` RPC |
| `watch` | `workspaceFiles.changes` 流 | **无**（见 §6 元数据租约） |
| `search` | 宿主搜索席位（可用时） | **条件性**（ADR-0054 P5/P6）：仅当实时端点视图提示 `sftp-search-v1` 且 `RemoteFilesClient.search` 存在时挂出共享搜索口，经 `remoteFiles.search` RPC；无席位结构（rc.1）或无提示时无搜索端口 |
| `preview` / 打开文件 | `sidebarRight.openResourceIn` | **条件性**（ADR-0053 P6）：仅当实时端点视图仍提示 `sftp-binary-v1` 且预览安装存在时挂出 preview port，经 `createRemotePreviewPort` 打开插件 Viewer；否则文件行惰性。打开目的地为判别联合（ADR-0054 P3）：默认/`replaceTab` 走 Navigator 原位替换；`destination:'sidebar'/'float'` 行经 `sidebarRight.openResourceIn` 的宿主目的地，float 另要求宿主 `float`/`dock` 控制器在位 |
| `menu` / context menu | 宿主菜单注册表 | **条件性**（ADR-0054 P2）：专用 `'mrfw-remote-file'` target 挂同一 `useContextMenu` 触发器（`installRemoteRowMenus`，仅含结构化远端引用，无绝对路径）；无 `contextMenus` 服务时行菜单缺省；文件行的下载项另叠加 §13 的全部前置（hint + `client.download` + `fileActions` + sha256） |
| `openInApp` | 有（真实路径） | **无**（`rootResource` 无适配器即不渲染，无 triggerPath 兜底） |
| `joinChild` | 平台 join | `` `${parent}/${name}` ``（POSIX 语义） |
| `retainHiddenLevels` | 保留本地页签既有驻留行为 | `false`——隐藏即结束接管，重挂时重新准入和列举 |

## 5. 时序

### 5.1 本地附加根（既有路径）

```text
用户点击菜单行「payments」
  → selectRoot(selection{kind:'additional'})            会话作用域快照，按 tabId 键控
  → selectedProvider: resolveWorkspaceFilesProvider      local 工厂，providerKey=root ref
  → takeover effect（key+signal 校验一致才接管）
  → FilesPane 门户进 data-files-body；DirectoryNode.load → workspaceFiles.list
  → watch: changes 流 push change → 目录节点增量刷新
```

### 5.2 SSH 远端根

```text
打开菜单 → refreshRemotes: remotes.list（代际+中止守卫）
  → remoteRootSelection(endpoint): 仅 registered+read+有 browseAuthorization 才可产选择
用户点击「out · Build Box (device) · /srv/root · SSH」
  → selectRoot(selection{kind:'remote', ref:{environmentId,rootId}, incarnation})
  → selectedProvider: 先校验当前 remotes 视图仍存在同 rootId 且
       remoteRootSelection(endpoint)?.incarnation === selected.incarnation（新鲜证明）
       否则不落 providerCache、立刻 key 化 invalidateNow + 回退 primary（不自动升级）
  → ssh 工厂造 provider（remoteFiles 席位缺失 → 无 provider）
  → observeAuthority 租约循环（takeover.signal + AbortController 合并信号）
       └─ RPC remotes.waitForAuthorizationChange{…, authorization:incarnation}
  → DirectoryNode.load → provider.listDirectory
       └─ remoteFiles.list{sessionId,environmentId,rootId,relativePath,authorization}
            宿主侧：名额 → 双重 admit → 打开 SFTP → probe(root/祖先/目标)
            → readdirBounded → 终 admit → 响应
  → 失配时（令牌重铸/绑定变更/连接丢失）wait 以固定错误码终结
       → invalidateNow(owner,key) 校验仍为当前接管后中止+遗忘并回退 primary
```

浏览器侧的 `RemoteFilesClient` 对 `remoteFiles.list` 维持一个同 Host 上限（4）一致的本地 FIFO 名额。它不改变 Host「零排队、超额即拒」的契约，而是避免同一棵树的一次刷新把超出名额的兄弟目录直接打成 `resource-budget`；排队期间可被取消且从未到达 RPC，开始后沿用调用者信号。已取消的在途 RPC 可能先于 Host 后台清理返回，因此 `resource-budget` 在首次获得名额后 12 秒内可以重试。预算覆盖退避和重新排队，过期时从队列退出，发出重试前再次检查截止时间。退避期间持有本地名额，结束后按 FIFO 重新排队。发出的 RPC 沿用调用者信号及 Host 的单次期限。授权租约 `wait` 有自己的 16 并发预算，不经过该列举名额。Host 在释放名额或完成服务卸载前等待已启动的通知重查收尾。成功响应要求收尾后的新一次有序准入通过，且通道仍存活。调用方取消时仍可提前返回。

### 5.3 失效错误码的处理二分

仅授权类错误码终结 provider：`provider-unavailable`、`capability-unsupported`、`session-unavailable`、`root-unregistered`、`root-identity-changed`、`binding-changed`、`environment-changed`。**不**失效： `permission-denied`（目录级 FS 语义，行内错误）、`resource-budget`、`connection-failed`、`timeout`、`cancelled`、`invalid-listing`（单请求错误，树保持 ready）。

## 6. 元数据租约（不是文件监视）

`remotes.waitForAuthorizationChange` 是**授权元数据租约**，不是文件系统监视：请求体只有 `{sessionId, environmentId, rootId, authorization}`（`remoteFilesListRequest` 去掉 `relativePath`），成功响应为 `{unchanged:true}`。宿主侧行为：

- 独立并发上限 16、零排队（超额即 `resource-budget`）；等待通知的窗口为 15 秒，首次、通知及最终准入分别有 4 秒的响应预算。
- 租约内对 `onRemoteChange` 通知做 dirty 合并重准入；释放前 `await Promise.allSettled(pending)`——取消的租约在其底层准入真正落地前**不释放名额**，连续取消+重投无法绕过上限。
- 仅在新的最终 `admit` 仍成立时返回 `{unchanged:true}`；准入失效或预算耗尽时以固定错误码终结租约。租约不探测 SSH 连接或远端文件。
- 客户端在 takeover 存活期间循环续租（每次单独请求）；隐藏页签、关面板、卸载、会话切换都合并进中止信号立即放租。**租约存活期不产生任何远端 I/O**——无 OPENDIR、无 stat、无轮询。

## 7. 生命周期

```text
select ──► provider 创建（一槽缓存 {key,provider}）
   │          │ fresh 证明失败 → 不落缓存，key 化 invalidateNow
   ▼          ▼
接管 FilesPane（owner=occupant, providerKey）
   │ observeAuthority 租约循环存活
   ▼
三类终点：
  ① 面板隐藏/页签关闭 → 立即结束远端接管，不保留列举结果、展开或滚动位置
     （retainHiddenLevels:false；未关闭的页签可保留选择，同代次重挂也重新列举）
  ② 租约终结（授权类错误码）→ 中止+遗忘该 provider 的桶/搜索/记忆（同页签其他根的搜索记录保留），回退 primary + refreshRemotes
  ③ 会话切换/组件卸载 → 合并中止信号触发，remoteDiscovery 中止，无全局可变态残留
```

本地接管沿用原有驻留语义（`retainHiddenLevels` 不设）；远端由 provider 显式声明生命周期策略，核心 UI 不做环境特判。

## 8. 有界安全姿态

- **浏览器零 SSH**：client bundle 不含 `src/remote/*` 传输代码；唯一的远端面是 `PANEL_CHANNEL` 上两条 RPC（`remoteFiles.list`、`remotes.waitForAuthorizationChange`），全部经严格 schema 解析。
- **固定错误码词表**：17 个稳定码；传输层任何异常折叠为固定码，绝不向 UI 透传原始 SSH 文本；listing 载荷双重限界（条目数 + 序列化字节）。
- **字面路径保真**：POSIX 名字逐字节透传（空格、Unicode、字面反斜杠均是合法段）；`readdirBounded` 对非法 UTF-8、重名、越界名直接 `invalid-listing`，预算触顶返回前缀而非挑短名。删除目录后的子树清理也使用当前 provider 的 `joinChild` 拼键，绝不把末尾字面反斜杠重新解释成分隔符。
- **身份探测**：`probe` 每次先对 root 做 `lstat`（拒绝符号链接置换，不跟随），`realpath` 前后各一次规范祖先校验；段级 `lstat` 先于 `realpath`。
- **部署断言非运行时证明**：绑定的 `directoryListing:'stable-path'` 要求浏览期间不可信进程无法替换根、祖先或根下目录，也无法改变挂载或符号链接解析。Host 清单校验权威；GUI 在添加/编辑绑定引导与快捷能力菜单中把它与预览、搜索、下载合并成一个默认关闭的「工作区文件功能」开关，一次写入四项断言（[ADR-0055](../decisions/ADR-0055-merged-workspace-file-opt-ins.md)）。Helper transport 不使用 Helper 原生 `listDir`；登记在 object probe 之外追加独立的 SFTP v3 路径 probe，浏览授权只覆盖 list-only 浏览，不改变 exec/copy 的 object 授权域。
- **授权不落盘**：浏览令牌仅存于会话内 RPC 与内存选择；菜单与 header 只展示 `rootId · 环境名 · 路径`，不展示凭据或 `target` URI。

## 9. 面板适配与搜索偏好

本地 provider 的搜索席位按能力探测（`search` 方法存在时接线 `useSearchState`），菜单/打开方式沿用宿主注册表；`searchSeat` 仅在选中 provider 声明 `search` 时暴露，搜索 key 只在能力/记录匹配期有效。远端 provider 同样条件性挂出 `search`、`preview` 与 `rowMenu` 端口——搜索口的实时端点提示见 §12，菜单条目在解析时重新核实当前授权视图（§11），同一面板代码对缺失端口仍走「无搜索」分支。会话切换 mint 新 inject 产物，选择不跨会话泄漏；owner 死亡由接管文档观察者清扫（仅匹配 owner/key）。

## 10. 远端预览扩展（ADR-0053）

远端预览通过可选的 `WorkspaceFilesProvider.preview` 端口路由到插件自有 Viewer；Viewer 的 Folder Navigator 复用 `FilesPane`。预览扩展不引入文件监视或内容长流。合同、授权与支持范围见[远端预览架构](remote-file-preview.md)。

## 11. 远端行菜单与目的地扩展（ADR-0054）

远端行菜单经宿主 `contextMenus` 注册表上的专用 `'mrfw-remote-file'` target 实现：capture 的 target 值只含结构化远端引用（`sessionId`/`environmentId`/`rootId`/授权 incarnation/`relativePath`/`rowKind`），registry 原样透传。解析动作时以有界的新鲜 `remotes.list` 复核端点仍为 `registered`、`read` 且授权一致，随后只复制服务端通告的绝对 `endpoint.path` 与行相对路径的字面拼接——绝不合成或解析本地路径。动作顺序：侧栏打开（活预览路由）、浮窗打开（宿主 `float`/`dock` 在位时）、复制路径（目录行仅复制）。宿主注册表或菜单绑定缺失时行保持完全惰性。决策见 [ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md)，下载项见 §13。

## 12. 远端工作区搜索（ADR-0054 P5/P6）

`fileSearch:'stable-path'` 是独立的默认关闭绑定断言（要求 `read`+`directoryListing`，不从预览继承）；端点视图仅在已签发 `browseAuthorization` 且断言生效时通告 `search:'sftp-search-v1'`。Host 侧 `remoteFiles.search` 走 `purpose:'search'` 的独立槽池，`searchRemoteWorkspace` 在 owned SFTP 通道上做有界 DFS——目录列举前后各一次 canonical 探测，忽略文件经预览同款普通文件读取管线读取，所有拼出的绝对路径先 UTF-8 定界再进入 I/O。忽略规则刻意限于根内 `.rgignore` > `.ignore` > `.gitignore` > `.git/info/exclude`（`.gitignore`/`info/exclude` 仅在 in-root Git 标记下生效，`.git` 文件视为 worktree 标记但不解析外部 gitdir；不读取远端全局/用户配置与根外祖先）。`incomplete`（遍历/忽略预算或部分文件系统结果）与 `truncated`（命中数/编码上限）是两个独立标志；授权、连接、中止与超时拒绝整次搜索。

客户端搜索口仅在实时端点提示 `sftp-search-v1` 且 `client.search` 存在时挂出，Files 页与预览导航器共用 `FilesPane` 与同一 provider 代码路径（预览资源只携带捕获时的 `search` 提示，`RootSwitcher` 的 providerCache 比对 `searchHint`）。搜索偏好键为 `['mrfw-ssh-search-v1', environmentId, rootId]` 的 JSON——逻辑根引用而非规范化本地键；结果树以 `provider.joinChild` 拼接 POSIX 路径，字面反斜杠永不成分隔符。运行时缺宿主搜索席位结构（rc.1）时不渲染搜索 UI。结果打开/右键/标记当前文件复用既有 generic 路径；预览身份与去重键不变。

## 13. 远端文件下载（ADR-0054 P4）

`fileDownload:'stable-path'` 是第三个独立的默认关闭绑定断言（要求 `read`+`directoryListing`，不从预览/搜索继承）；端点视图仅在已签发 `browseAuthorization` 且断言生效时通告 `download:'sftp-download-v1'`。Host 侧三条拉式 RPC `remoteFiles.downloadStart/downloadNext/downloadCancel` 走 `purpose:'download'` 的独立槽池（至多 2 个在途）：`downloadStart` 验证请求并铸造不透明 UUID 传输句柄，`downloadNext` 要求完整身份 + 严格递增字节偏移、单在途拉取、每次恰好一个 `['bytes']` binary attachment（256 KiB 帧），`downloadCancel` 幂等且同样要求完整身份 + 相对路径逐字相等。传输读取复用预览同款的 `withVerifiedFile` 严格管线（LSTAT/realpath → 只读 OPEN → FSTAT → 分块 READ → EOF 探测 → FSTAT/类型/尺寸/mtime/祖先复核 → 严格 CLOSE），提交帧仅在 CLOSE/dispose 与最终有序准入后才解析——其中携带 Host 侧 sha256。文件 16 MiB、总长 120 s、空闲 12 s 封顶；未勾选断言的准入以非失效固定码 `download-not-authorized` 拒绝。

客户端 `RemoteFilesClient.download` 顺序拉取全部帧、按偏移与帧长严格校验、拼入单个有界 `Uint8Array`，并以 `crypto.subtle` sha256 核验 Host 提交的完整字节后才产出 `Blob`；行菜单的下载项仅在文件行、实时端点提示 `sftp-download-v1`、`client.download` 与结构探测的 `fileActions` 服务、`crypto.subtle` 全部在位时渲染，进度与取消走 `shell.overlay` 的 Toast（取消为正常路径、不报错）。末帧核验后、原生移交前再以一次新鲜 `remotes.list` 独立复核授权与下载提示仍成立；随后 `fileActions.save`（Desktop `saveAs` / Web `download`，`url` 为非网络哨兵 `about:blank`，名称为 Windows 非法字符清洗后的 basename，`read` 回调只交出已校验字节）接管全部呈现生命周期——**移交不可逆**：UI 不能召回已交给浏览器或原生对话框的字节，Web 应答只承诺「已请求」而非「已保存」，覆盖确认由 OS 对话框自管，Host 不落任何本地路径。
