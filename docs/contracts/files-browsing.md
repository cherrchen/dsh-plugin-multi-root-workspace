---
schema: 1
id: contract-files-browsing
type: contract
status: current
lang: zh
date: 2026-12-08
---

# 合同：Files 浏览

## 范围

本合同法规定 Files 页签对主根、本地附加根与 SSH 远端根的文件浏览：节点身份、本地接管、远端列举、授权租约、行菜单、预览、搜索与下载。

不覆盖：远端连接管理与凭据（见远端合同）、根授权本身（见[本地授权合同](./local-authorization.md)）、宿主原生 Files 树的内部实现。

覆盖需求：PRD-005、PRD-012；FR-LOCAL-009；FR-REMOTE-004、FR-REMOTE-009–011；NFR-005；NFR-REMOTE-003。

## 行为合同

**INV-FILES-001 节点身份。** 树节点身份是 `RootRef`（`primary` / `additional` / `remote`）加根相对路径，再按 Session、页签/面板与授权代次键控；显示路径、远端拼写与 `user@host:port/path` 只是元数据，不得作为身份、授权依据或回写本地路径。

**INV-FILES-002 本地接管与打开契约。** 选中附加根时，插件以逐字节复刻的上游 Files 树接管树区；目录懒加载、行式与图标、watch 自动刷新、打开文件与在应用中打开按选中根工作；切回主根恢复原生视图。本地打开地址为 `fileAddressFor(sessionId, undefined, absolutePath)`（省略 cwd），行菜单 target 为 `{kind, value: {sessionId, path: absolutePath}}`，`canOpen` 来自公开 Viewer candidates。接管失败或宿主结构缺失时静默退化，不伪造原生控件。

**INV-FILES-003 远端浏览是部署断言。** 远端浏览要求绑定的 `directoryListing: 'stable-path'` 与 `read` 同时成立；这是部署断言，不是运行时证明。宿主在每次列举的 SSH I/O 之前与返回字节之前各做一次有序 Registry 准入，并限制条目数与序列化字节。

**INV-FILES-004 元数据租约。** `remotes.waitForAuthorizationChange` 只观察授权元数据（grant / digest / incarnation），不是文件监视：没有 OPENDIR、stat 或轮询，租约存活期不产生远端 I/O。租约有独立并发上限与期限，连续取消不能绕过上限。

**INV-FILES-005 失效二分。** 只有授权类错误码终结 provider 并回退主根；目录级权限拒绝、预算、连接失败、超时、取消与单次列举格式错误都是行内或单请求错误，树保持 ready。浏览器 bundle 不含 SSH 传输代码。

**INV-FILES-006 搜索。** 远端搜索要求独立的 `fileSearch: 'stable-path'`（并要求 `read` + `directoryListing`，不从预览继承）与端点通告 `sftp-search-v1`；搜索在 owned SFTP 通道上有界 DFS。`incomplete` 覆盖遍历/忽略预算、不可读子树与列举漂移等部分文件系统结果；`truncated` 只覆盖命中数/编码上限；两者独立且都不中断搜索。忽略规则只读根内文件，不读远端全局/用户配置。

**INV-FILES-007 下载。** 远端下载要求独立的 `fileDownload: 'stable-path'`（并要求 `read` + `directoryListing`）与端点通告 `sftp-download-v1`；下载是拉式分帧传输，有文件大小、总时长、空闲时长与并发上限，客户端按偏移与长度校验并以 sha256 核验后才产出 `Blob`。原生保存移交不可逆，Host 不落本地路径；未勾选断言的请求以非失效固定码拒绝。普通 Files 的下载传输控制器先记录总时限或空闲时限时，仍在等待结果的启动或拉取请求收到 `timeout`。显式取消或调用方中止先到时，在途请求收到 `cancelled`。调用方提供的中止原因不参与分类，后到的取消不能改写传输控制器已记录的超时。有效拉取请求若在进入前已中止，返回 `cancelled`，不消耗偏移。传输结算即退役 ID，之后对该 ID 的有效 `downloadNext` 请求返回 `invalid-transfer`，`downloadCancel` 仍幂等返回 `{ cancelled: true }`。失败应答可以早于通道清理完成，并发槽位保留至实际清理结束。

