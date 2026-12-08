---
schema: 1
id: arch-file-browsing-providers
type: architecture
status: current
lang: zh
date: 2026-12-08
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

依赖方向全部向内：provider 只依赖线端口与身份；RootSwitcher 只依赖选择与 surface；宿主侧只依赖 RPC 契约与环境管理器。`remoteFiles` 席位缺失时 ssh 工厂为 `undefined`，远端行仍出现但不可选——与本地附加根不可挂载时同一降级形状。

## 数据流与生命周期

**身份。** 节点身份是 `RootRef`（`primary` / `additional` / `remote`）+ 根相对路径，再按 Session、页签/面板与授权代次键控。显示路径、远端拼写与 `user@host:port/path` 只是元数据；`providerKey` 由 ref + incarnation + sessionId 导出，同一 environmentId/rootId 的两次授权产生不同 key。

**本地附加根。** 选择 `kind:'additional'` → local 工厂 → 接管 FilesPane → `workspaceFiles.list`；watch 通过 `workspaceFiles.changes` 推送到目录节点。切回主根恢复原生视图。

**本地附加根搜索。** Files 页与预览导航器的本地搜索走插件自己的 `search` 面板端点，而不是原生搜索面：请求携带 Registry `rootId`；Host 从 live Session 派生主根（`resolvePanelPrimaryRoot`），刷新 Registry 后按 `rootId` 找到当前 `available` 根，再在该次操作的有序准入内调用 `workspaceFiles.search`，返回 `truncated` / `incomplete`。搜索状态按 `(tab, root)`（Files）与 `(pane, root)`（预览导航器）分别归属；同一路径但不同 rootId 的搜索不共享状态。

**SSH 远端根。** 选择 `kind:'remote'` → 校验 `remotes.list` 仍存在同 rootId 且 incarnation 一致 → ssh 工厂 → `observeAuthority` 租约循环 → `remoteFiles.list`。宿主侧顺序为：名额 → 双重 admit → 打开 SFTP → 探测根/祖先/目标 → `readdirBounded` → 终 admit → 响应。

**租约。** `remotes.waitForAuthorizationChange` 是授权元数据租约，不是文件监视：请求体只有 `{sessionId, environmentId, rootId, authorization}`，成功为 `{unchanged:true}`；等待窗口 15 秒，首次/通知/最终准入各 4 秒。租约存活期不产生 OPENDIR、stat 或轮询。

**终点。** 面板隐藏/页签关闭立即结束远端接管（`retainHiddenLevels:false`，不保留列举、展开或滚动）；租约以授权类错误码终结时中止并遗忘该 provider，回退主根并刷新远端列表；会话切换/卸载合并中止信号。

**预览/搜索/下载。** 三者是 provider 的可选端口，分别由 `filePreview`、`fileSearch`、`fileDownload` 断言与端点提示控制。预览使用不透明资源地址；搜索在 owned SFTP 通道上有界 DFS；下载是拉式分帧传输，客户端按偏移/长度与 sha256 校验后才产出 `Blob`。

## 失败与安全边界

- 浏览器 bundle 不含 `src/remote/*` 传输代码；唯一远端面是面板通道上的严格 RPC。
- 仅授权类错误码终结 provider：`provider-unavailable`、`capability-unsupported`、`session-unavailable`、`root-unregistered`、`root-identity-changed`、`binding-changed`、`environment-changed`。`permission-denied`、`resource-budget`、`connection-failed`、`timeout`、`cancelled`、`invalid-listing` 是行内或单请求错误，树保持 ready。
- 列举载荷双重限界（条目数 + 序列化字节）；传输层异常折叠为固定码；POSIX 名字逐字节透传，非法 UTF-8/重名/越界名直接 `invalid-listing`。
- 根探测先 `lstat` 拒绝符号链接置换，`realpath` 前后各一次祖先校验；段级 `lstat` 先于 `realpath`。
- 绑定断言是部署断言，不是运行时证明：`directoryListing:'stable-path'` 保护的是目标文件名/对象映射、全部祖先、挂载、符号链接与硬链接来源，而不只是“路径拼写稳定”；`filePreview` / `fileSearch` / `fileDownload` 各自独立，不从彼此继承。SFTP v3 没有 inode/fd-bound 或 ABA 防护，同名真实目录在两次操作之间被替换时仍可能被访问；`stable-path` 由部署方承担这部分保证。
- 授权不落盘：浏览令牌只存于会话内 RPC 与内存选择；菜单与 header 只展示 `rootId · 环境名 · 路径`。

## 兼容性与限制

- 本地附加根浏览要求宿主暴露对应的 Files 结构；`data-*` 钩子失效时静默退化，不伪造原生控件。旧迁移审查引用的已归档架构 §7 不再作为当前依据；`data-files-page` 与接管判定以本文和 Files 合同为准。
- 远端浏览要求宿主在 SSH 支持矩阵内并签发 `directoryListing`；更早宿主或缺失席位时远端行不可选。
- 预览/搜索/下载分别要求对应端点提示（`sftp-binary-v1` / `sftp-search-v1` / `sftp-download-v1`）与客户端能力；缺一即不渲染入口。
- 第三方插件以 `priority:"extension"` 接管整个 Files 页时，根切换器与附加根浏览不可用，并弹一次官方 info 级瞬时提示；接管解除后可再次提示，根管理仍可从侧栏与 `/workspace-folders` 完成。
- 接管期间原生 Cmd+P 仍聚焦被隐藏的原生搜索框，不应当作附加根搜索入口；原生刷新快捷键只刷新原生树，插件页头刷新按钮才刷新接管树。
- 搜索结果当前行只标记、不自动滚动；预览记录按 `(pane, root)` 保存，与 Files 页的 `(tab, root)` 分开。
- 远端预览只读，无编辑、写回、watch、轮询、diff、LSP 或 open-in-app；原生保存移交不可逆。

## 代码与验证入口

- 实现：`src/client/files-tree/`、`src/client/file-preview/`、`src/workspace-files.ts`、`src/remote/files-service.ts`、`src/remote/files-contract.ts`、`src/remote/files-search.ts`、`src/remote/transfer.ts`、`src/remote/panel-contract.ts`。
- 测试：`tests/client-files.spec.tsx`、`tests/client-files-provider.spec.ts`、`tests/client-remote-files-client.spec.ts`、`tests/client-remote-file-preview.spec.ts`、`tests/client-remote-row-menu.spec.ts`、`tests/remote-files-service.spec.ts`、`tests/remote-files-search.spec.ts`、`tests/remote-file-preview-contract.spec.ts`、`tests/remote-protocol.spec.ts`、`tests/static-ssh-imports.spec.ts`。
- 门禁：`pnpm test`、`pnpm typecheck`、`pnpm pack:check`、`pnpm docs:check`。

相关文档：[Files 浏览合同](../contracts/files-browsing.md)、[SSH 远端架构](./remote-environments.md)、[远端预览架构](./remote-file-preview.md)、[ADR-0052](../decisions/ADR-0052-provider-file-browsing.md)、[ADR-0053](../decisions/ADR-0053-provider-remote-file-preview.md)、[ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md)、[ADR-0055](../decisions/ADR-0055-merged-workspace-file-opt-ins.md)。
