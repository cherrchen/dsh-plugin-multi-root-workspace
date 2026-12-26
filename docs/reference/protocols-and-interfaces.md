---
schema: 1
id: ref-protocols-and-interfaces
type: reference
status: current
lang: zh
date: 2026-12-25
---

# 协议与接口：Registry IPC、面板 RPC、SSH Helper 与远端文件

## 范围与适用版本

本文记录插件 `0.1.26`（基线 `develop@22c16446`）当前使用或实现的线协议与接口。适用 DSH 发布为精确 allowlist `0.1.5-rc.2` 至 `0.2.3-alpha.4`；SSH Helper、SFTP 与远端文件只在 `SUPPORTED_SSH_RELEASES` 上可用。上游 SSH 包的事实以开发 pin `0.2.3-alpha.4` 的发布包与源码为准。

协议分四层，不能混用：

1. **Registry authority v1**：插件自有的 NDJSON + 内核认证本机 IPC。
2. **Connection RPC 面板**：上游传输，插件注册逻辑 channel 与端点 schema。
3. **Workspace Files / Remote Files**：上游 Typert Remote namespace 被插件封装；远端 Files 另有插件自有 endpoint。
4. **SSH Helper / SFTP / remote-2 / broker**：官方 Helper RPC、插件自有 SFTP v3 子集、插件自有远端控制面 IPC，以及不再发布的 broker。

授权不变量归[本地授权合同](../contracts/local-authorization.md)与[SSH 合同](../contracts/remote-environments.md)；存储格式归[持久化与迁移](./persistence-and-migrations.md)。

## 技术参考

### 协议分层与信任边界

| 层 | 传输 | 认证 | 所有者 |
| --- | --- | --- | --- |
| Registry v1 | POSIX Unix socket / Windows named pipe | 内核 peer 凭据（uid、audit token、token/pipe impersonation） | 插件 |
| Panel RPC | 上游 Connection（HTTP/WS/进程内，由 Host 决定） | 上游 `PeerScope`；每个 workspace 端点要求 live Session | 上游传输，插件 channel |
| Workspace Files | 上游 Typert Remote | 上游 session scope | 上游，插件包装方法 |
| Remote Files | 同一 Connection | 插件 opaque authorization digest + Registry 有序准入 | 插件 |
| SSH Helper | SSH stdio（4 字节大端长度 + JSON） | SSH host key/credential + Helper 字节 hash + 协议 hello | 上游 `dsh-ssh` |
| SFTP v3 | `ssh -s <alias> sftp` stdio | SSH 通道 | 插件子集 |
| remote-2 | 第二个原生 endpoint | 同 Registry v1 内核认证 | 插件 |

### Registry authority v1

**传输与认证。**

- POSIX socket：`/tmp/dsh-registry-<uid>/<store-id 前 48 hex>.sock`；remote-2 为同目录 `<id>.r1.sock`。
- Windows：`\\.\pipe\LOCAL\dsh-registry-<store-id>`；remote 追加 `-remote`。
- store id = SHA-256(`${dev}:${ino}:${physicalPath}`)，Windows 路径小写。
- 认证：macOS `LOCAL_PEERTOKEN` uid + `sandbox_check_by_audit_token`，sandboxed peer 拒绝；Linux `SO_PEERCRED` 全 uid 一致、`NoNewPrivs:0`、live `SO_PEERPIDFD`，无 PID-only 回退；Windows server/client token 检查 user SID、非 restricted、无 ambient deny SID、完整性至少 medium，client 还 attest server PID/token。
- 没有 bearer 文件或继承 capability；endpoint 本身不是凭据。

**分帧。**

- UTF-8 JSON，一行一个对象，`\n` 分隔。
- 单帧累计上限 **1 MiB**；接收超限销毁 channel。出站文本 + `writableLength` 也受 1 MiB 限制，超限销毁并返回 `false`。

**握手与版本。**

```ts
{
  protocol: 1,
  store: string,
  id: UUID,
  epoch: string | null,
  method: Method,
  args: unknown[] // 最多 4
}
```

- 首请求必须是 `hello`，`epoch:null`，store 与根上限匹配。
- `hello` 参数：legacy `[limit]`；当前 `[limit, promptsRoot|null]`。
- 回复 `{protocol:1, store, epoch, limit, promptsRoot?}`；`promptsRoot` 存在表示协商 Worktree 支持。
- 旧 owner 的 1 参数 hello 仍兼容；未协商却调用 Worktree 方法返回 `worktree/not-available`。
- 客户端校验 hello 的 store/limit/可选 `promptsRoot`。

**方法。**