**INV-FILES-008 预览。** 远端预览要求独立的 `filePreview: 'stable-path'`，资源地址是不透明随机 UUID，不携带 Session、环境、根、授权或路径事实；内容经单一严格 `remoteFiles.read` 在一个 owned SFTP 通道上完整读取，2 MiB 双向封顶且整次拒绝，不截断；字节不经 `ctx.resources`，预览只读，无编辑、写回、watch、轮询、diff、LSP 或 open-in-app。预览行菜单另提供侧栏/浮窗打开目的地，沿用同一只读授权与 `canOpen(resource, destination)` 预检；float 仅在宿主 `float`/`dock` 控制器在位时出现。

**INV-FILES-009 行菜单。** 远端行菜单使用专用 target，只携带结构化远端引用；动作解析时以有界的新鲜 `remotes.list` 复核授权，路径复制只拼接服务端通告的绝对路径与相对路径，不合成或解析本地路径。宿主菜单缺失时行保持惰性。

**INV-FILES-010 线协议。** 面板通道上的每个远端端点有严格 schema 与固定错误码词表；浏览器不能指名原始远端路径或自造授权。列举载荷双重限界，异常折叠为固定码，不透传原始 SSH 文本。

**INV-FILES-011 本地 withheld 边界。** 本地附加根的显式路径读取（`stat` / `read` / `readBytes` / 旧 `readAll` / `readRelated`）按登记拼写拒绝位于 registered-but-withheld 根下的路径；`list` 与目录 `changes` 同时检查请求拼写与解析后的 canonical 目标；`search` 检查 canonical 搜索根。已授权附加根不因主根落入 withheld 边界而被误拒；边界检查在每次操作而不是仅缓存树时执行。

## 拒绝与失效

| 情形 | 结果 |
| --- | --- |
| 绑定缺少 `read` 或 `directoryListing` | 远端行不可选或列举被拒；不回退为本地路径 |
| 授权代次变化、绑定/环境变化、根未登记 | 以授权类错误码终结 provider，回退主根并刷新远端列表 |
| 目录级 `permission-denied` | 行内错误；不终结 provider |
| 预算、连接失败、超时、取消、单次列举格式错误 | 单请求错误；树保持 ready |
| 预览资源被撤销、替换、关闭或浏览器重载 | 显式过期；不复活 |
| 预览超过 2 MiB | 整次拒绝；不截断 |
| 搜索/下载断言未开启 | 对应操作不可用；以固定码拒绝 |
| 下载 sha256 不符或帧偏移/长度不符 | 不产出 Blob；失败可诊断 |
| 宿主菜单/搜索/预览席位缺失 | 能力缺席；行保持惰性，不伪造入口 |

## 验证映射

