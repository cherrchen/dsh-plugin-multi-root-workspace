---
schema: 1
id: ADR-0054
type: adr
status: accepted
lang: zh
date: 2026-11-28
amends: ["ADR-0052","ADR-0053"]
---

# ADR-0054：SSH 远端 Files 浏览功能对齐

P2–P6 已实现，并在现有 SSH 支持矩阵通过真实 DSH Web + OpenSSH 验收；Desktop 原生对话框尚未实测。实施已随 PR [#84](https://github.com/cherrchen/dsh-plugin-multi-root-workspace/pull/84)（`1c72019`）合入 `main`，并随 `v0.1.25-beta.4` 发版（P8 判定 PASS WITH LIMITATIONS）。证据与验收范围见[配套计划](../plans/active/2026-11-28-remote-file-browsing-parity.md)。**2026-12-08 追溯接受（原 Proposed 2026-11-28）**。本 ADR 不创建 tag、不改版本号、不改兼容与 peer 矩阵。承接 [ADR-0052](ADR-0052-provider-file-browsing.md) 与 [ADR-0053](ADR-0053-provider-remote-file-preview.md)：仅扩展两者「无行菜单／无搜索／无下载」的范围声明，保留原有列举、预览与授权合同。

## 背景

ADR-0052 交付了 SSH 根的只读列举，ADR-0053 交付了普通文件行的只读预览；两棵树上远端行仍是「能看不能动」：没有行上下文菜单、不能按侧栏或浮窗打开、不能复制远端路径、不能另存、不能在根内按文件名搜索。本地附加根的这些行为已经由 ADR-0041/0042/0043 落地并沿用宿主原语，远端对齐应当复用同一 Provider 端口、同一不透明 Resource 路由与同一授权租约，而不是为远端另起一套菜单或搜索机制。

## 决策

复用现有 Provider、Remote Viewer、Registry 与个人托管 SFTP 通道，让 SSH 根拥有原生风格的行菜单、侧栏／浮窗打开、路径复制、另存为及全根文件名／路径搜索；Files 页与预览导航器共用搜索。不上游改动，不修改版本矩阵，不引入独立文件管理器、SSH 服务、远端命令、写入、监视、全文搜索或本地应用集成。

要点：

1. **行菜单**：远端行使用专用 `contextMenus` 目标 `'mrfw-remote-file'`（不复用本地 `file`/`directory` 目标，不产生第二个弹层）。注册贡献始终收到结构化远端引用 `{sessionId, environmentId, rootId, authorization, relativePath, rowKind}` 与不透明身份——target 永不携带绝对路径、合成树键或 resource URI；resolve 期以捕获的行回调与 owner 信号按对象键控，伪造或过期的 target 不得出动作。悬停/单击语义不变；`{replaceTab}` 走同一不透明记录与地址，显式 `sidebar`/`float` 跟随宿主目的地；`canOpenIn` 经 `sidebarRight` 的 `float`/`dock` 结构探测，缺失即不提供。
2. **路径复制**：菜单项写剪贴板的是**服务端发布的绝对 POSIX 路径**，由 resolve 时有界的最新 Host `RemotesView` 推导——仅当端点仍 `registered`、`capabilities.read` 成立且 `browseAuthorization` 与捕获代次逐字相等；`/` 字面拼接，不解析本地路径、不合成路径、不读内容、不走本地文件 API。目录行只有复制项；特殊行（symlink/FIFO 等 `other`）保持惰性；不合成根行。
3. **边界裁剪**：`Add to chat` 是本地路径提及，省略；`Copy image` 超出范围（剪贴板转换、解码尺寸与可用格式未覆盖）；`Show in Finder` 与默认应用项隐藏；无 OS 集成、无额外菜单。
4. **P4 下载合同（已实现）**：新的显式默认关闭 `fileDownload:'stable-path'` 绑定断言，保护与预览相同的文件/祖先/硬链接稳定性但授权有界持久导出；要求既有 `read + directoryListing`，不从预览继承；同一 binding digest 与 withhold、变更需重新登记；仅个人托管 SFTP。端点视图仅在已签发 `browseAuthorization` 且断言生效时通告 `download:'sftp-download-v1'`。独立拉式 RPC `remoteFiles.downloadStart/downloadNext/downloadCancel`：不透明随机传输 ID、完整请求身份 + token、严格字节偏移、单序列、`downloadNext` 每次恰好一个 binary attachment。至多 2 个在途传输、16 MiB 单文件、256 KiB 帧、120 s 总长、12 s 空闲、清理前占槽；末帧仅在 EOF + FSTAT/类型/尺寸/mtime/祖先复核 + CLOSE/dispose + 最终有序 UI 读准入后发出；未勾选断言的准入以非失效固定码 `download-not-authorized` 拒绝。不使用模型 `remote_copy`；Host 不落临时目的地；客户端有界 RAM 暂存（2×16 MiB 逻辑上限）并以 sha256 校验 Host 提交字节后才交给结构化原生 `fileActions.save`（Desktop `saveAs` / Web `download`），移交不可逆（UI 无法召回已交给浏览器/原生选择器的字节），Web 应答只承诺「已请求」而非「已保存」，覆盖确认由 OS 对话框自管。预览 2 MiB 上限不变。
5. **P5 搜索合同（已实现）**：新的显式默认关闭 `fileSearch:'stable-path'` opt-in，授权根内有界名/路径遍历以及对根内常规 `.gitignore`、`.ignore`、`.rgignore`、`.git/info/exclude` 的读取；要求 `listing/read`；预览/下载各自独立。无远端 exec/helper。单一 `remoteFiles.search` RPC：授权基址 + query/excludedPaths/includeHidden/respectGitignore，应答仅相对命中路径/类型 + incomplete/truncated。复用 owned SFTP、列举 canonical 探测与普通文件探测读取忽略文件；单请求一个活动根扫描、全局至多 2、20 s 总长、256 目录、20000 条目、32 深度、512 命中、512 KiB 编码应答、96 个忽略文件（单个 32 KiB/合计 512 KiB）。匹配沿用原生语义：query 无 `/` 时按 basename 小写子串，否则按相对路径；目录仅由合格文件推得；深度优先后字典序；VCS 元数据无条件排除；无远端全局/用户忽略配置与根外祖先。任何遍历/忽略预算或部分文件系统结果置 `incomplete`；结果/编码上限置 `truncated`。仅在最终有序 UI 读准入后发出。共享 Provider 搜索口、设置与渲染使用逻辑根引用（pref 键）与 incarnation（结果）。浏览器 UI 按宿主搜索 rc.2+ 结构门控，除非验证 sidebarFiles 搜索 locale/markup 可独立复用；兼容与 peer 矩阵不变。UI 侧调用 `withRemoteFilesRead`，不用模型用途准入。
   `.gitignore` 和 `.git/info/exclude` 随 Git 仓库边界重置，嵌套仓库继续继承外层的 `.ignore` 和 `.rgignore`。忽略规则的显式放行可以使默认隐藏的条目参与搜索。远端排除路径按 POSIX 拼写保存，每个根最多启用 64 条，与 RPC 合同一致。
6. **生命周期**：捕获的 target 值对象即 owner 身份（WeakMap 键），宿主注册表原样回传；owner 中止只关闭 `active` 快照仍指向该 value 的弹出；解析信号中止只摘除本次 owner 监听；动作运行守卫使用 owner/登记/当前 Session——绝不用宿主在运行动作前已中止的解析信号。被取代的 resolver 不提供动作。

## 备选方案

- **复用本地 `file`/`directory` 目标**：本地贡献会把远端行当本地文件解析——`workspaceFiles.stat` 与 `resolveWorkspacePath` 会拿远端路径查本地盘，可能命中同名的主根文件；专用目标把远端行完整隔离在自己的贡献里。
- **target 内嵌绝对远端路径**：省一次 `RemotesView` 复核——但捕获时的路径在授权换代后即成陈旧事实，剪贴板会写出当前授权已不覆盖的拼写；复制必须按最新服务端视图推导。
- **复用 `remote_copy` 下载**：模型面向的复制通道的端点声明与预算为模型流量设计，且把字节交给 Host 侧目的地；下载 UI 需要的是浏览器/原生保存落点，语义不同。
- **远端 rg/exec 搜索**：最快最准——但引入远端命令执行面，直接越出「无远端命令、复用 owned SFTP」的边界。

## 后果

- 菜单行不会暴露超出列举授权的内容：复制只写路径拼写、打开走既有不透明记录；`browseAuthorization` 代次不匹配即整个贡献拒答。
- 行可点性不升格可打开性：`menuOnlyRows` 只让无预览根的携带菜单的行保持可达，主点击仍经 `preview.canOpen` 收口；本地路径行为逐字不变。
- 特殊文件（FIFO 等）保持惰性 `other` 行——无打开、无菜单；已知宿主自身对被监视根里的 FIFO 在 `fs.watch` 启动期阻塞（P0 夹具证据），远端行不做任何触碰。
- 授权/预算边界逐条落入 Host 合同：`fileDownload` 与 `fileSearch` 均为独立默认关闭断言；未声明即 fail closed；全部预算有界；结果只在最终有序准入后发布。

## 相关文档

- 配套计划：[2026-11-28-remote-file-browsing-parity](../plans/active/2026-11-28-remote-file-browsing-parity.md)
- 前置：[ADR-0052](ADR-0052-provider-file-browsing.md)、[ADR-0053](ADR-0053-provider-remote-file-preview.md)、[ADR-0041](ADR-0041-additional-root-workspace-search.md)、[ADR-0042](ADR-0042-additional-root-row-context-menus.md)、[ADR-0043](ADR-0043-additional-root-preview-navigator-search.md)
- 架构：[file-browsing-providers](../architecture/file-browsing-providers.md)、[remote-file-preview](../architecture/remote-file-preview.md)