| 方法 | 主根之后的参数 | 用途 |
| --- | --- | --- |
| `hello` | `[limit]` 或 `[limit,promptsRoot]` | 握手 |
| `snapshot` | — | 全量本地快照 |
| `admit` | — | scope/准入快照 |
| `probeAdd` | 候选路径 | 不持久化校验 |
| `add` | `{path,alias?,access?}` | 新增/revive |
| `removeAt` | root ref | 删除 |
| `setAccess` | ref, access | 改访问级别 |
| `setAlias` | ref, alias/null | 改显示别名 |
| `setSkillsEnabled` | ref, boolean | Skills metadata |
| `setAliasId` | ref, string | 稳定命名空间 id |
| `move` | ref, ref/null | 重排 |
| `recheck` | — | 刷新分类 |
| `addNew` | 严格 Worktree 确认 | 新增已确认 worktree |
| `removeForDeletedWorktree` | 严格身份元组 | 清理已确认删除的 worktree |
| `worktreeSidecar` | 严格 sidecar 操作 | read/ignore/reset/reconcile/snooze |

参数 schema 集中在 `parseArguments()`；Worktree 操作数在 `src/worktrees/protocol.ts`。

**回复。**

- `{type:'reply', id, value}`；`{type:'error', id, code, message}`；unsolicited `{type:'change', value:Snapshot}`。
- Snapshot 严格：`{protocol:1, store, epoch, revision:非负安全整数, primary, roots:Root[]（≤4096）, available:boolean}`。
- Root 含 `id,path,access,addedAt`、可选 recorded grant 拼写/别名 metadata、`state`、`detail`、`invalidReason`。

**Epoch / revision / 顺序 / 幂等。**

- 每次成为 authority 生成新 epoch；post-hello 请求必须携带精确当前 epoch。
- 客户端拒绝其他 store/epoch 的 `change`；follower 校验返回 snapshot 的 store/epoch/primary；过期连接代次关闭 channel。
- 服务端上限：32 peers、每 peer 32 pending、全局 32 in-flight、每 peer 记住 2048 个 mutation id。
- mutation 身份 = `[method,args]` 的 SHA-256；同 id 同指纹去重（普通 mutation 返回新 snapshot；`addNew`/cleanup 重放紧凑原结果；sidecar 重复做新 `read`），同 id 不同指纹销毁 channel。
- 握手超时 5s；客户端每请求超时 5s，超时销毁整个 v1 channel，结果未知。

**生命周期。** `close()` 销毁所有 peer 与 listener；peer close 清理 handshake timer；断线拒绝所有 pending 为 `authority-disconnected`，不重放；connect 期间 abort 为 `authority-cancelled`；POSIX listener 只 unlink 自己创建的 socket inode。

**错误。** `authority-disconnected`、`authority-cancelled`、`authority-unavailable`、`authority-config-mismatch`、`authority-busy`、`worktree/not-available`、fallback `registry-error`。协议违规（错 store、pending 溢出、epoch 不匹配、握手不匹配、同 id 不同参数）通常直接销毁 channel，不返回稳定 code。

### 面板 RPC

**传输。** 插件不实现物理 Connection，只注册绝对逻辑 channel：

- 主面板：`/multi-root-workspace`。
- 插件级 SSH 设置：`/multi-root-workspace-ssh-settings`。
- Host 注册是软的：需要 `connection` + `webServer`；disposer 注销两个 channel。
- 上游 envelope：`ClientRequest{type:'client-request',rpcId,method,payload}` → `ServerResponse{type:'server-response',rpcId,result}`；result 为 `{ok:true,value,attachments?}` 或 `{ok:false,error:{code,message,details}}`。二进制 attachment = `{path:(string|number)[],bytes:Uint8Array}`，value 在 path 处为 `null`。

**本地根面板端点。** 每个请求必须有非空 `sessionId`；请求 schema 严格。响应按端点映射：

| 端点 | 有效请求 | 响应 |
| --- | --- | --- |
| `list` | `{sessionId}` | `RootsView` |
| `add` | `{sessionId,path,alias?,access?}` | `RootsView` |
| `remove` | entry 或唯一 id | `RootsView` |
| `alias` | entry/id, `alias?` | `RootsView` |
| `move` | entry/id, `beforeEntry?`/`beforeId?` | `RootsView` |
| `setAccess` | entry/id, `access` | `RootsView` |
| `setSkillsEnabled` | entry/id, `skillsEnabled` | `RootsView` |
| `setAliasId` | entry/id, `aliasId` | `RootsView` |
| `reveal` | entry/id | `{revealed:string}` |
| `search` | `{sessionId,rootId,query,excludedPaths?,includeHidden?,respectGitignore?}` | `SearchView` |

