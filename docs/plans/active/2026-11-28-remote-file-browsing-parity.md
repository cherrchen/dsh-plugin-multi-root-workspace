# SSH 远端 Files 浏览功能对齐

> 状态：active；已随 `v0.1.25-beta.4` 发版（P8 判定 PASS WITH LIMITATIONS，Desktop 原生另存为未实测，计划保留 active）。开发分支：`feat/remote-file-search`。起点为 `origin/main` 的 `76e2cfc23a2ec9e9fc70c2f51c3db38e8a3ec7ca`；插件 `0.1.25-beta.4`，DSH 开发 pin `0.2.3-alpha.2`。

## 目标与范围

复用现有 Provider、Remote Viewer、Registry 与个人托管的 SFTP 通道，让 SSH 根拥有原生风格的行菜单、侧栏／浮窗打开、路径复制、另存为及全根文件名／路径搜索。Files 页和预览导航器共用搜索。不上游改动，不修改版本矩阵，不引入独立文件管理器、SSH 服务、远端命令、写入、监视、全文搜索或本地应用集成。

## 阶段与依赖

| 阶段 | 依赖 | 退出条件 |
| --- | --- | --- |
| P0 原生基线 | — | 核实起点、源码、原生菜单和搜索行为；保留运行证据。 |
| P1 合同 | P0 | 冻结 UI 路由、能力、准入、线协议、预算与清理。 |
| P2 行菜单 | P1 | 共享原生菜单触发和生命周期；覆盖文件、目录、键盘与陈旧目标。 |
| P3 Viewer | P2 | 现有 opaque resource 支持原生侧栏、浮窗和导航器替换。 |
| P4 下载 | P1–P3 | 原始字节、客户端保存、取消、撤销和预算；保持 2 MiB 预览不变。 |
| P5 搜索 Host | P1 | SFTP 根内有界搜索，匹配、排序与忽略规则有对照用例。 |
| P6 搜索 UI | P2、P3、P5 | 两个入口复用 FilesPane；结果可打开、右键并标记当前文件。 |
| P7 集成 | P2–P6 | 真实 Host + Chromium／Desktop + OpenSSH，逐版保留证据并标明未覆盖车道。 |
| P8 退出 | P7 | 独立安全与回归审查、工程门禁、文档及提交消息检查；只有满足退出条件才迁移计划。 |