| ID | 行为断言 | 实现入口 | 测试入口 | 证据状态 |
| --- | --- | --- | --- | --- |
| INV-FILES-001 | 节点身份按 RootRef + 相对路径 + 授权代次键控 | [src/client/files-tree/](../../src/client/files-tree/)、[src/compat/files-tree.ts](../../src/compat/files-tree.ts) | [tests/client-files-provider.spec.ts](../../tests/client-files-provider.spec.ts)、[tests/client-files.spec.tsx](../../tests/client-files.spec.tsx) | verified |
| INV-FILES-002 | 本地附加根接管与主根恢复 | [src/client/files-tree/](../../src/client/files-tree/)、[src/workspace-files.ts](../../src/workspace-files.ts) | [tests/client-files.spec.tsx](../../tests/client-files.spec.tsx)、[tests/workspace-routing.spec.ts](../../tests/workspace-routing.spec.ts) | verified |
| INV-FILES-003 | 远端浏览双准入与有界列举 | [src/remote/files-service.ts](../../src/remote/files-service.ts)、[src/remote/files-contract.ts](../../src/remote/files-contract.ts) | [tests/remote-files-service.spec.ts](../../tests/remote-files-service.spec.ts)、[tests/remote-files-search.spec.ts](../../tests/remote-files-search.spec.ts) | partial |
| INV-FILES-004 | 租约只观察授权元数据，无远端 I/O | [src/remote/files-service.ts](../../src/remote/files-service.ts) | [tests/remote-files-service.spec.ts](../../tests/remote-files-service.spec.ts) | verified |
| INV-FILES-005 | 仅授权类码失效；其余行内/单请求 | [src/client/files-tree/](../../src/client/files-tree/)、[src/remote/files-contract.ts](../../src/remote/files-contract.ts) | [tests/client-files.spec.tsx](../../tests/client-files.spec.tsx)、[tests/client-remote-files-client.spec.ts](../../tests/client-remote-files-client.spec.ts) | verified |
| INV-FILES-006 | 搜索独立断言、有界 DFS、双标志 | [src/remote/files-search.ts](../../src/remote/files-search.ts)、[src/remote/files-service.ts](../../src/remote/files-service.ts) | [tests/remote-files-search.spec.ts](../../tests/remote-files-search.spec.ts) | verified |
| INV-FILES-007 | 下载独立断言、分帧校验、sha256、不可逆移交；时限 `timeout` 与取消 `cancelled` 可区分 | [src/remote/files-service.ts](../../src/remote/files-service.ts)、[src/client/files-tree/](../../src/client/files-tree/) | [tests/remote-files-service.spec.ts](../../tests/remote-files-service.spec.ts)、[tests/contracts/remote-files-download-deadline.spec.ts](../../tests/contracts/remote-files-download-deadline.spec.ts)、[tests/client-remote-row-menu.spec.ts](../../tests/client-remote-row-menu.spec.ts) | partial |
| INV-FILES-008 | 预览不透明资源、2 MiB、只读、单通道 | [src/remote/files-service.ts](../../src/remote/files-service.ts)、[src/client/file-preview/](../../src/client/file-preview/) | [tests/remote-file-preview-contract.spec.ts](../../tests/remote-file-preview-contract.spec.ts)、[tests/client-remote-file-preview.spec.ts](../../tests/client-remote-file-preview.spec.ts)、[tests/client-remote-preview-viewer.spec.tsx](../../tests/client-remote-preview-viewer.spec.tsx)、[tests/remote-preview-presentation.spec.ts](../../tests/remote-preview-presentation.spec.ts) | verified |
| INV-FILES-009 | 行菜单结构化引用与服务端路径拼接 | [src/client/files-tree/](../../src/client/files-tree/) | [tests/client-remote-row-menu.spec.ts](../../tests/client-remote-row-menu.spec.ts) | verified |
| INV-FILES-010 | 严格线协议与固定错误码；浏览器零 SSH | [src/remote/files-contract.ts](../../src/remote/files-contract.ts)、[src/remote/panel-contract.ts](../../src/remote/panel-contract.ts) | [tests/remote-protocol.spec.ts](../../tests/remote-protocol.spec.ts)、[tests/connection-rpc.spec.ts](../../tests/connection-rpc.spec.ts)、[tests/static-ssh-imports.spec.ts](../../tests/static-ssh-imports.spec.ts)、[tests/import-graph.spec.ts](../../tests/import-graph.spec.ts) | verified |
| INV-FILES-011 | 本地 withheld 路径在读取/list/changes/search 均被拒；已授权根不误拒 | [src/workspace-files.ts](../../src/workspace-files.ts)、[src/files-search.ts](../../src/files-search.ts) | [tests/workspace-routing.spec.ts](../../tests/workspace-routing.spec.ts) | verified |

证据状态说明：INV-FILES-003 与 INV-FILES-007 的 `partial` 分别表示覆盖依赖真实 SSH 路径与宿主原生保存对话框；其余行存在直接断言入口。本表不把历史通过升级为所有平台与版本的永久证据。

## 相关文档

- [产品定义](../requirements/product-definition.md)：Files 能力的产品承诺。
- [本地多根需求](../requirements/local-workspace.md)：FR-LOCAL-009。
- [Files 浏览架构](../architecture/file-browsing-providers.md)：组件、时序、预算与降级。
- [远端预览架构](../architecture/remote-file-preview.md)：资源与读取管线。
- [SSH 概览](../guide/user/ssh-remote-overview.md)与 [SSH Files 能力](../guide/user/ssh-remote-files.md)：用户配置步骤。
- [ADR-0052](../decisions/ADR-0052-provider-file-browsing.md)、[ADR-0053](../decisions/ADR-0053-provider-remote-file-preview.md)、[ADR-0054](../decisions/ADR-0054-remote-file-browsing-parity.md)、[ADR-0055](../decisions/ADR-0055-merged-workspace-file-opt-ins.md)。