- `RootsView` 含 `primaryRoot`、可选 title/effective cwd/mode/tool caps/unavailable/primary state/worktree count、`roots`、`limit`、`count`。
- `SearchView` 为 `{root,matches,truncated,incomplete}`。
- 根与搜索响应 schema 故意非严格以兼容前向字段；请求严格。

**Worktree 端点**（同一主 channel；真源 `src/worktrees-contract.ts`，行为合同见[Worktree 合同](../contracts/worktree.md)）：

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `worktreePrompt` | `{sessionId, fresh?}` | `{prompts, viewRevision}` |
| `worktreePromptSeen` | `{sessionId, promptIds}` | `{seen}` |
| `worktreePromptWait` | `{sessionId, seenViewRevision?}` | 严格判别联合：`prompt` / `prompts` / `timeout` / `unactivated` / `lost` / `stale` |
| `worktreePromptResolve` | `{sessionId, promptIds, action, dontRemind?, snooze?, accesses?}` | `{viewRevision, prompts, resolved, skipped}` |
| `worktreePromptReset` | `{sessionId}` | `{cleared}` |
| `worktreeRootsCleanup` | `{sessionId, rootIds}` | `{removed, skipped, roots}` |

字段集合是端点专属：携带另一端点的字段会被拒绝；`promptIds` 必须唯一且 1–64，`rootIds` ≤256。Worktree 错误由 `WorktreeError` 拥有（`worktree/not-available`、`worktree/not-enabled`、`worktree/prompt-stale`、`worktree/not-eligible`、`worktree/inactive`、`worktree/cancelled` 等）；普通 schema 失败仍是 `panel/bad-request`。

**Skills 端点**（同一主 channel；真源 `src/skills-contract.ts`，行为合同见[Agent 上下文合同](../contracts/agent-context.md)）：

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `skillsList` | `{sessionId}` | `{sessionId, generation, enabled, skills[]}` |
| `skillsPreview` | `{sessionId, name}` | `{sessionId, generation, enabled, name, content}` |
| `skillsChanges` | `{sessionId, generation}` | `{sessionId, generation, enabled}` |

Skills 请求 schema 严格；非法请求为 `panel/bad-request`。服务缺失、catalog 过期或 Skill 不可用抛普通错误，最终为 `panel/internal`；Skills 没有独立的稳定错误码集合。

**远端面板端点**（同一主 channel，独立契约）：

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `remotes` | `{sessionId}` | `RemotesView` |
| `addRemote` | `{sessionId,environmentId,rootId}` | 刷新后的 `RemotesView` |
| `removeRemote` | 同上 | 刷新后的 `RemotesView` |

`RemotesView` 含 primary/mode/custody/status/dependencies 与 endpoint 行：actions、transfers、live capabilities、opaque `browseAuthorization`、可选 transport hints `sftp-binary-v1`/`sftp-search-v1`/`sftp-download-v1`、reason。未知 hint 值降级为 absent，不让整份 view 失败。

**个人 SSH 端点**（同一主 channel，`sessionId` 在进入严格 payload schema 前剥离）：

- 读/探测：`sshState`、`sshConfigAliases`、`sshListDirectories`、`sshHostKeyScan`、`sshEnvironmentTest`。
- 凭据：`sshCredentialGenerate`、`sshCredentialImport`、`sshCredentialPassword`、`sshCredentialRemove`。
- 环境：`sshEnvironmentSave`、`sshEnvironmentRemove`、`sshHelperInstall`、`sshAccessKeyInstall`。
- 绑定/配置：`sshBindingSave`、`sshBindingRemove`、`sshConfigLink`。
- 依赖修复：`sshDependencyInstall`，请求必须恰好 `{}`。

mutation 通常返回 `SshStateView`；scan/test/aliases/directory/dependency 有各自答案。`parseSshAnswer()` 按 endpoint 选择响应 schema。

**SSH 设置 channel。** `status {}` → `SshSettingsView`；`sshInitiatorSelect {revision,choice}` 与 `sshInitiatorInitialize {distribution,node,ssh,npm}` → `SshInitiatorView`；另有全局凭据/环境/配置/依赖端点，无 `sessionId`。

访问 Registry 的 `/workspace-folders` 子命令与 `/add-dirs` 同样要求绝对的原始会话主根。缺失、空或相对路径在访问 Registry 前返回命令错误，帮助文本和独立的 `isolate-profiles` 不需要主根。