前置合同：[Provider 浏览](../../architecture/file-browsing-providers.md)、[远端预览](../../architecture/remote-file-preview.md)、[本地搜索](../../decisions/ADR-0041-additional-root-workspace-search.md)、[本地菜单](../../decisions/ADR-0042-additional-root-row-context-menus.md)、[预览搜索](../../decisions/ADR-0043-additional-root-preview-navigator-search.md)。发布状态只记于[进度总账](2026-09-12-multi-root-workspace.md#进度总账)。

## P0 基线证据（冻结）

真实打包插件 × 真实 DSH Web（开发 pin `0.2.3-alpha.2`）× Chromium headless × loopback OpenSSH，运行身份 `0.2.3-alpha.2-56ef8d1b`，结构化证据 `.dsh-smoke/native-menu-probe/0.2.3-alpha.2-56ef8d1b/evidence.json`（status PASS，打包 tar SHA-256 已记录），截图同目录：

| 车道 | 行 | 菜单项（顺序） | 证据 |
| --- | --- | --- | --- |
| 主根（primary） | `p0-file.txt` | Open in sidebar · Open in floating panel · Show in Finder · Open in default application · Copy file path · Download · Add to chat | `menu-p0_file_txt.png` |
| 主根 | `p0-dir` | Show in Finder · Copy folder path | `menu-p0_dir.png` |
| 主根 | `p0-link.txt`（symlink） | 同文件七项；禁用：Open in sidebar / Open in floating panel / Show in Finder / Open in default application / Download；可用：Copy file path · Add to chat | `menu-p0_link_txt.png` |
| 主根 | `p0-image.png` | Open in sidebar · Open in floating panel · Show in Finder · Open in 预览 · Copy file path · Copy image · Download · Add to chat（默认应用项按 LaunchServices 解析为本地化应用名，`.txt` 为「文本编辑」） | `menu-p0_image_png.png`、`menu-local_txt.png` |
| 主根 | FIFO | **不出现任何行**（在 Host 启动后创建的 FIFO 不渲染；启动即存在的 FIFO 会把 Host 事件循环楔死在 `fs.watch` 的 `open()` 上——这是宿主/测试夹具事实，不是插件问题，远端特殊行一律惰性） | `files-pane.png`（行选择器枚举无 FIFO） |
| 本地附加根 | — | 基线菜单沿用现有绝对路径贡献（ADR-0042 已交付：`file`/`directory` 目标 + `rowTriggerProps`/`canOpen` 直通宿主 Factory） | 架构页与 ADR-0041/0042/0043 为源码基线，不在本轮重新实证 |
| 当前 SSH 根 | 全部 | 无行菜单、无打开动作、无根行（原生树只渲染条目行，DOM 中不存在根级菜单目标） | 实现现状（ADR-0052 列举唯一能力）；新菜单证据待 P7 |

验证过的打开动作：「Open in sidebar」在停靠侧栏开新 tab（panes 1、floats 0、tabs 2，`open-Open_in_sidebar.png`）；「Open in floating panel」开独立浮窗（floats 1，`open-Open_in_floating_panel.png`）；PNG 单点击开预览 tab（`png-open.png`）。矩阵结论：主根菜单由宿主既有 path 贡献继承（本轮只作基线取证，不声称远端功能已验证）；本地/SSH 的待对齐项即 P2–P6 的实施面。

## P5/P6 落地记录

P5（Host 搜索）与 P6（搜索 UI）已实现，并随 `v0.1.25-beta.4` 发版；P7 Web 验收见末节记录。

- **Host**：`fileSearch:'stable-path'` 接入 manifest/personal 合同与全部绑定编辑面（默认关闭，随 `read`/`directoryListing` 清除，仅与两者同发）；`remotesViewOf` 仅在已签发 `browseAuthorization` 且 `supportsSearch` 时通告 `search:'sftp-search-v1'`。`remoteFiles.search` 走 `purpose:'search'` 的独立槽池与搜索预算（全局至多 2、20 s），`searchRemoteWorkspace` 在 owned SFTP 上做有界 DFS：目录列举前后各一次 canonical 探测，忽略文件经预览同款普通文件管线读取（96 个 / 单个 32 KiB / 合计 512 KiB），所有拼出的绝对路径先做 UTF-8 定界再进入 I/O。
- **刻意的范围裁剪**：忽略规则只认根内 `.rgignore` > `.ignore` > `.gitignore` > `.git/info/exclude`；`.gitignore`/`info/exclude` 仅在 in-root Git 标记下生效（`.git` 文件视为 worktree 标记但**不解析外部 gitdir**），`info/exclude` 仅当 `.git` 是真实目录时读取且静默可选；不读取任何远端全局/用户忽略配置与根外祖先——需要根外状态的 rg 语义刻意缺席。未声明 `fileSearch` 时准入以非失效固定码 `search-not-authorized` 拒绝。
- **确定性的两个标志**：`incomplete`（任何遍历/忽略预算或部分文件系统结果：descendant 的 `permission-denied`/`directory-not-found`/`not-directory`/`path-escapes-root`/`invalid-listing`、忽略文件缺失/损坏/超预算）与 `truncated`（512 命中 / 512 KiB 编码应答）互不混淆；授权、连接、中止与超时仍拒绝整次搜索。
- **UI 门控**：搜索席位沿用宿主 `remote.workspaceFiles.search` 结构探测（`0.2.2-rc.2+`）；rc.1 等无席位运行时**不渲染**搜索入口，不伪造翻译。
- **客户端**：SSH provider 仅在实时端点提示 `sftp-search-v1` 且 `client.search` 存在时挂出共享搜索口——发送完整身份（sessionId/environmentId/rootId/incarnation）加防御性复制的 `excludedPaths`，应答挂在 `/mrfw` 下，`RemoteFilesError` 的本地化消息直通面板、仅授权类错误码失效租约。偏好键为 `JSON.stringify(['mrfw-ssh-search-v1', environmentId, rootId])`（`workspaceKey` 只做尾斜杠归一会让远端根相撞）；结果 providerKey/stateKey 仍按 incarnation。预览资源只携带捕获时的 `search` 提示（`RemotePreviewBook` → `Folder` 同一路径），RootSwitcher 的 providerCache 比对 `searchHint`；`buildSearchTree` 以 `provider.joinChild` 拼路径，字面反斜杠永不成分隔符。

决策见 [ADR-0054](../../decisions/ADR-0054-remote-file-browsing-parity.md)。

## P4 落地记录

P4（有界下载）已实现，并随 `v0.1.25-beta.4` 发版；P7 Web 验收见末节记录。

- **绑定与视图**：`fileDownload:'stable-path'` 接入 manifest/personal 合同与全部绑定编辑面（默认关闭，随 `read`/`directoryListing` 清除，仅与两者同发；旧存配置与 digest 不变，任何显式改动经既有全量 digest 失效）。`remotesViewOf` 仅在已签发 `browseAuthorization` 且 `supportsDownload` 时通告 `download:'sftp-download-v1'`。
- **Host 传输**：`remoteFiles.downloadStart/downloadNext/downloadCancel` 走 `purpose:'download'` 独立槽池（至多 2 个在途、120 s 总长、12 s 空闲）；`downloadStart` 铸造 UUID 句柄，`downloadNext` 校验完整身份 + 严格递增偏移 + 单在途拉取、每次恰好一个 `['bytes']` attachment（256 KiB 帧，末帧 `done:true` + 空字节 + Host 侧 sha256），`downloadCancel` 幂等且要求完整身份与相对路径逐字相等。读取复用预览同款 `withVerifiedFile` 严格管线（OPEN/FSTAT/分块 READ/EOF 探测/复核/CLOSE）；提交帧仅在 CLOSE/dispose 与最终有序准入后解析。未勾选断言以非失效固定码 `download-not-authorized` 拒绝；槽位保留至真实清理完成。
- **客户端**：`RemoteFilesClient.download` 顺序拉帧、按偏移与帧长严格校验、拼入单个有界 `Uint8Array` 并以 `crypto.subtle` sha256 核验后才产出 `Blob`；行菜单下载项仅在文件行 + 实时 `sftp-download-v1` 提示 + `client.download` + 结构探测的 `fileActions` + sha256 全部在位时渲染。进度与取消经 `shell.overlay` Toast（取消正常、不报错）；末帧后、原生移交前再以新鲜 `remotes.list` 独立复核授权与提示。**移交不可逆**：`fileActions.save`（Desktop `saveAs` / Web `download`，`url:'about:blank'` 哨兵、Windows 非法字符清洗的 basename、`read` 只交出已校验字节）接管后 UI 无法召回字节，Web 应答只承诺「已请求」，覆盖确认归 OS 对话框，Host 不落本地路径。
- **P5 复审修正并入本批**：`ignore` 规则复杂度门禁（单条 ≤512 B / ≤2 个通配组，超限行弃用并置 `incomplete`，`ignoreWork` 总账封顶即停止匹配）；`.git` 标记只认普通文件或真实目录；`package.json` 仅 `dependencies.ignore` 一处数据变更。

决策见 [ADR-0054](../../decisions/ADR-0054-remote-file-browsing-parity.md)。

## P7 Web 验收记录

`scripts/live-remote-preview-loopback.mjs`（真实打包插件 + 真实 DSH Web + Chromium + OpenSSH 环回）覆盖行菜单、目的地、搜索与真实浏览器下载；六个 SSH 标签全部串行通过（`.dsh-smoke/remote-preview/<版本>-<id>` 含 evidence.json 与截图）：

| 运行时 | 证据目录 | 结果 |
| --- | --- | --- |
| `0.2.3-alpha.2`（dev pin） | `0.2.3-alpha.2-13171fbf` | 51/51：菜单次序 sidebar/float/copy/download、目录仅复制、symlink 惰性、键盘开菜单与 Escape 焦点返还、真实剪贴板字面远端路径（file/dir）、真实浮窗与侧栏共存、同址去重、嵌套/隐藏/gitignore 搜索与共享偏好、current 标记（含字面反斜杠名）、>2 MiB 下载与 Unicode 文件名、2 MiB 预览上限不变 |
| `0.2.2-rc.1`（`DSH_CLI` 隔离树） | `0.2.2-rc.1-5b9cd318` | 40/40；宿主无工作区搜索席位，断言搜索入口缺席（backslash/current 标记检查位于搜索块内，本版不适用） |
| `0.2.2-rc.2` | `0.2.2-rc.2-a7ef66cc` | 51/51（搜索在位） |
| `0.2.2-rc.3` | `0.2.2-rc.3-8fb20883` | 51/51 |
| `0.2.2-rc.4` | `0.2.2-rc.4-83c151c6` | 51/51 |
| `0.2.2-rc.5` | `0.2.2-rc.5-84f5fef7` | 51/51 |

验收期间修复的真实缺陷（此前仅有伪造探测覆盖）：`canRouteDestination` 的浮窗探测由不存在的 `unfloat` 改为宿主 `ISidebarRight` 实有的 `float`/`dock`（六标签均一致，此前真实宿主上浮窗项被静默抑制）；远端 Folder 搜索结果补传 `previewPath`（合成 `/mrfw/…` 树路径），并由 `relativeUnderRoot` 还原改为 `provider.resource(previewPath)?.relativePath`——provider 自己的键→资源解码尊重远端 POSIX 拼写，字面反斜杠名不再被折成分隔符（loopback 以 `literal\name.txt` 实证 current 标记）；`files-search` 的 ignore 工作预算耗尽现在终结遍历（`exhausted`）而非继续放行未过滤结果；下载 Toast 的终态条目按 `show` 收敛清理，`Map` 以在途传输 + 一条终态为界。

六个 `evidence.json` 共 295 条通过的断言。Chromium `download` 事件的建议文件名为 `big-ユニコード.bin`；保存的 3,145,728 字节与测试源 SHA-256 相同（`9596f873f6449a1dd0ee39e7cf2bcff1228ccffd74a75956228927c459f8bc9c`）。截图：`menu-file.png`、`menu-dir.png`、`float.png`、`files-search.png`、`folder-search.png`、`download.png`（`rc.1` 无搜索截图）。

**未覆盖车道（如实记录，不计为通过）**：真实 Desktop 宿主（本仓库无隔离 Desktop 验收脚手架，未触碰正在运行的用户实例；`saveAs` 调用分支有自动化测试，但原生窗口、保存位置／覆盖确认及取消对话框未实测）。本机未执行 Linux／Windows 原生门禁或完整 27 版本跨平台 CI；版本契约未修改。授权撤销时已打开的 Viewer 失效经真实 GUI 验证；传输中的撤销和取消、EOF 与读前后状态变化由 Host/客户端自动化测试覆盖，不是实时断线或长传输 GUI 实证。远端忽略规则范围与预算的差异见 P5/P6；没有为搜索读取根外配置。

## P8 退出记录

- 退出判定：PASS WITH LIMITATIONS。真实 Web/SSH 及 macOS 门禁通过；Desktop 原生另存为未实测，计划保留 active，不视为完整生产验收。
- 开发 pin 的 51 条 GUI 断言已在 Node 24.22.3 同产物复验（evidence: `.dsh-smoke/remote-preview/0.2.3-alpha.2-912fbe8c/evidence.json`）。

- 分支审查修正覆盖两个添加向导的独立能力开关、独立安装命令的超时清理、远端搜索的仓库边界和隐藏项放行，以及排除规则的 POSIX 拼写和启用上限。定向回归覆盖首次保存、独立进程退出、匹配结果与已存设置的恢复。用户行为见[个人 SSH 指南](../../guide/user/ssh-remote-environments.md#在远端根内搜索文件名与路径可选)，超时顺序见[SSH 技术参考](../../reference/ssh-remote-environments.md#host-一键修复与-desktop-重启接缝)。