**会话权威。** [私有投影](../architecture/authority-storage.md)不对面板开放。各会话端点要求 live Host Session。Registry/scope 的身份键来自 `session.header.cwd` 的原始词法拼写（`primaryKey`，不做 `realpath`）；响应中的 `RootsView.primaryRoot` 是 `canonicalRoot(primaryRoot)` 的显示/投影值（`src/command.ts`），两者用途不同。绝不使用客户端 `primaryRoot`，绝不用 `sandboxPolicy.workspaceRoot` 作身份回退。缺失 sessions 服务、未知 session、缺失/空/相对 cwd → `session-not-found`；请求中途消失但可解析或 durable persistence 证明存在 → `session-not-live`。设置 channel 故意无 session，只管理插件级连接。

**错误 envelope。** 按 [ACC-HOST-001](../../scripts/acceptance/cases/5f-d-host.json)，`list` 请求携带空字符串 sessionId，或客户端指定 primaryRoot、store、storePath、effectiveCwd、hostRun、origin 时，在会话查询前返回 `invalid-arguments`，不回显输入，不返回根行或回执。缺少 sessionId、其他非法格式及未知端点仍返回 `panel/bad-request`；未分类异常 → `panel/internal`；领域错误保留 `RootValidationError`、`AuthorityRpcError`、`WorktreeError`、`RemoteAdmissionError`、`ManifestError`、`CredentialError`、`RemoteOperationError`、`SshEnvironmentError`、`HelperInstallError` 的稳定 code。浏览器把传输失败归一为 `unavailable`，非法成功响应为 `panel/bad-response`。

### Workspace Files seam

- 上游拥有 Typert service/codec；插件包装既有方法，不替换 codec 或 caps。
- scope：`{sessionId, workspaceRoot}`；上游从 sandbox policy、projection cache/header/fallback 解析 live/stored 根。
- 方法：`read`、`readBytes`、`stat`、`list`、`search`、`changes`；早期发布（`0.1.5-rc.2`–`0.1.6-alpha.2`）还有 `readAll`、`readRelated`，`0.1.7-alpha.1` 起由 `readBytes` 取代。
- 路径词法：`read/readBytes/stat/changes` 用绝对 execution-world 路径；`list` 用 workspace 相对/绝对；`search` 返回 `/` 连接的 workspace 相对路径。
- 上游默认：page/full 2 MiB/32 MiB、5000 行、2000 listing；搜索 512 结果、100000 条目、3s grace、30s timeout、64 KiB stderr。
- 插件包装：Registry 身份取 session origin；`list/stat/read/readBytes/search` 路由 live 附加根；词法位于 withheld 根内的显式路径拒绝；目录 `list`/`changes` 同时检查请求拼写与 canonical 目标；`search` 在 session origin 下准入，canonical 根位于 withheld 注册下则拒绝；插件路由的 search 携带 `{sessionId,workspaceRoot:additionalRoot,primaryRoot}` 并在有序 admission frame 内授权。watch 在根被撤销时 abort，每帧复核当前 scope。拒绝码 `workspace-file/outside-workspace`。
- 附加根搜索端点 `search`：对刷新后的 Registry 解析 `rootId`，要求 available，再在进程内调用上游 search；失败含 `invalid-ref`、`not-found`、`root-unavailable`、`search-unavailable` 及上游错误。

### 客户端 Files provider 与槽

- 插件自有浏览器安全接口 `WorkspaceFilesProvider`：identity `{sessionId,root,incarnation}`；root 联合 `primary` / `additional+rootId` / `remote+environmentId+rootId`；资源 = root ref + 根相对路径，显示路径永不作为身份。
- 必需端口：`identity`、`treeRoot`、`resource(treeKey)`、`listDirectory(resource,signal)`。
- 可选能力端口：`watchDirectory`、`search`、`preview`、`rowMenu`、`openInApp`、`menuOnlyRows`、`retainHiddenLevels`、`joinChild`。缺失端口即缺失能力，没有并行布尔。
- listing 失败是值，不是 rejected promise。`providerKey = JSON.stringify([sessionId,rootKey(root),incarnation])`；tree bucket 再加 owner/tab id。`rowActions()` 在 dispatch 时重新解析 path，stale/aborted/foreign key no-op。
- 本地 provider：`treeRoot` 为绝对根；混合分隔符几何；Windows 大小写/分隔符归一；使用注入的 `workspaceFiles.list`、受监督的 `changes`、可选插件 `search` 与 viewer/menu/open-in-app 端口；只有本地 adapter 把资源转成 `fileAddressFor`。
- 远端 provider：合成 `treeRoot='/mrfw'`，只接受 `/` 连接；无 watch/open-in-app；`retainHiddenLevels:false`；只有 live `sftp-search-v1` hint 与客户端成员都存在时才 search；固定远端错误映射到上游 workspace-file 错误，否则 `gateway/internal`；授权类失败使整棵树失效。
- 槽：`sidebar.right.tab.files.actions`、`sidebar.right.tab.document.actions`、`sidebar.files.tree`（受控树 Factory）、`shell.overlay`。Fork 来源与契约见 `src/client/files-tree/FORK.md`。

### Remote Files RPC

所有端点使用 `/multi-root-workspace`；schema 在 `src/remote/files-contract.ts`。

**公共授权请求：**

```ts
{
  sessionId: string,
  environmentId: lowercase slug,
  rootId: lowercase slug,
  relativePath: string,
  authorization: string // 64 小写 hex
}
```

- 路径 `''` 表示根；否则 ≤64 段，每段非空、非 `.`/`..`、无 NUL、≤255 UTF-8 字节；整路径 ≤4096 UTF-8 字节；必须合法 Unicode。反斜杠、空格、Unicode 是合法 POSIX 名字字节。
- `authorization = SHA256(JSON.stringify([epoch,incarnation,bindingDigest,environmentDigest]))`；是 opaque lease，不是路径或跨 grant 复用凭证。

**端点：**

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `remoteFiles.list` | 公共请求 | `{entries:[{name,type}],truncated}` |
| `remotes.waitForAuthorizationChange` | 公共请求减 `relativePath` | `{unchanged:true}` |
| `remoteFiles.read` | 公共请求 + 非空路径 | `{kind:'file',size,modifiedAt?,complete:true,bytes:Uint8Array}` |
| `remoteFiles.search` | auth 基座 + query/filters | `{matches,incomplete,truncated}` |
| `remoteFiles.downloadStart` | read 请求 | `{transferId:UUID,size}` |
| `remoteFiles.downloadNext` | 公共请求 + transferId + offset | 一个二进制块 |
| `remoteFiles.downloadCancel` | 公共请求 + transferId | `{cancelled:true}` |

hints：`sftp-binary-v1`、`sftp-search-v1`、`sftp-download-v1`。

**二进制分帧。** `read` 的 JSON 元数据中 `bytes:null`，恰有一个 attachment 在 `['bytes']`；`downloadNext` 同一约定，包括最终空提交帧。块联合：`{offset,done:false,bytes:1..256KiB}` 或 `{offset:size,done:true,bytes:empty,sha256:64hex}`。Host 在分帧前验证 service 答案，浏览器在 rehydrate 后再次验证。

**上限与顺序：**

| 操作 | 上限 |
| --- | --- |
| List | 1024 条、128 KiB 编码响应、512 KiB 入站 SFTP、12s、4 并发 |
| 授权 lease | 16 并发、15s 生命、每次有序准入 4s |
| Preview read | 2 MiB、128 KiB 块、最多 65 次 read、2 并发、20s |
| 客户端预览资源 | 8 资源、4 内容视图、2 并发读、Markdown 128 KiB/4096 节点 |
| Search | 2 并发、20s、64 排除、20k 条目、256 目录、深度 32、512 命中、512 KiB 响应 |
| Ignore | 96 文件、单 32 KiB、总 512 KiB、pattern 512 字节、≤2 wildcard group、2M work units |
| Download | 16 MiB、256 KiB 块、120s 总/12s idle、2 并发、最多 513 次 READ |

顺序：按 purpose 取槽（溢出立即失败，无 host 队列）→ 在首次准入前订阅 remote-change → 初始有序 Registry 准入（重解析 live session、grant digest、binding、opt-in）→ 在 Registry 队列外打开一个自有 SFTP channel → 有界 I/O 与 canonical 探测 → 在 final admission 前关闭 own channel → 停止通知、排空已排队的 recheck、再做一次新的 final 有序准入 → 只有 final proof 仍匹配才发布字节/结果 → 底层工作完全结束后释放槽。预 abort 请求不取槽、不触达准入；无关 remote mutation 重新准入但不 abort；相关 revoke/rebind abort。浏览器 list 调度把本地扇出限制为 4，并对瞬时 `resource-budget` 做可取消指数退避，仍在 12s 预算内。

**Search 语义。** 大小写不敏感 basename 子串；query 含 `/` 时匹配整相对路径；目录只作为命中文件的祖先推断；VCS 名总是排除；ignore 优先级 `.rgignore` > `.ignore` > `.gitignore` > `.git/info/exclude`，同层深者优先；只有 in-root `.git` marker 下才用 Git 规则；预算耗尽/不可读后代 → `incomplete`；结果/编码上限 → `truncated`。

**Download 生命周期。** `transferId` 只作查找；每次 pull 重发完整 session/environment/root/path 身份；同一时刻只有一个 outstanding pull，无队列/预取；每次 pull 重新准入；浏览器验证精确 offset、精确块大小、最终空提交帧与 SHA-256；失败/取消 best-effort cancel（2s 超时）。

**错误词表。** 固定 29 码，含 availability/capability（`provider-unavailable`、`capability-unsupported`、`session-unavailable`、`resource-budget`）、授权（`permission-denied`、`root-unregistered`、`root-identity-changed`、`binding-changed`、`environment-changed`）、连接（`connection-failed`、`connection-lost`）、路径（`directory-not-found`、`not-directory`、`path-escapes-root`）、生命周期（`timeout`、`cancelled`）、请求/响应（`invalid-request`、`invalid-listing`、`invalid-content`、`invalid-search`、`invalid-download`、`invalid-transfer`）、预览（`preview-not-authorized`、`file-not-found`、`not-regular-file`、`file-too-large`、`file-changed`）、opt-in（`search-not-authorized`、`download-not-authorized`）。每项有固定 message 与 retryability；原始 SSH 错误/路径不进入 envelope。

### 官方 SSH Helper RPC

**传输与认证。** 私有无状态 Helper over SSH process stdio；Host 启动 `ssh … <node> --disable-sigusr1 <helper>`（或 executable 形式）。SSH flags 含 `BatchMode=yes`、`StrictHostKeyChecking=yes`、`ForwardAgent=no`、`ClearAllForwardings=yes`、keepalive。Helper entry hash 与 launch kind 从 hello 验证；Host 连接前验证保存的 manifest host identity。

**分帧。** 4 字节大端 payload 长度 + UTF-8 JSON；无换行。帧类型 `request{id,method,params}`、`result{id,value}`、`error{id,error}`、`cancel{id}`；ID 为 UUID 字符串。生产帧上限 64 MiB；写队列 2×帧上限；普通 pending 128；management cap：heartbeat 1、close 1、process.terminate 128、fs.streamClose 128。

**握手。** `SSH_PROTOCOL_VERSION = 3`；hello `{protocol:3,workspace:绝对 POSIX,leaseMs:3000..600000,bootstrapPath?}`；回复 `{protocol:3,hash,kind,platform,nodeVersion,executable,root,workspace,bootstrapHash?}`。hello 只接受一次；executable launch 禁止 `bootstrapPath`。客户端验证 protocol/hash/kind/bootstrapHash；Windows initiator 额外验证 executable/workspace/platform 与无 bootstrapHash。

**操作。** `hello`、`heartbeat`、`close`；`process.prepare/start/done/wait/terminate`；`terminal.environment/resize/write/inspect/activity/signal`；`executable`；`sandbox`；`fs.resolve/lstat/stat/list`；`fs.stream/next/streamClose/readBytes/readRange/writeBytes`；`fs.write/edit/patch/delete/move`。上限：process handle 128、text iterator 128；整文/字节操作 8 MiB；`fs.writeBytes` 原始 8 MiB；process prepare 预约 30s；完成结果缓存 4×process limit；output snapshot `min(64MiB, maxBytes*2+1024)`。

**流能力子协议。** `process.prepare` 返回 process UUID 与 stdin/stdout/stderr/control/terminal 的 endpoints；每 endpoint `{path,capability:64hex}`；数据走独立 TLS-PSK channel，不走管理 JSON。`PSK_AES256_GCM_SHA384`、TLS 1.2、identity `dsh-stream`；socket 0600；一 endpoint 一个 secure consumer；最多 8 pending；Windows relay 32。

**Heartbeat/teardown/错误。** 客户端每 `leaseMs/3` heartbeat；请求超时 `leaseMs/2`；Helper 在 heartbeat 时重置 lease timer，过期关闭为 “client lease expired”。`close` ACK 是确认式远端清理所需；cancel 只发 `cancel`，不声称回滚；断线拒绝所有 pending，不重放。错误保留可选 typed code；Windows wrapper 预算：hello 15s、lease 30s、普通 30s、close 5s、heartbeat 15s。

### SFTP v3 子集

- `ssh -s <alias> sftp` over stdio；硬 flags：BatchMode、StrictHostKeyChecking、无 ForwardAgent、无 UpdateHostKeys、ControlMaster off、ControlPath none。
- 标准 SFTP packet：4 字节大端长度 + type + request id + body；最大帧 **256 KiB**；长度 `<5` 或超限杀 channel；pending 最大 4，超出在进程内排队。
- `INIT` version 3；解析一个 `VERSION` 与扩展 map；重复 VERSION 杀死连接。
- 请求类型：OPEN 3、CLOSE 4、READ 5、WRITE 6、LSTAT 7、FSTAT 8、OPENDIR 11、READDIR 12、REMOVE 13、REALPATH 16、extended 200 `hardlink@openssh.com`/`fsync@openssh.com`。
- 回复校验 HANDLE 102、DATA 103、NAME 104、ATTRS 105、STATUS 101；状态 OK 0、EOF 1、NO_SUCH_FILE 2、PERMISSION_DENIED 3、FAILURE 4。
- Transfer open 要求 hardlink + fsync 扩展；Files open 要求协商版本恰好 3；SFTP open 超时 15s。
- 错误：`SftpStatusError(code,message)`、`SftpConnectionLost`、`SftpInvalidContent`；`readdirBounded` 的非法内容表现为 `SftpStatusError(SSH_FX_FAILURE,'invalid-listing')`。

### 远端控制面 `remote-2`

- 第二个原生 endpoint `<store>.r1.sock` / Windows `-remote`；同内核认证与 NDJSON/1 MiB 分帧；独立 endpoint 是因为旧 v1 owner 会销毁未知方法。
- 握手 `protocol:'remote-2'`、`domain:'remote'`；请求 `{protocol,domain,store,id,epoch,manifestDigest?,method,expiresAt?,args}`；`hello [manifestDigest]` 回复 `{protocol,domain,store,epoch,manifestDigest}`。错协议 → `remote-protocol-mismatch`；错 domain → `unknown-domain`；digest 不匹配 → `config-digest-mismatch`。
- 方法：`hello`、`remote-snapshot`、`remote-add`、`remote-remove`、`remote-withhold`、`remote-admit`。
- 严格回复：snapshot（epoch/revision/primary/manifestDigest/grants state）；admit（decision `admit`、epoch、authorizationFingerprint、primary、endpoints 的 remote/local authority facts）。
- 上限：32 peers、每 peer 32 pending、全局 32 in-flight、每 peer 2048 mutation id；默认 hello/snapshot/admit/withhold 5s，add/remove 60s；owner mutation 执行预算 45s，并由 caller `expiresAt` 裁剪；非 hello 超时只拒绝该请求（`authority-timeout`），channel 仍可用，late reply 忽略；hello 超时销毁 channel；断线 `authority-disconnected`，不重放。mutation 指纹含 method、manifestDigest、args。
- 错误：transport/protocol 固定码 `remote-protocol-mismatch`、`unknown-domain`、`config-digest-mismatch`、`authority-busy`、`authority-timeout`、`authority-disconnected`、`authority-unavailable`、`invalid-arguments`、`remote-error` + owner admission 的 `RemoteAdmissionError` 集合（`remote-unavailable`、`session-policy-unavailable`、`mode-denies`、`tool-capped`、`endpoint-*`、`binding-*`、`action-not-allowed`、`transfer-pair-not-allowed`、`endpoint-unverifiable`、`platform-mismatch`、`stale-epoch`、`owner-without-remote-protocol`）。

### 部署 manifest 与能力断言

- 严格 JSON `schemaVersion:1`；生产 loader 要求绝对 POSIX 路径、普通非符号链接文件、root-owned 文件与所有祖先、无 group/other 写位、manifest 不在任何已绑定主根内。测试 loader 放宽 owner 与祖先检查。
- Environment：`environmentId` slug 3–63；`platform` 仅 linux/darwin；`account`；`hostKey` 精确 `SHA256:` + 43 base64；`namespace`；`transport:'helper'|'sftp'`；helper/exec/transfer/quota 有各自上限。Windows 目标在连接与能力发布前以 `windows-target-unsupported` 拒绝。
- Binding：primary + environmentId + rootId；个人模式可选 UUID `bindingId`；remote path 归一化绝对 POSIX ≤4096；actions 为 read/write/exec 的非空唯一子集；transfer 显式配对。
- 能力断言：`directoryListing:'stable-path'` 要求 `read`；`filePreview`、`fileSearch`、`fileDownload` 各自还要求 listing；四者互不继承。`namespace` 相同且绑定路径相等/嵌套 → alias conflict。revocation 是 digest-attested deny-list。
- Digest：canonical JSON 递归排序对象键、保留数组顺序；manifest digest = SHA-256(canonical manifest)；binding digest = SHA-256(canonical `{environment,binding}`)，个人 `displayName` 从 environment authority 排除；environment digest 同样排除 `displayName`。
- Manifest 错误：`invalid-manifest`、`manifest-untrusted`、`manifest-unreadable`、`windows-target-unsupported`、`unsupported-platform`、`duplicate-environment`、`unknown-environment`、`duplicate-binding`、`duplicate-revocation`、`alias-conflict`、`personal-config-conflict`。

### 错误码归属

| Owner | 位置 |
| --- | --- |
| 面板 carrier/client | `panel/bad-request`、`panel/internal`；浏览器 `panel/bad-response`、`unavailable` |
| 本地根 | `RootValidationCode` 联合（`src/roots.ts`） |
| Registry authority | `src/authority/protocol.ts` |
| remote-2 | `src/remote/protocol.ts` |
| Remote admission | `src/remote/plane.ts`、`src/registry.ts`、personal endpoints |
| Remote Files | 固定 29 码（`src/remote/files-contract.ts`） |
| Manifest | `ManifestError`（`src/remote/manifest.ts`） |
| Worktree | `WorktreeError` 字符串码（`src/worktrees/errors.ts` 等） |
| SFTP | `SftpStatusError` / `SftpConnectionLost` / `SftpInvalidContent` |
| SSH Helper | typed `RemoteOperationError.code` + 上游 FS/sandbox/subprocess 码 |
| SSH environment/credentials/helper install | `SshEnvironmentError`、`CredentialError`、`HelperInstallError` |
| Workspace Files | 上游 `workspace-file/{not-found,not-directory,not-regular-file,not-text,too-large,outside-workspace,search-failed,watch-unsupported}` |
| 历史 broker | `BrokerError` / `BrokerRefusal` |

### 响应校验审计

**实际校验：** Registry v1 的 reply/hello/change/snapshot；remote-2 的 hello/snapshot/admission；浏览器 `RootsView`/`RevealedView`/`SearchView`/Worktree/Remotes/SSH 答案；Remote Files 的 host service 结果与浏览器 rehydrate 后答案；官方 Helper 每个 caller 提供 response schema。

**只做弱校验或语义未校验：**

1. `RootsView.primaryRoot` 只校验 `z.string()`，浏览器不与会话派生根比较。
2. `RevealedView.revealed` 只校验字符串，不验证等于请求根当前路径。
3. `SearchView.root` 与 match path 只校验字符串/枚举；通用 parser 不验证根相等或相对路径包含（本地 Files provider 自己做了答案根检查，但通用面板客户端没有）。
4. root ref `entry` 的 authority 正确性由 Registry 对刷新状态解析保证，不是响应跨字段校验。
5. `RemotesView` 非严格；`browseAuthorization` 只校验 64 hex，浏览器不证明。
6. 许多 SSH state/binding 响应非严格；“无 secret 字节”是 host 构造不变量，不是 schema 禁止未知字段。
7. 历史 broker reply `value` 为 `z.unknown()`；只有 request params 与 envelope/events 校验。

## 来源与验证

- Registry：`src/authority/{native,native-win32,protocol}.ts`、`src/registry.ts`。
- 面板：`src/contract.ts`、`src/command.ts`、`src/remote/{panel-contract,files-contract,files-service,personal-contract}.ts`、`src/client/panel-client.ts`。
- Workspace Files：`src/workspace-files.ts`、`src/files-search.ts`、`src/client/files-tree/{provider,providers/*}.ts`。
- 远端：`src/remote/{protocol,plane,manifest,sftp,ssh-environment}.ts`、`src/compat/ssh-packages.ts`。
- 上游：`dsh-v0.2.3-alpha.4` 的 `packages/client/connection/src/rpc.ts`、`packages/api/workspace-files/src/{index,types}.ts`、`packages/ssh/ssh` 与安装包的 `lib/{protocol,schemas,helper,index}.js`。
- 测试入口：`tests/authority-native.spec.ts`、`tests/shared-registry.spec.ts`、`tests/contract.spec.ts`、`tests/command.spec.ts`、`tests/remote-protocol.spec.ts`、`tests/remote-registry.spec.ts`、`tests/remote-files-service.spec.ts`、`tests/remote-files-search.spec.ts`、`tests/remote-sftp.spec.ts`、`tests/windows-openssh-control.spec.ts`、`tests/workspace-routing.spec.ts`、`tests/client-files-provider.spec.ts`。

本阶段只做源码与 schema 核对，没有运行协议测试、真实 socket/pipe、SFTP 或 live SSH。

## 限制

- 上游 SSH 事实以开发 pin 的发布包与其源码映射为准；历史版本行为不由此推断。
- 若干 panel 响应只做格式校验，不做语义权威校验；安全仍依赖 host 端每次准入，而不是浏览器信任响应。
- 协议违规通常直接断链而非返回稳定错误码；调用方必须把超时/断线视为结果未知，不重放 mutation。
- 历史 broker/team/hardened 协议不随包发布；不得作为当前配置或接口参考。
- 本文不替代合同；错误码、上限或准入顺序变化时，合同与测试必须同步。
